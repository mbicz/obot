import type { Disposition, TaskState, Trigger } from "../../contract/index.ts";

/** Pure domain rules. No I/O, no adapter imports. */

export interface AgentDisposition {
  kind: Disposition["kind"];
  summary?: string;
  result?: string;
  reason?: string;
  on?: string[] | "check";
  until?: string;
  reviewer?: string;
  artifact?: string;
  children?: string[];
  resumeWhen?: "all-done" | "any-done";
  checkpoint?: string;
  error?: string;
  retryable?: boolean;
  question?: string;
  options?: string[];
  /** For `done`: whether the task's loop condition is met. */
  satisfied?: boolean;
}

export interface ParsedDisposition {
  disposition: AgentDisposition;
  /** Text outside the JSON block, used as the run's visible output. */
  text: string;
}

const KINDS = new Set<Disposition["kind"]>([
  "done", "quiet", "waiting", "blocked", "in_review", "delegated", "handoff", "failed",
]);

/** Find a balanced JSON object that carries a `disposition` field. */
function extractJson(text: string): { value: unknown; start: number; end: number } | undefined {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (const match of fenced) {
    try {
      const value: unknown = JSON.parse(match[1]!.trim());
      if (value && typeof value === "object" && "disposition" in value) {
        return { value, start: match.index ?? 0, end: (match.index ?? 0) + match[0].length };
      }
    } catch {
      // try the next candidate
    }
  }
  for (let start = text.lastIndexOf("{"); start >= 0;) {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") {
        depth--;
        if (depth === 0) {
          try {
            const value: unknown = JSON.parse(text.slice(start, i + 1));
            if (value && typeof value === "object" && "disposition" in value) {
              return { value, start, end: i + 1 };
            }
          } catch {
            // keep looking
          }
          break;
        }
      }
    }
    // `lastIndexOf(needle, -1)` must end the scan. Guard the index explicitly:
    // some runtimes return 0 for a negative `fromIndex`, which would loop.
    start = start === 0 ? -1 : text.lastIndexOf("{", start - 1);
  }
  return undefined;
}

/**
 * Parse the one typed disposition a run must end with. An absent or invalid disposition is
 * not guessed: the supervisor issues one corrective wake, then Attention (WRK-3).
 */
export function parseDisposition(text: string): ParsedDisposition | undefined {
  const found = extractJson(text);
  if (!found) return undefined;
  const raw = (found.value as { disposition?: unknown }).disposition;
  if (!raw || typeof raw !== "object") return undefined;
  const d = raw as Record<string, unknown>;
  const kind = d.kind;
  if (typeof kind !== "string" || !KINDS.has(kind as Disposition["kind"])) return undefined;
  const out: AgentDisposition = { kind: kind as Disposition["kind"] };
  if (typeof d.summary === "string") out.summary = d.summary;
  if (typeof d.result === "string") out.result = d.result;
  if (typeof d.reason === "string") out.reason = d.reason;
  if (Array.isArray(d.on)) out.on = d.on.filter((x): x is string => typeof x === "string");
  else if (d.on === "check") out.on = "check";
  if (typeof d.until === "string") out.until = d.until;
  if (typeof d.reviewer === "string") out.reviewer = d.reviewer;
  if (typeof d.artifact === "string") out.artifact = d.artifact;
  if (Array.isArray(d.children)) out.children = d.children.filter((x): x is string => typeof x === "string");
  if (d.resumeWhen === "all-done" || d.resumeWhen === "any-done") out.resumeWhen = d.resumeWhen;
  if (typeof d.checkpoint === "string") out.checkpoint = d.checkpoint;
  if (typeof d.error === "string") out.error = d.error;
  if (typeof d.retryable === "boolean") out.retryable = d.retryable;
  if (typeof d.question === "string") out.question = d.question;
  if (Array.isArray(d.options)) out.options = d.options.filter((x): x is string => typeof x === "string");
  if (typeof d.satisfied === "boolean") out.satisfied = d.satisfied;
  const visible = `${text.slice(0, found.start)}${text.slice(found.end)}`.trim();
  return { disposition: out, text: visible };
}

