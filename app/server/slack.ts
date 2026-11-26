import type { AgentId, RoomId, WorkspaceId } from "../../contract/index.ts";
import type { ChatService } from "./chat-service.ts";
import { type ChannelLink, Ledger, newId } from "./ledger.ts";

/**
 * Slack DMs become room turns only after a one-time link code binds the Slack
 * user to a workspace. The Slack app (or a bridge) owns delivery; the reply is
 * returned in the HTTP response and also lands in the bot's DM room, so the
 * owner sees the same thread in Studio.
 */
export interface SlackMessageEvent {
  type?: string;
  subtype?: string;
  bot_id?: string;
  text?: string;
  user?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
}

export type SlackOutcome =
  | { status: "replied"; workspace: WorkspaceId; room: RoomId; agent: AgentId; reply: string }
  | { status: "link_required"; system: "slack" }
  | { status: "ignored"; reason: string }
  | { status: "failed"; error: string };

/** Slack retries an event with the same ts; derive one idempotent input id. */
function slackInputId(event: SlackMessageEvent): string {
  const parts = [event.channel ?? "dm", event.ts ?? newId("in").slice(3)].map((part) => part.replace(/[^A-Za-z0-9_-]/g, ""));
  return `in_slack_${parts.join("_")}`;
}

export class SlackChannel {
  constructor(private readonly ledger: Ledger, private readonly chat: ChatService) {}

  async ingest(event: SlackMessageEvent): Promise<SlackOutcome> {
    if (event.type !== "message" || event.subtype === "bot_message" || event.bot_id) {
      return { status: "ignored", reason: "not an owner message" };
    }
    const text = event.text?.trim();
    const handle = event.user;
    if (!text || !handle) return { status: "ignored", reason: "missing text or user" };

    const link = this.ledger.channelLinkFor("slack", handle);
    if (!link) return { status: "link_required", system: "slack" };

    const workspace = this.ledger.getWorkspace(link.workspace);
    if (!workspace) return { status: "link_required", system: "slack" };

    const bound = link.agent ? this.ledger.getAgent(link.agent) : undefined;
    const agent = bound && bound.state === "active" ? bound.id : workspace.coordinator;
    const room = this.ledger.ensureDM(workspace.id, agent, this.ledger.getAgent(agent)?.name);

    try {
      const reply = await this.chat.submit({
        id: slackInputId(event),
        workspace: workspace.id,
        room: room.id,
        text,
        via: "slack-dm",
      });
      return { status: "replied", workspace: workspace.id, room: room.id, agent, reply: reply.text };
    } catch (cause) {
      return { status: "failed", error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** The claimed link for a handle, for a bridge or a status view. */
  linkFor(handle: string): ChannelLink | undefined {
    return this.ledger.channelLinkFor("slack", handle);
  }
}
