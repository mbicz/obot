/**
 * obot API contract, v0 (draft). The single source of truth: REST, events, agent tools
 * and the runner port are all typed here. OpenAPI and MCP JSON schemas get generated
 * from this later, never the other way round.
 *
 * Mental model: the ledger is the truth; everything else is a projection.
 *
 *   Workspace ─┬─ Agent (who)  ──plays──▶ Role (how)
 *              ├─ Trigger ──creates/wakes──▶ Task (what) ─▶ Run (when) ─▶ Session (where, runner-side)
 *              └─ Ledger: Entry* ──consolidate──▶ Note (curated memory, versioned)
 *                         Entry* + Note@v ──compile(recipe)──▶ Brief (what a session sees)
 */

// ───────────────────────────── primitives ─────────────────────────────

export type Id<K extends string> = `${K}_${string}`;
export type WorkspaceId = Id<"ws">;
export type AgentId = Id<"agt">;
export type RoleId = Id<"role">;
export type TaskId = Id<"task">;
export type RunId = Id<"run">;
export type SessionRef = Id<"ses">; // obot handle; wraps the runner's ACP sessionId
export type EntryId = Id<"ent">;
export type NoteId = Id<"note">;
export type BriefId = Id<"brf">; // content address: sha256 of the compiled bytes
export type InputId = Id<"in">;
export type AttentionId = Id<"att">;
export type TriggerId = Id<"trg">;
export type RunnerId = Id<"rnr">;

/** ISO-8601 instant. */
export type Instant = string;
/** Monotonic ledger position within a workspace. */
export type Seq = number;
/** Thread key, source-defined: `slack:T:C:ts`, `github:o/r:pr:42`, `task:task_…`. */
export type ThreadKey = string;

/**
 * Who stands behind a piece of content. The compiler and consolidation treat these
 * differently; the agent never sees a claim presented as an observation.
 *  - owner:      me, through the UI, CLI or an owner-allowlisted identity
 *  - observed:   fetched from a system of record by obot (git, GitHub, CI); verifiable
 *  - system:     obot itself (schedules, state transitions)
 *  - agent:      what an agent said or claims (reports, checkpoints, memory proposals)
 *  - untrusted:  third-party text (Slack from others, issue bodies, web)
 */
export type Trust = "owner" | "observed" | "system" | "agent" | "untrusted";

export type Scope =
  | { kind: "workspace" }
  | { kind: "agent"; agent: AgentId }
  | { kind: "task"; task: TaskId } // includes the task's subtree
  | { kind: "person"; person: string };

// ───────────────────────────── configuration ─────────────────────────────

export interface Workspace {
  id: WorkspaceId;
  name: string;
  kind: "personal" | "project" | "app";
  repos: string[];
  budget?: Budget;
}

/** WHO: identity that persists across tasks, roles and runtimes. */
export interface Agent {
  id: AgentId;
  workspace: WorkspaceId;
  name: string;
  /** Prose identity. Pinned into every brief (stable prefix). Versioned like a note. */
  soul: { text: string; version: number };
  /** Roles this agent may play. */
  roles: RoleId[];
  /** Memory scopes it reads; it writes only through proposals. */
  memory: { read: Scope[]; pinnedBudgetBytes: number };
  budget?: Budget;
  paused: boolean;
}

/** HOW: a reusable template for one kind of work. Cheap context per role comes from here. */
export interface Role {
  id: RoleId;
  name: string; // "coder", "reviewer", "orchestrator", "scout", "consolidator"
  instructions: { text: string; version: number };
  runtime: RuntimeSpec;
  context: ContextRecipe;
  session: SessionPolicy;
  /** Agent tools exposed (subset of AgentToolName). Authority is still checked by `act`. */
  tools: AgentToolName[];
  /** Action classes this role may request through `act`, and the mandate strength each needs. */
  may: Partial<Record<ActionClass, MandateStrength | "attention">>;
  /** Dispositions a run of this role may end with. */
  dispositions: Disposition["kind"][];
}

export interface RuntimeSpec {
  /** Ordered preference; fallback on unavailability or quota (rollover changes runtime). */
  prefer: Array<{ runner: RunnerId | "local"; command: string[]; model?: string; cwd?: string }>;
}

/**
 * What a role sees. Compiled deterministically; sections in this order so the stable prefix
 * survives provider prompt caches: soul → role → pinned notes → task brief → delta.
 */
export interface ContextRecipe {
  version: number;
  budgetBytes: number;
  /** "compile": fresh brief (independent view). "fork": ACP session/fork from a source run (cheap, inherits reasoning). */
  inherit: "compile" | "fork";
  sections: ContextSection[];
}

