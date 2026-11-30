import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const APP_DIR = join(import.meta.dir, "..");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "obot-ahp-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reservePort(): number {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = socket.port!;
  socket.stop(true);
  return port;
}

/** Minimal LiteLLM stand-in: every completion answers PONG unless configured to fail or delay. */
function stubInference(options: { delayMs?: number; fail?: boolean; stream?: boolean } = {}): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
      const body = await req.json().catch(() => undefined) as { stream?: boolean } | undefined;
      if (options.delayMs) await Bun.sleep(options.delayMs);
      if (options.fail) return new Response("boom", { status: 500 });
      if (options.stream && body?.stream) {
        const frames = ["PO", "NG"].map((content) =>
          `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`).join("");
        return new Response(`${frames}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({ choices: [{ message: { content: "PONG" } }] });
    },
  });
  cleanups.push(() => server.stop(true));
  return `${server.url.toString().replace(/\/$/, "")}/v1`;
}

async function startObot(inferenceBase: string): Promise<{ api: string; ws: string }> {
  const dir = tmp();
  const port = reservePort();
  const proc = Bun.spawn(["bun", "server/index.ts"], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      OBOT_PORT: String(port),
      OBOT_DB: join(dir, "ahp.db"),
      OBOT_CONFIG: "none",
      OBOT_RUNTIME: "fake",
      OBOT_LITELLM_BASE: inferenceBase,
      OBOT_LITELLM_KEY: "test-key",
      OBOT_MODEL: "test-model",
      OBOT_SUPERVISOR_MS: "100",
      // Tests never touch the OS keychain.
      OBOT_KEYCHAIN: "file",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(async () => {
    proc.kill("SIGTERM");
    await proc.exited;
  });

  const api = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${api}/v1/health`)).ok) break;
    } catch {
      // not listening yet
    }
    await Bun.sleep(100);
  }
  return { api, ws: `ws://127.0.0.1:${port}/ahp` };
}

interface RpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  params?: Record<string, any>;
}

class AhpClient {
  readonly #ws: WebSocket;
  readonly #pending = new Map<number, (message: RpcMessage) => void>();
  readonly notifications: RpcMessage[] = [];
  #nextId = 1;

  constructor(url: string) {
    this.#ws = new WebSocket(url);
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket open timeout")), 5_000);
      this.#ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.#ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("WebSocket failed to open"));
      });
    });
    this.#ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as RpcMessage;
      const pending = typeof message.id === "number" ? this.#pending.get(message.id) : undefined;
      if (pending) {
        this.#pending.delete(message.id as number);
        pending(message);
      } else {
        this.notifications.push(message);
      }
    });
  }

  request(method: string, params: unknown): Promise<RpcMessage> {
    const id = this.#nextId++;
    return new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`AHP request ${method} timed out`));
      }, 5_000);
      this.#pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.#ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  notify(method: string, params: unknown): void {
    this.#ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  async waitNotification(predicate: (message: RpcMessage) => boolean, timeoutMs = 5_000): Promise<RpcMessage> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.notifications.find(predicate);
      if (found) return found;
      await Bun.sleep(25);
    }
    throw new Error("AHP notification timeout");
  }

  close(): void {
    this.#ws.close();
  }
}

function resultOf(message: RpcMessage): any {
  expect(message.error).toBeUndefined();
  return message.result;
}

