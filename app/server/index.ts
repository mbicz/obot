import { activeModel, loadConfig } from "./config.ts";
import { readFileSync } from "node:fs";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { COORDINATOR_ID, Ledger, hash, newId } from "./ledger.ts";
import { makeProviders } from "./providers.ts";
import { ChatService, IdempotencyMismatch, TurnCancelled, type ChatCommand } from "./chat-service.ts";
import { Supervisor } from "./supervisor.ts";
import { discoverRunners, RuntimeRegistry } from "./runtime.ts";
import { AmbientLoop } from "./ambient.ts";
import { MemoryService } from "./memory.ts";
import { SkillStore } from "./skills.ts";
import { EngagementService } from "./engagement.ts";
import { Mem0Index } from "./mem0.ts";
import { CommandPoller } from "./poll.ts";
import { ChatStreamHub, type StreamDelta } from "./stream.ts";
import { ChannelRouter } from "./channels.ts";
import { contextEnvelope, contextObservation, genericItems, loadPlugins } from "./plugin.ts";
import { PairingError, PairingService } from "./pairing.ts";
import { openKeychain } from "./keychain.ts";
import { discoveryRecord } from "./discovery.ts";
import {
  SealedChannel, parseSealedRequest, parseWireFrame, type SealedReply, type SealedRequest,
} from "./sealed.ts";
import { QueryError, runReadOnly } from "./query.ts";
import { RateLimiter } from "./ratelimit.ts";
import { attachmentDir, readAttachment, resolveAttachmentUrls, saveAttachment } from "./attachments.ts";
import { seedDemo } from "./demo.ts";
import { VERSION } from "./version.ts";
import { BudgetExhausted, BudgetService } from "./budget.ts";
import { Outbox, verifyStandardWebhook } from "./outbox.ts";
import { AuthorityBroker, LocalCommandExecutor } from "./authority.ts";
import { Ahp, type AhpSocketData } from "./ahp.ts";
import { agentToolSchemas, callAgentTool, resolveAgentCall } from "./agent-tools.ts";
import { ConfigRepo } from "./configrepo.ts";
import { recordRunSkill } from "./record.ts";
import { OidcVerifier } from "./oidc.ts";
import { canGrant, isRole, outranks, roleScopes, ROLE_RANK } from "./access.ts";
import { evalCel, validateCel, validateTemplate, validateTrigger } from "./domain.ts";
import type { Server } from "bun";
import type {
  Action, ActionClass, Agent, AgentFile, AgentId, ApiError, Attention, Budget, ChatMessage, Consolidation, Credential, Delivery,
  DeliveryId, Envelope, EntryId, ErrorCode, FeedItem, Health, Input, InvitationId, Knowledge, Note, NotificationPrefs, Org, OrgId, OrgRole,
  Page, Policy, RecallHit, Role, Room, RoomId, Run, Scope, ServerEvent, Session, Source, Task, Template, Token, TokenScope, Trigger, User, UserId,
  View, ViewId, WebhookId, Workspace, WorkspaceId,
} from "../../contract/index.ts";
import type { LoginPrincipal } from "./ledger.ts";

const cfg = loadConfig();
const plugins = await loadPlugins(cfg.pluginsDir);
const loopback = cfg.host === "127.0.0.1" || cfg.host === "::1" || cfg.host === "localhost";
if (!loopback && !cfg.token && !cfg.allowInsecure && !cfg.oidc) {
  console.error(`[obot] refusing to bind ${cfg.host} without OBOT_TOKEN or OIDC; set OBOT_TOKEN (recommended) or OBOT_ALLOW_INSECURE=1`);
  process.exit(1);
}
const ledger = new Ledger(cfg, cfg.dbPath);
// The identity private key lives in the OS keychain (or a 0600 file beside the
// database), never in the ledger file: a copied database must not be enough to
// impersonate this server.
const keychain = openKeychain({
  service: "obot",
  file: join(dirname(cfg.dbPath), "identity.key"),
});
const pairings = new PairingService(ledger, {
  publicUrl: cfg.publicUrl ?? `http://127.0.0.1:${cfg.port}`,
  keychain,
  // One entry per database, so two servers on one host never share an identity.
  identityAccount: `server-identity:${createHash("sha256").update(cfg.dbPath).digest("hex").slice(0, 16)}`,
});
// The accept route is open by design; the one-time code is the credential.
// A fixed window keeps a code from being brute-forced from one address.
const pairingLimiter = new RateLimiter(10, 60_000);
// Sign-in is open too, so the same fixed window bounds token guessing.
const signInLimiter = new RateLimiter(30, 60_000);
// Hosted sign-in is absent unless an issuer and client are configured.
const oidc = cfg.oidc ? new OidcVerifier(cfg.oidc) : undefined;

/**
 * The server enforces the scope documented on every operation. The map is
 * generated from the contract, so a new route cannot ship with a scope that
 * exists only in prose.
 */
const SCOPE_ROUTES: Array<{ method: string; pattern: RegExp; scope: TokenScope; dynamic: number; length: number }> = (() => {
  const parsed = JSON.parse(readFileSync(join(import.meta.dir, "../../contract/generated/scopes.json"), "utf8")) as {
    scopes: Record<string, string>;
  };
  return Object.entries(parsed.scopes)
    .map(([key, scope]) => {
      const [method, path] = key.split(" ") as [string, string];
      const parts = path.split(/(\{[^}]+\})/);
      const dynamic = parts.filter((part) => part.startsWith("{")).length;
      const source = parts.map((part) => (part.startsWith("{") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
      return { method, pattern: new RegExp(`^${source}$`), scope: scope as TokenScope, dynamic, length: path.length };
    })
    .sort((a, b) => a.dynamic - b.dynamic || b.length - a.length);
})();

function requiredScope(method: string, path: string): TokenScope {
  for (const route of SCOPE_ROUTES) if (route.method === method && route.pattern.test(path)) return route.scope;
  // An unlisted route is still gated: reads need read, everything else write.
  return method === "GET" || method === "HEAD" ? "read" : "write";
}

/**
 * Server-owner surfaces a hosted session may not use, whatever its role. An
 * organization admin administers its organization, not the machine.
 */
const SESSION_DENIED = [
  "/v1/tokens", "/v1/plugins", "/v1/config", "/v1/imports", "/v1/exports", "/v1/webhooks",
  "/v1/credentials", "/v1/runners", "/v1/pairings", "/v1/skills", "/v1/roles", "/v1/query",
  "/v1/outbox", "/v1/notifications", "/ahp", "/sealed", "/v1/stream",
] as const;

function deniedForSession(path: string): boolean {
  return SESSION_DENIED.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function tokenForLogin(login: LoginPrincipal): Token {
  return {
    id: `tok_${login.session.id}` as Token["id"],
    name: login.user.email,
    kind: "session",
    scopes: roleScopes(login.role),
    workspaces: login.org ? login.workspaces : [],
    createdAt: login.session.createdAt,
    expiresAt: login.session.expiresAt,
    user: login.user.id,
    org: login.org?.id,
    role: login.role,
  };
}
const providers = makeProviders(cfg, {
  get: (key) => ledger.getProviderSession(key),
  set: (input) => ledger.setProviderSession(input),
  delete: (key) => ledger.deleteProviderSession(key),
});
const provider = providers.brain;
const smallProvider = providers.small;
const memory = new MemoryService(ledger, {
  provider: smallProvider,
  semantic: cfg.mem0 ? new Mem0Index(cfg.mem0) : undefined,
});

// Periodic remembering runs in the background. It is not a room command.
if (cfg.dreamMs > 0) {
  const dream = () => {
    for (const workspace of ledger.listWorkspaces().data) memory.maybeDream(workspace.id, "schedule");
  };
  const timer = setInterval(dream, cfg.dreamMs);
  (timer as { unref?: () => void }).unref?.();
  const first = setTimeout(dream, Math.min(15_000, cfg.dreamMs));
  (first as { unref?: () => void }).unref?.();
}
const skills = new SkillStore(cfg.skillsRoot, cfg.skillsCache);
const configRepo = new ConfigRepo(ledger, cfg);
const engagement = new EngagementService(ledger, cfg);
const streamHub = new ChatStreamHub();
const attachmentsDir = attachmentDir(cfg.dbPath);
const budgetPrice = {
  inputPerMTok: Number(process.env.OBOT_PRICE_INPUT ?? 3),
  outputPerMTok: Number(process.env.OBOT_PRICE_OUTPUT ?? 15),
};
const budget = new BudgetService(ledger, {
  price: budgetPrice,
  // The budget period rolls on the same clock as everything else.
  clock: () => new Date(ledger.clock.ms()),
});
const outbox = new Outbox(ledger);
const chatService = new ChatService(ledger, provider, memory, skills, engagement,
  (urls) => resolveAttachmentUrls(attachmentsDir, urls), budget, smallProvider);
const channels = new ChannelRouter(ledger, chatService, plugins);
const runtimes = new RuntimeRegistry(cfg, provider);
const supervisor = new Supervisor(ledger, runtimes, cfg, {}, skills, budget);
const ambient = new AmbientLoop(ledger, supervisor, smallProvider);
const poller = new CommandPoller(ledger, plugins, {
  command: cfg.pollCommand.length ? cfg.pollCommand : undefined,
  everyMs: cfg.pollIntervalMs,
  deliver: (envelope, workspace) => ambient.intake(envelope, workspace),
});
chatService.onHandoff = (task) => {
  void supervisor.startTask(task, "start").catch((error) => console.error(`[chat] handoff ${task.id} failed`, error)).finally(flush);
};
const broker = new AuthorityBroker(ledger, cfg, cfg.actionCommand ? new LocalCommandExecutor(cfg.actionCommand) : undefined);
const modelLabel = activeModel(cfg);
const ahp = new Ahp(ledger, { model: modelLabel, chat: chatService });
chatService.onDelta = (room, delta, agent) => {
  streamHub.publish(room, delta, agent);
  ahp.delta(room, delta, agent);
};
const bootAt = new Date().toISOString();

// Ensure the durable defaults exist for a fresh or upgraded database.
ledger.defaultRole();
for (const workspace of ledger.listWorkspaces().data) {
  if (!ledger.getAgent(workspace.coordinator)) {
    ledger.ensureAgent(workspace.coordinator, workspace.id, "Coordinator", "Own the conversation. Route, never execute.");
  }
  ledger.workerFor(workspace.id);
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, idempotency-key, last-event-id, ce-specversion, ce-type, ce-source, ce-id, ce-subject, ce-time, webhook-id, webhook-timestamp, webhook-signature",
};

const subscribers = new Set<(events: ServerEvent[]) => void>();
let published = ledger.latestSeq();

function publish(events: ServerEvent[]): void {
  // Every durable event also fans out to outbound webhooks; the queue row is
  // written here, before any HTTP call, so a restart cannot lose it.
  outbox.ingest(events);
  for (const fn of subscribers) {
    try {
      fn(events);
    } catch {
      subscribers.delete(fn);
    }
  }
  ahp.publish(events);
}

// ChatService commits the owner entry before inference; flushing there makes the
// owner turn visible to SSE and AHP clients while the reply is still running.
chatService.onEvents = () => flush();
chatService.onFailed = (failure) => ahp.turnFailed(failure);
chatService.onCancelled = (cancelled) => ahp.turnCancelled(cancelled);

/** Push every durable event committed since the last flush to live SSE clients. */
function flush(): void {
  for (;;) {
    const events = ledger.eventsAfter(published);
    if (!events.length) return;
    published = events[events.length - 1]!.seq;
    publish(events);
    if (events.length < 500) return;
  }
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

/** Validate notification preferences: known channel shape, optional digest and quiet hours. */
function parseNotificationPrefs(input: unknown): { ok: true; prefs: NotificationPrefs } | { ok: false; reason: string } {
  if (!input || typeof input !== "object") return { ok: false, reason: "preferences must be an object" };
  const value = input as Record<string, unknown>;
  if (value.channels !== undefined && !Array.isArray(value.channels)) {
    return { ok: false, reason: "channels must be an array" };
  }
  const channels: NotificationPrefs["channels"] = [];
  for (const channel of (value.channels as unknown[] | undefined) ?? []) {
    if (!channel || typeof channel !== "object") return { ok: false, reason: "each channel must be an object" };
    const entry = channel as Record<string, unknown>;
    if (typeof entry.plugin !== "string" || typeof entry.target !== "string") {
      return { ok: false, reason: "each channel needs a plugin and a target" };
    }
    const minUrgency = entry.minUrgency === "action" || entry.minUrgency === "urgent" ? entry.minUrgency : "info";
    channels.push({ plugin: entry.plugin, target: entry.target, minUrgency });
  }
  const digest = value.digest as Record<string, unknown> | undefined;
  const quiet = value.quietHours as Record<string, unknown> | undefined;
  return {
    ok: true,
    prefs: {
      channels,
      ...(digest && typeof digest.cron === "string"
        ? { digest: { cron: digest.cron, tz: typeof digest.tz === "string" ? digest.tz : "UTC" } }
        : {}),
      ...(quiet && typeof quiet.tz === "string" && Array.isArray(quiet.windows)
        ? { quietHours: { tz: quiet.tz, windows: quiet.windows.filter((w): w is string => typeof w === "string") } }
        : {}),
    },
  };
}

/** Validate a budget body: a positive monthly amount, a warn threshold and a mode. */
function parseBudget(input: unknown): { ok: true; budget: Budget } | { ok: false; reason: string } {
  if (!input || typeof input !== "object") return { ok: false, reason: "budget must be an object" };
  const value = input as Record<string, unknown>;
  const monthly = value.monthly as Record<string, unknown> | undefined;
  const amount = monthly?.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    return { ok: false, reason: "budget.monthly.amount must be a non-negative number" };
  }
  if (monthly?.currency !== undefined && typeof monthly.currency !== "string") {
    return { ok: false, reason: "budget.monthly.currency must be a string" };
  }
  const warnAt = value.warnAt ?? 80;
  if (typeof warnAt !== "number" || !Number.isFinite(warnAt) || warnAt < 1 || warnAt > 100) {
    return { ok: false, reason: "budget.warnAt must be between 1 and 100" };
  }
  const onExhausted = value.onExhausted ?? "pause";
  if (onExhausted !== "pause" && onExhausted !== "notify") {
    return { ok: false, reason: "budget.onExhausted must be pause or notify" };
  }
  return {
    ok: true,
    budget: {
      monthly: { amount, currency: typeof monthly?.currency === "string" ? monthly.currency : "USD" },
      warnAt,
      onExhausted,
    },
  };
}

function apiError(code: ErrorCode, userMessage: string, status: number, detail?: unknown): Response {
  const body: ApiError = { code, userMessage, ...(detail === undefined ? {} : { detail }) };
  return json(body, status);
}

async function readBody(req: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = await req.json();
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function limit(url: URL, fallback = 50): number {
  return Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? fallback) || fallback));
}

// ───────── event protocol helpers ─────────

interface CloudEventShape {
  id: string;
  source: string;
  type: string;
  subject?: string;
  time?: number;
  data: Record<string, unknown>;
}

/** Structured (`specversion` in JSON) or binary (`ce-*` headers) CloudEvents 1.0. */
function readCloudEvent(headers: Headers, body: Record<string, unknown> | undefined): CloudEventShape | undefined {
  if (body && typeof body.specversion === "string") {
    const data = body.data && typeof body.data === "object" && !Array.isArray(body.data)
      ? body.data as Record<string, unknown>
      : {};
    return {
      id: typeof body.id === "string" ? body.id : "",
      source: typeof body.source === "string" ? body.source : "",
      type: typeof body.type === "string" ? body.type : "message",
      subject: typeof body.subject === "string" ? body.subject : undefined,
      time: typeof body.time === "string" ? Date.parse(body.time) : undefined,
      data,
    };
  }
  if (headers.get("ce-specversion")) {
    const time = headers.get("ce-time");
    return {
      id: headers.get("ce-id") ?? "",
      source: headers.get("ce-source") ?? "",
      type: headers.get("ce-type") ?? "message",
      subject: headers.get("ce-subject") ?? undefined,
      time: time ? Date.parse(time) : undefined,
      data: body ?? {},
    };
  }
  return undefined;
}

function envelopeFromCloudEvent(event: CloudEventShape, workspace: WorkspaceId, fallbackText?: string): Envelope {
  const data = event.data;
  const actor = data.actor && typeof data.actor === "object" && !Array.isArray(data.actor)
    ? data.actor as Envelope["actor"]
    : { id: event.source || "unknown", isBot: true, isSelf: false };
  const text = typeof data.text === "string" ? data.text : fallbackText ?? JSON.stringify(data);
  return {
    id: event.id || newId("evt"),
    source: event.source as Envelope["source"],
    kind: event.type,
    where: event.subject ?? event.source,
    actor,
    addressed: Array.isArray(data.addressed) ? data.addressed as Envelope["addressed"] : [],
    text,
    ts: event.time && Number.isFinite(event.time) ? event.time : Date.now(),
    threads: Array.isArray(data.threads) ? data.threads as Envelope["threads"] : [],
    url: typeof data.url === "string" ? data.url : undefined,
    ...(contextObservation(data.observation) ? { observation: contextObservation(data.observation) } : {}),
  };
}

