#!/usr/bin/env bun

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runUiHarness } from "../../../../app/test/ui.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const APP = join(ROOT, "app");
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
const RUN = join(ROOT, ".artifacts", "verify-obot", runId);
const SCRATCH = join(RUN, "scratch");
const DB = join(SCRATCH, "verify.db");
mkdirSync(SCRATCH, { recursive: true });

interface Child {
  proc: ReturnType<typeof Bun.spawn>;
  logs: Promise<void>;
}

const children: Child[] = [];
let inference: ReturnType<typeof Bun.serve> | undefined;
let verdict = "VERIFIED";
let failure = "";
let cleanup: Record<string, unknown> = {};
const checks: string[] = [];
const actions: string[] = [];
let doctor: Record<string, unknown> = {};
let ui: Awaited<ReturnType<typeof runUiHarness>> | undefined;
let history: Array<Record<string, unknown>> = [];
let feed: Array<Record<string, unknown>> = [];
let ambient: Record<string, unknown> = {};
let inferenceRequests = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) throw new Error(`${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
  checks.push(name);
}

function reservePort(): number {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = socket.port;
  socket.stop(true);
  return port;
}

function start(name: string, script: string, env: Record<string, string>): Child {
  const proc = Bun.spawn(["bun", script], {
    cwd: APP,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new Response(proc.stdout).text();
  const stderr = new Response(proc.stderr).text();
  const logs = Promise.all([stdout, stderr]).then(([out, err]) => {
    writeFileSync(join(RUN, `${name}.stdout.log`), out);
    writeFileSync(join(RUN, `${name}.stderr.log`), err);
  });
  const child = { proc, logs };
  children.push(child);
  return child;
}

async function waitForHealth(api: string, child: Child): Promise<Record<string, any>> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.proc.exitCode !== null) throw new Error(`backend exited before readiness with code ${child.proc.exitCode}`);
    try {
      const response = await fetch(`${api}/v1/health`);
      if (response.ok) return await response.json();
    } catch {
      // The socket may not be listening yet.
    }
    await Bun.sleep(100);
  }
  throw new Error("backend did not become healthy within 20s");
}

async function main(): Promise<void> {
  inference = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return new Response("Not Found", { status: 404 });
      }
      const body = await req.json() as { messages?: Array<{ content?: string }> };
      inferenceRequests++;
      const prompt = body.messages?.at(-1)?.content ?? "";
      const token = /Reply with exactly ([A-Za-z0-9-]+)/.exec(prompt)?.[1];
      return Response.json({
        choices: [{ message: { content: token ?? "deterministic verification reply" } }],
        usage: { verification: true },
      });
    },
  });
  const inferenceBase = `${inference.url.toString().replace(/\/$/, "")}/v1`;
  const apiPort = reservePort();
  const webPort = reservePort();
  const api = `http://127.0.0.1:${apiPort}`;
  const web = `http://127.0.0.1:${webPort}`;
  actions.push(`Launch backend ${api} with empty database ${DB} and separate web process ${web}`);

  const apiChild = start("api", "server/index.ts", {
    OBOT_PORT: String(apiPort),
    OBOT_DB: DB,
    OBOT_PROVIDER: "litellm",
    OBOT_LITELLM_BASE: inferenceBase,
    OBOT_LITELLM_KEY: "verification-only",
    OBOT_MODEL: "verification-model",
    OBOT_RUNTIME: "fake",
  });
  const webChild = start("web", "web/serve.ts", { OBOT_WEB_PORT: String(webPort) });

  const health = await waitForHealth(api, apiChild);
  const store = health.components?.find((component: any) => component.kind === "store");
  const runner = health.components?.find((component: any) => component.kind === "runner");
  check("doctor backend status", health.status === "ok", health.status);
  check("doctor owns disposable store", store?.detail === DB, store?.detail);
  check("doctor uses intended provider and model", runner?.detail === "provider=litellm model=verification-model", runner?.detail);
  const indexResponse = await fetch(`${web}/`);
  const index = await indexResponse.text();
  check("doctor separate web process", indexResponse.ok && index.includes('id="composer"'), { status: indexResponse.status, webChild: webChild.proc.pid });
  doctor = { api, web, database: store.detail, provider: runner.detail, webStatus: indexResponse.status };
  actions.push("Doctor confirms health, run-owned database, intended runner, and separate web process before driving");

  const nonce = `PROOF-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  actions.push("Load the shipped web application and count chat POSTs during initialization");
  ui = await runUiHarness(api, nonce, 15_000, true);
  actions.push(`Enter an exact-token message in #input and submit #composer for ${nonce}`);
  check("UI sends no greeting on load", ui.postsOnLoad === 0, ui.postsOnLoad);
  check("UI submits exactly one message", ui.postsAfterSubmit === 1, ui.postsAfterSubmit);
  check("UI renders coordinator reply", ui.ok && ui.threadText.includes(nonce), ui.detail);
  actions.push("Create a task through the shipped task form, answer its Needs-you question, and require done state");
  check("UI drives task to done through Needs-you", ui.ambientOk === true, ui.ambientDetail);

  const workspaces = await (await fetch(`${api}/v1/workspaces`)).json() as { data?: Array<{ id: string }> };
  const workspace = workspaces.data?.[0]?.id;
  check("workspace exists through public API", typeof workspace === "string", workspaces);
  history = (await (await fetch(`${api}/v1/workspaces/${workspace}/chat`)).json() as { data?: typeof history }).data ?? [];
  feed = (await (await fetch(`${api}/v1/feed`)).json() as { data?: typeof feed }).data ?? [];
  actions.push("Read conversation history and ambient feed independently after rendering");
  check("history records owner and coordinator", history.length === 2 && history[0]?.from === "owner" && history[1]?.from !== "owner", history);
  check("history contains exact coordinator token", history.some((message) => String(message.text).includes(nonce)), nonce);
  check("feed projects coordinator turn", feed.some((item) => String(item.text).includes(nonce)), nonce);
  check("inference boundary was exercised", inferenceRequests === 1, inferenceRequests);

  const tasks = await (await fetch(`${api}/v1/tasks?workspace=${workspace}`)).json() as { data?: Array<{ id: string; goal: string; state: string }> };
  const task = tasks.data?.find((t) => t.goal.includes(nonce));
  check("task is durable through the public API", Boolean(task), tasks.data);
  check("task state is done", task?.state === "done", task);
  const runs = await (await fetch(`${api}/v1/tasks/${task!.id}/runs`)).json() as { data?: Array<{ id: string; disposition?: { kind: string } }> };
  const dispositions = (runs.data ?? []).map((r) => r.disposition?.kind);
  check("runs end with typed dispositions", dispositions.includes("blocked") && dispositions.includes("done"), dispositions);
  const openAttention = await (await fetch(`${api}/v1/attention?workspace=${workspace}&state=open`)).json() as { data?: unknown[] };
  check("Needs-you answer clears open attention", (openAttention.data ?? []).length === 0, openAttention.data);
  const transcript = await (await fetch(`${api}/v1/runs/${runs.data![0]!.id}/transcript`)).json() as { data?: Array<{ kind: string; text: string }> };
  check("transcript records prompt and disposition", (transcript.data ?? []).some((e) => e.kind === "disposition") && (transcript.data ?? []).some((e) => e.kind === "prompt"), transcript.data?.map((e) => e.kind));
  check("feed projects a typed done item", feed.some((item) => item.kind === "done"), feed.map((item) => item.kind));
  ambient = { task, runs, attention: openAttention, transcript };
}

