import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CLI_PRESETS, type CliPreset, type CliPresetName } from "./cli.ts";

export type ProviderId = "litellm" | "acp" | "cli" | "local";
export type RuntimeKind = "fake" | "completion" | "acp" | "cli" | "detached";

export interface UserCliPreset {
  command: string[];
  prompt?: "stdin" | "arg" | "file";
  resume?: string[];
  sessionPattern?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  note?: string;
}

/**
 * External detached/async job runner preset speaking a 3-verb JSON stdio contract:
 * `submit` (JSON stdin -> `{locator, endpoint?, detail?}`),
 * `poll <locator>` (-> `{state, text?, detail?, error?, endpoint?}`),
 * `cancel <locator>`.
 */
export interface DetachedPreset {
  name: string;
  command: string[];
  model?: string;
  pollMs?: number;
  timeoutMs?: number;
  env?: Record<string, string>;
  note?: string;
}

export type UserDetachedPreset = Omit<DetachedPreset, "name">;

/**
 * Optional user-local config file (`~/.config/obot/config.json` or `OBOT_CONFIG`).
 * Keeps host- and organization-specific inference wrappers outside the repo.
 * Environment variables always take precedence over file values.
 */
export interface UserConfigFile {
  port?: number;
  host?: string;
  dbPath?: string;
  oidc?: {
    /** Exact `iss` the provider puts in its tokens. */
    issuer?: string;
    /** The client (audience) this deployment registered. */
    clientId?: string;
    /** JWKS endpoint; discovered from the issuer when omitted. */
    jwksUrl?: string;
    /** Inline JWKS JSON for an air-gapped deployment. */
    jwks?: string;
    /** Allowed email domains, comma-separated in the environment. */
    domains?: string[];
    /** Session lifetime; 720 hours (30 days) when omitted. */
    sessionHours?: number;
  };
  provider?: ProviderId;
  smallProvider?: ProviderId;
  smallModel?: string;
  litellm?: Partial<{ base: string; model: string; key: string }>;
  local?: Partial<{ base: string; model: string; key: string }>;
  acpCommand?: string[];
  acpModel?: string;
  acpEnv?: Record<string, string>;
  runtimeDefault?: RuntimeKind;
  cliPreset?: CliPresetName;
  cliPresets?: Record<string, UserCliPreset>;
  detachedPreset?: string;
  detachedPresets?: Record<string, UserDetachedPreset>;
  runnerDiscoverCommand?: string[];
  cliAllow?: string[];
  envAllow?: string[];
  workspaceRoot?: string;
  skillsRoot?: string;
  skillsCache?: string;
  /** Directory of source plugins. Drop a `.ts`/`.js` module here to extend obot. */
  pluginsDir?: string;
  /** Directory or git clone of declarative roles, templates and policies. */
  configRoot?: string;
  dreamMs?: number;
  pollCommand?: string[];
  pollIntervalMs?: number;
  /** Legacy names kept for existing config files. */
  mailCommand?: string[];
  mailPollMs?: number;
  engage?: "off" | "suggest" | "act";
  engageDelayMs?: number;
  authRequired?: boolean;
  /** Public base URL advertised in pairing links. */
  publicUrl?: string;
  /** Allow a non-loopback bind without a bearer token. */
  allowInsecure?: boolean;
}

