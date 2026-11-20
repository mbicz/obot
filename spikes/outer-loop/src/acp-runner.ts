import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { client, ndJsonStream, PROTOCOL_VERSION, type ClientConnection, type SessionUpdate } from "@agentclientprotocol/sdk";

export interface TurnResult {
  stopReason: string;
  text: string;
}

/**
 * One ACP agent process over stdio: the simplest implementation of the downstream
 * broker port (obot spawns the agent itself). Paseo or a remote runner would
 * implement the same surface.
 */
export class AcpRunner {
  readonly #proc: ChildProcess;
  readonly #conn: ClientConnection;
  /** Agent message text per session for the current turn. */
  readonly #texts: Map<string, string[]>;
  #canLoad = false;
  /** Resolves when the agent process exits for any reason. */
  readonly exited: Promise<number | null>;

  private constructor(proc: ChildProcess, conn: ClientConnection, texts: Map<string, string[]>) {
    this.#proc = proc;
    this.#conn = conn;
    this.#texts = texts;
    const { promise, resolve } = Promise.withResolvers<number | null>();
    proc.once("exit", (code) => resolve(code));
    this.exited = promise;
  }

  /**
   * `onUpdate` fires on every `session/update`: proof the agent is alive and working
   * (liveness), plus usage_update / compaction_update for external compaction.
   */
  static async spawn(
    command: string[],
    env: Record<string, string> = {},
    onUpdate?: (sessionId: string, update: SessionUpdate) => void,
  ): Promise<AcpRunner> {
    const [bin, ...args] = command;
    if (!bin) throw new Error("empty agent command");
    const proc = spawn(bin, args, { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
    const stream = ndJsonStream(
      Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.stdout!) as unknown as ReadableStream<Uint8Array>,
    );
    const texts = new Map<string, string[]>();
    const app = client({ name: "obot" })
      .onNotification("session/update", ({ params }) => {
        onUpdate?.(params.sessionId, params.update);
        const u = params.update;
        if (u.sessionUpdate !== "agent_message_chunk" || u.content.type !== "text") return;
        let buf = texts.get(params.sessionId);
        if (!buf) texts.set(params.sessionId, (buf = []));
        buf.push(u.content.text);
      })
      // Unattended: take the first allow option. Authority lives in obot's brokered tools, not here.
      .onRequest("session/request_permission", ({ params }) => {
        const allow = params.options.find((o) => o.kind.startsWith("allow")) ?? params.options[0];
        return allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      });
    const runner = new AcpRunner(proc, app.connect(stream), texts);
    const init = await runner.#conn.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      // Ask agents to report their own compactions, so obot can audit them and roll over.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } },
    });
    runner.#canLoad = Boolean(init.agentCapabilities?.loadSession);
    return runner;
  }

  get pid(): number | undefined {
    return this.#proc.pid;
  }

  /** The agent advertised `loadSession`, so a crashed session can be resumed by id. */
  get canLoad(): boolean {
    return this.#canLoad;
  }

  async newSession(cwd: string): Promise<string> {
    return (await this.#conn.agent.request("session/new", { cwd, mcpServers: [] })).sessionId;
  }

  async loadSession(sessionId: string, cwd: string): Promise<void> {
    await this.#conn.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
    // load replays history as session/update; that isn't output of the next turn.
    this.#texts.delete(sessionId);
  }

  async prompt(sessionId: string, text: string): Promise<TurnResult> {
    this.#texts.delete(sessionId);
    const res = await this.#conn.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    const out = (this.#texts.get(sessionId) ?? []).join("");
    this.#texts.delete(sessionId);
    return { stopReason: res.stopReason, text: out };
  }

  async cancel(sessionId: string): Promise<void> {
    await this.#conn.agent.notify("session/cancel", { sessionId });
  }

  kill(): void {
    this.#proc.kill("SIGKILL");
  }

  async close(): Promise<void> {
    this.#conn.close();
    if (this.#proc.exitCode === null && this.#proc.signalCode === null) this.#proc.kill("SIGTERM");
    await this.exited;
  }
}
