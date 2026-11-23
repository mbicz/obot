/**
 * CLI harness presets and output normalization.
 *
 * The CLI runtime and the CLI inference provider share these presets so a
 * harness that only exposes `claude -p` / `codex exec` / `opencode run` can be
 * used anywhere obot needs inference.
 */

export type BuiltinCliPresetName = "opencode" | "codex" | "claude";
export type CliPresetName = BuiltinCliPresetName | (string & {});

export interface CliPreset {
  name: string;
  command: string[];
  prompt: "stdin" | "arg" | "file";
  resume?: string[];
  sessionPattern?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  note?: string;
}

export const CLI_PRESETS: Record<BuiltinCliPresetName, CliPreset> = {
  opencode: {
    name: "opencode",
    command: ["opencode", "run", "--model", "{model}", "--format", "json", "{prompt}"],
    prompt: "arg",
    resume: ["opencode", "run", "--session", "{session}", "--model", "{model}", "--format", "json", "{prompt}"],
    sessionPattern: "\"(?:sessionID|session_id|id)\"\\s*:\\s*\"([^\"]+)\"",
    timeoutMs: 180_000,
    note: "tested against the local DeepSeek model; verify the CLI's JSON/session fields per version",
  },
  codex: {
    name: "codex",
    command: ["codex", "exec", "--json", "--model", "{model}", "-"],
    prompt: "stdin",
    resume: ["codex", "exec", "resume", "{session}", "--json", "-"],
    sessionPattern: "\"session_id\"\\s*:\\s*\"([^\"]+)\"",
    timeoutMs: 180_000,
    note: "untested against this host; codex resume syntax varies by version",
  },
  claude: {
    name: "claude",
    command: ["claude", "-p", "--output-format", "json"],
    prompt: "stdin",
    resume: ["claude", "-p", "--resume", "{session}", "--output-format", "json"],
    sessionPattern: "\"session_id\"\\s*:\\s*\"([^\"]+)\"",
    timeoutMs: 180_000,
    note: "claude -p mode; JSON output carries result and session_id",
  },
};

export function resolveCliPreset(name: string, custom?: Record<string, CliPreset>): CliPreset {
  return custom?.[name] ?? (CLI_PRESETS as Record<string, CliPreset>)[name] ?? CLI_PRESETS.opencode;
}

export function expandCliTemplate(
  template: string[],
  vars: { model?: string; prompt?: string; session?: string; promptFile?: string },
): string[] {
  return template.map((arg) => {
    let out = arg;
    if (vars.model !== undefined) out = out.replaceAll("{model}", vars.model);
    if (vars.session !== undefined) out = out.replaceAll("{session}", vars.session);
    if (vars.promptFile !== undefined) out = out.replaceAll("{prompt_file}", vars.promptFile);
    if (vars.prompt !== undefined) out = out.replaceAll("{prompt}", vars.prompt);
    return out;
  });
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    return value.map((item) => extractText(item)).filter(Boolean).join("\n");
  }
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  // Prefer the fields the harnesses actually use for assistant text.
  for (const key of ["result", "text", "content", "message", "part", "item", "output"]) {
    if (key in record) {
      const text = extractText(record[key]);
      if (text) return text;
    }
  }
  return "";
}

/**
 * Turn a harness's stdout into assistant text. Plain text passes through.
 * JSON objects (claude -p) and JSONL streams (codex, opencode) are unwrapped.
 */
export function normalizeCliOutput(stdout: string, bin: string): string {
  const raw = stdout.trim();
  if (!raw) return "";

  const whole = parseJson(raw);
  if (whole !== undefined) {
    // A structured disposition must survive normalization: it is the task's
    // completion contract, not prose to unwrap.
    if (whole && typeof whole === "object" && "disposition" in whole) return raw;
    if (bin === "claude" && whole && typeof whole === "object") {
      const record = whole as Record<string, unknown>;
      if (typeof record.result === "string") return record.result.trim();
    }
    const text = extractText(whole);
    if (text) return text;
    return raw;
  }

  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  const parts: string[] = [];
  for (const line of lines) {
    const parsed = parseJson(line);
    if (parsed === undefined) continue;
    const text = extractText(parsed);
    if (text) parts.push(text);
  }
  if (parts.length > 0) return parts.join("\n").trim();
  return raw;
}