export type ContextSection =
  | { kind: "notes"; scopes: Scope[]; pinnedOnly?: boolean }
  | { kind: "checkpoint" } // latest verified checkpoint of the task
  | { kind: "observations"; of: Array<"branch" | "pr" | "ci" | "issue"> } // fresh ground truth at compile time
  | { kind: "entries"; kinds: EntryKind[]; trust?: Trust[]; scope: Scope; last?: number }
  | { kind: "children"; states?: TaskState[] } // child task cards (orchestrators)
  | { kind: "attention" } // open questions waiting on me
  | { kind: "thread"; inlineMessages: number }; // the triggering thread, inline/spill

export interface SessionPolicy {
  /** Keep the ACP process warm between turns (prompt cache, runtime state). */
  keepWarmSeconds: number;
  /** External compaction: roll over before the agent's own compaction kicks in. */
  rollover: {
    atContextFraction: number; // e.g. 0.6, from ACP usage_update.used/size
    maxTurns?: number;
    onAgentCompaction: "rollover" | "record"; // when ACP compaction_update is observed anyway
  };
  /** Fresh session per scheduled run (ambient) vs resume the task's session (long work). */
  continuity: "fresh-per-run" | "resume";
}

export type Trigger =
  | { id: TriggerId; kind: "schedule"; cron: string; tz: string; misfire: "skip" | "runOnce"; overlap: "skip" | "coalesce" | "queue"; creates: TaskTemplate }
  | { id: TriggerId; kind: "event"; when: string /* CEL over Envelope `e` */; mode: "ignore" | "explicit" | "candidate"; creates?: TaskTemplate }
  | { id: TriggerId; kind: "check"; task: TaskId; at: Instant; reason: string } // self-scheduled follow-up (nextCheck)
  | { id: TriggerId; kind: "webhook"; secretRef: string; creates: TaskTemplate }; // URL is the credential; rotatable

export interface TaskTemplate {
  agent: AgentId;
  role: RoleId;
  goal: string;
}

export interface Budget {
  monthlyUsd: number;
  warnAt: number; // fraction, e.g. 0.8
  /** At 100 %: pause new runs; running ones finish their turn. */
}

// ───────────────────────────── work ─────────────────────────────

/** WHAT: a durable outcome. Survives any number of runs, sessions and runtimes. */
export interface Task {
  id: TaskId;
  workspace: WorkspaceId;
  agent: AgentId;
  role: RoleId;
  goal: string;
  parent?: TaskId;
  state: TaskState;
  mandate: Mandate;
  /** Threads whose new entries are delivered to this task (fan-out without the router). */
  subscriptions: ThreadKey[];
  /** Isolated workspace resource, Conductor-style: one task ↔ one branch/worktree. */
  worktree?: { repo: string; branch: string; path?: string };
  /** Latest verified checkpoint; the rollover/handoff state. */
  checkpoint?: EntryId;
  nextCheck?: Instant;
  createdBy: { trust: Trust; ref?: EntryId };
  createdAt: Instant;
}

export type TaskState =
  | "queued"
  | "running"
  | "waiting" // on an external event (CI, review); a subscription or nextCheck will wake it
  | "blocked" // on a person: an open Attention
  | "in_review"
  | "done"
  | "cancelled"
  | "failed";

export type MandateStrength = "explicit" | "inferred";
export interface Mandate {
  strength: MandateStrength;
  scope: string; // human-readable bound, e.g. "PR #42 only"
  grantedBy: EntryId; // the input or decision that authorized it
  policyVersion: string;
}

/** WHEN: one execution window of a task. Exactly one live run per task (lease). */
export interface Run {
  id: RunId;
  task: TaskId;
  session: SessionRef;
  reason: "start" | "input" | "schedule" | "check" | "recovery" | "rollover" | "runtime-switch";
  lease: { holder: string; fence: number; expiresAt: Instant };
  state: "starting" | "working" | "ended";
  brief?: BriefId; // what it started from (fresh/rebuild/rollover)
  disposition?: Disposition;
  usage?: { contextUsed: number; contextSize: number; costUsd?: number };
  startedAt: Instant;
  endedAt?: Instant;
}

