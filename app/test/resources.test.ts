import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy, TaskId } from "../../contract/index.ts";
import type { Config } from "../server/config.ts";
import { manualClock } from "../server/clock.ts";
import { ConfigRepo } from "../server/configrepo.ts";
import { cronNext, Ledger } from "../server/ledger.ts";
import { evalCel, validateTemplate } from "../server/domain.ts";

/**
 * Views, knowledge, templates, policies and config revisions are exercised on a
 * real ledger and a real directory (and a real local git repository). No model,
 * no network: every check is a deterministic store transition.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
});

function fixture(): { ledger: Ledger; cfg: Config; workspace: ReturnType<Ledger["createWorkspace"]>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "obot-resources-"));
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
  cleanups.push(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  const workspace = ledger.createWorkspace("Resources", "app");
  return { ledger, cfg, workspace, dir };
}

function writeJson(root: string, file: string, value: unknown): void {
  const path = join(root, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

describe("views", () => {
  test("a view is stored, listed and rendered by its CEL filter", () => {
    const { ledger, workspace } = fixture();
    const view = ledger.putView({
      workspace: workspace.id,
      title: "Releases",
      filter: "f.kind == 'said'",
      layout: "board",
      pinnedCards: [{ kind: "markdown", text: "release board" }],
    });
    expect(view.id.startsWith("view_")).toBe(true);
    expect(ledger.listViews(workspace.id).data).toEqual([view]);

    ledger.appendFeedItem({
      workspace: workspace.id,
      agent: workspace.coordinator,
      kind: "said",
      text: "v1 shipped",
      cards: [],
      urgency: "info",
      entry: "ent_1" as never,
    });
    ledger.appendFeedItem({
      workspace: workspace.id,
      agent: workspace.coordinator,
      kind: "decided",
      text: "not a release",
      cards: [],
      urgency: "info",
      entry: "ent_2" as never,
    });
    const cards = ledger.feed(workspace.id).data.filter((item) => evalCel(view.filter, { f: item }));
    expect(cards.map((item) => item.text)).toEqual(["v1 shipped"]);

    // The same id replaces the view; another workspace cannot claim it.
    const replaced = ledger.putView({ id: view.id, workspace: workspace.id, title: "Releases", filter: "f.kind == 'decided'", layout: "table" });
    expect(replaced.id).toBe(view.id);
    expect(ledger.getView(view.id)?.layout).toBe("table");
    const other = ledger.createWorkspace("Other", "app");
    expect(() => ledger.putView({ id: view.id, workspace: other.id, title: "x", filter: "true", layout: "feed" })).toThrow();
  });
});

describe("knowledge", () => {
  test("attachments are references and can be detached", () => {
    const { ledger } = fixture();
    const created = ledger.createKnowledge({
      name: "Store design", kind: "file", ref: "docs/store.md", scope: { kind: "workspace" },
    });
    expect(created.id.startsWith("kn_")).toBe(true);
    expect(ledger.listKnowledge().data).toEqual([created]);
    expect(ledger.getKnowledge(created.id)?.ref).toBe("docs/store.md");
    expect(ledger.removeKnowledge(created.id)).toBe(true);
    expect(ledger.removeKnowledge(created.id)).toBe(false);
    expect(ledger.listKnowledge().data).toEqual([]);
  });
});

describe("templates", () => {
  test("steps must be a DAG and an approval names its question", () => {
    expect(validateTemplate({ name: "", steps: [] })).toContain("name is required");
    expect(validateTemplate({ name: "Release", steps: [{ id: "a", kind: "task" }, { id: "a", kind: "task" }] }))
      .toContain("steps[1].id is duplicated");
    expect(validateTemplate({ name: "Release", steps: [{ id: "a", kind: "task", after: ["ghost"] }] }))
      .toContain("steps[0].after names an unknown step");
    expect(validateTemplate({ name: "Release", steps: [{ id: "gate", kind: "approval" }] }))
      .toContain("steps[0].question is required for an approval");
    expect(validateTemplate({
      name: "Release",
      steps: [
        { id: "build", kind: "task" },
        { id: "gate", kind: "approval", question: "Ship it?", after: ["build"] },
      ],
    })).toEqual([]);
  });

  test("a template round-trips with its steps", () => {
    const { ledger } = fixture();
    const template = ledger.putTemplate({
      id: "tpl_release" as never,
      name: "Release",
      steps: [{ id: "build", kind: "task", agent: "agt_x" as never, role: "role_worker" as never, goal: "build" }],
    });
    expect(ledger.getTemplate(template.id)).toEqual(template);
    expect(ledger.listTemplates().data).toEqual([template]);
  });
});

describe("policies", () => {
  test("observations are labeled once and the stats follow", () => {
    const { ledger, workspace } = fixture();
    const policy = ledger.putPolicy({
      workspace: workspace.id,
      text: "When a deploy fails, wake the coordinator.",
      action: { agent: workspace.coordinator, role: "role_worker", visibility: "silent" },
    });
    expect(policy.mode).toBe("observe");
    expect(policy.version).toBe(1);
    expect(policy.stats).toEqual({ wouldAct: 0, labeled: 0, agreed: 0 });

    const decision = {
      envelope: "env_1", entry: "ent_1" as never,
      outcome: { kind: "dropped", reason: "not-allowed" },
    } as const;
    ledger.recordPolicyObservation(policy.id, "ent_1" as never, decision as never);
    ledger.recordPolicyObservation(policy.id, "ent_1" as never, decision as never);
    expect(ledger.getPolicy(policy.id)?.stats.wouldAct).toBe(1);
    expect(ledger.listPolicyObservations(policy.id).data).toHaveLength(1);

    const labeled = ledger.labelPolicyObservation(policy.id, "ent_1" as never, "agree")!;
    expect(labeled.stats).toEqual({ wouldAct: 1, labeled: 1, agreed: 1 });
    const again = ledger.labelPolicyObservation(policy.id, "ent_1" as never, "disagree")!;
    expect(again.stats).toEqual({ wouldAct: 1, labeled: 1, agreed: 0 });
    expect(ledger.listPolicyObservations(policy.id).data[0]?.label).toBe("disagree");
    expect(ledger.labelPolicyObservation(policy.id, "ent_missing" as never, "agree")).toBeUndefined();

    expect(ledger.setPolicyMode(policy.id, "auto")?.mode).toBe("auto");
    expect(ledger.putPolicy({
      id: policy.id, workspace: workspace.id, text: "edited",
      action: policy.action,
    })?.version).toBe(2);
  });
});

describe("schedules", () => {
  test("weekday and month names resolve like the walkthroughs write them", () => {
    const from = new Date("2026-11-30T09:00:00.000Z"); // a Monday
    const next = cronNext("30 8 * * MON-FRI", from, "Europe/Warsaw");
    expect(next).not.toBeNull();
    // 08:30 Warsaw is 07:30 UTC in winter.
    expect(next!.toISOString()).toBe("2026-12-01T07:30:00.000Z");
    expect(cronNext("0 0 1 JAN *", from, "UTC")!.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(cronNext("30 8 * * MONDAY", from, "UTC")).toBeNull();
    expect(cronNext("not a cron", from, "UTC")).toBeNull();
  });
});

describe("template release", () => {
  test("a done step releases only the steps whose dependencies are done", () => {
    const { ledger, workspace } = fixture();
    const agent = workspace.coordinator;
    const parent = ledger.createTask({
      workspace: workspace.id, agent, role: "role_worker", goal: "Release",
    });
    ledger.updateTask(parent.id, { state: "waiting" });
    const template = ledger.putTemplate({
      id: "tpl_release" as never,
      name: "Release",
      steps: [
        { id: "build", kind: "task", agent, role: "role_worker" as never, goal: "build" },
        { id: "test", kind: "task", agent, role: "role_worker" as never, goal: "test", after: ["build"] },
        { id: "ship", kind: "task", agent, role: "role_worker" as never, goal: "ship", after: ["build", "test"] },
      ],
    });
    const step = (id: string): TaskId => {
      const task = ledger.createTask({
        workspace: workspace.id, agent, role: "role_worker", goal: id, parent: parent.id,
        template: { id: template.id, step: id },
      });
      ledger.updateTask(task.id, { state: "waiting" });
      return task.id;
    };
    const build = step("build");
    const testStep = step("test");
    const ship = step("ship");

    ledger.updateTask(build, { state: "done" });
    expect(ledger.getTask(testStep)?.state).toBe("queued");
    expect(ledger.getTask(ship)?.state).toBe("waiting");
    ledger.updateTask(testStep, { state: "done" });
    expect(ledger.getTask(ship)?.state).toBe("queued");
    ledger.updateTask(ship, { state: "done" });
    expect(ledger.getTask(parent.id)?.state).toBe("done");
  });
});

describe("config as code", () => {
  test("a valid directory activates roles, templates and policies", () => {
    const { ledger, cfg, workspace } = fixture();
    const root = cfg.configRoot!;
    writeJson(root, "roles/reviewer.json", { name: "Reviewer", instructions: "Review the diff." });
    writeJson(root, "templates/ship.json", {
      name: "Ship",
      steps: [{ id: "build", kind: "task", agent: workspace.coordinator, role: "role_worker", goal: "build" }],
    });
    writeJson(root, "policies/deploy.json", {
      workspace: workspace.id,
      text: "Wake on a failed deploy.",
      action: { agent: workspace.coordinator, role: "role_worker", visibility: "normal" },
    });
    const repo = new ConfigRepo(ledger, cfg);
    const revision = repo.sync();
    expect(revision.state).toBe("active");
    expect(revision.errors).toEqual([]);
    expect(revision.commit).toHaveLength(40);
    expect(ledger.getRole("role_reviewer")?.name).toBe("Reviewer");
    expect(ledger.getTemplate("tpl_ship" as never)?.name).toBe("Ship");
    expect(ledger.getPolicy("pol_deploy" as never)?.text).toBe("Wake on a failed deploy.");
    expect(ledger.activeConfigRevision()?.id).toBe(revision.id);
  });

  test("a bad revision fails and the previous active revision stays", () => {
    const { ledger, cfg, workspace } = fixture();
    const root = cfg.configRoot!;
    writeJson(root, "roles/reviewer.json", { name: "Reviewer", instructions: "Review." });
    const repo = new ConfigRepo(ledger, cfg);
    const first = repo.sync();
    expect(first.state).toBe("active");

    writeJson(root, "policies/broken.json", {
      workspace: workspace.id,
      action: { agent: workspace.coordinator, role: "role_worker", visibility: "normal" },
    });
    const failed = repo.sync();
    expect(failed.state).toBe("failed");
    expect(failed.errors).toEqual([{ file: "policies/broken.json", path: "/text", message: "text is required" }]);
    expect(ledger.activeConfigRevision()?.id).toBe(first.id);
    expect(ledger.listConfigRevisions().data[0]?.state).toBe("failed");

    // A dry run reports the change and activates nothing.
    writeJson(root, "policies/broken.json", {
      workspace: workspace.id, text: "A new policy.",
      action: { agent: workspace.coordinator, role: "role_worker", visibility: "normal" },
    });
    const dry = repo.sync({ dryRun: true });
    expect(dry.state).toBe("active");
    expect(dry.changes).toContain("policies/pol_broken");
    expect(ledger.getPolicy("pol_broken" as never)).toBeUndefined();
    expect(repo.sync().state).toBe("active");
    expect(ledger.getPolicy("pol_broken" as never)?.text).toBe("A new policy.");
  });

  test("a git revision is read at the requested commit", () => {
    const { ledger, cfg } = fixture();
    const root = cfg.configRoot!;
    mkdirSync(root, { recursive: true });
    const git = (...args: string[]): string => execFileSync("git", ["-C", root, "-c", "user.email=e2e@obot", "-c", "user.name=e2e", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    writeJson(root, "roles/reviewer.json", { name: "Reviewer", instructions: "First." });
    git("add", ".");
    git("commit", "-q", "-m", "first");
    const first = git("rev-parse", "HEAD");
    writeJson(root, "roles/reviewer.json", { name: "Reviewer", instructions: "Second." });
    git("add", ".");
    git("commit", "-q", "-m", "second");

    const repo = new ConfigRepo(ledger, cfg);
    const revision = repo.sync({ ref: first });
    expect(revision.commit).toBe(first);
    expect(ledger.getRole("role_reviewer")?.instructions.text).toBe("First.");
    expect(repo.sync().commit).toBe(git("rev-parse", "HEAD"));
    expect(ledger.getRole("role_reviewer")?.instructions.text).toBe("Second.");
  });
});
