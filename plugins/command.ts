import type { ContextItem, SourcePlugin } from "../app/server/plugin.ts";

/**
 * Generic poll plugin. It knows nothing about email, calendars or repositories:
 * the command prints JSON, and the plugin maps common fields into context items.
 * Anything more specific belongs in a plugin of its own.
 */
function string(value: unknown): string | undefined {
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

function actor(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  return string(row.email) ?? string(row.id) ?? string(row.name) ?? string(row.handle);
}

function contextItem(value: unknown): ContextItem | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const id = string(row.id);
  const text = string(row.text) ?? string(row.body);
  if (!id || !text) return undefined;
  const threads = Array.isArray(row.threads)
    ? row.threads.filter((entry): entry is string => typeof entry === "string")
    : [string(row.thread) ?? string(row.threadId)].filter((entry): entry is string => Boolean(entry));
  return {
    id,
    text,
    kind: string(row.kind) ?? string(row.type) ?? "message",
    where: string(row.where) ?? string(row.scope) ?? string(row.channel) ?? "default",
    actor: actor(row.actor ?? row.from ?? row.author ?? row.sender ?? row.user),
    isBot: row.isBot === true || Boolean(row.bot_id),
    at: iso(string(row.at) ?? string(row.date)),
    url: string(row.url) ?? string(row.link),
    ...(threads.length ? { threads } : {}),
  };
}

export function parseContextItems(raw: string): ContextItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? ["items", "messages", "events", "data"].flatMap((key) => {
        const value = (parsed as Record<string, unknown>)[key];
        return Array.isArray(value) ? value : [];
      })
      : [];
  return list.map(contextItem).filter((item): item is ContextItem => Boolean(item));
}

const plugin: SourcePlugin = {
  id: "command",
  name: "Command",
  description: "Run a command that prints a JSON array of context items.",
  mode: "poll",
  config: [
    { key: "command", label: "Command", placeholder: "my-cli --json --after {cursor}", required: true, type: "argv" },
    { key: "pollMs", label: "Poll interval (ms)", placeholder: "300000", type: "number" },
    { key: "limit", label: "Limit", placeholder: "50", type: "number" },
  ],
  poll: ({ stdout }) => parseContextItems(stdout),
};

export default plugin;