/** Hosted OIDC sign-in, parsed from the environment or the config file. */
export interface OidcSettings {
  issuer: string;
  /** The audience this deployment registered with the provider. */
  clientId: string;
  /** JWKS endpoint; the issuer's discovery document is read when absent. */
  jwksUrl?: string;
  /** Inline JWKS JSON, for an air-gapped deployment or a test. */
  jwks?: string;
  /** When set, only these email domains may sign in. */
  domains?: string[];
  /** Session lifetime in hours. */
  sessionHours: number;
}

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
  /** Command used to spawn an ACP agent process (defaults to `["opencode", "acp"]`). */
  acpCommand?: string[];
  /** Extra environment variables passed when spawning the ACP agent. */
  acpEnv?: Record<string, string>;
  acpModel: string;
  runtimeDefault: RuntimeKind;
  /** CLI harness used by the CLI provider and the CLI task runtime. */
  cliPreset: CliPresetName;
  /** Built-in and user-defined CLI presets keyed by name. */
  cliPresets?: Record<string, CliPreset>;
  /** Selected detached async runtime preset when `runtimeDefault === "detached"`. */
  detachedPreset?: string;
  /** User-defined detached async job runner presets keyed by name. */
  detachedPresets?: Record<string, DetachedPreset>;
  /** Optional command returning a JSON array of remote runners for `GET /v1/runners`. */
  runnerDiscoverCommand?: string[];
  supervisorTickMs: number;
  watchdogMs: number;
  leaseMs: number;
  maxConcurrentRuns: number;
  workspaceRoot: string;
  /** Directory, local git repository, or git URL holding injectable skills. */
  skillsRoot: string;
  /** Directory where git skills roots are cloned. */
  skillsCache: string;
  /** Directory scanned for source plugins. The core ships no integration kinds. */
  pluginsDir: string;
  /** Directory or git clone of declarative roles, templates and policies. */
  configRoot?: string;
  cliAllow: string[];
  envAllow: string[];
  actionCommand?: string[];
  /** Optional semantic memory index (mem0 or a compatible REST service). */
  mem0?: { url: string; key?: string };
  /** Background dream interval; 0 disables it. */
  dreamMs: number;
  /** Default command used to poll a command source; auth is the command's job. */
  pollCommand: string[];
  /** Default poll interval when a source does not set one. */
  pollIntervalMs: number;
  /** Proactive engagement after a durable profile fact: off, suggest or act. */
  engage: "off" | "suggest" | "act";
  /** Delay before the proactive follow-up wakes, in milliseconds. */
  engageDelayMs: number;
  /** Require a bearer token for every request except health and me. */
  authRequired: boolean;
  /** Public base URL advertised in pairing links (DNS, tunnel or relay). */
  publicUrl?: string;
  /** Explicit opt-in to a non-loopback bind without a token. */
  allowInsecure: boolean;
  /** Optional 32-byte base64 vault key; otherwise a 0600 keyfile sits beside the DB. */
  vaultKey?: string;
  /** Hosted sign-in through an OIDC identity provider. Absent means bearer tokens only. */
  oidc?: OidcSettings;
}

const FALLBACK_MODEL = "deepseek-v4.1-flash-1017";
export const DEFAULT_ACP_COMMAND = ["opencode", "acp"];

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

function secret(spec: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (typeof spec !== "string" || !spec) return undefined;
  const file = /^\{file:(.+)\}$/.exec(spec);
  if (file) {
    const path = expand(file[1]!);
    return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
  }
  const envRef = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(spec);
  if (envRef) return env[envRef[1]!]?.trim() || undefined;
  return spec;
}

function parseCommand(raw: string | undefined, fallback: string[]): string[] {
  if (!raw?.trim()) return fallback;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every((v) => typeof v === "string" && v.length > 0)) {
      throw new Error("OBOT_ACP_COMMAND JSON must be a non-empty array of strings");
    }
    return parsed;
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

