import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Supervisor, type LoopEvent } from "../src/supervisor";

const FAKE = ["bun", join(import.meta.dir, "fake-agent.ts")];
const T0 = Date.parse("2026-11-17T00:00:00Z");
const MIN = 60_000;

let open: Supervisor[] = [];
afterEach(async () => {
  for (const s of open) await s.close().catch(() => {});
  open = [];
});

function setup(load: boolean, opts: { maxAttempts?: number; persist?: "receipt" | "complete" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "obot-s2-"));
  const env = { FAKE_STATE: join(dir, "agent"), FAKE_LOAD: load ? "1" : "0", FAKE_PERSIST: opts.persist ?? "receipt" };
  const events: LoopEvent[] = [];
  let waiters: Array<{ match: (e: LoopEvent) => boolean; resolve: () => void }> = [];
  const make = () => {
    const sup = new Supervisor(join(dir, "obot.sqlite"), {
      backoffMs: () => 0,
      maxAttempts: opts.maxAttempts,
      onEvent: (e) => {
        events.push(e);
        const hit = waiters.filter((w) => w.match(e));
        waiters = waiters.filter((w) => !w.match(e));
        for (const w of hit) w.resolve();
      },
    });
    open.push(sup);
    return sup;
  };
  /** Register before triggering the action, then await the returned promise. */
  const waitFor = (loop: number, kind: LoopEvent["kind"]) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    waiters.push({ match: (e) => e.loop === loop && e.kind === kind, resolve });
    return promise;
  };
  const sessionLog = (sessionId: string): string[] =>
    JSON.parse(readFileSync(join(env.FAKE_STATE, `${sessionId}.json`), "utf8"));
  const of = (loop: number, kind: LoopEvent["kind"]) =>
    events.filter((e) => e.loop === loop && e.kind === kind).map((e) => e.detail ?? "");
  return { make, env, waitFor, sessionLog, of };
}

test("scheduled ambient bot keeps memory outside the session and passes it by reference", async () => {
  const { make, env, of } = setup(false);
  const sup = make();
  sup.upsertBot(
    {
      id: "scout",
      soul: "Watches the repo.",
      command: FAKE,
      cwd: tmpdir(),
      env,
      schedule: "*/5 * * * *",
      task: "Check in. DO:remember checked",
    },
    T0,
  );

  await sup.tick(T0 + 5 * MIN);
  await sup.drain();
  await sup.tick(T0 + 5 * MIN); // same slot: must not fire again
  await sup.tick(T0 + 10 * MIN);
  await sup.drain();

  const runs = sup.loopsOf("scout");
  expect(runs).toHaveLength(2);
  expect(runs[0]!.state).toBe("done");
  expect(runs[1]!.session_id).not.toBe(runs[0]!.session_id);
  // The second run is a fresh session (no history), yet it carries the first run's memory by id.
  expect(of(runs[1]!.id, "turn_ended")[0]).toContain("SEEN:m1 HISTORY:0");
  expect(sup.memory("scout").map((m) => m.text)).toEqual(["checked", "checked"]);

  // Missed slots collapse into one catch-up run.
  await sup.tick(T0 + 60 * MIN);
  await sup.drain();
  expect(sup.loopsOf("scout")).toHaveLength(3);
});

test("a killed coding session resumes by session/load and gets the steer it missed", async () => {
  const { make, env, waitFor, sessionLog, of } = setup(true);
  const sup = make();
  sup.upsertBot({ id: "coder", soul: "Ships features.", command: FAKE, cwd: tmpdir(), env });
  const loop = sup.startLoop("coder", "Implement feature X. HANG");

  const active = waitFor(loop, "active");
  await sup.tick();
  await active; // the agent has the prompt and is working
  const sessionId = sup.loop(loop).session_id!;
  sup.steer(loop, "Alice on Slack: drop the auth change");
  const recovering = waitFor(loop, "recovering");
  sup.runner(loop)!.kill();
  await recovering;
  expect(sup.loop(loop)).toMatchObject({ state: "recovering", attempts: 1 });

  await sup.tick();
  await sup.drain();

  expect(of(loop, "opened")).toEqual(["fresh", "resume"]);
  expect(sup.loop(loop)).toMatchObject({ state: "idle", attempts: 0, session_id: sessionId });
  expect(of(loop, "turn_ended")[0]).toContain("HISTORY:1");
  expect(sessionLog(sessionId).at(-1)).toContain("MESSAGE: Alice on Slack: drop the auth change");
  expect(sup.runner(loop)).toBeUndefined(); // idle loops hold no process
});

