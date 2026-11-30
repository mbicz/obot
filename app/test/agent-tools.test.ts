import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Action, Agent, CompletionContract, Disposition, Task, Token, WorkspaceId } from "../../contract/index.ts";
import type { Config } from "../server/config.ts";
import { Ledger } from "../server/ledger.ts";
import { manualClock } from "../server/clock.ts";
import { MemoryService } from "../server/memory.ts";
import { AuthorityBroker } from "../server/authority.ts";
import { FakeRuntime, RuntimeRegistry, type RuntimeAdapter } from "../server/runtime.ts";
import { Supervisor } from "../server/supervisor.ts";
import { agentToolSchemas, callAgentTool, resolveAgentCall, type AgentCall, type AgentToolDeps } from "../server/agent-tools.ts";

/**
 * The agent tool surface is exercised against a real ledger, real memory and
 * the real authority broker. No model, no network: every check is a deterministic
 * ledger transition or a refused stale binding.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
});

function config(dir: string): Config {
  return {
    port: 0,
    host: "127.0.0.1",
    dbPath: join(dir, "obot.db"),
    provider: "litellm",
    smallProvider: "litellm",
    litellm: { base: "http://127.0.0.1:1", model: "test-model", key: "test-key" },
    local: { base: "http://127.0.0.1:8080", model: "local", key: "" },
    acpModel: "test-model",
    runtimeDefault: "fake",
    cliPreset: "opencode",
    supervisorTickMs: 20,
    watchdogMs: 60_000,
    leaseMs: 60_000,
    maxConcurrentRuns: 2,
    dreamMs: 0,
    pluginsDir: join(import.meta.dir, "..", "..", "plugins"),
    pollCommand: [],
    pollIntervalMs: 300_000,
    engage: "off",
    workspaceRoot: join(dir, "ws"),
    skillsRoot: join(dir, "skills"),
    skillsCache: join(dir, "skills-cache"),
    authRequired: false,
    envAllow: [],
    vaultKey: undefined,
    actionCommand: undefined,
    model: "test-model",
  } as unknown as Config;
}

interface Fixture {
  ledger: Ledger;
  memory: MemoryService;
  deps: AgentToolDeps;
  workspace: WorkspaceId;
  task: Task;
  agent: Agent;
  call: AgentCall;
  tokenId: Token["id"];
  dir: string;
}

function fixture(input: { agent?: "coordinator" | "worker"; contracts?: CompletionContract[] } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "obot-tools-"));
  const cfg = config(dir);
  const ledger = new Ledger(cfg, cfg.dbPath, manualClock("2026-11-30T10:00:00.000Z"));
  cleanups.push(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  ledger.defaultRole();
  const ws = ledger.createWorkspace("Tools", "app");
  const agentId = input.agent === "coordinator" ? ws.coordinator : ledger.workerFor(ws.id);
  const task = ledger.createTask({
    workspace: ws.id,
    agent: agentId,
    role: (input.agent === "coordinator" ? "role_coordinator" : "role_worker") as never,
    goal: "Ship the tool surface",
    priority: "normal",
    visibility: "normal",
    contracts: input.contracts ?? [],
    mandate: { strength: "explicit", scope: "tool tests", grantedBy: "ent_owner" as never, policyVersion: "v1" },
    createdBy: { trust: "owner" },
  });
  const run = ledger.createRun({
    task: task.id,
    sessionRef: "ses_tools" as never,
    reason: "start",
    holder: "test",
    leaseMs: 60_000,
  });
  const { token } = ledger.createToken({
    name: "run",
    kind: "runner",
    scopes: ["runner"],
    workspaces: [ws.id],
    run: run.id,
    fence: run.lease.fence,
  });
  const resolved = resolveAgentCall(ledger, token.id);
  if (!("call" in resolved)) throw new Error(resolved.error);
  const memory = new MemoryService(ledger);
  const broker = new AuthorityBroker(ledger, cfg);
  const deps: AgentToolDeps = {
    ledger,
    memory,
    act: (request) => broker.act(request),
  };
  return {
    ledger, memory, deps, workspace: ws.id, task, agent: ledger.getAgent(agentId)!,
    call: resolved.call, tokenId: token.id, dir,
  };
}

async function call(f: Fixture, name: string, args: Record<string, unknown>) {
  return callAgentTool(name, args, f.call, f.deps);
}

describe("agent tool schemas and binding", () => {
  test("the generated contract is the tool list, all 17", () => {
    const names = agentToolSchemas().map((tool) => tool.name).sort();
    expect(names).toEqual([
      "act", "ask", "checkpoint", "create_intent", "get_tasks", "handback", "open", "propose_memory",
      "recall", "reply", "report", "say", "schedule_check", "send_input", "spawn_task", "subscribe", "unsubscribe",
    ]);
    for (const tool of agentToolSchemas()) {
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(tool.description?.length ?? 0).toBeGreaterThan(10);
    }
  });

  test("a token without a run is not an agent token", () => {
    const f = fixture();
    const owner = f.ledger.createToken({ name: "owner", kind: "owner", scopes: ["read"], workspaces: "*" });
    expect(resolveAgentCall(f.ledger, owner.token.id)).toEqual({ error: "this token is not bound to a run" });
  });

  test("a superseded fence and an ended run are fence_stale", async () => {
    const f = fixture();
    // Ending the first run makes its token inert; a new run advances the fence.
    f.ledger.endRun(f.call.run.id, f.call.run.lease.fence, { kind: "done", summary: "first" });
    expect(resolveAgentCall(f.ledger, f.tokenId)).toEqual({ error: "fence_stale" });
    const second = f.ledger.createRun({
      task: f.task.id, sessionRef: "ses_second" as never, reason: "recovery", holder: "test", leaseMs: 60_000,
    });
    expect(resolveAgentCall(f.ledger, f.tokenId)).toEqual({ error: "fence_stale" });
    expect(await call(f, "report", { summary: "x", disposition: { kind: "done", summary: "x" } }))
      .toEqual({ error: "fence_stale" });

    const fresh = f.ledger.createToken({
      name: "second", kind: "runner", scopes: ["runner"], workspaces: [f.workspace],
      run: second.id, fence: second.lease.fence,
    });
    expect("call" in resolveAgentCall(f.ledger, fresh.token.id)).toBe(true);
    f.ledger.endRun(second.id, second.lease.fence, { kind: "done", summary: "done" });
    expect(resolveAgentCall(f.ledger, fresh.token.id)).toEqual({ error: "fence_stale" });
  });

  test("the supervisor mints a token bound to the run it starts", async () => {
    const f = fixture();
    // A task with no live run, so the supervisor really opens one.
    const task = f.ledger.createTask({
      workspace: f.workspace,
      agent: f.agent.id,
      role: "role_worker",
      goal: "Run with a run token",
      priority: "normal",
      mandate: { strength: "explicit", scope: "tool tests", grantedBy: "ent_owner" as never, policyVersion: "v1" },
      createdBy: { trust: "owner" },
    });
    const fake = new FakeRuntime(() => '{"disposition":{"kind":"done","summary":"ok"}}');
    let seen: Record<string, string> = {};
    const runtime: RuntimeAdapter = {
      kind: "fake",
      probe: () => fake.probe(),
      open: (spec, ctx) => fake.open(spec, ctx),
      resume: (spec, locator, ctx) => fake.resume(spec, locator, ctx),
      prompt: (spec, handle, text, ctx) => { seen = ctx.env; return fake.prompt(spec, handle, text, ctx); },
      cancel: () => fake.cancel(),
      close: (handle) => fake.close(handle),
    };
    const supervisor = new Supervisor(
      f.ledger,
      new RuntimeRegistry(config(f.dir), {} as never, runtime),
      config(f.dir),
    );
    cleanups.push(() => void supervisor.close());
    await supervisor.startTask(task, "start");
    const run = f.ledger.liveRun(task.id);
    expect(run).toBeDefined();
    // The runner learns the API base and a secret bound to its own run.
    expect(seen.OBOT_API).toBe("http://127.0.0.1:0");
    expect(seen.OBOT_RUN).toBe(run!.id);
    expect(seen.OBOT_FENCE).toBe(String(run!.lease.fence));
    const envToken = f.ledger.tokenBySecret(seen.OBOT_MCP_TOKEN!);
    expect(envToken?.kind).toBe("runner");
    expect(f.ledger.agentBinding(envToken!.id)).toEqual({ run: run!.id, fence: run!.lease.fence });
    const runner = f.ledger.listTokens().data.find((token) => token.kind === "runner" && token.name.includes(run!.id));
    expect(runner).toBeDefined();
    expect(f.ledger.agentBinding(runner!.id)).toEqual({ run: run!.id, fence: run!.lease.fence });
    expect("call" in resolveAgentCall(f.ledger, runner!.id)).toBe(true);
    await supervisor.drain();
    // The ended run makes the minted token inert.
    expect(resolveAgentCall(f.ledger, runner!.id)).toEqual({ error: "fence_stale" });
  });

  test("a report tool call decides the run even without a JSON disposition", async () => {
    const f = fixture();
    const task = f.ledger.createTask({
      workspace: f.workspace,
      agent: f.agent.id,
      role: "role_worker",
      goal: "Report through the tool",
      priority: "normal",
      createdBy: { trust: "owner" },
    });
    // The runtime writes the report and then returns prose with no disposition.
    const fake = new FakeRuntime(() => "I finished the work and wrote it up.");
    const runtime: RuntimeAdapter = {
      kind: "fake",
      probe: () => fake.probe(),
      open: (spec, ctx) => fake.open(spec, ctx),
      resume: (spec, locator, ctx) => fake.resume(spec, locator, ctx),
      prompt: async (spec, handle, text, ctx) => {
        const run = f.ledger.getRun(ctx.run)!;
        f.ledger.reportRun(run.id, run.lease.fence, { kind: "done", summary: "tool said done", result: "artifact" }, "tool said done");
        return fake.prompt(spec, handle, text, ctx);
      },
      cancel: () => fake.cancel(),
      close: (handle) => fake.close(handle),
    };
    const supervisor = new Supervisor(
      f.ledger,
      new RuntimeRegistry(config(f.dir), {} as never, runtime),
      config(f.dir),
    );
    cleanups.push(() => void supervisor.close());
    await supervisor.startTask(task, "start");
    await supervisor.drain();
    const finished = f.ledger.getTask(task.id)!;
    expect(finished.state).toBe("done");
    expect(f.ledger.listRuns(task.id)[0]?.disposition).toEqual({ kind: "done", summary: "tool said done", result: "artifact" });
  });
});

describe("agent tools", () => {
  test("report stores one disposition and names unmet contracts", async () => {
    const f = fixture({ contracts: [{ kind: "ci-green" }] });
    const reported = await call(f, "report", {
      summary: "shipped it",
      disposition: { kind: "done", summary: "shipped it", result: "PR #7" },
    });
    expect(reported).toEqual({ value: { accepted: true, contractFailures: ["ci-green"] } });
    expect(f.ledger.runReport(f.call.run.id)).toMatchObject({
      disposition: { kind: "done", result: "PR #7" }, summary: "shipped it",
    });

    // With an observation the same report has no failures.
    f.ledger.recordObservation({ workspace: f.workspace as never, contract: "ci-green", text: "ci-green: all checks passed", source: "github" });
    expect(await call(f, "report", { summary: "green", disposition: { kind: "done", summary: "green" } }))
      .toEqual({ value: { accepted: true } });
  });

  test("checkpoint verifies assertions against observations", async () => {
    const f = fixture({ contracts: [{ kind: "ci-green" }] });
    f.ledger.recordObservation({
      workspace: f.workspace as never, contract: "ci-green", text: "ci-green branch obot.branch=rl-store", source: "github",
    });
    const result = await call(f, "checkpoint", {
      goal: "Ship it",
      plan: [{ step: "write tests", status: "done" }],
      decisions: [{ text: "SQLite stays" }],
      deadEnds: ["tried a queue"],
      openQuestions: ["who reviews?"],
      next: "open the PR",
      assert: { branch: "rl-store", pr: 99 },
    });
    expect(result.error).toBeUndefined();
    const value = result.value as { entry: string; verification: Array<{ claim: string; result: string }> };
    expect(value.entry.startsWith("ent_")).toBe(true);
    expect(value.verification).toEqual([
      { claim: "branch=rl-store", result: "confirmed" },
      { claim: "pr=99", result: "unverifiable" },
    ]);
    const entry = f.ledger.entryById(value.entry)!;
    expect(String((entry.body as { text?: string }).text)).toContain("open the PR");
    expect(f.ledger.getTask(f.task.id)?.checkpoint).toBe(value.entry as never);
  });

  test("propose_memory, recall and open use the real memory and ledger", async () => {
    const f = fixture();
    f.memory.remember(f.workspace as never, "The store is SQLite in WAL mode.");
    const proposed = await call(f, "propose_memory", {
      path: "decisions/store", text: "Use SQLite WAL for the store.", why: "owner decided",
      scope: { kind: "workspace" },
    });
    const entryId = (proposed.value as { entry: string }).entry;
    const entry = f.ledger.entryById(entryId)!;
    expect(String((entry.body as { text?: string }).text)).toContain("decisions/store");
    expect(String((entry.body as { text?: string }).text)).toContain("owner decided");

    const hits = (await call(f, "recall", { query: "SQLite WAL", limit: 5 })).value as Array<{ kind: string; digest: string }>;
    expect(hits.some((hit) => hit.kind === "note" && hit.digest.includes("SQLite"))).toBe(true);

    const opened = (await call(f, "open", { id: entryId })).value as { text: string; refs: string[] };
    expect(opened.text).toContain("SQLite WAL");
    expect((await call(f, "open", { id: "ent_999999" })).error).toContain("not_found");

    // Paging: an entry longer than one page reports the next page and shortens.
    const long = f.ledger.appendLedgerEntry({
      workspace: f.workspace as never, kind: "note", actor: f.agent.id, text: "x".repeat(6_000),
    });
    const page0 = (await call(f, "open", { id: long.id })).value as { text: string; nextPage: number };
    expect(page0.text).toHaveLength(4_000);
    expect(page0.nextPage).toBe(1);
    const page1 = (await call(f, "open", { id: long.id, page: 1 })).value as { text: string; nextPage?: number };
    expect(page1.text).toHaveLength(2_000);
    expect(page1.nextPage).toBeUndefined();
  });

  test("spawn_task creates a child with a narrowed mandate and starts it", async () => {
    const f = fixture();
    const started: Task[] = [];
    f.deps.start = (task) => { started.push(task); };
    const result = (await call(f, "spawn_task", {
      agent: f.agent.id, role: "role_worker", goal: "Fix repo#42", scope: "repo#42 only",
      visibility: "silent",
    })).value as { task: string };
    const child = f.ledger.getTask(result.task as never)!;
    expect(child.parent).toBe(f.task.id);
    expect(child.goal).toBe("Fix repo#42");
    expect(child.visibility).toBe("silent");
    expect(child.mandate).toMatchObject({ strength: "explicit", scope: "repo#42 only" });
    expect(started.map((task) => task.id)).toEqual([child.id]);

    const listed = (await call(f, "get_tasks", {})).value as Array<{ id: string; state: string }>;
    expect(listed.map((task) => task.id)).toEqual([child.id]);

    const input = (await call(f, "send_input", {
      task: child.id, text: "use the staging target", delivery: "followup", id: "in_child_1",
    })).value as { input: string };
    expect(f.ledger.getInput(input.input as never)?.text).toBe("use the staging target");
    expect((await call(f, "send_input", { task: f.task.id, text: "not mine", delivery: "followup" })).error)
      .toContain("child");
  });

  test("subscribe, unsubscribe and handback", async () => {
    const f = fixture();
    expect((await call(f, "subscribe", { thread: "slack:C1:123" })).value).toEqual({ subscribed: true });
    expect(f.ledger.getTask(f.task.id)?.subscriptions).toContain("slack:C1:123");
    expect((await call(f, "unsubscribe", { thread: "slack:C1:123" })).value).toEqual({ unsubscribed: true });
    expect(f.ledger.getTask(f.task.id)?.subscriptions).toEqual([]);

    const event = f.ledger.appendLedgerEntry({
      workspace: f.workspace as never, kind: "event", actor: "github", text: "a push",
    });
    expect((await call(f, "handback", { entry: event.id, reason: "not my repo" })).value).toEqual({ accepted: true });
    const handback = f.ledger.entriesForWorkspace(f.workspace).find((entry) =>
      String((entry.body as { text?: string }).text).startsWith("HANDED BACK"));
    expect(handback?.refs).toContain(event.id);
    expect((await call(f, "handback", { entry: "ent_999999", reason: "x" })).error).toContain("workspace");
  });

  test("schedule_check and create_intent write real triggers", async () => {
    const f = fixture();
    const check = (await call(f, "schedule_check", {
      at: "2026-11-30T14:00:00.000Z", reason: "see if the flake fix landed", wakeOn: ["github:o/r:pr:57"],
    })).value as { trigger: string };
    expect(f.ledger.getTrigger(check.trigger as never)).toMatchObject({
      kind: "check", task: f.task.id, reason: "see if the flake fix landed", wakeOn: ["github:o/r:pr:57"],
    });
    expect((await call(f, "schedule_check", { at: "not-a-date", reason: "x" })).error).toContain("ISO");

    const intent = (await call(f, "create_intent", {
      keywords: ["deploy", "rollback"], remind: "Ask whether the deploy landed", fireBudget: 2,
    })).value as { trigger: string };
    const trigger = f.ledger.getTrigger(intent.trigger as never)!;
    expect(trigger).toMatchObject({ kind: "intent", remind: "Ask whether the deploy landed", fireBudget: 2, fired: 0 });
    expect(trigger.kind === "intent" ? trigger.match.keywords : []).toEqual(["deploy", "rollback"]);
  });

  test("ask opens one attention and say writes the feed", async () => {
    const f = fixture({ agent: "coordinator" });
    const asked = (await call(f, "ask", {
      question: "Ship to staging or production?", options: ["staging", "production"], urgency: "action",
    })).value as { attention: string };
    expect(f.ledger.getAttention(asked.attention as never)).toMatchObject({
      task: f.task.id, kind: "question", state: "open", options: ["staging", "production"],
    });

    const said = (await call(f, "say", { text: "The checklist is ready for review." })).value as { entry: string };
    expect(f.ledger.entryById(said.entry)?.kind).toBe("output");
    const feed = f.ledger.feed(f.workspace as never).data;
    expect(feed.some((item) => item.text.includes("checklist"))).toBe(true);
    expect((await call(f, "say", { text: Array.from({ length: 120 }, () => "word").join(" ") })).error)
      .toContain("100 words");

    // A worker that is not followed cannot post to the feed.
    const worker = fixture({ agent: "worker" });
    expect((await call(worker, "say", { text: "hello" })).error).toContain("coordinator");
  });

  test("reply queues a durable channel delivery once per id", async () => {
    const f = fixture();
    const first = (await call(f, "reply", {
      thread: "slack:C123:1700000000.000", text: "On it.", purpose: "ack", id: "reply_1",
    })).value as { delivery: string };
    const again = (await call(f, "reply", {
      thread: "slack:C123:1700000000.000", text: "On it.", purpose: "ack", id: "reply_1",
    })).value as { delivery: string };
    expect(again.delivery).toBe(first.delivery);
    expect(f.ledger.listReplies({ task: f.task.id })).toHaveLength(1);
    expect(f.ledger.listReplies({ task: f.task.id })[0]).toMatchObject({
      plugin: "slack", address: "C123:1700000000.000", purpose: "ack", state: "pending", text: "On it.",
    });
    expect((await call(f, "reply", { thread: "slack:C1", text: "x", purpose: "nope", id: "reply_2" })).error)
      .toContain("purpose");
  });

  test("act goes through the real broker and keeps its state", async () => {
    const f = fixture();
    const allowed = (await call(f, "act", {
      class: "read", target: "notes/store", payload: {}, idempotencyKey: "act_read_1",
    })).value as { action: string; state: string };
    expect(allowed.state).toBe("unknown"); // no executor is configured in this fixture
    expect(f.ledger.getAction(allowed.action as never)?.class).toBe("read");

    const gated = (await call(f, "act", {
      class: "merge", target: "acme/obot#7", payload: {}, idempotencyKey: "act_merge_1",
    })).value as { action: string; state: string };
    expect(gated.state).toBe("pending-approval");
    const action = f.ledger.getAction(gated.action as never) as Action;
    expect(action.attention).toBeDefined();
    expect(f.ledger.getAttention(action.attention! as never)?.kind).toBe("permission");
  });

  test("an unknown tool and a malformed disposition are text errors, not throws", async () => {
    const f = fixture();
    expect(await call(f, "teleport", {})).toEqual({ error: "unknown tool teleport" });
    expect((await call(f, "report", { summary: "x", disposition: { kind: "invented" } })).error)
      .toContain("disposition.kind");
    expect((await call(f, "report", { summary: "x", disposition: "done" })).error).toContain("object");
    expect((await call(f, "schedule_check", { at: "2026-11-30T14:00:00.000Z" })).error).toContain("reason");
  });

  test("a reported disposition survives as the run's one report", async () => {
    const f = fixture();
    await call(f, "report", { summary: "blocked", disposition: { kind: "quiet", reason: "nothing changed" } });
    const second = await call(f, "report", {
      summary: "done", disposition: { kind: "done", summary: "done" } as Disposition,
    });
    expect(second.value).toEqual({ accepted: true });
    expect(f.ledger.runReport(f.call.run.id)?.disposition).toEqual({ kind: "done", summary: "done" });
  });
});
