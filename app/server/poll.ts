import type { Envelope, Source, WorkspaceId } from "../../contract/index.ts";
import type { Ledger } from "./ledger.ts";

/**
 * Command-driven intake without OAuth implementations in obot.
 *
 * A source names a command that prints JSON (for example a `gog` CLI for Gmail
 * or a small Calendar/Drive/Notion script that owns its own auth). The poller
 * runs that command on the source's interval, turns new items into the shared
 * envelope, and lets the ambient loop decide who wakes. Auth, refresh tokens and
 * device codes stay in the command's domain.
 */
export interface PollMessage {
  id: string;
  from?: string;
  subject: string;
  text: string;
  at?: string;
  thread?: string;
  url?: string;
}

/** Source kinds that poll a command instead of receiving a webhook. */
export const POLLED_KINDS = ["gmail", "email-imap", "calendar", "drive", "notion"] as const;
export type PolledKind = (typeof POLLED_KINDS)[number];

/** Kept as an alias: email was the first polled source. */
export type MailMessage = PollMessage;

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

function normalizeMessage(value: unknown): PollMessage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const from = typeof row.from === "string"
    ? row.from
    : row.from && typeof row.from === "object"
      ? text((row.from as { email?: unknown }).email)
      : text(row.sender) ?? text(row.author) ?? text(row.organizer);
  const id = text(row.id) ?? text(row.messageId) ?? text(row.message_id) ?? text(row.eventId) ?? text(row.pageId);
  if (!id) return undefined;
  return {
    id,
    from,
    subject: text(row.subject) ?? text(row.title) ?? text(row.name) ?? "(untitled)",
    text: text(row.text) ?? text(row.snippet) ?? text(row.body) ?? text(row.description) ?? text(row.summary) ?? "",
    at: iso(text(row.at) ?? text(row.date) ?? text(row.internalDate) ?? text(row.start) ?? text(row.updatedAt)),
    thread: text(row.thread) ?? text(row.threadId) ?? text(row.thread_id) ?? text(row.calendarId) ?? text(row.parentId),
    url: text(row.url) ?? text(row.link) ?? text(row.htmlLink),
  };
}

export function parsePollJson(raw: string): PollMessage[] {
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
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { events?: unknown }).events)
          ? (parsed as { events: unknown[] }).events
          : [];
  return list.map(normalizeMessage).filter((message): message is PollMessage => Boolean(message));
}

/** Alias kept for the email adapter and existing tests. */
export const parseMailJson = parsePollJson;

function pollLabel(kind: string): string {
  if (kind === "gmail" || kind === "email-imap") return "email";
  return kind;
}

function pollScope(source: { kind: string; config: Record<string, unknown> }): string {
  const config = source.config;
  const candidates = [config.mailbox, config.calendar, config.drive, config.database, config.query];
  const value = candidates.find((entry) => typeof entry === "string" && entry.trim());
  return typeof value === "string" ? value : "default";
}

export function pollEnvelope(source: { id: string; kind: string; config: Record<string, unknown> }, message: PollMessage): Envelope {
  const label = pollLabel(source.kind);
  const thread = message.thread ?? message.id;
  return {
    id: `${label}:${message.id}`,
    source: source.id as Source["id"],
    kind: "message",
    where: `${label}:${pollScope(source)}`,
    actor: { id: message.from ?? label, isBot: false, isSelf: false },
    addressed: [],
    text: `${message.subject}\n\n${message.text}`.slice(0, 8_000),
    ts: message.at ? Date.parse(message.at) : Date.now(),
    threads: [`${label}:${thread}`],
    url: message.url,
  };
}

/** Alias kept for the email adapter and existing tests. */
export const mailEnvelope = pollEnvelope;

export interface CommandPollerOptions {
  /** Fallback command when a source does not name one. */
  command?: string[];
  /** Fallback poll interval in milliseconds. */
  everyMs?: number;
  /** Where new envelopes go. In production this is `ambient.intake`. */
  deliver: (envelope: Envelope, workspace: WorkspaceId) => Promise<unknown>;
  timeoutMs?: number;
}

export class CommandPoller {
  readonly #last = new Map<string, number>();

  constructor(private readonly ledger: Ledger, private readonly options: CommandPollerOptions) {}

  /**
   * Poll each active polled source whose interval has elapsed. The cursor is
   * stored on the source config, so a restart does not replay old items.
   */
  async tick(now = Date.now()): Promise<number> {
    let delivered = 0;
    for (const source of this.ledger.listSources().data) {
      if (source.state !== "active") continue;
      if (!(POLLED_KINDS as readonly string[]).includes(source.kind)) continue;

      const every = Number(source.config.pollMs) || this.options.everyMs || 300_000;
      const last = this.#last.get(source.id) ?? 0;
      if (now - last < every) continue;
      this.#last.set(source.id, now);

      const configured = Array.isArray(source.config.command)
        ? source.config.command.map(String)
        : this.options.command;
      if (!configured?.length) continue;

      const cursor = typeof source.config.cursor === "string" ? source.config.cursor : "";
      const vars: Record<string, string> = {
        cursor,
        limit: String(source.config.limit ?? 50),
        mailbox: String(source.config.mailbox ?? "inbox"),
      };
      // `{name}` reads the source config, so a calendar or drive command can ask
      // for `{calendar}` or `{query}` without a new placeholder in the server.
      const args = configured.map((arg) => arg.replace(/\{(\w+)\}/g, (placeholder, key: string) => {
        const configuredValue = source.config[key];
        if (typeof configuredValue === "string" || typeof configuredValue === "number") return String(configuredValue);
        return vars[key] ?? placeholder;
      }));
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

      const messages = parsePollJson(proc.stdout.toString());
      let nextCursor = cursor;
      for (const message of messages) {
        const ts = message.at ? Date.parse(message.at) : now;
        if (cursor && Number.isFinite(ts) && ts <= Date.parse(cursor)) continue;
        await this.options.deliver(pollEnvelope(source, message), source.workspace);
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

/** Aliases kept for the email adapter and existing call sites. */
export type MailPollerOptions = CommandPollerOptions;
export const MailPoller = CommandPoller;
