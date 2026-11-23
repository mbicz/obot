/**
 * CLI harness presets and output normalization.
 *
 * The CLI runtime and the CLI inference provider share these presets so a
 * harness that only exposes `claude -p` / `codex exec` / `opencode run` can be
 * used anywhere obot needs inference.
 */

export type CliPresetName = "opencode" | "codex" | "claude";

export interface CliPreset {
  name: CliPresetName;
  command: string[];
  prompt: "stdin" | "arg" | "file";
  resume?: string[];
  sessionPattern?: string;
  timeoutMs?: number;
  note: string;
}

const MODEL = "gx10-litellm/deepseek-v4.1-flash-1017";

export const CLI_PRESETS: Record<CliPresetName, CliPreset> = {
  opencode: {
    name: "opencode",
    command: ["opencode", "run", "--model", MODEL, "--format", "json", "{prompt}"],
    prompt: "arg",
    resume: ["opencode", "run", "--session", "{session}", "--model", MODEL, "--format", "json", "{prompt}"],
    sessionPattern: "\"(?:sessionID|session_id|id)\"\\s*:\\s*\"([^\"]+)\"",
    timeoutMs: 180_000,
    note: "tested against the local DeepSeek model; verify the CLI's JSON/session fields per version",
  },
  codex: {
    name: "codex",
    command: ["codex", "exec", "--json", "--model", MODEL, "-"],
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
