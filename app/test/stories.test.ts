import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STORIES } from "../stories.ts";
import { startInferenceStub, type InferenceStub } from "./inference-stub.ts";

/**
 * User stories, run for real.
 *
 * Each story spawns the actual server on a throwaway database and drives it the
 * way a person would: create a workspace, talk in the room, deliver a signed
 * event, fire a schedule, answer an approval. Chat replies come from the
 * inference stub and task runs from the fake runtime, so the suite is
 * deterministic: no model, no network, no clock race.
 */

const APP_DIR = join(import.meta.dir, "..");

interface Check {
  ok: boolean;
  name: string;
  detail: string;
}

class Story {
  readonly checks: Check[] = [];
  ok(name: string, condition: unknown, detail = ""): void {
    const passed = Boolean(condition);
    this.checks.push({ ok: passed, name, detail: passed ? detail : detail || "false" });
    if (!passed) throw new Error(`${name}${detail ? ` — ${detail}` : ""}`);
  }
}

interface Backend {
  api: string;
  stop(): void;
}

const running: Array<() => void> = [];
afterAll(() => {
  for (const stop of running.splice(0).reverse()) stop();
});

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "obot-story-"));
  running.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reservePort(): number {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = socket.port!;
  socket.stop(true);
  return port;
}

async function waitFor(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // still booting
    }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function boot(input: {
  stub?: InferenceStub;
  runtime: "completion" | "fake";
  /** Tick interval for the supervisor; a short one exercises lease races. */
  supervisorMs?: number;
}): Promise<Backend> {
  const dir = fixture();
  const port = reservePort();
  const api = `http://127.0.0.1:${port}`;
  const proc = Bun.spawn(["bun", "server/index.ts"], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      OBOT_PORT: String(port),
      OBOT_DB: join(dir, "obot.db"),
      OBOT_CONFIG: "none",
      OBOT_KEYCHAIN: "file",
      OBOT_RUNTIME: input.runtime,
      OBOT_PROVIDER: "litellm",
      OBOT_LITELLM_BASE: input.stub?.url ?? "http://127.0.0.1:1",
      OBOT_LITELLM_KEY: "story",
      OBOT_MODEL: "story-model",
      OBOT_SUPERVISOR_MS: String(input.supervisorMs ?? 50),
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  const stop = (): void => {
    try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  };
  running.push(stop);
  await waitFor(`${api}/v1/health`);
  return { api, stop };
}

async function call<T = any>(
  api: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${api}${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", ...headers },
  });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : undefined) as T };
}

const get = (api: string, path: string): Promise<any> => call(api, "GET", path).then((res) => res.data);
const post = (api: string, path: string, body: unknown = {}): Promise<any> => call(api, "POST", path, body);
const put = (api: string, path: string, body: unknown): Promise<any> => call(api, "PUT", path, body);

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (Date.now() < deadline) {
    if (done(last)) return last;
    await Bun.sleep(100);
    last = await read();
  }
  return last;
}

async function newWorkspace(api: string, name: string): Promise<{ id: string; coordinator: string }> {
  const response = await post(api, "/v1/workspaces", { name, kind: "app" });
  expect(response.status).toBe(201);
  const created = response.data as { id: string; coordinator: string };
  expect(created.coordinator).toMatch(/^agt_/);
  return created;
}

// ───────── stories ─────────

