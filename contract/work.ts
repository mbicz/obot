import type { ActionClass } from "./authority";
import type { AgentId, AttentionId, BriefId, Cost, EntryId, InputId, Instant, RoleId, RunId, RunnerId, SessionRef, TaskId, TemplateId, ThreadKey, TriggerId, WorkspaceId } from "./primitives";

/**
 * WHAT: a durable outcome. Survives any number of runs, sessions and runtimes.
 * @req WRK-1 WRK-5 WRK-6 WRK-10 AUT-1
 */
export interface Task {
  id: TaskId;
  workspace: WorkspaceId;
  agent: AgentId;
  role: RoleId;
  goal: string;
  parent?: TaskId;
  template?: { id: TemplateId; step: string };
  state: TaskState;
  priority: "low" | "normal" | "high" | "urgent";
  /** `silent` tasks produce no feed items until a `done` disposition with a result. @req WRK-10 TRG-7 */
  visibility: "normal" | "silent";
  mandate: Mandate;
  subscriptions: ThreadKey[];
  /** Isolated workspace resource: one task ↔ one branch. @req WRK-5 */
  worktree?: Worktree;
  env?: Record<string, string>;
  /** A `done` disposition must satisfy all of these, checked against observations. @req WRK-6 */
  contracts: CompletionContract[];
  checkpoint?: EntryId;
  nextCheck?: { trigger: TriggerId; at: Instant };
  /** Owner-facing follow state. @req HUM-5 */
  followed: boolean;
  /** Whether the last run consumed untrusted content (egress auto-allow suspended). @req AUT-5 */
  tainted: boolean;
  usage: { cost: Cost; runs: number };
  createdBy: { trust: "owner" | "system" | "agent"; entry?: EntryId };
  createdAt: Instant;
  updatedAt: Instant;
}

export type TaskState =
  | "queued"
  | "running"
  | "waiting"
  | "blocked"
  | "in_review"
  | "paused"
  | "done"
  | "cancelled"
  | "failed";

/** @req AUT-1 */
export interface Mandate {
  strength: "explicit" | "inferred";
  /** Human-readable bound, e.g. "PR #42 only". */
  scope: string;
  grantedBy: EntryId;
  policyVersion: string;
}

/** @req WRK-5 */
export interface Worktree {
  repo: string;
  branch: string;
  base: string;
  runner: RunnerId | "local";
  path?: string;
}

/** @req WRK-6 */
export type CompletionContract =
  | { kind: "ci-green"; checks?: string[] }
  | { kind: "pr-approved"; minApprovals: number }
  | { kind: "pr-merged" }
  | { kind: "owner-ack" };

/**
 * WHEN: one leased execution window of a task.
 * @req WRK-3 WRK-4 EXE-4 EXE-5
 */
export interface Run {
  id: RunId;
  task: TaskId;
  session: SessionRef;
  reason: "start" | "input" | "schedule" | "check" | "event" | "recovery" | "rollover" | "runtime-switch" | "corrective";
  /** Exclusive claim. Agent-tool and runner calls carry `fence`; a stale fence gets `fence_stale`. @req WRK-4 */
  lease: { holder: string; fence: number; expiresAt: Instant };
  state: "starting" | "working" | "idle" | "stuck" | "ended";
  brief?: BriefId;
  disposition?: Disposition;
  attempt: number;
  usage?: { contextUsed: number; contextSize: number; cost?: Cost };
  lastActivityAt?: Instant;
  /** Inputs claimed by this run. */
  inputs: InputId[];
  startedAt: Instant;
  endedAt?: Instant;
}

/**
 * Every run ends with exactly one. None → corrective wake → Attention.
 * @req WRK-3 WRK-2 CTX-6
 */
export type Disposition =
  | { kind: "done"; summary: string; result?: string }
  | { kind: "quiet"; reason: string }
  | { kind: "waiting"; on: ThreadKey[] | "check"; until?: Instant }
  | { kind: "blocked"; attention: AttentionId }
  | { kind: "in_review"; reviewer: AgentId | "owner"; artifact?: string }
  | { kind: "delegated"; children: TaskId[]; resumeWhen: "all-done" | "any-done" }
  | { kind: "handoff"; checkpoint: EntryId; reason: "context" | "agent-compaction" | "max-turns" | "manual" | "runtime-switch" | "recovery" }
  | { kind: "failed"; error: string; retryable: boolean };

/**
 * WHERE: a runner-side ACP session. Replaceable; never the source of truth.
 * @req EXE-1 EXE-2 CTX-5 EXE-7
 */
export interface Session {
  ref: SessionRef;
  task: TaskId;
  runner: RunnerId | "local";
  acpSessionId: string;
  runtime: { kind: "acp" | "completion"; command?: string[]; model?: string };
  capabilities: { load: boolean; resume: boolean; fork: boolean; usage: boolean; compaction: boolean };
  /** Last ledger seq delivered into this session. @req CTX-5 */
  cursor: number;
  origin: { kind: "new" } | { kind: "fork"; from: SessionRef } | { kind: "rebuild"; brief: BriefId };
  warmUntil?: Instant;
  closedReason?: "rollover" | "idle" | "crash" | "task-ended" | "runtime-switch";
}

/**
 * A message into a task, tracked until consumed. Uncertain inputs are re-delivered once inside
 * a recovery note, never replayed blindly.
 * @req WRK-9 EXE-4 API-2
 */
export interface Input {
  /** Client-supplied idempotency key. */
  id: InputId;
  task: TaskId;
  text: string;
  delivery: "steer" | "followup" | "interrupt" | "collect";
  source: { trust: "owner" | "system" | "agent" | "untrusted"; kind: "ui" | "chat" | "slack" | "github" | "linear" | "email" | "agent" | "system"; url?: string; label?: string };
  state: "queued" | "claimed" | "consumed" | "uncertain" | "cancelled";
  /** Order within the task's queue; reorderable while queued. */
  position: number;
  claimedBy?: RunId;
  redelivered: boolean;
  createdAt: Instant;
}

/** Permission request raised by an agent through ACP, answered by grants or the owner. @req EXE-8 */
export interface PermissionRequest {
  run: RunId;
  tool: string;
  class: ActionClass;
  options: string[];
  resolution: { kind: "grant"; grant: string } | { kind: "policy"; rule: string } | { kind: "attention"; attention: AttentionId };
}
