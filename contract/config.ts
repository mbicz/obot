import type { ActionClass } from "./authority";
import type { EntryKind } from "./context";
import type { Card } from "./people";
import type {
  AgentId,
  Cel,
  Duration,
  Instant,
  KnowledgeId,
  PluginId,
  PolicyId,
  RevisionId,
  RoleId,
  RunnerId,
  Scope,
  SkillId,
  SourceId,
  SubscriptionId,
  TemplateId,
  VersionedText,
  ViewId,
  WorkspaceId,
} from "./primitives";
import type { CompletionContract, Disposition, TaskState } from "./work";

/** @req IDN-6 */
export interface Workspace {
  id: WorkspaceId;
  name: string;
  kind: "personal" | "project" | "app";
  repos: string[];
  /** The agent that owns the conversation with the owner, routes and dispatches. @req IDN-3 */
  coordinator: AgentId;
  budget?: Budget;
  /** Concurrent live runs across the workspace. @req EXE-6 */
  maxConcurrentRuns: number;
  /** Router decision-model configuration. @req RTE-6 */
  router: RouterConfig;
  archivedAt?: Instant;
}

/** Saved home-screen view for app workspaces: a filtered feed rendered as cards. @req IDN-6 HUM-7 */
export interface View {
  id: ViewId;
  workspace: WorkspaceId;
  title: string;
  /** CEL over FeedItem `f`. */
  filter: Cel;
  layout: "feed" | "board" | "table";
  pinnedCards?: Card[];
}

/**
 * WHO: identity that persists across tasks, roles and runtimes.
 * @req IDN-1 IDN-4 AUT-6
 */
export interface Agent {
  id: AgentId;
  workspace: WorkspaceId;
  name: string;
  /** Pinned into every brief (stable prefix). */
  soul: VersionedText;
  roles: RoleId[];
  memory: { read: Scope[]; pinnedBudgetBytes: number };
  /** Own identities per external plugin; never shared with another agent. @req AUT-6 */
  identities: Array<{ plugin: string; handle: string; credential: string }>;
  /**
   * The agent that owns this one. Omitted for the primary agent and for top-level
   * siblings; set for a child. The tree is derived from this field. @req IDN-1
   */
  parent?: AgentId;
  /** Skill bundles injected into every session of this agent. @req CTX-10 */
  skills: SkillId[];
  /** MCP servers and tools injected into every session of this agent. @req EXE-1 */
  plugins: PluginRef[];
  /** Explicit event subscriptions. Configuration, not prompt convention: the ambient loop evaluates these before any model routing. @req TRG-2 TRG-3 AUT-8 */
  subscriptions: AgentSubscription[];
  /** Participation in the workspace chat room. @req IDN-1 HUM-2 */
  chat: AgentChatConfig;
  activeHours?: ActiveHours;
  budget?: Budget;
  state: "active" | "paused" | "archived";
}

/**
 * A capability injected into an agent's sessions. `mcp` is a server the runtime
 * starts or connects to; `tool` is a named tool already present in the runtime.
 * The manifest API is the protocol; the runtime adapter consumes it. @req EXE-1
 */
export interface PluginRef {
  id: PluginId;
  name: string;
  kind: "mcp" | "tool";
  /** stdio command for an MCP server, e.g. `["npx", "-y", "@modelcontextprotocol/server-github"]`. */
  command?: string[];
  /** HTTP MCP endpoint. */
  url?: string;
  /** Environment variables passed to the server; secret values are references, never literals. */
  env?: Record<string, string>;
  enabled: boolean;
}

/**
 * The protocol object for one bot's injected capabilities and event bindings.
 * `subscriptions` is the source of truth; `handler` on each subscription says
 * whether the subscribed agent or the workspace coordinator handles the event.
 * @req IDN-1 TRG-2 AUT-8
 */
export interface AgentManifest {
  agent: AgentId;
  parent?: AgentId;
  skills: SkillId[];
  plugins: PluginRef[];
  subscriptions: AgentSubscription[];
}

/**
 * WHAT WAKES ONE AGENT. A subscription is the agent's own declaration of interest in a
 * normalized event stream, stored on the agent and evaluated deterministically. `when` is
 * authoritative; `kinds` is only a human label for the UI.
 *
 * Precedence in intake: enabled agent subscriptions, then explicit event triggers, then
 * addressed agents, then the decision router. A subscription never authorizes an event;
 * source allowlists still decide who may originate work. @req TRG-2 TRG-3 TRG-6 AUT-8
 */
