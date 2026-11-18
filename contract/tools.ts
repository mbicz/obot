import type { ActionClass } from "./authority";
import type { Checkpoint, EntryKind, RecallHit } from "./context";
import type { OperationKey } from "./api";
import type { Card } from "./people";
import type { Disposition, Input, Task, TaskState, Worktree } from "./work";
import type { ActionId, AgentId, AttentionId, BriefId, DeliveryId, EntryId, Instant, InputId, NoteId, RoleId, Scope, TaskId, ThreadKey, TriggerId } from "./primitives";

/**
 * Agent API: MCP tools injected into every session (ACP `session/new|load|fork.mcpServers`).
 * The bearer token is bound to (run, fence): calls from a stale run fail with `fence_stale`.
 * The same verbs ship as an `obot` CLI + SKILL.md for runtimes that drop MCP in ACP mode.
 * Each tool's `in` and `out` generate the MCP JSON schemas.
 */
export interface AgentTools {
  /** End this run's contribution with exactly one disposition. Required once per run. @req WRK-3 WRK-2 WRK-6 */
  report: { in: { disposition: Disposition; summary: string }; out: { accepted: boolean; contractFailures?: string[] } };
  /** Write handoff state; `assert` is verified against observations. @req CTX-6 */
  checkpoint: { in: Omit<Checkpoint, "artifacts" | "verification"> & { assert?: Checkpoint["artifacts"] }; out: { entry: EntryId; verification: Checkpoint["verification"] } };
  /** Suggest a memory change; applied only by consolidation, which must cite entries. @req CTX-3 */
  propose_memory: { in: { path: string; text: string; scope: Scope; why: string; cites?: EntryId[] }; out: { entry: EntryId } };
  /** Search notes and history; results are digests + ids, marked `recalled` if echoed. @req CTX-7 CTX-8 */
  recall: { in: { query: string; kinds?: Array<EntryKind | "note">; limit?: number }; out: RecallHit[] };
  /** Expand one id (entry, note, brief, spilled handle), paged. @req CTX-7 CTX-4 */
  open: { in: { id: EntryId | NoteId | BriefId; page?: number }; out: { text: string; refs: string[]; nextPage?: number } };
  /** Start a child task (inherits this task's mandate, narrowed to `scope`). @req WRK-2 WRK-5 WRK-10 */
  spawn_task: { in: { agent: AgentId; role: RoleId; goal: string; scope: string; worktree?: Omit<Worktree, "path">; visibility?: Task["visibility"] }; out: { task: TaskId } };
  /** Read child or sibling task state by reference. @req WRK-2 */
  get_tasks: { in: { ids?: TaskId[]; parent?: TaskId; states?: TaskState[] }; out: Array<Pick<Task, "id" | "agent" | "role" | "goal" | "state"> & { lastDisposition?: Disposition }> };
  /** Steer or queue a message into another task this task owns. @req WRK-2 WRK-9 */
  send_input: { in: { task: TaskId; text: string; delivery: Input["delivery"]; id: InputId }; out: { input: InputId } };
  /** Route a thread's future entries to this task. @req RTE-2 */
  subscribe: { in: { thread: ThreadKey }; out: { subscribed: true } };
  /** Stop routing a thread to this task (not its home thread or a source-pinned one). @req RTE-2 */
  unsubscribe: { in: { thread: ThreadKey }; out: { unsubscribed: true } };
  /** Hand an out-of-scope event back to the router. @req RTE-2 RTE-3 */
  handback: { in: { entry: EntryId; reason: string }; out: { accepted: true } };
  /** Wake this task at a time, or earlier on a thread entry. @req TRG-4 */
  schedule_check: { in: { at: Instant; reason: string; wakeOn?: ThreadKey[] }; out: { trigger: TriggerId } };
  /** Standing intent: remind when matching events happen. @req TRG-5 */
  create_intent: { in: { keywords: string[]; remind: string; fireBudget?: number; expires?: Instant }; out: { trigger: TriggerId } };
  /** One concrete question for the owner; pending until answered or withdrawn. @req HUM-2 */
  ask: { in: { question: string; options?: string[]; urgency?: "info" | "action" | "urgent" }; out: { attention: AttentionId } };
  /** Say something in the feed (≤ 100 words, optional cards). Coordinator and followed tasks only. @req HUM-1 HUM-7 */
  say: { in: { text: string; cards?: Card[]; urgency?: "info" | "action" | "urgent" }; out: { entry: EntryId } };
  /** Reply in an originating thread via the outbox (style rules applied). @req HUM-4 */
  reply: { in: { thread: ThreadKey; text: string; purpose: "ack" | "result" | "attention" | "answer"; id: string }; out: { delivery: DeliveryId } };
  /** Brokered side effect: obot holds credentials; idempotent per key; unknown outcome → Attention. @req AUT-1 AUT-2 AUT-3 AUT-4 AUT-5 */
  act: { in: { class: ActionClass; target: string; payload: unknown; idempotencyKey: string }; out: { action: ActionId; state: "done" | "denied" | "pending-approval" | "unknown"; ref?: string; reason?: string } };
}
export type AgentToolName = keyof AgentTools;

/**
 * Management surface for coding agents: an MCP server and a CLI that mirror the Control API
 * one tool per operation (`GET /v1/tasks/{id}` → `get_tasks_id`), plus a SKILL.md describing
 * the workflows in WALKTHROUGHS.md.
 * @req API-6
 */
export interface ManagementSurface {
  mcp: { tool: string; operation: OperationKey }[];
  cli: { command: string; operation: OperationKey }[];
}
