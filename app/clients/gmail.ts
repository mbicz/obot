import type { ContextItem } from "../server/plugin.ts";

/**
 * Gmail poll connector.
 *
 * Lists messages with the Gmail REST API and prints generic context items on
 * stdout, which `plugins/gmail.ts` parses. It needs an access token with
 * `gmail.readonly`; pass `--token` or set `GMAIL_ACCESS_TOKEN`. Nothing here
 * talks to the ledger: the poller owns the cursor and the source.
 *
 *   bun clients/gmail.ts --after 2026-11-01T00:00:00.000Z --query "in:inbox"
 */

interface Args {
  after?: string;
  query?: string;
  limit: number;
  base: string;
  token: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    limit: 25,
    base: process.env.GMAIL_API_BASE ?? "https://gmail.googleapis.com",
    token: process.env.GMAIL_ACCESS_TOKEN ?? "",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--after" && value) {
      args.after = value;
      index += 1;
    } else if (flag === "--query" && value) {
      args.query = value;
      index += 1;
    } else if (flag === "--limit" && value) {
      const limit = Number(value);
      if (Number.isFinite(limit) && limit > 0) args.limit = Math.min(Math.floor(limit), 100);
      index += 1;
    } else if (flag === "--base" && value) {
      args.base = value;
      index += 1;
    } else if (flag === "--token" && value) {
      args.token = value;
      index += 1;
    }
  }
  return args;
}

/** Gmail's `after:` takes epoch seconds. An invalid cursor adds no clause. */
export function gmailQuery(query: string | undefined, after: string | undefined): string {
  const base = (query ?? "in:inbox -in:chats").trim();
  const at = after ? Date.parse(after) : Number.NaN;
  return Number.isFinite(at) ? `${base} after:${Math.floor(at / 1000)}` : base;
}

function header(payload: { headers?: Array<{ name?: string; value?: string }> } | undefined, name: string): string | undefined {
  const found = payload?.headers?.find((entry) => entry.name?.toLowerCase() === name.toLowerCase());
  return found?.value?.trim() || undefined;
}

function sender(from: string | undefined): string | undefined {
  if (!from) return undefined;
  const match = /<([^>]+)>/.exec(from);
  return (match?.[1] ?? from).trim() || undefined;
}

export interface GmailMessage {
  id?: string;
  threadId?: string;
  snippet?: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: { headers?: Array<{ name?: string; value?: string }> };
}

/** Map one Gmail message to the generic item shape the core understands. */
export function gmailItem(message: GmailMessage): ContextItem | undefined {
  if (!message.id) return undefined;
  const subject = header(message.payload, "Subject") ?? "(no subject)";
  const from = header(message.payload, "From");
  const snippet = (message.snippet ?? "").trim();
  const at = Number(message.internalDate);
  return {
    id: message.id,
    text: `${subject}\n\n${snippet}`.trim(),
    kind: "email",
    where: (message.labelIds ?? []).includes("INBOX") ? "inbox" : "mail",
    ...(sender(from) ? { actor: sender(from) } : {}),
    ...(Number.isFinite(at) ? { at: new Date(at).toISOString() } : {}),
    url: `https://mail.google.com/mail/u/0/#inbox/${message.id}`,
    threads: message.threadId ? [message.threadId] : undefined,
    data: { from, subject },
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.token) {
    console.error("Gmail needs an access token: pass --token or set GMAIL_ACCESS_TOKEN (scope gmail.readonly).");
    process.exit(1);
  }
  const headers = { authorization: `Bearer ${args.token}`, accept: "application/json" };
  const listUrl = new URL("/gmail/v1/users/me/messages", args.base);
  listUrl.searchParams.set("q", gmailQuery(args.query, args.after));
  listUrl.searchParams.set("maxResults", String(args.limit));
  let listed: Response;
  try {
    listed = await fetch(listUrl, { headers, signal: AbortSignal.timeout(15_000) });
  } catch (cause) {
    console.error(`Gmail is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
    process.exit(1);
  }
  if (!listed.ok) {
    console.error(`Gmail list failed: ${listed.status} ${(await listed.text()).slice(0, 300)}`);
    process.exit(1);
  }
  const page = (await listed.json()) as { messages?: Array<{ id?: string }> };
  const items: ContextItem[] = [];
  for (const message of page.messages ?? []) {
    if (!message.id) continue;
    const url = new URL(`/gmail/v1/users/me/messages/${encodeURIComponent(message.id)}`, args.base);
    url.searchParams.set("format", "metadata");
    url.searchParams.append("metadataHeaders", "From");
    url.searchParams.append("metadataHeaders", "Subject");
    let response: Response;
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    } catch (cause) {
      console.error(`Gmail message ${message.id} is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
      process.exit(1);
    }
    if (!response.ok) {
      console.error(`Gmail message ${message.id} failed: ${response.status}`);
      process.exit(1);
    }
    const item = gmailItem((await response.json()) as GmailMessage);
    if (item) items.push(item);
  }
  console.log(JSON.stringify(items));
}

if (import.meta.main) {
  await main();
}
