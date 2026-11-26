import type { Envelope, Source, WorkspaceId } from "../../contract/index.ts";
import type { Ledger } from "./ledger.ts";
import { contextEnvelope, type PluginRegistry } from "./plugin.ts";

/**
 * Command-driven polling. The core runs a source's command on its interval and
 * hands the raw output to the source's plugin, which returns generic context
 * items. The core maps those items to envelopes and never parses a domain shape.
 */
export interface CommandPollerOptions {
  /** Fallback argv template when neither the source nor the plugin names one. */
  command?: string[];
  /** Fallback poll interval in milliseconds. */
  everyMs?: number;
  /** Where new envelopes go. In production this is `ambient.intake`. */
  deliver: (envelope: Envelope, workspace: WorkspaceId) => Promise<unknown>;
  timeoutMs?: number;
}

export class CommandPoller {
  readonly #last = new Map<string, number>();

  constructor(
    private readonly ledger: Ledger,
    private readonly plugins: PluginRegistry,
    private readonly options: CommandPollerOptions,
  ) {}

  /**
   * Poll each active poll source whose interval has elapsed. The cursor is stored
   * on the source config, so a restart does not replay old context.
   */
  async tick(now = Date.now()): Promise<number> {
    let delivered = 0;
    for (const source of this.ledger.listSources().data) {
      if (source.state !== "active") continue;
      const plugin = this.plugins.get(source.plugin);
      if (!plugin || plugin.mode !== "poll" || !plugin.poll) continue;

      const every = Number(source.config.pollMs) || this.options.everyMs || 300_000;
      const last = this.#last.get(source.id) ?? 0;
      if (now - last < every) continue;
      this.#last.set(source.id, now);

      const configured = Array.isArray(source.config.command)
        ? source.config.command.map(String)
        : plugin.command ?? this.options.command;
      if (!configured?.length) continue;

      const cursor = typeof source.config.cursor === "string" ? source.config.cursor : "";
      const vars: Record<string, string> = {
        cursor,
        limit: String(source.config.limit ?? 50),
      };
      // `{name}` reads the source config. The core supplies only the cursor and
      // limit defaults; every other placeholder belongs to the plugin's domain.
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

      const items = plugin.poll({ stdout: proc.stdout.toString(), config: source.config, cursor });
      let nextCursor = cursor;
      for (const item of items) {
        const ts = item.at ? Date.parse(item.at) : now;
        if (cursor && Number.isFinite(ts) && ts <= Date.parse(cursor)) continue;
        await this.options.deliver(contextEnvelope(source as Source, item), source.workspace);
        delivered += 1;
        if (item.at && (!nextCursor || Date.parse(item.at) > Date.parse(nextCursor))) {
          nextCursor = item.at;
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
