/**
 * The eval matrix: which models run which behaviours, and what proves each
 * behaviour without a model.
 *
 * `app/eval/run.ts` executes this matrix against the real inference endpoint.
 * Every scenario also names deterministic evidence — a user story in
 * `app/test/stories.test.ts` or a unit suite — so a model result is always
 * anchored to a CPU-verifiable check. `app/test/matrix.test.ts` fails when the
 * matrix, the runner and the evidence drift apart.
 */
export interface EvalEvidence {
  /** Story id from `app/stories.ts`. */
  story?: string;
  /** Test file, relative to `app/`. */
  test?: string;
}

export interface EvalScenario {
  name: string;
  /** The function in `run.ts` that executes the scenario. */
  runner: string;
  /** What the model is expected to do, in one line. */
  behaviour: string;
  evidence: EvalEvidence[];
}

export const EVAL_MODELS = [
  "deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash-ds41f",
  "glm5.3-flash",
  "qwen3.8-flash-next",
];

export const EVAL_SCENARIOS: EvalScenario[] = [
  {
    name: "subscription-intake",
    runner: "scenarioSubscription",
    behaviour: "A subscribed bot owns a task built from the event, with no model call for routing.",
    evidence: [{ story: "event-becomes-work" }],
  },
  {
    name: "mention-routing",
    runner: "scenarioMention",
    behaviour: "An @mention reaches that bot, and the coordinator still answers.",
    evidence: [{ story: "first-conversation" }, { test: "test/core.test.ts" }],
  },
  {
    name: "coordinator-default",
    runner: "scenarioCoordinator",
    behaviour: "A plain message gets one coordinator reply, not a broadcast.",
    evidence: [{ story: "first-conversation" }],
  },
  {
    name: "spawn-on-request",
    runner: "scenarioSpawn",
    behaviour: "Asking for a second bot spawns it and strips the control block.",
    evidence: [{ test: "test/core.test.ts" }],
  },
  {
    name: "configure-from-room",
    runner: "scenarioConfigure",
    behaviour: "A room request attaches a skill and a subscription to a bot.",
    evidence: [{ test: "test/core.test.ts" }],
  },
  {
    name: "child-agent",
    runner: "scenarioChild",
    behaviour: "A named child agent is created under the right parent.",
    evidence: [{ test: "test/core.test.ts" }],
  },
  {
    name: "memory-recall",
    runner: "scenarioRecall",
    behaviour: "A fact from an earlier turn is recalled in a later one.",
    evidence: [{ story: "first-conversation" }, { test: "test/core.test.ts" }],
  },
];

export const EVAL_SCENARIO_NAMES = EVAL_SCENARIOS.map((scenario) => scenario.name);

/**
 * A run where every model was capacity-blocked is an infrastructure finding,
 * not new behaviour evidence: it must not overwrite the last real report.
 */
export function reportIsWorthWriting(results: Array<{ scenario: string }>): boolean {
  return results.some((result) => result.scenario !== "preflight");
}