/** Convert the agent's claim into the durable disposition, attaching a created Attention id. */
export function toDisposition(agent: AgentDisposition, attentionId?: string): Disposition {
  switch (agent.kind) {
    case "done":
      return { kind: "done", summary: agent.summary ?? agent.result ?? "done", result: agent.result };
    case "quiet":
      return { kind: "quiet", reason: agent.reason ?? "no owner-visible change" };
    case "waiting":
      return { kind: "waiting", on: agent.on ?? "check", until: agent.until };
    case "blocked":
      return { kind: "blocked", attention: (attentionId ?? "att_unresolved") as Disposition extends { attention: infer A } ? A : never };
    case "in_review":
      return { kind: "in_review", reviewer: (agent.reviewer ?? "owner") as never, artifact: agent.artifact };
    case "delegated":
      return { kind: "delegated", children: (agent.children ?? []) as never, resumeWhen: agent.resumeWhen ?? "all-done" };
    case "handoff":
      return { kind: "handoff", checkpoint: (agent.checkpoint ?? "ent_checkpoint") as never, reason: (agent.reason ?? "context") as never };
    case "failed":
      return { kind: "failed", error: agent.error ?? agent.reason ?? "run failed", retryable: agent.retryable ?? false };
  }
}

export function taskStateFor(disposition: Disposition): TaskState {
  switch (disposition.kind) {
    case "done": return "done";
    case "quiet": return "done";
    case "waiting": return "waiting";
    case "blocked": return "blocked";
    case "in_review": return "in_review";
    case "delegated": return "waiting";
    case "handoff": return "queued";
    case "failed": return disposition.retryable ? "queued" : "failed";
  }
}

export const TERMINAL_TASK_STATES: TaskState[] = ["done", "cancelled", "failed"];

export function isTerminal(state: TaskState): boolean {
  return TERMINAL_TASK_STATES.includes(state);
}

export function parseDuration(value: string | undefined, fallbackMs: number): number {
  if (!value) return fallbackMs;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value);
  if (!m) return fallbackMs;
  const [, h, min, s] = m;
  return ((Number(h ?? 0) * 60 + Number(min ?? 0)) * 60 + Number(s ?? 0)) * 1000 || fallbackMs;
}

// ───────── CEL subset ─────────

type Token = { kind: "str" | "num" | "id" | "op" | "punc"; value: string };

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let out = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) { out += src[j + 1]; j += 2; }
        else out += src[j++];
      }
      if (j >= src.length) throw new Error("unterminated string");
      tokens.push({ kind: "str", value: out });
      i = j + 1;
      continue;
    }
    const num = /^\d+(?:\.\d+)?/.exec(src.slice(i));
    if (num) { tokens.push({ kind: "num", value: num[0] }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) { tokens.push({ kind: "id", value: id[0] }); i += id[0].length; continue; }
    const two = src.slice(i, i + 2);
    if (["==", "!=", "<=", ">=", "&&", "||"].includes(two)) { tokens.push({ kind: "op", value: two }); i += 2; continue; }
    if (["<", ">", "!", "+", "-"].includes(c)) { tokens.push({ kind: "op", value: c }); i++; continue; }
    if (["(", ")", "[", "]", ",", "."].includes(c)) { tokens.push({ kind: "punc", value: c }); i++; continue; }
    throw new Error(`unexpected character ${JSON.stringify(c)}`);
  }
  return tokens;
}

export function validateCel(src: string): string[] {
  try {
    const parser = new CelParser(tokenize(src));
    parser.parse();
    return [];
  } catch (error) {
    return [String(error instanceof Error ? error.message : error)];
  }
}

