import type { AgentId, RoomId, Source, WorkspaceId } from "../../contract/index.ts";
import type { ChatService } from "./chat-service.ts";
import { Ledger, hash } from "./ledger.ts";
import type { PluginRegistry } from "./plugin.ts";

/**
 * Channel messages are room turns, but only for an identity that claimed a link
 * code. The router is generic: the plugin identifies the sender, the core owns
 * the link gate, the DM room and the durable turn. No channel is hardcoded.
 */
export type ChannelOutcome =
  | { status: "replied"; workspace: WorkspaceId; room: RoomId; agent: AgentId; reply: string }
  | { status: "link_required"; plugin: string }
  | { status: "ignored"; reason: string }
  | { status: "failed"; error: string };

function inputId(plugin: string, messageId: string): string {
  return `in_${plugin}_${messageId.replace(/[^A-Za-z0-9_-]/g, "")}`.slice(0, 80);
}

export class ChannelRouter {
  constructor(
    private readonly ledger: Ledger,
    private readonly chat: ChatService,
    private readonly plugins: PluginRegistry,
  ) {}

  /** Undefined when the source's plugin is not a channel plugin. */
  async ingest(source: Source, body: Record<string, unknown>): Promise<ChannelOutcome | undefined> {
    const plugin = this.plugins.get(source.plugin);
    if (!plugin?.channel) return undefined;

    const parsed = plugin.channel({ body, config: source.config });
    if ("ignored" in parsed) return { status: "ignored", reason: parsed.ignored };
    if (source.allow.length > 0 && !source.allow.includes(parsed.handle)) {
      return { status: "ignored", reason: "not allowed" };
    }

    const link = this.ledger.channelLinkFor(plugin.id, parsed.handle);
    if (!link) return { status: "link_required", plugin: plugin.id };

    const workspace = this.ledger.getWorkspace(link.workspace);
    if (!workspace) return { status: "link_required", plugin: plugin.id };

    const bound = link.agent ? this.ledger.getAgent(link.agent) : undefined;
    const agent = bound && bound.state === "active" ? bound.id : workspace.coordinator;
    const room = this.ledger.ensureDM(workspace.id, agent, this.ledger.getAgent(agent)?.name);

    try {
      const reply = await this.chat.submit({
        id: inputId(plugin.id, parsed.messageId ?? hash(parsed.text)),
        workspace: workspace.id,
        room: room.id,
        text: parsed.text,
        via: `channel:${plugin.id}`,
      });
      return { status: "replied", workspace: workspace.id, room: room.id, agent, reply: reply.text };
    } catch (cause) {
      return { status: "failed", error: cause instanceof Error ? cause.message : String(cause) };
    }
  }
}