function loadUserConfig(env: NodeJS.ProcessEnv, explicitPath?: string): UserConfigFile {
  const spec = explicitPath ?? env.OBOT_CONFIG;
  if (spec === "" || spec === "none") return {};
  const path = spec ? expand(spec) : join(homedir(), ".config/obot/config.json");
  if (!existsSync(path)) {
    if (spec) throw new Error(`OBOT_CONFIG not found: ${path}`);
    return {};
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid obot config file ${path}: expected a JSON object`);
  }
  return parsed as UserConfigFile;
}

function mergeCliPresets(custom?: Record<string, UserCliPreset>): Record<string, CliPreset> {
  const merged: Record<string, CliPreset> = { ...CLI_PRESETS };
  if (!custom) return merged;
  for (const [name, spec] of Object.entries(custom)) {
    if (!spec || !Array.isArray(spec.command) || spec.command.length === 0 || !spec.command.every((a) => typeof a === "string")) {
      throw new Error(`Invalid cliPresets.${name}: command must be a non-empty string array`);
    }
    const prompt = spec.prompt ?? "stdin";
    if (!["stdin", "arg", "file"].includes(prompt)) {
      throw new Error(`Invalid cliPresets.${name}: prompt must be 'stdin', 'arg' or 'file'`);
    }
    merged[name] = {
      name,
      command: spec.command,
      prompt,
      resume: spec.resume,
      sessionPattern: spec.sessionPattern,
      timeoutMs: spec.timeoutMs,
      env: spec.env,
      note: spec.note,
    };
  }
  return merged;
}

function parseDetachedPresets(custom?: Record<string, UserDetachedPreset>): Record<string, DetachedPreset> {
  const out: Record<string, DetachedPreset> = {};
  if (!custom) return out;
  for (const [name, spec] of Object.entries(custom)) {
    if (!spec || !Array.isArray(spec.command) || spec.command.length === 0 || !spec.command.every((a) => typeof a === "string")) {
      throw new Error(`Invalid detachedPresets.${name}: command must be a non-empty string array`);
    }
    out[name] = {
      name,
      command: spec.command,
      model: spec.model,
      pollMs: spec.pollMs,
      timeoutMs: spec.timeoutMs,
      env: spec.env,
      note: spec.note,
    };
  }
  return out;
}

export function activeModel(cfg: Config): string {
  switch (cfg.provider) {
    case "local":
      return cfg.local.model;
    case "acp":
      return cfg.acpModel;
    case "cli":
      return cfg.cliPreset;
    default:
      return cfg.litellm.model;
  }
}

export interface LoadConfigOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}

/** Read the model the harness already uses, so the app never hardcodes a credential. */
export function loadConfig(options: LoadConfigOptions = {}): Config {
  const env = options.env ?? process.env;
  const home = homedir();
  const user = loadUserConfig(env, options.configPath);
  const cfgPath = env.OPENCODE_CONFIG ?? join(home, ".config/opencode/opencode.json");
  let oc: OpencodeJson = {};
  if (existsSync(cfgPath)) {
    try {
      oc = JSON.parse(readFileSync(cfgPath, "utf8")) as OpencodeJson;
    } catch {
      oc = {};
    }
  }

  const model = env.OBOT_MODEL ?? user.litellm?.model ?? FALLBACK_MODEL;
  let base = env.OBOT_LITELLM_BASE ?? user.litellm?.base;
  let key = env.OBOT_LITELLM_KEY ?? secret(user.litellm?.key, env);
  let providerKey = "gx10-litellm";

  if (!base || !key) {
    for (const [name, p] of Object.entries(oc.providers ?? {})) {
      if (p.models && model in p.models) {
        providerKey = name;
        base ??= p.settings?.baseURL;
        key ??= secret(p.settings?.apiKey, env);
        break;
      }
    }
  }

  base = (base ?? "").replace(/\/+$/, "");

  const provider = (env.OBOT_PROVIDER ?? user.provider ?? "litellm") as ProviderId;
  if (!["litellm", "acp", "cli", "local"].includes(provider)) {
    throw new Error("OBOT_PROVIDER must be 'litellm', 'acp', 'cli' or 'local'");
  }

  const smallProvider = (env.OBOT_SMALL_PROVIDER ?? user.smallProvider ?? provider) as ProviderId;
  if (!["litellm", "acp", "cli", "local"].includes(smallProvider)) {
    throw new Error("OBOT_SMALL_PROVIDER must be 'litellm', 'acp', 'cli' or 'local'");
  }

  const runtimeDefault = (env.OBOT_RUNTIME ?? user.runtimeDefault ?? "completion") as RuntimeKind;
  if (!["fake", "completion", "acp", "cli", "detached"].includes(runtimeDefault)) {
    throw new Error("OBOT_RUNTIME must be 'fake', 'completion', 'acp', 'cli' or 'detached'");
  }

  const local = {
    base: (env.OBOT_LOCAL_BASE ?? user.local?.base ?? "http://127.0.0.1:8080").replace(/\/+$/, ""),
    model: env.OBOT_LOCAL_MODEL ?? user.local?.model ?? "local",
    key: env.OBOT_LOCAL_KEY ?? secret(user.local?.key, env) ?? "",
  };

  // Only the LiteLLM slots and the completion runtime need a gateway endpoint.
  // A CLI harness, ACP, or a local runtime does not.
  const needsLitellm = provider === "litellm" || smallProvider === "litellm" || runtimeDefault === "completion";
  if (needsLitellm && (!base || !key)) {
    throw new Error(
      `No LiteLLM endpoint for ${model}. Set OBOT_LITELLM_BASE and OBOT_LITELLM_KEY, or configure ${model} in ${cfgPath}.`,
    );
  }

  const cliPresets = mergeCliPresets(user.cliPresets);
  const cliPreset = (env.OBOT_CLI ?? env.OBOT_CLI_PRESET ?? user.cliPreset ?? "opencode") as CliPresetName;
  if (!(cliPreset in cliPresets)) {
    throw new Error(`OBOT_CLI must be one of: ${Object.keys(cliPresets).join(", ")}`);
  }
  const detachedPresets = parseDetachedPresets(user.detachedPresets);
  const detachedPreset = env.OBOT_DETACHED ?? user.detachedPreset ?? Object.keys(detachedPresets)[0];
  if (runtimeDefault === "detached" && (!detachedPreset || !(detachedPreset in detachedPresets))) {
    const names = Object.keys(detachedPresets);
    throw new Error(
      names.length
        ? `OBOT_DETACHED must be one of: ${names.join(", ")}`
        : "OBOT_RUNTIME=detached requires at least one entry in detachedPresets",
    );
  }
  key = key ?? "";

  const list = (value: string | undefined, fallback: string[]): string[] =>
    value === undefined ? fallback : value.split(",").map((s) => s.trim()).filter(Boolean);

  const oidcIssuer = (env.OBOT_OIDC_ISSUER ?? user.oidc?.issuer)?.trim().replace(/\/+$/, "");
  const oidcClientId = (env.OBOT_OIDC_CLIENT_ID ?? user.oidc?.clientId)?.trim();
  if (Boolean(oidcIssuer) !== Boolean(oidcClientId)) {
    throw new Error("OBOT_OIDC_ISSUER and OBOT_OIDC_CLIENT_ID must be set together");
  }
  if (oidcIssuer && !/^https?:\/\//.test(oidcIssuer)) {
    throw new Error("OBOT_OIDC_ISSUER must be an http(s) URL");
  }
  const oidcDomains = env.OBOT_OIDC_DOMAINS !== undefined
    ? env.OBOT_OIDC_DOMAINS.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean)
    : user.oidc?.domains?.map((d) => d.trim().toLowerCase()).filter(Boolean);
  const oidc = oidcIssuer && oidcClientId
    ? {
        issuer: oidcIssuer,
        clientId: oidcClientId,
        jwksUrl: env.OBOT_OIDC_JWKS_URL ?? user.oidc?.jwksUrl,
        jwks: env.OBOT_OIDC_JWKS ?? user.oidc?.jwks,
        domains: oidcDomains?.length ? oidcDomains : undefined,
        sessionHours: Number(env.OBOT_OIDC_SESSION_HOURS ?? user.oidc?.sessionHours ?? 720),
      }
    : undefined;
  if (oidc && (!(oidc.sessionHours > 0) || oidc.sessionHours > 24 * 365)) {
    throw new Error("OBOT_OIDC_SESSION_HOURS must be between 1 and 8760");
  }

  const engage = (env.OBOT_ENGAGE ?? user.engage ?? "suggest") as Config["engage"];
  if (!["off", "suggest", "act"].includes(engage)) {
    throw new Error("OBOT_ENGAGE must be 'off', 'suggest' or 'act'");
  }

  const workspaceRoot = env.OBOT_WORKSPACE_ROOT ?? (user.workspaceRoot ? expand(user.workspaceRoot) : process.cwd());
  const dbPath = env.OBOT_DB ?? (user.dbPath ? expand(user.dbPath) : join(home, ".local/share/obot/obot.db"));
  const configRoot = env.OBOT_CONFIG_ROOT ?? (user.configRoot ? expand(user.configRoot) : join(dirname(dbPath), "config"));

  const actionCommand = env.OBOT_ACTION_COMMAND;
  const acpCommand = parseCommand(env.OBOT_ACP_COMMAND, user.acpCommand?.length ? user.acpCommand : DEFAULT_ACP_COMMAND);
  const runnerDiscoverCommand = env.OBOT_RUNNER_DISCOVER
    ? parseCommand(env.OBOT_RUNNER_DISCOVER, [])
    : user.runnerDiscoverCommand?.length
      ? user.runnerDiscoverCommand
      : undefined;

  return {
    port: Number(env.OBOT_PORT ?? user.port ?? 8787),
    host: env.OBOT_HOST ?? user.host ?? "127.0.0.1",
    dbPath,
    provider,
    smallProvider,
    smallModel: env.OBOT_SMALL_MODEL || user.smallModel || undefined,
    token: env.OBOT_TOKEN || undefined,
    litellm: { base, model, key },
    local,
    acpCommand,
    acpEnv: user.acpEnv,
    acpModel: env.OBOT_ACP_MODEL ?? user.acpModel ?? `${providerKey}/${model}`,
    runtimeDefault,
    cliPreset,
    cliPresets,
    detachedPreset,
    detachedPresets,
    runnerDiscoverCommand,
    supervisorTickMs: Number(env.OBOT_SUPERVISOR_MS ?? 1000),
    watchdogMs: Number(env.OBOT_WATCHDOG_MS ?? 300_000),
    leaseMs: Number(env.OBOT_LEASE_MS ?? 60_000),
    maxConcurrentRuns: Number(env.OBOT_MAX_CONCURRENT ?? 2),
    workspaceRoot,
    skillsRoot: env.OBOT_SKILLS_ROOT ?? (user.skillsRoot ? expand(user.skillsRoot) : join(workspaceRoot, ".obot/skills")),
    skillsCache: env.OBOT_SKILLS_CACHE ?? (user.skillsCache ? expand(user.skillsCache) : join(workspaceRoot, ".obot/skills-cache")),
    pluginsDir: env.OBOT_PLUGINS_DIR ?? (user.pluginsDir ? expand(user.pluginsDir) : join(import.meta.dir, "../..", "plugins")),
    configRoot,
    cliAllow: list(env.OBOT_CLI_ALLOW, user.cliAllow ?? ["opencode", "codex", "claude", "bun", "node"]),
    envAllow: list(env.OBOT_ENV_ALLOW, user.envAllow ?? ["PATH", "HOME", "LANG", "TERM", "USER"]),
    actionCommand: actionCommand ? actionCommand.split("\u0000") : undefined,
    mem0: env.OBOT_MEM0_URL
      ? { url: env.OBOT_MEM0_URL.replace(/\/+$/, ""), key: env.OBOT_MEM0_KEY }
      : undefined,
    dreamMs: Number(env.OBOT_DREAM_MS ?? user.dreamMs ?? 300_000),
    pollCommand: parseCommand(env.OBOT_POLL_CMD ?? env.OBOT_MAIL_CMD, user.pollCommand ?? user.mailCommand ?? []),
    pollIntervalMs: Number(env.OBOT_POLL_MS ?? env.OBOT_MAIL_POLL_MS ?? user.pollIntervalMs ?? user.mailPollMs ?? 300_000),
    engage,
    engageDelayMs: Number(env.OBOT_ENGAGE_DELAY_MS ?? user.engageDelayMs ?? 120_000),
    authRequired: env.OBOT_AUTH !== undefined ? env.OBOT_AUTH === "required" : Boolean(user.authRequired),
    publicUrl: env.OBOT_PUBLIC_URL ?? user.publicUrl ?? undefined,
    allowInsecure: env.OBOT_ALLOW_INSECURE === "1" || Boolean(user.allowInsecure),
    vaultKey: env.OBOT_VAULT_KEY || undefined,
    oidc,
  };
}
