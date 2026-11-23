import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLI_PRESETS, type CliPresetName } from "./cli.ts";

export type ProviderId = "litellm" | "acp" | "cli" | "local";
export type RuntimeKind = "fake" | "completion" | "acp" | "cli";

export interface Config {
  port: number;
  host: string;
  dbPath: string;
  /** The brain: conversation and task execution. */
  provider: ProviderId;
  /** The small role: routing and dreaming. Defaults to the brain provider. */
  smallProvider: ProviderId;
  /** Overrides the model for the small role when it shares a provider kind. */
  smallModel?: string;
  token?: string;
  litellm: { base: string; model: string; key: string };
  /** A local OpenAI-compatible runtime such as llama.cpp's `llama-server`. */
  local: { base: string; model: string; key: string };
  acpModel: string;
  runtimeDefault: RuntimeKind;
  /** CLI harness used by the CLI provider and the CLI task runtime. */
  cliPreset: CliPresetName;
  supervisorTickMs: number;
  watchdogMs: number;
  leaseMs: number;
  maxConcurrentRuns: number;
  workspaceRoot: string;
  cliAllow: string[];
  envAllow: string[];
  actionCommand?: string[];
  /** Optional semantic memory index (mem0 or a compatible REST service). */
  mem0?: { url: string; key?: string };
  /** Background dream interval; 0 disables it. */
  dreamMs: number;
  /** Require a bearer token for every request except health and me. */
  authRequired: boolean;
}

const FALLBACK_MODEL = "deepseek-v4.1-flash-1017";

interface OpencodeJson {
  model?: string;
  providers?: Record<string, {
    settings?: { baseURL?: string; apiKey?: string };
    models?: Record<string, unknown>;
  }>;
}

function expand(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

function secret(spec: unknown): string | undefined {
  if (typeof spec !== "string" || !spec) return undefined;
  const file = /^\{file:(.+)\}$/.exec(spec);
  if (file) {
    const path = expand(file[1]);
    return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
  }
  return spec;
}

/** Read the model the harness already uses, so the app never hardcodes a credential. */
export function loadConfig(): Config {
  const home = homedir();
  const cfgPath = process.env.OPENCODE_CONFIG ?? join(home, ".config/opencode/opencode.json");
  let oc: OpencodeJson = {};
  if (existsSync(cfgPath)) {
    try {
      oc = JSON.parse(readFileSync(cfgPath, "utf8")) as OpencodeJson;
    } catch {
      oc = {};
    }
  }

  const model = process.env.OBOT_MODEL ?? FALLBACK_MODEL;
  let base = process.env.OBOT_LITELLM_BASE;
  let key = process.env.OBOT_LITELLM_KEY;
  let providerKey = "gx10-litellm";

  if (!base || !key) {
    for (const [name, p] of Object.entries(oc.providers ?? {})) {
      if (p.models && model in p.models) {
        providerKey = name;
        base ??= p.settings?.baseURL;
        key ??= secret(p.settings?.apiKey);
        break;
      }
    }
  }

  base = (base ?? "").replace(/\/+$/, "");

  const provider = (process.env.OBOT_PROVIDER ?? "litellm") as ProviderId;
  if (!["litellm", "acp", "cli", "local"].includes(provider)) {
    throw new Error("OBOT_PROVIDER must be 'litellm', 'acp', 'cli' or 'local'");
  }

  const smallProvider = (process.env.OBOT_SMALL_PROVIDER ?? provider) as ProviderId;
  if (!["litellm", "acp", "cli", "local"].includes(smallProvider)) {
    throw new Error("OBOT_SMALL_PROVIDER must be 'litellm', 'acp', 'cli' or 'local'");
  }

  const runtimeDefault = (process.env.OBOT_RUNTIME ?? "completion") as RuntimeKind;
  if (!["fake", "completion", "acp", "cli"].includes(runtimeDefault)) {
    throw new Error("OBOT_RUNTIME must be 'fake', 'completion', 'acp' or 'cli'");
  }

  const local = {
    base: (process.env.OBOT_LOCAL_BASE ?? "http://127.0.0.1:8080").replace(/\/+$/, ""),
    model: process.env.OBOT_LOCAL_MODEL ?? "local",
    key: process.env.OBOT_LOCAL_KEY ?? "",
  };

  // Only the LiteLLM slots and the completion runtime need a gateway endpoint.
  // A CLI harness, ACP, or a local runtime does not.
  const needsLitellm = provider === "litellm" || smallProvider === "litellm" || runtimeDefault === "completion";
  if (needsLitellm && (!base || !key)) {
    throw new Error(
      `No LiteLLM endpoint for ${model}. Set OBOT_LITELLM_BASE and OBOT_LITELLM_KEY, or configure ${model} in ${cfgPath}.`,
    );
  }

  const cliPreset = (process.env.OBOT_CLI ?? process.env.OBOT_CLI_PRESET ?? "opencode") as CliPresetName;
  if (!(cliPreset in CLI_PRESETS)) {
    throw new Error("OBOT_CLI must be 'opencode', 'codex' or 'claude'");
  }
  key = key ?? "";

  const list = (value: string | undefined, fallback: string[]): string[] =>
    value === undefined ? fallback : value.split(",").map((s) => s.trim()).filter(Boolean);

  const actionCommand = process.env.OBOT_ACTION_COMMAND;

  return {
    port: Number(process.env.OBOT_PORT ?? 8787),
    host: process.env.OBOT_HOST ?? "127.0.0.1",
    dbPath: process.env.OBOT_DB ?? join(home, ".local/share/obot/obot.db"),
    provider,
    smallProvider,
    smallModel: process.env.OBOT_SMALL_MODEL || undefined,
    token: process.env.OBOT_TOKEN || undefined,
    litellm: { base, model, key },
    local,
    acpModel: process.env.OBOT_ACP_MODEL ?? `${providerKey}/${model}`,
    runtimeDefault,
    cliPreset,
    supervisorTickMs: Number(process.env.OBOT_SUPERVISOR_MS ?? 1000),
    watchdogMs: Number(process.env.OBOT_WATCHDOG_MS ?? 300_000),
    leaseMs: Number(process.env.OBOT_LEASE_MS ?? 60_000),
    maxConcurrentRuns: Number(process.env.OBOT_MAX_CONCURRENT ?? 2),
    workspaceRoot: process.env.OBOT_WORKSPACE_ROOT ?? process.cwd(),
    cliAllow: list(process.env.OBOT_CLI_ALLOW, ["opencode", "codex", "claude", "bun", "node"]),
    envAllow: list(process.env.OBOT_ENV_ALLOW, ["PATH", "HOME", "LANG", "TERM", "USER"]),
    actionCommand: actionCommand ? actionCommand.split("\u0000") : undefined,
    mem0: process.env.OBOT_MEM0_URL
      ? { url: process.env.OBOT_MEM0_URL.replace(/\/+$/, ""), key: process.env.OBOT_MEM0_KEY }
      : undefined,
    dreamMs: Number(process.env.OBOT_DREAM_MS ?? 300_000),
    authRequired: process.env.OBOT_AUTH === "required",
  };
}
