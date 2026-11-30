import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  Action, ActionClass, Agent, AgentChatConfig, AgentFile, AgentId, AgentManifest, AgentSubscription, Attention, AttentionId,
  Invitation, InvitationId, Org, OrgId, OrgMember, OrgRole, User, UserId,
  Card, ChatMemory, ChatMessage, CompletionContract, ConfigRevision, Consolidation, ConsolidationId, Credential, CredentialId, Delivery, DeliveryId, Disposition, Entry, EntryId, EventDisposition, ExportId, ExportJob,
  FeedItem, Grant, Input, InputId, Instant, Knowledge, KnowledgeId, Mandate, Note, NoteId, Page, PluginRef, Policy, PolicyId, RecallHit, RevisionId, Role, RoleId, Room, RoomId,
  NotificationPrefs, OutboundWebhook, Run, RunId, Runner, RunnerId, Scope, Seq, ServerEvent, Session, SessionRef, SkillId, Source,
  SubscriptionId, Task, TaskId, TaskState, Template, TemplateId, ThreadKey, Usage, View, ViewId, WebhookId,
  Token, TokenId, TokenScope, Trigger, TriggerAction, TriggerId, Workspace, WorkspaceId,
} from "../../contract/index.ts";
import { systemClock, type Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import { defaultChoices } from "./runtime.ts";
import { migrate } from "./schema.ts";
import { taskStateFor } from "./domain.ts";
import { SecretVault } from "./vault.ts";

export const COORDINATOR_ID = "agt_coordinator" as AgentId;
export const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
export const newId = <P extends string>(prefix: P): `${P}_${string}` =>
  `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}` as `${P}_${string}`;

export interface ChannelLink {
  code: string;
  workspace: WorkspaceId;
  plugin: string;
  agent?: AgentId;
  handle?: string;
  createdAt: Instant;
  expiresAt: Instant;
  claimedAt?: Instant;
}

interface ChannelLinkRow {
  code: string; workspace: string; plugin: string; agent: string | null; handle: string | null;
  created_at: string; expires_at: string; claimed_at: string | null;
}

function toChannelLink(row: ChannelLinkRow): ChannelLink {
  return {
    code: row.code,
    workspace: row.workspace as WorkspaceId,
    plugin: row.plugin,
    ...(row.agent ? { agent: row.agent as AgentId } : {}),
    ...(row.handle ? { handle: row.handle } : {}),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.claimed_at ? { claimedAt: row.claimed_at } : {}),
  };
}
const parse = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

const ENTRY_KINDS = new Set<string>([
  "event", "input", "output", "report", "decision", "observation", "checkpoint",
  "memory_proposal", "agent_compaction", "consolidation", "disposition", "action",
  "grant", "attention", "config",
]);

export class CommandConflict extends Error {}

/** A user-generated A2UI profile surface pinned to one bot. */
export interface AgentSurface {
  agent: AgentId;
  workspace: WorkspaceId;
  messages: unknown[];
  updatedAt: string;
}

/** Lowercase room handle derived from a display name. */
export const agentSlug = (name: string): string =>
  name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "agent";

/** Room defaults: one handle, one concurrent turn, no automatic speaking. */
export function defaultChatConfig(name: string): AgentChatConfig {
  return { handles: [agentSlug(name)], autoJoin: false, capacity: 1, spawnOnCapacity: false };
}

/** Older rows predate `handler`; default to the subscribed agent handling the event. */
function normalizeSubscription(subscription: AgentSubscription): AgentSubscription {
  return {
    ...subscription,
    when: subscription.when ?? "",
    mode: subscription.mode === "queue" || subscription.mode === "observe" ? subscription.mode : "start",
    handler: subscription.handler === "orchestrator" ? "orchestrator" : "self",
    enabled: subscription.enabled !== false,
  };
}

function normalizeSubscriptions(subscriptions: AgentSubscription[]): AgentSubscription[] {
  return subscriptions.map(normalizeSubscription);
}

function normalizePlugins(plugins: PluginRef[]): PluginRef[] {
  return plugins.map((plugin) => ({ ...plugin, enabled: plugin.enabled !== false }));
}

function normalizeChat(name: string, chat: Partial<AgentChatConfig> | undefined): AgentChatConfig {
  const base = defaultChatConfig(name);
  const handles = [...new Set([base.handles[0]!, ...(chat?.handles ?? []).map((h) => h.toLowerCase().replace(/^@/, ""))])]
    .filter(Boolean);
  return {
    handles,
    autoJoin: chat?.autoJoin ?? base.autoJoin,
    capacity: Math.max(1, Math.min(8, chat?.capacity ?? base.capacity)),
    spawnOnCapacity: chat?.spawnOnCapacity ?? base.spawnOnCapacity,
  };
}

export interface AppendRow {
  id: string;
  workspace: WorkspaceId;
  room?: RoomId;
  kind: "chat.owner" | "chat.agent";
  actor: "owner" | AgentId;
  text: string;
  cards: Card[];
  via: ChatMessage["via"];
  memory?: ChatMemory;
}

export interface CommandRow {
  key: string;
  workspace: WorkspaceId;
  kind: string;
  requestHash: string;
  state: "claimed" | "completed" | "failed" | "cancelled";
  resultId?: string;
  resultJson?: string;
}

interface RoomRow {
  id: string;
  workspace: string;
  name: string;
  kind: string;
  lead: string;
  members: string;
  created_at: string;
  updated_at: string;
}

interface EntryRow {
  seq: number;
  id: string;
  workspace: string;
  room: string | null;
  kind: string;
  actor: string;
  text: string;
  cards: string;
  via: string;
  scope: string | null;
  threads: string | null;
  refs: string | null;
  memory: string | null;
  at: string;
}

interface DeliveryRow {
  id: string;
  webhook: string;
  url: string;
  seq: number;
  type: string;
  body: string;
  state: string;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

interface WorkspaceRow {
  id: string;
  name: string;
  kind: string;
  coordinator: string;
  budget?: string | null;
  router: string;
  max_concurrent_runs: number;
  created_at: string;
}

interface TaskRow {
  id: string;
  workspace: string;
  agent: string;
  role: string;
  goal: string;
  parent: string | null;
  state: string;
  priority: string;
  visibility: string;
  mandate: string;
  subscriptions: string;
  worktree: string | null;
  env: string;
  contracts: string;
  checkpoint: string | null;
  followed: number;
  tainted: number;
  usage: string;
  template: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface RunRow {
  id: string;
  task: string;
  session_ref: string;
  reason: string;
  lease_holder: string;
  fence: number;
  lease_expires_at: string;
  state: string;
  brief: string | null;
  disposition: string | null;
  attempt: number;
  usage: string | null;
  last_activity_at: string | null;
  inputs: string;
  started_at: string;
  ended_at: string | null;
}

interface SessionRow {
  ref: string;
  task: string;
  runner: string;
  acp_session_id: string;
  runtime: string;
  capabilities: string;
  cursor: number;
  origin: string;
  warm_until: string | null;
  closed_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface InputRow {
  id: string;
  task: string;
  text: string;
  delivery: string;
  source: string;
  state: string;
  position: number;
  claimed_by: string | null;
  redelivered: number;
  created_at: string;
}

interface TriggerRow {
  id: string;
  workspace: string;
  kind: string;
  enabled: number;
  spec: string;
  next_fire_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AttentionRow {
  id: string;
  workspace: string;
  task: string;
  kind: string;
  question: string;
  options: string;
  links: string;
  urgency: string;
  state: string;
  answer: string | null;
  action: string | null;
  created_at: string;
  updated_at: string;
}

interface NoteRow {
  id: string;
  workspace: string | null;
  path: string;
  scope: string;
  pinned: number;
  version: number;
  text: string;
  cites: string;
  status: string;
  written_by: string;
  sha256: string;
  updated_at: string;
}

interface TokenRow {
  id: string;
  name: string;
  kind: string;
  scopes: string;
  workspaces: string;
  secret_hash: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  run: string | null;
  fence: number | null;
}

/** A run-scoped credential. Absent for an owner token. */
export interface AgentBinding {
  run: Run["id"];
  fence: number;
}

interface UserRow {
  id: string; issuer: string; subject: string; email: string; name: string;
  created_at: string; last_seen_at: string;
}

interface OrgRow {
  id: string; name: string; created_at: string;
}

interface OrgMemberRow {
  org: string; user: string; role: string; created_at: string;
}

interface InvitationRow {
  id: string; org: string; email: string; role: string; secret_hash: string;
  created_at: string; expires_at: string; accepted_at: string | null; accepted_by: string | null;
}

interface LoginRow {
  id: string; user: string; org: string | null; secret_hash: string;
  created_at: string; last_seen_at: string | null; expires_at: string | null; revoked_at: string | null;
}

/** A hosted sign-in. Scopes and workspaces are resolved from the current role. */
export interface Login {
  id: string;
  user: UserId;
  org?: OrgId;
  createdAt: Instant;
  lastSeenAt?: Instant;
  expiresAt?: Instant;
}

export interface LoginPrincipal {
  session: Login;
  user: User;
  org?: Org;
  role?: OrgRole;
  workspaces: WorkspaceId[];
}

export interface RunReport {
  run: Run["id"];
  fence: number;
  disposition: Disposition;
  summary: string;
  at: Instant;
}

export interface ChannelReply {
  id: DeliveryId;
  task: TaskId;
  plugin: string;
  address: string;
  thread?: ThreadKey;
  purpose: Delivery["purpose"];
  text: string;
  state: Delivery["state"];
  attempts: number;
  ref?: string;
  createdAt: Instant;
  deliveredAt?: Instant;
}

interface ConsolidationRow {
  id: string;
  workspace: string;
  scope: string;
  base_digest: string;
  window_json: string;
  state: string;
  upserts: string;
  drops: string;
  violations: string;
  trigger: string;
  created_at: string;
  updated_at: string;
}

interface GrantRow {
  id: string;
  agent: string;
  class: string;
  target: string;
  scope: string;
  allow_tainted: number;
  granted_by: string;
  revoked_at: string | null;
  created_at: string;
}

interface ActionRow {
  id: string;
  idempotency_key: string;
  run: string;
  task: string;
  agent: string;
  class: string;
  target: string;
  payload: string;
  authorization: string;
  state: string;
  result: string | null;
  attention: string | null;
  created_at: string;
  updated_at: string;
}

interface FeedRow {
  seq: number;
  workspace: string;
  agent: string;
  task: string | null;
  kind: string;
  text: string;
  cards: string;
  urgency: string;
  entry: string;
  at: string;
}

/** The append-only ledger is the truth; chat, feed, tasks and stream events are projections. */
export class Ledger {
  readonly db: Database;
  readonly migrations: number[];

  readonly #vault: SecretVault;
  /** Every timed rule reads this; a test injects a manual clock. */
  readonly clock: Clock;