describe("AHP session API", () => {
  test("initializes, projects the ledger, and replays after reconnect", async () => {
    const inferenceBase = stubInference();
    const { api, ws } = await startObot(inferenceBase);

    const created = await fetch(`${api}/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "AHP", kind: "app" }),
    });
    expect(created.status).toBe(201);
    const workspace = await created.json() as { id: string; coordinator: string };

    const client = new AhpClient(ws);
    cleanups.push(() => client.close());
    await client.open();

    // AHP transport liveness: ping answers before initialize.
    expect((await client.request("ping", { channel: "ahp-root://" })).result).toBeNull();

    const init = resultOf(await client.request("initialize", {
      clientId: "ahp-test",
      protocolVersions: ["1.0.0", "1.1.0"],
      initialSubscriptions: ["ahp-root://"],
    }));
    expect(init.protocolVersion).toBe("1.1.0");
    expect(init.serverInfo.name).toBe("obot");
    expect(typeof init.serverSeq).toBe("number");
    expect(init.snapshots).toHaveLength(1);

    const root = init.snapshots[0];
    expect(root.resource).toBe("ahp-root://");
    expect(root.state.agents.some((agent: { provider: string }) => agent.provider === workspace.coordinator)).toBe(true);

    expect((await client.request("ping", { channel: "ahp-root://" })).result).toBeNull();

    const sessionChannel = `ahp-session:/${workspace.id}`;
    const chatChannel = `ahp-chat:/${workspace.id}`;

    const session = resultOf(await client.request("subscribe", { channel: sessionChannel }));
    expect(session.snapshot.resource).toBe(sessionChannel);
    expect(session.snapshot.state.title).toBe("AHP");
    expect(session.snapshot.state.lifecycle).toBe("ready");
    expect(session.snapshot.state.defaultChat).toBe(chatChannel);
    expect(session.snapshot.state.chats.map((chat: { resource: string }) => chat.resource)).toEqual([chatChannel]);

    const chat = resultOf(await client.request("subscribe", { channel: chatChannel }));
    expect(chat.snapshot.resource).toBe(chatChannel);
    expect(chat.snapshot.state.turns).toEqual([]);

    const sessions = resultOf(await client.request("listSessions", { channel: "ahp-root://", limit: 10 }));
    const summary = sessions.items.find((item: { resource: string }) => item.resource === sessionChannel);
    expect(summary).toBeTruthy();
    expect(summary.provider).toBe(workspace.coordinator);
    expect(summary.defaultChat).toBe(chatChannel);

    // Mutating AHP commands are deliberately absent; unknown notifications are ignored.
    expect((await client.request("createSession", { channel: "ahp-root://" })).error?.code).toBe(-32601);
    client.notify("not/a-real-notification", { channel: sessionChannel });
    expect((await client.request("ping", { channel: "ahp-root://" })).result).toBeNull();

    const chatResponse = await fetch(`${api}/v1/workspaces/${workspace.id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: `in_${crypto.randomUUID().replace(/-/g, "")}`, text: "PING" }),
    });
    expect(chatResponse.status).toBe(200);
    const action = await client.waitNotification((message) =>
      message.method === "action" && message.params?.channel === sessionChannel);
    expect(action.params!.action.type).toBe("session/chatUpdated");
    expect(action.params!.serverSeq).toBeGreaterThan(init.serverSeq);

    const refreshed = resultOf(await client.request("subscribe", { channel: chatChannel }));
    expect(refreshed.snapshot.state.turns).toHaveLength(1);
    expect(refreshed.snapshot.state.turns[0].message.text).toBe("PING");
    expect(refreshed.snapshot.state.turns[0].responseParts[0].content).toBe("PONG");

    const reconnect = resultOf(await client.request("reconnect", {
      clientId: "ahp-test",
      lastSeenServerSeq: init.serverSeq,
      subscriptions: [sessionChannel],
    }));
    expect(reconnect.type).toBe("replay");
    expect(reconnect.missing).toEqual([]);
    expect(reconnect.actions.length).toBeGreaterThan(0);
    expect(reconnect.actions.every((envelope: { channel: string }) => envelope.channel === sessionChannel)).toBe(true);
    expect(reconnect.actions.some((envelope: { action: { type: string } }) => envelope.action.type === "session/chatUpdated")).toBe(true);
  }, 30_000);

  test("dispatchAction streams a durable turn and is idempotent", async () => {
    const { api, ws } = await startObot(stubInference({ delayMs: 500 }));
    const created = await fetch(`${api}/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Turns", kind: "app" }),
    });
    expect(created.status).toBe(201);
    const workspace = await created.json() as { id: string; coordinator: string };
    const chatChannel = `ahp-chat:/${workspace.id}`;

    const client = new AhpClient(ws);
    cleanups.push(() => client.close());
    await client.open();
    resultOf(await client.request("initialize", {
      clientId: "ahp-test",
      protocolVersions: ["1.1.0"],
      initialSubscriptions: ["ahp-root://"],
    }));
    resultOf(await client.request("subscribe", { channel: chatChannel }));

    const turnId = `turn-${crypto.randomUUID()}`;
    const startedAt = new Date().toISOString();
    client.notify("dispatchAction", {
      channel: chatChannel,
      clientSeq: 1,
      action: {
        type: "chat/turnStarted",
        turnId,
        startedAt,
        message: { text: "HELLO-AHP", origin: { kind: "user" } },
      },
    });

    const started = await client.waitNotification((message) =>
      message.method === "action"
      && message.params?.channel === chatChannel
      && message.params?.action?.type === "chat/turnStarted"
      && message.params?.action?.turnId === turnId);
    expect(started.params!.origin).toEqual({ clientId: "ahp-test", clientSeq: 1 });
    expect(started.params!.action.message.text).toBe("HELLO-AHP");

    // The owner entry is durable before inference, so the active turn is visible mid-flight.
    const mid = resultOf(await client.request("subscribe", { channel: chatChannel }));
    expect(mid.snapshot.state.activeTurn?.id).toBe(turnId);
    expect(mid.snapshot.state.turns).toEqual([]);

    const part = await client.waitNotification((message) =>
      message.method === "action"
      && message.params?.channel === chatChannel
      && message.params?.action?.type === "chat/responsePart"
      && message.params?.action?.turnId === turnId);
    expect(part.params!.action.part.kind).toBe("markdown");
    expect(part.params!.action.part.content).toBe("PONG");

    const complete = await client.waitNotification((message) =>
      message.method === "action"
      && message.params?.channel === chatChannel
      && message.params?.action?.type === "chat/turnComplete"
      && message.params?.action?.turnId === turnId);
    expect(complete.params!.action.duration).toBeGreaterThanOrEqual(0);

    const done = resultOf(await client.request("subscribe", { channel: chatChannel }));
    expect(done.snapshot.state.activeTurn).toBeUndefined();
    expect(done.snapshot.state.turns).toHaveLength(1);
    expect(done.snapshot.state.turns[0].id).toBe(turnId);
    expect(done.snapshot.state.turns[0].message.text).toBe("HELLO-AHP");
    expect(done.snapshot.state.turns[0].responseParts[0].content).toBe("PONG");

    // Reconnect replays the same turn ids from the durable outbox.
    const replay = resultOf(await client.request("reconnect", {
      clientId: "ahp-test",
      lastSeenServerSeq: 0,
      subscriptions: [chatChannel],
    }));
    expect(replay.type).toBe("replay");
    expect(replay.missing).toEqual([]);
    const replayed = replay.actions.filter((envelope: { channel: string }) => envelope.channel === chatChannel);
    const types = replayed.map((envelope: { action: { type: string } }) => envelope.action.type);
    expect(types).toContain("chat/turnStarted");
    expect(types).toContain("chat/responsePart");
    expect(types).toContain("chat/turnComplete");
    expect(replayed.some((envelope: { action: { type: string; turnId?: string } }) =>
      envelope.action.type === "chat/turnStarted" && envelope.action.turnId === turnId)).toBe(true);

    // Re-dispatching the same turnId after completion must not create a second turn.
    const countStarted = (): number => client.notifications.filter((message) =>
      message.method === "action"
      && message.params?.action?.type === "chat/turnStarted"
      && message.params?.action?.turnId === turnId).length;
    const before = countStarted();
    client.notify("dispatchAction", {
      channel: chatChannel,
      clientSeq: 2,
      action: {
        type: "chat/turnStarted",
        turnId,
        startedAt: new Date().toISOString(),
        message: { text: "HELLO-AHP", origin: { kind: "user" } },
      },
    });
    await Bun.sleep(400);
    expect(countStarted()).toBe(before);
    const again = resultOf(await client.request("subscribe", { channel: chatChannel }));
    expect(again.snapshot.state.turns).toHaveLength(1);

    // Invalid actions get a rejection envelope, not a thrown error.
    client.notify("dispatchAction", {
      channel: chatChannel,
      clientSeq: 3,
      action: { type: "chat/turnStarted", turnId: "bad", message: { text: "" } },
    });
    const rejected = await client.waitNotification((message) =>
      message.method === "action" && Boolean(message.params?.rejectionReason));
    expect(rejected.params!.rejectionReason).toBeTruthy();
  }, 30_000);

  test("chat/delta streams tokens and replay still yields the full part", async () => {
    const { api, ws } = await startObot(stubInference({ stream: true }));
    const created = await fetch(`${api}/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Deltas", kind: "app" }),
    });
    const workspace = await created.json() as { id: string };
    const chatChannel = `ahp-chat:/${workspace.id}`;

    const client = new AhpClient(ws);
    cleanups.push(() => client.close());
    await client.open();
    resultOf(await client.request("initialize", {
      clientId: "delta-test",
      protocolVersions: ["1.1.0"],
      initialSubscriptions: ["ahp-root://"],
    }));
    resultOf(await client.request("subscribe", { channel: chatChannel }));

    const turnId = `turn-${crypto.randomUUID()}`;
    client.notify("dispatchAction", {
      channel: chatChannel,
      clientSeq: 1,
      action: {
        type: "chat/turnStarted",
        turnId,
        startedAt: new Date().toISOString(),
        message: { text: "STREAM-ME", origin: { kind: "user" } },
      },
    });

    await client.waitNotification((message) =>
      message.method === "action"
      && message.params?.action?.type === "chat/delta"
      && message.params?.action?.turnId === turnId);
    await client.waitNotification((message) =>
      message.method === "action"
      && message.params?.action?.type === "chat/turnComplete"
      && message.params?.action?.turnId === turnId);

    const live = client.notifications
      .filter((message) => message.method === "action"
        && message.params?.channel === chatChannel
        && message.params?.action?.turnId === turnId)
      .map((message) => message.params!.action);
    const deltas = live.filter((action) => action.type === "chat/delta").map((action) => action.content);
    expect(deltas).toEqual(["PO", "NG"]);
    // The first delta creates the markdown part; the durable full part is not
    // appended live, so the text is not duplicated.
    expect(live.filter((action) => action.type === "chat/responsePart")).toHaveLength(1);
    expect(live.filter((action) => action.type === "chat/responsePart")[0].part.content).toBe("");
    expect(live.some((action) => action.type === "chat/responsePart" && action.part.content === "PONG")).toBe(false);

    // A replay reconstructs the same turn from the durable response part.
    const replay = resultOf(await client.request("reconnect", {
      clientId: "delta-test",
      lastSeenServerSeq: 0,
      subscriptions: [chatChannel],
    }));
    const replayed = replay.actions.filter((envelope: { channel: string }) => envelope.channel === chatChannel);
    const parts = replayed
      .filter((envelope: { action: { type: string } }) => envelope.action.type === "chat/responsePart")
      .map((envelope: { action: { part: { content: string } } }) => envelope.action.part.content);
    expect(parts).toContain("PONG");

    const snapshot = resultOf(await client.request("subscribe", { channel: chatChannel }));
    expect(snapshot.snapshot.state.turns[0].responseParts[0].content).toBe("PONG");
  }, 30_000);

  test("a failed turn ends with chat/error and never fakes completion", async () => {
    const { api, ws } = await startObot(stubInference({ fail: true }));
    const created = await fetch(`${api}/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Failing", kind: "app" }),
    });
    expect(created.status).toBe(201);
    const workspace = await created.json() as { id: string };
    const chatChannel = `ahp-chat:/${workspace.id}`;

    const client = new AhpClient(ws);
    cleanups.push(() => client.close());
    await client.open();
    resultOf(await client.request("initialize", {
      clientId: "ahp-test",
      protocolVersions: ["1.1.0"],
      initialSubscriptions: ["ahp-root://"],
    }));
    resultOf(await client.request("subscribe", { channel: chatChannel }));

    const turnId = `turn-${crypto.randomUUID()}`;
    client.notify("dispatchAction", {
      channel: chatChannel,
      clientSeq: 1,
      action: {
        type: "chat/turnStarted",
        turnId,
        startedAt: new Date().toISOString(),
        message: { text: "FAIL-ME", origin: { kind: "user" } },
      },
    });

    const error = await client.waitNotification((message) =>
      message.method === "action"
      && message.params?.channel === chatChannel
      && message.params?.action?.type === "chat/error"
      && message.params?.action?.turnId === turnId);
    expect(error.params!.action.part.kind).toBe("error");
    expect(error.params!.action.part.error.message).toContain("500");

    await Bun.sleep(300);
    const completed = client.notifications.filter((message) =>
      message.method === "action"
      && message.params?.action?.type === "chat/turnComplete"
      && message.params?.action?.turnId === turnId);
    expect(completed).toEqual([]);

    const snapshot = resultOf(await client.request("subscribe", { channel: chatChannel }));
    expect(snapshot.snapshot.state.activeTurn).toBeUndefined();
    expect(snapshot.snapshot.state.turns).toEqual([]);
  }, 30_000);

  test("rejects an unsupported protocol version and advertises supported ones", async () => {
    const { ws } = await startObot(stubInference());
    const client = new AhpClient(ws);
    cleanups.push(() => client.close());
    await client.open();

    const response = await client.request("initialize", {
      clientId: "old-client",
      protocolVersions: ["0.1.0"],
    });
    expect(response.error?.code).toBe(-32005);
    const data = response.error?.data as { supportedVersions: string[] };
    expect(data.supportedVersions).toContain("1.1.0");
  }, 20_000);
});
