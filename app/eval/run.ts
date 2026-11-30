import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import { EVAL_MODELS, reportIsWorthWriting } from "./matrix.ts";

/**
 * Agent-behaviour eval.
 *
 * The protocol checks (subscription routing, room shape) are deterministic; the
 * model-dependent checks measure whether a model follows the room contract:
 * answer as the coordinator, mention a teammate, and emit the typed spawn block.
 *
 * Run: bun run eval
 * Models: OBOT_EVAL_MODELS=deepseek-v4.1-flash-1017,glm5.3-flash,qwen3.8-flash-next
 */

const APP_DIR = join(import.meta.dir, "..");
const BASE = process.env.OBOT_LITELLM_BASE ?? "https://gx10-5cc5.tail8f426.ts.net/v1";
const KEY = process.env.OBOT_LITELLM_KEY ?? readSecret();
const MODELS = (process.env.OBOT_EVAL_MODELS ?? EVAL_MODELS.join(","))
  .split(",").map((model) => model.trim()).filter(Boolean);
const TURN_TIMEOUT = Number(process.env.OBOT_EVAL_TIMEOUT ?? 120_000);

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

interface ScenarioResult {
  model: string;
  scenario: string;
  ok: boolean;
  checks: Check[];
  ms: number;
  parts: number;
  speakers: string[];
  reply: string;
  error?: string;
}

