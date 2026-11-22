import type { Attention, Delivery, FeedItem } from "./people";
import type { Consolidation, Entry } from "./context";
import type { Action } from "./authority";
import type { Firing, EventDisposition } from "./intake";
import type { ConfigRevision } from "./config";
import type { Health } from "./ops";
import type { Input, Run, Task } from "./work";
import type { RoomId, Seq, WorkspaceId } from "./primitives";

/**
 * Everything the stream (`GET /v1/stream`) and outbound webhooks carry. The SSE `id` is the
 * ledger seq, so `Last-Event-ID` resumes without gaps; projections (task, run, …) are
 * re-emitted current state, not deltas.
 * @req HUM-8 API-5
 */
export type ServerEvent =
  | { type: "entry.appended"; seq: Seq; entry: Entry }
  | { type: "event.disposed"; seq: Seq; disposition: EventDisposition }
  | { type: "task.updated"; seq: Seq; task: Task }
  | { type: "run.updated"; seq: Seq; run: Run }
  | { type: "input.updated"; seq: Seq; input: Input }
  | { type: "attention.updated"; seq: Seq; attention: Attention }
  | { type: "feed.item"; seq: Seq; item: FeedItem }
  /** One owner turn in the shared room has finished all agent replies. @req HUM-2 */
  | { type: "chat.round"; seq: Seq; workspace: WorkspaceId; room: RoomId; turnId: string; duration: number }
  | { type: "action.updated"; seq: Seq; action: Action }
  | { type: "delivery.updated"; seq: Seq; delivery: Delivery }
  | { type: "trigger.fired"; seq: Seq; firing: Firing }
  | { type: "consolidation.updated"; seq: Seq; consolidation: Consolidation }
  | { type: "config.activated"; seq: Seq; revision: ConfigRevision }
  | { type: "health.changed"; seq: Seq; health: Health }
  | { type: "budget.threshold"; seq: Seq; scope: string; used: number; state: "warn" | "exhausted" };

export type ServerEventType = ServerEvent["type"];
