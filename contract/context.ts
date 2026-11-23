import type { AgentId, BriefId, ConsolidationId, EntryId, Instant, NoteId, RoomId, RoleId, RunId, Scope, Seq, TaskId, ThreadKey, Trust, WorkspaceId } from "./primitives";

/** @req CTX-1 */
export type EntryKind =
  | "event"
  | "input"
  | "output"
  | "report"
  | "decision"
  | "observation"
  | "checkpoint"
  | "memory_proposal"
  | "agent_compaction"
  | "consolidation"
  | "disposition"
  | "action"
  | "grant"
  | "attention"
  | "config";

/**
 * Append-only ledger record. Never edited; redaction replaces `body` and `digest` with a
 * tombstone and keeps `sha256`.
 * @req CTX-1 CTX-8 CTX-9 AUT-7
 */
export interface Entry {
  id: EntryId;
  seq: Seq;
  workspace: WorkspaceId;
  /** Chat room this entry belongs to, when it is a room message. @req HUM-3 */
  room?: RoomId;
  kind: EntryKind;
  trust: Trust;
  scope: Scope;
  threads: ThreadKey[];
  by: { agent?: AgentId; role?: RoleId; run?: RunId; source?: string };
  /** ≤ 160 chars, for inline use. */
  digest: string;
  body: unknown;
  refs: EntryId[];
  /** Echo of recalled content: never citable alone, never re-saved. @req CTX-8 */
  recalled: boolean;
  redacted?: { at: Instant; reason: string };
  at: Instant;
  sha256: string;
}

/**
 * Curated memory. Written only by consolidation or the owner.
 * @req CTX-2 CTX-3
 */
export interface Note {
  id: NoteId;
  workspace: WorkspaceId;
  path: string;
  scope: Scope;
  pinned: boolean;
  version: number;
  text: string;
  cites: EntryId[];
  status: "active" | "superseded" | "retired" | "redacted";
  writtenBy: { kind: "owner" } | { kind: "consolidation"; consolidation: ConsolidationId };
  sha256: string;
  updatedAt: Instant;
}

/**
 * Staged memory rebuild. Adoption requires: citations with grounding trust (owner, observed,
 * system), no recalled-only support, unchanged live digest, drop reasons; omissions carry forward.
 * @req CTX-3
 */
export interface Consolidation {
  id: ConsolidationId;
  scope: Scope;
  baseDigest: string;
  window: { fromSeq: Seq; toSeq: Seq };
  state: "running" | "staged" | "adopted" | "rejected" | "stale";
  upserts: Array<{ note?: NoteId; path: string; scope: Scope; pinned: boolean; text: string; cites: EntryId[] }>;
  drops: Array<{ note: NoteId; reason: "contradicted" | "transient" | "expired" | "secret" }>;
  /** Rule violations found by obot; non-empty blocks adoption. */
  violations: string[];
  trigger: "schedule" | "rollover" | "agent-compaction" | "manual";
}

/**
 * The context a session starts from. Reproducible from durable state alone:
 * same (recipe@v, task, ledger seq, note versions, observations) → same bytes → same id.
 * @req CTX-4
 */
export interface Brief {
  id: BriefId;
  task: TaskId;
  role: RoleId;
  recipe: { role: RoleId; version: number };
  inputs: { seq: Seq; notes: Array<{ id: NoteId; version: number }>; observationsAt: Instant; soulVersion: number; instructionsVersion: number };
  sections: Array<{ kind: string; bytes: number; included: string[]; spilled: string[] }>;
  bytes: number;
  text: string;
}

/**
 * Handoff state. Agent fields are claims; artifacts come only from observations.
 * @req CTX-6
 */
export interface Checkpoint {
  goal: string;
  plan: Array<{ step: string; status: "done" | "doing" | "todo" | "dropped" }>;
  decisions: Array<{ text: string; ref?: EntryId }>;
  deadEnds: string[];
  openQuestions: string[];
  next: string;
  artifacts: { branch?: string; head?: string; pr?: number; ci?: "pending" | "passing" | "failing" };
  verification: Array<{ claim: string; result: "confirmed" | "contradicted" | "unverifiable"; observation?: EntryId }>;
}

/** A recall hit: digest + id, chain-of-recall style. @req CTX-7 */
export interface RecallHit {
  id: EntryId | NoteId;
  kind: EntryKind | "note";
  digest: string;
  trust: Trust | "curated";
  at: Instant;
  score: number;
}