export interface AgentSubscription {
  id: SubscriptionId;
  /** CEL over the normalized envelope (`e`). An empty expression matches every event from `source`. */
  when: Cel;
  /** `start` runs a task now; `queue` creates a durable queued task; `observe` records context only. */
  mode: "start" | "queue" | "observe";
  /** Who handles a match: the subscribed agent (`self`) or the workspace coordinator. @req TRG-2 */
  handler: "self" | "orchestrator";
  /** Restrict to one source. Omit to accept every source the agent can see. */
  source?: SourceId;
  /** Role to execute as. Defaults to the agent's first role or `role_worker`. */
  role?: RoleId;
  /** Goal template. `${text}`, `${kind}` and `${where}` are substituted. Defaults to the event text. */
  goal?: string;
  /** Advisory labels such as `github.pull_request`; `when` decides. */
  kinds?: string[];
  enabled: boolean;
}

/**
 * HOW AN AGENT TAKES PART IN THE SHARED ROOM. `@handle` routing is explicit; `autoJoin`
 * lets a coordinator pick up an agent-to-agent thread without being mentioned; `capacity`
 * bounds concurrent chat turns, and `spawnOnCapacity` clones the agent instead of dropping
 * the turn. @req IDN-1 HUM-2 HUM-4
 */
export interface AgentChatConfig {
  /** Lowercase handles usable as `@handle`; always includes the slug of the agent name. */
  handles: string[];
  /** Speak without being mentioned when another agent has just spoken. */
  autoJoin: boolean;
  /** Concurrent chat turns before the agent is at capacity. */
  capacity: number;
  /** Clone this agent for a turn that exceeds capacity. */
  spawnOnCapacity: boolean;
}

/** @req TRG-10 */
export interface ActiveHours {
  tz: string;
  /** e.g. `["MON-FRI 08:00-19:00"]`. Outside them only `urgent` notifications are delivered. */
  windows: string[];
}

/**
 * HOW: a reusable way of working. Cheap context per role comes from its recipe.
 * @req IDN-2
 */
export interface Role {
  id: RoleId;
  name: string;
  instructions: VersionedText;
  runtime: RuntimeSpec;
  context: ContextRecipe;
  session: SessionPolicy;
  skills: SkillId[];
  knowledge: KnowledgeId[];
  /** Agent tools exposed to sessions of this role. */
  tools: string[];
  /** Minimum mandate strength per action class, or `attention` to always ask. @req AUT-1 */
  may: Partial<Record<ActionClass, "inferred" | "explicit" | "attention">>;
  dispositions: Disposition["kind"][];
  /** Coordinator roles may not hold execution tools (`act` with write classes, shell). @req IDN-3 */
  executes: boolean;
}

/** Ordered runtime preference; rollover moves along it on quota, outage or cost. @req EXE-1 EXE-3 */
export interface RuntimeSpec {
  prefer: RuntimeChoice[];
  /** Switch to the next runtime when the current one reports quota or errors this many times in a row. */
  fallbackAfterErrors: number;
}

export type RuntimeChoice =
  | { kind: "acp"; runner: RunnerId | "local"; command: string[]; model?: string; env?: Record<string, string> }
  /** A chat-completions model wrapped by obot's ACP adapter (MCP tools still available). */
  | { kind: "completion"; runner: RunnerId | "local"; endpoint: string; model: string; credential: string }
  /**
   * A CLI agent invoked through an argv-only template, never a shell. Prompt delivery is
   * stdin, an appended argument, or a temp file; the session locator is parsed from output
   * and reused by a later resume shell-out.
   */
  | {
      kind: "cli";
      runner: RunnerId | "local";
      command: string[];
      model?: string;
      env?: Record<string, string>;
      prompt?: "stdin" | "arg" | "file";
      /** Resume argv template. `{session}` is substituted with the persisted locator. */
      resume?: string[];
      /** Regex (first capture group) that finds the session locator in stdout/stderr. */
      sessionPattern?: string;
      timeoutMs?: number;
    };

/**
 * What a role sees. Compiled deterministically, sections in volatility order:
 * soul → role → pinned notes → task → checkpoint → observations → entries.
 * @req CTX-4
 */
export interface ContextRecipe {
  version: number;
  budgetBytes: number;
  /** `fork`: ACP session/fork from the source run (cheap, inherits reasoning). `compile`: fresh brief. */
  inherit: "compile" | "fork";
  sections: ContextSection[];
}

