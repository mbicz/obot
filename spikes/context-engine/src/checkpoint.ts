import type { Checkpoint } from "../../../contract/obot";

/**
 * Stand-in for the `checkpoint` MCP tool: obot asks for JSON in the agent's reply.
 * The product passes the same shape as tool input.
 */
export const CHECKPOINT_REQUEST = `CHECKPOINT REQUEST from obot. Your session is about to be replaced by a fresh one that will only see what you write now plus obot's ledger. Reply with ONLY one JSON object, no prose, no code fence:
{"goal": string, "plan": [{"step": string, "status": "done"|"doing"|"todo"|"dropped"}], "decisions": [{"text": string}], "deadEnds": [string], "openQuestions": [string], "next": string, "assert": {"branch"?: string, "pr"?: number, "ci"?: "pending"|"passing"|"failing"}}
Put every fact the next session needs (names, codes, choices, constraints) into decisions. Put approaches you tried that failed into deadEnds.`;

export type CheckpointInput = Omit<Checkpoint, "artifacts" | "verification"> & { assert?: Checkpoint["artifacts"] };

export function parseCheckpoint(text: string): CheckpointInput {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`no JSON object in checkpoint reply: ${text.slice(0, 200)}`);
  const raw: unknown = JSON.parse(text.slice(start, end + 1));
  if (!raw || typeof raw !== "object" || !("goal" in raw) || !("next" in raw)) throw new Error("checkpoint missing goal/next");
  const r = raw as Partial<CheckpointInput> & { goal: string; next: string };
  return {
    goal: String(r.goal),
    plan: Array.isArray(r.plan) ? r.plan : [],
    decisions: Array.isArray(r.decisions) ? r.decisions.map((d) => (typeof d === "string" ? { text: d } : d)) : [],
    deadEnds: Array.isArray(r.deadEnds) ? r.deadEnds.map(String) : [],
    openQuestions: Array.isArray(r.openQuestions) ? r.openQuestions.map(String) : [],
    next: String(r.next),
    assert: r.assert,
  };
}

/** Artifacts come from observations, never from the agent. Assertions are checked against them. */
export function verify(input: CheckpointInput, observations: Record<string, string>): Checkpoint {
  const verification: Checkpoint["verification"] = [];
  for (const [k, v] of Object.entries(input.assert ?? {})) {
    if (v === undefined) continue;
    const seen = observations[k];
    verification.push({
      claim: `${k}=${v}`,
      result: seen === undefined ? "unverifiable" : String(seen) === String(v) ? "confirmed" : "contradicted",
    });
  }
  const artifacts: Checkpoint["artifacts"] = {};
  if (observations.branch) artifacts.branch = observations.branch;
  if (observations.head) artifacts.head = observations.head;
  if (observations.pr) artifacts.pr = Number(observations.pr);
  if (observations.ci === "pending" || observations.ci === "passing" || observations.ci === "failing") artifacts.ci = observations.ci;
  return {
    goal: input.goal,
    plan: input.plan,
    decisions: input.decisions,
    deadEnds: input.deadEnds,
    openQuestions: input.openQuestions,
    next: input.next,
    artifacts,
    verification,
  };
}