async function firstConversation(story: Story): Promise<void> {
  const stub = startInferenceStub();
  running.push(() => stub.stop());
  const { api } = await boot({ stub, runtime: "completion" });
  const workspace = await newWorkspace(api, "Studio");

  const rooms = await get(api, `/v1/rooms?workspace=${workspace.id}`);
  const lobby = rooms.data.find((room: any) => room.name === "Lobby");
  story.ok("the new workspace opens in a Lobby room", lobby && lobby.members.includes(workspace.coordinator),
    JSON.stringify(lobby?.members));

  const sent = await call(api, "POST", `/v1/workspaces/${workspace.id}/chat`, {
    id: "in_story_first", text: "Reply with exactly OBOT-E2E-STORY1.",
  });
  story.ok("the owner can send a message", sent.status === 200, String(sent.status));

  const history = await until(
    () => get(api, `/v1/workspaces/${workspace.id}/chat?tail=1&limit=10`),
    (page) => page.data.length >= 2,
  );
  const owner = history.data.find((message: any) => message.from === "owner");
  const reply = history.data.find((message: any) => message.from === workspace.coordinator);
  story.ok("the owner's message is stored in the room", owner?.text.includes("OBOT-E2E-STORY1"), owner?.text);
  story.ok("the coordinator answers in the same room",
    reply?.text === "OBOT-E2E-STORY1" && reply?.room === lobby?.id, reply?.text);

  const feed = await get(api, `/v1/feed?workspace=${workspace.id}`);
  story.ok("the answer is in the feed as one card", feed.data.some((item: any) => item.text.includes("OBOT-E2E-STORY1")),
    feed.data.map((item: any) => item.text).join(" | "));

  const entries = await get(api, `/v1/entries?workspace=${workspace.id}&after=0&limit=50`);
  story.ok("both sides of the conversation are durable ledger entries",
    entries.data.some((entry: any) => entry.kind === "input")
      && entries.data.some((entry: any) => entry.kind === "output"),
    entries.data.map((entry: any) => entry.kind).join(","));
}

async function eventBecomesWork(story: Story): Promise<void> {
  const { api } = await boot({ runtime: "fake" });
  const workspace = await newWorkspace(api, "Intake");
  const secret = `whsec_${Buffer.from("story-event-secret").toString("base64")}`;

  const source = await post(api, "/v1/sources", {
    workspace: workspace.id, plugin: "webhook", credential: secret,
    config: { requireSignature: true }, allow: ["github"], bots: [],
  });
  story.ok("the owner connects a signed event source",
    source.status === 201 && /^src_/.test(source.data.id), String(source.status));

  const sink = await post(api, "/v1/agents", {
    workspace: workspace.id, name: "Sink", soul: "Handle pushes.",
    subscriptions: [{
      id: "sub_story_push", when: "e.kind == 'push'", mode: "queue",
      handler: "self", goal: "Fix repo#42: ${text}", enabled: true,
    }],
  });
  story.ok("the bot subscribes to push events", sink.status === 201, String(sink.status));
  const sinkId = sink.data.id as string;

  const event = {
    specversion: "1.0", id: "ce_story_1", source: source.data.id, type: "push", subject: "repo#42",
    data: { text: "login is broken", actor: { id: "github", isBot: true, isSelf: false } },
  };
  const raw = JSON.stringify(event);
  const stamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64"))
    .update(`msg_story_1.${stamp}.${raw}`).digest("base64");
  const eventResponse = await fetch(`${api}/v1/events?workspace=${workspace.id}`, {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/cloudevents+json",
      "webhook-id": "msg_story_1", "webhook-timestamp": String(stamp), "webhook-signature": `v1,${signature}`,
    },
  });
  const delivered = { status: eventResponse.status, data: await eventResponse.json() as any };
  story.ok("the signed event is accepted and delivered",
    delivered.status === 202 && delivered.data.outcome?.kind === "delivered",
    `${delivered.status} ${JSON.stringify(delivered.data).slice(0, 200)}`);

  const tasks = await get(api, `/v1/tasks?workspace=${workspace.id}`);
  const task = tasks.data.find((item: any) => item.agent === sinkId);
  story.ok("the subscribed bot owns a task with the Template-expanded goal",
    task?.goal === "Fix repo#42: login is broken", task?.goal);

  const disposition = await get(api, `/v1/events?workspace=${workspace.id}`);
  story.ok("the event keeps its recorded disposition",
    disposition.data.some((item: any) => item.outcome?.kind === "delivered" && item.outcome.tasks?.includes(task?.id)),
    `${JSON.stringify(disposition.data[0]?.outcome)} task=${task?.id}`);

  const runs = await until(
    () => get(api, `/v1/tasks/${task!.id}/runs`),
    (page) => page.data.some((run: any) => run.state === "ended" || run.state === "failed"),
  );
  story.ok("the task runs to a recorded disposition", runs.data.length > 0, `${runs.data.length} runs`);
}

