import type { Envelope, Source, WorkspaceId } from "../../contract/index.ts";
import type { Ledger } from "./ledger.ts";

/**
 * Email intake without an OAuth2 implementation in obot.
 *
 * A source names a command that prints JSON (for example a `gog` CLI that owns
 * its own auth). The poller runs that command on the source's interval, turns
 * new messages into the shared envelope, and lets the ambient loop decide who
 * wakes. Auth, refresh tokens and device codes stay in the command's domain.
 */
export interface MailMessage {
  id: string;
  from: string;
  subject: string;
  text: string;
  at?: string;
  thread?: string;
  url?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function iso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && /^\d+$/.test(value)) {
    const date = new Date(numeric);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

function normalizeMessage(value: unknown): MailMessage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const from = typeof row.from === "string"
    ? row.from
    : row.from && typeof row.from === "object"
      ? text((row.from as { email?: unknown }).email)
      : text(row.sender);
  const id = text(row.id) ?? text(row.messageId) ?? text(row.message_id);
  if (!id || !from) return undefined;
  return {
    id,
    from,
    subject: text(row.subject) ?? "(no subject)",
    text: text(row.text) ?? text(row.snippet) ?? text(row.body) ?? "",
    at: iso(text(row.at) ?? text(row.date) ?? text(row.internalDate)),
    thread: text(row.thread) ?? text(row.threadId) ?? text(row.thread_id),
    url: text(row.url) ?? text(row.link),
  };
}

export function parseMailJson(raw: string): MailMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { messages?: unknown }).messages)
      ? (parsed as { messages: unknown[] }).messages
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
        ? (parsed as { items: unknown[] }).items
        : [];
  return list.map(normalizeMessage).filter((message): message is MailMessage => Boolean(message));
}

export function mailEnvelope(source: { id: string; config: Record<string, unknown> }, message: MailMessage): Envelope {
  const thread = message.thread ?? message.id;
  return {
    id: `email:${message.id}`,
    source: source.id as Source["id"],
    kind: "message",
    where: `email:${String(source.config.mailbox ?? "inbox")}`,
    actor: { id: message.from, isBot: false, isSelf: false },
    addressed: [],
    text: `${message.subject}\n\n${message.text}`.slice(0, 8_000),
    ts: message.at ? Date.parse(message.at) : Date.now(),
    threads: [`email:${thread}`],
    url: message.url,
  };
}

export interface MailPollerOptions {
  /** Fallback command when a source does not name one. */
  command?: string[];
  /** Fallback poll interval in milliseconds. */
  everyMs?: number;
  /** Where new envelopes go. In production this is `ambient.intake`. */
  deliver: (envelope: Envelope, workspace: WorkspaceId) => Promise<unknown>;
  timeoutMs?: number;
}

export class MailPoller {
  readonly #last = new Map<string, number>();

  constructor(private readonly ledger: Ledger, private readonly options: MailPollerOptions) {}

  /**
   * Poll each active email source whose interval has elapsed. The cursor is
   * stored on the source config, so a restart does not replay old mail.
   */
  async tick(now = Date.now()): Promise<number> {
    let delivered = 0;
    for (const source of this.ledger.listSources().data) {
      if (source.state !== "active") continue;
      if (source.kind !== "gmail" && source.kind !== "email-imap") continue;

      const every = Number(source.config.pollMs) || this.options.everyMs || 300_000;
      const last = this.#last.get(source.id) ?? 0;
      if (now - last < every) continue;
      this.#last.set(source.id, now);

      const configured = Array.isArray(source.config.command)
        ? source.config.command.map(String)
        : this.options.command;
      if (!configured?.length) continue;

      const cursor = typeof source.config.cursor === "string" ? source.config.cursor : "";
      const args = configured.map((arg) => arg
        .replaceAll("{cursor}", cursor)
        .replaceAll("{limit}", String(source.config.limit ?? 50))
        .replaceAll("{mailbox}", String(source.config.mailbox ?? "inbox")));
      const proc = Bun.spawnSync(args, {
        stdout: "pipe",
        stderr: "pipe",
        timeout: this.options.timeoutMs ?? 60_000,
      });
      if (proc.exitCode !== 0) {
        this.ledger.updateSource(source.id, {
          config: { ...source.config, lastError: proc.stderr.toString().trim().slice(0, 300) },
        });
        continue;
      }

      const messages = parseMailJson(proc.stdout.toString());
      let nextCursor = cursor;
      for (const message of messages) {
        const ts = message.at ? Date.parse(message.at) : now;
        if (cursor && Number.isFinite(ts) && ts <= Date.parse(cursor)) continue;
        await this.options.deliver(mailEnvelope(source, message), source.workspace);
        delivered += 1;
        if (message.at && (!nextCursor || Date.parse(message.at) > Date.parse(nextCursor))) {
          nextCursor = message.at;
        }
      }
      if (nextCursor !== cursor) {
        this.ledger.updateSource(source.id, {
          config: {
            ...source.config,
            cursor: nextCursor,
            lastPoll: new Date(now).toISOString(),
            lastError: undefined,
          },
        });
      }
    }
    return delivered;
  }
}