/** Every run must end with exactly one of these. None → failed run → corrective wake → Attention. */
export type Disposition =
  | { kind: "done"; summary: string }
  | { kind: "quiet"; reason: string } // nothing worth saying; no feed item
  | { kind: "waiting"; on: ThreadKey[] | "check"; until?: Instant }
  | { kind: "blocked"; attention: AttentionId }
  | { kind: "in_review"; reviewer: AgentId | "owner"; artifact?: string }
  | { kind: "delegated"; children: TaskId[]; resumeWhen: "all-done" | "any-done" }
  | { kind: "handoff"; checkpoint: EntryId } // rollover or runtime switch; the task continues in a new run
  | { kind: "failed"; error: string; retryable: boolean };

/** WHERE: the runner-side ACP session. Replaceable; never the source of truth. */
export interface Session {
  ref: SessionRef;
  runner: RunnerId | "local";
  acpSessionId: string;
  runtime: { command: string[]; model?: string };
  capabilities: { load: boolean; resume: boolean; fork: boolean; usage: boolean; compaction: boolean };
  /** Last ledger seq delivered into this session. Each turn carries the delta since here. */
  cursor: Seq;
  origin: { kind: "new" } | { kind: "fork"; from: SessionRef } | { kind: "rebuild"; brief: BriefId };
  closedReason?: "rollover" | "idle" | "crash" | "task-ended" | "runtime-switch";
}

/** A message into a task. Tracked until consumed; never silently lost or blindly replayed. */
export interface Input {
  id: InputId; // client-supplied idempotency key (Conductor messageId, ACP v2 idempotencyKey)
  task: TaskId;
  text: string;
  delivery: "steer" | "followup" | "interrupt";
  source: { trust: Trust; kind: "ui" | "slack" | "github" | "agent" | "system"; url?: string; label?: string };
  state: "accepted" | "claimed" | "consumed" | "uncertain" | "dropped";
  claimedBy?: RunId;
}

// ───────────────────────────── context ─────────────────────────────

export type EntryKind =
  | "event" // normalized intake envelope (Slack/GitHub/webhook)
  | "input" // an Input reached a task
  | "output" // agent's final message of a turn (not tool chatter)
  | "report" // agent's structured progress claim
  | "decision" // router/owner decision (spawn, deliver, ignore, approve)
  | "observation" // obot-fetched ground truth (CI state, PR state, branch head)
  | "checkpoint" // handoff state, verified fields marked
  | "memory_proposal" // agent suggests a note change; never applied directly
  | "agent_compaction" // ACP compaction_update observed; untrusted summary, for audit
  | "consolidation" // a staged note rebuild was adopted / rejected
  | "disposition"; // how a run ended

/** Append-only. Never edited; redaction replaces `body` with a tombstone and keeps the hash. */
export interface Entry {
  id: EntryId;
  seq: Seq;
  workspace: WorkspaceId;
  kind: EntryKind;
  trust: Trust;
  scope: Scope;
  threads: ThreadKey[];
  /** Who produced it. Narrative casting: compiled for another agent as "[agent/role said]". */
  by: { agent?: AgentId; role?: RoleId; run?: RunId; source?: string };
  /** One-line digest (≤ 160 chars) for inline use; the body may be spilled. */
  digest: string;
  body: unknown;
  refs: EntryId[];
  /** Content that was recalled into a context and echoed back is marked so it is never re-saved. */
  recalled?: boolean;
  at: Instant;
  sha256: string;
}

/** Curated, versioned memory. Written only by consolidation or the owner. */
export interface Note {
  id: NoteId;
  path: string; // "conventions/testing", "decisions/store"
  scope: Scope;
  pinned: boolean; // in every brief within the agent's pinnedBudgetBytes; else reachable by recall
  version: number;
  text: string;
  /** Every claim cites where it came from. A note without citations is not adoptable. */
  cites: EntryId[];
  supersedes?: { note: NoteId; version: number };
  status: "active" | "superseded" | "expired" | "redacted";
  writtenBy: { trust: "owner" | "system"; consolidation?: EntryId };
  sha256: string;
}

/**
 * What a session actually sees. Reproducible: same (recipe@v, task, ledger seq, note versions,
 * observations snapshot) → same bytes → same id. Cached; previewable (Paperclip heartbeat-context).
 */
export interface Brief {
  id: BriefId;
  task: TaskId;
  role: RoleId;
  recipe: { role: RoleId; version: number };
  inputs: { seq: Seq; notes: Array<{ id: NoteId; version: number }>; observationsAt: Instant };
  sections: Array<{ kind: ContextSection["kind"]; bytes: number; included: EntryId[] | NoteId[]; spilled: string[] }>;
  bytes: number;
  text: string;
}

