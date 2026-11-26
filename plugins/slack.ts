import type { SourcePlugin } from "../app/server/plugin.ts";

interface SlackEvent {
  type?: string;
  subtype?: string;
  bot_id?: string;
  text?: string;
  user?: string;
  channel?: string;
  ts?: string;
}

/**
 * Slack is a plugin, not a core kind. The core owns the link-code gate and the
 * room turn; this module only recognizes a Slack message and returns the sender,
 * text and stable message id.
 */
export function slackMessage(body: Record<string, unknown>): { handle: string; text: string; messageId?: string } | { ignored: string } {
  const event = (body.event ?? {}) as SlackEvent;
  if (body.type !== "event_callback" || event.type !== "message" || event.subtype === "bot_message" || event.bot_id) {
    return { ignored: "not an owner message" };
  }
  const text = event.text?.trim();
  if (!text || !event.user) return { ignored: "missing text or user" };
  return { handle: event.user, text, ...(event.ts ? { messageId: `${event.channel ?? "dm"}_${event.ts}` } : {}) };
}

const plugin: SourcePlugin = {
  id: "slack",
  name: "Slack",
  description: "Linked Slack DMs become room turns.",
  mode: "channel",
  config: [
    { key: "channel", label: "Channel", placeholder: "C1", required: true },
  ],
  channel: ({ body }) => slackMessage(body),
  sample: (config) => ({
    type: "event_callback",
    event: {
      type: "message",
      text: "Sample message from Slack",
      user: "U1",
      channel: String(config.channel ?? "C1"),
      ts: "1.1",
    },
  }),
};

export default plugin;