  constructor(private readonly cfg: Config, path: string, clock: Clock = systemClock) {
    this.clock = clock;
    mkdirSync(dirname(path), { recursive: true });
    this.#vault = new SecretVault({ key: cfg.vaultKey, keyFile: join(dirname(path), "vault.key") });
    this.db = new Database(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrations = migrate(this.db);
  }

  // ───────── workspaces ─────────

  private defaultRouter(): Workspace["router"] {
    const { base, model } = this.cfg.litellm;
    const endpoint = { endpoint: base, model, credential: "env:OBOT_LITELLM_KEY" };
    return {
      decision: { provider: "chat", ...endpoint },
      escalation: endpoint,
      thresholds: { escalateBelow: 0.5, askBelow: 0.25 },
      batch: { maxEvents: 20, maxWait: "PT1S" },
    };
  }

  private toWorkspace(row: WorkspaceRow): Workspace {
    return {
      id: row.id as WorkspaceId,
      name: row.name,
      kind: row.kind as Workspace["kind"],
      repos: [],
      coordinator: row.coordinator as AgentId,
      ...(row.budget ? { budget: parse<Workspace["budget"]>(row.budget, undefined) } : {}),
      maxConcurrentRuns: row.max_concurrent_runs,
      router: parse<Workspace["router"]>(row.router, this.defaultRouter()),
    };
  }

  setWorkspaceBudget(id: WorkspaceId, budget: Workspace["budget"]): Workspace | undefined {
    this.db.query("UPDATE workspaces SET budget = ? WHERE id = ?")
      .run(budget ? JSON.stringify(budget) : null, id);
    return this.getWorkspace(id);
  }

  /** Month-to-date spend for a workspace, in the budget currency. */
  spendFor(workspace: WorkspaceId, period: string): number {
    const row = this.db.query("SELECT amount FROM spend WHERE workspace = ? AND period = ?")
      .get(workspace, period) as { amount: number } | null;
    return row?.amount ?? 0;
  }

  addSpend(workspace: WorkspaceId, period: string, amount: number): number {
    if (!Number.isFinite(amount) || amount <= 0) return this.spendFor(workspace, period);
    this.db.query(
      "INSERT INTO spend (workspace, period, amount) VALUES (?, ?, ?) " +
      "ON CONFLICT(workspace, period) DO UPDATE SET amount = amount + excluded.amount",
    ).run(workspace, period, amount);
    return this.spendFor(workspace, period);
  }

  /** One durable overrun notice per period, written when `notify` crosses the limit. */
  noticeBudget(workspace: WorkspaceId, period: string, spent: number, limit: number, mode: "pause" | "notify"): Entry | undefined {
    const existing = this.listEntries({ workspace, kinds: ["attention"], limit: 200 })
      .find((entry) => entry.digest.includes(`budget ${period}`));
    if (existing) return undefined;
    return this.appendLedgerEntry({
      workspace,
      kind: "attention",
      actor: "owner",
      text: `budget ${period}: spend ${spent.toFixed(4)} reached the ${limit.toFixed(2)} USD limit. ` +
        (mode === "notify" ? "The budget is set to notify, so work keeps going." : "New runs and turns are paused until the budget is raised or the month rolls over."),
      scope: { kind: "workspace" },
    });
  }

  createWorkspace(name: string, kind: Workspace["kind"]): Workspace {
    const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    const id = `ws_${suffix}` as WorkspaceId;
    const coordinator = `agt_coord_${suffix}` as AgentId;
    const at = this.clock.now();
    this.db.transaction(() => {
      this.db.query(
        "INSERT INTO workspaces (id,name,kind,coordinator,router,max_concurrent_runs,created_at) VALUES (?,?,?,?,?,?,?)",
      ).run(id, name, kind, coordinator, JSON.stringify(this.defaultRouter()), 2, at);
      this.db.query(
        "INSERT INTO agents (id,workspace,name,soul,soul_version,state,subscriptions,chat,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      ).run(
        coordinator,
        id,
        "Coordinator",
        [
          "You are obot's coordinator, the single agent that owns the conversation with the owner.",
          "Answer directly and concisely. Never open with a greeting or sign-off.",
          "Never claim you ran a tool or did work you did not do.",
        ].join(" "),
        1,
        "active",
        "[]",
        JSON.stringify({ ...defaultChatConfig("Coordinator"), autoJoin: true, capacity: 2 }),
        at,
        at,
      );
      if (!this.getRole("role_coordinator")) this.putRole(this.coordinatorRole());
      this.db.query(
        "INSERT INTO agents (id,workspace,name,soul,soul_version,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run(
        `agt_worker_${suffix}`,
        id,
        "Worker",
        "Do the task. Use the context you are given. End every run with exactly one typed disposition.",
        1,
        "active",
        at,
        at,
      );
      // Every workspace starts with one explicit Lobby room. Only the coordinator
      // is a member; other bots are added deliberately.
      this.db.query(
        "INSERT INTO rooms (id,workspace,name,kind,lead,members,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run(
        `room_lobby_${suffix}`,
        id,
        "Lobby",
        "room",
        coordinator,
        JSON.stringify([coordinator]),
        at,
        at,
      );
    })();
    return this.getWorkspace(id)!;
  }

  coordinatorRole(): Role {
    return {
      id: "role_coordinator" as Role["id"],
      name: "Coordinator",
      instructions: { text: "Route work, never execute. Ask one concrete question when blocked.", version: 1, sha256: hash("coordinator") },
      runtime: { prefer: [{ kind: "completion", runner: "local", endpoint: this.cfg.litellm.base, model: this.cfg.litellm.model, credential: "env:OBOT_LITELLM_KEY" }], fallbackAfterErrors: 2 },
      context: { version: 1, budgetBytes: 16_384, inherit: "compile", sections: [{ kind: "entries", kinds: ["input", "output", "observation"], scope: { kind: "workspace" }, last: 20 }] },
      session: { keepWarmSeconds: 0, rollover: { atContextFraction: 0.8, onAgentCompaction: "record" }, continuity: "fresh-per-run", correctiveWakes: 1, maxAttempts: 3, stuckAfter: "PT5M" },
      skills: [],
      knowledge: [],
      tools: [],
      may: { read: "inferred", comment: "attention", post: "attention", push: "attention", open_pr: "attention", merge: "attention", deploy: "attention", email: "attention", purchase: "attention", spend: "attention" },
      dispositions: ["done", "quiet", "waiting", "blocked", "in_review", "delegated", "handoff", "failed"],
      executes: false,
    };
  }

  listWorkspaces(): Page<Workspace> {
    const rows = this.db.query("SELECT * FROM workspaces ORDER BY created_at").all() as WorkspaceRow[];
    return { data: rows.map((r) => this.toWorkspace(r)) };
  }

  getWorkspace(id: WorkspaceId): Workspace | undefined {
    const row = this.db.query("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | null;
    return row ? this.toWorkspace(row) : undefined;
  }

  /** Durable creation time; AHP session summaries need a stable `createdAt`. */
  workspaceCreatedAt(id: WorkspaceId): Instant | undefined {
    const row = this.db.query("SELECT created_at FROM workspaces WHERE id = ?").get(id) as { created_at: string } | null;
    return row?.created_at;
  }

  coordinatorFor(ws: WorkspaceId): AgentId {
    return this.getWorkspace(ws)?.coordinator ?? COORDINATOR_ID;
  }

  /** Execution identity. The coordinator routes; it must never own an executing task. */
  workerFor(ws: WorkspaceId): AgentId {
    const coordinator = this.coordinatorFor(ws);
    const row = this.db.query(
      "SELECT id FROM agents WHERE workspace = ? AND id != ? ORDER BY created_at LIMIT 1",
    ).get(ws, coordinator) as { id: string } | null;
    if (row) return row.id as AgentId;
    const agent = this.createAgent({
      workspace: ws,
      name: "Worker",
      soul: "Do the task. End every run with exactly one typed disposition.",
    });
    return agent.id;
  }

  // ───────── agents & roles ─────────

  createAgent(input: {
    workspace: WorkspaceId;
    name: string;
    soul: string;
    roles?: RoleId[];
    parent?: AgentId;
    skills?: SkillId[];
    plugins?: PluginRef[];
    subscriptions?: AgentSubscription[];
    chat?: Partial<AgentChatConfig>;
  }): Agent {
    const id = newId("agt") as AgentId;
    const at = this.clock.now();
    const chat = normalizeChat(input.name, input.chat);
    this.db.query(
      `INSERT INTO agents
       (id,workspace,name,soul,soul_version,state,parent,skills,plugins,subscriptions,chat,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id, input.workspace, input.name, input.soul, 1, "active",
      input.parent ?? null,
      JSON.stringify(input.skills ?? []),
      JSON.stringify(normalizePlugins(input.plugins ?? [])),
      JSON.stringify(normalizeSubscriptions(input.subscriptions ?? [])),
      JSON.stringify(chat), at, at,
    );
    return this.getAgent(id)!;
  }

  ensureAgent(id: AgentId, workspace: WorkspaceId, name: string, soul: string): Agent {
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO agents
       (id,workspace,name,soul,soul_version,state,parent,skills,plugins,subscriptions,chat,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    ).run(id, workspace, name, soul, 1, "active", null, "[]", "[]", "[]", JSON.stringify(defaultChatConfig(name)), at, at);
    return this.getAgent(id)!;
  }

  getAgent(id: AgentId): Agent | undefined {
    const r = this.db.query("SELECT * FROM agents WHERE id = ?").get(id) as
      | {
          id: string; workspace: string; name: string; soul: string; soul_version: number; state: string;
          parent: string | null; skills: string | null; plugins: string | null;
          subscriptions: string | null; chat: string | null;
        }
      | null;
    if (!r) return undefined;
    return {
      id: r.id as AgentId,
      workspace: r.workspace as WorkspaceId,
      name: r.name,
      soul: { text: r.soul, version: r.soul_version, sha256: hash(r.soul) },
      roles: [],
      memory: { read: [{ kind: "workspace" }], pinnedBudgetBytes: 8_192 },
      identities: [],
      parent: (r.parent ?? undefined) as AgentId | undefined,
      skills: parse<SkillId[]>(r.skills, []),
      plugins: normalizePlugins(parse<PluginRef[]>(r.plugins, [])),
      subscriptions: normalizeSubscriptions(parse<AgentSubscription[]>(r.subscriptions, [])),
      chat: normalizeChat(r.name, parse<Partial<AgentChatConfig>>(r.chat, {})),
      state: r.state as Agent["state"],
    };
  }

  /** Update identity, hierarchy, injected capabilities, room config and subscriptions. */
  updateAgent(id: AgentId, patch: {
    name?: string;
    soul?: string;
    parent?: AgentId;
    skills?: SkillId[];
    plugins?: PluginRef[];
    subscriptions?: AgentSubscription[];
    chat?: Partial<AgentChatConfig>;
  }): Agent | undefined {
    const existing = this.getAgent(id);
    if (!existing) return undefined;
    if (patch.parent !== undefined) this.assertParent(id, patch.parent);
    const name = patch.name?.trim() || existing.name;
    const soul = patch.soul ?? existing.soul.text;
    const soulVersion = soul === existing.soul.text ? existing.soul.version : existing.soul.version + 1;
    const chat = normalizeChat(name, { ...existing.chat, ...patch.chat });
    this.db.query(
      `UPDATE agents SET name = ?, soul = ?, soul_version = ?, parent = ?, skills = ?, plugins = ?,
       subscriptions = ?, chat = ?, updated_at = ? WHERE id = ?`,
    ).run(
      name,
      soul,
      soulVersion,
      patch.parent ?? existing.parent ?? null,
      JSON.stringify(patch.skills ?? existing.skills),
      JSON.stringify(normalizePlugins(patch.plugins ?? existing.plugins)),
      JSON.stringify(normalizeSubscriptions(patch.subscriptions ?? existing.subscriptions)),
      JSON.stringify(chat),
      this.clock.now(),
      id,
    );
    return this.getAgent(id);
  }

  /** The protocol object for one bot: hierarchy, injected capabilities and event bindings. */
  manifest(id: AgentId): AgentManifest | undefined {
    const agent = this.getAgent(id);
    if (!agent) return undefined;
    return {
      agent: agent.id,
      parent: agent.parent,
      skills: agent.skills,
      plugins: agent.plugins,
      subscriptions: agent.subscriptions,
    };
  }

  putManifest(id: AgentId, input: {
    parent?: AgentId | null;
    skills?: SkillId[];
    plugins?: PluginRef[];
    subscriptions?: AgentSubscription[];
  }): AgentManifest | undefined {
    const existing = this.getAgent(id);
    if (!existing) return undefined;
    if (typeof input.parent === "string") this.assertParent(id, input.parent);
    const parent = input.parent === null ? null : input.parent ?? existing.parent ?? null;
    this.db.query(
      "UPDATE agents SET parent = ?, skills = ?, plugins = ?, subscriptions = ?, updated_at = ? WHERE id = ?",
    ).run(
      parent,
      JSON.stringify(input.skills ?? existing.skills),
      JSON.stringify(normalizePlugins(input.plugins ?? existing.plugins)),
      JSON.stringify(normalizeSubscriptions(input.subscriptions ?? existing.subscriptions)),
      this.clock.now(),
      id,
    );
    return this.manifest(id);
  }

  /** Create a child under a sibling. The child inherits the workspace, not the parent's soul. */
  createChild(parentId: AgentId, input: {
    name: string;
    soul: string;
    skills?: SkillId[];
    plugins?: PluginRef[];
    subscriptions?: AgentSubscription[];
    chat?: Partial<AgentChatConfig>;
  }): Agent | undefined {
    const parent = this.getAgent(parentId);
    if (!parent) return undefined;
    return this.createAgent({
      workspace: parent.workspace,
      name: input.name,
      soul: input.soul,
      parent: parentId,
      skills: input.skills,
      plugins: input.plugins,
      subscriptions: input.subscriptions,
      chat: input.chat,
    });
  }

  childrenOf(agentId: AgentId): Agent[] {
    const rows = this.db.query("SELECT id FROM agents WHERE parent = ? ORDER BY created_at").all(agentId) as Array<{ id: string }>;
    return rows.map((row) => this.getAgent(row.id as AgentId)!).filter(Boolean);
  }

  // ───────── rooms & DMs ─────────

  rooms(workspace?: WorkspaceId): Room[] {
    const rows = workspace
      ? this.db.query("SELECT * FROM rooms WHERE workspace = ? ORDER BY created_at").all(workspace) as RoomRow[]
      : this.db.query("SELECT * FROM rooms ORDER BY created_at").all() as RoomRow[];
    return rows.map((row) => this.toRoom(row));
  }

  getRoom(id: RoomId): Room | undefined {
    const row = this.db.query("SELECT * FROM rooms WHERE id = ?").get(id) as RoomRow | null;
    return row ? this.toRoom(row) : undefined;
  }

  /** The deterministic Lobby room for a workspace. Created lazily for old databases. */
  ensureLobby(workspace: WorkspaceId): Room {
    const id = `room_lobby_${workspace.slice(3)}` as RoomId;
    const existing = this.getRoom(id);
    if (existing) return existing;
    const ws = this.getWorkspace(workspace);
    if (!ws) throw new Error(`unknown workspace ${workspace}`);
    return this.createRoom({ workspace, name: "Lobby", kind: "room", lead: ws.coordinator, members: [ws.coordinator] });
  }

  createRoom(input: {
    workspace: WorkspaceId;
    name?: string;
    kind?: Room["kind"];
    lead?: AgentId;
    members?: AgentId[];
  }): Room {
    const workspace = this.getWorkspace(input.workspace);
    if (!workspace) throw new Error("unknown workspace");
    const kind = input.kind ?? "room";
    const members = this.#roomMembers(input.workspace, input.members ?? []);
    if (kind === "dm" && members.length !== 1) throw new Error("invalid_room: a DM has exactly one agent");
    if (members.length === 0) throw new Error("invalid_room: a room needs at least one agent");
    const lead = input.lead && members.includes(input.lead)
      ? input.lead
      : members.includes(workspace.coordinator)
        ? workspace.coordinator
        : members[0]!;
    const name = input.name?.trim() || (kind === "dm"
      ? this.getAgent(members[0]!)?.name ?? "Direct message"
      : `Room ${this.rooms(input.workspace).length + 1}`);
    const id = newId("room") as RoomId;
    const at = this.clock.now();
    this.db.query(
      "INSERT INTO rooms (id,workspace,name,kind,lead,members,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run(id, input.workspace, name, kind, lead, JSON.stringify(members), at, at);
    return this.getRoom(id)!;
  }

  updateRoom(id: RoomId, patch: { name?: string; lead?: AgentId; members?: AgentId[] }): Room | undefined {
    const current = this.getRoom(id);
    if (!current) return undefined;
    const members = patch.members ? this.#roomMembers(current.workspace, patch.members) : current.members;
    if (current.kind === "dm" && members.length !== 1) throw new Error("invalid_room: a DM has exactly one agent");
    if (members.length === 0) throw new Error("invalid_room: a room needs at least one agent");
    const lead = patch.lead && members.includes(patch.lead) ? patch.lead : members.includes(current.lead) ? current.lead : members[0]!;
    const at = this.clock.now();
    this.db.query("UPDATE rooms SET name=?, lead=?, members=?, updated_at=? WHERE id=?").run(
      patch.name?.trim() || current.name, lead, JSON.stringify(members), at, id,
    );
    return this.getRoom(id);
  }

  deleteRoom(id: RoomId): boolean {
    if (id.startsWith("room_lobby_")) return false;
    const result = this.db.query("DELETE FROM rooms WHERE id = ?").run(id);
    return result.changes > 0;
  }

  #roomMembers(workspace: WorkspaceId, members: AgentId[]): AgentId[] {
    const found = new Map<AgentId, true>();
    for (const id of members) {
      const agent = this.getAgent(id);
      if (agent && agent.workspace === workspace) found.set(agent.id, true);
    }
    return [...found.keys()];
  }

  private toRoom(row: RoomRow): Room {
    return {
      id: row.id as RoomId,
      workspace: row.workspace as WorkspaceId,
      name: row.name,
      kind: row.kind as Room["kind"],
      lead: row.lead as AgentId,
      members: parse<AgentId[]>(row.members, []),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** The pinned profile surface, if the user generated one after deployment. */
  agentSurface(agentId: AgentId): AgentSurface | undefined {
    const row = this.db.query("SELECT agent, workspace, messages, updated_at FROM agent_surfaces WHERE agent = ?").get(agentId) as
      | { agent: string; workspace: string; messages: string; updated_at: string }
      | null;
    if (!row) return undefined;
    return {
      agent: row.agent as AgentId,
      workspace: row.workspace as WorkspaceId,
      messages: parse<unknown[]>(row.messages, []),
      updatedAt: row.updated_at,
    };
  }

  putAgentSurface(agentId: AgentId, messages: unknown[]): AgentSurface | undefined {
    const agent = this.getAgent(agentId);
    if (!agent) return undefined;
    this.db.query(
      "INSERT INTO agent_surfaces (agent, workspace, messages, updated_at) VALUES (?,?,?,?) " +
      "ON CONFLICT(agent) DO UPDATE SET messages = excluded.messages, updated_at = excluded.updated_at",
    ).run(agent.id, agent.workspace, JSON.stringify(messages), this.clock.now());
    return this.agentSurface(agent.id);
  }

  deleteAgentSurface(agentId: AgentId): boolean {
    const result = this.db.query("DELETE FROM agent_surfaces WHERE agent = ?").run(agentId);
    return result.changes > 0;
  }

  /** Reject a parent from another workspace, a self-parent, or a cycle. */
  private assertParent(id: AgentId, parent: AgentId): void {
    if (id === parent) throw new Error("invalid_parent: an agent cannot parent itself");
    const agent = this.getAgent(id);
    const candidate = this.getAgent(parent);
    if (!agent || !candidate) throw new Error("invalid_parent: unknown agent");
    if (agent.workspace !== candidate.workspace) throw new Error("invalid_parent: cross-workspace parent");
    let cursor: AgentId | undefined = parent;
    const seen = new Set<string>();
    while (cursor) {
      if (cursor === id) throw new Error("invalid_parent: cycle");
      if (seen.has(cursor)) throw new Error("invalid_parent: cycle");
      seen.add(cursor);
      cursor = this.getAgent(cursor)?.parent;
    }
  }

  /** Active agents that declare an event subscription. Intake evaluates these before routing. */
  agentsFor(workspace: WorkspaceId): Agent[] {
    return this.listAgents(workspace).data.filter((agent) => agent.state === "active");
  }

  agentByHandle(workspace: WorkspaceId, handle: string): Agent | undefined {
    const wanted = handle.toLowerCase().replace(/^@/, "");
    return this.agentsFor(workspace).find((agent) =>
      agent.chat.handles.includes(wanted) || agentSlug(agent.name) === wanted,
    );
  }

  /**
   * Clone an agent's identity and subscriptions into a sibling with a fresh handle.
   * Used when a room turn exceeds the agent's capacity and it may spawn.
   */
  spawnAgent(templateId: AgentId): Agent | undefined {
    const template = this.getAgent(templateId);
    if (!template) return undefined;
    const siblings = this.listAgents(template.workspace).data.filter((agent) =>
      agent.id !== template.id && agent.name.startsWith(template.name),
    );
    const suffix = siblings.length + 2;
    const name = `${template.name} ${suffix}`;
    return this.createAgent({
      workspace: template.workspace,
      name,
      soul: template.soul.text,
      parent: template.parent,
      skills: template.skills,
      plugins: template.plugins,
      subscriptions: template.subscriptions,
      chat: { ...template.chat, handles: [...template.chat.handles.map((h) => `${h}-${suffix}`), agentSlug(name)] },
    });
  }

  listAgents(ws?: WorkspaceId): Page<Agent> {
    const rows = (ws
      ? this.db.query("SELECT id FROM agents WHERE workspace = ? ORDER BY created_at").all(ws)
      : this.db.query("SELECT id FROM agents ORDER BY created_at").all()) as Array<{ id: string }>;
    return { data: rows.map((r) => this.getAgent(r.id as AgentId)!).filter(Boolean) };
  }

  setAgentState(id: AgentId, state: Agent["state"]): Agent | undefined {
    this.db.query("UPDATE agents SET state = ?, updated_at = ? WHERE id = ?").run(state, this.clock.now(), id);
    return this.getAgent(id);
  }

  putRole(role: Role): Role {
    const existing = this.getRole(role.id);
    const version = existing ? existing.instructions.version + 1 : role.instructions.version;
    this.db.query(
      `INSERT INTO roles (id,name,instructions,instructions_version,runtime,context,session,executes,may,dispositions,tools,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name,instructions=excluded.instructions,
         instructions_version=excluded.instructions_version,runtime=excluded.runtime,context=excluded.context,
         session=excluded.session,executes=excluded.executes,may=excluded.may,dispositions=excluded.dispositions,tools=excluded.tools`,
    ).run(
      role.id,
      role.name,
      role.instructions.text,
      version,
      JSON.stringify(role.runtime),
      JSON.stringify(role.context),
      JSON.stringify(role.session),
      role.executes ? 1 : 0,
      JSON.stringify(role.may),
      JSON.stringify(role.dispositions),
      JSON.stringify(role.tools),
      this.clock.now(),
    );
    return this.getRole(role.id)!;
  }

  getRole(id: string): Role | undefined {
    const r = this.db.query("SELECT * FROM roles WHERE id = ?").get(id) as
      | { id: string; name: string; instructions: string; instructions_version: number; runtime: string; context: string; session: string; executes: number; may: string; dispositions: string; tools: string }
      | null;
    if (!r) return undefined;
    return {
      id: r.id as Role["id"],
      name: r.name,
      instructions: { text: r.instructions, version: r.instructions_version, sha256: hash(r.instructions) },
      runtime: parse<Role["runtime"]>(r.runtime, { prefer: [], fallbackAfterErrors: 2 }),
      context: parse<Role["context"]>(r.context, { version: 1, budgetBytes: 8_192, inherit: "compile", sections: [] }),
      session: parse<Role["session"]>(r.session, { keepWarmSeconds: 0, rollover: { atContextFraction: 0.8, onAgentCompaction: "record" }, continuity: "fresh-per-run", correctiveWakes: 1, maxAttempts: 3, stuckAfter: "PT5M" }),
      skills: [],
      knowledge: [],
      tools: parse<string[]>(r.tools, []),
      may: parse<Role["may"]>(r.may, {}),
      dispositions: parse<Role["dispositions"]>(r.dispositions, []),
      executes: Boolean(r.executes),
    };
  }

  listRoles(): Page<Role> {
    const rows = this.db.query("SELECT id FROM roles ORDER BY id").all() as Array<{ id: string }>;
    return { data: rows.map((r) => this.getRole(r.id)!).filter(Boolean) };
  }

  /** Default worker role used when a task names a role that does not exist yet. */
  defaultRole(): Role {
    const existing = this.getRole("role_worker");
    if (existing) return existing;
    return this.putRole({
      id: "role_worker" as Role["id"],
      name: "Worker",
      instructions: { text: "Do the task. End every run with exactly one typed disposition as JSON.", version: 1, sha256: hash("worker") },
      runtime: { prefer: this.defaultRuntimePrefer(), fallbackAfterErrors: 2 },
      context: { version: 1, budgetBytes: 24_576, inherit: "compile", sections: [{ kind: "entries", kinds: ["input", "output", "observation"], scope: { kind: "workspace" }, last: 30 }] },
      session: { keepWarmSeconds: 0, rollover: { atContextFraction: 0.8, onAgentCompaction: "record" }, continuity: "resume", correctiveWakes: 1, maxAttempts: 3, stuckAfter: "PT5M" },
      skills: [], knowledge: [], tools: ["act"],
      may: { read: "inferred", comment: "explicit", post: "explicit", push: "explicit", open_pr: "explicit", merge: "attention", deploy: "attention", email: "explicit", purchase: "attention", spend: "attention" },
      dispositions: ["done", "quiet", "waiting", "blocked", "in_review", "delegated", "handoff", "failed"],
      executes: true,
    });
  }

  private defaultRuntimePrefer(): Role["runtime"]["prefer"] {
    return defaultChoices(this.cfg) as Role["runtime"]["prefer"];
  }

  // ───────── tasks ─────────

  createTask(input: {
    workspace: WorkspaceId;
    agent: AgentId;
    role: string;
    goal: string;
    parent?: TaskId;
    priority?: Task["priority"];
    visibility?: Task["visibility"];
    mandate?: Partial<Mandate>;
    worktree?: Task["worktree"];
    env?: Record<string, string>;
    contracts?: CompletionContract[];
    subscriptions?: string[];
    template?: Task["template"];
    createdBy?: Task["createdBy"];
  }): Task {
    const id = newId("task") as TaskId;
    const at = this.clock.now();
    const mandate: Mandate = {
      strength: input.mandate?.strength ?? "explicit",
      scope: input.mandate?.scope ?? "task only",
      grantedBy: (input.mandate?.grantedBy ?? "ent_owner") as EntryId,
      policyVersion: input.mandate?.policyVersion ?? "v1",
    };
    this.db.query(
      `INSERT INTO tasks (id,workspace,agent,role,goal,parent,state,priority,visibility,mandate,subscriptions,worktree,env,contracts,checkpoint,followed,tainted,usage,template,created_by,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id, input.workspace, input.agent, input.role, input.goal, input.parent ?? null, "queued",
      input.priority ?? "normal", input.visibility ?? "normal", JSON.stringify(mandate),
      JSON.stringify(input.subscriptions ?? []), input.worktree ? JSON.stringify(input.worktree) : null,
      JSON.stringify(input.env ?? {}), JSON.stringify(input.contracts ?? []), null, 0, 0,
      JSON.stringify({ cost: { amount: 0, currency: "USD" }, runs: 0 }),
      input.template ? JSON.stringify(input.template) : null,
      JSON.stringify(input.createdBy ?? { trust: "owner" }), at, at,
    );
    this.appendEvent("task.updated", input.workspace, { task: this.getTask(id) });
    return this.getTask(id)!;
  }

  getTask(id: TaskId): Task | undefined {
    const r = this.db.query("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | null;
    return r ? this.toTask(r) : undefined;
  }

  private toTask(r: TaskRow): Task {
    return {
      id: r.id as TaskId,
      workspace: r.workspace as WorkspaceId,
      agent: r.agent as AgentId,
      role: r.role as Role["id"],
      goal: r.goal,
      parent: (r.parent ?? undefined) as TaskId | undefined,
      state: r.state as TaskState,
      priority: r.priority as Task["priority"],
      visibility: r.visibility as Task["visibility"],
      mandate: parse<Mandate>(r.mandate, { strength: "explicit", scope: "task only", grantedBy: "ent_owner" as EntryId, policyVersion: "v1" }),
      subscriptions: parse<string[]>(r.subscriptions, []),
      worktree: parse<Task["worktree"]>(r.worktree, undefined),
      env: parse<Record<string, string>>(r.env, {}),
      contracts: parse<CompletionContract[]>(r.contracts, []),
      ...(r.template ? { template: parse<Task["template"]>(r.template as string, undefined) } : {}),
      checkpoint: (r.checkpoint ?? undefined) as EntryId | undefined,
      followed: Boolean(r.followed),
      tainted: Boolean(r.tainted),
      usage: parse<Task["usage"]>(r.usage, { cost: { amount: 0, currency: "USD" }, runs: 0 }),
      createdBy: parse<Task["createdBy"]>(r.created_by, { trust: "owner" }),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listTasks(filter: { workspace?: WorkspaceId; agent?: AgentId; state?: TaskState; parent?: TaskId } = {}): Page<Task> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.workspace) { where.push("workspace = ?"); args.push(filter.workspace); }
    if (filter.agent) { where.push("agent = ?"); args.push(filter.agent); }
    if (filter.state) { where.push("state = ?"); args.push(filter.state); }
    if (filter.parent) { where.push("parent = ?"); args.push(filter.parent); }
    const rows = this.db.query(
      `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 200`,
    ).all(...(args as never[])) as TaskRow[];
    return { data: rows.map((r) => this.toTask(r)) };
  }

  updateTask(id: TaskId, patch: Partial<Pick<Task, "goal" | "priority" | "agent" | "role" | "contracts" | "visibility" | "state" | "followed" | "checkpoint" | "tainted" | "env">>): Task | undefined {
    const current = this.getTask(id);
    if (!current) return undefined;
    const next: Task = { ...current, updatedAt: this.clock.now() };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) (next as unknown as Record<string, unknown>)[key] = value;
    }
    this.db.query(
      `UPDATE tasks SET goal=?,priority=?,agent=?,role=?,contracts=?,visibility=?,state=?,followed=?,checkpoint=?,tainted=?,env=?,updated_at=? WHERE id=?`,
    ).run(
      next.goal, next.priority, next.agent, next.role, JSON.stringify(next.contracts), next.visibility,
      next.state, next.followed ? 1 : 0, next.checkpoint ?? null, next.tainted ? 1 : 0,
      JSON.stringify(next.env ?? {}), next.updatedAt, id,
    );
    this.appendEvent("task.updated", next.workspace, { task: next });
    if (next.state === "done" && current.state !== "done" && next.template) this.releaseTemplateStep(id);
    return next;
  }

  /**
   * Release waiting template steps whose dependencies are done. A gate that is
   * answered and a task that finishes both end in `done`, so one rule covers
   * both. A failed or cancelled step leaves its dependents waiting for a person.
   */
  releaseTemplateStep(stepTask: TaskId): Task[] {
    const task = this.getTask(stepTask);
    if (!task?.template || !task.parent) return [];
    const template = this.getTemplate(task.template.id);
    if (!template) return [];
    const siblings = this.listTasks({ parent: task.parent }).data
      .filter((candidate) => candidate.template?.id === template.id);
    const byStep = new Map(siblings.map((candidate) => [candidate.template!.step, candidate]));
    const released: Task[] = [];
    for (const step of template.steps) {
      // A gate waits for the owner, not for its dependencies: it keeps its
      // attention and becomes done when that attention is answered.
      if (step.kind === "approval" || !step.after?.length) continue;
      const candidate = byStep.get(step.id);
      if (!candidate || candidate.state !== "waiting") continue;
      if (!step.after.every((dependency) => byStep.get(dependency)?.state === "done")) continue;
      const updated = this.updateTask(candidate.id, { state: "queued" });
      if (updated) released.push(updated);
    }
    if (template.steps.every((step) => byStep.get(step.id)?.state === "done")) {
      this.updateTask(task.parent, { state: "done" });
    }
    return released;
  }

  taskDetail(id: TaskId): (Task & { runs: Run[]; children: Task[]; session?: Session }) | undefined {
    const task = this.getTask(id);
    if (!task) return undefined;
    const runs = this.listRuns(id);
    const children = this.listTasks({ parent: id }).data;
    const live = this.liveRun(id);
    const session = this.getSession(live?.session ?? runs[0]?.session);
    return { ...task, runs, children, session };
  }

  // ───────── views, knowledge, templates, policies, config ─────────

  putView(input: {
    id?: ViewId;
    workspace: WorkspaceId;
    title: string;
    filter: string;
    layout: View["layout"];
    pinnedCards?: Card[];
  }): View {
    const existing = input.id ? this.getView(input.id) : undefined;
    if (existing && existing.workspace !== input.workspace) throw new Error("view belongs to another workspace");
    const id = existing?.id ?? input.id ?? (newId("view") as ViewId);
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO views (id,workspace,title,filter,layout,pinned_cards,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET title=excluded.title,filter=excluded.filter,
         layout=excluded.layout,pinned_cards=excluded.pinned_cards,updated_at=excluded.updated_at`,
    ).run(id, input.workspace, input.title, input.filter, input.layout,
      JSON.stringify(input.pinnedCards ?? []), at, at);
    return this.getView(id)!;
  }

  getView(id: ViewId): View | undefined {
    const row = this.db.query("SELECT * FROM views WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!row) return undefined;
    return {
      id: row.id as ViewId,
      workspace: row.workspace as WorkspaceId,
      title: String(row.title),
      filter: String(row.filter),
      layout: row.layout as View["layout"],
      ...(String(row.pinned_cards) !== "[]"
        ? { pinnedCards: parse<Card[]>(row.pinned_cards as string, []) }
        : {}),
    };
  }

  listViews(workspace: WorkspaceId): Page<View> {
    const rows = this.db.query(
      "SELECT id FROM views WHERE workspace = ? ORDER BY updated_at DESC, rowid DESC LIMIT 200",
    ).all(workspace) as Array<{ id: string }>;
    return { data: rows.map((row) => this.getView(row.id as ViewId)).filter((view): view is View => Boolean(view)) };
  }

  createKnowledge(input: Omit<Knowledge, "id"> & { id?: KnowledgeId }): Knowledge {
    const id = input.id ?? (newId("kn") as KnowledgeId);
    this.db.query(
      "INSERT INTO knowledge (id,name,kind,ref,scope,created_at) VALUES (?,?,?,?,?,?)",
    ).run(id, input.name, input.kind, input.ref, JSON.stringify(input.scope), this.clock.now());
    return this.getKnowledge(id)!;
  }

  getKnowledge(id: KnowledgeId): Knowledge | undefined {
    const row = this.db.query("SELECT * FROM knowledge WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row
      ? {
        id: row.id as KnowledgeId,
        name: String(row.name),
        kind: row.kind as Knowledge["kind"],
        ref: String(row.ref),
        scope: parse<Scope>(row.scope as string, { kind: "workspace" }),
      }
      : undefined;
  }

  listKnowledge(): Page<Knowledge> {
    const rows = this.db.query("SELECT id FROM knowledge ORDER BY created_at DESC LIMIT 200").all() as Array<{ id: string }>;
    return { data: rows.map((row) => this.getKnowledge(row.id as KnowledgeId)).filter((item): item is Knowledge => Boolean(item)) };
  }

  removeKnowledge(id: KnowledgeId): boolean {
    return this.db.query("DELETE FROM knowledge WHERE id = ?").run(id).changes > 0;
  }

  putTemplate(input: Omit<Template, "id"> & { id?: TemplateId }): Template {
    const id = input.id ?? (newId("tpl") as TemplateId);
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO templates (id,name,steps,created_at,updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name,steps=excluded.steps,updated_at=excluded.updated_at`,
    ).run(id, input.name, JSON.stringify(input.steps), at, at);
    return this.getTemplate(id)!;
  }

  getTemplate(id: TemplateId): Template | undefined {
    const row = this.db.query("SELECT * FROM templates WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row
      ? { id: row.id as TemplateId, name: String(row.name), steps: parse<Template["steps"]>(row.steps as string, []) }
      : undefined;
  }

  listTemplates(): Page<Template> {
    const rows = this.db.query("SELECT id FROM templates ORDER BY name LIMIT 200").all() as Array<{ id: string }>;
    return { data: rows.map((row) => this.getTemplate(row.id as TemplateId)).filter((item): item is Template => Boolean(item)) };
  }

  putPolicy(input: {
    id?: PolicyId;
    workspace: WorkspaceId;
    text: string;
    action: Policy["action"];
    mode?: Policy["mode"];
  }): Policy {
    const existing = input.id ? this.getPolicy(input.id) : undefined;
    if (existing && existing.workspace !== input.workspace) throw new Error("policy belongs to another workspace");
    const id = existing?.id ?? input.id ?? (newId("pol") as PolicyId);
    const at = this.clock.now();
    const version = existing ? existing.version + 1 : 1;
    this.db.query(
      `INSERT INTO policies (id,workspace,text,mode,action,stats,version,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET text=excluded.text,mode=excluded.mode,action=excluded.action,
         version=excluded.version,updated_at=excluded.updated_at`,
    ).run(id, input.workspace, input.text, input.mode ?? existing?.mode ?? "observe",
      JSON.stringify(input.action), JSON.stringify(existing?.stats ?? { wouldAct: 0, labeled: 0, agreed: 0 }),
      version, existing ? at : at, at);
    return this.getPolicy(id)!;
  }

  getPolicy(id: PolicyId): Policy | undefined {
    const row = this.db.query("SELECT * FROM policies WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!row) return undefined;
    return {
      id: row.id as PolicyId,
      workspace: row.workspace as WorkspaceId,
      text: String(row.text),
      mode: row.mode as Policy["mode"],
      action: parse<Policy["action"]>(row.action as string, { agent: "agt_coordinator" as never, role: "role_worker" as never, visibility: "normal" }),
      stats: parse<Policy["stats"]>(row.stats as string, { wouldAct: 0, labeled: 0, agreed: 0 }),
      version: Number(row.version),
    };
  }

  listPolicies(filter: { workspace?: WorkspaceId } = {}): Page<Policy> {
    const rows = (filter.workspace
      ? this.db.query("SELECT id FROM policies WHERE workspace = ? ORDER BY updated_at DESC, rowid DESC LIMIT 200").all(filter.workspace)
      : this.db.query("SELECT id FROM policies ORDER BY updated_at DESC, rowid DESC LIMIT 200").all()) as Array<{ id: string }>;
    return { data: rows.map((row) => this.getPolicy(row.id as PolicyId)).filter((item): item is Policy => Boolean(item)) };
  }

  setPolicyMode(id: PolicyId, mode: Policy["mode"]): Policy | undefined {
    this.db.query("UPDATE policies SET mode = ?, updated_at = ? WHERE id = ?").run(mode, this.clock.now(), id);
    return this.getPolicy(id);
  }

  recordPolicyObservation(policy: PolicyId, entry: EntryId, decision: EventDisposition): void {
    const seen = this.db.query("SELECT 1 FROM policy_observations WHERE policy = ? AND entry = ?")
      .get(policy, entry);
    this.db.query(
      `INSERT INTO policy_observations (policy,entry,decision,label,note,at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(policy,entry) DO UPDATE SET decision=excluded.decision,at=excluded.at`,
    ).run(policy, entry, JSON.stringify(decision), null, null, this.clock.now());
    if (!seen) {
      const current = this.getPolicy(policy);
      if (current) {
        this.db.query("UPDATE policies SET stats = ? WHERE id = ?").run(
          JSON.stringify({ ...current.stats, wouldAct: current.stats.wouldAct + 1 }), policy,
        );
      }
    }
  }

  listPolicyObservations(policy: PolicyId): Page<{ entry: EntryId; decision: EventDisposition; label?: "agree" | "disagree" }> {
    const rows = this.db.query(
      "SELECT entry,decision,label FROM policy_observations WHERE policy = ? ORDER BY at DESC LIMIT 200",
    ).all(policy) as Array<{ entry: string; decision: string; label: string | null }>;
    return {
      data: rows.map((row) => ({
        entry: row.entry as EntryId,
        decision: parse<EventDisposition>(row.decision as string, undefined as never),
        ...(row.label ? { label: row.label as "agree" | "disagree" } : {}),
      })),
    };
  }

  labelPolicyObservation(
    policy: PolicyId,
    entry: EntryId,
    label: "agree" | "disagree",
    note?: string,
  ): Policy | undefined {
    const row = this.db.query("SELECT label FROM policy_observations WHERE policy = ? AND entry = ?")
      .get(policy, entry) as { label: string | null } | null;
    if (!row) return undefined;
    this.db.query("UPDATE policy_observations SET label = ?, note = ? WHERE policy = ? AND entry = ?")
      .run(label, note ?? null, policy, entry);
    const current = this.getPolicy(policy);
    if (!current) return undefined;
    const first = row.label === null;
    const wasAgree = row.label === "agree";
    const stats = {
      ...current.stats,
      labeled: current.stats.labeled + (first ? 1 : 0),
      agreed: current.stats.agreed + (label === "agree" ? 1 : 0) - (wasAgree ? 1 : 0),
    };
    this.db.query("UPDATE policies SET stats = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(stats), this.clock.now(), policy);
    return this.getPolicy(policy);
  }

  recordConfigRevision(input: Omit<ConfigRevision, "id">): ConfigRevision {
    const id = newId("rev") as RevisionId;
    this.db.query(
      "INSERT INTO config_revisions (id,repo,revision_commit,state,errors,activated_at,created_at) VALUES (?,?,?,?,?,?,?)",
    ).run(id, input.repo, input.commit, input.state, JSON.stringify(input.errors), input.activatedAt ?? null, this.clock.now());
    return this.getConfigRevision(id)!;
  }

  getConfigRevision(id: RevisionId): ConfigRevision | undefined {
    const row = this.db.query("SELECT * FROM config_revisions WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row
      ? {
        id: row.id as RevisionId,
        repo: String(row.repo),
        commit: String(row.revision_commit),
        state: row.state as ConfigRevision["state"],
        errors: parse<ConfigRevision["errors"]>(row.errors as string, []),
        ...(row.activated_at ? { activatedAt: String(row.activated_at) } : {}),
      }
      : undefined;
  }

  activeConfigRevision(): ConfigRevision | undefined {
    const row = this.db.query(
      "SELECT id FROM config_revisions WHERE state = 'active' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get() as { id: string } | null;
    return row ? this.getConfigRevision(row.id as RevisionId) : undefined;
  }

  supersedeConfigRevisions(): void {
    this.db.query("UPDATE config_revisions SET state = 'superseded' WHERE state = 'active'").run();
  }

  listConfigRevisions(): Page<ConfigRevision> {
    const rows = this.db.query("SELECT id FROM config_revisions ORDER BY created_at DESC, rowid DESC LIMIT 200").all() as Array<{ id: string }>;
    return { data: rows.map((row) => this.getConfigRevision(row.id as RevisionId)).filter((item): item is ConfigRevision => Boolean(item)) };
  }

  // ───────── runs & leases ─────────

  liveRun(task: TaskId): Run | undefined {
    const r = this.db.query("SELECT * FROM runs WHERE task = ? AND state != 'ended' ORDER BY started_at DESC LIMIT 1").get(task) as RunRow | null;
    return r ? this.toRun(r) : undefined;
  }

  createRun(input: {
    task: TaskId;
    sessionRef: SessionRef;
    reason: Run["reason"];
    holder: string;
    leaseMs: number;
    brief?: string;
    attempt?: number;
    inputs?: InputId[];
  }): Run {
    return this.db.transaction(() => {
      const task = this.getTask(input.task);
      if (!task) throw new Error(`unknown task ${input.task}`);
      const live = this.liveRun(input.task);
      if (live) throw new Error(`task ${input.task} already has live run ${live.id}`);
      const id = newId("run") as RunId;
      const started = this.clock.now();
      const expires = new Date(this.clock.ms() + input.leaseMs).toISOString();
      const fence = this.nextFence(input.task);
      this.db.query(
        `INSERT INTO runs (id,task,session_ref,reason,lease_holder,fence,lease_expires_at,state,brief,disposition,attempt,usage,last_activity_at,inputs,started_at,ended_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        id, input.task, input.sessionRef, input.reason, input.holder, fence, expires, "starting",
        input.brief ?? null, null, input.attempt ?? 0, null, started, JSON.stringify(input.inputs ?? []), started, null,
      );
      this.updateTask(input.task, { state: "running" });
      const run = this.getRun(id)!;
      this.appendEvent("run.updated", task.workspace, { run });
      return run;
    })();
  }

  private nextFence(task: TaskId): number {
    const row = this.db.query("SELECT COALESCE(MAX(fence),0) AS f FROM runs WHERE task = ?").get(task) as { f: number };
    return row.f + 1;
  }

  getRun(id: RunId): Run | undefined {
    const r = this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null;
    return r ? this.toRun(r) : undefined;
  }

  private toRun(r: RunRow): Run {
    return {
      id: r.id as RunId,
      task: r.task as TaskId,
      session: r.session_ref as SessionRef,
      reason: r.reason as Run["reason"],
      lease: { holder: r.lease_holder, fence: r.fence, expiresAt: r.lease_expires_at },
      state: r.state as Run["state"],
      brief: (r.brief ?? undefined) as Run["brief"],
      disposition: parse<Disposition | undefined>(r.disposition, undefined),
      attempt: r.attempt,
      usage: parse<Run["usage"]>(r.usage, undefined),
      lastActivityAt: r.last_activity_at ?? undefined,
      inputs: parse<InputId[]>(r.inputs, []),
      startedAt: r.started_at,
      endedAt: r.ended_at ?? undefined,
    };
  }

  listRuns(task: TaskId): Run[] {
    return (this.db.query("SELECT * FROM runs WHERE task = ? ORDER BY started_at DESC").all(task) as RunRow[]).map((r) => this.toRun(r));
  }

  /** Cost and run usage by agent and task, plus router latency over a period. */
  usage(filter: { workspace?: WorkspaceId; from?: string; to?: string } = {}): Usage {
    const to = filter.to ?? this.clock.now();
    const from = filter.from ?? new Date(this.clock.ms() - 30 * 86_400_000).toISOString();
    const rows = (filter.workspace
      ? this.db.query(
        `SELECT r.id, r.task, r.usage, r.started_at, r.ended_at, t.agent, t.workspace
         FROM runs r JOIN tasks t ON t.id = r.task
         WHERE t.workspace = ? AND r.started_at >= ? AND r.started_at <= ?`,
      ).all(filter.workspace, from, to)
      : this.db.query(
        `SELECT r.id, r.task, r.usage, r.started_at, r.ended_at, t.agent, t.workspace
         FROM runs r JOIN tasks t ON t.id = r.task
         WHERE r.started_at >= ? AND r.started_at <= ?`,
      ).all(from, to)) as Array<{
        id: string; task: string; usage: string | null; started_at: string; ended_at: string | null;
        agent: string; workspace: string;
      }>;
    let amount = 0;
    const byAgent = new Map<string, { cost: number; runs: number }>();
    const byTask = new Map<string, { cost: number; runs: number }>();
    const durations: number[] = [];
    for (const row of rows) {
      const usage = parse<Run["usage"]>(row.usage, undefined);
      const cost = usage?.cost?.amount ?? 0;
      amount += cost;
      const agent = byAgent.get(row.agent) ?? { cost: 0, runs: 0 };
      agent.cost += cost; agent.runs += 1; byAgent.set(row.agent, agent);
      const task = byTask.get(row.task) ?? { cost: 0, runs: 0 };
      task.cost += cost; task.runs += 1; byTask.set(row.task, task);
      if (row.ended_at) durations.push(new Date(row.ended_at).getTime() - new Date(row.started_at).getTime());
    }
    durations.sort((a, b) => a - b);
    const p95Ms = durations.length === 0 ? 0 : durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]!;
    return {
      period: { from, to },
      total: { amount, currency: "USD" },
      byAgent: [...byAgent].map(([agent, value]) => ({ agent: agent as Task["agent"], cost: { amount: value.cost, currency: "USD" }, runs: value.runs })),
      byTask: [...byTask].map(([task, value]) => ({ task: task as Task["id"], cost: { amount: value.cost, currency: "USD" }, runs: value.runs })),
      router: { decisions: rows.length, cost: { amount, currency: "USD" }, p95Ms },
      budgets: this.budgetStates(filter.workspace ? [filter.workspace] : this.listWorkspaces().data.map((ws) => ws.id)),
    };
  }

  /** Budget states for the usage page; a missing budget contributes nothing. */
  budgetStates(workspaces: WorkspaceId[]): Usage["budgets"] {
    const period = new Date().toISOString().slice(0, 7);
    const states: Usage["budgets"] = [];
    for (const id of workspaces) {
      const budget = this.getWorkspace(id)?.budget;
      if (!budget || budget.monthly.amount <= 0) continue;
      const used = this.spendFor(id, period) / budget.monthly.amount;
      states.push({
        scope: "workspace",
        id,
        used,
        state: used >= 1 ? "exhausted" : used * 100 >= budget.warnAt ? "warn" : "ok",
      });
    }
    return states;
  }

  /** Session activity is the liveness signal; the watchdog reads this timestamp. */
  touchRun(id: RunId, fence: number, at?: Instant, leaseMs = 60_000): boolean {
    at ??= this.clock.now();
    const result = this.db.query(
      "UPDATE runs SET last_activity_at = ?, lease_expires_at = ? WHERE id = ? AND fence = ? AND state != 'ended'",
    ).run(at, new Date(this.clock.ms() + leaseMs).toISOString(), id, fence);
    return result.changes === 1;
  }

  setRunState(id: RunId, fence: number, state: Run["state"]): boolean {
    const result = this.db.query("UPDATE runs SET state = ? WHERE id = ? AND fence = ? AND state != 'ended'").run(state, id, fence);
    return result.changes === 1;
  }

  /**
   * Exactly one disposition per run. Ending a run also transitions its task and emits
   * typed events. A stale fence is rejected (WRK-4).
   */
  endRun(id: RunId, fence: number, disposition: Disposition): Run {
    return this.db.transaction(() => {
      const run = this.getRun(id);
      if (!run) throw new Error(`unknown run ${id}`);
      if (run.lease.fence !== fence) throw new Error("fence_stale");
      if (run.state === "ended") throw new Error("run_already_ended");
      const at = this.clock.now();
      this.db.query("UPDATE runs SET state='ended', disposition=?, ended_at=? WHERE id=? AND fence=?").run(JSON.stringify(disposition), at, id, fence);
      const task = this.getTask(run.task)!;
      const pending = this.db.query(
        "SELECT COUNT(*) AS n FROM inputs WHERE task = ? AND state IN ('queued','uncertain')",
      ).get(run.task) as { n: number };
      const terminalFailure = disposition.kind === "failed" && !disposition.retryable;
      const state = task.state === "cancelled"
        ? "cancelled"
        : terminalFailure
          ? "failed"
          : pending.n > 0
            ? "queued"
            : taskStateFor(disposition);
      this.updateTask(run.task, { state, checkpoint: disposition.kind === "handoff" ? disposition.checkpoint : task.checkpoint });
      const ended = this.getRun(id)!;
      this.appendEvent("run.updated", task.workspace, { run: ended });
      return ended;
    })();
  }

  recoverableRuns(at?: Instant): Run[] {
    at ??= this.clock.now();
    const rows = this.db.query(
      "SELECT * FROM runs WHERE state != 'ended' AND lease_expires_at < ? ORDER BY started_at",
    ).all(at) as RunRow[];
    return rows.map((r) => this.toRun(r));
  }

  allLiveRuns(): Run[] {
    const rows = this.db.query("SELECT * FROM runs WHERE state != 'ended' ORDER BY started_at").all() as RunRow[];
    return rows.map((r) => this.toRun(r));
  }

  liveRuns(workspace: WorkspaceId): Run[] {
    const rows = this.db.query(
      `SELECT runs.* FROM runs JOIN tasks ON tasks.id = runs.task
       WHERE runs.state != 'ended' AND tasks.workspace = ? ORDER BY runs.started_at`,
    ).all(workspace) as RunRow[];
    return rows.map((r) => this.toRun(r));
  }

  /** Tasks with a non-ended run, used for derived presence. */
  tasksWithLiveRuns(workspace: WorkspaceId): Task[] {
    const rows = this.db.query(
      `SELECT DISTINCT tasks.* FROM runs JOIN tasks ON tasks.id = runs.task
       WHERE runs.state != 'ended' AND tasks.workspace = ?`,
    ).all(workspace) as TaskRow[];
    return rows.map((row) => this.toTask(row));
  }

  stuckRuns(stuckAfterMs: number, at?: number): Run[] {
    const atMs = at ?? this.clock.ms();
    const rows = this.db.query("SELECT * FROM runs WHERE state IN ('starting','working','idle')").all() as RunRow[];
    return rows.map((r) => this.toRun(r)).filter((r) => {
      const last = Date.parse(r.lastActivityAt ?? r.startedAt);
      return atMs - last > stuckAfterMs;
    });
  }

  // ───────── sessions ─────────

  createSession(input: Omit<Session, "createdAt"> & { createdAt?: Instant }): Session {
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO sessions (ref,task,runner,acp_session_id,runtime,capabilities,cursor,origin,warm_until,closed_reason,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      input.ref, input.task, input.runner, input.acpSessionId, JSON.stringify(input.runtime),
      JSON.stringify(input.capabilities), input.cursor, JSON.stringify(input.origin),
      input.warmUntil ?? null, input.closedReason ?? null, at, at,
    );
    return this.getSession(input.ref)!;
  }

  getSession(ref: SessionRef | undefined): Session | undefined {
    if (!ref) return undefined;
    const r = this.db.query("SELECT * FROM sessions WHERE ref = ?").get(ref) as SessionRow | null;
    if (!r) return undefined;
    return {
      ref: r.ref as SessionRef,
      task: r.task as TaskId,
      runner: r.runner as Session["runner"],
      acpSessionId: r.acp_session_id,
      runtime: parse<Session["runtime"]>(r.runtime, { kind: "completion", runner: "local", endpoint: "", model: "", credential: "" }),
      capabilities: parse<Session["capabilities"]>(r.capabilities, { load: false, resume: false, fork: false, usage: false, compaction: false }),
      cursor: r.cursor,
      origin: parse<Session["origin"]>(r.origin, { kind: "new" }),
      warmUntil: r.warm_until ?? undefined,
      closedReason: r.closed_reason as Session["closedReason"],
    };
  }

  listSessions(task: TaskId): Session[] {
    const rows = this.db.query("SELECT ref FROM sessions WHERE task = ? ORDER BY created_at").all(task) as Array<{ ref: string }>;
    return rows.map((r) => this.getSession(r.ref as SessionRef)!).filter(Boolean);
  }

  updateSession(
    ref: SessionRef,
    patch: Partial<Pick<Session, "cursor" | "warmUntil" | "closedReason" | "acpSessionId" | "runner">>,
  ): Session | undefined {
    const current = this.getSession(ref);
    if (!current) return undefined;
    this.db.query(
      "UPDATE sessions SET runner=?, acp_session_id=?, cursor=?, warm_until=?, closed_reason=?, updated_at=? WHERE ref=?",
    ).run(
      patch.runner ?? current.runner,
      patch.acpSessionId ?? current.acpSessionId,
      patch.cursor ?? current.cursor,
      patch.warmUntil ?? current.warmUntil ?? null,
      patch.closedReason ?? current.closedReason ?? null,
      this.clock.now(),
      ref,
    );
    return this.getSession(ref);
  }

  // ───────── provider sessions & runners ─────────

  getProviderSession(key: string): { key: string; provider: string; runner: string; externalId: string; endpoint?: string; updatedAt: Instant } | undefined {
    const r = this.db.query("SELECT * FROM provider_sessions WHERE key = ?").get(key) as
      | { key: string; provider: string; runner: string; external_id: string; endpoint: string | null; updated_at: string }
      | null;
    if (!r) return undefined;
    return {
      key: r.key,
      provider: r.provider,
      runner: r.runner,
      externalId: r.external_id,
      endpoint: r.endpoint ?? undefined,
      updatedAt: r.updated_at,
    };
  }

  setProviderSession(input: { key: string; provider: string; runner: string; externalId: string; endpoint?: string }): void {
    this.db.query(
      `INSERT INTO provider_sessions (key, provider, runner, external_id, endpoint, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET provider=excluded.provider, runner=excluded.runner, external_id=excluded.external_id, endpoint=excluded.endpoint, updated_at=excluded.updated_at`,
    ).run(input.key, input.provider, input.runner, input.externalId, input.endpoint ?? null, this.clock.now());
  }

  deleteProviderSession(key: string): void {
    this.db.query("DELETE FROM provider_sessions WHERE key = ?").run(key);
  }

  upsertRunner(runner: Runner): Runner {
    this.db.query(
      `INSERT INTO runners (id, name, kind, endpoint, max_concurrent_sessions, state, runtimes, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, endpoint=excluded.endpoint, max_concurrent_sessions=excluded.max_concurrent_sessions, state=excluded.state, runtimes=excluded.runtimes, last_seen_at=excluded.last_seen_at`,
    ).run(
      runner.id,
      runner.name,
      runner.kind,
      runner.endpoint ?? null,
      runner.maxConcurrentSessions,
      runner.state,
      JSON.stringify(runner.runtimes),
      runner.lastSeenAt ?? this.clock.now(),
    );
    return this.getRunner(runner.id)!;
  }

  getRunner(id: RunnerId): Runner | undefined {
    const r = this.db.query("SELECT * FROM runners WHERE id = ?").get(id) as
      | { id: string; name: string; kind: string; endpoint: string | null; max_concurrent_sessions: number; state: string; runtimes: string; last_seen_at: string | null }
      | null;
    if (!r) return undefined;
    return {
      id: r.id as RunnerId,
      name: r.name,
      kind: r.kind as Runner["kind"],
      endpoint: r.endpoint ?? undefined,
      maxConcurrentSessions: r.max_concurrent_sessions,
      state: r.state as Runner["state"],
      runtimes: parse<Runner["runtimes"]>(r.runtimes, []),
      lastSeenAt: r.last_seen_at ?? undefined,
    };
  }

  listRunners(): Runner[] {
    const rows = this.db.query("SELECT id FROM runners ORDER BY last_seen_at DESC, name").all() as Array<{ id: string }>;
    return rows.map((r) => this.getRunner(r.id as RunnerId)!).filter(Boolean);
  }

  // ───────── inputs ─────────

  addInput(input: {
    id?: InputId;
    task: TaskId;
    text: string;
    delivery?: Input["delivery"];
    source?: Input["source"];
  }): Input {
    const id = input.id ?? (newId("in") as InputId);
    const task = this.getTask(input.task);
    if (!task) throw new Error(`unknown task ${input.task}`);
    const existing = this.getInput(id);
    if (existing) return existing;
    const pos = (this.db.query("SELECT COALESCE(MAX(position),0) AS p FROM inputs WHERE task = ?").get(input.task) as { p: number }).p + 1;
    this.db.query(
      "INSERT INTO inputs (id,task,text,delivery,source,state,position,claimed_by,redelivered,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(id, input.task, input.text, input.delivery ?? "followup", JSON.stringify(input.source ?? { trust: "owner", kind: "ui" }), "queued", pos, null, 0, this.clock.now());
    const created = this.getInput(id)!;
    this.appendEvent("input.updated", task.workspace, { input: created });
    return created;
  }

  getInput(id: InputId): Input | undefined {
    const r = this.db.query("SELECT * FROM inputs WHERE id = ?").get(id) as InputRow | null;
    return r ? this.toInput(r) : undefined;
  }

  private toInput(r: InputRow): Input {
    return {
      id: r.id as InputId,
      task: r.task as TaskId,
      text: r.text,
      delivery: r.delivery as Input["delivery"],
      source: parse<Input["source"]>(r.source, { trust: "owner", kind: "ui" }),
      state: r.state as Input["state"],
      position: r.position,
      claimedBy: (r.claimed_by ?? undefined) as RunId | undefined,
      redelivered: Boolean(r.redelivered),
      createdAt: r.created_at,
    };
  }

  listInputs(task: TaskId): Page<Input> {
    return { data: (this.db.query("SELECT * FROM inputs WHERE task = ? ORDER BY position").all(task) as InputRow[]).map((r) => this.toInput(r)) };
  }

  claimInputs(task: TaskId, run: RunId, limit = 20): Input[] {
    return this.db.transaction(() => {
      const rows = this.db.query(
        "SELECT * FROM inputs WHERE task = ? AND state IN ('queued','uncertain') ORDER BY position LIMIT ?",
      ).all(task, limit) as InputRow[];
      for (const r of rows) this.db.query("UPDATE inputs SET state='claimed', claimed_by=? WHERE id=?").run(run, r.id);
      return rows.map((r) => this.toInput({ ...r, state: "claimed", claimed_by: run }));
    })();
  }

  markInput(id: InputId, state: Input["state"], run?: RunId): Input | undefined {
    this.db.query("UPDATE inputs SET state=?, claimed_by=? WHERE id=?").run(state, run ?? null, id);
    const input = this.getInput(id);
    if (input) this.appendEvent("input.updated", this.getTask(input.task)!.workspace, { input });
    return input;
  }

  /** Reorder or cancel a queued input. Claimed inputs belong to a run. */
  updateInput(id: InputId, patch: { position?: number; state?: "cancelled" }): Input | undefined {
    const input = this.getInput(id);
    if (!input) return undefined;
    if (input.state !== "queued") return undefined;
    const position = patch.position === undefined ? input.position : Math.max(1, Math.trunc(patch.position));
    const state = patch.state ?? input.state;
    this.db.transaction(() => {
      if (position !== input.position) {
        if (position < input.position) {
          this.db.query(
            "UPDATE inputs SET position = position + 1 WHERE task = ? AND position >= ? AND position < ? AND id != ?",
          ).run(input.task, position, input.position, id);
        } else {
          this.db.query(
            "UPDATE inputs SET position = position - 1 WHERE task = ? AND position > ? AND position <= ? AND id != ?",
          ).run(input.task, input.position, position, id);
        }
      }
      this.db.query("UPDATE inputs SET position = ?, state = ? WHERE id = ?").run(position, state, id);
    })();
    const updated = this.getInput(id)!;
    this.appendEvent("input.updated", this.getTask(updated.task)!.workspace, { input: updated });
    return updated;
  }

  markInputsUncertain(task: TaskId): void {
    this.db.query("UPDATE inputs SET state='uncertain' WHERE task = ? AND state = 'claimed'").run(task);
  }

  setInputRedelivered(id: InputId): void {
    this.db.query("UPDATE inputs SET redelivered = 1 WHERE id = ?").run(id);
  }

  /** Attempts count a consecutive retryable-failure recovery cycle, not all task runs. */
  nextAttempt(task: TaskId): number {
    const last = this.db.query(
      "SELECT attempt, disposition FROM runs WHERE task = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    ).get(task) as { attempt: number; disposition: string | null } | null;
    if (!last) return 1;
    const disposition = parse<Disposition | undefined>(last.disposition, undefined);
    return disposition?.kind === "failed" && disposition.retryable ? last.attempt + 1 : 1;
  }

  // ───────── triggers & firings ─────────

  putTrigger(trigger: Trigger): Trigger {
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO triggers (id,workspace,kind,enabled,spec,next_fire_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET workspace=excluded.workspace,kind=excluded.kind,enabled=excluded.enabled,
         spec=excluded.spec,next_fire_at=excluded.next_fire_at,updated_at=excluded.updated_at`,
    ).run(trigger.id, trigger.workspace, trigger.kind, trigger.enabled ? 1 : 0, JSON.stringify(trigger), nextFireAt(trigger, new Date(this.clock.ms())), at, at);
    return this.getTrigger(trigger.id)!;
  }

  getTrigger(id: TriggerId): Trigger | undefined {
    const r = this.db.query("SELECT spec FROM triggers WHERE id = ?").get(id) as { spec: string } | null;
    return r ? parse<Trigger>(r.spec, undefined as never) : undefined;
  }

  listTriggers(filter: { workspace?: WorkspaceId; kind?: Trigger["kind"] } = {}): Page<Trigger> {
    const rows = (filter.workspace
      ? this.db.query("SELECT spec FROM triggers WHERE workspace = ? AND (? IS NULL OR kind = ?) ORDER BY created_at").all(filter.workspace, filter.kind ?? null, filter.kind ?? null)
      : this.db.query("SELECT spec FROM triggers WHERE (? IS NULL OR kind = ?) ORDER BY created_at").all(filter.kind ?? null, filter.kind ?? null)) as Array<{ spec: string }>;
    return { data: rows.map((r) => parse<Trigger>(r.spec, undefined as never)) };
  }

  deleteTrigger(id: TriggerId): boolean {
    return this.db.query("DELETE FROM triggers WHERE id = ?").run(id).changes === 1;
  }

  dueTriggers(at?: Instant): Trigger[] {
    at ??= this.clock.now();
    const rows = this.db.query(
      "SELECT spec FROM triggers WHERE enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at",
    ).all(at) as Array<{ spec: string }>;
    return rows.map((r) => parse<Trigger>(r.spec, undefined as never));
  }

  /** At most once per scheduled slot: the UNIQUE(trigger, scheduled_for) index enforces it. */
  recordFiring(input: { trigger: TriggerId; scheduledFor?: Instant; outcome: string; task?: TaskId; catchUp?: boolean; detail?: string }): { id: string; inserted: boolean } {
    const id = newId("fire");
    const at = this.clock.now();
    const result = this.db.query(
      `INSERT INTO firings (id,trigger,scheduled_for,fired_at,catch_up,outcome,task,detail,created_at)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(trigger,scheduled_for) DO NOTHING`,
    ).run(id, input.trigger, input.scheduledFor ?? null, at, input.catchUp ? 1 : 0, input.outcome, input.task ?? null, input.detail ?? null, at);
    return { id, inserted: result.changes === 1 };
  }

  listFirings(trigger: TriggerId): Page<{ id: string; trigger: string; scheduledFor?: string; firedAt: string; catchUp: boolean; outcome: string; task?: string }> {
    const rows = this.db.query("SELECT * FROM firings WHERE trigger = ? ORDER BY fired_at DESC LIMIT 100").all(trigger) as Array<{
      id: string; trigger: string; scheduled_for: string | null; fired_at: string; catch_up: number; outcome: string; task: string | null;
    }>;
    return {
      data: rows.map((r) => ({
        id: r.id, trigger: r.trigger, scheduledFor: r.scheduled_for ?? undefined, firedAt: r.fired_at,
        catchUp: Boolean(r.catch_up), outcome: r.outcome, task: r.task ?? undefined,
      })),
    };
  }

  advanceTrigger(id: TriggerId, nextFireAtValue: string | null): void {
    this.db.query("UPDATE triggers SET next_fire_at = ?, updated_at = ? WHERE id = ?").run(nextFireAtValue, this.clock.now(), id);
  }

  getTriggerNext(id: TriggerId): Instant | undefined {
    const r = this.db.query("SELECT next_fire_at FROM triggers WHERE id = ?").get(id) as { next_fire_at: string | null } | null;
    return r?.next_fire_at ?? undefined;
  }

  // ───────── transcripts ─────────

  appendTranscript(sessionRef: SessionRef, kind: string, text: string): void {
    this.db.query("INSERT INTO transcripts (session_ref,kind,text,at) VALUES (?,?,?,?)").run(sessionRef, kind, text, this.clock.now());
  }

  listTranscript(sessionRef: SessionRef): Page<{ seq: number; session: SessionRef; kind: string; text: string; at: Instant }> {
    const rows = this.db.query("SELECT * FROM transcripts WHERE session_ref = ? ORDER BY seq").all(sessionRef) as Array<{
      seq: number; session_ref: string; kind: string; text: string; at: string;
    }>;
    return { data: rows.map((r) => ({ seq: r.seq, session: r.session_ref as SessionRef, kind: r.kind, text: r.text, at: r.at })) };
  }

  // ───────── attention ─────────

  createAttention(input: {
    workspace: WorkspaceId;
    task: TaskId;
    kind: Attention["kind"];
    question: string;
    options?: string[];
    links?: Attention["links"];
    urgency?: Attention["urgency"];
    action?: string;
  }): Attention {
    const id = newId("att") as AttentionId;
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO attention (id,workspace,task,kind,question,options,links,urgency,state,answer,action,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id, input.workspace, input.task, input.kind, input.question, JSON.stringify(input.options ?? []),
      JSON.stringify(input.links ?? []), input.urgency ?? "action", "open", null, input.action ?? null, at, at,
    );
    const attention = this.getAttention(id)!;
    this.appendEvent("attention.updated", input.workspace, { attention });
    return attention;
  }

  getAttention(id: AttentionId): Attention | undefined {
    const r = this.db.query("SELECT * FROM attention WHERE id = ?").get(id) as AttentionRow | null;
    if (!r) return undefined;
    return {
      id: r.id as AttentionId,
      workspace: r.workspace as WorkspaceId,
      task: r.task as TaskId,
      kind: r.kind as Attention["kind"],
      question: r.question,
      options: parse<string[]>(r.options, []),
      links: parse<Attention["links"]>(r.links, []),
      urgency: r.urgency as Attention["urgency"],
      state: r.state as Attention["state"],
      answer: parse<Attention["answer"]>(r.answer, undefined),
      action: (r.action ?? undefined) as Attention["action"],
      createdAt: r.created_at,
    };
  }

  listAttention(filter: { workspace?: WorkspaceId; state?: Attention["state"] } = {}): Page<Attention> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.workspace) { where.push("workspace = ?"); args.push(filter.workspace); }
    if (filter.state) { where.push("state = ?"); args.push(filter.state); }
    const rows = this.db.query(
      `SELECT id FROM attention ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 200`,
    ).all(...(args as never[])) as Array<{ id: string }>;
    return { data: rows.map((r) => this.getAttention(r.id as AttentionId)!).filter(Boolean) };
  }

  answerAttention(id: AttentionId, text: string, option?: string, inputId?: InputId): Attention | undefined {
    return this.db.transaction(() => {
      const current = this.getAttention(id);
      if (!current) return undefined;
      const at = this.clock.now();
      const answer = { text, option, input: (inputId ?? newId("in")) as InputId, at };
      this.db.query("UPDATE attention SET state='answered', answer=?, updated_at=? WHERE id=?").run(JSON.stringify(answer), at, id);
      const updated = this.getAttention(id)!;
      this.appendEvent("attention.updated", current.workspace, { attention: updated });
      return updated;
    })();
  }

  withdrawAttention(id: AttentionId): Attention | undefined {
    const current = this.getAttention(id);
    if (!current) return undefined;
    this.db.query("UPDATE attention SET state='withdrawn', updated_at=? WHERE id=?").run(this.clock.now(), id);
    const updated = this.getAttention(id)!;
    this.appendEvent("attention.updated", current.workspace, { attention: updated });
    return updated;
  }

  // ───────── notes and consolidation ─────────

  private toNote(r: NoteRow): Note {
    return {
      id: r.id as NoteId,
      workspace: (r.workspace ?? "") as WorkspaceId,
      path: r.path,
      scope: parse<Note["scope"]>(r.scope, { kind: "workspace" }),
      pinned: Boolean(r.pinned),
      version: r.version,
      text: r.text,
      cites: parse<Note["cites"]>(r.cites, []),
      status: r.status as Note["status"],
      writtenBy: parse<Note["writtenBy"]>(r.written_by, { kind: "owner" }),
      sha256: r.sha256,
      updatedAt: r.updated_at,
    };
  }

  private putNoteVersion(note: Note): void {
    this.db.query(
      `INSERT INTO note_versions (note,version,path,scope,pinned,text,cites,status,written_by,sha256,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(note,version) DO UPDATE SET path=excluded.path,scope=excluded.scope,pinned=excluded.pinned,
         text=excluded.text,cites=excluded.cites,status=excluded.status,written_by=excluded.written_by,
         sha256=excluded.sha256,updated_at=excluded.updated_at`,
    ).run(
      note.id, note.version, note.path, JSON.stringify(note.scope), note.pinned ? 1 : 0, note.text,
      JSON.stringify(note.cites), note.status, JSON.stringify(note.writtenBy), note.sha256, note.updatedAt,
    );
  }

  note(id: NoteId): Note | undefined {
    const row = this.db.query("SELECT * FROM notes WHERE id = ?").get(id) as NoteRow | null;
    return row ? this.toNote(row) : undefined;
  }

  noteVersions(id: NoteId): Note[] {
    const rows = this.db.query("SELECT * FROM note_versions WHERE note = ? ORDER BY version DESC").all(id) as NoteRow[];
    return rows.map((r) => this.toNote(r));
  }

  upsertNote(input: Omit<Note, "id" | "version" | "sha256" | "updatedAt"> & { id?: string; version?: number }): Note {
    const id = input.id ?? newId("note");
    const existingRow = this.db.query("SELECT * FROM notes WHERE id = ?").get(id) as NoteRow | null;
    const existing = existingRow ? this.toNote(existingRow) : undefined;
    const version = input.version ?? (existing ? existing.version + 1 : 1);
    const at = this.clock.now();
    const note: Note = {
      id: id as NoteId,
      workspace: input.workspace,
      path: input.path,
      scope: input.scope,
      pinned: input.pinned,
      version,
      text: input.text,
      cites: input.cites,
      status: input.status,
      writtenBy: input.writtenBy,
      sha256: hash(input.text),
      updatedAt: at,
    };
    if (existing) this.putNoteVersion(existing);
    this.db.query(
      `INSERT INTO notes (id,workspace,path,scope,pinned,version,text,cites,status,written_by,sha256,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET workspace=excluded.workspace,path=excluded.path,scope=excluded.scope,
         pinned=excluded.pinned,version=excluded.version,text=excluded.text,cites=excluded.cites,
         status=excluded.status,written_by=excluded.written_by,sha256=excluded.sha256,updated_at=excluded.updated_at`,
    ).run(
      note.id, note.workspace, note.path, JSON.stringify(note.scope), note.pinned ? 1 : 0, note.version,
      note.text, JSON.stringify(note.cites), note.status, JSON.stringify(note.writtenBy), note.sha256, note.updatedAt,
    );
    this.putNoteVersion(note);
    return note;
  }

  retireNote(id: NoteId, reason?: string): Note | undefined {
    const current = this.note(id);
    if (!current) return undefined;
    return this.upsertNote({
      id,
      workspace: current.workspace,
      path: current.path,
      scope: current.scope,
      pinned: current.pinned,
      text: current.text,
      cites: current.cites,
      status: "retired",
      writtenBy: current.writtenBy,
    });
  }

  listNotes(filter: { workspace?: WorkspaceId; status?: Note["status"]; path?: string } = {}): Page<Note> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.workspace) { where.push("workspace = ?"); args.push(filter.workspace); }
    where.push("status = ?"); args.push(filter.status ?? "active");
    if (filter.path) { where.push("path LIKE ?"); args.push(`${filter.path}%`); }
    const rows = this.db.query(
      `SELECT * FROM notes ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY pinned DESC, updated_at DESC LIMIT 200`,
    ).all(...(args as never[])) as NoteRow[];
    return { data: rows.map((r) => this.toNote(r)) };
  }

  /** Digest of the active notes set; consolidation adoption is conditional on it. */
  notesDigest(workspace: WorkspaceId): string {
    const notes = this.listNotes({ workspace }).data
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id));
    return hash(notes.map((note) => `${note.id}:${note.version}:${note.sha256}`).join("|"));
  }

  createConsolidation(input: {
    workspace: WorkspaceId;
    scope: Scope;
    baseDigest: string;
    window: Consolidation["window"];
    state: Consolidation["state"];
    upserts: Consolidation["upserts"];
    drops: Consolidation["drops"];
    violations: string[];
    trigger: Consolidation["trigger"];
  }): Consolidation {
    const id = newId("cons") as ConsolidationId;
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO consolidations (id,workspace,scope,base_digest,window_json,state,upserts,drops,violations,trigger,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id, input.workspace, JSON.stringify(input.scope), input.baseDigest, JSON.stringify(input.window),
      input.state, JSON.stringify(input.upserts), JSON.stringify(input.drops), JSON.stringify(input.violations),
      input.trigger, at, at,
    );
    return this.getConsolidation(id)!;
  }

  getConsolidation(id: ConsolidationId): Consolidation | undefined {
    const r = this.db.query("SELECT * FROM consolidations WHERE id = ?").get(id) as ConsolidationRow | null;
    if (!r) return undefined;
    return {
      id: r.id as ConsolidationId,
      scope: parse<Scope>(r.scope, { kind: "workspace" }),
      baseDigest: r.base_digest,
      window: parse<Consolidation["window"]>(r.window_json, { fromSeq: 0, toSeq: 0 }),
      state: r.state as Consolidation["state"],
      upserts: parse<Consolidation["upserts"]>(r.upserts, []),
      drops: parse<Consolidation["drops"]>(r.drops, []),
      violations: parse<string[]>(r.violations, []),
      trigger: r.trigger as Consolidation["trigger"],
    };
  }

  listConsolidations(filter: { workspace?: WorkspaceId; state?: Consolidation["state"] } = {}): Page<Consolidation> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.workspace) { where.push("workspace = ?"); args.push(filter.workspace); }
    if (filter.state) { where.push("state = ?"); args.push(filter.state); }
    const rows = this.db.query(
      `SELECT * FROM consolidations ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 50`,
    ).all(...(args as never[])) as ConsolidationRow[];
    return { data: rows.map((r) => this.getConsolidation(r.id as ConsolidationId)!).filter(Boolean) };
  }

  updateConsolidation(id: ConsolidationId, patch: Partial<Pick<Consolidation, "state" | "upserts" | "drops" | "violations">>): Consolidation | undefined {
    const current = this.getConsolidation(id);
    if (!current) return undefined;
    this.db.query(
      "UPDATE consolidations SET state=?, upserts=?, drops=?, violations=?, updated_at=? WHERE id=?",
    ).run(
      patch.state ?? current.state,
      JSON.stringify(patch.upserts ?? current.upserts),
      JSON.stringify(patch.drops ?? current.drops),
      JSON.stringify(patch.violations ?? current.violations),
      this.clock.now(),
      id,
    );
    return this.getConsolidation(id);
  }

  // ───────── agent files ─────────

  exportAgent(id: AgentId): AgentFile | undefined {
    const agent = this.getAgent(id);
    if (!agent) return undefined;
    const notes = this.listNotes({ workspace: agent.workspace }).data.filter((note) =>
      (note.scope.kind === "agent" && note.scope.agent === id) || note.scope.kind === "person");
    return {
      format: "obot-agent/1",
      agent: { name: agent.name, soul: agent.soul.text, activeHours: agent.activeHours },
      roles: agent.roles,
      notes: notes.map((note) => ({
        path: note.path,
        scope: note.scope.kind === "person" ? "person" : "agent",
        pinned: note.pinned,
        text: note.text,
      })),
      skills: agent.skills.map((skill) => ({ name: skill, bundleSha256: "" })),
    };
  }

  importAgent(workspace: WorkspaceId, file: AgentFile, name?: string): Agent {
    if (file.format !== "obot-agent/1") throw new Error("invalid_agent_file");
    const created = this.createAgent({
      workspace,
      name: name?.trim() || file.agent.name,
      soul: file.agent.soul,
    });
    for (const note of file.notes ?? []) {
      this.upsertNote({
        workspace,
        path: note.path || `agents/${created.id}`,
        scope: note.scope === "agent" ? { kind: "agent", agent: created.id } : { kind: "person", person: file.agent.name },
        pinned: note.pinned,
        text: note.text,
        cites: [],
        status: "active",
        writtenBy: { kind: "owner" },
      });
    }
    return created;
  }

  // ───────── exports & imports ─────────

  entriesForWorkspace(workspace: WorkspaceId): Entry[] {
    return (this.db.query("SELECT * FROM entries WHERE workspace = ? ORDER BY seq ASC").all(workspace) as EntryRow[])
      .map((r) => this.toEntry(r));
  }

  exportWorkspace(workspace: WorkspaceId): { snapshot: Record<string, unknown>; sha256: string } {
    const ws = this.getWorkspace(workspace);
    if (!ws) throw new Error("unknown_workspace");
    const snapshot = {
      format: "obot-export/1",
      exportedAt: this.clock.now(),
      workspace: ws,
      agents: this.listAgents(workspace).data,
      rooms: this.rooms(workspace),
      sources: this.listSources(workspace).data,
      notes: this.listNotes({ workspace }).data,
      tasks: this.listTasks({ workspace }).data,
      triggers: this.listTriggers({ workspace }).data,
      entries: this.entriesForWorkspace(workspace),
    };
    return { snapshot, sha256: hash(JSON.stringify(snapshot)) };
  }

  createExport(workspace: WorkspaceId, include: ExportJob["what"] extends infer W ? W : never): ExportJob {
    const { snapshot, sha256 } = this.exportWorkspace(workspace);
    const id = newId("exp") as ExportId;
    const at = this.clock.now();
    this.db.query(
      "INSERT INTO exports (id,workspace,include,state,payload,sha256,created_at) VALUES (?,?,?,?,?,?,?)",
    ).run(id, workspace, JSON.stringify(include), "ready", JSON.stringify(snapshot), sha256, at);
    return { id, what: include, state: "ready", sha256, createdAt: at };
  }

  getExport(id: ExportId): ExportJob | undefined {
    const row = this.db.query("SELECT * FROM exports WHERE id = ?").get(id) as {
      id: string; workspace: string; include: string; state: string; sha256: string; created_at: string;
    } | null;
    if (!row) return undefined;
    return {
      id: row.id as ExportId,
      what: parse<ExportJob["what"]>(row.include, undefined as never),
      state: row.state as ExportJob["state"],
      sha256: row.sha256,
      createdAt: row.created_at,
    };
  }

  exportPayload(id: ExportId): string | undefined {
    const row = this.db.query("SELECT payload FROM exports WHERE id = ?").get(id) as { payload: string } | null;
    return row?.payload;
  }

  /** Restore a workspace snapshot into a fresh workspace. Ids are remapped; history is kept. */
  importWorkspace(snapshot: Record<string, unknown>, name: string): Workspace {
    const source = snapshot as {
      workspace: Workspace;
      agents: Agent[];
      rooms: Room[];
      sources: Source[];
      notes: Note[];
      tasks: Task[];
      triggers: Trigger[];
      entries: Entry[];
    };
    if (!source.workspace || !Array.isArray(source.agents) || !Array.isArray(source.entries)) {
      throw new Error("invalid_export");
    }
    const ws = this.createWorkspace(name, "app");
    const agentMap = new Map<AgentId, AgentId>();
    const sourceMap = new Map<Source["id"], Source["id"]>();
    const roomMap = new Map<Room["id"], Room["id"]>();
    const taskMap = new Map<TaskId, TaskId>();
    const entryMap = new Map<EntryId, EntryId>();

    for (const imported of source.sources ?? []) {
      const legacy = imported as Source & { kind?: string };
      const created = this.createSource({
        workspace: ws.id,
        plugin: imported.plugin ?? legacy.kind ?? "webhook",
        credential: imported.credential,
        config: imported.config,
        allow: imported.allow,
        bots: imported.bots,
      });
      sourceMap.set(imported.id, created.id as Source["id"]);
    }

    const coordinator = source.agents.find((agent) => agent.id === source.workspace.coordinator) ?? source.agents[0];
    if (coordinator) {
      this.updateAgent(ws.coordinator, {
        name: coordinator.name,
        soul: coordinator.soul.text,
        chat: coordinator.chat,
      });
      agentMap.set(coordinator.id, ws.coordinator);
    }
    for (const imported of source.agents) {
      if (imported.id === coordinator?.id) continue;
      const created = this.createAgent({
        workspace: ws.id,
        name: imported.name,
        soul: imported.soul.text,
        roles: imported.roles,
        skills: imported.skills,
        plugins: imported.plugins,
        subscriptions: imported.subscriptions.map((subscription) => ({
          ...subscription,
          source: subscription.source ? sourceMap.get(subscription.source) : undefined,
        })),
        chat: imported.chat,
      });
      agentMap.set(imported.id, created.id);
    }
    for (const imported of source.agents) {
      const mapped = agentMap.get(imported.id);
      const parent = imported.parent ? agentMap.get(imported.parent) : undefined;
      if (mapped && parent && mapped !== ws.coordinator) this.updateAgent(mapped, { parent });
    }

    for (const imported of source.rooms ?? []) {
      const members = imported.members.map((member) => agentMap.get(member)).filter((member): member is AgentId => Boolean(member));
      if (members.length === 0) continue;
      const created = this.createRoom({
        workspace: ws.id,
        name: imported.name,
        kind: imported.kind,
        lead: imported.lead ? agentMap.get(imported.lead) : undefined,
        members,
      });
      roomMap.set(imported.id, created.id);
    }

    for (const imported of source.tasks ?? []) {
      const agent = agentMap.get(imported.agent);
      if (!agent) continue;
      const created = this.createTask({
        workspace: ws.id,
        agent,
        role: imported.role,
        goal: imported.goal,
        priority: imported.priority,
        visibility: imported.visibility,
        mandate: imported.mandate,
        env: imported.env,
        contracts: imported.contracts,
        subscriptions: imported.subscriptions,
        createdBy: { trust: "owner" },
      });
      taskMap.set(imported.id, created.id);
    }
    for (const imported of source.tasks ?? []) {
      const mapped = taskMap.get(imported.id);
      if (!mapped) continue;
      const parent = imported.parent ? taskMap.get(imported.parent) : undefined;
      this.updateTask(mapped, {
        state: imported.state,
        followed: imported.followed,
      });
      if (parent) {
        this.db.query("UPDATE tasks SET parent = ? WHERE id = ?").run(parent, mapped);
      }
    }

    for (const imported of source.entries ?? []) {
      const id = newId("ent") as EntryId;
      entryMap.set(imported.id, id);
      const scope = imported.scope.kind === "agent"
        ? { kind: "agent" as const, agent: agentMap.get(imported.scope.agent) ?? ws.coordinator }
        : imported.scope.kind === "task"
          ? { kind: "task" as const, task: taskMap.get(imported.scope.task) ?? ("" as TaskId) }
          : imported.scope;
      const kind = imported.kind === "input" ? "chat.owner" : imported.kind === "output" ? "chat.agent" : imported.kind;
      const actor = kind === "chat.owner"
        ? "owner"
        : imported.by.agent ? agentMap.get(imported.by.agent) ?? ws.coordinator
          : imported.by.source ?? "owner";
      const body = imported.body as { text?: string; via?: string } | undefined;
      this.db.query(
        "INSERT INTO entries (id,workspace,room,kind,actor,text,cards,via,scope,threads,refs,memory,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        id, ws.id, imported.room ? roomMap.get(imported.room) ?? null : null, kind,
        actor, body?.text ?? imported.digest, "[]", body?.via ?? "web", JSON.stringify(scope),
        JSON.stringify(imported.threads), "[]", null, imported.at,
      );
    }
    for (const imported of source.entries ?? []) {
      const mapped = entryMap.get(imported.id);
      if (!mapped) continue;
      const refs = imported.refs.map((ref) => entryMap.get(ref)).filter((ref): ref is EntryId => Boolean(ref));
      if (refs.length > 0) this.db.query("UPDATE entries SET refs = ? WHERE id = ?").run(JSON.stringify(refs), mapped);
    }

    for (const imported of source.notes ?? []) {
      this.upsertNote({
        workspace: ws.id,
        path: imported.path,
        scope: imported.scope.kind === "agent"
          ? { kind: "agent", agent: agentMap.get(imported.scope.agent) ?? ws.coordinator }
          : imported.scope.kind === "task"
            ? { kind: "task", task: taskMap.get(imported.scope.task) ?? ("" as TaskId) }
            : imported.scope,
        pinned: imported.pinned,
        text: imported.text,
        cites: imported.cites.map((cite) => entryMap.get(cite)).filter((cite): cite is EntryId => Boolean(cite)),
        status: "active",
        writtenBy: { kind: "owner" },
      });
    }

    for (const imported of source.triggers ?? []) {
      const trigger = imported as Trigger & { action?: TriggerAction };
      const action = trigger.action?.kind === "task"
        ? { ...trigger.action, agent: agentMap.get(trigger.action.agent) ?? ws.coordinator }
        : trigger.action?.kind === "input"
          ? { ...trigger.action, task: taskMap.get(trigger.action.task) ?? ("" as TaskId) }
          : trigger.action;
      this.putTrigger({ ...trigger, id: newId("trg") as Trigger["id"], workspace: ws.id, action } as Trigger);
    }

    return this.getWorkspace(ws.id)!;
  }

  // ───────── tokens ─────────

  private toToken(r: TokenRow): Token {
    return {
      id: r.id as TokenId,
      name: r.name,
      kind: r.kind as Token["kind"],
      scopes: parse<TokenScope[]>(r.scopes, []),
      workspaces: parse<Token["workspaces"]>(r.workspaces, "*"),
      createdAt: r.created_at,
      expiresAt: r.expires_at ?? undefined,
      lastUsedAt: r.last_used_at ?? undefined,
    };
  }

  createToken(input: {
    name: string;
    kind: Token["kind"];
    scopes: TokenScope[];
    workspaces: Token["workspaces"];
    expiresAt?: string;
    /** A runner token is bound to one run and fence. */
    run?: Run["id"];
    fence?: number;
  }): { token: Token; secret: string } {
    const id = newId("tok") as TokenId;
    const secret = `obot_${crypto.randomUUID().replace(/-/g, "")}`;
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO tokens (id,name,kind,scopes,workspaces,secret_hash,created_at,expires_at,revoked_at,last_used_at,run,fence)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id, input.name, input.kind, JSON.stringify(input.scopes), JSON.stringify(input.workspaces),
      hash(secret), at, input.expiresAt ?? null, null, null, input.run ?? null, input.fence ?? null,
    );
    return { token: this.token(id)!, secret };
  }

  /** The run binding of a token, if it has one. */
  agentBinding(tokenId: Token["id"]): AgentBinding | undefined {
    const row = this.db.query("SELECT run, fence FROM tokens WHERE id = ? AND revoked_at IS NULL").get(tokenId) as
      | { run: string | null; fence: number | null }
      | null;
    return row?.run && row.fence !== null ? { run: row.run as Run["id"], fence: row.fence } : undefined;
  }

  /** Record the disposition an agent reported for its run. One report per run. */
  reportRun(run: Run["id"], fence: number, disposition: Disposition, summary: string): RunReport {
    const live = this.getRun(run);
    if (!live) throw new Error(`unknown run ${run}`);
    if (live.lease.fence !== fence) throw new Error("fence_stale");
    if (live.state === "ended") throw new Error("run_already_ended");
    const report: RunReport = { run, fence, disposition, summary, at: this.clock.now() };
    this.db.query(
      `INSERT INTO run_reports (run,fence,disposition,summary,at) VALUES (?,?,?,?,?)
       ON CONFLICT(run) DO UPDATE SET fence=excluded.fence, disposition=excluded.disposition,
         summary=excluded.summary, at=excluded.at`,
    ).run(run, fence, JSON.stringify(disposition), summary, report.at);
    return report;
  }

  runReport(run: Run["id"]): RunReport | undefined {
    const row = this.db.query("SELECT * FROM run_reports WHERE run = ?").get(run) as
      | { run: string; fence: number; disposition: string; summary: string; at: string }
      | null;
    return row
      ? {
        run: row.run as Run["id"], fence: row.fence,
        disposition: parse<Disposition>(row.disposition, undefined as never),
        summary: row.summary, at: row.at,
      }
      : undefined;
  }

  /** Queue one channel reply. The core records intent and sends nothing. */
  enqueueReply(input: {
    task: TaskId;
    plugin: string;
    address: string;
    thread?: string;
    purpose: Delivery["purpose"];
    text: string;
    ref?: string;
  }): ChannelReply {
    const id = newId("dlv") as DeliveryId;
    const at = this.clock.now();
    this.db.query(
      `INSERT INTO replies (id,task,plugin,address,thread,purpose,text,state,attempts,ref,created_at,delivered_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, input.task, input.plugin, input.address, input.thread ?? null, input.purpose, input.text,
      "pending", 0, input.ref ?? null, at, null);
    return this.getReply(id)!;
  }

  getReply(id: DeliveryId): ChannelReply | undefined {
    const row = this.db.query("SELECT * FROM replies WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (!row) return undefined;
    return {
      id: row.id as DeliveryId,
      task: row.task as TaskId,
      plugin: String(row.plugin),
      address: String(row.address),
      ...(row.thread ? { thread: String(row.thread) } : {}),
      purpose: row.purpose as Delivery["purpose"],
      text: String(row.text),
      state: row.state as Delivery["state"],
      attempts: Number(row.attempts),
      ...(row.ref ? { ref: String(row.ref) } : {}),
      createdAt: String(row.created_at),
      ...(row.delivered_at ? { deliveredAt: String(row.delivered_at) } : {}),
    };
  }

  listReplies(filter: { task?: TaskId; state?: Delivery["state"] } = {}): ChannelReply[] {
    const rows = this.db.query(
      "SELECT id FROM replies WHERE (? IS NULL OR task = ?) AND (? IS NULL OR state = ?) ORDER BY created_at DESC LIMIT 200",
    ).all(filter.task ?? null, filter.task ?? null, filter.state ?? null, filter.state ?? null) as Array<{ id: string }>;
    return rows.map((row) => this.getReply(row.id as DeliveryId)).filter((row): row is ChannelReply => Boolean(row));
  }

  // ───────── outbound webhooks and their delivery queue ─────────

  createWebhook(input: { url: string; events: string[]; secret: string; fingerprint: string }): OutboundWebhook {
    const id = newId("whk") as WebhookId;
    this.db.query(
      "INSERT INTO webhooks (id,url,events,secret,fingerprint,state,created_at) VALUES (?,?,?,?,?,?,?)",
    ).run(id, input.url, JSON.stringify(input.events), input.secret, input.fingerprint, "active", this.clock.now());
    return { id, url: input.url, events: input.events, secretFingerprint: input.fingerprint, state: "active" };
  }

  listWebhooks(): Page<OutboundWebhook> {
    const rows = this.db.query("SELECT * FROM webhooks ORDER BY created_at DESC").all() as Array<{
      id: string; url: string; events: string; fingerprint: string; state: string;
    }>;
    return {
      data: rows.map((row) => ({
        id: row.id as WebhookId,
        url: row.url,
        events: parse<string[]>(row.events, []),
        secretFingerprint: row.fingerprint,
        state: row.state as OutboundWebhook["state"],
      })),
    };
  }

  activeWebhooks(): Array<{ id: WebhookId; url: string; events: string[]; secret: string }> {
    const rows = this.db.query("SELECT id,url,events,secret FROM webhooks WHERE state != 'disabled'").all() as Array<{
      id: string; url: string; events: string; secret: string;
    }>;
    return rows.map((row) => ({
      id: row.id as WebhookId,
      url: row.url,
      events: parse<string[]>(row.events, []),
      secret: row.secret,
    }));
  }

  deleteWebhook(id: WebhookId): boolean {
    return this.db.query("DELETE FROM webhooks WHERE id = ?").run(id).changes === 1;
  }

  setWebhookState(id: WebhookId, state: OutboundWebhook["state"], error?: string): void {
    this.db.query("UPDATE webhooks SET state = ?, last_error = ? WHERE id = ?").run(state, error ?? null, id);
  }

  /** Enqueue one delivery per matching webhook. Written before any HTTP call. */
  enqueueDelivery(input: { webhook: WebhookId; url: string; seq: number; type: string; body: string }): DeliveryId {
    const id = newId("dlv") as DeliveryId;
    this.db.query(
      "INSERT INTO deliveries (id,webhook,url,seq,type,body,state,attempts,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(id, input.webhook, input.url, input.seq, input.type, input.body, "pending", 0, this.clock.now());
    return id;
  }

  dueDeliveries(limit = 20, at?: Instant): Array<{
    id: DeliveryId; webhook: WebhookId; url: string; seq: number; type: string; body: string; attempts: number;
  }> {
    at ??= this.clock.now();
    const rows = this.db.query(
      "SELECT id,webhook,url,seq,type,body,attempts FROM deliveries " +
      "WHERE state = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at LIMIT ?",
    ).all(at, limit) as Array<{
      id: string; webhook: string; url: string; seq: number; type: string; body: string; attempts: number;
    }>;
    return rows.map((row) => ({
      id: row.id as DeliveryId,
      webhook: row.webhook as WebhookId,
      url: row.url,
      seq: row.seq,
      type: row.type,
      body: row.body,
      attempts: row.attempts,
    }));
  }

  private toDelivery(row: DeliveryRow): Delivery {
    return {
      id: row.id as DeliveryId,
      channel: { kind: "webhook", address: row.url },
      purpose: "notification",
      text: `${row.type} #${row.seq}`,
      state: row.state as Delivery["state"],
      attempts: row.attempts,
      ref: row.last_error ?? undefined,
      createdAt: row.created_at,
    };
  }

  deliveryById(id: DeliveryId): Delivery | undefined {
    const row = this.db.query("SELECT * FROM deliveries WHERE id = ?").get(id) as DeliveryRow | null;
    return row ? this.toDelivery(row) : undefined;
  }

  listDeliveries(filter: { state?: Delivery["state"] } = {}): Page<Delivery> {
    const rows = (filter.state
      ? this.db.query("SELECT * FROM deliveries WHERE state = ? ORDER BY created_at DESC LIMIT 200").all(filter.state)
      : this.db.query("SELECT * FROM deliveries ORDER BY created_at DESC LIMIT 200").all()) as DeliveryRow[];
    return { data: rows.map((row) => this.toDelivery(row)) };
  }

  markDelivered(id: DeliveryId): void {
    this.db.query("UPDATE deliveries SET state = 'delivered', delivered_at = ?, last_error = NULL WHERE id = ?").run(this.clock.now(), id);
  }

  markFailed(id: DeliveryId, error: string, nextAttemptAt?: string, attempts = 1): void {
    this.db.query(
      "UPDATE deliveries SET state = ?, attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?",
    ).run(nextAttemptAt ? "pending" : "failed", attempts, nextAttemptAt ?? null, error.slice(0, 500), id);
  }

  retryDelivery(id: DeliveryId): Delivery | undefined {
    this.db.query("UPDATE deliveries SET state = 'pending', next_attempt_at = NULL WHERE id = ?").run(id);
    return this.deliveryById(id);
  }

  // ───────── idempotent writes ─────────

  /** The recorded response for a key, or undefined when the key is new. */
  idempotentRecord(principal: string, key: string): { fingerprint: string; status: number; body: string } | undefined {
    const row = this.db.query("SELECT fingerprint,status,body FROM idempotency WHERE principal = ? AND key = ?")
      .get(principal, key) as { fingerprint: string; status: number; body: string } | null;
    return row ?? undefined;
  }

  /** Remember a successful response. Keys older than the contract window are dropped first. */
  rememberIdempotent(
    principal: string,
    key: string,
    fingerprint: string,
    status: number,
    body: string,
    at?: Instant,
  ): void {
    at ??= this.clock.now();
    // The contract keeps keys for 72 hours; older rows are dropped on write.
    const cutoff = new Date(Date.parse(at) - 72 * 60 * 60 * 1000).toISOString();
    this.db.query("DELETE FROM idempotency WHERE at < ?").run(cutoff);
    this.db.query(
      "INSERT INTO idempotency (principal,key,fingerprint,status,body,at) VALUES (?,?,?,?,?,?) " +
      "ON CONFLICT(principal,key) DO NOTHING",
    ).run(principal, key, fingerprint, status, body, at);
  }

  // ───────── owner notification preferences ─────────

  prefs<T>(key: string): T | undefined {
    const row = this.db.query("SELECT value FROM prefs WHERE key = ?").get(key) as { value: string } | null;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return undefined;
    }
  }

  setPrefs(key: string, value: unknown): void {
    this.db.query("INSERT INTO prefs (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  notificationPrefs(): NotificationPrefs {
    return this.prefs<NotificationPrefs>("notifications") ?? { channels: [] };
  }

  listTokens(): Page<Token> {
    const rows = this.db.query("SELECT * FROM tokens ORDER BY created_at DESC LIMIT 200").all() as TokenRow[];
    return { data: rows.map((r) => this.toToken(r)) };
  }

  token(id: TokenId): Token | undefined {
    const row = this.db.query("SELECT * FROM tokens WHERE id = ?").get(id) as TokenRow | null;
    return row ? this.toToken(row) : undefined;
  }

  revokeToken(id: TokenId): boolean {
    const result = this.db.query("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(this.clock.now(), id);
    return result.changes === 1;
  }

  tokenBySecret(secret: string): Token | undefined {
    const row = this.db.query("SELECT * FROM tokens WHERE secret_hash = ?").get(hash(secret)) as TokenRow | null;
    if (!row || row.revoked_at) return undefined;
    if (row.expires_at && row.expires_at <= this.clock.now()) return undefined;
    this.db.query("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(this.clock.now(), row.id);
    return this.toToken(row);
  }

  // ───────── grants & actions ─────────

  createGrant(input: { agent: AgentId; class: ActionClass; target: string; scope: Grant["scope"]; allowTainted?: boolean; grantedBy: EntryId }): Grant {
    const id = newId("grant") as Grant["id"];
    this.db.query(
      "INSERT INTO grants (id,agent,class,target,scope,allow_tainted,granted_by,revoked_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(id, input.agent, input.class, input.target, JSON.stringify(input.scope), input.allowTainted ? 1 : 0, input.grantedBy, null, this.clock.now());
    return this.getGrant(id)!;
  }

  getGrant(id: Grant["id"]): Grant | undefined {
    const r = this.db.query("SELECT * FROM grants WHERE id = ?").get(id) as GrantRow | null;
    if (!r) return undefined;
    return {
      id: r.id as Grant["id"], agent: r.agent as AgentId, class: r.class as ActionClass, target: r.target,
      scope: parse<Grant["scope"]>(r.scope, { kind: "perpetual" }), allowTainted: Boolean(r.allow_tainted),
      grantedBy: r.granted_by as EntryId, revokedAt: r.revoked_at ?? undefined,
    };
  }

  listGrants(agent?: AgentId): Page<Grant> {
    const rows = (agent
      ? this.db.query("SELECT id FROM grants WHERE agent = ? AND revoked_at IS NULL ORDER BY created_at").all(agent)
      : this.db.query("SELECT id FROM grants WHERE revoked_at IS NULL ORDER BY created_at").all()) as Array<{ id: string }>;
    return { data: rows.map((r) => this.getGrant(r.id as Grant["id"])!).filter(Boolean) };
  }

  revokeGrant(id: Grant["id"]): boolean {
    return this.db.query("UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(this.clock.now(), id).changes === 1;
  }

  createAction(input: {
    idempotencyKey: string;
    run: RunId;
    task: TaskId;
    agent: AgentId;
    class: ActionClass;
    target: string;
    payload: unknown;
    authorization: Action["authorization"];
    state: Action["state"];
    result?: Action["result"];
    attention?: AttentionId;
  }): Action {
    const id = newId("act") as Action["id"];
    const at = this.clock.now();
    const result = this.db.query(
      `INSERT INTO actions (id,idempotency_key,run,task,agent,class,target,payload,authorization,state,result,attention,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING`,
    ).run(
      id, input.idempotencyKey, input.run, input.task, input.agent, input.class, input.target,
      JSON.stringify(input.payload), JSON.stringify(input.authorization), input.state,
      input.result ? JSON.stringify(input.result) : null, input.attention ?? null, at, at,
    );
    if (result.changes === 0) {
      return this.actionByIdempotencyKey(input.idempotencyKey)!;
    }
    return this.getAction(id)!;
  }

  getAction(id: Action["id"]): Action | undefined {
    const r = this.db.query("SELECT * FROM actions WHERE id = ?").get(id) as ActionRow | null;
    return r ? this.toAction(r) : undefined;
  }

  actionByIdempotencyKey(key: string): Action | undefined {
    const r = this.db.query("SELECT * FROM actions WHERE idempotency_key = ?").get(key) as ActionRow | null;
    return r ? this.toAction(r) : undefined;
  }

  private toAction(r: ActionRow): Action {
    return {
      id: r.id as Action["id"], idempotencyKey: r.idempotency_key, run: r.run as RunId, task: r.task as TaskId,
      agent: r.agent as AgentId, class: r.class as ActionClass, target: r.target, payload: parse(r.payload, {}),
      authorization: parse<Action["authorization"]>(r.authorization, { by: "owner" }), state: r.state as Action["state"],
      result: parse<Action["result"]>(r.result, undefined), attention: (r.attention ?? undefined) as AttentionId | undefined,
      createdAt: r.created_at,
    };
  }

  updateAction(id: Action["id"], patch: Partial<Pick<Action, "state" | "result" | "attention">>): Action | undefined {
    const current = this.getAction(id);
    if (!current) return undefined;
    const next = { ...current, ...patch };
    this.db.query("UPDATE actions SET state=?, result=?, attention=?, updated_at=? WHERE id=?").run(
      next.state, next.result ? JSON.stringify(next.result) : null, next.attention ?? null, this.clock.now(), id,
    );
    this.appendEvent("action.updated", this.getTask(current.task)!.workspace, { action: next });
    return this.getAction(id);
  }

  // ───────── event dispositions & sources ─────────

  getEventDisposition(envelope: string): { envelope: string; entry: string; outcome: unknown } | undefined {
    const r = this.db.query("SELECT * FROM event_dispositions WHERE envelope = ?").get(envelope) as
      | { envelope: string; entry: string; outcome: string }
      | null;
    return r ? { envelope: r.envelope, entry: r.entry, outcome: parse(r.outcome, {}) } : undefined;
  }

  putEventDisposition(envelope: string, workspace: WorkspaceId, entry: string, outcome: unknown): void {
    this.db.query(
      "INSERT INTO event_dispositions (envelope,workspace,entry,outcome,at) VALUES (?,?,?,?,?) ON CONFLICT(envelope) DO NOTHING",
    ).run(envelope, workspace, entry, JSON.stringify(outcome), this.clock.now());
  }

  listEventDispositions(workspace: WorkspaceId): Page<{ envelope: string; entry: string; outcome: unknown; at: string }> {
    const rows = this.db.query("SELECT * FROM event_dispositions WHERE workspace = ? ORDER BY at DESC LIMIT 200").all(workspace) as Array<{
      envelope: string; entry: string; outcome: string; at: string;
    }>;
    return { data: rows.map((r) => ({ envelope: r.envelope, entry: r.entry, outcome: parse(r.outcome, {}), at: r.at })) };
  }

  createSource(input: { workspace: WorkspaceId; plugin: string; credential: string; config?: Record<string, unknown>; allow?: string[]; bots?: string[] }): { id: string; workspace: WorkspaceId; plugin: string; credential: string; config: Record<string, unknown>; allow: string[]; bots: string[]; state: string } {
    const id = newId("src");
    this.db.query(
      "INSERT INTO sources (id,workspace,plugin,credential,config,allow_list,bots,state,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(id, input.workspace, input.plugin, input.credential, JSON.stringify(input.config ?? {}), JSON.stringify(input.allow ?? []), JSON.stringify(input.bots ?? []), "active", this.clock.now());
    return this.getSource(id)!;
  }

  getSource(id: string): { id: string; workspace: WorkspaceId; plugin: string; credential: string; config: Record<string, unknown>; allow: string[]; bots: string[]; state: string } | undefined {
    const r = this.db.query("SELECT * FROM sources WHERE id = ?").get(id) as
      | { id: string; workspace: string; plugin: string; credential: string; config: string; allow_list: string; bots: string; state: string }
      | null;
    if (!r) return undefined;
    return { id: r.id, workspace: r.workspace as WorkspaceId, plugin: r.plugin, credential: r.credential, config: parse(r.config, {}), allow: parse(r.allow_list, []), bots: parse(r.bots, []), state: r.state };
  }

  updateSource(id: string, patch: { config?: Record<string, unknown>; allow?: string[]; bots?: string[]; state?: string }): ReturnType<Ledger["getSource"]> {
    const source = this.getSource(id);
    if (!source) return undefined;
    this.db.query("UPDATE sources SET config = ?, allow_list = ?, bots = ?, state = ? WHERE id = ?").run(
      JSON.stringify(patch.config ?? source.config),
      JSON.stringify(patch.allow ?? source.allow),
      JSON.stringify(patch.bots ?? source.bots),
      patch.state ?? source.state,
      id,
    );
    return this.getSource(id);
  }

  deleteSource(id: string): boolean {
    return this.db.query("DELETE FROM sources WHERE id = ?").run(id).changes === 1;
  }

  listSources(ws?: WorkspaceId): Page<ReturnType<Ledger["getSource"]> & object> {
    const rows = (ws ? this.db.query("SELECT id FROM sources WHERE workspace = ?").all(ws) : this.db.query("SELECT id FROM sources").all()) as Array<{ id: string }>;
    return { data: rows.map((r) => this.getSource(r.id)).filter(Boolean) as never[] };
  }

  // ───────── encrypted credential vault ─────────

  /** Store or rotate a secret. Only the sealed value and a fingerprint are persisted. */
  putCredential(input: { id?: CredentialId; name: string; kind: string; agent?: AgentId; secret: string }): Credential {
    const at = this.clock.now();
    const id = (input.id ?? newId("cred")) as CredentialId;
    const existing = this.credentialById(id);
    this.db.query(
      `INSERT INTO credentials (id,name,kind,agent,fingerprint,sealed,created_at,rotated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, agent=excluded.agent,
         fingerprint=excluded.fingerprint, sealed=excluded.sealed, rotated_at=excluded.rotated_at`,
    ).run(
      id, input.name, input.kind, input.agent ?? null,
      SecretVault.fingerprint(input.secret), this.#vault.seal(id, input.secret),
      existing?.createdAt ?? at, existing ? at : null,
    );
    return this.credentialById(id)!;
  }

  listCredentials(): Page<Credential> {
    const rows = this.db.query("SELECT id,name,kind,agent,fingerprint,created_at,rotated_at FROM credentials ORDER BY created_at ASC").all() as Array<{
      id: string; name: string; kind: string; agent: string | null; fingerprint: string; created_at: string; rotated_at: string | null;
    }>;
    return { data: rows.map((row) => this.#credential(row)) };
  }

  credentialById(id: CredentialId | string): Credential | undefined {
    const row = this.db.query("SELECT id,name,kind,agent,fingerprint,created_at,rotated_at FROM credentials WHERE id = ?").get(id) as {
      id: string; name: string; kind: string; agent: string | null; fingerprint: string; created_at: string; rotated_at: string | null;
    } | null;
    return row ? this.#credential(row) : undefined;
  }

  /** Internal only: the plaintext leaves the vault for the caller that needs it. */
  credentialSecret(id: string): string | undefined {
    const row = this.db.query("SELECT id, sealed FROM credentials WHERE id = ?").get(id) as { id: string; sealed: string } | null;
    if (!row) return undefined;
    try {
      return this.#vault.open(row.id, row.sealed);
    } catch {
      return undefined;
    }
  }

  /** A source credential is either a `cred_...` id or a legacy literal secret. */
  resolveCredential(reference: string): string | undefined {
    if (!reference || reference === "none") return undefined;
    const secret = this.credentialSecret(reference);
    if (secret !== undefined) return secret;
    return reference.startsWith("cred_") ? undefined : reference;
  }

  credentialInUse(id: string): string | undefined {
    const row = this.db.query("SELECT id FROM sources WHERE credential = ? LIMIT 1").get(id) as { id: string } | null;
    return row?.id;
  }

  deleteCredential(id: string): { removed: boolean; inUse?: string } {
    if (!this.credentialById(id)) return { removed: false };
    const inUse = this.credentialInUse(id);
    if (inUse) return { removed: false, inUse };
    return { removed: this.db.query("DELETE FROM credentials WHERE id = ?").run(id).changes === 1 };
  }

  #credential(row: {
    id: string; name: string; kind: string; agent: string | null; fingerprint: string; created_at: string; rotated_at: string | null;
  }): Credential {
    return {
      id: row.id as CredentialId,
      name: row.name,
      kind: row.kind,
      ...(row.agent ? { agent: row.agent as AgentId } : {}),
      fingerprint: row.fingerprint,
      createdAt: row.created_at,
      ...(row.rotated_at ? { rotatedAt: row.rotated_at } : {}),
    };
  }

  // ───────── channels and link codes ─────────

  /** One DM with one bot, reused for channel messages and direct sessions. */
  ensureDM(workspace: WorkspaceId, agent: AgentId, name?: string): Room {
    const existing = this.rooms(workspace).find((room) => room.kind === "dm" && room.members.length === 1 && room.members[0] === agent);
    if (existing) return existing;
    return this.createRoom({ workspace, kind: "dm", name, lead: agent, members: [agent] });
  }

  issueChannelLink(input: { workspace: WorkspaceId; plugin: string; agent?: AgentId; ttlMs?: number }): ChannelLink {
    const code = `obot-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const createdAt = this.clock.now();
    const expiresAt = new Date(this.clock.ms() + (input.ttlMs ?? 15 * 60_000)).toISOString();
    this.db.query(
      "INSERT INTO channel_links (code,workspace,plugin,agent,handle,created_at,expires_at,claimed_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run(code, input.workspace, input.plugin, input.agent ?? null, null, createdAt, expiresAt, null);
    return this.getChannelLink(code)!;
  }

  getChannelLink(code: string): ChannelLink | undefined {
    const row = this.db.query("SELECT * FROM channel_links WHERE code = ?").get(code) as ChannelLinkRow | null;
    return row ? toChannelLink(row) : undefined;
  }

  /** Claim an unexpired code for an external identity. The code is the secret. */
  claimChannelLink(code: string, handle: string): ChannelLink | undefined {
    const link = this.getChannelLink(code);
    if (!link || link.claimedAt || link.expiresAt <= this.clock.now()) return undefined;
    this.db.query("UPDATE channel_links SET handle = ?, claimed_at = ? WHERE code = ?").run(handle, this.clock.now(), code);
    return this.getChannelLink(code);
  }

  /** The claimed, unexpired link for one external identity. */
  channelLinkFor(plugin: string, handle: string): ChannelLink | undefined {
    const row = this.db.query(
      "SELECT * FROM channel_links WHERE plugin = ? AND handle = ? AND claimed_at IS NOT NULL AND expires_at > ? ORDER BY claimed_at DESC LIMIT 1",
    ).get(plugin, handle, this.clock.now()) as ChannelLinkRow | null;
    return row ? toChannelLink(row) : undefined;
  }

  listChannelLinks(workspace?: WorkspaceId): Page<ChannelLink> {
    const rows = (workspace
      ? this.db.query("SELECT * FROM channel_links WHERE workspace = ? ORDER BY created_at DESC LIMIT 100").all(workspace)
      : this.db.query("SELECT * FROM channel_links ORDER BY created_at DESC LIMIT 100").all()) as ChannelLinkRow[];
    return { data: rows.map(toChannelLink) };
  }

  revokeChannelLink(code: string): boolean {
    return this.db.query("DELETE FROM channel_links WHERE code = ?").run(code).changes === 1;
  }

  // ───────── entries, feed, commands, events ─────────

  private insertEvent(type: ServerEvent["type"], workspace: WorkspaceId | null, payload: Record<string, unknown>, at: Instant): number {
    const full = { type, ...payload };
    const result = this.db.query("INSERT INTO events (type,workspace,payload,at) VALUES (?,?,?,?)").run(type, workspace, JSON.stringify(full), at);
    const seq = Number(result.lastInsertRowid);
    this.db.query("UPDATE events SET payload = ? WHERE seq = ?").run(JSON.stringify({ ...full, seq }), seq);
    return seq;
  }

  appendEvent(type: ServerEvent["type"], workspace: WorkspaceId | null, payload: Record<string, unknown>): Seq {
    return this.insertEvent(type, workspace, payload, this.clock.now());
  }

  /** One append produces exactly one entry and one stream event in the same transaction. */
  append(row: AppendRow): { seq: Seq; at: Instant; event: ServerEvent } {
    return this.db.transaction(() => this.appendRow(row, this.clock.now()))();
  }

  private appendRow(row: AppendRow, at: Instant): { seq: Seq; at: Instant; event: ServerEvent } {
    const result = this.db.query(
      "INSERT INTO entries (id,workspace,room,kind,actor,text,cards,via,scope,threads,refs,memory,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      row.id, row.workspace, row.room ?? null, row.kind, row.actor, row.text, JSON.stringify(row.cards),
      row.via, null, null, null, row.memory ? JSON.stringify(row.memory) : null, at,
    );
    const entrySeq = Number(result.lastInsertRowid);
    if (row.kind === "chat.owner") {
      const entry = this.toEntry({
        seq: entrySeq, ...row, room: row.room ?? null, cards: JSON.stringify(row.cards),
        scope: null, threads: null, refs: null, memory: row.memory ? JSON.stringify(row.memory) : null, at,
      });
      const event: ServerEvent = { type: "entry.appended", seq: 0, entry };
      const eventSeq = this.insertEvent("entry.appended", row.workspace, event as unknown as Record<string, unknown>, at);
      const stamped: ServerEvent = { type: "entry.appended", seq: eventSeq, entry };
      this.db.query("UPDATE events SET payload = ? WHERE seq = ?").run(JSON.stringify(stamped), eventSeq);
      return { seq: eventSeq, at, event: stamped };
    }
    const item = this.appendFeedItem({
      workspace: row.workspace, agent: row.actor as AgentId, kind: "said", text: row.text,
      cards: row.cards, urgency: "info", entry: `ent_${entrySeq}` as EntryId, at,
    });
    return { seq: item.seq, at, event: { type: "feed.item", seq: item.seq, item } };
  }

  /** Typed human projection: feed items are separate from the raw entry log. */
  appendFeedItem(input: {
    workspace: WorkspaceId;
    agent: AgentId;
    task?: TaskId;
    kind: FeedItem["kind"];
    text: string;
    cards: Card[];
    urgency: FeedItem["urgency"];
    entry: EntryId;
    at?: Instant;
  }): FeedItem {
    const at = input.at ?? this.clock.now();
    const result = this.db.query(
      "INSERT INTO feed_items (workspace,agent,task,kind,text,cards,urgency,entry,at) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(input.workspace, input.agent, input.task ?? null, input.kind, input.text, JSON.stringify(input.cards), input.urgency, input.entry, at);
    const seq = Number(result.lastInsertRowid);
    const item: FeedItem = {
      seq, workspace: input.workspace, agent: input.agent, task: input.task, kind: input.kind,
      text: input.text, cards: input.cards, urgency: input.urgency, entry: input.entry, at,
    };
    this.insertEvent("feed.item", input.workspace, { item } as unknown as Record<string, unknown>, at);
    return item;
  }

  /** A durable ledger entry for non-chat events (intake, dispositions, checkpoints, evidence). */
  appendLedgerEntry(input: {
    workspace: WorkspaceId;
    kind: string;
    actor: string;
    text: string;
    cards?: Card[];
    via?: string;
    scope?: Scope;
    threads?: ThreadKey[];
    refs?: EntryId[];
  }): Entry {
    return this.db.transaction(() => {
      const at = this.clock.now();
      const result = this.db.query(
        "INSERT INTO entries (id,workspace,kind,actor,text,cards,via,scope,threads,refs,at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        `ent_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`, input.workspace, input.kind, input.actor,
        input.text, JSON.stringify(input.cards ?? []), input.via ?? "api",
        JSON.stringify(input.scope ?? { kind: "workspace" }), JSON.stringify(input.threads ?? []),
        JSON.stringify(input.refs ?? []), at,
      );
      const seq = Number(result.lastInsertRowid);
      const entry = this.toEntry({
        seq, id: "", workspace: input.workspace, room: null, kind: input.kind, actor: input.actor,
        text: input.text, cards: JSON.stringify(input.cards ?? []), via: input.via ?? "api",
        scope: JSON.stringify(input.scope ?? { kind: "workspace" }), threads: JSON.stringify(input.threads ?? []),
        refs: JSON.stringify(input.refs ?? []), memory: null, at,
      });
      this.insertEvent("entry.appended", input.workspace, { entry } as unknown as Record<string, unknown>, at);
      return entry;
    })();
  }

  /** Append by id at most once. Used for recovery and idempotent owner input. */
  appendIfAbsent(row: AppendRow): { created: boolean; result?: { seq: Seq; at: Instant; event: ServerEvent } } {
    if (this.messageById(row.id)) return { created: false };
    try {
      return { created: true, result: this.append(row) };
    } catch (error) {
      if (String(error).includes("UNIQUE constraint failed: entries.id")) return { created: false };
      throw error;
    }
  }

  chat(ws: WorkspaceId, after: Seq = 0, limit = 50, room?: RoomId): Page<ChatMessage> {
    const rows = (room
      ? this.db.query(
        `SELECT * FROM entries WHERE workspace = ? AND room = ? AND kind IN ('chat.owner','chat.agent') AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      ).all(ws, room, after, limit)
      : this.db.query(
        `SELECT * FROM entries WHERE workspace = ? AND kind IN ('chat.owner','chat.agent') AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      ).all(ws, after, limit)) as EntryRow[];
    return { data: rows.map((r) => this.toChat(r)) };
  }

  /** The newest `limit` room messages, oldest first. Use this for a model's recent history. */
  chatTail(ws: WorkspaceId, limit = 24, room?: RoomId): Page<ChatMessage> {
    const rows = (room
      ? this.db.query(
        `SELECT * FROM entries WHERE workspace = ? AND room = ? AND kind IN ('chat.owner','chat.agent')
         ORDER BY seq DESC LIMIT ?`,
      ).all(ws, room, limit)
      : this.db.query(
        `SELECT * FROM entries WHERE workspace = ? AND kind IN ('chat.owner','chat.agent')
         ORDER BY seq DESC LIMIT ?`,
      ).all(ws, limit)) as EntryRow[];
    return { data: rows.reverse().map((r) => this.toChat(r)) };
  }

  /** Real entry id at an entry seq. The event projection carries `ent_<seq>`. */
  entryIdAt(seq: number): string | undefined {
    const row = this.db.query("SELECT id FROM entries WHERE seq = ?").get(seq) as { id: string } | null;
    return row?.id;
  }

  /** The owner chat entry immediately before an agent reply, used to close an AHP turn. */
  ownerBefore(ws: WorkspaceId, seq: number, room?: RoomId): ChatMessage | undefined {
    const row = (room
      ? this.db.query(
        "SELECT * FROM entries WHERE workspace = ? AND room = ? AND kind = 'chat.owner' AND seq < ? ORDER BY seq DESC LIMIT 1",
      ).get(ws, room, seq)
      : this.db.query(
        "SELECT * FROM entries WHERE workspace = ? AND kind = 'chat.owner' AND seq < ? ORDER BY seq DESC LIMIT 1",
      ).get(ws, seq)) as EntryRow | null;
    return row ? this.toChat(row) : undefined;
  }

  /** Persist the AHP turn id chosen by a client for a durable input. */
  putAhpTurn(inputId: string, workspace: WorkspaceId, turnId: string): void {
    this.db.query(
      "INSERT INTO ahp_turns (input_id,workspace,turn_id,created_at) VALUES (?,?,?,?) ON CONFLICT(input_id) DO NOTHING",
    ).run(inputId, workspace, turnId, this.clock.now());
  }

  ahpTurnId(inputId: string): string | undefined {
    const row = this.db.query("SELECT turn_id FROM ahp_turns WHERE input_id = ?").get(inputId) as
      | { turn_id: string }
      | null;
    return row?.turn_id;
  }

  /** Persist one projected AHP action. `ledger_seq + ordinal` makes replay idempotent. */
  ahpActionAppend(input: {
    ledgerSeq: number;
    ordinal: number;
    channel: string;
    action: unknown;
    origin?: unknown;
  }): { seq: number; inserted: boolean } {
    const result = this.db.query(
      "INSERT OR IGNORE INTO ahp_actions (ledger_seq,ordinal,channel,action,origin,created_at) VALUES (?,?,?,?,?,?)",
    ).run(
      input.ledgerSeq,
      input.ordinal,
      input.channel,
      JSON.stringify(input.action),
      input.origin === undefined ? null : JSON.stringify(input.origin),
      this.clock.now(),
    );
    if (result.changes === 0) {
      const row = this.db.query(
        "SELECT seq FROM ahp_actions WHERE ledger_seq = ? AND ordinal = ?",
      ).get(input.ledgerSeq, input.ordinal) as { seq: number };
      return { seq: row.seq, inserted: false };
    }
    return { seq: Number(result.lastInsertRowid), inserted: true };
  }

  /** Durable AHP action stream. `serverSeq` is this sequence, not the ledger event seq. */
  ahpActionsAfter(after: number, limit = 500): Array<{
    seq: number;
    channel: string;
    action: unknown;
    origin?: unknown;
  }> {
    const rows = this.db.query(
      "SELECT seq, channel, action, origin FROM ahp_actions WHERE seq > ? ORDER BY seq ASC LIMIT ?",
    ).all(after, limit) as Array<{ seq: number; channel: string; action: string; origin: string | null }>;
    return rows.map((row) => ({
      seq: row.seq,
      channel: row.channel,
      action: JSON.parse(row.action) as unknown,
      ...(row.origin ? { origin: JSON.parse(row.origin) as unknown } : {}),
    }));
  }

  latestAhpSeq(): number {
    const row = this.db.query("SELECT COALESCE(MAX(seq),0) AS s FROM ahp_actions").get() as { s: number };
    return row.s;
  }

  messageById(id: string): ChatMessage | undefined {
    const r = this.db.query(
      "SELECT * FROM entries WHERE id = ? AND kind IN ('chat.owner','chat.agent')",
    ).get(id) as EntryRow | null;
    return r ? this.toChat(r) : undefined;
  }

  /** Audit view: ledger entries in sequence order with optional filters. */
  listEntries(input: {
    workspace: WorkspaceId;
    after?: number;
    kinds?: string[];
    trust?: string;
    limit?: number;
  }): Entry[] {
    const where = ["workspace = ?"];
    const params: Array<string | number> = [input.workspace];
    if (input.after !== undefined) {
      where.push("seq > ?");
      params.push(input.after);
    }
    if (input.kinds?.length) {
      where.push(`kind IN (${input.kinds.map(() => "?").join(",")})`);
      params.push(...input.kinds);
    }
    // Trust is derived from the actor at projection time, not stored in a
    // column, so filter after mapping and read a wider batch when it is set.
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    params.push(input.trust ? 500 : limit);
    const rows = this.db.query(
      `SELECT * FROM entries WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
    ).all(...params) as EntryRow[];
    const entries = rows.map((r) => this.toEntry(r));
    return input.trust ? entries.filter((entry) => entry.trust === input.trust).slice(0, limit) : entries;
  }

  /** Recent ledger entries for a workspace, newest first. */
  recentEntries(workspace: WorkspaceId, limit = 100): Entry[] {
    const rows = this.db.query(
      "SELECT * FROM entries WHERE workspace = ? ORDER BY seq DESC LIMIT ?",
    ).all(workspace, limit) as EntryRow[];
    return rows.map((r) => this.toEntry(r));
  }

  entriesSince(workspace: WorkspaceId, after: Seq, limit = 200): Entry[] {
    const rows = this.db.query(
      "SELECT * FROM entries WHERE workspace = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
    ).all(workspace, after, limit) as EntryRow[];
    return rows.map((r) => this.toEntry(r));
  }

  /**
   * Write one task-scoped observation per matching task. This is the only path
   * adapters use for `ci-green`, `pr-approved` and `pr-merged`; the core still
   * decides which tasks the ref belongs to.
   */
  recordObservation(input: {
    workspace: WorkspaceId;
    contract: CompletionContract["kind"];
    ref?: string;
    text: string;
    source: string;
  }): Entry[] {
    const terminal = new Set<Task["state"]>(["done", "failed", "cancelled"]);
    const ref = input.ref?.trim();
    const tasks = this.listTasks({ workspace: input.workspace }).data.filter((task) =>
      !terminal.has(task.state)
      && task.contracts.some((contract) => contract.kind === input.contract)
      && (!ref
        || task.worktree?.branch === ref
        || task.env?.["obot.branch"] === ref
        || task.env?.["obot.pr"] === ref));
    return tasks.map((task) => this.appendLedgerEntry({
      workspace: input.workspace,
      kind: "observation",
      actor: input.source,
      text: input.text,
      scope: { kind: "task", task: task.id },
    }));
  }

  /** Durable observations scoped to a task, newest first. Evidence, not an agent claim. */
  observationsFor(taskId: TaskId): Entry[] {
    const task = this.getTask(taskId);
    if (!task) return [];
    const rows = this.db.query(
      "SELECT * FROM entries WHERE workspace = ? AND kind = 'observation' ORDER BY seq DESC LIMIT 200",
    ).all(task.workspace) as EntryRow[];
    return rows.map((r) => this.toEntry(r))
      .filter((entry) => entry.scope.kind === "task" && entry.scope.task === taskId);
  }

  entryById(id: string): Entry | undefined {
    const seq = /^ent_(\d+)$/.exec(id)?.[1];
    const r = (seq
      ? this.db.query("SELECT * FROM entries WHERE seq = ?").get(Number(seq))
      : this.db.query("SELECT * FROM entries WHERE id = ?").get(id)) as EntryRow | null;
    return r ? this.toEntry(r) : undefined;
  }

  redactEntry(id: string, reason: string): Entry | undefined {
    const entry = this.entryById(id);
    if (!entry) return undefined;
    this.db.query("UPDATE entries SET text = ? WHERE seq = ?").run("[redacted]", entry.seq);
    const redacted: Entry = { ...entry, digest: "[redacted]", body: { text: "[redacted]", reason }, redacted: { at: this.clock.now(), reason } };
    this.appendEvent("entry.appended", entry.workspace, { entry: redacted });
    return redacted;
  }

  taskEntries(task: TaskId): Entry[] {
    const taskRow = this.getTask(task);
    if (!taskRow) return [];
    return this.entriesForWorkspace(taskRow.workspace).filter((entry) => entry.scope.kind === "task" && entry.scope.task === task);
  }

  addTaskSubscription(task: TaskId, thread: ThreadKey): Task | undefined {
    const current = this.getTask(task);
    if (!current) return undefined;
    const subscriptions = current.subscriptions.includes(thread) ? current.subscriptions : [...current.subscriptions, thread];
    this.db.query("UPDATE tasks SET subscriptions = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(subscriptions), this.clock.now(), task);
    return this.getTask(task);
  }

  removeTaskSubscription(task: TaskId, thread: ThreadKey): Task | undefined {
    const current = this.getTask(task);
    if (!current) return undefined;
    this.db.query("UPDATE tasks SET subscriptions = ?, updated_at = ? WHERE id = ?").run(
      JSON.stringify(current.subscriptions.filter((entry) => entry !== thread)), this.clock.now(), task,
    );
    return this.getTask(task);
  }

  listAllRuns(filter: { workspace?: WorkspaceId; task?: TaskId } = {}): Run[] {
    const rows = (filter.task
      ? this.db.query("SELECT * FROM runs WHERE task = ? ORDER BY started_at DESC LIMIT 200").all(filter.task)
      : filter.workspace
        ? this.db.query(
          `SELECT r.* FROM runs r JOIN tasks t ON t.id = r.task WHERE t.workspace = ? ORDER BY r.started_at DESC LIMIT 200`,
        ).all(filter.workspace)
        : this.db.query("SELECT * FROM runs ORDER BY started_at DESC LIMIT 200").all()) as RunRow[];
    return rows.map((r) => this.toRun(r));
  }

  private toChat(r: EntryRow): ChatMessage {
    return {
      id: r.id as InputId | EntryId,
      workspace: r.workspace as WorkspaceId,
      room: (r.room ?? `room_lobby_${r.workspace.slice(3)}`) as RoomId,
      from: r.kind === "chat.owner" ? "owner" : (r.actor as AgentId),
      text: r.text,
      cards: parse<Card[]>(r.cards, []),
      via: r.via as ChatMessage["via"],
      memory: parse<ChatMemory | undefined>(r.memory, undefined),
      at: r.at,
    };
  }

  feed(ws?: WorkspaceId, after: Seq = 0): Page<FeedItem> {
    const rows = (ws
      ? this.db.query("SELECT * FROM feed_items WHERE workspace = ? AND seq > ? ORDER BY seq ASC LIMIT 200").all(ws, after)
      : this.db.query("SELECT * FROM feed_items WHERE seq > ? ORDER BY seq ASC LIMIT 200").all(after)
    ) as FeedRow[];
    return { data: rows.map((r) => this.toFeed(r)) };
  }

  private toFeed(r: FeedRow): FeedItem {
    return {
      seq: r.seq,
      workspace: r.workspace as WorkspaceId,
      agent: r.agent as AgentId,
      task: (r.task ?? undefined) as TaskId | undefined,
      kind: r.kind as FeedItem["kind"],
      text: r.text,
      cards: parse<Card[]>(r.cards, []),
      urgency: r.urgency as FeedItem["urgency"],
      entry: r.entry as EntryId,
      at: r.at,
    };
  }

  private toEntry(r: EntryRow): Entry {
    const isOwner = r.kind === "chat.owner";
    const isAgent = r.kind === "chat.agent";
    const known = ENTRY_KINDS.has(r.kind) ? (r.kind as Entry["kind"]) : "event";
    const kind: Entry["kind"] = isOwner ? "input" : isAgent ? "output" : known;
    return {
      id: `ent_${r.seq}` as EntryId,
      seq: r.seq,
      workspace: r.workspace as WorkspaceId,
      room: (r.room ?? undefined) as RoomId | undefined,
      kind,
      trust: isOwner || kind === "decision" ? "owner" : isAgent ? "agent" : "observed",
      scope: parse<Scope>(r.scope, { kind: "workspace" }),
      threads: parse<ThreadKey[]>(r.threads, []),
      by: isOwner ? {} : isAgent ? { agent: r.actor as AgentId } : { source: r.actor },
      digest: r.text.slice(0, 160),
      body: { text: r.text, via: r.via },
      refs: parse<EntryId[]>(r.refs, []),
      recalled: false,
      at: r.at,
      sha256: hash(r.text),
    };
  }

  /** Replayable stream; the SSE id is the durable event seq (API-5). */
  eventsAfter(after: Seq, limit = 500): ServerEvent[] {
    const rows = this.db.query("SELECT seq, payload FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?").all(after, limit) as Array<{ seq: number; payload: string }>;
    return rows.map((r) => parse<ServerEvent>(r.payload, undefined as never));
  }

  latestSeq(): Seq {
    const r = this.db.query("SELECT COALESCE(MAX(seq),0) AS s FROM events").get() as { s: number };
    return r.s;
  }

  // ───────── generic command idempotency ─────────

  commandGet(key: string): CommandRow | undefined {
    const r = this.db.query("SELECT * FROM commands WHERE key = ?").get(key) as
      | { key: string; workspace: string; kind: string; request_hash: string; state: string; result_id: string | null; result_json: string | null }
      | null;
    if (!r) return undefined;
    return {
      key: r.key, workspace: r.workspace as WorkspaceId, kind: r.kind, requestHash: r.request_hash,
      state: r.state as CommandRow["state"], resultId: r.result_id ?? undefined, resultJson: r.result_json ?? undefined,
    };
  }

  /** Claim a command before any side effect. A mismatched key/body is a conflict, not a replay. */
  claimCommand(key: string, workspace: WorkspaceId, kind: string, requestHash: string): CommandRow {
    const at = this.clock.now();
    this.db.query(
      "INSERT INTO commands (key,workspace,kind,request_hash,state,result_id,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING",
    ).run(key, workspace, kind, requestHash, "claimed", null, null, at, at);
    const row = this.commandGet(key);
    if (!row) throw new Error("command claim vanished");
    if (row.workspace !== workspace || row.kind !== kind || row.requestHash !== requestHash) {
      throw new CommandConflict("Same key used with a different workspace, kind or request");
    }
    return row;
  }

  /** Mark a live chat command cancelled. A re-dispatch of the same turn id must not restart it. */
  cancelCommand(key: string, requestHash: string): void {
    this.db.query(
      "UPDATE commands SET state='cancelled', updated_at=? WHERE key=? AND request_hash=? AND state='claimed'",
    ).run(this.clock.now(), key, requestHash);
  }

  /**
   * The agent entry and the completed command record commit in one transaction. A retry
   * after a provider failure finds the claim, appends the missing reply once, and completes.
   */
  completeChat(key: string, requestHash: string, row: AppendRow): { seq: Seq; at: Instant; event: ServerEvent } {
    return this.db.transaction(() => {
      const existing = this.db.query("SELECT * FROM entries WHERE id = ?").get(row.id) as EntryRow | null;
      if (existing) {
        this.db.query(
          "UPDATE commands SET state='completed', result_id=?, result_json=?, updated_at=? WHERE key=? AND request_hash=? AND state='claimed'",
        ).run(row.id, JSON.stringify(this.toChat(existing)), this.clock.now(), key, requestHash);
        const chat = this.toChat(existing);
        const item = {
          seq: existing.seq, workspace: existing.workspace as WorkspaceId, agent: chat.from as AgentId,
          kind: "said" as const, text: chat.text, cards: chat.cards, urgency: "info" as const,
          entry: `ent_${existing.seq}` as EntryId, at: existing.at,
        };
        return { seq: existing.seq, at: existing.at, event: { type: "feed.item" as const, seq: existing.seq, item } };
      }
      const appended = this.appendRow(row, this.clock.now());
      const updated = this.db.query(
        "UPDATE commands SET state='completed', result_id=?, result_json=?, updated_at=? WHERE key=? AND request_hash=? AND state='claimed'",
      ).run(row.id, JSON.stringify(this.messageById(row.id)), this.clock.now(), key, requestHash);
      if (updated.changes !== 1) throw new Error("chat command claim lost");
      return appended;
    })();
  }

  // ───────── hosted identity, organizations and sessions ─────────

  upsertUser(input: { issuer: string; subject: string; email: string; name: string }): User {
    const now = this.clock.now();
    const existing = this.db.query("SELECT * FROM users WHERE issuer = ? AND subject = ?").get(input.issuer, input.subject) as UserRow | null;
    if (existing) {
      this.db.query("UPDATE users SET email = ?, name = ?, last_seen_at = ? WHERE id = ?").run(input.email, input.name, now, existing.id);
      return this.user(existing.id as UserId)!;
    }
    const id = newId("usr") as UserId;
    this.db.query("INSERT INTO users (id,issuer,subject,email,name,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?)")
      .run(id, input.issuer, input.subject, input.email, input.name, now, now);
    return this.user(id)!;
  }

  user(id: UserId): User | undefined {
    const r = this.db.query("SELECT * FROM users WHERE id = ?").get(id) as UserRow | null;
    return r ? {
      id: r.id as UserId, issuer: r.issuer, subject: r.subject, email: r.email, name: r.name,
      createdAt: r.created_at, lastSeenAt: r.last_seen_at,
    } : undefined;
  }

  createOrg(name: string, owner?: UserId): Org {
    return this.db.transaction(() => {
      const id = newId("org") as OrgId;
      this.db.query("INSERT INTO orgs (id,name,created_at) VALUES (?,?,?)").run(id, name, this.clock.now());
      if (owner) this.addOrgMember(id, owner, "owner");
      return this.getOrg(id)!;
    })();
  }

  listOrgs(): Page<Org> {
    const rows = this.db.query("SELECT * FROM orgs ORDER BY created_at").all() as OrgRow[];
    return { data: rows.map((row) => this.#org(row)) };
  }

  orgsFor(user: UserId): Page<Org> {
    const rows = this.db.query(
      "SELECT o.* FROM orgs o JOIN org_members m ON m.org = o.id WHERE m.user = ? ORDER BY o.created_at",
    ).all(user) as OrgRow[];
    return { data: rows.map((row) => this.#org(row)) };
  }

  getOrg(id: OrgId): Org | undefined {
    const r = this.db.query("SELECT * FROM orgs WHERE id = ?").get(id) as OrgRow | null;
    return r ? this.#org(r) : undefined;
  }

  #org(row: OrgRow): Org {
    return {
      id: row.id as OrgId, name: row.name, createdAt: row.created_at,
      workspaces: (this.db.query("SELECT workspace FROM org_workspaces WHERE org = ? ORDER BY workspace").all(row.id) as Array<{ workspace: string }>)
        .map((r) => r.workspace as WorkspaceId),
    };
  }

  renameOrg(id: OrgId, name: string): Org | undefined {
    this.db.query("UPDATE orgs SET name = ? WHERE id = ?").run(name, id);
    return this.getOrg(id);
  }

  orgWorkspaces(org: OrgId): WorkspaceId[] {
    return (this.db.query("SELECT workspace FROM org_workspaces WHERE org = ? ORDER BY workspace").all(org) as Array<{ workspace: string }>)
      .map((r) => r.workspace as WorkspaceId);
  }

  addOrgWorkspace(org: OrgId, workspace: WorkspaceId): void {
    this.db.query("INSERT OR IGNORE INTO org_workspaces (org,workspace) VALUES (?,?)").run(org, workspace);
  }

  /** The organization a workspace is shared with, if any. */
  orgWorkspaceOwner(workspace: WorkspaceId): OrgId | undefined {
    const r = this.db.query("SELECT org FROM org_workspaces WHERE workspace = ? LIMIT 1").get(workspace) as { org: string } | null;
    return r ? r.org as OrgId : undefined;
  }

  setOrgWorkspaces(org: OrgId, workspaces: WorkspaceId[]): Org {
    return this.db.transaction(() => {
      this.db.query("DELETE FROM org_workspaces WHERE org = ?").run(org);
      for (const workspace of new Set(workspaces)) {
        this.db.query("INSERT OR IGNORE INTO org_workspaces (org,workspace) VALUES (?,?)").run(org, workspace);
      }
      return this.getOrg(org)!;
    })();
  }

  addOrgMember(org: OrgId, user: UserId, role: OrgRole): OrgMember {
    this.db.query(
      "INSERT INTO org_members (org,user,role,created_at) VALUES (?,?,?,?) ON CONFLICT(org,user) DO UPDATE SET role = excluded.role",
    ).run(org, user, role, this.clock.now());
    return this.getOrgMember(org, user)!;
  }

  getOrgMember(org: OrgId, user: UserId): OrgMember | undefined {
    const r = this.db.query("SELECT * FROM org_members WHERE org = ? AND user = ?").get(org, user) as OrgMemberRow | null;
    if (!r) return undefined;
    const member = this.user(r.user as UserId);
    return member ? { org: r.org as OrgId, user: member, role: r.role as OrgRole, createdAt: r.created_at } : undefined;
  }

  orgRole(org: OrgId, user: UserId): OrgRole | undefined {
    const r = this.db.query("SELECT role FROM org_members WHERE org = ? AND user = ?").get(org, user) as { role: string } | null;
    return r ? r.role as OrgRole : undefined;
  }

  listOrgMembers(org: OrgId): Page<OrgMember> {
    const rows = this.db.query(
      "SELECT * FROM org_members WHERE org = ? ORDER BY created_at, user",
    ).all(org) as OrgMemberRow[];
    const data: OrgMember[] = [];
    for (const row of rows) {
      const user = this.user(row.user as UserId);
      if (user) data.push({ org: row.org as OrgId, user, role: row.role as OrgRole, createdAt: row.created_at });
    }
    return { data };
  }

  setOrgRole(org: OrgId, user: UserId, role: OrgRole): OrgMember | undefined {
    this.db.query("UPDATE org_members SET role = ? WHERE org = ? AND user = ?").run(role, org, user);
    return this.getOrgMember(org, user);
  }

  removeOrgMember(org: OrgId, user: UserId): boolean {
    const result = this.db.query("DELETE FROM org_members WHERE org = ? AND user = ?").run(org, user);
    return result.changes === 1;
  }

  countOrgOwners(org: OrgId): number {
    const r = this.db.query("SELECT COUNT(*) AS n FROM org_members WHERE org = ? AND role = 'owner'").get(org) as { n: number };
    return r.n;
  }

  userMembership(user: UserId): OrgMember | undefined {
    const r = this.db.query("SELECT * FROM org_members WHERE user = ? ORDER BY created_at LIMIT 1").get(user) as OrgMemberRow | null;
    return r ? this.getOrgMember(r.org as OrgId, user) : undefined;
  }

  createInvitation(input: { org: OrgId; email: string; role: OrgRole; ttlMs: number }): { invitation: Invitation; secret: string } {
    const secret = `invite_${crypto.randomUUID().replace(/-/g, "")}`;
    const id = newId("inv") as InvitationId;
    const at = this.clock.now();
    const expiresAt = new Date(Date.parse(at) + input.ttlMs).toISOString();
    this.db.query(
      "INSERT INTO invitations (id,org,email,role,secret_hash,created_at,expires_at,accepted_at,accepted_by) VALUES (?,?,?,?,?,?,?,NULL,NULL)",
    ).run(id, input.org, input.email, input.role, hash(secret), at, expiresAt);
    return { invitation: this.invitation(id)!, secret };
  }

  invitation(id: InvitationId): Invitation | undefined {
    const r = this.db.query("SELECT * FROM invitations WHERE id = ?").get(id) as InvitationRow | null;
    return r ? this.#invitation(r) : undefined;
  }

  #invitation(row: InvitationRow): Invitation {
    return {
      id: row.id as InvitationId, org: row.org as OrgId, email: row.email, role: row.role as OrgRole,
      createdAt: row.created_at, expiresAt: row.expires_at, acceptedAt: row.accepted_at ?? undefined,
    };
  }

  invitationBySecret(secret: string): Invitation | undefined {
    const r = this.db.query("SELECT * FROM invitations WHERE secret_hash = ?").get(hash(secret)) as InvitationRow | null;
    return r ? this.#invitation(r) : undefined;
  }

  listInvitations(org: OrgId): Page<Invitation> {
    const rows = this.db.query("SELECT * FROM invitations WHERE org = ? ORDER BY created_at DESC").all(org) as InvitationRow[];
    return { data: rows.map((row) => this.#invitation(row)) };
  }

  revokeInvitation(org: OrgId, id: InvitationId): boolean {
    const result = this.db.query("DELETE FROM invitations WHERE id = ? AND org = ? AND accepted_at IS NULL").run(id, org);
    return result.changes === 1;
  }

  acceptInvitation(id: InvitationId, user: UserId, role: OrgRole): OrgMember {
    return this.db.transaction(() => {
      const at = this.clock.now();
      const updated = this.db.query(
        "UPDATE invitations SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL",
      ).run(at, user, id);
      if (updated.changes !== 1) throw new Error("invitation_already_accepted");
      const org = this.db.query("SELECT org FROM invitations WHERE id = ?").get(id) as { org: string };
      return this.addOrgMember(org.org as OrgId, user, role);
    })();
  }

  createLogin(input: { user: UserId; org?: OrgId; ttlMs: number }): { session: Login; secret: string } {
    const secret = `obot_sess_${crypto.randomUUID().replace(/-/g, "")}`;
    const id = newId("sess") as string;
    const at = this.clock.now();
    const expiresAt = new Date(Date.parse(at) + input.ttlMs).toISOString();
    this.db.query(
      "INSERT INTO login_sessions (id,user,org,secret_hash,created_at,last_seen_at,expires_at,revoked_at) VALUES (?,?,?,?,?,NULL,?,NULL)",
    ).run(id, input.user, input.org ?? null, hash(secret), at, expiresAt);
    return { session: this.loginSession(id)!, secret };
  }

  loginSession(id: string): Login | undefined {
    const r = this.db.query("SELECT * FROM login_sessions WHERE id = ?").get(id) as LoginRow | null;
    if (!r) return undefined;
    return {
      id: r.id, user: r.user as UserId, org: r.org ? r.org as OrgId : undefined,
      createdAt: r.created_at, lastSeenAt: r.last_seen_at ?? undefined, expiresAt: r.expires_at ?? undefined,
    };
  }

  revokeSession(id: string): boolean {
    const result = this.db.query("UPDATE login_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(this.clock.now(), id);
    return result.changes === 1;
  }

  /** Select the organization a login acts for, without minting a new secret. */
  setLoginOrg(id: string, org: OrgId): void {
    this.db.query("UPDATE login_sessions SET org = ? WHERE id = ? AND revoked_at IS NULL").run(org, id);
  }

  sessionBySecret(secret: string): LoginPrincipal | undefined {
    const r = this.db.query("SELECT * FROM login_sessions WHERE secret_hash = ?").get(hash(secret)) as LoginRow | null;
    if (!r || r.revoked_at) return undefined;
    const now = this.clock.now();
    if (r.expires_at && r.expires_at <= now) return undefined;
    const user = this.user(r.user as UserId);
    if (!user) return undefined;
    const org = r.org ? this.getOrg(r.org as OrgId) : undefined;
    if (r.org && !org) return undefined;
    const role = org ? this.orgRole(org.id, user.id) : undefined;
    // Losing the membership ends the session: role changes and removals apply
    // at the next request, never at token expiry.
    if (org && !role) return undefined;
    this.db.query("UPDATE login_sessions SET last_seen_at = ? WHERE id = ?").run(now, r.id);
    return {
      session: {
        id: r.id, user: user.id, org: org?.id,
        createdAt: r.created_at, lastSeenAt: now, expiresAt: r.expires_at ?? undefined,
      },
      user, org, role,
      workspaces: org ? this.orgWorkspaces(org.id) : [],
    };
  }

  close(): void {
    this.db.close();
  }
}

function nextFireAt(trigger: Trigger, now: Date): string | null {
  if (!trigger.enabled) return null;
  if (trigger.kind === "schedule") {
    const next = cronNext(trigger.cron, now, trigger.tz);
    return next?.toISOString() ?? null;
  }
  if (trigger.kind === "check") return trigger.at;
  return null;
}

/** Minimal 5-field cron next-run calculation, evaluated in an IANA timezone. */
export function cronNext(expr: string, from: Date, tz = "UTC"): Date | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [min, hour, dom, mon, dow] = fields;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", weekday: "short",
    });
  } catch {
    return null;
  }
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dayNames: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
  const monthNames: Record<string, number> = {
    JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
  };
  const partsAt = (date: Date): { minute: number; hour: number; dom: number; mon: number; dow: number } => {
    const values: Record<string, string> = {};
    for (const part of formatter.formatToParts(date)) {
      if (part.type !== "literal") values[part.type] = part.value;
    }
    return {
      minute: Number(values.minute),
      hour: Number(values.hour),
      dom: Number(values.day),
      mon: Number(values.month),
      dow: weekdays[values.weekday ?? "Sun"] ?? 0,
    };
  };
  const numeric = (token: string, names?: Record<string, number>): number => {
    const upper = token.trim().toUpperCase();
    if (names && upper in names) return names[upper]!;
    return Number(token);
  };
  const match = (spec: string, value: number, max: number, names?: Record<string, number>): boolean => {
    for (const piece of spec.split(",")) {
      const [range, stepRaw] = piece.split("/");
      const step = Number(stepRaw ?? 1);
      if (!Number.isFinite(step) || step < 1) return false;
      let lo: number, hi: number;
      if (range === "*") { lo = 0; hi = max; }
      else if (range.includes("-")) {
        const [a, b] = range.split("-");
        lo = numeric(a, names); hi = numeric(b, names);
      } else { lo = numeric(range, names); hi = lo; }
      // Cron accepts 7 for Sunday.
      if (names === dayNames && hi === 7) hi = 7;
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return false;
      const target = names === dayNames && value === 0 && lo <= 7 ? 0 : value;
      if (target >= lo && target <= hi && (target - lo) % step === 0) return true;
    }
    return false;
  };
  const domRestricted = dom !== "*";
  const dowRestricted = dow !== "*";
  const candidate = new Date(from.getTime() + 60_000);
  candidate.setUTCSeconds(0, 0);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const p = partsAt(candidate);
    // Standard cron treats restricted day-of-month and day-of-week as an OR.
    const dayMatches = domRestricted && dowRestricted
      ? match(dom, p.dom, 31) || match(dow, p.dow, 7, dayNames)
      : match(dom, p.dom, 31) && match(dow, p.dow, 7, dayNames);
    if (match(min, p.minute, 59) && match(hour, p.hour, 23) && match(mon, p.mon, 12, monthNames) && dayMatches) {
      return candidate;
    }
    candidate.setTime(candidate.getTime() + 60_000);
  }
  return null;
}