// ───────── MCP event tools ─────────

const MCP_TOOLS = [
  {
    name: "emit_event",
    description: "Push one event into a workspace. It enters the same intake path as POST /v1/events: source allowlist, then agent subscriptions, then triggers.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Workspace id. Optional when the source belongs to one workspace." },
        source: { type: "string", description: "Source id. Must exist for an allowlist to apply." },
        type: { type: "string", description: "CloudEvents type, for example `push` or `com.github.issue.opened`." },
        subject: { type: "string", description: "CloudEvents subject: the thing the event is about." },
        text: { type: "string", description: "Human-readable event text." },
        data: { type: "object", description: "CloudEvents data payload." },
        id: { type: "string", description: "Idempotency id. A duplicate id is dropped." },
        actor: { type: "object", description: "{ id, isBot, isSelf }" },
        addressed: { type: "array", items: { type: "string" }, description: "Agent ids addressed by the event." },
        threads: { type: "array", items: { type: "string" } },
      },
      required: ["source", "type"],
    },
  },
  {
    name: "list_sources",
    description: "List event sources, optionally for one workspace. Each source carries its allowlist and bound bots.",
    inputSchema: {
      type: "object",
      properties: { workspace: { type: "string" } },
    },
  },
  {
    name: "get_agent",
    description: "Read one agent and its manifest: parent, skills, plugins and event subscriptions.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Agent id." },
        workspace: { type: "string", description: "Workspace id when resolving by handle." },
        handle: { type: "string", description: "Room handle, without @." },
      },
    },
  },
] as const;

type McpToolResult = { value?: unknown; error?: string };

async function callMcpTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
  switch (name) {
    case "list_sources":
      return { value: ledger.listSources(typeof args.workspace === "string" ? args.workspace as WorkspaceId : undefined) };
    case "get_agent": {
      const agent = typeof args.agent === "string"
        ? ledger.getAgent(args.agent as Agent["id"])
        : typeof args.handle === "string" && typeof args.workspace === "string"
          ? ledger.agentByHandle(args.workspace as WorkspaceId, args.handle)
          : undefined;
      if (!agent) return { error: "Agent not found" };
      return { value: { agent, manifest: ledger.manifest(agent.id) } };
    }
    case "emit_event": {
      const sourceId = typeof args.source === "string" ? args.source : "";
      if (!sourceId) return { error: "source is required" };
      const source = ledger.getSource(sourceId);
      const workspaceId = typeof args.workspace === "string" ? args.workspace : source?.workspace;
      const workspace = workspaceId ? ledger.getWorkspace(workspaceId as WorkspaceId) : undefined;
      if (!workspace) return { error: "Workspace not found" };
      const data: Record<string, unknown> = args.data && typeof args.data === "object" && !Array.isArray(args.data)
        ? { ...(args.data as Record<string, unknown>) }
        : {};
      if (typeof args.text === "string") data.text ??= args.text;
      if (args.actor && typeof args.actor === "object" && !Array.isArray(args.actor)) data.actor = args.actor;
      if (Array.isArray(args.addressed)) data.addressed = args.addressed;
      if (Array.isArray(args.threads)) data.threads = args.threads;
      const event: CloudEventShape = {
        id: typeof args.id === "string" ? args.id : newId("evt"),
        source: sourceId,
        type: typeof args.type === "string" ? args.type : "message",
        subject: typeof args.subject === "string" ? args.subject : undefined,
        data,
      };
      const disposition = await ambient.intake(envelopeFromCloudEvent(event, workspace.id, typeof args.text === "string" ? args.text : undefined), workspace.id);
      flush();
      return { value: disposition };
    }
    default:
      return { error: `Unknown tool ${name}` };
  }
}

function health(): Health {
  const openAttention = ledger.listAttention({ state: "open" }).data.length;
  const stuckRuns = ledger.stuckRuns(cfg.watchdogMs).length;
  return {
    status: "ok",
    version: VERSION,
    components: [
      { kind: "store", id: "sqlite", status: "ok", since: bootAt, detail: cfg.dbPath },
      { kind: "scheduler", id: "ambient", status: "ok", since: bootAt, detail: `tick=${cfg.supervisorTickMs}ms` },
      { kind: "watchdog", id: "runs", status: "ok", since: bootAt, detail: `stuckAfter=${cfg.watchdogMs}ms` },
      {
        kind: "runner",
        id: provider.id,
        status: "ok",
        since: bootAt,
        detail: `provider=${provider.id} small=${smallProvider.id} model=${modelLabel}`,
      },
      { kind: "store", id: "keychain", status: "ok", since: bootAt, detail: keychain.kind },
      { kind: "outbox", id: "events", status: "ok", since: bootAt, detail: `seq=${ledger.latestSeq()}` },
    ],
    stuckRuns,
    openAttention,
  };
}

function sse(req: Request, url: URL): Response {
  const encoder = new TextEncoder();
  const after = Number(req.headers.get("last-event-id") ?? url.searchParams.get("after") ?? 0) || 0;
  let closed = false;
  let cleanup: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (events: ServerEvent[]): void => {
        if (closed) return;
        for (const ev of events) {
          controller.enqueue(encoder.encode(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
        }
      };
      let cursor = after;
      for (;;) {
        const replay = ledger.eventsAfter(cursor);
        send(replay);
        if (replay.length < 500) break;
        cursor = replay[replay.length - 1]!.seq;
      }
      controller.enqueue(encoder.encode(": connected\n\n"));
      const listener = (events: ServerEvent[]): void => send(events);
      subscribers.add(listener);
      heartbeat = setInterval(() => {
        if (!closed) controller.enqueue(encoder.encode(": heartbeat\n\n"));
      }, 15_000);
      cleanup = () => {
        closed = true;
        subscribers.delete(listener);
        if (heartbeat) clearInterval(heartbeat);
      };
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...CORS,
    },
  });
}

/**
 * Ephemeral room deltas for one live turn. No ledger write: the durable reply
 * still lands through the normal chat path, so a dropped stream loses nothing.
 */
function roomSse(room: RoomId, hub: ChatStreamHub): Response {
  const encoder = new TextEncoder();
  let closed = false;
  let cleanup: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: StreamDelta): void => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: delta\ndata: ${JSON.stringify(event)}\n\n`));
      };
      controller.enqueue(encoder.encode(": connected\n\n"));
      cleanup = hub.subscribe(room, send);
      heartbeat = setInterval(() => {
        if (!closed) controller.enqueue(encoder.encode(": heartbeat\n\n"));
      }, 15_000);
    },
    cancel() {
      closed = true;
      cleanup?.();
      if (heartbeat) clearInterval(heartbeat);
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...CORS,
    },
  });
}

function startTask(task: Task, reason: Run["reason"]): void {
  void supervisor.startTask(task, reason)
    .catch((error) => console.error(`[supervisor] start ${task.id} failed`, error))
    .finally(flush);
}

async function chat(ws: WorkspaceId, req: Request, roomId?: RoomId): Promise<Response> {
  if (!ledger.getWorkspace(ws)) return apiError("not_found", "Workspace not found", 404);
  const body = await readBody(req);
  if (!body) return apiError("bad_request", "Expected a JSON object", 400);

  const id = body.id;
  const text = body.text;
  if (typeof id !== "string" || !/^in_[A-Za-z0-9_-]+$/.test(id)) {
    return apiError("bad_request", "id must be an InputId like in_<uuid>", 400);
  }
  if (typeof text !== "string" || !text.trim()) {
    return apiError("bad_request", "text must be a non-empty string", 400);
  }
  if (text.length > 65_536) return apiError("payload_too_large", "text exceeds 65536 bytes", 413);

  const room = roomId ?? (typeof body.room === "string" ? body.room as RoomId : ledger.ensureLobby(ws).id);
  const roomRow = ledger.getRoom(room);
  if (!roomRow || roomRow.workspace !== ws) return apiError("not_found", "Room not found", 404);

  const via = body.via;
  const channel: ChatMessage["via"] = typeof via === "string" && (via === "api" || /^channel:[a-z][a-z0-9-]*$/.test(via))
    ? via as ChatMessage["via"]
    : "web";
  const delivery: ChatCommand["delivery"] = body.delivery === "steer" || body.delivery === "interrupt" ? body.delivery : undefined;

  try {
    const reply = await chatService.submit({ id, workspace: ws, room, text, via: channel, delivery });
    flush();
    return json(reply);
  } catch (error) {
    flush();
    if (error instanceof IdempotencyMismatch) {
      return apiError("idempotency_mismatch", "Same id used with a different text", 409);
    }
    if (error instanceof TurnCancelled) {
      return apiError("conflict", "The turn was interrupted", 409);
    }
    if (error instanceof BudgetExhausted) {
      return apiError("budget_exhausted", error.message, 402);
    }
    return apiError("runner_unavailable", "The coordinator could not answer", 503, String(error).slice(0, 500));
  }
}

function bearer(req: Request): string | undefined {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1];
}

const LOCAL_OWNER_TOKEN: Token = {
  id: "tok_local" as Token["id"],
  name: "local",
  kind: "owner",
  scopes: ["read", "write", "admin"],
  workspaces: "*",
  createdAt: bootAt,
};

function authorize(req: Request, url: URL): { ok: boolean; token?: Token } {
  const secret = bearer(req) ?? url.searchParams.get("token") ?? undefined;
  // An explicit token is always resolved, even when auth is optional. Falling
  // back to the local owner on an unknown token would silently ignore scopes.
  // A hosted deployment never falls back to the local owner: a missing session
  // is anonymous, not admin.
  if (!secret) return cfg.authRequired || cfg.token || cfg.oidc ? { ok: false } : { ok: true, token: LOCAL_OWNER_TOKEN };
  if (cfg.token && secret === cfg.token) return { ok: true, token: LOCAL_OWNER_TOKEN };
  const token = ledger.tokenBySecret(secret);
  if (token) return { ok: true, token };
  // A hosted session's scopes follow the member's current role and the
  // organization's current workspaces, so a demotion applies immediately.
  const login = ledger.sessionBySecret(secret);
  if (login) return { ok: true, token: tokenForLogin(login) };
  // A paired device carries a token of its own. It is an owner credential until
  // the sealed transport lands; revoking the device stops it immediately.
  const device = pairings.deviceForToken(secret);
  if (!device) return { ok: false };
  return {
    ok: true,
    token: {
      id: `tok_${device.id}` as Token["id"],
      name: device.name,
      kind: "owner",
      scopes: ["read", "write", "admin"],
      workspaces: "*",
      createdAt: device.createdAt,
      lastUsedAt: device.lastSeenAt,
    },
  };
}

/**
 * Paths that are not tied to one workspace. A workspace-scoped token may use
 * them because they carry no workspace data or are admin surfaces it cannot
 * reach anyway (tokens, runners, pairing, plugins, skills).
 */
const GLOBAL_PATH_PREFIXES = [
  "/v1/health", "/v1/me", "/v1/metrics", "/v1/plugins", "/v1/skills", "/v1/roles",
  "/v1/config", "/v1/tokens", "/v1/runners", "/v1/exports", "/v1/imports", "/v1/pairings",
  "/v1/webhooks", "/v1/outbox", "/v1/notifications", "/v1/credentials", "/v1/discovery",
  "/v1/auth", "/v1/orgs", "/v1/invitations", "/.well-known",
] as const;

function isGlobalPath(path: string): boolean {
  // `:verb` is a sub-path for scope purposes (`/v1/orgs/{id}:invite`).
  return GLOBAL_PATH_PREFIXES.some((prefix) =>
    path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}:`));
}

/** The workspace a resource id belongs to, so a scoped token cannot read across. */
function workspaceOfResource(path: string): WorkspaceId | undefined {
  const match = /^\/v1\/([a-z-]+)\/([^/:]+)/.exec(path);
  if (!match) return undefined;
  const kind = match[1]!;
  const id = decodeURIComponent(match[2]!);
  switch (kind) {
    case "tasks": return ledger.getTask(id as Task["id"])?.workspace;
    case "agents": return ledger.getAgent(id as Agent["id"])?.workspace;
    case "rooms": return ledger.getRoom(id as RoomId)?.workspace;
    case "notes": return ledger.note(id as Note["id"])?.workspace;
    case "sources": return ledger.getSource(id)?.workspace;
    case "triggers": return ledger.getTrigger(id as Trigger["id"])?.workspace;
    case "entries": return ledger.entryById(id)?.workspace;
    case "attention": return ledger.getAttention(id as Attention["id"])?.workspace;
    case "runs": {
      const run = ledger.getRun(id as Run["id"]);
      return run ? ledger.getTask(run.task)?.workspace : undefined;
    }
    default: return undefined;
  }
}

/**
 * A token scoped to workspaces may only act inside them. The workspace is named
 * by the path, the query or the body; a resource id resolves to its owner. A
 * request that names no workspace is refused rather than answered with every
 * workspace, and the shared streams need the owner token.
 */
async function workspaceGuard(
  req: Request,
  url: URL,
  path: string,
  token: Token | undefined,
): Promise<Response | undefined> {
  if (!token || token.workspaces === "*") return undefined;
  if (isGlobalPath(path)) return undefined;
  // A run-bound token has no workspace of its own. Its one surface is /mcp,
  // where the dispatcher resolves the workspace from the run and fence.
  if (path === "/mcp" && ledger.agentBinding(token.id)) return undefined;
  const named = /^\/v1\/workspaces\/([^/:]+)/.exec(path)?.[1]
    ?? url.searchParams.get("workspace")
    ?? url.searchParams.get("ws")
    ?? await bodyWorkspace(req)
    ?? workspaceOfResource(path);
  if (!named) {
    // A hosted session lists the workspaces its organization shares, and an
    // organization admin may create one inside that organization. A token
    // scoped to a fixed list keeps the stricter rule.
    if ((path === "/v1/workspaces" || path === "/v1/bootstrap") && token.kind === "session") return undefined;
    if (path === "/ahp" || path === "/sealed" || path === "/v1/stream") {
      return apiError("forbidden", "A workspace-scoped token cannot open the shared stream; use the owner token", 403);
    }
    return apiError("forbidden", "This token is scoped to a workspace; name the workspace in the request", 403);
  }
  const allowed = token.workspaces as WorkspaceId[];
  if (!allowed.includes(named as WorkspaceId)) {
    return apiError("forbidden", "This token cannot reach that workspace", 403);
  }
  return undefined;
}

async function bodyWorkspace(req: Request): Promise<string | undefined> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "DELETE") return undefined;
  try {
    const value: unknown = await req.clone().json();
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const workspace = (value as Record<string, unknown>).workspace;
      if (typeof workspace === "string") return workspace;
    }
  } catch {
    // Not JSON; nothing to resolve here.
  }
  return undefined;
}

function tokenHasScope(token: Token | undefined, scope: TokenScope): boolean {
  return Boolean(token && (token.scopes.includes(scope) || token.scopes.includes("admin")));
}

/**
 * Resolve the caller's role in one organization. A server-owner token is the
 * owner of every organization; a hosted session is whatever its membership
 * says right now.
 */
function requireOrgRole(
  auth: { ok: boolean; token?: Token } | undefined,
  id: OrgId,
  minimum: OrgRole,
): { org: Org; role: OrgRole } | Response {
  const org = ledger.getOrg(id);
  if (!org) return apiError("not_found", "Organization not found", 404);
  const role: OrgRole | undefined = auth?.token?.kind === "session"
    ? (auth.token.user ? ledger.orgRole(org.id, auth.token.user) : undefined)
    : auth?.token ? "owner" : undefined;
  if (!role) return apiError("forbidden", "You are not a member of that organization", 403);
  if (ROLE_RANK[role] < ROLE_RANK[minimum]) return apiError("forbidden", `The ${minimum} role is required`, 403);
  return { org, role };
}

async function route(req: Request, server: Server<AhpSocketData>): Promise<Response | undefined> {
  const url = new URL(req.url);
  const authPath = url.pathname;
  // Webhook ingress authenticates with its own path secret; health, me, the
  // public discovery record and the pairing accept step stay open. The pairing
  // code is the only credential on accept.
  const pathSecret = authPath.startsWith("/v1/hooks/");
  const openPath = authPath === "/v1/health" || authPath === "/v1/me" ||
    authPath === "/v1/auth/config" || authPath === "/v1/auth/oidc" ||
    authPath === "/v1/pairings/accept" || authPath === "/.well-known/obot.json";
  const auth = openPath ? undefined : authorize(req, url);
  if (auth && !auth.ok) return apiError("unauthorized", "Missing or invalid bearer token", 401);
  const method = req.method;

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // A write carrying an Idempotency-Key runs once. A retry of a request that
  // already succeeded replays the stored response; the same key with a
  // different body is a conflict, never a second effect.
  const idemKey = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE"
    ? req.headers.get("idempotency-key")?.trim() || undefined
    : undefined;
  if (idemKey) {
    const principal = auth?.token?.id ?? "anonymous";
    const fingerprint = createHash("sha256")
      .update(`${method} ${url.pathname}${url.search}`)
      .update(await req.clone().text())
      .digest("hex");
    const recorded = ledger.idempotentRecord(principal, idemKey);
    if (recorded) {
      if (recorded.fingerprint !== fingerprint) {
        return apiError("idempotency_mismatch", "This Idempotency-Key was used for a different request", 409);
      }
      return new Response(recorded.body, {
        status: recorded.status,
        headers: { "content-type": "application/json; charset=utf-8", ...CORS, "idempotency-replayed": "true" },
      });
    }
    const response = await serve(req, server, url, auth);
    if (response && response.status < 500 && !response.headers.get("content-type")?.includes("text/event-stream")) {
      const body = await response.clone().text();
      if (body.length <= 256_000) ledger.rememberIdempotent(principal, idemKey, fingerprint, response.status, body);
    }
    return response;
  }

  return serve(req, server, url, auth);
}

