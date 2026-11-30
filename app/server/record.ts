import type { Disposition, RunId, SkillId } from "../../contract/index.ts";
import type { Ledger } from "./ledger.ts";
import type { SkillBundle, SkillStore } from "./skills.ts";

/**
 * A demonstration is a run that finished: its transcript is the steps, its
 * disposition is the result. Recording one writes a normal skill bundle into
 * the same skills root, so the demo is reviewed, versioned and refreshed like
 * any other skill — no separate format and no model call.
 */
export interface TranscriptLine {
  kind: string;
  text: string;
}

export interface Demonstration {
  name: string;
  description: string;
  instructions: string;
}

/** Shortest useful step: one line per transcript event, capped. */
const MAX_STEPS = 40;
const MAX_STEP_CHARS = 400;

export function skillIdFor(name: string, fallback: string): SkillId {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 55);
  return `skill_${slug || fallback}` as SkillId;
}

function resultOf(disposition?: Disposition): string | undefined {
  if (!disposition) return undefined;
  if (disposition.kind === "done") {
    return [disposition.summary, disposition.result].filter(Boolean).join("\n\n");
  }
  if (disposition.kind === "quiet") return disposition.reason;
  return JSON.stringify(disposition);
}

export function demonstration(input: {
  name: string;
  description?: string;
  goal: string;
  disposition?: Disposition;
  transcript: TranscriptLine[];
}): Demonstration {
  const name = input.name.trim();
  const description = input.description?.trim() || `Recorded from a finished run: ${input.goal}`;
  const seen = new Set<string>();
  const steps: string[] = [];
  for (const line of input.transcript) {
    const text = line.text.trim().replace(/\s+/g, " ");
    if (!text) continue;
    const step = `[${line.kind}] ${text.length > MAX_STEP_CHARS ? `${text.slice(0, MAX_STEP_CHARS)}…` : text}`;
    // A retry often repeats the same tool line; keep the first occurrence.
    if (seen.has(step)) continue;
    seen.add(step);
    steps.push(step);
    if (steps.length === MAX_STEPS) break;
  }
  const result = resultOf(input.disposition);
  const instructions = [
    "## When to use",
    description,
    "",
    `Recorded from the run for: ${input.goal}`,
    "",
    "## Steps",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    ...(result ? ["", "## Result", result] : []),
  ].join("\n");
  return { name, description, instructions };
}

export interface RecordedSkill {
  bundle: SkillBundle;
  commit?: string;
  run: RunId;
}

export type RecordResult =
  | { ok: true; value: RecordedSkill }
  | { ok: false; code: "not_found" | "bad_request"; message: string };

export function recordRunSkill(
  ledger: Ledger,
  skills: SkillStore,
  input: { run: string; name: string; description?: string; id?: string },
): RecordResult {
  const run = ledger.getRun(input.run as RunId);
  if (!run) return { ok: false, code: "not_found", message: "Run not found" };
  if (!input.name.trim()) return { ok: false, code: "bad_request", message: "name is required" };
  const task = ledger.getTask(run.task);
  const transcript = ledger.listTranscript(run.session).data;
  if (!transcript.length) {
    return { ok: false, code: "bad_request", message: "The run has no transcript to record" };
  }
  const draft = demonstration({
    name: input.name,
    description: input.description,
    goal: task?.goal ?? "recorded run",
    disposition: run.disposition,
    transcript,
  });
  try {
    const written = skills.write({
      id: input.id ?? skillIdFor(input.name, `recorded-${run.id.slice(-8)}`),
      ...draft,
    });
    return { ok: true, value: { ...written, run: run.id } };
  } catch (error) {
    return { ok: false, code: "bad_request", message: error instanceof Error ? error.message : String(error) };
  }
}
