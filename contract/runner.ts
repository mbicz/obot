import type { RuntimeChoice } from "./config";
import type { RuntimeInfo } from "./ops";
import type { RunnerId, SessionRef } from "./primitives";

/**
 * Runner port: what the control plane needs from anything hosting ACP agents. Local stdio,
 * remote runners and the Paseo adapter all implement it. Maps 1:1 onto ACP v1 (+ unstable fork).
 * @req EXE-1 EXE-2 EXE-4 CTX-6
 */
export interface RunnerPort {
  open(runtime: RuntimeChoice, env: Record<string, string>, meta: { traceparent?: string }): Promise<RunnerConnection>;
  probe(): Promise<RuntimeInfo[]>;
}

/** @req EXE-1 EXE-4 EXE-5 EXE-8 CTX-6 OPS-5 */
export interface RunnerConnection {
  capabilities: RuntimeInfo["capabilities"];
  newSession(req: SessionReq): Promise<string>;
  loadSession(req: SessionReq & { sessionId: string }): Promise<void>;
  forkSession?(req: SessionReq & { sessionId: string }): Promise<string>;
  prompt(req: { sessionId: string; text: string; idempotencyKey: string }): Promise<{ stopReason: string; text: string }>;
  cancel(sessionId: string): Promise<void>;
  /** Every session/update: liveness, usage_update, compaction_update, tool calls, diffs. */
  onUpdate(cb: (u: { sessionId: string; update: unknown }) => void): void;
  /** ACP session/request_permission, answered by grants/policy or routed to Attention. @req EXE-8 */
  onPermission(cb: (req: { sessionId: string; toolCall: unknown; options: Array<{ optionId: string; kind: string }> }) => Promise<{ optionId: string } | "cancelled">): void;
  exited: Promise<number | null>;
  close(): Promise<void>;
}

export interface SessionReq {
  cwd: string;
  systemPrompt?: { mode: "append" | "override"; content: string };
  mcpServers: unknown[];
  /** Propagated as ACP `_meta.traceparent`. @req OPS-5 */
  meta?: { traceparent?: string };
}

/**
 * Remote runner wire protocol: the runner dials out to `wss://<obot>/v1/runner` with a runner
 * token, so machines behind NAT work (BYOM). The runner is stateless: it spawns ACP agents and
 * tunnels their stdio frames. `fence` on every control message rejects stale instructions.
 * @req EXE-2 WRK-4 API-4
 */
export type RunnerToServer =
  | { t: "hello"; runner: RunnerId; version: string; runtimes: RuntimeInfo[]; maxConcurrentSessions: number }
  | { t: "opened"; conn: string; pid: number }
  | { t: "acp"; conn: string; frame: unknown } // one ACP JSON-RPC message from the agent
  | { t: "exited"; conn: string; code: number | null; signal?: string }
  | { t: "heartbeat"; load: { sessions: number; memMb: number } }
  | { t: "error"; conn?: string; code: string; message: string };

/** @req EXE-2 WRK-4 */
export type ServerToRunner =
  | { t: "welcome"; heartbeatMs: number }
  | { t: "open"; conn: string; session: SessionRef; fence: number; runtime: RuntimeChoice; env: Record<string, string>; cwd: string; worktree?: { repo: string; branch: string; base: string } }
  | { t: "acp"; conn: string; fence: number; frame: unknown } // one ACP JSON-RPC message to the agent
  | { t: "kill"; conn: string; fence: number; signal: "SIGTERM" | "SIGKILL" }
  | { t: "probe" }
  | { t: "drain" };