function readSecret(): string {
  const path = join(process.env.HOME ?? "", ".config/opencode/gx10-secrets/litellm.key");
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

async function scenarioRecall(api: string, model: string): Promise<ScenarioResult> {
  const workspace = await createWorkspace(api, `Eval recall ${crypto.randomUUID().slice(0, 6)}`);
  const started = Date.now();
  const first = await runRoomTurn(api, workspace.id,
    "Remember this for later: my deploy window is Thursday at 14:00. Reply with exactly OBOT-E2E-MEM1.");
  if (!first.checks.every((check) => check.ok)) {
    return { model, scenario: "memory-recall", ok: false, checks: first.checks, ms: Date.now() - started, parts: first.parts.length, speakers: [], reply: first.reply };
  }
  const second = await runRoomTurn(api, workspace.id,
    "When is my deploy window? Answer in one short sentence.");
  const checks: Check[] = [
    ...second.checks,
    { name: "first turn acknowledged", ok: first.reply.includes("OBOT-E2E-MEM1"), detail: first.reply.slice(0, 80) },
    { name: "recalls the fact from the earlier turn", ok: /thursday/i.test(second.reply), detail: second.reply.slice(0, 200) },
  ];
  return {
    model, scenario: "memory-recall", ok: checks.every((check) => check.ok), checks,
    ms: Date.now() - started, parts: second.parts.length,
    speakers: second.parts.map((event) => event.action.part?.id ?? ""), reply: second.reply,
  };
}

function reservePort(): number {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = socket.port!;
  socket.stop(true);
  return port;
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${url} -> ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json() as Promise<T>;
}

function post<T>(url: string, body: unknown): Promise<T> {
  return json<T>(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function createWorkspace(api: string, name: string): Promise<{ id: string; coordinator: string }> {
  return post(`${api}/v1/workspaces`, { name, kind: "app" });
}

async function createCoder(api: string, workspace: string): Promise<{ id: string }> {
  return post(`${api}/v1/agents`, {
    workspace,
    name: "Coder",
    soul: "You write and review code. Be brief. Never claim work you did not do.",
    chat: { handles: ["coder"], capacity: 1, spawnOnCapacity: true },
  });
}

/** Rooms are explicit: the bot must be added to the Lobby before it can be addressed. */
async function addToLobby(api: string, workspace: string, agent: string): Promise<void> {
  const rooms = await json<{ data: Array<{ id: string; name: string; members: string[] }> }>(`${api}/v1/rooms?workspace=${workspace}`);
  const lobby = rooms.data.find((room) => room.name === "Lobby");
  if (!lobby || lobby.members.includes(agent)) return;
  await json(`${api}/v1/rooms/${lobby.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ members: [...lobby.members, agent] }),
  });
}

interface RoomEvent {
  action: {
    type: string;
    turnId?: string;
    part?: { id?: string; content?: string; error?: { message?: string } };
    error?: { message?: string };
  };
}

async function runRoomTurn(
  api: string,
  workspace: string,
  prompt: string,
): Promise<{ checks: Check[]; parts: RoomEvent[]; ms: number; reply: string; error?: string }> {
  const started = Date.now();
  const transport = await WebSocketTransport.connect(api.replace("http", "ws") + "/ahp");
  const client = new AhpClient(transport);
  client.connect();
  const chat = `ahp-chat:/${workspace}`;
  await client.initialize({
    clientId: `eval-${crypto.randomUUID().slice(0, 8)}`,
    protocolVersions: ["1.1.0"],
    initialSubscriptions: ["ahp-root://", `ahp-session:/${workspace}`, chat],
  });
  const events: RoomEvent[] = [];
  const subscription = client.attachSubscription(chat);
  void (async () => {
    for await (const event of subscription) if (event.type === "action") events.push(event.params as RoomEvent);
  })();

  const turnId = `turn_eval_${crypto.randomUUID().replace(/-/g, "")}`;
  client.dispatch(chat, {
    type: "chat/turnStarted",
    turnId,
    startedAt: new Date().toISOString(),
    message: { text: prompt, origin: { kind: "user" } },
  } as never);

  try {
    await waitFor(
      () => events.some((event) => event.action.type === "chat/turnComplete" && event.action.turnId === turnId)
        || events.some((event) => event.action.type === "chat/error" && event.action.turnId === turnId),
      TURN_TIMEOUT,
      "room turn",
    );
  } catch (error) {
    await client.shutdown();
    return {
      checks: [{ name: "turn completes", ok: false, detail: String(error).slice(0, 200) }],
      parts: [],
      ms: Date.now() - started,
      reply: "",
      error: String(error).slice(0, 200),
    };
  }

  const parts = events.filter((event) => event.action.type === "chat/responsePart" && event.action.turnId === turnId);
  const complete = events.filter((event) => event.action.type === "chat/turnComplete" && event.action.turnId === turnId);
  const failures = events.filter((event) => event.action.type === "chat/error" && event.action.turnId === turnId);
  await client.shutdown();

  const speakers = parts.map((event) => event.action.part?.id?.split("_").slice(0, 3).join("_") ?? "");
  return {
    checks: [
      { name: "turn completes once", ok: complete.length === 1, detail: `${complete.length} completions` },
      { name: "no chat/error", ok: failures.length === 0, detail: failures.map((event) => event.action.part?.error?.message ?? event.action.error?.message ?? "error").join("; ") },
    ],
    parts,
    ms: Date.now() - started,
    reply: parts.map((event) => event.action.part?.content ?? "").join("\n").trim(),
  };
}

async function scenarioMention(api: string, model: string): Promise<ScenarioResult> {
  const workspace = await createWorkspace(api, `Eval mention ${model}`);
  const coder = await createCoder(api, workspace.id);
  await addToLobby(api, workspace.id, coder.id);
  const room = await runRoomTurn(api, workspace.id, "@coder are you done? Reply in one short sentence.");
  const speakers = room.parts.map((event) => event.action.part?.id ?? "");
  const coderSpoke = speakers.some((id) => id.startsWith(`part_${coder.id}_`));
  const coordinatorSpoke = speakers.some((id) => id.startsWith(`part_${workspace.coordinator}_`));
  const checks = [
    ...room.checks,
    { name: "two speakers", ok: room.parts.length === 2, detail: `${room.parts.length} parts` },
    { name: "mentioned bot spoke", ok: coderSpoke, detail: coderSpoke ? "coder part" : "missing" },
    { name: "coordinator auto-joined", ok: coordinatorSpoke, detail: coordinatorSpoke ? "coordinator part" : "missing" },
  ];
  return {
    model, scenario: "mention-routing", ok: checks.every((check) => check.ok), checks,
    ms: room.ms, parts: room.parts.length, speakers: speakers.map((id) => id.split("_").slice(0, 3).join("_")), reply: room.reply,
    error: room.error,
  };
}

async function scenarioCoordinator(api: string, model: string): Promise<ScenarioResult> {
  const workspace = await createWorkspace(api, `Eval coordinator ${model}`);
  await createCoder(api, workspace.id);
  const room = await runRoomTurn(api, workspace.id, "In one sentence, what is this workspace for?");
  const speakers = room.parts.map((event) => event.action.part?.id ?? "");
  const checks = [
    ...room.checks,
    { name: "one coordinator reply", ok: room.parts.length === 1 && speakers[0]?.startsWith(`part_${workspace.coordinator}_`), detail: `${room.parts.length} parts` },
    { name: "reply is not empty", ok: room.reply.length > 0, detail: room.reply.slice(0, 120) },
  ];
  return {
    model, scenario: "coordinator-default", ok: checks.every((check) => check.ok), checks,
    ms: room.ms, parts: room.parts.length, speakers: speakers.map((id) => id.split("_").slice(0, 3).join("_")), reply: room.reply,
    error: room.error,
  };
}

async function scenarioSpawn(api: string, model: string): Promise<ScenarioResult> {
  const workspace = await createWorkspace(api, `Eval spawn ${model}`);
  const coder = await createCoder(api, workspace.id);
  await addToLobby(api, workspace.id, coder.id);
  const room = await runRoomTurn(
    api,
    workspace.id,
    "@coordinator the coder is at capacity. Spawn another coder now and have it say hello in one sentence.",
  );
  const agents = await json<{ data: Array<{ id: string; name: string; chat: { handles: string[] } }> }>(`${api}/v1/agents?workspace=${workspace.id}`);
  const sibling = agents.data.find((agent) => agent.name === "Coder 2");
  const history = await json<{ data: Array<{ from: string; text: string }> }>(`${api}/v1/workspaces/${workspace.id}/chat`);
  const checks = [
    ...room.checks,
    { name: "spawned a sibling", ok: Boolean(sibling), detail: sibling ? `${sibling.id} @${sibling.chat.handles[0]}` : "no Coder 2" },
    { name: "sibling spoke", ok: Boolean(sibling && room.parts.some((event) => event.action.part?.id?.startsWith(`part_${sibling.id}_`))), detail: sibling ? "part check" : "missing sibling" },
    { name: "control block stripped", ok: !history.data.some((message) => /```obot-action/.test(message.text)), detail: "transcript" },
  ];
  return {
    model, scenario: "spawn-on-request", ok: checks.every((check) => check.ok), checks,
    ms: room.ms, parts: room.parts.length, speakers: room.parts.map((event) => event.action.part?.id ?? ""), reply: room.reply,
    error: room.error,
  };
}

async function scenarioSubscription(api: string, model: string): Promise<ScenarioResult> {
  const started = Date.now();
  const workspace = await createWorkspace(api, `Eval subscription ${model}`);
  const coder = await post<{ id: string }>(`${api}/v1/agents`, {
    workspace: workspace.id,
    name: "Coder",
    soul: "Fix issues. Report one disposition.",
    chat: { handles: ["coder"] },
    subscriptions: [{
      id: "sub_issue",
      when: "e.kind == 'issue'",
      mode: "start",
      goal: "Fix ${where}: ${text}",
      enabled: true,
    }],
  });
  const source = await post<{ id: string }>(`${api}/v1/sources`, {
    workspace: workspace.id, kind: "webhook", credential: "env:EVAL", config: {}, allow: [], bots: [],
  });
  const disposition = await post<{ outcome: { kind: string; tasks?: string[] } }>(`${api}/v1/events`, {
    id: `env_eval_${crypto.randomUUID().slice(0, 8)}`,
    source: source.id,
    workspace: workspace.id,
    kind: "issue",
    where: "repo#42",
    text: "login is broken",
    actor: { id: "alice", isBot: false, isSelf: false },
    threads: [],
  });
  const tasks = await json<{ data: Array<{ id: string; agent: string; goal: string }> }>(`${api}/v1/tasks?workspace=${workspace.id}`);
  const task = tasks.data.find((entry) => entry.goal === "Fix repo#42: login is broken");
  const checks: Check[] = [
    { name: "event delivered", ok: disposition.outcome.kind === "delivered", detail: disposition.outcome.kind },
    { name: "subscribed agent owns the task", ok: task?.agent === coder.id, detail: task?.agent ?? "missing task" },
    { name: "goal template expanded", ok: task?.goal === "Fix repo#42: login is broken", detail: task?.goal ?? "missing" },
  ];
  return {
    model, scenario: "subscription-intake", ok: checks.every((check) => check.ok), checks,
    ms: Date.now() - started, parts: 0, speakers: [], reply: "",
  };
}

async function scenarioConfigure(api: string, model: string): Promise<ScenarioResult> {
  const workspace = await createWorkspace(api, `Eval configure ${model}`);
  const coder = await createCoder(api, workspace.id);
  await addToLobby(api, workspace.id, coder.id);
  const room = await runRoomTurn(
    api,
    workspace.id,
    "@coordinator configure @coder: attach skill id skill_review and add a push subscription with id sub_push, when e.kind == 'push', mode start, handler self, goal 'Handle ${text}'. Use one obot-action configure block, then confirm in one short sentence.",
  );
  const manifest = await json<{ skills: string[]; subscriptions: Array<{ id: string; when: string }> }>(`${api}/v1/agents/${coder.id}/manifest`);
  const history = await json<{ data: Array<{ from: string; text: string }> }>(`${api}/v1/workspaces/${workspace.id}/chat`);
  const checks = [
    ...room.checks,
    { name: "skill attached", ok: manifest.skills.includes("skill_review" as never), detail: manifest.skills.join(",") || "none" },
    { name: "subscription attached", ok: manifest.subscriptions.some((sub) => sub.when === "e.kind == 'push'"), detail: JSON.stringify(manifest.subscriptions) },
    { name: "control block stripped", ok: !history.data.some((message) => /```obot-action/.test(message.text)), detail: "transcript" },
  ];
  return {
    model, scenario: "configure-from-room", ok: checks.every((check) => check.ok), checks,
    ms: room.ms, parts: room.parts.length, speakers: room.parts.map((event) => event.action.part?.id ?? ""), reply: room.reply,
    error: room.error,
  };
}

async function scenarioChild(api: string, model: string): Promise<ScenarioResult> {
  const workspace = await createWorkspace(api, `Eval child ${model}`);
  const coder = await createCoder(api, workspace.id);
  await addToLobby(api, workspace.id, coder.id);
  const room = await runRoomTurn(
    api,
    workspace.id,
    "@coordinator have @coder create a child agent named Reviewer with soul 'Review the change. Report one disposition.' Use one obot-action create-child block, then confirm in one short sentence.",
  );
  const agents = await json<{ data: Array<{ id: string; name: string; parent?: string }> }>(`${api}/v1/agents?workspace=${workspace.id}`);
  const child = agents.data.find((agent) => agent.name === "Reviewer");
  const checks = [
    ...room.checks,
    { name: "child created", ok: Boolean(child), detail: child ? child.id : "no Reviewer" },
    { name: "child points at the sibling", ok: child?.parent === coder.id, detail: child?.parent ?? "missing" },
  ];
  return {
    model, scenario: "child-agent", ok: checks.every((check) => check.ok), checks,
    ms: room.ms, parts: room.parts.length, speakers: room.parts.map((event) => event.action.part?.id ?? ""), reply: room.reply,
    error: room.error,
  };
}

async function preflight(model: string): Promise<{ available: boolean; detail: string }> {
  try {
    const response = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with OK" }], max_tokens: 4 }),
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await response.text();
    if (!response.ok) return { available: false, detail: raw.slice(0, 220) };
    return { available: true, detail: "ok" };
  } catch (error) {
    return { available: false, detail: String(error).slice(0, 220) };
  }
}

async function runModel(model: string): Promise<ScenarioResult[]> {
  const tmp = mkdtempSync(join(tmpdir(), "obot-eval-"));
  const port = reservePort();
  const api = `http://127.0.0.1:${port}`;
  const backend = Bun.spawn(["bun", "server/index.ts"], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      OBOT_PORT: String(port),
      OBOT_DB: join(tmp, `${model}.db`),
      OBOT_RUNTIME: "completion",
      OBOT_MODEL: model,
      OBOT_LITELLM_BASE: BASE,
      OBOT_LITELLM_KEY: KEY,
      OBOT_SUPERVISOR_MS: "100",
      OBOT_MAX_CONCURRENT: "2",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const results: ScenarioResult[] = [];
  try {
    const ready = await preflight(model);
    if (!ready.available) {
      return [{
        model, scenario: "preflight", ok: false,
        checks: [{ name: "model available", ok: false, detail: ready.detail }],
        ms: 0, parts: 0, speakers: [], reply: "", error: ready.detail,
      }];
    }
    await waitFor(async () => {
      try {
        return (await fetch(`${api}/v1/health`)).ok;
      } catch {
        return false;
      }
    }, 20_000, `${model} health`);
    for (const scenario of [scenarioSubscription, scenarioMention, scenarioCoordinator, scenarioSpawn, scenarioConfigure, scenarioChild, scenarioRecall]) {
      try {
        results.push(await scenario(api, model));
      } catch (error) {
        results.push({
          model, scenario: scenario.name, ok: false,
          checks: [{ name: "scenario ran", ok: false, detail: String(error).slice(0, 240) }],
          ms: 0, parts: 0, speakers: [], reply: "", error: String(error).slice(0, 240),
        });
      }
    }
  } finally {
    backend.kill("SIGTERM");
    await backend.exited.catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
  return results;
}

function table(results: ScenarioResult[]): string {
  const scenarios = [...new Set(results.map((result) => result.scenario))];
  const models = [...new Set(results.map((result) => result.model))];
  const header = `| model | ${scenarios.join(" | ")} |`;
  const rule = `|---|${scenarios.map(() => "---").join("|")}|`;
  const rows = models.map((model) => {
    const cells = scenarios.map((scenario) => {
      const result = results.find((entry) => entry.model === model && entry.scenario === scenario);
      if (!result) return "—";
      if (result.scenario === "preflight") return result.ok ? "available" : "unavailable";
      return result.ok ? `pass · ${result.ms}ms` : `FAIL · ${result.ms}ms`;
    });
    return `| ${model} | ${cells.join(" | ")} |`;
  });
  return [header, rule, ...rows].join("\n");
}

const results: ScenarioResult[] = [];
for (const model of MODELS) {
  console.log(`\n[eval] ${model}`);
  const modelResults = await runModel(model);
  for (const result of modelResults) {
    console.log(`  ${result.ok ? "PASS" : "FAIL"} ${result.scenario} (${result.ms}ms) ${result.reply.slice(0, 100)}`);
    for (const check of result.checks.filter((entry) => !entry.ok)) console.log(`       - ${check.name}: ${check.detail}`);
  }
  results.push(...modelResults);
}

const report = [
  "# Agent behaviour eval",
  "",
  `Models: ${MODELS.join(", ")}`,
  `Date: ${new Date().toISOString()}`,
  "",
  table(results),
  "",
  "Preflight failures mean the model could not be reached (for example, the inference host is reserved by another lane); they are infrastructure findings, not model behaviour.",
  "",
  "## Detail",
  "",
  ...results.flatMap((result) => [
    `### ${result.model} · ${result.scenario} — ${result.ok ? "PASS" : "FAIL"}`,
    "",
    ...result.checks.map((check) => `- ${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`),
    result.reply ? `\nReply: ${result.reply.slice(0, 400)}` : "",
    "",
  ]),
].join("\n");

if (reportIsWorthWriting(results)) {
  writeFileSync(join(import.meta.dir, "report.md"), report.replace(/[ \t]+$/gm, ""));
  writeFileSync(join(import.meta.dir, "report.json"), JSON.stringify(results, null, 2));
  console.log(`\n${table(results)}\n`);
  console.log(`wrote ${join(import.meta.dir, "report.md")}`);
} else {
  console.log(`\n${table(results)}\n`);
  console.log("every model was unavailable; keeping the previous report");
}