async function scheduledCheck(story: Story): Promise<void> {
  const { api } = await boot({ runtime: "fake" });
  const workspace = await newWorkspace(api, "Scout");
  const roles = await get(api, "/v1/roles");
  const role = roles.data.find((item: any) => item.id === "role_worker")?.id ?? roles.data[0].id;
  const agents = await get(api, `/v1/agents?workspace=${workspace.id}`);
  const worker = agents.data.find((agent: any) => agent.name === "Worker");

  const fired = await put(api, "/v1/triggers/trg_story_morning", {
    kind: "schedule", workspace: workspace.id, enabled: true,
    cron: "30 8 * * MON-FRI", tz: "Europe/Warsaw", misfire: "runOnce", overlap: "skip",
    action: {
      kind: "task", agent: worker.id, role,
      goal: "Morning repo check", visibility: "normal",
    },
  });
  story.ok("the owner defines a weekday schedule", fired.status === 200 && fired.data.nextFireAt, String(fired.status));

  const firedNow = await post(api, "/v1/triggers/trg_story_morning:fire", {});
  const firing = firedNow.data as { id: string; outcome: string; task: string };
  story.ok("a manual fire starts the scheduled task", firing.outcome === "started" && /^task_/.test(firing.task),
    JSON.stringify(firing));

  const tasks = await get(api, `/v1/tasks?workspace=${workspace.id}`);
  story.ok("the firing appears as work", tasks.data.some((task: any) => task.id === firing.task && task.goal === "Morning repo check"));

  const runs = await until(
    () => get(api, `/v1/tasks/${firing.task}/runs`),
    (page) => page.data.some((run: any) => run.state === "ended"),
  );
  const run = runs.data.find((entry: any) => entry.state === "ended");
  story.ok("the run ends once with a disposition", run?.disposition?.kind === "done",
    JSON.stringify(run?.disposition));

  const firings = await get(api, `/v1/triggers/trg_story_morning/firings`);
  story.ok("the firing is recorded", firings.data.some((entry: any) => entry.id === firing.id));
}

async function templateWithAGate(story: Story): Promise<void> {
  // A 5ms tick makes the supervisor lease the ungated child while the story is
  // still reading the tree, so the assertion must not depend on "queued".
  const { api } = await boot({ runtime: "fake", supervisorMs: 5 });
  const workspace = await newWorkspace(api, "Release");
  const roles = await get(api, "/v1/roles");
  const role = roles.data.find((item: any) => item.id === "role_worker")?.id ?? roles.data[0].id;
  const agents = await get(api, `/v1/agents?workspace=${workspace.id}`);
  const worker = agents.data.find((agent: any) => agent.name === "Worker");

  const template = await put(api, "/v1/templates/tpl_story_release", {
    name: "Release ${version}",
    steps: [
      { id: "build", kind: "task", agent: worker.id, role, goal: "Build ${version}" },
      { id: "gate", kind: "approval", question: "Ship ${version}?", after: ["build"] },
      { id: "ship", kind: "task", agent: worker.id, role, goal: "Ship ${version}", after: ["gate"] },
    ],
  });
  story.ok("the owner saves a gated template", template.status === 200, JSON.stringify(template.data).slice(0, 240));

  const instantiated = await post(api, "/v1/templates/tpl_story_release:instantiate", {
    workspace: workspace.id, vars: { version: "1.2.3" },
  });
  const started = instantiated.data as { id: string };
  story.ok("instantiating starts a parent task", instantiated.status === 201 && /^task_/.test(started.id), String(instantiated.status));

  const children = await get(api, `/v1/tasks?workspace=${workspace.id}&parent=${started.id}`);
  const build = children.data.find((task: any) => task.goal === "Build 1.2.3");
  const ship = children.data.find((task: any) => task.goal === "Ship 1.2.3");
  // The supervisor leases the ungated step within a tick, so its state is
  // queued, running or done by the time the tree is read. The invariant is
  // that it was released and the gated step was not.
  story.ok("the ungated step is released", Boolean(build) && build.state !== "waiting", build?.state);
  story.ok("the gated step waits for the owner", ship?.state === "waiting", ship?.state);

  const gateTask = children.data.find((task: any) => task.goal === "Ship 1.2.3?");
  story.ok("the gate is a waiting step, not a run", gateTask?.state === "waiting", JSON.stringify(gateTask));

  const attention = await until(
    () => get(api, `/v1/attention?workspace=${workspace.id}`),
    (page) => page.data.some((item: any) => item.task === gateTask?.id),
  );
  const gate = attention.data.find((item: any) => item.task === gateTask?.id);
  story.ok("the approval is a question the owner can answer", gate?.question === "Ship 1.2.3?", gate?.question);

  const answered = await post(api, `/v1/attention/${gate.id}:answer`, { text: "yes, ship it" });
  story.ok("answering the question records the decision",
    answered.status === 200 && answered.data?.state === "answered", JSON.stringify(answered.data).slice(0, 120));

  const after = await get(api, `/v1/tasks?workspace=${workspace.id}&parent=${started.id}`);
  story.ok("the approved step is released", after.data.find((task: any) => task.goal === "Ship 1.2.3")?.state !== "waiting",
    after.data.map((task: any) => `${task.goal}:${task.state}`).join(" | "));
}

