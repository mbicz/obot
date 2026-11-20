import { loadConfig } from "./config.ts";
import { COORDINATOR_ID, Ledger } from "./ledger.ts";
import { COORDINATOR_SOUL, makeProvider, type Turn } from "./providers.ts";
import type {
  ApiError, ChatMessage, ErrorCode, FeedItem, Health, Page, ServerEvent, Workspace, WorkspaceId,
} from "../../contract/index.ts";

const cfg = loadConfig();
const ledger = new Ledger(cfg, cfg.dbPath);
const provider = makeProvider(cfg);
const bootAt = new Date().toISOString();

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, idempotency-key, last-event-id",
};

const subscribers = new Set<(events: ServerEvent[]) => void>();
function publish(events: ServerEvent[]): void {
  for (const fn of subscribers) {
    try {
      fn(events);
    } catch {
      subscribers.delete(fn);
    }
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });
}

function apiError(code: ErrorCode, userMessage: string, status: number, detail?: unknown): Response {
  const body: ApiError = { code, userMessage, ...(detail === undefined ? {} : { detail }) };
  return json(body, status);
}

function authorized(req: Request, url: URL): boolean {
  if (!cfg.token) return true;
  return req.headers.get("authorization") === `Bearer ${cfg.token}` || url.searchParams.get("token") === cfg.token;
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

function health(): Health {
  return {
    status: "ok",
    components: [
      { kind: "store", id: "sqlite", status: "ok", since: bootAt, detail: cfg.dbPath },
      {
        kind: "runner",
        id: provider.id,
        status: "ok",
        since: bootAt,
        detail: `provider=${provider.id} model=${cfg.litellm.model}`,
      },
    ],
    stuckRuns: 0,
    openAttention: 0,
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
      send(ledger.eventsAfter(after));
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

async function chat(ws: WorkspaceId, req: Request): Promise<Response> {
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

  const via = body.via;
  const channel: ChatMessage["via"] = via === "api" || via === "slack-dm" ? via : "web";

  const prior = ledger.idempotencyGet(id);
  if (prior) {
    if (prior.requestText !== text) {
      return apiError("idempotency_mismatch", "Same id used with a different text", 409);
    }
    const replay = ledger.messageById(prior.replyId);
    if (replay) return json(replay);
  }

  // The owner's input is durable before inference starts, so a crash never loses it.
  const owner = ledger.append({
    id, workspace: ws, kind: "chat.owner", actor: "owner", text, cards: [], via: channel,
  });
  publish([owner.event]);

  const history = ledger.chat(ws, 0, 12).data;
  const turns: Turn[] = [
    { role: "system", text: COORDINATOR_SOUL },
    ...history.map((m): Turn => ({ role: m.from === "owner" ? "user" : "assistant", text: m.text })),
  ];

  let replyText: string;
  let elapsed = 0;
  try {
    const reply = await provider.reply(turns);
    replyText = reply.text;
    elapsed = reply.ms;
  } catch (err) {
    return apiError("runner_unavailable", "The coordinator could not answer", 503, String(err).slice(0, 500));
  }

  const replyId = `ent_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const agent = ledger.append({
    id: replyId,
    workspace: ws,
    kind: "chat.agent",
    actor: COORDINATOR_ID,
    text: replyText,
    cards: [{ kind: "markdown", text: replyText }],
    via: channel,
  });
  ledger.idempotencyPut(id, ws, text, replyId);
  publish([agent.event]);

  const message = ledger.messageById(replyId)!;
  console.log(`[chat] ${ws} ${id} provider=${provider.id} ${elapsed}ms chars=${replyText.length}`);
  return json(message);
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!authorized(req, url)) return apiError("unauthorized", "Bearer token required", 401);

  if (path === "/" && method === "GET") {
    return json({
      name: "obot control plane (thin slice)",
      version: "0.1.0",
      provider: provider.id,
      model: cfg.litellm.model,
      api: "/v1",
      web: "run `bun app/web/serve.ts` for the separate web client process",
    });
  }
  if (path === "/v1/health" && method === "GET") return json(health());
  if (path === "/v1/workspaces" && method === "GET") return json(ledger.listWorkspaces());
  if (path === "/v1/workspaces" && method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body.name !== "string" || !body.name.trim()) {
      return apiError("bad_request", "name must be a non-empty string", 400);
    }
    const kind = body.kind;
    const workspaceKind: Workspace["kind"] = kind === "personal" || kind === "project" ? kind : "app";
    return json(ledger.createWorkspace(body.name.trim(), workspaceKind, COORDINATOR_ID), 201);
  }

  const chatMatch = /^\/v1\/workspaces\/([^/]+)\/chat$/.exec(path);
  if (chatMatch) {
    const ws = decodeURIComponent(chatMatch[1]) as WorkspaceId;
    if (method === "GET") {
      const after = Number(url.searchParams.get("after") ?? 0) || 0;
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));
      const page: Page<ChatMessage> = ledger.chat(ws, after, limit);
      return json(page);
    }
    if (method === "POST") return chat(ws, req);
  }

  const wsMatch = /^\/v1\/workspaces\/([^/]+)$/.exec(path);
  if (wsMatch && method === "GET") {
    const ws = ledger.getWorkspace(decodeURIComponent(wsMatch[1]) as WorkspaceId);
    return ws ? json(ws) : apiError("not_found", "Workspace not found", 404);
  }

  if (path === "/v1/feed" && method === "GET") {
    const wsParam = url.searchParams.get("workspace");
    const after = Number(url.searchParams.get("after") ?? 0) || 0;
    const page: Page<FeedItem> = ledger.feed(wsParam ? (wsParam as WorkspaceId) : undefined, after);
    return json(page);
  }

  if (path === "/v1/stream" && method === "GET") return sse(req, url);

  return apiError("not_found", `No route for ${method} ${path}`, 404);
}

const server = Bun.serve({ port: cfg.port, hostname: cfg.host, fetch: route });
console.log(`[obot] api http://${cfg.host}:${server.port} provider=${provider.id} model=${cfg.litellm.model}`);

const shutdown = async (): Promise<void> => {
  server.stop(true);
  await provider.close();
  ledger.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
