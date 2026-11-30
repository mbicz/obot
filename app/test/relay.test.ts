import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { newRelayRoom, startRelay, type RelayHandle } from "../relay.ts";
import { SealedChannel, parseWireFrame } from "../server/sealed.ts";

/**
 * Relay mode forwards ciphertext and nothing else.
 *
 * The relay is not mocked: these tests open real WebSockets to a real relay and
 * push real sealed frames through it. They prove forwarding, role exclusivity,
 * drop-not-buffer, the size limit, that a snapshot carries no payload, and that
 * a restart forgets every room.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
});

function relay(options: { maxFrameBytes?: number } = {}): RelayHandle {
  const handle = startRelay({ port: 0, hostname: "127.0.0.1", ...options });
  cleanups.push(() => handle.stop());
  return handle;
}

function connect(handle: RelayHandle, room: string, role: "server" | "device"): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${handle.port}/relay?room=${room}&role=${role}`);
}

function opened(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("socket failed to open")), { once: true });
    ws.addEventListener("close", (event) => reject(new Error(`closed ${event.code}`)), { once: true });
  });
}

function nextMessage(ws: WebSocket, timeoutMs = 2_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no frame arrived")), timeoutMs);
    ws.addEventListener("message", (event) => {
      clearTimeout(timer);
      resolve(String(event.data));
    }, { once: true });
  });
}

function nextClose(ws: WebSocket, timeoutMs = 2_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("socket did not close")), timeoutMs);
    ws.addEventListener("close", (event) => {
      clearTimeout(timer);
      resolve(event.code);
    }, { once: true });
  });
}

describe("relay", () => {
  test("a server and a device exchange sealed frames byte for byte", async () => {
    const bridge = relay();
    const room = newRelayRoom();
    const host = connect(bridge, room, "server");
    const device = connect(bridge, room, "device");
    await Promise.all([opened(host), opened(device)]);

    // A real paired key on both sides: the relay sees only the sealed envelope.
    const key = randomBytes(32);
    const hostChannel = new SealedChannel(key, "dev_relay", "server");
    const deviceChannel = new SealedChannel(key, "dev_relay", "device");

    const toDevice = JSON.stringify(hostChannel.seal(JSON.stringify({ method: "ping" })));
    const deviceGot = nextMessage(device);
    host.send(toDevice);
    const forwarded = await deviceGot;
    expect(forwarded).toBe(toDevice);
    expect(deviceChannel.open(parseWireFrame(JSON.parse(forwarded)))).toBe(JSON.stringify({ method: "ping" }));

    const toHost = JSON.stringify(deviceChannel.seal(JSON.stringify({ pong: true })));
    const hostGot = nextMessage(host);
    device.send(toHost);
    expect(await hostGot).toBe(toHost);
    expect(hostChannel.open(parseWireFrame(JSON.parse(await Promise.resolve(toHost))))).toBe(JSON.stringify({ pong: true }));

    const snapshot = bridge.snapshot();
    expect(snapshot.rooms).toHaveLength(1);
    expect(snapshot.rooms[0]!.roles.sort()).toEqual(["device", "server"]);
    expect(snapshot.rooms[0]!.frames).toBe(2);
    // The snapshot is metadata: no room content, nonce or box.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("ping");
    expect(serialized).not.toContain("nonce");
    expect(serialized).not.toContain("box");
  });

  test("a second peer in the same role is refused", async () => {
    const bridge = relay();
    const room = newRelayRoom();
    const host = connect(bridge, room, "server");
    await opened(host);
    const intruder = connect(bridge, room, "server");
    const outcome = await Promise.race([
      nextClose(intruder).then((code) => `close ${code}`),
      opened(intruder).then(() => "opened", () => "failed"),
    ]);
    expect(outcome).not.toBe("opened");
    expect(bridge.snapshot().refused).toBe(1);
    expect(bridge.snapshot().rooms[0]!.roles).toEqual(["server"]);

    // The legitimate peer still works once a device joins.
    const device = connect(bridge, room, "device");
    await opened(device);
    const got = nextMessage(device);
    host.send("sealed-bytes");
    expect(await got).toBe("sealed-bytes");
  });

  test("a frame with no peer is dropped, never buffered", async () => {
    const bridge = relay();
    const room = newRelayRoom();
    const host = connect(bridge, room, "server");
    await opened(host);
    host.send("sent-into-the-void");
    await Bun.sleep(100);
    expect(bridge.snapshot().dropped).toBe(1);

    const device = connect(bridge, room, "device");
    await opened(device);
    const started = performance.now();
    const attempt = await Promise.race([
      nextMessage(device, 400).then(() => "delivered"),
      Bun.sleep(250).then(() => "nothing"),
    ]);
    expect(attempt).toBe("nothing");
    expect(performance.now() - started).toBeLessThan(400);
  });

  test("oversized frames close the connection", async () => {
    const bridge = relay({ maxFrameBytes: 64 });
    const room = newRelayRoom();
    const host = connect(bridge, room, "server");
    const device = connect(bridge, room, "device");
    await Promise.all([opened(host), opened(device)]);
    const closed = nextClose(host);
    host.send("x".repeat(65));
    expect(await closed).toBe(1009);
  });

  test("an unguessable room id is required", async () => {
    const bridge = relay();
    const short = connect(bridge, "short", "server");
    expect(await Promise.race([
      nextClose(short).then((code) => `close ${code}`),
      opened(short).then(() => "opened", () => "failed"),
    ])).not.toBe("opened");
    expect(bridge.snapshot().refused).toBe(1);
  });

  test("a restart forgets every room", async () => {
    const first = relay();
    const room = newRelayRoom();
    const host = connect(first, room, "server");
    await opened(host);
    first.stop();
    expect(first.snapshot().rooms).toHaveLength(0);

    const second = relay();
    const reopened = connect(second, room, "server");
    await opened(reopened);
    expect(second.snapshot().rooms).toHaveLength(1);
    // A fresh room starts with a zero counter: no frames survived the restart.
    expect(second.snapshot().rooms[0]!.frames).toBe(0);
  });
});