/** Handoff state for a task. Agent fields are claims; artifact fields are observations. */
export interface Checkpoint {
  goal: string;
  plan: Array<{ step: string; status: "done" | "doing" | "todo" | "dropped" }>;
  decisions: Array<{ text: string; ref?: EntryId }>;
  deadEnds: string[]; // what was tried and failed: never retried after handoff
  openQuestions: string[];
  next: string;
  artifacts: { branch?: string; head?: string; pr?: number; ci?: "pending" | "passing" | "failing" }; // observed
  verification: Array<{ claim: string; result: "confirmed" | "contradicted" | "unverifiable"; observation?: EntryId }>;
}

// ───────────────────────────── people ─────────────────────────────

/** One concrete question. The ambient feed's action lane ("Needs you"). */
export interface Attention {
  id: AttentionId;
  task: TaskId;
  question: string;
  options?: string[];
  links: Array<{ label: string; url: string }>;
  state: "open" | "answered" | "withdrawn";
  answer?: { text: string; by: "owner"; input: InputId }; // the answer becomes an owner-trust Input
}

export type ActionClass = "read" | "comment" | "post" | "push" | "open_pr" | "merge" | "deploy" | "spend";

// ───────────────────────────── control API (REST + SSE) ─────────────────────────────

export interface Page<T> {
  data: T[];
  cursor?: string;
  hasMore: boolean;
}
export interface ApiError {
  code: string;
  userMessage: string;
  detail?: unknown;
}

/** Path → contract. All writes accept `Idempotency-Key`; all lists paginate with `cursor`. */
export interface ControlApi {
  "GET /v0/workspaces": { res: Page<Workspace> };
  "GET /v0/agents": { query: { workspace?: WorkspaceId }; res: Page<Agent> };
  "PUT /v0/agents/{id}": { body: Omit<Agent, "id">; res: Agent };
  "GET /v0/roles": { res: Page<Role> };
  "PUT /v0/roles/{id}": { body: Omit<Role, "id">; res: Role };
  "GET /v0/triggers": { res: Page<Trigger> };
  "PUT /v0/triggers/{id}": { body: Trigger; res: Trigger };
  "POST /v0/webhooks/{triggerId}/rotate-secret": { res: { url: string } };

  "POST /v0/tasks": { body: TaskTemplate & { parent?: TaskId; input?: string; worktree?: Task["worktree"] }; res: Task };
  "GET /v0/tasks": { query: { workspace?: WorkspaceId; state?: TaskState; agent?: AgentId; parent?: TaskId }; res: Page<Task> };
  "GET /v0/tasks/{id}": { res: Task & { runs: Run[]; children: TaskId[] } };
  "POST /v0/tasks/{id}/inputs": { body: Pick<Input, "id" | "text" | "delivery" | "source">; res: Input };
  "POST /v0/tasks/{id}/cancel": { body: { reason: string }; res: Task };
  "POST /v0/tasks/{id}/rollover": { body: { runtime?: RuntimeSpec["prefer"][number] }; res: Run }; // manual external compaction / provider switch
  "GET /v0/tasks/{id}/brief": { query: { role?: RoleId }; res: Brief }; // preview exactly what the next session would see
  "GET /v0/runs/{id}": { res: Run };
  "GET /v0/runs/{id}/transcript": { res: Page<{ seq: number; update: unknown }> }; // raw ACP updates, drill-down only

  "GET /v0/entries": { query: { workspace: WorkspaceId; after?: Seq; kinds?: EntryKind[]; thread?: ThreadKey; task?: TaskId }; res: Page<Entry> };
  "POST /v0/entries:query": { body: { sql: string }; res: { columns: string[]; rows: unknown[][] } }; // read-only SQL over ledger views (Conductor /v0/sql)
  "GET /v0/notes": { query: { scope?: string; path?: string }; res: Page<Note> };
  "PUT /v0/notes/{id}": { body: Pick<Note, "path" | "scope" | "pinned" | "text"> & { ifSha256?: string }; res: Note }; // owner edit
  "POST /v0/consolidations": { body: { scope: Scope }; res: { run: RunId } }; // dream now

  "GET /v0/attention": { query: { state?: Attention["state"] }; res: Page<Attention> };
  "POST /v0/attention/{id}/answer": { body: { text: string; inputId: InputId }; res: Attention };

  "POST /v0/events": { body: Envelope; res: { entry: EntryId; disposition: string } }; // generic intake (Idempotency-Key = envelope.id)
  "GET /v0/feed": { query: { after?: Seq }; res: Page<FeedItem> };
  "GET /v0/stream": { res: ServerEvent }; // SSE
}