class CelParser {
  private i = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): unknown {
    const node = this.or();
    if (this.i !== this.tokens.length) throw new Error(`unexpected token ${this.tokens[this.i]!.value}`);
    return node;
  }

  private peek(value?: string): Token | undefined {
    const t = this.tokens[this.i];
    if (!t) return undefined;
    if (value !== undefined && t.value !== value) return undefined;
    return t;
  }

  private take(value?: string): Token {
    const t = this.tokens[this.i];
    if (!t || (value !== undefined && t.value !== value)) throw new Error(`expected ${value ?? "token"}`);
    this.i++;
    return t;
  }

  private or(): unknown {
    let left = this.and();
    while (this.peek("||")) { this.take("||"); left = { op: "||", left, right: this.and() }; }
    return left;
  }

  private and(): unknown {
    let left = this.not();
    while (this.peek("&&")) { this.take("&&"); left = { op: "&&", left, right: this.not() }; }
    return left;
  }

  private not(): unknown {
    if (this.peek("!")) { this.take("!"); return { op: "!", value: this.not() }; }
    return this.compare();
  }

  private compare(): unknown {
    const left = this.primary();
    const op = this.tokens[this.i];
    if (op && ["==", "!=", "<", ">", "<=", ">="].includes(op.value)) {
      this.take();
      return { op: op.value, left, right: this.primary() };
    }
    if (op && op.kind === "id" && op.value === "in") {
      this.take("in");
      return { op: "in", left, right: this.primary() };
    }
    return left;
  }

  private primary(): unknown {
    const t = this.tokens[this.i];
    if (!t) throw new Error("unexpected end of expression");
    if (t.kind === "str") { this.take(); return { lit: t.value }; }
    if (t.kind === "num") { this.take(); return { lit: Number(t.value) }; }
    if (t.kind === "id") {
      this.take();
      if (t.value === "true") return { lit: true };
      if (t.value === "false") return { lit: false };
      if (t.value === "null") return { lit: null };
      let node: unknown = { path: [t.value] };
      while (this.peek(".")) {
        this.take(".");
        const member = this.take();
        if (member.kind !== "id") throw new Error("expected member name");
        if (this.peek("(")) {
          this.take("(");
          const args: unknown[] = [];
          if (!this.peek(")")) {
            args.push(this.or());
            while (this.peek(",")) { this.take(","); args.push(this.or()); }
          }
          this.take(")");
          node = { call: member.value, target: node, args };
        } else {
          node = { path: [...(node as { path: string[] }).path, member.value] };
        }
      }
      return node;
    }
    if (this.peek("(")) { this.take("("); const e = this.or(); this.take(")"); return e; }
    if (this.peek("[")) {
      this.take("[");
      const items: unknown[] = [];
      if (!this.peek("]")) {
        items.push(this.or());
        while (this.peek(",")) { this.take(","); items.push(this.or()); }
      }
      this.take("]");
      return { array: items };
    }
    throw new Error(`unexpected token ${t.value}`);
  }
}