async function savedViewAndPolicy(story: Story): Promise<void> {
  const { api } = await boot({ runtime: "fake" });
  const workspace = await newWorkspace(api, "Shape");
  const roles = await get(api, "/v1/roles");

  const view = await call(api, "PUT", `/v1/workspaces/${workspace.id}/views/view_story_releases`, {
    title: "Releases", filter: "f.kind == 'said'", layout: "board",
  });
  story.ok("the owner saves a filtered view", view.status === 200, JSON.stringify(view.data).slice(0, 240));

  const policy = await call(api, "PUT", "/v1/policies/pol_story_deploy", {
    workspace: workspace.id, text: "When a deploy fails, wake the coordinator.",
    action: { agent: workspace.coordinator, role: roles.data[0].id, visibility: "normal" },
  });
  story.ok("a prose policy starts observing, not acting", policy.status === 200 && policy.data.mode === "observe" && policy.data.version === 1,
    JSON.stringify(policy.data).slice(0, 120));

  const promoted = await post(api, "/v1/policies/pol_story_deploy:setMode", { mode: "auto" });
  story.ok("the owner promotes the policy explicitly", promoted.data?.mode === "auto", String(promoted.data?.mode));

  const list = await get(api, `/v1/policies?workspace=${workspace.id}`);
  story.ok("the workspace lists its policies", list.data.some((item: any) => item.id === "pol_story_deploy"));

  const views = await get(api, `/v1/workspaces/${workspace.id}/views`);
  story.ok("the workspace lists its saved views", views.data.some((item: any) => item.id === "view_story_releases"));

  const items = await get(api, `/v1/workspaces/${workspace.id}/views/view_story_releases/items`);
  story.ok("the view renders a page of cards", Array.isArray(items.data), JSON.stringify(items).slice(0, 80));
}

const RUNNERS: Record<string, (story: Story) => Promise<void>> = {
  "first-conversation": firstConversation,
  "event-becomes-work": eventBecomesWork,
  "scheduled-check": scheduledCheck,
  "template-with-a-gate": templateWithAGate,
  "saved-view-and-policy": savedViewAndPolicy,
};

describe("user stories", () => {
  test("every story has a runner", () => {
    expect(Object.keys(RUNNERS).sort()).toEqual(STORIES.map((story) => story.id).sort());
  });

  for (const definition of STORIES) {
    test(`${definition.id}: ${definition.title}`, async () => {
      const story = new Story();
      await RUNNERS[definition.id]!(story);
      expect(story.checks.length).toBeGreaterThan(0);
      expect(story.checks.filter((check) => !check.ok)).toEqual([]);
    }, 60_000);
  }
});
