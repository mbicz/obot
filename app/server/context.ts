import { createHash } from "node:crypto";
import type { Agent, Attention, Brief, Input, Note, Role, Run, Task } from "../../contract/index.ts";

/** Deterministic context compiler: same durable state in, same bytes and same id out. */
export interface CompileInput {
  agent: Agent;
  role: Role;
  task: Task;
  notes: Note[];
  attention: Attention[];
  inputs: Input[];
  runs: Run[];
  checkpoint?: string;
  budgetBytes?: number;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

function renderInput(input: Input): string {
  const who = input.source.trust === "owner" ? "owner" : `${input.source.trust} ${input.source.kind}`;
  return `[${input.id}] (${who}, ${input.delivery}) ${input.text}`;
}

function renderRun(run: Run): string {
  const d = run.disposition;
  if (!d) return `[${run.id}] (run, no disposition yet)`;
  const detail = d.kind === "done" ? `${d.summary}${d.result ? `: ${d.result}` : ""}` : d.kind === "failed" ? `${d.error}` : JSON.stringify(d);
  return `[${run.id}] (agent said, not verified; ${d.kind}) ${detail}`;
}

/**
 * Section order is fixed by volatility: soul → role → notes → task → checkpoint → attention
 * → inputs → run dispositions. The stable prefix survives provider prompt caching.
 */
export function compileBrief(input: CompileInput): Brief {
  const budget = input.budgetBytes ?? input.role.context.budgetBytes ?? 16_384;
  const sections: Brief["sections"] = [];
  const parts: string[] = [];
  let used = 0;

  const add = (kind: string, lines: string[], included: string[] = [], spilled: string[] = []): void => {
    if (!lines.length) return;
    const text = lines.join("\n");
    if (used + text.length > budget && kind !== "soul" && kind !== "role" && kind !== "task") {
      const room = Math.max(0, budget - used);
      if (room < 200) {
        sections.push({ kind, bytes: 0, included: [], spilled: included });
        return;
      }
      const clipped = text.slice(0, room);
      parts.push(clipped);
      used += clipped.length;
      sections.push({ kind, bytes: clipped.length, included, spilled });
      return;
    }
    parts.push(text);
    used += text.length;
    sections.push({ kind, bytes: text.length, included, spilled });
  };

  add("soul", [`SOUL (${input.agent.soul.version}): ${input.agent.soul.text}`], [input.agent.id]);
  add("role", [`ROLE: ${input.role.name} (${input.role.instructions.version})\n${input.role.instructions.text}`], [input.role.id]);

  const notes = input.notes.slice(0, 40);
  add(
    "notes",
    notes.map((n) => `[${n.id}] ${n.pinned ? "(pinned) " : ""}${n.path}: ${n.text}`),
    notes.map((n) => n.id),
  );

  add(
    "task",
    [
      `TASK ${input.task.id}: ${input.task.goal}`,
      `MANDATE: ${input.task.mandate.strength} (${input.task.mandate.scope})`,
      ...(input.task.contracts.length ? [`CONTRACTS: ${input.task.contracts.map((c) => c.kind).join(", ")}`] : []),
      ...(input.task.worktree ? [`WORKTREE: ${input.task.worktree.repo}@${input.task.worktree.branch}`] : []),
    ],
    [input.task.id],
  );

  if (input.checkpoint) add("checkpoint", [input.checkpoint]);

  const open = input.attention.filter((a) => a.state === "open");
  add(
    "attention",
    open.map((a) => `[${a.id}] ${a.urgency}: ${a.question}${a.options?.length ? ` options=${a.options.join(" | ")}` : ""}`),
    open.map((a) => a.id),
  );

  const pending = input.inputs.filter((i) => i.state === "queued" || i.state === "uncertain" || i.state === "claimed");
  add("inputs", pending.map(renderInput), pending.map((i) => i.id));

  const runs = input.runs.slice(0, 8);
  add("runs", runs.map(renderRun), runs.map((r) => r.id));

  const text = parts.join("\n\n");
  const id = `brf_${sha(text).slice(0, 20)}`;
  return {
    id: id as Brief["id"],
    task: input.task.id,
    role: input.role.id,
    recipe: { role: input.role.id, version: input.role.context.version },
    inputs: {
      seq: 0,
      notes: notes.map((n) => ({ id: n.id, version: n.version })),
      observationsAt: new Date().toISOString(),
      soulVersion: input.agent.soul.version,
      instructionsVersion: input.role.instructions.version,
    },
    sections,
    bytes: text.length,
    text,
  };
}

/** Only the delta since the session's last consumed ledger position. */
export function compileDelta(inputs: Input[], runs: Run[], sessionCursor = 0): string {
  const fresh = inputs.filter((i) => i.state === "queued" || i.state === "uncertain" || i.state === "claimed");
  const ended = runs.filter((r) => r.disposition && r.startedAt > new Date(sessionCursor).toISOString());
  return [
    ...fresh.map(renderInput),
    ...ended.map(renderRun),
  ].join("\n");
}

/** Corrective wake text used when a run produced no typed disposition. */
export function correctivePrompt(): string {
  return [
    "CORRECTIVE WAKE: your previous turn did not end with a valid typed disposition.",
    "End this turn with exactly one JSON object:",
    '{"disposition":{"kind":"done","summary":"...","result":"..."}}',
    'Allowed kinds: done, quiet, waiting, blocked, in_review, delegated, handoff, failed.',
    'For blocked include {"question":"...","options":["..."]}. For failed include {"error":"...","retryable":true|false}.',
  ].join("\n");
}

/** Recovery note for uncertain input. Delivered once; never a blind replay. */
export function recoveryNote(uncertain: Input[]): string {
  if (!uncertain.length) return "";
  return [
    "RECOVERY NOTE: the previous session ended before these inputs were confirmed consumed.",
    "They appear once in the context above. Do not repeat side effects you already completed.",
    ...uncertain.map((i) => `- [${i.id}] (redelivered)`),
  ].join("\n");
}

/** Prompt that asks for the typed disposition contract. */
export function dispositionInstructions(role: Role): string {
  return [
    `ROLE ${role.name} may end with: ${role.dispositions.join(", ") || "done, quiet, waiting, blocked, in_review, delegated, handoff, failed"}.`,
    "End every run with exactly one JSON object:",
    '{"disposition":{"kind":"done","summary":"...","result":"..."}}',
    'For blocked include {"question":"...","options":["..."]}. For failed include {"error":"...","retryable":true|false}.',
    'If the task runs a loop until satisfied, add "satisfied": true|false to the done disposition.',
    "Never claim a tool ran when it did not.",
  ].join("\n");
}
