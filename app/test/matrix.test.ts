import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STORY_IDS } from "../stories.ts";
import { EVAL_MODELS, EVAL_SCENARIOS, reportIsWorthWriting } from "../eval/matrix.ts";

/**
 * The eval matrix is only useful if it cannot rot. These checks fail when a
 * scenario loses its model runner, gains a dangling story or test reference, or
 * when a model is listed without the runner loop executing it.
 */

const APP_DIR = join(import.meta.dir, "..");
const RUNNER = readFileSync(join(APP_DIR, "eval/run.ts"), "utf8");

describe("eval matrix", () => {
  test("every scenario has a runner and is executed by the loop", () => {
    const loop = /for \(const scenario of \[([^\]]+)\]\)/.exec(RUNNER);
    expect(loop).not.toBeNull();
    const wired = loop![1]!.split(",").map((name) => name.trim()).filter(Boolean);
    for (const scenario of EVAL_SCENARIOS) {
      expect(RUNNER).toContain(`async function ${scenario.runner}(`);
      expect(wired).toContain(scenario.runner);
    }
    expect(wired).toHaveLength(EVAL_SCENARIOS.length);
  });

  test("evidence resolves to a real story or test file", () => {
    for (const scenario of EVAL_SCENARIOS) {
      expect(scenario.evidence.length).toBeGreaterThan(0);
      for (const evidence of scenario.evidence) {
        if (evidence.story) expect(STORY_IDS).toContain(evidence.story);
        if (evidence.test) expect(existsSync(join(APP_DIR, evidence.test))).toBe(true);
        expect(Boolean(evidence.story) !== Boolean(evidence.test)).toBe(true);
      }
    }
  });

  test("the matrix does not invent stories", () => {
    const referenced = new Set(EVAL_SCENARIOS.flatMap((scenario) =>
      scenario.evidence.flatMap((evidence) => (evidence.story ? [evidence.story] : []))));
    for (const story of referenced) expect(STORY_IDS).toContain(story);
  });

  test("a capacity-blocked run never overwrites the report", () => {
    expect(reportIsWorthWriting([{ scenario: "preflight" }])).toBe(false);
    expect(reportIsWorthWriting([{ scenario: "preflight" }, { scenario: "memory-recall" }])).toBe(true);
  });

  test("the matrix spans several models", () => {
    expect(new Set(EVAL_MODELS).size).toBe(EVAL_MODELS.length);
    expect(EVAL_MODELS.length).toBeGreaterThanOrEqual(3);
    for (const model of EVAL_MODELS) expect(model.trim()).toBe(model);
  });
});
