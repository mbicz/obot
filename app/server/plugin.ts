import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Envelope, Source } from "../../contract/index.ts";

/**
 * The core knows nothing about Slack, Gmail, GitHub or calendars. It knows one
 * thing: a source names a plugin, and the plugin turns raw input into generic
 * context items. The core then routes those items through the same ambient loop
 * that consumes webhooks, schedules and MCP events.
 */
export interface ContextItem {
  /** Idempotency key inside the plugin. */
  id: string;
  /** The context itself. Never interpreted by the core. */
  text: string;
  /** Free-form label, e.g. "message", "event", "page". */
  kind?: string;
  /** Scope inside the plugin, e.g. a mailbox, channel or database. */
  where?: string;
  actor?: string;
  isBot?: boolean;
  /** ISO timestamp; also the poll cursor. */
  at?: string;
  url?: string;
  /** Plugin-local thread keys. The core prefixes them with the plugin id. */
  threads?: string[];
  /** Plugin-specific payload; the core ignores it. */
  data?: Record<string, unknown>;
  /**
   * Optional completion evidence. The integration decides what counts; the core
   * only writes it as a task-scoped observation. `ref` matches a task branch or
   * `obot.branch` / `obot.pr` env value.
   */
  observation?: {
    contract: "ci-green" | "pr-approved" | "pr-merged";
    ref?: string;
    text?: string;
  };
}

/** A config hint for a generic settings form. */
export interface PluginConfigField {
  key: string;
  label?: string;
  placeholder?: string;
  required?: boolean;
  secret?: boolean;
  type?: "string" | "number" | "argv";
}

export type PluginMode = "poll" | "push" | "channel";

export interface ChannelMessage {
  handle: string;
  text: string;
  /** Stable id from the channel (e.g. a message timestamp) for retry coalescing. */
  messageId?: string;
}

export interface SourcePlugin {
  id: string;
  name: string;
  description?: string;
  /** How this plugin produces context. */
  mode: PluginMode;
  /** Default argv template for poll mode; `{key}` reads the source config. */
  command?: string[];
  config?: PluginConfigField[];
  /** Poll mode: parse command stdout into items. */
  poll?(input: { stdout: string; config: Record<string, unknown>; cursor?: string }): ContextItem[];
  /** Push mode: normalize a request body into items. */
  ingest?(input: { body: Record<string, unknown>; config: Record<string, unknown> }): ContextItem[] | undefined;
  /** Channel mode: identify the sender and text, or ignore the input. */
  channel?(input: { body: Record<string, unknown>; config: Record<string, unknown> }): ChannelMessage | { ignored: string };
  /** Optional sample request body for the "send test event" action. */
  sample?(config: Record<string, unknown>): Record<string, unknown>;
  /** Optional config validation; return human-readable problems. */
  validate?(config: Record<string, unknown>): string[] | void;
}

export interface PluginInfo {
  id: string;
  name: string;
  description?: string;
  mode: PluginMode;
  config: PluginConfigField[];
  /** Whether the plugin can be used for channel link codes. */
  channel: boolean;
}

/** Map a generic item into the ledger's envelope. The only core-side mapping. */
export function contextEnvelope(source: Source, item: ContextItem): Envelope {
  const at = item.at ? Date.parse(item.at) : Date.now();
  const threads = item.threads?.length
    ? item.threads.map((thread) => `${source.plugin}:${thread}`)
    : [`${source.plugin}:${item.id}`];
  return {
    id: `${source.plugin}:${item.id}`,
    source: source.id,
    kind: item.kind ?? "message",
    where: `${source.plugin}:${item.where ?? "default"}`,
    actor: { id: item.actor ?? source.plugin, isBot: item.isBot === true, isSelf: false },
    addressed: [],
    text: item.text.slice(0, 8_000),
    ts: Number.isFinite(at) ? at : Date.now(),
    threads: threads as Envelope["threads"],
    url: item.url,
    ...(item.observation ? { observation: item.observation } : {}),
  };
}

/** Parse an adapter's completion evidence, rejecting unknown contract kinds. */
export function contextObservation(value: unknown): ContextItem["observation"] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  if (input.contract !== "ci-green" && input.contract !== "pr-approved" && input.contract !== "pr-merged") return undefined;
  return {
    contract: input.contract,
    ...(typeof input.ref === "string" && input.ref ? { ref: input.ref } : {}),
    ...(typeof input.text === "string" && input.text ? { text: input.text } : {}),
  };
}

/** A body that carries no plugin-specific shape still yields one generic item. */
export function genericItems(body: Record<string, unknown>): ContextItem[] {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return [];
  return [{
    id: typeof body.id === "string" && body.id ? body.id : `ctx_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
    text,
    kind: typeof body.kind === "string" ? body.kind : "message",
    where: typeof body.where === "string" ? body.where : "default",
    actor: typeof body.actor === "string" ? body.actor : undefined,
    isBot: body.isBot === true,
    at: typeof body.at === "string" ? body.at : undefined,
    url: typeof body.url === "string" ? body.url : undefined,
    threads: Array.isArray(body.threads) ? body.threads.filter((value): value is string => typeof value === "string") : undefined,
    ...(contextObservation(body.observation) ? { observation: contextObservation(body.observation) } : {}),
  }];
}

const PLUGIN_ID = /^[a-z][a-z0-9-]{0,63}$/;

export class PluginRegistry {
  readonly #plugins = new Map<string, SourcePlugin>();

  add(plugin: SourcePlugin): void {
    if (!PLUGIN_ID.test(plugin.id)) throw new Error(`invalid plugin id: ${plugin.id}`);
    if (!plugin.name?.trim()) throw new Error(`plugin ${plugin.id} needs a name`);
    if (this.#plugins.has(plugin.id)) throw new Error(`duplicate plugin id: ${plugin.id}`);
    this.#plugins.set(plugin.id, plugin);
  }

  get(id: string): SourcePlugin | undefined {
    return this.#plugins.get(id);
  }

  list(): PluginInfo[] {
    return [...this.#plugins.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        ...(plugin.description ? { description: plugin.description } : {}),
        mode: plugin.mode,
        config: plugin.config ?? [],
        channel: typeof plugin.channel === "function",
      }));
  }

  byMode(mode: PluginMode): PluginInfo[] {
    return this.list().filter((plugin) => plugin.mode === mode);
  }
}

/**
 * Load every `.ts`/`.js` module in a plugins directory. A module exports a
 * `SourcePlugin` as default or as `plugin`. Loading is the only place the server
 * touches plugin code; nothing here knows what a plugin integrates with.
 */
export async function loadPlugins(dir: string): Promise<PluginRegistry> {
  const registry = new PluginRegistry();
  if (!dir || !existsSync(dir)) return registry;
  const files = readdirSync(dir)
    .filter((file) => /\.(ts|js)$/.test(file) && !file.endsWith(".d.ts"))
    .sort();
  for (const file of files) {
    const module = await import(pathToFileURL(join(dir, file)).href) as {
      default?: SourcePlugin;
      plugin?: SourcePlugin;
    };
    const plugin = module.default ?? module.plugin;
    if (plugin) registry.add(plugin);
  }
  return registry;
}
