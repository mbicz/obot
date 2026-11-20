import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ProviderId = "litellm" | "acp";

export interface Config {
  port: number;
  host: string;
  dbPath: string;
  provider: ProviderId;
  token?: string;
  litellm: { base: string; model: string; key: string };
  acpModel: string;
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
  if (!base || !key) {
    throw new Error(
      `No LiteLLM endpoint for ${model}. Set OBOT_LITELLM_BASE and OBOT_LITELLM_KEY, or configure ${model} in ${cfgPath}.`,
    );
  }

  const provider = (process.env.OBOT_PROVIDER ?? "litellm") as ProviderId;
  if (provider !== "litellm" && provider !== "acp") {
    throw new Error("OBOT_PROVIDER must be 'litellm' or 'acp'");
  }

  return {
    port: Number(process.env.OBOT_PORT ?? 8787),
    host: process.env.OBOT_HOST ?? "127.0.0.1",
    dbPath: process.env.OBOT_DB ?? join(home, ".local/share/obot/obot.db"),
    provider,
    token: process.env.OBOT_TOKEN || undefined,
    litellm: { base, model, key },
    acpModel: process.env.OBOT_ACP_MODEL ?? `${providerKey}/${model}`,
  };
}