export interface Envelope {
  id: string;
  source: string;
  kind: string;
  where: string;
  actor: { id: string; isBot: boolean; isSelf: boolean };
  addressed: boolean;
  text: string;
  ts: number;
  threads: ThreadKey[];
}

/** Human projection of entries; `quiet` dispositions and tool chatter never appear. */
export interface FeedItem {
  seq: Seq;
  agent: AgentId;
  task?: TaskId;
  kind: "said" | "asked" | "done" | "failed" | "decided";
  text: string; // ≤ 100 words
  attention?: AttentionId;
  openSession?: { run: RunId }; // drill-down only
}

export type ServerEvent =
  | { type: "entry"; entry: Entry }
  | { type: "task"; task: Task }
  | { type: "run"; run: Run }
  | { type: "attention"; attention: Attention }
  | { type: "feed"; item: FeedItem };

// ───────────────────────────── agent API (MCP tools, scoped to one run) ─────────────────────────────

/**
 * Injected as an MCP server in ACP session/new|load|fork. The bearer token is bound to
 * (run, fence): a stale run's calls are rejected. Same verbs ship as an `obot` CLI + skill.
 */
export interface AgentTools {
  /** End the turn's contribution with a disposition (required once per run). */
  report: { in: { disposition: Disposition; summary: string }; out: { ok: true } };
  /**
   * Write the handoff state, when obot asks (rollover) or when the agent wants to. `assert` is
   * what the agent believes about artifacts; obot verifies it against observations.
   */
  checkpoint: {
    in: Omit<Checkpoint, "artifacts" | "verification"> & { assert?: Checkpoint["artifacts"] };
    out: { entry: EntryId; verification: Checkpoint["verification"] };
  };
  /** Suggest a memory change. Applied only by consolidation, which must cite entries. */
  propose_memory: { in: { path: string; text: string; scope: Scope; why: string; cites?: EntryId[] }; out: { entry: EntryId } };
  /** Chain of recall: search notes/entries; results are digests + ids, marked `recalled`. */
  recall: { in: { query: string; kinds?: EntryKind[]; limit?: number }; out: Array<{ id: EntryId | NoteId; digest: string; trust: Trust }> };
  open: { in: { id: EntryId | NoteId | BriefId; page?: number }; out: { text: string; refs: string[]; nextPage?: number } };
  /** Orchestration. */
  spawn_task: { in: TaskTemplate & { worktree?: Task["worktree"] }; out: { task: TaskId } };
  send_input: { in: { task: TaskId; text: string; delivery: Input["delivery"]; id: InputId }; out: { input: InputId } };
  subscribe: { in: { thread: ThreadKey }; out: { ok: true } };
  unsubscribe: { in: { thread: ThreadKey }; out: { ok: true } };
  schedule_check: { in: { at: Instant; reason: string }; out: { trigger: TriggerId } };
  /** One concrete question for the owner. Pending until answered or withdrawn. */
  ask: { in: { question: string; options?: string[] }; out: { attention: AttentionId } };
  /** Brokered side effect. obot holds credentials; idempotent per key; uncertain → Attention, never auto-retried. */
  act: { in: { class: ActionClass; target: string; payload: unknown; idempotencyKey: string }; out: { status: "done" | "denied" | "needs_attention"; ref?: string } };
}
export type AgentToolName = keyof AgentTools;

// ───────────────────────────── runner port (ACP subset) ─────────────────────────────

/** What obot needs from anything that hosts ACP agents: local stdio, a remote runner, Paseo. */
export interface Runner {
  open(spec: RuntimeSpec["prefer"][number], env: Record<string, string>): Promise<RunnerConnection>;
}
export interface RunnerConnection {
  capabilities: Session["capabilities"];
  newSession(req: { cwd: string; systemPrompt?: string; mcpServers: unknown[] }): Promise<string>;
  loadSession(req: { sessionId: string; cwd: string; systemPrompt?: string; mcpServers: unknown[] }): Promise<void>;
  forkSession?(req: { sessionId: string; cwd: string; systemPrompt?: string; mcpServers: unknown[] }): Promise<string>;
  prompt(req: { sessionId: string; text: string; idempotencyKey: string }): Promise<{ stopReason: string; text: string }>;
  cancel(sessionId: string): Promise<void>;
  /** usage_update, compaction_update, and every other session/update. */
  onUpdate(cb: (u: { sessionId: string; kind: string; usage?: { used: number; size: number }; compaction?: { id: string; status: string; summary?: string } }) => void): void;
  exited: Promise<number | null>;
  close(): Promise<void>;
}
