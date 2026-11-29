/**
 * Deterministic OpenAI-compatible endpoint for the app e2e.
 *
 * The e2e checks that a prompt's nonce reaches a reply through the real
 * provider transport, not that a particular model is online. This stub answers
 * any chat completion by echoing the last nonce it sees, so the suite runs
 * without inference, network access, or a model.
 */
const NONCE = /(?:OBOT-(?:E2E|ACP)-|UI-|CLI-)[A-Z0-9-]+/g;

export interface InferenceStub {
  readonly url: string;
  stop(): void;
}

export function startInferenceStub(): InferenceStub {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      const body = await req.text();
      // A slow turn lets the e2e observe derived presence mid-reply.
      if (body.includes("E2E-SLOW")) await Bun.sleep(3_000);
      const text = body.match(NONCE)?.at(-1) ?? "OK";
      let stream = false;
      try {
        stream = (JSON.parse(body) as { stream?: unknown }).stream === true;
      } catch {
        // A non-JSON body still gets a plain completion.
      }
      if (!stream) {
        return Response.json({ choices: [{ message: { role: "assistant", content: text } }] });
      }
      const frame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
      return new Response(
        frame({ choices: [{ delta: { role: "assistant", content: text } }] }) +
          frame({ choices: [{ delta: {}, finish_reason: "stop" }] }) +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return {
    url: `${server.url.href.replace(/\/+$/, "")}/v1`,
    stop: () => server.stop(true),
  };
}