async function serve(
  req: Request,
  server: Server<AhpSocketData>,
  url: URL,
  auth: { ok: boolean; token?: Token } | undefined,
): Promise<Response | undefined> {
  const path = url.pathname;
  const method = req.method;

  // A run token is an agent credential, not a bearer key for the whole owner
  // API. Its one surface is the tool dispatcher on /mcp.
  if (auth?.token?.kind === "runner" && path !== "/mcp") {
    return apiError("forbidden", "A run token may only use /mcp", 403);
  }
  if (auth?.token?.kind === "session" && deniedForSession(path)) {
    return apiError("forbidden", "A hosted session cannot use this server surface", 403);
  }
  if (auth?.token && path !== "/mcp") {
    const scope = requiredScope(method, path);
    if (!tokenHasScope(auth.token, scope)) return apiError("forbidden", `The ${scope} scope is required`, 403);
  }

  const denial = await workspaceGuard(req, url, path, auth?.token);
  if (denial) return denial;

  // ───────── AHP session API ─────────
  // Management stays on /v1; AHP owns shared session state over WebSocket.
  if (path === "/ahp" && method === "GET") {
    if (ahp.upgrade(req, server)) return undefined;
    return apiError("bad_request", "Expected a WebSocket upgrade", 426);
  }

  // ───────── sealed device transport ─────────
  // A paired device only. The token identifies the device; the key is derived
  // from the handshake, so the server never stores the AES key itself.
  if (path === "/sealed" && method === "GET") {
    const deviceId = url.searchParams.get("device") ?? "";
    if (!auth?.token || auth.token.id !== `tok_${deviceId}`) {
      return apiError("forbidden", "sealed transport requires the paired device token", 403);
    }
    const key = pairings.deriveDeviceKey(deviceId);
    if (!key) return apiError("forbidden", "device has no sealed key; pair it again", 403);
    const upgraded = server.upgrade(req, {
      data: {
        initialized: false,
        subscriptions: new Set(),
        sealed: new SealedChannel(key, deviceId),
        deviceId,
      } satisfies AhpSocketData,
    });
    if (upgraded) return undefined;
    return apiError("bad_request", "Expected a WebSocket upgrade", 426);
  }

  if (path === "/.well-known/obot.json" && method === "GET") {
    return json(discoveryRecord({
      publicUrl: cfg.publicUrl ?? `http://${cfg.host}:${cfg.port}`,
      publicKey: pairings.publicKey,
      fingerprint: pairings.fingerprint,
    }));
  }

  if (path === "/" && method === "GET") {
    return json({
      name: "obot control plane",
      version: VERSION,
      provider: provider.id,
      smallProvider: smallProvider.id,
      model: modelLabel,
      runtime: cfg.runtimeDefault,
      api: "/v1",
      sessionApi: "/ahp",
      web: "run `bun app/web/serve.ts` for the separate web client process",
    });
  }
  if (path === "/v1/health" && method === "GET") return json(health());
  if (path === "/v1/me" && method === "GET") {
    const auth = authorize(req, url);
    if ((cfg.authRequired || cfg.oidc) && !auth.ok) return apiError("unauthorized", "Missing or invalid bearer token", 401);
    const token = auth.token ?? LOCAL_OWNER_TOKEN;
    const user = token.kind === "session" && token.user ? ledger.user(token.user) : undefined;
    const org = token.kind === "session" && token.org ? ledger.getOrg(token.org) : undefined;
    return json({
      token,
      owner: user ? { name: user.name, email: user.email } : { name: "owner", email: "owner@localhost" },
      ...(user ? { user, org, role: token.role } : {}),
    });
  }
  // ───────── hosted sign-in ─────────
  if (path === "/v1/auth/config" && method === "GET") {
    return json({
      local: Boolean(cfg.token) || !cfg.oidc,
      oidc: cfg.oidc ? { issuer: cfg.oidc.issuer, clientId: cfg.oidc.clientId, domains: cfg.oidc.domains } : null,
    });
  }
  if (path === "/v1/auth/oidc" && method === "POST") {
    if (!oidc || !cfg.oidc) return apiError("not_found", "Hosted sign-in is not configured", 404);
    const address = server.requestIP(req)?.address ?? "unknown";
    if (!signInLimiter.allow(address, ledger.clock.ms())) {
      return json(
        { code: "rate_limited", userMessage: "Too many sign-in attempts; try again shortly" },
        429,
        { "retry-after": String(signInLimiter.retryAfter(address, ledger.clock.ms())) },
      );
    }
    const body = await readBody(req);
    if (!body || typeof body.idToken !== "string" || !body.idToken.trim()) {
      return apiError("bad_request", "idToken is required", 400);
    }
    const verified = await oidc.verify(body.idToken);
    if (!verified.ok) {
      return apiError("unauthorized", "The identity token was rejected", 401, { reason: verified.reason });
    }
    const claims = verified.claims;
    const name = (typeof claims.name === "string" && claims.name.trim()) || claims.email.split("@")[0]!;
    const user = ledger.upsertUser({ issuer: claims.iss, subject: claims.sub, email: claims.email, name });
    let org: Org | undefined;
    if (typeof body.org === "string") {
      org = ledger.getOrg(body.org as OrgId);
      if (!org) return apiError("not_found", "Organization not found", 404);
      if (!ledger.orgRole(org.id, user.id)) return apiError("forbidden", "You are not a member of that organization", 403);
    } else {
      org = ledger.orgsFor(user.id).data[0];
      if (!org && ledger.listOrgs().data.length === 0) {
        org = ledger.createOrg(`${name}'s organization`, user.id);
      }
    }
    const created = ledger.createLogin({ user: user.id, org: org?.id, ttlMs: cfg.oidc.sessionHours * 3_600_000 });
    flush();
    const login = ledger.sessionBySecret(created.secret)!;
    return json({ token: tokenForLogin(login), secret: created.secret, user, org, role: login.role }, 201);
  }
  if (path === "/v1/auth/session" && method === "DELETE") {
    if (auth?.token?.kind !== "session") return apiError("forbidden", "A session is required", 403);
    const revoked = ledger.revokeSession(auth.token.id.replace(/^tok_/, ""));
    flush();
    return json({ revoked });
  }

  // ───────── organizations, members and invitations ─────────
  if (path === "/v1/orgs" && method === "GET") {
    if (auth?.token?.kind === "session" && auth.token.user) return json(ledger.orgsFor(auth.token.user));
    return json(ledger.listOrgs());
  }
  if (path === "/v1/orgs" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.name !== "string" || !body.name.trim()) {
      return apiError("bad_request", "name must be a non-empty string", 400);
    }
    const owner = auth?.token?.kind === "session" ? auth.token.user : undefined;
    const org = ledger.createOrg(body.name.trim(), owner);
    // Creating the first organization also selects it for this session.
    if (auth?.token?.kind === "session" && !auth.token.org) {
      ledger.setLoginOrg(auth.token.id.replace(/^tok_/, ""), org.id);
    }
    flush();
    return json(org, 201);
  }
  if (path === "/v1/invitations:accept" && method === "POST") {
    if (auth?.token?.kind !== "session" || !auth.token.user) {
      return apiError("forbidden", "Sign in to accept an invitation", 403);
    }
    const body = await readBody(req);
    if (!body || typeof body.token !== "string" || !body.token.trim()) {
      return apiError("bad_request", "token is required", 400);
    }
    const invitation = ledger.invitationBySecret(body.token);
    if (!invitation) return apiError("not_found", "Invitation not found", 404);
    if (invitation.acceptedAt) return apiError("bad_request", "This invitation was already used", 400);
    if (invitation.expiresAt <= ledger.clock.now()) return apiError("bad_request", "This invitation has expired", 400);
    const user = ledger.user(auth.token.user)!;
    if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
      return apiError("forbidden", "This invitation is for a different email", 403);
    }
    if (ledger.orgRole(invitation.org, user.id)) return apiError("bad_request", "You are already a member", 400);
    try {
      const member = ledger.acceptInvitation(invitation.id, user.id, invitation.role);
      // Joining an organization selects it for a session that had none.
      if (!auth.token.org) ledger.setLoginOrg(auth.token.id.replace(/^tok_/, ""), invitation.org);
      flush();
      return json(member);
    } catch (error) {
      return apiError("bad_request", error instanceof Error ? error.message : String(error), 400);
    }
  }
  const orgLeave = /^\/v1\/orgs\/([^/:]+):leave$/.exec(path);
  if (orgLeave && method === "POST") {
    if (auth?.token?.kind !== "session" || !auth.token.user) {
      return apiError("forbidden", "A hosted session is required", 403);
    }
    const checked = requireOrgRole(auth, decodeURIComponent(orgLeave[1]!) as OrgId, "viewer");
    if (checked instanceof Response) return checked;
    const user = auth.token.user;
    if (checked.role === "owner" && ledger.countOrgOwners(checked.org.id) === 1) {
      return apiError("bad_request", "An organization must keep at least one owner", 400);
    }
    ledger.removeOrgMember(checked.org.id, user);
    flush();
    return json({ left: true });
  }
  const orgInvite = /^\/v1\/orgs\/([^/:]+):invite$/.exec(path);
  if (orgInvite && method === "POST") {
    const checked = requireOrgRole(auth, decodeURIComponent(orgInvite[1]!) as OrgId, "admin");
    if (checked instanceof Response) return checked;
    const body = await readBody(req);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return apiError("bad_request", "email is required", 400);
    if (!isRole(body?.role)) return apiError("bad_request", "role must be owner, admin, member or viewer", 400);
    if (!canGrant(checked.role, body.role)) {
      return apiError("forbidden", `The ${checked.role} role cannot invite a ${body.role}`, 403);
    }
    const hours = body?.expiresInHours === undefined ? 168 : Number(body.expiresInHours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
      return apiError("bad_request", "expiresInHours must be between 1 and 720", 400);
    }
    const { invitation, secret } = ledger.createInvitation({
      org: checked.org.id, email, role: body.role, ttlMs: hours * 3_600_000,
    });
    flush();
    const base = cfg.publicUrl ?? `http://${cfg.host}:${cfg.port}`;
    return json({
      invitation, token: secret, link: `${base}/?invite=${encodeURIComponent(secret)}`,
    }, 201);
  }
  const orgMembers = /^\/v1\/orgs\/([^/]+)\/members$/.exec(path);
  if (orgMembers && method === "GET") {
    const checked = requireOrgRole(auth, decodeURIComponent(orgMembers[1]!) as OrgId, "viewer");
    if (checked instanceof Response) return checked;
    return json(ledger.listOrgMembers(checked.org.id));
  }
  const orgMember = /^\/v1\/orgs\/([^/]+)\/members\/([^/]+)$/.exec(path);
  if (orgMember && (method === "PATCH" || method === "DELETE")) {
    const checked = requireOrgRole(auth, decodeURIComponent(orgMember[1]!) as OrgId, "admin");
    if (checked instanceof Response) return checked;
    const targetId = decodeURIComponent(orgMember[2]!) as UserId;
    const target = ledger.getOrgMember(checked.org.id, targetId);
    if (!target) return apiError("not_found", "Member not found", 404);
    if (checked.role !== "owner" && !outranks(checked.role, target.role)) {
      return apiError("forbidden", "That member holds an equal or higher role", 403);
    }
    if (method === "DELETE") {
      if (target.role === "owner" && ledger.countOrgOwners(checked.org.id) === 1) {
        return apiError("bad_request", "An organization must keep at least one owner", 400);
      }
      ledger.removeOrgMember(checked.org.id, targetId);
      flush();
      return json({ removed: true });
    }
    const body = await readBody(req);
    if (!isRole(body?.role)) return apiError("bad_request", "role must be owner, admin, member or viewer", 400);
    if (!canGrant(checked.role, body.role)) {
      return apiError("forbidden", `The ${checked.role} role cannot grant ${body.role}`, 403);
    }
    if (target.role === "owner" && body.role !== "owner" && ledger.countOrgOwners(checked.org.id) === 1) {
      return apiError("bad_request", "An organization must keep at least one owner", 400);
    }
    const member = ledger.setOrgRole(checked.org.id, targetId, body.role);
    flush();
    return json(member);
  }
  const orgInvitations = /^\/v1\/orgs\/([^/]+)\/invitations$/.exec(path);
  if (orgInvitations && method === "GET") {
    const checked = requireOrgRole(auth, decodeURIComponent(orgInvitations[1]!) as OrgId, "admin");
    if (checked instanceof Response) return checked;
    return json(ledger.listInvitations(checked.org.id));
  }
  const orgInvitation = /^\/v1\/orgs\/([^/]+)\/invitations\/([^/]+)$/.exec(path);
  if (orgInvitation && method === "DELETE") {
    const checked = requireOrgRole(auth, decodeURIComponent(orgInvitation[1]!) as OrgId, "admin");
    if (checked instanceof Response) return checked;
    const removed = ledger.revokeInvitation(checked.org.id, decodeURIComponent(orgInvitation[2]!) as InvitationId);
    if (!removed) return apiError("not_found", "Invitation not found", 404);
    flush();
    return json({ removed: true });
  }
  const orgMatch = /^\/v1\/orgs\/([^/]+)$/.exec(path);
  if (orgMatch && (method === "GET" || method === "PATCH")) {
    const id = decodeURIComponent(orgMatch[1]!) as OrgId;
    const checked = requireOrgRole(auth, id, method === "PATCH" ? "admin" : "viewer");
    if (checked instanceof Response) return checked;
    if (method === "GET") return json(checked.org);
    const body = await readBody(req);
    if (!body) return apiError("bad_request", "Expected a JSON object", 400);
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim()) return apiError("bad_request", "name must be a non-empty string", 400);
      ledger.renameOrg(id, body.name.trim());
    }
    if (body.workspaces !== undefined) {
      if (!Array.isArray(body.workspaces)) return apiError("bad_request", "workspaces must be a list", 400);
      const ids: WorkspaceId[] = [];
      for (const value of body.workspaces) {
        if (typeof value !== "string" || !ledger.getWorkspace(value as WorkspaceId)) {
          return apiError("bad_request", `Unknown workspace ${String(value)}`, 400);
        }
        const ownerOrg = ledger.orgWorkspaceOwner(value as WorkspaceId);
        if (ownerOrg && ownerOrg !== id) {
          return apiError("forbidden", "That workspace belongs to another organization", 403);
        }
        ids.push(value as WorkspaceId);
      }
      ledger.setOrgWorkspaces(id, ids);
    }
    flush();
    return json(ledger.getOrg(id));
  }
  if (path === "/v1/tokens" && method === "GET") return json(ledger.listTokens());
  if (path === "/v1/tokens" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.name !== "string" || !body.name.trim()) {
      return apiError("bad_request", "name is required", 400);
    }
    const kind = body.kind === "runner" ? "runner" : "owner";
    const scopes = Array.isArray(body.scopes)
      ? body.scopes.filter((scope): scope is Token["scopes"][number] => typeof scope === "string")
      : kind === "runner"
        ? (["runner"] as Token["scopes"])
        : (["read", "write", "admin"] as Token["scopes"]);
    const workspaces = body.workspaces === "*" || body.workspaces === undefined ? "*" : Array.isArray(body.workspaces) ? body.workspaces.filter((value): value is WorkspaceId => typeof value === "string") : "*";
    // A runner token is inert unless it names a live run and the fence that run
    // currently holds. Minting one for an ended or superseded run is refused.
    let run: Run["id"] | undefined;
    let fence: number | undefined;
    if (kind === "runner" && body.run === undefined) {
      return apiError("bad_request", "a runner token must name a live run and fence", 400);
    }
    if (body.run !== undefined) {
      if (typeof body.run !== "string" || !Number.isInteger(body.fence)) {
        return apiError("bad_request", "run and an integer fence are required together", 400);
      }
      const live = ledger.getRun(body.run as Run["id"]);
      if (!live || live.state === "ended" || live.lease.fence !== body.fence) {
        return apiError("bad_request", "run must be live and the fence must match", 400);
      }
      run = live.id;
      fence = live.lease.fence;
    }
    const result = ledger.createToken({
      name: body.name.trim(),
      kind,
      scopes,
      workspaces,
      expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : undefined,
      run,
      fence,
    });
    flush();
    return json(result, 201);
  }
  const tokenMatch = /^\/v1\/tokens\/([^/:]+)$/.exec(path);
  if (tokenMatch && method === "DELETE") {
    const removed = ledger.revokeToken(decodeURIComponent(tokenMatch[1]!) as Token["id"]);
    flush();
    return json({ revoked: removed });
  }
  if (path === "/v1/exports" && method === "POST") {
    const body = await readBody(req);
    if (!body || body.kind !== "workspace" || typeof body.workspace !== "string") {
      return apiError("bad_request", "Only workspace exports are supported here", 400);
    }
    const include = Array.isArray(body.include)
      ? body.include.filter((value): value is "ledger" | "notes" | "config" | "skills" =>
        value === "ledger" || value === "notes" || value === "config" || value === "skills")
      : (["ledger", "notes", "config"] as Array<"ledger" | "notes" | "config" | "skills">);
    const job = ledger.createExport(body.workspace as WorkspaceId, { kind: "workspace", workspace: body.workspace as WorkspaceId, include });
    flush();
    return json({ ...job, url: `/v1/exports/${job.id}/download` }, 201);
  }
  const exportMatch = /^\/v1\/exports\/([^/]+)(\/download)?$/.exec(path);
  if (exportMatch && method === "GET") {
    const job = ledger.getExport(decodeURIComponent(exportMatch[1]!) as never);
    if (!job) return apiError("not_found", "Export not found", 404);
    if (exportMatch[2]) {
      const payload = ledger.exportPayload(job.id);
      if (!payload) return apiError("not_found", "Export payload missing", 404);
      return new Response(payload, {
        headers: {
          "content-type": "application/json",
          "content-disposition": `attachment; filename="obot-${job.id}.json"`,
          ...CORS,
        },
      });
    }
    return json({ ...job, url: `/v1/exports/${job.id}/download` });
  }
  if (path === "/v1/imports" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.url !== "string" || typeof body.sha256 !== "string" || typeof body.name !== "string" || !body.name.trim()) {
      return apiError("bad_request", "url, sha256 and name are required", 400);
    }
    let payload: string | undefined;
    const local = /^\/v1\/exports\/([^/]+)\/download$/.exec(body.url);
    if (local) payload = ledger.exportPayload(decodeURIComponent(local[1]!) as never);
    if (!payload) {
      const target = body.url.startsWith("/") ? new URL(body.url, url.origin).toString() : body.url;
      const response = await fetch(target);
      if (!response.ok) return apiError("bad_request", `Export fetch failed: ${response.status}`, 400);
      payload = await response.text();
    }
    if (hash(payload) !== body.sha256.toLowerCase()) {
      return apiError("bad_request", "Checksum mismatch", 400);
    }
    let snapshot: Record<string, unknown>;
    try { snapshot = JSON.parse(payload) as Record<string, unknown>; }
    catch { return apiError("bad_request", "Export is not valid JSON", 400); }
    try {
      const workspace = ledger.importWorkspace(snapshot, body.name.trim());
      flush();
      return json(workspace, 201);
    } catch (error) {
      const message = String(error);
      if (message.includes("invalid_export")) return apiError("bad_request", "Invalid export format", 400);
      return apiError("bad_request", message, 400);
    }
  }
  if (path === "/v1/runs" && method === "GET") {
    return json({
      data: ledger.listAllRuns({
        workspace: (url.searchParams.get("workspace") as WorkspaceId | null) ?? undefined,
        task: (url.searchParams.get("task") as Task["id"] | null) ?? undefined,
      }),
    });
  }
  const entryMatch = /^\/v1\/entries\/([^/:]+)(?::redact)?$/.exec(path);
  if (entryMatch) {
    const id = decodeURIComponent(entryMatch[1]!);
    if (entryMatch[0].endsWith(":redact") && method === "POST") {
      const body = await readBody(req);
      const reason = body && typeof body.reason === "string" ? body.reason : "owner request";
      const redacted = ledger.redactEntry(id, reason);
      if (!redacted) return apiError("not_found", "Entry not found", 404);
      flush();
      return json(redacted);
    }
    if (method === "GET") {
      const entry = ledger.entryById(id);
      if (!entry) return apiError("not_found", "Entry not found", 404);
      return json(entry);
    }
  }
  if (path === "/v1/usage" && method === "GET") {
    const workspace = url.searchParams.get("workspace") as WorkspaceId | null;
    return json(ledger.usage({
      workspace: workspace ?? undefined,
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
    }));
  }
  // ───────── outbound webhooks, delivery queue and notification prefs ─────────

  if (path === "/v1/webhooks" && method === "GET") return json(ledger.listWebhooks());
  if (path === "/v1/webhooks" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.url !== "string" || !Array.isArray(body.events)) {
      return apiError("bad_request", "url and events are required", 400);
    }
    try {
      const created = outbox.register({
        url: body.url,
        events: body.events.filter((event): event is string => typeof event === "string"),
      });
      // The secret is returned exactly once; the list shows a fingerprint.
      return json(created, 201);
    } catch (error) {
      return apiError("bad_request", error instanceof Error ? error.message : String(error), 400);
    }
  }
  const webhookMatch = /^\/v1\/webhooks\/([^/]+)$/.exec(path);
  if (webhookMatch && method === "DELETE") {
    const removed = ledger.deleteWebhook(decodeURIComponent(webhookMatch[1]!) as WebhookId);
    if (!removed) return apiError("not_found", "Webhook not found", 404);
    return json({ removed: true });
  }

  if (path === "/v1/outbox" && method === "GET") {
    const state = url.searchParams.get("state") as Delivery["state"] | null;
    return json(ledger.listDeliveries(state ? { state } : {}));
  }
  const deliveryRetry = /^\/v1\/outbox\/([^/:]+):retry$/.exec(path);
  if (deliveryRetry && method === "POST") {
    const delivery = await outbox.retry(decodeURIComponent(deliveryRetry[1]!) as DeliveryId);
    if (!delivery) return apiError("not_found", "Delivery not found", 404);
    flush();
    return json(delivery);
  }

  if (path === "/v1/notifications" && method === "GET") return json(ledger.notificationPrefs());
  if (path === "/v1/notifications" && method === "PUT") {
    const body = await readBody(req);
    const parsed = parseNotificationPrefs(body);
    if (!parsed.ok) return apiError("bad_request", parsed.reason, 400);
    ledger.setPrefs("notifications", parsed.prefs);
    return json(ledger.notificationPrefs());
  }

  if (path === "/v1/metrics" && method === "GET") {
    const open = ledger.listAttention({ state: "open" }).data.length;
    return new Response([
      `obot_events_total ${ledger.latestSeq()}`,
      `obot_attention_open ${open}`,
      `obot_stuck_runs ${ledger.stuckRuns(cfg.watchdogMs).length}`,
      "",
    ].join("\n"), { headers: { "content-type": "text/plain; charset=utf-8", ...CORS } });
  }

  // ───────── workspaces & chat ─────────

  if (path === "/v1/bootstrap" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.name !== "string" || !body.name.trim()) {
      return apiError("bad_request", "name must be a non-empty string", 400);
    }
    if (auth?.token?.kind === "session" && !auth.token.org) {
      return apiError("forbidden", "Create or join an organization before creating a workspace", 403);
    }
    const name = body.name.trim();
    const own = (workspace: Workspace): void => {
      if (auth?.token?.kind === "session" && auth.token.org) ledger.addOrgWorkspace(auth.token.org, workspace.id);
    };
    if (body.demo === false) {
      const workspace = ledger.createWorkspace(name, "app");
      own(workspace);
      flush();
      return json({
        workspace,
        rooms: ledger.rooms(workspace.id),
        agents: ledger.listAgents(workspace.id).data,
        tasks: [],
        notes: [],
      }, 201);
    }
    const result = seedDemo(ledger, memory, name);
    own(result.workspace);
    flush();
    return json(result, 201);
  }

  if (path === "/v1/workspaces" && method === "GET") {
    const all = ledger.listWorkspaces();
    // A hosted session sees exactly the workspaces its organization shares.
    if (auth?.token?.kind === "session") {
      const allowed = auth.token.workspaces as WorkspaceId[];
      return json({ data: all.data.filter((workspace) => allowed.includes(workspace.id)) });
    }
    return json(all);
  }
  if (path === "/v1/workspaces" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.name !== "string" || !body.name.trim()) {
      return apiError("bad_request", "name must be a non-empty string", 400);
    }
    if (auth?.token?.kind === "session" && !auth.token.org) {
      return apiError("forbidden", "Create or join an organization before creating a workspace", 403);
    }
    const kind = body.kind;
    const workspaceKind: Workspace["kind"] = kind === "personal" || kind === "project" ? kind : "app";
    const workspace = ledger.createWorkspace(body.name.trim(), workspaceKind);
    if (auth?.token?.kind === "session" && auth.token.org) ledger.addOrgWorkspace(auth.token.org, workspace.id);
    flush();
    return json(workspace, 201);
  }

  const wsMatch = /^\/v1\/workspaces\/([^/]+)$/.exec(path);
  if (wsMatch) {
    const ws = ledger.getWorkspace(decodeURIComponent(wsMatch[1]!) as WorkspaceId);
    if (!ws) return apiError("not_found", "Workspace not found", 404);
    if (method === "GET") return json(ws);
    if (method === "PATCH") {
      const body = await readBody(req);
      if (!body) return apiError("bad_request", "Expected a JSON object", 400);
      if (typeof body.name === "string" && body.name.trim()) {
        ledger.db.query("UPDATE workspaces SET name = ? WHERE id = ?").run(body.name.trim(), ws.id);
      }
      if (body.budget === null) {
        ledger.setWorkspaceBudget(ws.id, undefined);
      } else if (body.budget !== undefined) {
        const parsed = parseBudget(body.budget);
        if (!parsed.ok) return apiError("bad_request", parsed.reason, 400);
        ledger.setWorkspaceBudget(ws.id, parsed.budget);
      }
      flush();
      return json(ledger.getWorkspace(ws.id));
    }
  }

  // ───────── chat attachments ─────────

  if (path === "/v1/attachments" && method === "POST") {
    const body = await readBody(req);
    if (!body) return apiError("bad_request", "Expected a JSON object", 400);
    try {
      return json(saveAttachment(attachmentsDir, body), 201);
    } catch (cause) {
      return apiError("bad_request", cause instanceof Error ? cause.message : String(cause), 400);
    }
  }
  const attachmentMatch = /^\/v1\/attachments\/(att_[a-f0-9]{32})$/.exec(path);
  if (attachmentMatch && method === "GET") {
    const stored = readAttachment(attachmentsDir, attachmentMatch[1]!);
    if (!stored) return apiError("not_found", "Attachment not found", 404);
    return new Response(new Uint8Array(stored.bytes), {
      headers: { "content-type": stored.mime, "cache-control": "private, max-age=3600", ...CORS },
    });
  }

  // ───────── rooms and DMs ─────────

  if (path === "/v1/rooms" && method === "GET") {
    const ws = url.searchParams.get("workspace") as WorkspaceId | null;
    return json({ data: ledger.rooms(ws ?? undefined) });
  }
  if (path === "/v1/rooms" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.workspace !== "string") {
      return apiError("bad_request", "workspace is required", 400);
    }
    try {
      const room = ledger.createRoom({
        workspace: body.workspace as WorkspaceId,
        name: typeof body.name === "string" ? body.name : undefined,
        kind: body.kind === "dm" ? "dm" : "room",
        lead: typeof body.lead === "string" ? body.lead as Agent["id"] : undefined,
        members: Array.isArray(body.members) ? body.members.filter((value): value is Agent["id"] => typeof value === "string") : [],
      });
      flush();
      return json(room, 201);
    } catch (error) {
      return apiError("bad_request", String(error).slice(0, 300), 400);
    }
  }

  const roomStreamMatch = /^\/v1\/rooms\/([^/]+)\/stream$/.exec(path);
  if (roomStreamMatch && method === "GET") {
    const room = ledger.getRoom(decodeURIComponent(roomStreamMatch[1]!) as RoomId);
    if (!room) return apiError("not_found", "Room not found", 404);
    return roomSse(room.id, streamHub);
  }

  const roomChatMatch = /^\/v1\/rooms\/([^/]+)\/chat$/.exec(path);
  if (roomChatMatch) {
    const roomId = decodeURIComponent(roomChatMatch[1]!) as RoomId;
    const room = ledger.getRoom(roomId);
    if (!room) return apiError("not_found", "Room not found", 404);
    if (method === "GET") {
      const after = Number(url.searchParams.get("after") ?? 0) || 0;
      const tail = url.searchParams.get("tail") === "1";
      const page: Page<ChatMessage> = tail
        ? ledger.chatTail(room.workspace, limit(url), room.id)
        : ledger.chat(room.workspace, after, limit(url), room.id);
      return json(page);
    }
    if (method === "POST") return chat(room.workspace, req, room.id);
  }

  const roomInterruptMatch = /^\/v1\/rooms\/([^/]+)\/chat:interrupt$/.exec(path);
  if (roomInterruptMatch && method === "POST") {
    const room = ledger.getRoom(decodeURIComponent(roomInterruptMatch[1]!) as RoomId);
    if (!room) return apiError("not_found", "Room not found", 404);
    const body = await readBody(req);
    const turnId = body && typeof body.turnId === "string" ? body.turnId : undefined;
    const result = await chatService.interrupt({ workspace: room.workspace, room: room.id, turnId });
    flush();
    return json(result);
  }

  const roomMatch = /^\/v1\/rooms\/([^/:]+)$/.exec(path);
  if (roomMatch) {
    const roomId = decodeURIComponent(roomMatch[1]!) as RoomId;
    if (method === "GET") {
      const room = ledger.getRoom(roomId);
      return room ? json(room) : apiError("not_found", "Room not found", 404);
    }
    if (method === "PATCH") {
      const body = await readBody(req);
      if (!body) return apiError("bad_request", "Expected a JSON object", 400);
      try {
        const room = ledger.updateRoom(roomId, {
          name: typeof body.name === "string" ? body.name : undefined,
          lead: typeof body.lead === "string" ? body.lead as Agent["id"] : undefined,
          members: Array.isArray(body.members) ? body.members.filter((value): value is Agent["id"] => typeof value === "string") : undefined,
        });
        if (!room) return apiError("not_found", "Room not found", 404);
        flush();
        return json(room);
      } catch (error) {
        return apiError("bad_request", String(error).slice(0, 300), 400);
      }
    }
    if (method === "DELETE") {
      const removed = ledger.deleteRoom(roomId);
      flush();
      return json({ removed });
    }
  }

  const roomPresenceMatch = /^\/v1\/rooms\/([^/]+)\/presence$/.exec(path);
  if (roomPresenceMatch && method === "GET") {
    const presence = chatService.presence(decodeURIComponent(roomPresenceMatch[1]!) as RoomId);
    return presence ? json(presence) : apiError("not_found", "Room not found", 404);
  }

  const chatInterruptMatch = /^\/v1\/workspaces\/([^/]+)\/chat:interrupt$/.exec(path);
  if (chatInterruptMatch && method === "POST") {
    const ws = decodeURIComponent(chatInterruptMatch[1]!) as WorkspaceId;
    const body = await readBody(req);
    const turnId = body && typeof body.turnId === "string" ? body.turnId : undefined;
    const result = await chatService.interrupt({ workspace: ws, room: ledger.ensureLobby(ws).id, turnId });
    flush();
    return json(result);
  }

  const chatMatch = /^\/v1\/workspaces\/([^/]+)\/chat$/.exec(path);
  if (chatMatch) {
    const ws = decodeURIComponent(chatMatch[1]!) as WorkspaceId;
    if (method === "GET") {
      const after = Number(url.searchParams.get("after") ?? 0) || 0;
      const tail = url.searchParams.get("tail") === "1";
      const room = ledger.ensureLobby(ws).id;
      const page: Page<ChatMessage> = tail ? ledger.chatTail(ws, limit(url), room) : ledger.chat(ws, after, limit(url), room);
      return json(page);
    }
    if (method === "POST") return chat(ws, req);
  }

  if (path === "/v1/feed" && method === "GET") {
    const wsParam = url.searchParams.get("workspace");
    const after = Number(url.searchParams.get("after") ?? 0) || 0;
    const page: Page<FeedItem> = ledger.feed(wsParam ? (wsParam as WorkspaceId) : undefined, after);
    return json(page);
  }

  if (path === "/v1/entries" && method === "GET") {
    const workspace = url.searchParams.get("workspace") as WorkspaceId | null;
    if (!workspace) return apiError("bad_request", "workspace is required", 400);
    const after = Number(url.searchParams.get("after") ?? 0);
    const kinds = url.searchParams.getAll("kinds").flatMap((value) => value.split(",")).filter(Boolean);
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const data = ledger.listEntries({
      workspace,
      ...(Number.isFinite(after) && after > 0 ? { after } : {}),
      ...(kinds.length ? { kinds } : {}),
      ...(url.searchParams.get("trust") ? { trust: url.searchParams.get("trust")! } : {}),
      ...(Number.isFinite(limit) ? { limit } : {}),
    });
    return json({ data });
  }

  if (path === "/v1/entries" && method === "POST") {
    const body = await readBody(req);
    if (
      !body || typeof body.workspace !== "string"
      || (body.kind !== "observation" && body.kind !== "decision")
      || typeof body.text !== "string" || !body.text.trim()
    ) {
      return apiError("bad_request", "workspace, kind (observation or decision) and text are required", 400);
    }
    const scope = body.scope as Scope | undefined;
    if (!scope || typeof scope !== "object" || typeof scope.kind !== "string") {
      return apiError("bad_request", "scope is required", 400);
    }
    if (scope.kind === "task" && !ledger.getTask(scope.task)) return apiError("not_found", "Task not found", 404);
    if (scope.kind === "agent" && !ledger.getAgent(scope.agent)) return apiError("not_found", "Agent not found", 404);
    const entry = ledger.appendLedgerEntry({
      workspace: body.workspace as WorkspaceId,
      kind: body.kind,
      actor: "owner",
      text: body.text.trim(),
      scope,
      threads: Array.isArray(body.threads) ? body.threads.filter((value): value is string => typeof value === "string") : [],
      refs: Array.isArray(body.refs) ? body.refs.filter((value): value is EntryId => typeof value === "string") : [],
    });
    flush();
    return json(entry, 201);
  }

  // ───────── memory: notes, recall, consolidation ─────────

  if (path === "/v1/proposals" && method === "GET") {
    const workspace = url.searchParams.get("workspace") as WorkspaceId | undefined;
    if (!workspace) return apiError("bad_request", "workspace is required", 400);
    return json({ data: ledger.listEntries({ workspace, kinds: ["memory_proposal"] }) });
  }
  if (path === "/v1/notes" && method === "GET") {
    const workspace = url.searchParams.get("workspace") as WorkspaceId | null;
    if (!workspace) return apiError("bad_request", "workspace is required", 400);
    const status = (url.searchParams.get("status") ?? undefined) as Note["status"] | undefined;
    const pathFilter = url.searchParams.get("path") ?? undefined;
    return json(ledger.listNotes({ workspace, status, path: pathFilter }));
  }

  if (path === "/v1/memory/graph" && method === "GET") {
    const workspace = url.searchParams.get("workspace") as WorkspaceId | null;
    if (!workspace) return apiError("bad_request", "workspace is required", 400);
    if (!ledger.getWorkspace(workspace)) return apiError("not_found", "Workspace not found", 404);
    return json(memory.graph(workspace, url.searchParams.get("root") ?? undefined));
  }

  const noteVersionsMatch = /^\/v1\/notes\/([^/:]+)\/versions$/.exec(path);
  if (noteVersionsMatch && method === "GET") {
    const id = decodeURIComponent(noteVersionsMatch[1]!) as Note["id"];
    if (!ledger.note(id)) return apiError("not_found", "Note not found", 404);
    return json(ledger.noteVersions(id));
  }

  const noteRetireMatch = /^\/v1\/notes\/([^/:]+):retire$/.exec(path);
  if (noteRetireMatch && method === "POST") {
    const id = decodeURIComponent(noteRetireMatch[1]!) as Note["id"];
    const body = await readBody(req);
    const note = ledger.retireNote(id, typeof body?.reason === "string" ? body.reason : undefined);
    if (!note) return apiError("not_found", "Note not found", 404);
    flush();
    return json(note);
  }

  const noteMatch = /^\/v1\/notes\/([^/:]+)$/.exec(path);
  if (noteMatch) {
    const id = decodeURIComponent(noteMatch[1]!) as Note["id"];
    if (method === "GET") {
      const note = ledger.note(id);
      return note ? json(note) : apiError("not_found", "Note not found", 404);
    }
    if (method === "PUT") {
      const body = await readBody(req);
      if (!body || typeof body.workspace !== "string" || typeof body.path !== "string" || typeof body.text !== "string") {
        return apiError("bad_request", "workspace, path and text are required", 400);
      }
      const current = ledger.note(id);
      if (body.ifSha256 && current && body.ifSha256 !== current.sha256) {
        return apiError("precondition_failed", "Note changed since it was read", 412);
      }
      const note = ledger.upsertNote({
        id,
        workspace: body.workspace as WorkspaceId,
        path: body.path,
        scope: (body.scope as Scope) ?? current?.scope ?? { kind: "workspace" },
        pinned: body.pinned === undefined ? current?.pinned ?? false : Boolean(body.pinned),
        text: body.text,
        cites: Array.isArray(body.cites) ? body.cites.filter((cite): cite is EntryId => typeof cite === "string") : current?.cites ?? [],
        status: "active",
        writtenBy: { kind: "owner" },
      });
      flush();
      return json(note);
    }
  }

  if (path === "/v1/recall" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.workspace !== "string" || typeof body.query !== "string") {
      return apiError("bad_request", "workspace and query are required", 400);
    }
    const hits: RecallHit[] = memory.recall(body.workspace as WorkspaceId, body.query, {
      limit: Number(body.limit ?? 12) || 12,
      scope: body.scope as Scope | undefined,
    });
    return json(hits);
  }

  if (path === "/v1/query" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.workspace !== "string" || typeof body.sql !== "string") {
      return apiError("bad_request", "workspace and sql are required", 400);
    }
    if (!ledger.getWorkspace(body.workspace as WorkspaceId)) {
      return apiError("not_found", "Workspace not found", 404);
    }
    try {
      return json(runReadOnly(ledger.db, body.sql));
    } catch (error) {
      if (error instanceof QueryError) return apiError("bad_request", error.message, 400);
      throw error;
    }
  }

  if (path === "/v1/consolidations" && method === "GET") {
    const workspace = url.searchParams.get("workspace") as WorkspaceId | null;
    if (!workspace) return apiError("bad_request", "workspace is required", 400);
    const state = (url.searchParams.get("state") ?? undefined) as Consolidation["state"] | undefined;
    return json(ledger.listConsolidations({ workspace, state }));
  }
  if (path === "/v1/consolidations" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.workspace !== "string") return apiError("bad_request", "workspace is required", 400);
    const consolidation = await memory.dream(body.workspace as WorkspaceId, "manual", { autoAdopt: true });
    flush();
    return json(consolidation, 201);
  }

  const consolidationAdoptMatch = /^\/v1\/consolidations\/([^/:]+):adopt$/.exec(path);
  if (consolidationAdoptMatch && method === "POST") {
    const result = memory.adopt(decodeURIComponent(consolidationAdoptMatch[1]!) as Consolidation["id"]);
    if (!result) return apiError("not_found", "Consolidation not found", 404);
    flush();
    return json(result);
  }

  const consolidationRejectMatch = /^\/v1\/consolidations\/([^/:]+):reject$/.exec(path);
  if (consolidationRejectMatch && method === "POST") {
    const body = await readBody(req);
    const consolidation = memory.reject(
      decodeURIComponent(consolidationRejectMatch[1]!) as Consolidation["id"],
      typeof body?.reason === "string" ? body.reason : "rejected by owner",
    );
    if (!consolidation) return apiError("not_found", "Consolidation not found", 404);
    flush();
    return json(consolidation);
  }

  const consolidationMatch = /^\/v1\/consolidations\/([^/:]+)$/.exec(path);
  if (consolidationMatch && method === "GET") {
    const consolidation = ledger.getConsolidation(decodeURIComponent(consolidationMatch[1]!) as Consolidation["id"]);
    return consolidation ? json(consolidation) : apiError("not_found", "Consolidation not found", 404);
  }

  if (path === "/v1/stream" && method === "GET") return sse(req, url);

  // ───────── agents & roles ─────────

  if (path === "/v1/agents" && method === "GET") {
    const ws = url.searchParams.get("workspace") as WorkspaceId | null;
    return json(ledger.listAgents(ws ?? undefined));
  }
  if (path === "/v1/agents" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.workspace !== "string" || typeof body.name !== "string" || typeof body.soul !== "string") {
      return apiError("bad_request", "workspace, name and soul are required", 400);
    }
    const agent = ledger.createAgent({
      workspace: body.workspace as WorkspaceId,
      name: body.name,
      soul: body.soul,
      parent: typeof body.parent === "string" ? body.parent as Agent["id"] : undefined,
      skills: Array.isArray(body.skills) ? body.skills as Agent["skills"] : undefined,
      plugins: Array.isArray(body.plugins) ? body.plugins as Agent["plugins"] : undefined,
      subscriptions: Array.isArray(body.subscriptions) ? body.subscriptions as Agent["subscriptions"] : undefined,
      chat: body.chat && typeof body.chat === "object" ? body.chat as Agent["chat"] : undefined,
    });
    flush();
    return json(agent, 201);
  }

  const manifestMatch = /^\/v1\/agents\/([^/]+)\/manifest$/.exec(path);
  if (manifestMatch) {
    const id = decodeURIComponent(manifestMatch[1]!) as Agent["id"];
    if (method === "GET") {
      const manifest = ledger.manifest(id);
      return manifest ? json(manifest) : apiError("not_found", "Agent not found", 404);
    }
    if (method === "PUT") {
      const body = await readBody(req);
      if (!body) return apiError("bad_request", "Expected a JSON object", 400);
      try {
        const manifest = ledger.putManifest(id, {
          parent: body.parent === null ? null : typeof body.parent === "string" ? body.parent as Agent["id"] : undefined,
          skills: Array.isArray(body.skills) ? body.skills as Agent["skills"] : undefined,
          plugins: Array.isArray(body.plugins) ? body.plugins as Agent["plugins"] : undefined,
          subscriptions: Array.isArray(body.subscriptions) ? body.subscriptions as Agent["subscriptions"] : undefined,
        });
        if (!manifest) return apiError("not_found", "Agent not found", 404);
        flush();
        return json(manifest);
      } catch (error) {
        return apiError("bad_request", String(error).slice(0, 300), 400);
      }
    }
  }

  const surfaceMatch = /^\/v1\/agents\/([^/]+)\/surface$/.exec(path);
  if (surfaceMatch) {
    const id = decodeURIComponent(surfaceMatch[1]!) as Agent["id"];
    if (method === "GET") {
      const surface = ledger.agentSurface(id);
      return surface ? json(surface) : apiError("not_found", "No pinned surface for this agent", 404);
    }
    if (method === "PUT") {
      const body = await readBody(req);
      if (!body || !Array.isArray(body.messages)) return apiError("bad_request", "messages must be an array", 400);
      if (JSON.stringify(body.messages).length > 200_000) return apiError("payload_too_large", "surface exceeds 200 KB", 413);
      const surface = ledger.putAgentSurface(id, body.messages);
      if (!surface) return apiError("not_found", "Agent not found", 404);
      flush();
      return json(surface);
    }
    if (method === "DELETE") {
      const removed = ledger.deleteAgentSurface(id);
      flush();
      return json({ removed });
    }
  }

  if (path === "/v1/agents:import" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.workspace !== "string" || !body.file || typeof body.file !== "object") {
      return apiError("bad_request", "workspace and file are required", 400);
    }
    try {
      const agent = ledger.importAgent(body.workspace as WorkspaceId, body.file as AgentFile, typeof body.name === "string" ? body.name : undefined);
      flush();
      return json(agent, 201);
    } catch (error) {
      const message = String(error);
      if (message.includes("invalid_agent_file")) return apiError("bad_request", "Invalid agent file", 400);
      return apiError("bad_request", message, 400);
    }
  }

  const agentMatch = /^\/v1\/agents\/([^/:]+)(?::(pause|resume|archive|spawn|child|export))?$/.exec(path);
  if (agentMatch) {
    const id = decodeURIComponent(agentMatch[1]!) as Agent["id"];
    const verb = agentMatch[2];
    if (verb === "export" && method === "GET") {
      const file = ledger.exportAgent(id);
      if (!file) return apiError("not_found", "Agent not found", 404);
      return json(file);
    }
    if (verb === "pause" && method === "POST") { ledger.setAgentState(id, "paused"); flush(); return json(ledger.getAgent(id)); }
    if (verb === "resume" && method === "POST") { ledger.setAgentState(id, "active"); flush(); return json(ledger.getAgent(id)); }
    if (verb === "archive" && method === "POST") { ledger.setAgentState(id, "archived"); flush(); return json(ledger.getAgent(id)); }
    if (verb === "spawn" && method === "POST") {
      const spawned = ledger.spawnAgent(id);
      if (!spawned) return apiError("not_found", "Agent not found", 404);
      flush();
      return json(spawned, 201);
    }
    if (verb === "child" && method === "POST") {
      const body = await readBody(req);
      if (!body || typeof body.name !== "string" || typeof body.soul !== "string") {
        return apiError("bad_request", "name and soul are required", 400);
      }
      try {
        const child = ledger.createChild(id, {
          name: body.name,
          soul: body.soul,
          skills: Array.isArray(body.skills) ? body.skills as Agent["skills"] : undefined,
          plugins: Array.isArray(body.plugins) ? body.plugins as Agent["plugins"] : undefined,
          subscriptions: Array.isArray(body.subscriptions) ? body.subscriptions as Agent["subscriptions"] : undefined,
          chat: body.chat && typeof body.chat === "object" ? body.chat as Agent["chat"] : undefined,
        });
        if (!child) return apiError("not_found", "Agent not found", 404);
        flush();
        return json(child, 201);
      } catch (error) {
        return apiError("bad_request", String(error).slice(0, 300), 400);
      }
    }
    if (method === "GET") {
      const agent = ledger.getAgent(id);
      if (!agent) return apiError("not_found", "Agent not found", 404);
      const tasks = ledger.listTasks({ agent: id }).data;
      return json({ ...agent, tasks: {
        open: tasks.filter((t) => t.state === "queued" || t.state === "running").length,
        waiting: tasks.filter((t) => t.state === "waiting").length,
        blocked: tasks.filter((t) => t.state === "blocked").length,
      } });
    }
    if (method === "PATCH") {
      const body = await readBody(req);
      if (!body) return apiError("bad_request", "Expected a JSON object", 400);
      let updated: Agent | undefined;
      try {
        updated = ledger.updateAgent(id, {
          name: typeof body.name === "string" ? body.name : undefined,
          soul: typeof body.soul === "string" ? body.soul : undefined,
          parent: typeof body.parent === "string" ? body.parent as Agent["id"] : undefined,
          skills: Array.isArray(body.skills) ? body.skills as Agent["skills"] : undefined,
          plugins: Array.isArray(body.plugins) ? body.plugins as Agent["plugins"] : undefined,
          subscriptions: Array.isArray(body.subscriptions) ? body.subscriptions as Agent["subscriptions"] : undefined,
          chat: body.chat && typeof body.chat === "object" ? body.chat as Partial<Agent["chat"]> : undefined,
        });
      } catch (error) {
        return apiError("bad_request", String(error).slice(0, 300), 400);
      }
      if (!updated) return apiError("not_found", "Agent not found", 404);
      flush();
      return json(updated);
    }
  }

  if (path === "/v1/roles" && method === "GET") return json(ledger.listRoles());
  const roleMatch = /^\/v1\/roles\/([^/]+)$/.exec(path);
  if (roleMatch) {
    const id = decodeURIComponent(roleMatch[1]!) as Role["id"];
    if (method === "GET") {
      const role = ledger.getRole(id);
      return role ? json(role) : apiError("not_found", "Role not found", 404);
    }
    if (method === "PUT") {
      const body = await readBody(req);
      if (!body || typeof body.instructions !== "string" || typeof body.name !== "string") {
        return apiError("bad_request", "name and instructions are required", 400);
      }
      const role = ledger.putRole({
        id,
        name: body.name,
        instructions: { text: body.instructions, version: 1, sha256: "" },
        runtime: (body.runtime as Role["runtime"]) ?? { prefer: [], fallbackAfterErrors: 2 },
        context: (body.context as Role["context"]) ?? { version: 1, budgetBytes: 16_384, inherit: "compile", sections: [] },
        session: (body.session as Role["session"]) ?? { keepWarmSeconds: 0, rollover: { atContextFraction: 0.8, onAgentCompaction: "record" }, continuity: "fresh-per-run", correctiveWakes: 1, maxAttempts: 3, stuckAfter: "PT5M" },
        skills: [], knowledge: [], tools: (body.tools as string[]) ?? [],
        may: (body.may as Role["may"]) ?? {},
        dispositions: (body.dispositions as Role["dispositions"]) ?? ["done", "quiet", "waiting", "blocked", "in_review", "delegated", "handoff", "failed"],
        executes: Boolean(body.executes),
      });
      flush();
      return json(role);
    }
  }

  // ───────── saved views ─────────

  const viewsMatch = /^\/v1\/workspaces\/([^/]+)\/views(?:\/([^/]+)(\/items)?)?$/.exec(path);
  if (viewsMatch) {
    const workspaceId = decodeURIComponent(viewsMatch[1]!) as WorkspaceId;
    const workspace = ledger.getWorkspace(workspaceId);
    if (!workspace) return apiError("not_found", "Workspace not found", 404);
    const viewId = viewsMatch[2] ? decodeURIComponent(viewsMatch[2]) : undefined;
    if (method === "GET" && !viewId) return json(ledger.listViews(workspaceId));
    if (method === "PUT" && viewId) {
      if (!/^view_[A-Za-z0-9_-]+$/.test(viewId)) return apiError("bad_request", "view id must be view_…", 400);
      const body = await readBody(req);
      if (!body || typeof body.title !== "string" || !body.title.trim() || typeof body.filter !== "string") {
        return apiError("bad_request", "title and filter are required", 400);
      }
      if (body.layout !== "feed" && body.layout !== "board" && body.layout !== "table") {
        return apiError("bad_request", "layout must be feed, board or table", 400);
      }
      const errors = validateCel(body.filter);
      if (errors.length) return apiError("bad_request", errors.join("; "), 400);
      const view = ledger.putView({
        id: viewId as ViewId,
        workspace: workspaceId,
        title: body.title,
        filter: body.filter,
        layout: body.layout,
        pinnedCards: Array.isArray(body.pinnedCards) ? body.pinnedCards as View["pinnedCards"] : undefined,
      });
      flush();
      return json(view);
    }
    if (method === "GET" && viewId && viewsMatch[3]) {
      const view = ledger.getView(viewId as ViewId);
      if (!view || view.workspace !== workspaceId) return apiError("not_found", "View not found", 404);
      let items: FeedItem[];
      try {
        items = ledger.feed(workspaceId).data.filter((item) => evalCel(view.filter, { f: item }));
      } catch (error) {
        return apiError("bad_request", `view filter failed: ${String(error).slice(0, 200)}`, 400);
      }
      return json({ data: items });
    }
    return apiError("bad_request", "Unsupported view operation", 400);
  }

  // ───────── knowledge attachments ─────────

  if (path === "/v1/knowledge") {
    if (method === "GET") return json(ledger.listKnowledge());
    if (method === "POST") {
      const body = await readBody(req);
      if (!body || typeof body.name !== "string" || !body.name.trim() || typeof body.ref !== "string" || !body.ref.trim()) {
        return apiError("bad_request", "name and ref are required", 400);
      }
      if (body.kind !== "repo" && body.kind !== "url" && body.kind !== "file" && body.kind !== "notes-scope") {
        return apiError("bad_request", "kind must be repo, url, file or notes-scope", 400);
      }
      const knowledge = ledger.createKnowledge({
        name: body.name,
        kind: body.kind as Knowledge["kind"],
        ref: body.ref,
        scope: (body.scope as Knowledge["scope"]) ?? { kind: "workspace" },
      });
      flush();
      return json(knowledge, 201);
    }
  }
  const knowledgeMatch = /^\/v1\/knowledge\/([^/]+)$/.exec(path);
  if (knowledgeMatch && method === "DELETE") {
    const removed = ledger.removeKnowledge(decodeURIComponent(knowledgeMatch[1]!) as Knowledge["id"]);
    if (!removed) return apiError("not_found", "Knowledge not found", 404);
    flush();
    return json({ removed: true });
  }

  // ───────── task templates ─────────

  if (path === "/v1/templates" && method === "GET") return json(ledger.listTemplates());
  const templateMatch = /^\/v1\/templates\/([^/:]+)(?::instantiate)?$/.exec(path);
  if (templateMatch) {
    const id = decodeURIComponent(templateMatch[1]!) as Template["id"];
    if (!/^tpl_[A-Za-z0-9_-]+$/.test(id)) return apiError("bad_request", "template id must be tpl_…", 400);
    if (method === "PUT" && !path.endsWith(":instantiate")) {
      const body = await readBody(req);
      if (!body) return apiError("bad_request", "Expected a JSON object", 400);
      const errors = validateTemplate(body);
      if (errors.length) return apiError("bad_request", errors.join("; "), 400);
      const template = ledger.putTemplate({
        id,
        name: body.name as string,
        steps: body.steps as Template["steps"],
      });
      flush();
      return json(template);
    }
    if (method === "POST" && path.endsWith(":instantiate")) {
      const body = await readBody(req);
      if (!body || typeof body.workspace !== "string") return apiError("bad_request", "workspace is required", 400);
      const template = ledger.getTemplate(id);
      if (!template) return apiError("not_found", "Template not found", 404);
      const workspaceId = body.workspace as WorkspaceId;
      const workspace = ledger.getWorkspace(workspaceId);
      if (!workspace) return apiError("not_found", "Workspace not found", 404);
      const vars = (body.vars ?? {}) as Record<string, string>;
      const fill = (text: string): string => text.replace(
        /\$\{\s*([A-Za-z0-9_.-]+)\s*\}|\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g,
        (_m, a: string | undefined, b: string | undefined) => vars[a ?? b ?? ""] ?? "",
      );
      const parent = ledger.createTask({
        workspace: workspaceId,
        agent: workspace.coordinator,
        role: "role_coordinator",
        goal: fill(`Run template: ${template.name}`),
        priority: "normal",
        visibility: "normal",
        createdBy: { trust: "owner" },
      });
      const children = new Map<string, Task>();
      for (const step of template.steps) {
        // Every step is a task with the template and step recorded, so a gate
        // and a finished step release the same way: the dependent becomes
        // queued once every `after` step is done.
        if (step.kind === "approval") {
          const gate = ledger.createTask({
            workspace: workspaceId,
            agent: workspace.coordinator,
            role: "role_worker",
            goal: fill(step.question),
            parent: parent.id,
            priority: "normal",
            visibility: "silent",
            template: { id: template.id, step: step.id },
            createdBy: { trust: "owner" },
          });
          ledger.updateTask(gate.id, { state: "waiting" });
          ledger.createAttention({
            workspace: workspaceId,
            task: gate.id,
            kind: "approval",
            question: fill(step.question),
            options: step.options,
            urgency: "action",
          });
          children.set(step.id, gate);
          continue;
        }
        const agent = ledger.getAgent(step.agent);
        if (!agent || agent.workspace !== workspaceId) {
          return apiError("bad_request", `step ${step.id} names an agent outside the workspace`, 400);
        }
        if (!ledger.getRole(step.role)) return apiError("bad_request", `step ${step.id} names an unknown role`, 400);
        const child = ledger.createTask({
          workspace: workspaceId,
          agent: step.agent,
          role: step.role,
          goal: fill(step.goal),
          parent: parent.id,
          priority: "normal",
          visibility: "normal",
          contracts: step.contract ?? [],
          template: { id: template.id, step: step.id },
          createdBy: { trust: "owner" },
        });
        if (step.after?.length) ledger.updateTask(child.id, { state: "waiting" });
        children.set(step.id, child);
      }
      // The parent is a container, not work: it holds the tree together and
      // becomes done when the last step does.
      ledger.updateTask(parent.id, { state: "waiting" });
      ledger.appendLedgerEntry({
        workspace: workspaceId,
        kind: "template.instantiated",
        actor: "owner",
        text: `${template.id} → ${children.size} task(s)`,
        scope: { kind: "task", task: parent.id },
      });
      flush();
      return json(parent, 201);
    }
    return apiError("bad_request", "Unsupported template operation", 400);
  }

  // ───────── prose policies ─────────

  if (path === "/v1/policies" && method === "GET") {
    return json(ledger.listPolicies({ workspace: url.searchParams.get("workspace") as WorkspaceId | undefined }));
  }
  const policyLabelMatch = /^\/v1\/policies\/([^/]+)\/observations\/([^/:]+):label$/.exec(path);
  if (policyLabelMatch && method === "POST") {
    const body = await readBody(req);
    if (!body || (body.label !== "agree" && body.label !== "disagree")) {
      return apiError("bad_request", "label must be agree or disagree", 400);
    }
    const policy = ledger.labelPolicyObservation(
      decodeURIComponent(policyLabelMatch[1]!) as Policy["id"],
      decodeURIComponent(policyLabelMatch[2]!) as EntryId,
      body.label,
      typeof body.note === "string" ? body.note : undefined,
    );
    if (!policy) return apiError("not_found", "Policy observation not found", 404);
    flush();
    return json(policy);
  }
  const policyObservationsMatch = /^\/v1\/policies\/([^/]+)\/observations$/.exec(path);
  if (policyObservationsMatch && method === "GET") {
    return json(ledger.listPolicyObservations(decodeURIComponent(policyObservationsMatch[1]!) as Policy["id"]));
  }
  const policyModeMatch = /^\/v1\/policies\/([^/:]+):setMode$/.exec(path);
  if (policyModeMatch && method === "POST") {
    const body = await readBody(req);
    if (!body || (body.mode !== "off" && body.mode !== "observe" && body.mode !== "auto")) {
      return apiError("bad_request", "mode must be off, observe or auto", 400);
    }
    const policy = ledger.setPolicyMode(decodeURIComponent(policyModeMatch[1]!) as Policy["id"], body.mode);
    if (!policy) return apiError("not_found", "Policy not found", 404);
    flush();
    return json(policy);
  }
  const policyMatch = /^\/v1\/policies\/([^/:]+)$/.exec(path);
  if (policyMatch) {
    const id = decodeURIComponent(policyMatch[1]!) as Policy["id"];
    if (!/^pol_[A-Za-z0-9_-]+$/.test(id)) return apiError("bad_request", "policy id must be pol_…", 400);
    if (method === "PUT") {
      const body = await readBody(req);
      if (!body || typeof body.workspace !== "string" || typeof body.text !== "string" || !body.text.trim()) {
        return apiError("bad_request", "workspace, text and action are required", 400);
      }
      const workspaceId = body.workspace as WorkspaceId;
      if (!ledger.getWorkspace(workspaceId)) return apiError("not_found", "Workspace not found", 404);
      const action = body.action as Policy["action"] | undefined;
      if (!action || typeof action !== "object" || !action.agent || !action.role) {
        return apiError("bad_request", "action.agent and action.role are required", 400);
      }
      if (body.mode !== undefined && body.mode !== "off" && body.mode !== "observe" && body.mode !== "auto") {
        return apiError("bad_request", "mode must be off, observe or auto", 400);
      }
      const policy = ledger.putPolicy({
        id,
        workspace: workspaceId,
        text: body.text,
        action: { ...action, visibility: action.visibility === "silent" ? "silent" : "normal" },
        mode: body.mode as Policy["mode"] | undefined,
      });
      flush();
      return json(policy);
    }
    if (method === "GET") {
      const policy = ledger.getPolicy(id);
      return policy ? json(policy) : apiError("not_found", "Policy not found", 404);
    }
  }

  // ───────── git-backed configuration ─────────

  if (path === "/v1/config" && method === "GET") {
    const revisions = ledger.listConfigRevisions().data;
    const active = ledger.activeConfigRevision();
    const pending = revisions.find((revision) => revision.state !== "active" && revision.state !== "superseded");
    return json({ ...(active ? { active } : {}), ...(pending ? { pending } : {}), repo: configRepo.repo });
  }
  if (path === "/v1/config:sync" && method === "POST") {
    const body = (await readBody(req)) ?? {};
    const revision = configRepo.sync({
      ref: typeof body.ref === "string" ? body.ref : undefined,
      dryRun: body.dryRun === true,
    });
    flush();
    return json(revision, revision.state === "active" && body.dryRun !== true ? 201 : 200);
  }
  if (path === "/v1/config/revisions" && method === "GET") return json(ledger.listConfigRevisions());

  // ───────── skills (disk-backed bundles) ─────────

  if (path === "/v1/skills" && method === "GET") {
    let refreshError: string | undefined;
    if (url.searchParams.get("refresh") === "1") {
      try {
        skills.refresh();
      } catch (error) {
        refreshError = String(error).slice(0, 300);
      }
    }
    return json({ data: skills.list(), source: skills.source, history: skills.history(), ...(refreshError ? { refreshError } : {}) });
  }
  if (path === "/v1/skills" && method === "POST") {
    const body = await readBody(req);
    if (!body) return apiError("bad_request", "Expected a JSON object", 400);
    try {
      const written = skills.write(body);
      flush();
      return json({ ...written, source: skills.source }, 201);
    } catch (cause) {
      return apiError("bad_request", cause instanceof Error ? cause.message : String(cause), 400);
    }
  }
  if (path === "/v1/skills:record" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.run !== "string" || typeof body.name !== "string") {
      return apiError("bad_request", "run and name are required", 400);
    }
    const recorded = recordRunSkill(ledger, skills, {
      run: body.run,
      name: body.name,
      description: typeof body.description === "string" ? body.description : undefined,
      id: typeof body.id === "string" ? body.id : undefined,
    });
    if (!recorded.ok) {
      return apiError(recorded.code, recorded.message, recorded.code === "not_found" ? 404 : 400);
    }
    flush();
    return json({ ...recorded.value, source: skills.source }, 201);
  }
  if (path === "/v1/skills/history" && method === "GET") {
    return json({ data: skills.history(Number(url.searchParams.get("limit") ?? 10) || 10) });
  }
  const commitMatch = /^\/v1\/skills\/commits\/([^/]+)$/.exec(path);
  if (commitMatch && method === "GET") {
    const view = skills.commitView(decodeURIComponent(commitMatch[1]!));
    return view ? json(view) : apiError("not_found", "Commit not found", 404);
  }
  const skillLogMatch = /^\/v1\/skills\/([^/]+)\/commits$/.exec(path);
  if (skillLogMatch && method === "GET") {
    const id = decodeURIComponent(skillLogMatch[1]!);
    if (!skills.get(id)) return apiError("not_found", "Skill not found", 404);
    return json({ data: skills.commitsFor(id, Number(url.searchParams.get("limit") ?? 10) || 10) });
  }
  const skillMatch = /^\/v1\/skills\/([^/]+)$/.exec(path);
  if (skillMatch && method === "GET") {
    const bundle = skills.get(decodeURIComponent(skillMatch[1]!));
    return bundle ? json(bundle) : apiError("not_found", "Skill not found", 404);
  }

  // ───────── tasks, inputs, runs, sessions ─────────

  if (path === "/v1/tasks" && method === "GET") {
    const filter = {
      workspace: (url.searchParams.get("workspace") ?? undefined) as WorkspaceId | undefined,
      agent: (url.searchParams.get("agent") ?? undefined) as Agent["id"] | undefined,
      state: (url.searchParams.get("state") ?? undefined) as Task["state"] | undefined,
      parent: (url.searchParams.get("parent") ?? undefined) as Task["id"] | undefined,
    };
    return json(ledger.listTasks(filter));
  }
  if (path === "/v1/tasks" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.workspace !== "string" || typeof body.goal !== "string" || !body.goal.trim()) {
      return apiError("bad_request", "workspace and goal are required", 400);
    }
    const workspace = ledger.getWorkspace(body.workspace as WorkspaceId);
    if (!workspace) return apiError("not_found", "Workspace not found", 404);
    const requestedAgent = (typeof body.agent === "string" ? body.agent : ledger.workerFor(workspace.id)) as Agent["id"];
    const agent = requestedAgent === workspace.coordinator ? ledger.workerFor(workspace.id) : requestedAgent;
    const role = (typeof body.role === "string" ? body.role : "role_worker") as Role["id"];
    const task = ledger.createTask({
      workspace: workspace.id,
      agent,
      role,
      goal: body.goal.trim(),
      parent: (body.parent ?? undefined) as Task["id"] | undefined,
      priority: (body.priority as Task["priority"]) ?? "normal",
      visibility: (body.visibility as Task["visibility"]) ?? "normal",
      worktree: (body.worktree as Task["worktree"]) ?? undefined,
      env: (body.env as Record<string, string>) ?? {},
      contracts: (body.contracts as Task["contracts"]) ?? [],
      subscriptions: (body.subscriptions as string[]) ?? [],
      mandate: { strength: "explicit", scope: typeof body.mandateScope === "string" ? body.mandateScope : "task only", grantedBy: "ent_owner" as never, policyVersion: "v1" },
      createdBy: { trust: "owner" },
    });
    if (typeof body.input === "string" && body.input.trim()) {
      ledger.addInput({ task: task.id, text: body.input.trim(), source: { trust: "owner", kind: "ui" } });
    }
    flush();
    startTask(task, "start");
    return json(task, 201);
  }

  const taskSubMatch = /^\/v1\/tasks\/([^/]+)\/(brief|timeline|subscriptions)$/.exec(path);
  if (taskSubMatch) {
    const id = decodeURIComponent(taskSubMatch[1]!) as Task["id"];
    const task = ledger.getTask(id);
    if (!task) return apiError("not_found", "Task not found", 404);
    if (taskSubMatch[2] === "timeline" && method === "GET") return json({ data: ledger.taskEntries(id) });
    if (taskSubMatch[2] === "brief" && method === "GET") {
      return json({
        task: task.id,
        goal: task.goal,
        state: task.state,
        role: task.role,
        contracts: task.contracts,
        subscriptions: task.subscriptions,
        entries: ledger.taskEntries(id).slice(-20),
        memory: ledger.listNotes({ workspace: task.workspace }).data.filter((note) => note.scope.kind === "workspace").slice(0, 10),
      });
    }
    if (taskSubMatch[2] === "subscriptions") {
      const body = method === "POST" || method === "DELETE" ? await readBody(req) : undefined;
      const thread = body && typeof body.thread === "string" ? body.thread : url.searchParams.get("thread");
      if (!thread) return apiError("bad_request", "thread is required", 400);
      const updated = method === "DELETE"
        ? ledger.removeTaskSubscription(id, thread as never)
        : method === "POST" ? ledger.addTaskSubscription(id, thread as never) : undefined;
      if (!updated) return apiError("bad_request", "Use POST or DELETE", 405);
      flush();
      return json(updated);
    }
  }

  const taskMatch = /^\/v1\/tasks\/([^/:]+)(?::(cancel|pause|resume|follow|rollover))?$/.exec(path);
  if (taskMatch) {
    const id = decodeURIComponent(taskMatch[1]!) as Task["id"];
    const verb = taskMatch[2];
    const task = ledger.getTask(id);
    if (!task) return apiError("not_found", "Task not found", 404);
    if (method === "GET" && !verb) return json(ledger.taskDetail(id));
    if (method === "PATCH" && !verb) {
      const body = await readBody(req);
      if (!body) return apiError("bad_request", "Expected a JSON object", 400);
      const updated = ledger.updateTask(id, {
        goal: typeof body.goal === "string" ? body.goal : undefined,
        priority: body.priority as Task["priority"] | undefined,
        agent: body.agent as Agent["id"] | undefined,
        role: body.role as Role["id"] | undefined,
        contracts: body.contracts as Task["contracts"] | undefined,
        visibility: body.visibility as Task["visibility"] | undefined,
      });
      flush();
      return json(updated);
    }
    if (method === "POST" && verb === "cancel") {
      await readBody(req);
      await supervisor.cancelTask(id);
      ledger.updateTask(id, { state: "cancelled" });
      for (const attention of ledger.listAttention({ workspace: task.workspace, state: "open" }).data.filter((a) => a.task === id)) {
        ledger.withdrawAttention(attention.id);
      }
      flush();
      return json(ledger.getTask(id));
    }
    if (method === "POST" && verb === "pause") {
      ledger.updateTask(id, { state: "paused" });
      flush();
      return json(ledger.getTask(id));
    }
    if (method === "POST" && verb === "resume") {
      ledger.updateTask(id, { state: "queued" });
      flush();
      startTask(ledger.getTask(id)!, "input");
      return json(ledger.getTask(id));
    }
    if (method === "POST" && verb === "follow") {
      const body = await readBody(req);
      ledger.updateTask(id, { followed: body?.follow !== false });
      flush();
      return json(ledger.getTask(id));
    }
    if (method === "POST" && verb === "rollover") {
      for (const session of ledger.listSessions(id)) {
        ledger.updateSession(session.ref, { closedReason: "rollover" });
      }
      // A queued input survives the live run's disposition and requeues the task for a
      // fresh session on the next supervisor tick.
      ledger.addInput({
        task: id,
        text: "Rollover requested. Start a fresh session from the latest checkpoint/brief.",
        delivery: "followup",
        source: { trust: "system", kind: "system" },
      });
      ledger.updateTask(id, { state: "queued" });
      const started = await supervisor.startTask(ledger.getTask(id)!, "rollover");
      flush();
      const run = started ?? ledger.listRuns(id)[0];
      return run ? json(run) : apiError("not_found", "No run to roll over", 404);
    }
  }

  const inputsMatch = /^\/v1\/tasks\/([^/]+)\/inputs$/.exec(path);
  if (inputsMatch) {
    const id = decodeURIComponent(inputsMatch[1]!) as Task["id"];
    const task = ledger.getTask(id);
    if (!task) return apiError("not_found", "Task not found", 404);
    if (method === "GET") return json(ledger.listInputs(id));
    if (method === "POST") {
      const body = await readBody(req);
      if (!body || typeof body.text !== "string" || !body.text.trim()) {
        return apiError("bad_request", "text is required", 400);
      }
      const input = ledger.addInput({
        id: (typeof body.id === "string" ? body.id : undefined) as Input["id"] | undefined,
        task: id,
        text: body.text.trim(),
        delivery: (body.delivery as Input["delivery"]) ?? "followup",
        source: (body.source as Input["source"]) ?? { trust: "owner", kind: "ui" },
      });
      if (task.state !== "running") ledger.updateTask(id, { state: "queued" });
      flush();
      startTask(ledger.getTask(id)!, "input");
      return json(input, 201);
    }
  }

  const inputMatch = /^\/v1\/inputs\/([^/]+)$/.exec(path);
  if (inputMatch && method === "PATCH") {
    const id = decodeURIComponent(inputMatch[1]!) as Input["id"];
    const existing = ledger.getInput(id);
    if (!existing) return apiError("not_found", "Input not found", 404);
    if (existing.state !== "queued") return apiError("conflict", "Only queued inputs can change", 409);
    const body = await readBody(req);
    if (!body) return apiError("bad_request", "Expected a JSON object", 400);
    if (body.state !== undefined && body.state !== "cancelled") {
      return apiError("bad_request", "state must be 'cancelled'", 400);
    }
    if (body.position !== undefined && (typeof body.position !== "number" || !Number.isFinite(body.position))) {
      return apiError("bad_request", "position must be a number", 400);
    }
    const updated = ledger.updateInput(id, {
      ...(typeof body.position === "number" ? { position: body.position } : {}),
      ...(body.state === "cancelled" ? { state: "cancelled" as const } : {}),
    });
    if (!updated) return apiError("conflict", "Only queued inputs can change", 409);
    flush();
    return json(updated);
  }

  const runCancelMatch = /^\/v1\/runs\/([^/]+):cancel$/.exec(path);
  if (runCancelMatch && method === "POST") {
    const id = decodeURIComponent(runCancelMatch[1]!) as Run["id"];
    const run = ledger.getRun(id);
    if (!run) return apiError("not_found", "Run not found", 404);
    const cancelled = await supervisor.cancelRun(id);
    flush();
    return json(cancelled ?? run);
  }

  const runsMatch = /^\/v1\/tasks\/([^/]+)\/runs$/.exec(path);
  if (runsMatch && method === "GET") {
    const id = decodeURIComponent(runsMatch[1]!) as Task["id"];
    if (!ledger.getTask(id)) return apiError("not_found", "Task not found", 404);
    return json({ data: ledger.listRuns(id) });
  }

  const runMatch = /^\/v1\/runs\/([^/]+)(?:\/transcript)?$/.exec(path);
  if (runMatch && method === "GET") {
    const id = decodeURIComponent(runMatch[1]!) as Run["id"];
    const run = ledger.getRun(id);
    if (!run) return apiError("not_found", "Run not found", 404);
    if (path.endsWith("/transcript")) return json(ledger.listTranscript(run.session));
    return json(run);
  }

  const sessionMatch = /^\/v1\/sessions\/([^/]+)(?:\/transcript)?$/.exec(path);
  if (sessionMatch && method === "GET") {
    const ref = decodeURIComponent(sessionMatch[1]!) as Session["ref"];
    const session = ledger.getSession(ref);
    if (!session) return apiError("not_found", "Session not found", 404);
    if (path.endsWith("/transcript")) return json(ledger.listTranscript(ref));
    return json(session);
  }

  // ───────── triggers, firings, webhooks ─────────

  if (path === "/v1/triggers" && method === "GET") {
    const filter = {
      workspace: (url.searchParams.get("workspace") ?? undefined) as WorkspaceId | undefined,
      kind: (url.searchParams.get("kind") ?? undefined) as Trigger["kind"] | undefined,
    };
    const page = ledger.listTriggers(filter);
    return json({ ...page, data: page.data.map((t) => ({ ...t, nextFireAt: ledger.getTriggerNext(t.id) })) });
  }
  const triggerMatch = /^\/v1\/triggers\/([^/:]+)(?::(fire|rotateSecret))?$/.exec(path);
  if (triggerMatch) {
    const id = decodeURIComponent(triggerMatch[1]!) as Trigger["id"];
    const verb = triggerMatch[2];
    if (method === "PUT" && !verb) {
      const body = await readBody(req);
      if (!body || typeof body.kind !== "string" || typeof body.workspace !== "string") {
        return apiError("bad_request", "kind and workspace are required", 400);
      }
      const trigger = { ...body, id } as Trigger;
      const errors = validateTrigger(trigger);
      if (errors.length) return apiError("bad_request", "Invalid trigger", 400, errors);
      const stored = ledger.putTrigger(trigger);
      flush();
      return json({ ...stored, nextFireAt: ledger.getTriggerNext(id) });
    }
    if (method === "DELETE" && !verb) {
      const removed = ledger.deleteTrigger(id);
      flush();
      return removed ? json({ removed: true }) : apiError("not_found", "Trigger not found", 404);
    }
    if (method === "POST" && verb === "fire") {
      try {
        const firing = await ambient.fireNow(id);
        flush();
        return json(firing);
      } catch {
        return apiError("not_found", "Trigger not found", 404);
      }
    }
    if (method === "POST" && verb === "rotateSecret") {
      const trigger = ledger.getTrigger(id);
      if (!trigger || trigger.kind !== "webhook") return apiError("not_found", "Webhook trigger not found", 404);
      const secret = `whsec_${crypto.randomUUID().replace(/-/g, "")}`;
      ledger.putTrigger({ ...trigger, secret });
      flush();
      return json({ url: `/v1/hooks/${id}/${secret}` });
    }
  }

  const firingsMatch = /^\/v1\/triggers\/([^/]+)\/firings$/.exec(path);
  if (firingsMatch && method === "GET") {
    return json(ledger.listFirings(decodeURIComponent(firingsMatch[1]!) as Trigger["id"]));
  }

  if (path === "/v1/triggers:test" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.when !== "string") return apiError("bad_request", "when is required", 400);
    const errors = validateCel(body.when);
    return json({ matched: [], errors });
  }

  const hookMatch = /^\/v1\/hooks\/([^/]+)\/([^/]+)$/.exec(path);
  if (hookMatch && method === "POST") {
    const triggerId = decodeURIComponent(hookMatch[1]!) as Trigger["id"];
    const secret = decodeURIComponent(hookMatch[2]!);
    const body = (await readBody(req)) ?? {};
    try {
      const firing = await ambient.fireWebhook(triggerId, secret, body);
      flush();
      return json({ firing });
    } catch (error) {
      const message = String(error);
      if (message.includes("unauthorized")) return apiError("unauthorized", "Invalid webhook secret", 401);
      return apiError("not_found", "Webhook trigger not found", 404);
    }
  }

  // ───────── MCP event tools ─────────

  if (path === "/mcp" && method === "POST") {
    const body = await readBody(req);
    if (!body) return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    const id = body.id ?? null;
    const methodName = typeof body.method === "string" ? body.method : "";
    const params = body.params && typeof body.params === "object" && !Array.isArray(body.params)
      ? body.params as Record<string, unknown>
      : {};
    if (methodName === "initialize") {
      return json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "obot", version: VERSION },
        },
      });
    }
    if (methodName === "notifications/initialized" || methodName === "notifications/cancelled") {
      return new Response(null, { status: 202, headers: CORS });
    }
    // A runner token is bound to one live run; its tool list is the 17 agent
    // tools. An owner token keeps the event tools. A runner token with no
    // binding, or a stale one, is refused before any dispatch.
    if (auth?.token?.kind === "runner" && !ledger.agentBinding(auth.token.id)) {
      return json({ jsonrpc: "2.0", id, error: { code: -32001, message: "fence_stale" } });
    }
    const bound = auth?.token ? ledger.agentBinding(auth.token.id) : undefined;
    const resolved = bound ? resolveAgentCall(ledger, auth!.token!.id) : undefined;
    const agentCall = resolved && "call" in resolved ? resolved.call : undefined;
    if (bound && !agentCall) {
      return json({ jsonrpc: "2.0", id, error: { code: -32001, message: "fence_stale" } });
    }
    const tools = agentCall ? agentToolSchemas() : MCP_TOOLS;
    if (methodName === "tools/list") return json({ jsonrpc: "2.0", id, result: { tools } });
    if (methodName === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments as Record<string, unknown>
        : {};
      const result = agentCall
        ? await callAgentTool(name, args, agentCall, {
          ledger,
          memory,
          act: (input) => broker.act(input),
          start: (task) => supervisor.startTask(task, "start"),
        })
        : await callMcpTool(name, args);
      if (result.error) {
        return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: result.error }], isError: true } });
      }
      return json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result.value) }],
          structuredContent: result.value,
          isError: false,
        },
      });
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${methodName}` } });
  }

  // ───────── generic intake & dispositions ─────────

  if (path === "/v1/events" && method === "POST") {
    const raw = await req.text();
    let body: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = undefined;
    }

    // CloudEvents 1.0: structured JSON or binary `ce-*` headers.
    const cloud = readCloudEvent(req.headers, body);
    if (cloud) {
      if (!cloud.id || !cloud.source) return apiError("bad_request", "CloudEvent id and source are required", 400);
      const source = ledger.getSource(cloud.source);
      const workspaceId = url.searchParams.get("workspace")
        ?? (typeof body?.workspace === "string" ? body.workspace : undefined)
        ?? (typeof cloud.data.workspace === "string" ? cloud.data.workspace : undefined)
        ?? source?.workspace;
      const workspace = workspaceId ? ledger.getWorkspace(workspaceId as WorkspaceId) : undefined;
      if (!workspace) return apiError("not_found", "Workspace not found", 404);

      // A source that opts into signatures, or any request that presents one, is
      // verified with Standard Webhooks before intake sees the payload.
      const requiresSignature = Boolean(source?.config?.requireSignature) || req.headers.has("webhook-signature");
      if (requiresSignature) {
        if (!source) return apiError("unauthorized", "Unknown source for signature verification", 401);
        const check = verifyStandardWebhook(ledger.resolveCredential(source.credential) ?? "", req.headers, raw, ledger.clock.ms());
        if (!check.ok) return apiError("unauthorized", check.reason ?? "Invalid webhook signature", 401);
      }
      const disposition = await ambient.intake(envelopeFromCloudEvent(cloud, workspace.id), workspace.id);
      flush();
      return json(disposition, 202);
    }

    if (!body || typeof body.id !== "string" || typeof body.source !== "string" || typeof body.workspace !== "string") {
      return apiError("bad_request", "id, source and workspace are required", 400);
    }
    const workspace = ledger.getWorkspace(body.workspace as WorkspaceId);
    if (!workspace) return apiError("not_found", "Workspace not found", 404);
    const envelope: Envelope = {
      id: body.id,
      source: body.source as Envelope["source"],
      kind: typeof body.kind === "string" ? body.kind : "message",
      where: typeof body.where === "string" ? body.where : body.source,
      actor: (body.actor as Envelope["actor"]) ?? { id: "unknown", isBot: false, isSelf: false },
      addressed: (body.addressed as Envelope["addressed"]) ?? [],
      text: typeof body.text === "string" ? body.text : "",
      ts: typeof body.ts === "number" ? body.ts : Date.now(),
      threads: (body.threads as Envelope["threads"]) ?? [],
      url: typeof body.url === "string" ? body.url : undefined,
      ...(contextObservation(body.observation) ? { observation: contextObservation(body.observation) } : {}),
    };
    const disposition = await ambient.intake(envelope, workspace.id);
    flush();
    return json(disposition, 202);
  }
  if (path === "/v1/events" && method === "GET") {
    const ws = url.searchParams.get("workspace") as WorkspaceId | null;
    if (!ws) return apiError("bad_request", "workspace is required", 400);
    return json(ledger.listEventDispositions(ws));
  }

  // ───────── attention ─────────

  if (path === "/v1/attention" && method === "GET") {
    const ws = url.searchParams.get("workspace") as WorkspaceId | null;
    const state = url.searchParams.get("state") as Attention["state"] | null;
    return json(ledger.listAttention({ workspace: ws ?? undefined, state: state ?? undefined }));
  }
  const attentionMatch = /^\/v1\/attention\/([^/:]+)(?::(answer|withdraw))?$/.exec(path);
  if (attentionMatch && attentionMatch[2] === "withdraw" && method === "POST") {
    const withdrawn = ledger.withdrawAttention(decodeURIComponent(attentionMatch[1]!) as Attention["id"]);
    if (!withdrawn) return apiError("not_found", "Attention not found", 404);
    flush();
    return json(withdrawn);
  }
  if (attentionMatch && method === "POST" && path.endsWith(":answer")) {
    const id = decodeURIComponent(attentionMatch[1]!) as Attention["id"];
    const attention = ledger.getAttention(id);
    if (!attention) return apiError("not_found", "Attention not found", 404);
    const body = await readBody(req);
    if (!body) return apiError("bad_request", "Expected a JSON object", 400);
    const option = typeof body.option === "string" ? body.option : undefined;
    const answer = typeof body.text === "string" && body.text.trim()
      ? body.text.trim()
      : option;
    if (!answer) return apiError("bad_request", "text or option is required", 400);
    const inputId = newId("in") as Input["id"];
    const answered = ledger.answerAttention(id, answer, option, inputId);
    if (attention.kind === "approval" && ledger.getTask(attention.task)?.template) {
      // A template gate is a step, not a question to the task's agent: answer
      // it, mark the step done and release whatever was waiting on it.
      ledger.updateTask(attention.task, { state: "done" });
      if (attention.action) await broker.approve(attention.action as Action["id"]);
      flush();
      return json(answered);
    }
    ledger.addInput({
      id: inputId,
      task: attention.task,
      text: answer,
      delivery: "followup",
      source: { trust: "owner", kind: "ui" },
    });
    ledger.updateTask(attention.task, { state: "queued" });
    if (attention.action) await broker.approve(attention.action as Action["id"]);
    flush();
    const task = ledger.getTask(attention.task);
    if (task) startTask(task, "input");
    return json(answered);
  }

  // ───────── authority ─────────

  if (path === "/v1/credentials" && method === "GET") {
    if (!tokenHasScope(auth?.token, "secrets")) return apiError("forbidden", "The secrets scope is required", 403);
    return json(ledger.listCredentials());
  }
  const credentialMatch = /^\/v1\/credentials\/([^/]+)$/.exec(path);
  if (credentialMatch && (method === "PUT" || method === "DELETE")) {
    if (!tokenHasScope(auth?.token, "secrets")) return apiError("forbidden", "The secrets scope is required", 403);
    const id = decodeURIComponent(credentialMatch[1]!);
    if (!/^cred_[A-Za-z0-9_-]+$/.test(id)) return apiError("bad_request", "Credential ids start with cred_", 400);
    if (method === "DELETE") {
      const result = ledger.deleteCredential(id);
      if (result.inUse) return apiError("conflict", "Credential is used by a source", 409, { source: result.inUse });
      if (!result.removed) return apiError("not_found", "Credential not found", 404);
      flush();
      return json({ removed: true });
    }
    const body = await readBody(req);
    if (!body || typeof body.name !== "string" || typeof body.kind !== "string" || typeof body.secret !== "string" || !body.secret) {
      return apiError("bad_request", "name, kind and a non-empty secret are required", 400);
    }
    if (body.agent !== undefined && typeof body.agent !== "string") return apiError("bad_request", "agent must be an id", 400);
    const credential = ledger.putCredential({
      id: id as Credential["id"],
      name: body.name.trim(),
      kind: body.kind.trim(),
      ...(typeof body.agent === "string" && body.agent ? { agent: body.agent as Agent["id"] } : {}),
      secret: body.secret,
    });
    flush();
    return json(credential);
  }

  if (path === "/v1/grants" && method === "GET") {
    return json(ledger.listGrants((url.searchParams.get("agent") ?? undefined) as Agent["id"] | undefined));
  }
  if (path === "/v1/grants" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.agent !== "string" || typeof body.class !== "string" || typeof body.target !== "string") {
      return apiError("bad_request", "agent, class and target are required", 400);
    }
    const grant = ledger.createGrant({
      agent: body.agent as Agent["id"],
      class: body.class as ActionClass,
      target: body.target,
      scope: (body.scope as Action["authorization"] extends never ? never : Parameters<Ledger["createGrant"]>[0]["scope"]) ?? { kind: "perpetual" },
      allowTainted: Boolean(body.allowTainted),
      grantedBy: (typeof body.grantedBy === "string" ? body.grantedBy : "ent_owner") as never,
    });
    flush();
    return json(grant, 201);
  }
  const grantMatch = /^\/v1\/grants\/([^/]+)$/.exec(path);
  if (grantMatch && method === "DELETE") {
    const removed = ledger.revokeGrant(decodeURIComponent(grantMatch[1]!) as never);
    flush();
    return json({ removed });
  }

  if (path === "/v1/actions" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.idempotencyKey !== "string" || typeof body.run !== "string" || typeof body.task !== "string" || typeof body.agent !== "string" || typeof body.class !== "string" || typeof body.target !== "string") {
      return apiError("bad_request", "idempotencyKey, run, task, agent, class and target are required", 400);
    }
    try {
      const action = await broker.act({
        idempotencyKey: body.idempotencyKey,
        run: body.run as Run["id"],
        fence: Number(body.fence ?? 0),
        task: body.task as Task["id"],
        agent: body.agent as Agent["id"],
        class: body.class as ActionClass,
        target: body.target,
        payload: body.payload,
      });
      flush();
      return json(action, 201);
    } catch (error) {
      const message = String(error);
      if (message.includes("fence_stale")) return apiError("conflict", "Stale run fence", 409);
      if (message.includes("unknown run")) return apiError("not_found", "Run not found", 404);
      return apiError("bad_request", message.slice(0, 300), 400);
    }
  }
  const actionMatch = /^\/v1\/actions\/([^/]+)$/.exec(path);
  if (actionMatch && method === "GET") {
    const action = ledger.getAction(decodeURIComponent(actionMatch[1]!) as Action["id"]);
    return action ? json(action) : apiError("not_found", "Action not found", 404);
  }

  // ───────── runners & sources ─────────

  if (path === "/v1/runners" && method === "GET") {
    const runtimesInfo = await runtimes.probe();
    const localRunner = {
      id: "rnr_local", name: "local", kind: "local" as const, maxConcurrentSessions: cfg.maxConcurrentRuns,
      state: "online" as const, runtimes: runtimesInfo, lastSeenAt: new Date().toISOString(),
    };
    if (cfg.runnerDiscoverCommand?.length) {
      try {
        const discovered = await discoverRunners(cfg);
        for (const runner of discovered) ledger.upsertRunner(runner);
      } catch (error) {
        console.error("[runners] discovery failed; serving cached runners", error);
      }
    }
    const remote = ledger.listRunners().filter((r) => r.id !== "rnr_local");
    return json({ data: [localRunner, ...remote] });
  }
  if (/^\/v1\/runners\/[^/]+:probe$/.test(path) && method === "POST") {
    if (cfg.runnerDiscoverCommand?.length) {
      try {
        const discovered = await discoverRunners(cfg);
        for (const runner of discovered) ledger.upsertRunner(runner);
      } catch (error) {
        console.error("[runners] discovery probe failed", error);
      }
    }
    return json(await runtimes.probe());
  }

  // ───────── plugins, channels and link codes ─────────

  if (path === "/v1/pairings" && method === "GET") {
    return json({ data: pairings.devices(), fingerprint: pairings.fingerprint });
  }
  if (path === "/v1/pairings" && method === "POST") {
    const body = await readBody(req);
    if (!body) return apiError("bad_request", "Expected a JSON object", 400);
    return json(pairings.offer({ name: typeof body.name === "string" ? body.name : undefined }), 201);
  }
  if (path === "/v1/pairings/accept" && method === "POST") {
    const address = server.requestIP(req)?.address ?? "unknown";
    if (!pairingLimiter.allow(address, ledger.clock.ms())) {
      return json(
        { code: "rate_limited", userMessage: "Too many pairing attempts; try again shortly" },
        429,
        { "retry-after": String(pairingLimiter.retryAfter(address, ledger.clock.ms())) },
      );
    }
    const body = await readBody(req);
    if (!body || typeof body.code !== "string" || typeof body.publicKey !== "string") {
      return apiError("bad_request", "code and publicKey are required", 400);
    }
    try {
      const accepted = pairings.accept({
        code: body.code,
        publicKey: body.publicKey,
        name: typeof body.name === "string" ? body.name : undefined,
      });
      flush();
      return json(accepted, 201);
    } catch (cause) {
      if (cause instanceof PairingError) return apiError("bad_request", cause.message, 400);
      throw cause;
    }
  }
  const pairingMatch = /^\/v1\/pairings\/(dev_[a-f0-9]{20})$/.exec(path);
  if (pairingMatch && method === "DELETE") {
    const removed = pairings.revoke(pairingMatch[1]!);
    return removed ? json({ removed: true }) : apiError("not_found", "Device not found", 404);
  }

  if (path === "/v1/plugins" && method === "GET") {
    return json({ data: plugins.list() });
  }
  if (path === "/v1/channels" && method === "GET") {
    const ws = url.searchParams.get("workspace") as WorkspaceId | null;
    return json(ledger.listChannelLinks(ws ?? undefined));
  }
  if (path === "/v1/channels/link" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.workspace !== "string") {
      return apiError("bad_request", "workspace is required", 400);
    }
    const workspace = ledger.getWorkspace(body.workspace as WorkspaceId);
    if (!workspace) return apiError("not_found", "Workspace not found", 404);
    const pluginId = typeof body.plugin === "string" ? body.plugin
      : typeof body.system === "string" ? body.system
        : typeof body.kind === "string" ? body.kind
          : undefined;
    if (!pluginId) return apiError("bad_request", "plugin is required", 400);
    const plugin = plugins.get(pluginId);
    if (!plugin?.channel) return apiError("bad_request", `${pluginId} is not a channel plugin`, 400);
    const agent = typeof body.agent === "string" ? body.agent as AgentId : undefined;
    if (agent && (!ledger.getAgent(agent) || ledger.getAgent(agent)!.workspace !== workspace.id)) {
      return apiError("bad_request", "agent must belong to the workspace", 400);
    }
    return json(ledger.issueChannelLink({ workspace: workspace.id, plugin: pluginId, agent }), 201);
  }
  if (path === "/v1/channels/link:claim" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.code !== "string" || typeof body.handle !== "string" || !body.handle.trim()) {
      return apiError("bad_request", "code and handle are required", 400);
    }
    const link = ledger.claimChannelLink(body.code.trim(), body.handle.trim());
    if (!link) return apiError("bad_request", "link code is invalid, expired or already claimed", 400);
    flush();
    return json(link);
  }
  const channelLinkMatch = /^\/v1\/channels\/([^/:]+)$/.exec(path);
  if (channelLinkMatch && method === "DELETE") {
    const removed = ledger.revokeChannelLink(decodeURIComponent(channelLinkMatch[1]!));
    return removed ? json({ removed: true }) : apiError("not_found", "Link not found", 404);
  }

  if (path === "/v1/sources" && method === "GET") {
    const ws = url.searchParams.get("workspace") as WorkspaceId | null;
    return json(ledger.listSources(ws ?? undefined));
  }
  if (path === "/v1/sources" && method === "POST") {
    const body = await readBody(req);
    const pluginId = body && typeof body.plugin === "string" ? body.plugin
      : body && typeof body.kind === "string" ? body.kind
        : undefined;
    if (!body || typeof body.workspace !== "string" || !pluginId) {
      return apiError("bad_request", "workspace and plugin are required", 400);
    }
    const plugin = plugins.get(pluginId);
    if (!plugin) return apiError("bad_request", `unknown plugin: ${pluginId}`, 400);
    const config = (body.config as Record<string, unknown>) ?? {};
    const problems = plugin.validate?.(config);
    if (problems?.length) return apiError("bad_request", problems.join("; "), 400);
    const source = ledger.createSource({
      workspace: body.workspace as WorkspaceId,
      plugin: plugin.id,
      credential: typeof body.credential === "string" ? body.credential : "none",
      config,
      allow: (body.allow as string[]) ?? [],
      bots: (body.bots as string[]) ?? [],
    });
    flush();
    return json(source, 201);
  }

  const sourceMatch = /^\/v1\/sources\/([^/:]+)(?::test)?$/.exec(path);
  if (sourceMatch) {
    const id = decodeURIComponent(sourceMatch[1]!) as Source["id"];
    const source = ledger.getSource(id) as Source | undefined;
    if (!source) return apiError("not_found", "Source not found", 404);
    if (sourceMatch[0].endsWith(":test") && method === "POST") {
      const plugin = plugins.get(source.plugin);
      if (!plugin) return apiError("bad_request", `unknown plugin: ${source.plugin}`, 400);
      const sample = plugin.sample?.(source.config) ?? { text: "Sample context", kind: "message" };
      return json({ ok: true, plugin: plugin.id, sample });
    }
    if (method === "PATCH") {
      const body = await readBody(req);
      if (!body) return apiError("bad_request", "Expected a JSON object", 400);
      const updated = ledger.updateSource(id, {
        config: body.config as Record<string, unknown> | undefined,
        allow: Array.isArray(body.allow) ? body.allow.filter((value): value is string => typeof value === "string") : undefined,
        bots: Array.isArray(body.bots) ? body.bots.filter((value): value is string => typeof value === "string") : undefined,
        state: typeof body.state === "string" ? body.state : undefined,
      });
      flush();
      return json(updated);
    }
    if (method === "DELETE") {
      const removed = ledger.deleteSource(id);
      flush();
      return json({ removed });
    }
  }

  const sourceIngestMatch = /^\/v1\/sources\/([^/]+)\/ingest$/.exec(path);
  if (sourceIngestMatch && method === "POST") {
    const source = ledger.getSource(decodeURIComponent(sourceIngestMatch[1]!) as Source["id"]) as Source | undefined;
    if (!source) return apiError("not_found", "Source not found", 404);
    const body = await readBody(req);
    if (!body) return apiError("bad_request", "Expected a JSON object", 400);

    const plugin = plugins.get(source.plugin);
    if (!plugin) return apiError("bad_request", `unknown plugin: ${source.plugin}`, 400);
    if (source.state !== "active") return apiError("bad_request", "source is not active", 409);

    // A channel plugin owns the identity and text; the core owns the link gate
    // and the room turn.
    if (plugin.channel) {
      const outcome = await channels.ingest(source, body);
      flush();
      return json(outcome, outcome?.status === "replied" ? 200 : 202);
    }

    const items = plugin.ingest?.({ body, config: source.config }) ?? genericItems(body);
    if (!items.length) return apiError("bad_request", "the plugin produced no context items", 400);
    let last: unknown;
    for (const item of items) {
      last = await ambient.intake(contextEnvelope(source, item), source.workspace);
    }
    flush();
    return json({ status: "accepted", count: items.length, outcome: last }, 202);
  }

  return apiError("not_found", `No route for ${method} ${path}`, 404);
}

/**
 * The sealed transport starts with a deliberately small method set. Extending it
 * means adding a durable command handler, not opening the normal HTTP surface
 * to ciphertext: the relay still only forwards frames.
 */
function sealedDispatch(request: SealedRequest): SealedReply {
  const reply = (result: unknown): SealedReply => ({
    ...(request.id !== undefined ? { id: request.id } : {}),
    result,
  });
  switch (request.method) {
    case "health":
      return reply(health());
    case "capabilities":
      return reply({ transports: ["ahp", "sealed"], pairing: "qr", protocol: 1 });
    case "ping":
      return reply({ pong: true });
    default:
      return {
        ...(request.id !== undefined ? { id: request.id } : {}),
        error: { code: "method_not_found", message: `Unknown sealed method: ${request.method}` },
      };
  }
}

const sealedSocket = {
  open: (): void => {},
  message: (ws: import("bun").ServerWebSocket<AhpSocketData>, raw: string | Buffer): void => {
    const channel = ws.data.sealed;
    if (!channel) return;
    if (typeof raw !== "string") {
      ws.close(1008, "sealed frames are text");
      return;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      ws.close(1008, "bad sealed frame");
      return;
    }
    const plaintext = channel.open(parseWireFrame(decoded));
    if (plaintext === undefined) {
      ws.close(1008, "bad sealed frame");
      return;
    }
    let request: SealedRequest | undefined;
    try {
      request = parseSealedRequest(JSON.parse(plaintext));
    } catch {
      request = undefined;
    }
    const reply = request
      ? sealedDispatch(request)
      : { error: { code: "bad_request", message: "Expected {method, params}" } };
    ws.send(JSON.stringify(channel.seal(JSON.stringify(reply))));
  },
  close: (): void => {},
};

const sockets = {
  open: (ws: import("bun").ServerWebSocket<AhpSocketData>): void => {
    if (ws.data.sealed) return;
    ahp.websocket.open(ws);
  },
  message: (ws: import("bun").ServerWebSocket<AhpSocketData>, raw: string | Buffer): void => {
    if (ws.data.sealed) sealedSocket.message(ws, raw);
    else ahp.websocket.message(ws, raw);
  },
  close: (ws: import("bun").ServerWebSocket<AhpSocketData>): void => {
    if (ws.data.sealed) sealedSocket.close();
    else ahp.websocket.close(ws);
  },
};

outbox.start();
const server = Bun.serve({
  port: cfg.port,
  hostname: cfg.host,
  fetch: route,
  websocket: sockets,
});
console.log(`[obot] api http://${cfg.host}:${server.port} ahp ws://${cfg.host}:${server.port}/ahp provider=${provider.id} small=${smallProvider.id} model=${modelLabel} runtime=${cfg.runtimeDefault}`);

const loopTimer = setInterval(() => {
  void (async () => {
    try {
      await supervisor.tick();
      await ambient.tick();
      await poller.tick();
    } catch (error) {
      console.error("[loop] tick failed", error);
    } finally {
      flush();
    }
  })();
}, cfg.supervisorTickMs);

const shutdown = async (): Promise<void> => {
  clearInterval(loopTimer);
  outbox.stop();
  server.stop(true);
  await supervisor.close();
  await provider.close();
  if (smallProvider !== provider) await smallProvider.close();
  ledger.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
