/**
 * Normalized event envelope. Every Source (Slack socket mode, GitHub webhook,
 * poller, schedule) translates its native payload into this shape before any
 * rule or model sees it. CEL rules are written against these field names.
 */
export interface Envelope {
  /** Source-unique, stable id; the idempotency key (Slack event_id, GitHub delivery id). */
  id: string;
  /** Source instance id, e.g. "slack:T01" or "github:mbicz". */
  source: string;
  /** Source-native event kind, e.g. "message", "app_mention", "pull_request_review_comment". */
  kind: string;
  /** Location inside the source: Slack channel id, GitHub "owner/repo". */
  where: string;
  actor: { id: string; isBot: boolean; isSelf: boolean };
  /** True when the event addresses one of our agents explicitly (@mention, review request, DM). */
  addressed: boolean;
  text: string;
  /** Unix seconds. */
  ts: number;
  /**
   * Thread keys this event belongs to. The first is its home thread (where replies go);
   * the rest are correlations discovered in content (a PR URL in a Slack message).
   * Subscriptions match on any key, which is how a Slack comment reaches the PR worker.
   */
  threads: string[];
}
