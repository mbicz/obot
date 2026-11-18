import { Environment } from "@marcbachmann/cel-js";
import type { Envelope } from "./envelope";

/**
 * Per-workspace admission rule (DeepSeek "programmatic policy" fast path).
 * First matching rule wins; no match means ignore.
 *  - ignore:    drop without a model call
 *  - explicit:  only events that address an agent (@mention, DM, review request)
 *  - candidate: every matching event goes to the router's semantic slow path
 */
export interface Rule {
  id: string;
  when: string;
  mode: "ignore" | "explicit" | "candidate";
}

export type Disposition =
  | { kind: "dropped"; reason: "self" | "duplicate" }
  | { kind: "delivered"; sessions: string[]; via: string[] }
  | { kind: "filtered"; rule: string | null }
  | { kind: "decide"; strength: "explicit" | "inferred"; rule: string };

const env = new Environment().registerVariable("e", "map");

interface CompiledRule extends Rule {
  test: (ctx: { e: Envelope }) => unknown;
}

/**
 * CEL `matches()` is specified as RE2 but this evaluator uses JS RegExp, so RE2-only
 * syntax such as inline `(?i)` type-checks and then throws at evaluation time, possibly
 * days later on the first event that reaches the branch. Compile literals at load instead.
 */
const MATCHES_LITERAL = /\.matches\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g;

/** Compile and type-check rules at config load so a bad expression never reaches runtime. */
export function compileRules(rules: Rule[]): CompiledRule[] {
  return rules.map((r) => {
    const checked = env.check(r.when);
    if (!checked.valid) {
      throw new Error(`rule ${r.id}: ${checked.error?.message ?? "invalid CEL"}`);
    }
    for (const m of r.when.matchAll(MATCHES_LITERAL)) {
      const pattern = JSON.parse(`"${m[1]}"`) as string;
      try {
        new RegExp(pattern, "u");
      } catch {
        throw new Error(`rule ${r.id}: regex ${JSON.stringify(pattern)} is not portable (use lowerAscii() instead of (?i))`);
      }
    }
    const parsed = env.parse(r.when);
    return { ...r, test: (ctx) => parsed(ctx) };
  });
}

/** Thread key -> live worker session ids. Many-to-many, owned by the thread side. */
export class Subscriptions {
  #byThread = new Map<string, Set<string>>();

  subscribe(thread: string, session: string): void {
    let set = this.#byThread.get(thread);
    if (!set) this.#byThread.set(thread, (set = new Set()));
    set.add(session);
  }

  unsubscribe(thread: string, session: string): void {
    this.#byThread.get(thread)?.delete(session);
  }

  match(threads: string[]): { sessions: string[]; via: string[] } {
    const sessions = new Set<string>();
    const via: string[] = [];
    for (const t of threads) {
      const set = this.#byThread.get(t);
      if (!set || set.size === 0) continue;
      via.push(t);
      for (const s of set) sessions.add(s);
    }
    return { sessions: [...sessions], via };
  }
}

export class FastPath {
  #seen = new Set<string>();
  readonly #rules: CompiledRule[];

  constructor(rules: Rule[], readonly subs: Subscriptions) {
    this.#rules = compileRules(rules);
  }

  route(e: Envelope): Disposition {
    if (e.actor.isSelf) return { kind: "dropped", reason: "self" };
    if (this.#seen.has(e.id)) return { kind: "dropped", reason: "duplicate" };
    this.#seen.add(e.id);

    // Pass-through: a person's message on a subscribed thread (home or correlated)
    // goes straight to the owning worker sessions with no router decision.
    const hit = this.subs.match(e.threads);
    if (hit.sessions.length > 0 && !e.actor.isBot) {
      return { kind: "delivered", ...hit };
    }

    for (const r of this.#rules) {
      if (r.test({ e }) !== true) continue;
      if (r.mode === "ignore") return { kind: "filtered", rule: r.id };
      if (r.mode === "explicit" && !e.addressed) return { kind: "filtered", rule: r.id };
      return { kind: "decide", strength: e.addressed ? "explicit" : "inferred", rule: r.id };
    }
    return { kind: "filtered", rule: null };
  }
}