export type ContextSection =
  | { kind: "notes"; scopes: Scope[]; pinnedOnly?: boolean }
  | { kind: "checkpoint" }
  | { kind: "observations"; of: Array<"branch" | "pr" | "ci" | "issue" | "review"> }
  | { kind: "entries"; kinds: EntryKind[]; trust?: Array<"owner" | "observed" | "system" | "agent" | "untrusted">; scope: Scope; last?: number }
  | { kind: "children"; states?: TaskState[] }
  | { kind: "attention" }
  | { kind: "thread"; inlineMessages: number }
  | { kind: "skills" }
  | { kind: "knowledge" };

/** @req CTX-6 EXE-6 */
export interface SessionPolicy {
  keepWarmSeconds: number;
  rollover: {
    /** From ACP usage_update used/size. */
    atContextFraction: number;
    maxTurns?: number;
    onAgentCompaction: "rollover" | "record";
  };
  /** Ambient roles start fresh per scheduled run; long work resumes its session. */
  continuity: "fresh-per-run" | "resume";
  /** Corrective wake count before Attention when a run ends without a disposition. @req WRK-3 */
  correctiveWakes: number;
  maxAttempts: number;
  /** Mark a working run stuck after this long without a session/update. @req EXE-5 */
  stuckAfter: Duration;
}

/** @req CTX-10 */
export interface Skill {
  id: SkillId;
  name: string;
  description: string;
  /** SKILL.md and files, content-addressed. */
  bundle: { sha256: string; files: string[] };
  version: number;
  state: "active" | "archived";
  source?: { repo: string; path: string; ref: string };
}

/** One commit in a skill source's history. @req CTX-10 */
export interface SkillCommit {
  commit: string;
  at: Instant;
  subject: string;
}

/** A commit with the files it changed and a capped unified diff. @req CTX-10 */
export interface SkillCommitView extends SkillCommit {
  author: string;
  /** Whether the commit is reachable from the source's HEAD. */
  current: boolean;
  /** Bundle ids the commit touches. */
  skills: SkillId[];
  files: Array<{ path: string; status: "added" | "modified" | "deleted" | "renamed"; from?: string }>;
  /** Unified diff, truncated at 64 KiB. */
  diff: string;
  truncated: boolean;
}

/** Read-only material reachable by reference. @req CTX-11 */
export interface Knowledge {
  id: KnowledgeId;
  name: string;
  kind: "repo" | "url" | "file" | "notes-scope";
  ref: string;
  scope: Scope;
}

/**
 * Reusable task or task tree, including approval gates and completion contracts.
 * @req WRK-7 WRK-8
 */
export interface Template {
  id: TemplateId;
  name: string;
  steps: TemplateStep[];
}

export type TemplateStep =
  | { id: string; kind: "task"; agent: AgentId; role: RoleId; goal: string; after?: string[]; contract?: CompletionContract[] }
  | { id: string; kind: "approval"; question: string; options?: string[]; after?: string[] };

/**
 * Prose policy judged by the router. `observe` logs "would act"; promotion to `auto` is explicit.
 * @req TRG-6 TRG-7
 */
export interface Policy {
  id: PolicyId;
  workspace: WorkspaceId;
  text: string;
  mode: "off" | "observe" | "auto";
  /** What an accept starts. `silent` tasks report only when they have a result. */
  action: { agent: AgentId; role: RoleId; visibility: "normal" | "silent" };
  stats: { wouldAct: number; labeled: number; agreed: number };
  version: number;
}

/** @req RTE-6 RTE-5 */
export interface RouterConfig {
  decision: { provider: "litellm-decisions" | "typesafe-systemone" | "chat"; endpoint: string; model: string; credential: string };
  escalation: { endpoint: string; model: string; credential: string };
  /** Below this confidence the decision escalates; below `askBelow` it asks the owner. */
  thresholds: { escalateBelow: number; askBelow: number };
  batch: { maxEvents: number; maxWait: Duration };
}

/** @req OPS-1 */
export interface Budget {
  monthly: { amount: number; currency: string };
  warnAt: number;
  /** At 100 %: no new runs; live runs finish their turn. */
  onExhausted: "pause" | "notify";
}

/** @req HUM-6 */
export interface NotificationPrefs {
  channels: Array<{ plugin: string; target: string; minUrgency: "info" | "action" | "urgent" }>;
  digest?: { cron: string; tz: string };
  quietHours?: ActiveHours;
}

/** Git-backed configuration revision. @req OPS-3 */
export interface ConfigRevision {
  id: RevisionId;
  repo: string;
  commit: string;
  state: "active" | "failed" | "superseded";
  errors: Array<{ file: string; path: string; message: string }>;
  activatedAt?: Instant;
}
