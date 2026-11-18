import type { Envelope } from "./envelope";

/** Socket Mode frame for Events API deliveries (type "events_api"). */
export interface SlackSocketFrame {
  envelope_id: string;
  type: string;
  payload: {
    team_id: string;
    event_id: string;
    event: {
      type: string;
      channel: string;
      user?: string;
      bot_id?: string;
      subtype?: string;
      text?: string;
      ts: string;
      thread_ts?: string;
      channel_type?: string;
    };
  };
}

const GITHUB_REF =
  /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)/g;

/** Translate one Socket Mode frame; returns null for frames that are not message events. */
export function fromSlack(frame: SlackSocketFrame, selfUserId: string): Envelope | null {
  if (frame.type !== "events_api") return null;
  const { team_id, event_id, event } = frame.payload;
  if (event.type !== "message" && event.type !== "app_mention") return null;
  // Edits/deletes carry subtypes; only plain posts and bot posts enter the domain here.
  if (event.subtype && event.subtype !== "bot_message") return null;

  const text = event.text ?? "";
  const root = event.thread_ts ?? event.ts;
  const threads = [`slack:${team_id}:${event.channel}:${root}`];
  for (const m of text.matchAll(GITHUB_REF)) {
    const kind = m[3] === "pull" ? "pr" : "issue";
    const key = `github:${m[1]}/${m[2]}:${kind}:${m[4]}`;
    if (!threads.includes(key)) threads.push(key);
  }

  const actorId = event.user ?? event.bot_id ?? "unknown";
  return {
    id: `slack:${event_id}`,
    source: `slack:${team_id}`,
    kind: event.type,
    where: event.channel,
    actor: {
      id: actorId,
      isBot: Boolean(event.bot_id) || event.subtype === "bot_message",
      isSelf: actorId === selfUserId,
    },
    addressed:
      event.type === "app_mention" ||
      event.channel_type === "im" ||
      text.includes(`<@${selfUserId}>`),
    text,
    ts: Number(event.ts),
    threads,
  };
}
