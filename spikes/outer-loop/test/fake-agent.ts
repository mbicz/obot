/**
 * Deterministic ACP agent for outer-loop tests. Sessions persist in FAKE_STATE/<id>.json
 * so a fresh process can `session/load` what a killed one started (like a real agent's
 * on-disk session store). Prompt directives:
 *   HANG          first time only: never finish the turn (the test kills the process)
 *   CRASH         exit(1) mid-turn, every time
 *   DO:remember X reply "REMEMBER fact: X"
 *   DO:done       reply "REPORT done: …" (otherwise "REPORT waiting: …")
 *   DO:spawn B:G  reply "SPAWN B: G DO:done" (start a child loop for bot B)
 * Every reply also states which refs ([mN] memory, [LN] loops) the prompt carried and how
 * many prior prompts the session holds, so tests can tell memory-by-reference from session
 * history.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const dir = process.env.FAKE_STATE ?? "/tmp/obot-fake";
const canLoad = process.env.FAKE_LOAD === "1";
/** "complete": persist a request only when its turn finishes, like omp loses a request killed early. */
const persistOnReceipt = process.env.FAKE_PERSIST !== "complete";
mkdirSync(dir, { recursive: true });

const file = (id: string) => join(dir, `${id}.json`);
const read = (id: string): string[] => (existsSync(file(id)) ? JSON.parse(readFileSync(file(id), "utf8")) : []);

agent({ name: "fake" })
  .onRequest("initialize", () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: canLoad },
  }))
  .onRequest("session/new", () => {
    const sessionId = `fake-${crypto.randomUUID()}`;
    writeFileSync(file(sessionId), "[]");
    return { sessionId };
  })
  .onRequest("session/load", ({ params }) => {
    if (!canLoad || !existsSync(file(params.sessionId))) throw new Error("session not found");
    return {};
  })
  .onRequest("session/prompt", async ({ params, client }) => {
    const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n");
    const prior = read(params.sessionId);
    const persist = () => writeFileSync(file(params.sessionId), JSON.stringify([...prior, text]));
    if (persistOnReceipt) persist();

    if (text.includes("CRASH")) process.exit(1);
    // Like a real agent, show life before working; the outer loop records it as liveness.
    await client.notify("session/update", {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "received" } },
    });
    if (text.includes("HANG") && !existsSync(join(dir, "hung-once"))) {
      writeFileSync(join(dir, "hung-once"), "");
      await Promise.withResolvers<never>().promise;
    }

    const refs = [...text.matchAll(/\[((?:m|L)\d+)\]/g)].map((m) => m[1]);
    const lines = [`SEEN:${refs.join(",") || "-"} HISTORY:${prior.length}`];
    for (const m of text.matchAll(/DO:remember (\S+)/g)) lines.push(`REMEMBER fact: ${m[1]}`);
    for (const m of text.matchAll(/DO:spawn ([\w-]+):(\S+)/g)) lines.push(`SPAWN ${m[1]}: ${m[2]} DO:done`);
    lines.push(text.includes("DO:done") ? "REPORT done: finished" : "REPORT waiting: nothing to do");
    await client.notify("session/update", {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: lines.join("\n") } },
    });
    if (!persistOnReceipt) persist();
    return { stopReason: "end_turn" };
  })
  .onNotification("session/cancel", () => {})
  .connect(
    ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
