/**
 * Deterministic ACP agent for context-engine tests. It knows only what its session saw.
 *  - usage_update after every prompt: used = chars seen × FAKE_TOKENS_PER_CHAR, size = FAKE_SIZE
 *  - "CHECKPOINT REQUEST": JSON checkpoint built from its own history (codeword, tried-and-failed,
 *    goal), asserting ci = FAKE_BELIEVE_CI
 *  - "QUESTION:": "ANSWER codeword=… deadends=… runtime=… history=N" from its own history
 *  - FAKE_COMPACT_ON_TURN=n: emits compaction_update(completed) on turn n
 */
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const name = process.argv[2] ?? process.env.FAKE_NAME ?? "A";
const perChar = Number(process.env.FAKE_TOKENS_PER_CHAR ?? "0.25");
const size = Number(process.env.FAKE_SIZE ?? "100000");
const compactOn = Number(process.env.FAKE_COMPACT_ON_TURN ?? "0");
const history = new Map<string, string[]>();

const find = (h: string[], re: RegExp) => {
  for (let i = h.length - 1; i >= 0; i--) {
    const m = re.exec(h[i]!);
    if (m) return m[1];
  }
  return undefined;
};
const all = (h: string[], re: RegExp) => [...new Set(h.flatMap((t) => [...t.matchAll(re)].map((m) => m[1]!)))];

agent({ name: `fake-${name}` })
  .onRequest("initialize", () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: false } }))
  .onRequest("session/new", () => {
    const sessionId = `fake${name}-${crypto.randomUUID()}`;
    history.set(sessionId, []);
    return { sessionId };
  })
  .onRequest("session/prompt", async ({ params, client }) => {
    const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n");
    const h = history.get(params.sessionId)!;
    const prior = [...h];
    h.push(text);
    const say = (t: string) =>
      client.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } },
      });

    let reply = `ACK ${name}`;
    if (text.includes("CHECKPOINT REQUEST")) {
      const codeword = find(prior, /codeword is ([A-Z0-9-]+)/);
      reply = JSON.stringify({
        goal: find(prior, /Goal: (.+)/) ?? "unknown",
        plan: [{ step: "implement", status: "doing" }],
        decisions: codeword ? [{ text: `codeword is ${codeword}` }] : [],
        deadEnds: all(prior, /tried ([\w-]+) and it failed/g),
        openQuestions: [],
        next: "continue implementing",
        assert: process.env.FAKE_BELIEVE_CI ? { ci: process.env.FAKE_BELIEVE_CI } : undefined,
      });
    } else if (text.includes("QUESTION:")) {
      const seen = [...prior, text];
      reply = `ANSWER codeword=${find(seen, /codeword is ([A-Z0-9-]+)/) ?? "UNKNOWN"} deadends=${all(seen, /tried ([\w-]+) and it failed/g).join(",") || "-"} runtime=${name} history=${prior.length}`;
    }
    await say(reply);

    const chars = h.reduce((n, t) => n + t.length, 0);
    await client.notify("session/update", {
      sessionId: params.sessionId,
      update: { sessionUpdate: "usage_update", used: Math.round(chars * perChar), size },
    });
    if (compactOn && h.length === compactOn) {
      await client.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "compaction_update",
          compactionId: `c${h.length}`,
          status: "completed",
          summary: [{ type: "text", text: "summary written by the agent itself" }],
        },
      });
    }
    return { stopReason: "end_turn" };
  })
  .onNotification("session/cancel", () => {})
  .connect(
    ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