test("a request the agent lost when killed is re-sent on resume", async () => {
  // omp resumes the session by id but has no trace of a request killed in its first moments.
  const { make, env, waitFor, sessionLog, of } = setup(true, { persist: "complete" });
  const sup = make();
  sup.upsertBot({ id: "coder", soul: "Ships features.", command: FAKE, cwd: tmpdir(), env });
  const loop = sup.startLoop("coder", "Implement feature Z. HANG");
  const active = waitFor(loop, "active");
  await sup.tick();
  await active;
  const recovering = waitFor(loop, "recovering");
  sup.runner(loop)!.kill();
  await recovering;

  await sup.tick();
  await sup.drain();

  expect(of(loop, "opened")).toEqual(["fresh", "resume"]);
  expect(of(loop, "turn_ended")[0]).toContain("HISTORY:0"); // the agent really had lost it
  const resumed = sessionLog(sup.loop(loop).session_id!)[0]!;
  expect(resumed).toContain("here it is again");
  expect(resumed).toContain("TASK: Implement feature Z. HANG");
  expect(sup.loop(loop)).toMatchObject({ state: "idle", inflight: null });
});

test("an agent without loadSession is rebuilt from memory and the last report", async () => {
  const { make, env, sessionLog, of } = setup(false);
  const sup = make();
  sup.upsertBot({ id: "coder", soul: "Ships features.", command: FAKE, cwd: tmpdir(), env });
  const loop = sup.startLoop("coder", "Implement feature Y. DO:remember chose-sqlite");
  await sup.tick();
  await sup.drain();
  const firstSession = sup.loop(loop).session_id!;

  sup.steer(loop, "CI failed on the PR");
  await sup.tick();
  await sup.drain();

  const after = sup.loop(loop);
  expect(after.session_id).not.toBe(firstSession);
  expect(of(loop, "opened")).toEqual(["fresh", "rebuild"]);
  expect(of(loop, "turn_ended")[1]).toContain("SEEN:m1 HISTORY:0");
  const prompt = sessionLog(after.session_id!)[0]!;
  expect(prompt).toContain("[m1] (fact) chose-sqlite");
  expect(prompt).toContain("Last report: waiting: nothing to do");
  expect(prompt).toContain("MESSAGE: CI failed on the PR");
});

test("a crash-looping session stops after maxAttempts and is marked failed", async () => {
  // No loadSession: every rebuild re-sends the task, so the agent crashes every time.
  const { make, env, of } = setup(false, { maxAttempts: 2 });
  const sup = make();
  sup.upsertBot({ id: "coder", soul: "Ships features.", command: FAKE, cwd: tmpdir(), env });
  const loop = sup.startLoop("coder", "CRASH");
  for (let i = 0; i < 4; i++) {
    await sup.tick();
    await sup.drain();
  }
  expect(sup.loop(loop)).toMatchObject({ state: "failed", attempts: 3 });
  expect(of(loop, "recovering")).toHaveLength(2);
  expect(of(loop, "failed")).toHaveLength(1);
});

test("a new supervisor on the same store recovers loops the old one left running", async () => {
  const { make, env, waitFor, of } = setup(true);
  const first = make();
  first.upsertBot({ id: "coder", soul: "Ships features.", command: FAKE, cwd: tmpdir(), env });
  const loop = first.startLoop("coder", "Long task. HANG");
  const active = waitFor(loop, "active");
  await first.tick();
  await active;
  await first.close();

  const second = make();
  expect(second.loop(loop).state).toBe("running");
  await second.tick();
  await second.drain();
  expect(second.loop(loop).state).toBe("idle");
  expect(of(loop, "opened")).toEqual(["fresh", "resume"]);
  expect(of(loop, "turn_ended")[0]).toContain("HISTORY:1");
});

test("a coder bot spawns child loops and sees their state by reference on its next run", async () => {
  const { make, env, of } = setup(false);
  const sup = make();
  sup.upsertBot(
    {
      id: "coder",
      soul: "Delivers features.",
      command: FAKE,
      cwd: tmpdir(),
      env,
      schedule: "0 * * * *",
      task: "Plan. DO:spawn worker:build-a DO:spawn worker:build-b",
    },
    T0,
  );
  sup.upsertBot({ id: "worker", soul: "Implements one task.", command: FAKE, cwd: tmpdir(), env });

  await sup.tick(T0 + 60 * MIN); // coder run 1 spawns two workers
  await sup.drain();
  await sup.tick(T0 + 61 * MIN); // workers run and finish
  await sup.drain();
  const workers = sup.loopsOf("worker");
  expect(workers.map((w) => w.state)).toEqual(["done", "done"]);
  expect(workers.every((w) => w.parent_bot === "coder")).toBe(true);

  await sup.tick(T0 + 120 * MIN); // coder run 2
  await sup.drain();
  const coderRuns = sup.loopsOf("coder");
  const refs = workers.map((w) => `L${w.id}`).reverse().join(",");
  expect(of(coderRuns[1]!.id, "turn_ended")[0]).toContain(`SEEN:${refs}`);
});
