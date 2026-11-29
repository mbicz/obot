import type { ActionId, AgentId, AttentionId, DeliveryId, EntryId, InputId, Instant, NoteId, RoomId, RunId, Seq, TaskId, ThreadKey, WorkspaceId } from "./primitives";

/**
 * One concrete question waiting on the owner. The answer becomes an owner-trust Input.
 * @req HUM-2 WRK-8 AUT-4 EXE-8
 */
export interface Attention {
  id: AttentionId;
  workspace: WorkspaceId;
  task: TaskId;
  kind: "question" | "approval" | "permission" | "action-unknown" | "contradiction" | "failure" | "budget";
  question: string;
  options?: string[];
  links: Array<{ label: string; url: string }>;
  urgency: "info" | "action" | "urgent";
  state: "open" | "answered" | "withdrawn" | "expired";
  answer?: { text: string; option?: string; input: InputId; at: Instant };
  action?: ActionId;
  createdAt: Instant;
}

/**
 * Typed card catalog for rendering the feed, views and chat: generative UI without a vendor runtime.
 * @req HUM-7
 */
export type Card =
  | { kind: "markdown"; text: string }
  | { kind: "task"; task: TaskId; title: string; state: string; agent: AgentId }
  | { kind: "decision"; title: string; choice: string; distribution: Record<string, number> }
  | { kind: "approval"; attention: AttentionId; question: string; options: string[] }
  | { kind: "diff"; files: Array<{ path: string; patch: string }>; run?: RunId }
  | { kind: "pr"; repo: string; number: number; title: string; state: string; url: string }
  | { kind: "ci"; repo: string; ref: string; state: "pending" | "passing" | "failing"; checks: Array<{ name: string; state: string; url?: string }> }
  | { kind: "table"; columns: string[]; rows: string[][] }
  | { kind: "session-link"; run: RunId; label: string };

/**
 * Human projection of the ledger. `quiet` dispositions, tool chatter and silent tasks
 * without a result never appear. ≤ 100 words of text.
 * @req HUM-1 WRK-10
 */
export interface FeedItem {
  seq: Seq;
  workspace: WorkspaceId;
  agent: AgentId;
  task?: TaskId;
  kind: "said" | "asked" | "done" | "failed" | "decided" | "reminded" | "observed";
  text: string;
  cards: Card[];
  urgency: "info" | "action" | "urgent";
  entry: EntryId;
  at: Instant;
}

/**
 * An explicit conversation container. A bot is a member only when added; there is
 * no implicit membership. A DM is a room with one agent. @req HUM-3 IDN-1
 */
export interface Room {
  id: RoomId;
  workspace: WorkspaceId;
  name: string;
  kind: "room" | "dm";
  /** The bot that answers without a mention; for a DM this is the one member. */
  lead: AgentId;
  /** Explicit membership. The owner is implicit and never stored here. */
  members: AgentId[];
  createdAt: Instant;
  updatedAt: Instant;
}

/**
 * Who is in a room right now. Membership is durable; presence is derived from
 * live turns and runs and is never stored. @req HUM-3
 */
export interface Presence {
  room: RoomId;
  workspace: WorkspaceId;
  /** Members generating a reply at this instant. */
  speaking: AgentId[];
  /** Members with a live run. */
  working: AgentId[];
  at: Instant;
}

/** How a message entered the room. Channels are plugins, not core kinds. */
export type MessageVia = "web" | "api" | `channel:${string}`;

/** A message in one room. Every message belongs to exactly one room. @req HUM-3 IDN-3 */
export interface ChatMessage {
  id: InputId | EntryId;
  workspace: WorkspaceId;
  room: RoomId;
  from: "owner" | AgentId;
  text: string;
  cards: Card[];
  via: MessageVia;
  at: Instant;
  /** Memories retrieved for the turn that produced this reply. @req CTX-2 CTX-4 */
  memory?: ChatMemory;
}

/** A per-turn memory injection trace: what was retrieved, and how much was sent. */
export interface ChatMemory {
  notes: NoteId[];
  entries: EntryId[];
  bytes: number;
  labels: string[];
}

/**
 * Outbound message to a channel (Slack thread, GitHub comment, email), idempotent per id.
 * `unknown` is never retried automatically.
 * @req HUM-4 AUT-4
 */
export interface Delivery {
  id: DeliveryId;
  task?: TaskId;
  channel: { kind: "slack" | "github" | "linear" | "email" | "webhook"; address: string; thread?: ThreadKey };
  purpose: "ack" | "result" | "attention" | "answer" | "notification";
  text: string;
  state: "pending" | "delivering" | "delivered" | "failed" | "unknown" | "dropped";
  attempts: number;
  ref?: string;
  createdAt: Instant;
}

/** Per-channel style rules applied by the outbox. @req HUM-4 */
export interface ChannelStyle {
  channel: "slack" | "github" | "linear" | "email";
  maxWords: number;
  /** One acknowledgement per task per thread. */
  ackOnce: boolean;
  format: "plain" | "markdown";
}
