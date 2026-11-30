import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../server/config.ts";
import { manualClock } from "../server/clock.ts";
import { Ledger } from "../server/ledger.ts";
import { demonstration, recordRunSkill, skillIdFor } from "../server/record.ts";
import { SkillStore } from "../server/skills.ts";

/**
 * A recorded demonstration is a finished run turned into an ordinary skill
 * bundle: steps from the transcript, result from the disposition, written to
 * the same skills root. Nothing here calls a model or the network.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
});

function fixture(): { ledger: Ledger; skills: SkillStore; dir: string; workspace: ReturnType<Ledger["createWorkspace"]> } {
  const dir = mkdtempSync(join(tmpdir(), "obot-record-"));
  const cfg = {
    port: 0,
    host: "127.0.0.1",
    dbPath: join(dir, "obot.db"),
    workspaceRoot: join(dir, "ws"),
    configRoot: join(dir, "config"),
    skillsRoot: join(dir, "skills"),
    skillsCache: join(dir, "skills-cache"),
    pluginsDir: join(dir, "plugins"),
    pollCommand: [],
    pollIntervalMs: 300_000,
    envAllow: [],
    runtimeDefault: "fake",
    provider: "litellm",
    litellm: { base: "http://127.0.0.1:1", model: "test", key: "test" },
    local: { base: "http://127.0.0.1:8080", model: "local", key: "" },
    acpModel: "test",
  } as unknown as Config;
  const ledger = new Ledger(cfg, cfg.dbPath, manualClock("2026-11-30T10:00:00.000Z"));
  ledger.defaultRole();
  const skills = new SkillStore(cfg.skillsRoot, cfg.skillsCache);
  cleanups.push(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ledger, skills, dir, workspace: ledger.createWorkspace("Record", "app") };
}

describe("skill id", () => {
  test("a human name becomes a valid slug and never starts with a dash", () => {
    expect(skillIdFor("Release the app", "fallback")).toBe("skill_release-the-app");
    expect(skillIdFor("  ---  ", "recorded-abc12345")).toBe("skill_recorded-abc12345");
    expect(skillIdFor("Über deploy", "fallback")).toBe("skill_uber-deploy");
  });
});

describe("demonstration", () => {
  test("steps come from the transcript and the result from the disposition", () => {
    const draft = demonstration({
      name: "Ship the release",
      goal: "Ship 1.2.3",
      disposition: { kind: "done", summary: "shipped", result: "tag v1.2.3" },
      transcript: [
        { kind: "session", text: "opened" },
        { kind: "tool", text: "git push" },
        { kind: "tool", text: "git push" },
        { kind: "tool", text: "" },
      ],
    });
    expect(draft.description).toBe("Recorded from a finished run: Ship 1.2.3");
    expect(draft.instructions).toContain("1. [session] opened");
    expect(draft.instructions).toContain("2. [tool] git push");
    expect(draft.instructions.match(/git push/g)).toHaveLength(1);
    expect(draft.instructions).toContain("## Result\nshipped\n\ntag v1.2.3");
  });

  test("long transcripts are capped and long lines are clipped", () => {
    const draft = demonstration({
      name: "Long",
      description: "Use for long runs.",
      goal: "go",
      transcript: Array.from({ length: 60 }, (_, index) => ({ kind: "tool", text: `${index} ${"x".repeat(500)}` })),
    });
    expect(draft.description).toBe("Use for long runs.");
    expect(draft.instructions.split("\n").filter((line) => /^\d+\. /.test(line))).toHaveLength(40);
    expect(draft.instructions).toContain("…");
  });
});

describe("record a run", () => {
  test("a finished run becomes a bundle on disk", () => {
    const { ledger, skills, dir, workspace } = fixture();
    const task = ledger.createTask({ workspace: workspace.id, agent: workspace.coordinator, role: "role_worker", goal: "Ship 1.2.3" });
    const run = ledger.createRun({ task: task.id, sessionRef: "sess_record_1" as never, reason: "start", holder: "test", leaseMs: 60_000 });
    ledger.appendTranscript(run.session, "tool", "git push origin main");
    ledger.appendTranscript(run.session, "message", "CI is green");
    ledger.endRun(run.id, run.lease.fence, { kind: "done", summary: "shipped" });

    const result = recordRunSkill(ledger, skills, { run: run.id, name: "Ship the release" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.bundle.id).toBe("skill_ship-the-release");
    expect(result.value.bundle.name).toBe("Ship the release");
    expect(result.value.bundle.instructions).toContain("# Ship the release");
    expect(result.value.bundle.instructions).toContain("[tool] git push origin main");
    expect(result.value.bundle.instructions).toContain("shipped");
    expect(existsSync(join(dir, "skills/skill_ship-the-release/SKILL.md"))).toBe(true);
    expect(readFileSync(join(dir, "skills/skill_ship-the-release/SKILL.md"), "utf8")).toContain("## Steps");
    expect(skills.get("skill_ship-the-release")?.name).toBe("Ship the release");
  });

  test("an unknown run and an empty transcript are refused", () => {
    const { ledger, skills, workspace } = fixture();
    expect(recordRunSkill(ledger, skills, { run: "run_missing", name: "x" }))
      .toEqual({ ok: false, code: "not_found", message: "Run not found" });

    const task = ledger.createTask({ workspace: workspace.id, agent: workspace.coordinator, role: "role_worker", goal: "Empty" });
    const run = ledger.createRun({ task: task.id, sessionRef: "sess_record_empty" as never, reason: "start", holder: "test", leaseMs: 60_000 });
    expect(recordRunSkill(ledger, skills, { run: run.id, name: "Empty" }))
      .toEqual({ ok: false, code: "bad_request", message: "The run has no transcript to record" });
    expect(recordRunSkill(ledger, skills, { run: run.id, name: "  " }).ok).toBe(false);
  });
});