try {
  await main();
} catch (error) {
  verdict = "NOT VERIFIED";
  failure = error instanceof Error ? error.stack ?? error.message : String(error);
  process.exitCode = 1;
} finally {
  actions.push("Stop only spawned children and remove the scratch database directory");
  for (const child of children) {
    if (child.proc.exitCode === null) child.proc.kill();
  }
  const exitResults = await Promise.allSettled(children.map((child) => child.proc.exited));
  await Promise.allSettled(children.map((child) => child.logs));
  inference?.stop(true);
  rmSync(SCRATCH, { recursive: true, force: true });
  cleanup = {
    childrenStopped: exitResults.every((result) => result.status === "fulfilled"),
    exits: exitResults,
    inferenceStopped: true,
    scratchRemoved: !existsSync(SCRATCH),
    evidenceRetained: true,
  };
  if (!cleanup.childrenStopped || !cleanup.scratchRemoved) {
    verdict = "NOT VERIFIED";
    process.exitCode = 1;
    failure ||= "Cleanup did not stop every child or remove scratch state";
  }
  const proof = {
    ts: new Date().toISOString(),
    verdict,
    feature: "coordinator-chat + ambient-tasks",
    surface: "real app/web/app.js through app/test/ui.ts plus HTTP reads",
    inference: {
      boundary: "LitellmProvider HTTP /v1/chat/completions",
      mode: "deterministic local stand-in",
      requests: inferenceRequests,
      notCovered: ["real inference availability", "credentials", "model quality", "production latency", "ACP provider", "real CLI shell-out runtime"],
    },
    checks,
    failure: failure || undefined,
    actions,
    doctor,
    ui,
    history,
    feed,
    ambient,
    cleanup,
    logs: ["api.stdout.log", "api.stderr.log", "web.stdout.log", "web.stderr.log"],
  };
  writeFileSync(join(RUN, "proof.json"), `${JSON.stringify(proof, null, 2)}\n`);
  console.log(`${verdict}: ${join(RUN, "proof.json")}`);
  for (const name of checks) console.log(`PASS ${name}`);
  if (failure) console.error(failure);
}