function evalNode(node: unknown, env: Record<string, unknown>): unknown {
  const n = node as Record<string, any>;
  if ("lit" in n) return n.lit;
  if ("array" in n) return (n.array as unknown[]).map((x) => evalNode(x, env));
  if ("path" in n) {
    let cur: unknown = env;
    for (const key of n.path as string[]) {
      if (cur === null || typeof cur !== "object") return undefined;
      cur = (cur as Record<string, unknown>)[key];
    }
    return cur;
  }
  if ("call" in n) {
    const target = evalNode(n.target, env);
    const args = (n.args as unknown[]).map((a) => evalNode(a, env));
    switch (n.call) {
      case "contains": return typeof target === "string" ? target.includes(String(args[0])) : Array.isArray(target) ? target.includes(args[0]) : false;
      case "startsWith": return typeof target === "string" && target.startsWith(String(args[0]));
      case "endsWith": return typeof target === "string" && target.endsWith(String(args[0]));
      case "matches": try { return typeof target === "string" && new RegExp(String(args[0])).test(target); } catch { return false; }
      case "size": return typeof target === "string" || Array.isArray(target) ? target.length : 0;
      case "lowerAscii": return typeof target === "string" ? target.toLowerCase() : target;
      case "upperAscii": return typeof target === "string" ? target.toUpperCase() : target;
      default: throw new Error(`unsupported method ${n.call}`);
    }
  }
  if ("op" in n) {
    const op = n.op as string;
    if (op === "!") return !evalNode(n.value, env);
    if (op === "&&") return Boolean(evalNode(n.left, env)) && Boolean(evalNode(n.right, env));
    if (op === "||") return Boolean(evalNode(n.left, env)) || Boolean(evalNode(n.right, env));
    const left = evalNode(n.left, env);
    const right = evalNode(n.right, env);
    if (op === "in") return Array.isArray(right) ? right.includes(left) : typeof right === "string" && typeof left === "string" ? right.includes(left) : false;
    if (op === "==") return left === right;
    if (op === "!=") return left !== right;
    if (op === "<") return Number(left) < Number(right);
    if (op === ">") return Number(left) > Number(right);
    if (op === "<=") return Number(left) <= Number(right);
    if (op === ">=") return Number(left) >= Number(right);
  }
  throw new Error("invalid expression");
}

/** Evaluate a verified CEL subset over an Envelope. Throws on syntax errors. */
export function evalCel(src: string, env: Record<string, unknown>): boolean {
  const node = new CelParser(tokenize(src)).parse();
  return Boolean(evalNode(node, env));
}

/** Validate a task template at save time. Returns human-readable errors. */
export function validateTemplate(template: { name?: unknown; steps?: unknown }): string[] {
  const errors: string[] = [];
  if (typeof template.name !== "string" || !template.name.trim()) errors.push("name is required");
  if (!Array.isArray(template.steps) || template.steps.length === 0) {
    errors.push("at least one step is required");
    return errors;
  }
  const ids = new Set<string>();
  const steps = template.steps as Array<{ id?: unknown; kind?: unknown; after?: unknown; question?: unknown }>;
  for (const [index, step] of steps.entries()) {
    if (!step || typeof step.id !== "string" || !step.id.trim()) {
      errors.push(`steps[${index}].id is required`);
      continue;
    }
    if (ids.has(step.id)) errors.push(`steps[${index}].id is duplicated`);
    ids.add(step.id);
    if (step.kind !== "task" && step.kind !== "approval") errors.push(`steps[${index}].kind must be task or approval`);
    if (step.kind === "approval" && typeof step.question !== "string") {
      errors.push(`steps[${index}].question is required for an approval`);
    }
  }
  for (const [index, step] of steps.entries()) {
    if (!Array.isArray(step.after)) continue;
    for (const after of step.after as unknown[]) {
      if (typeof after !== "string" || !ids.has(after)) errors.push(`steps[${index}].after names an unknown step`);
      if (after === step.id) errors.push(`steps[${index}].after cannot name itself`);
    }
  }
  return errors;
}

/** Validate a trigger at save time. Returns human-readable errors. */
export function validateTrigger(trigger: Trigger): string[] {
  const errors: string[] = [];
  if (trigger.kind === "schedule") {
    if (!/^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s*$/.test(trigger.cron)) errors.push("cron must have 5 fields");
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: trigger.tz });
    } catch {
      errors.push(`unknown timezone ${trigger.tz}`);
    }
    if (trigger.overlap !== "skip" && trigger.overlap !== "coalesce" && trigger.overlap !== "queue") errors.push("invalid overlap policy");
    if (trigger.misfire !== "skip" && trigger.misfire !== "runOnce") errors.push("invalid misfire policy");
  }
  if (trigger.kind === "event") errors.push(...validateCel(trigger.when));
  if (trigger.kind === "intent" && trigger.match.when) errors.push(...validateCel(trigger.match.when));
  return errors;
}
