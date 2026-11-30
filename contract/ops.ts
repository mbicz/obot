import type { AgentId, Cost, ExportId, Instant, OrgId, RunnerId, TaskId, TokenId, UserId, WebhookId, WorkspaceId } from "./primitives";
import type { OrgRole } from "./auth";

/** Machines that host ACP agents. @req EXE-2 EXE-6 */
export interface Runner {
  id: RunnerId;
  name: string;
  kind: "local" | "remote" | "paseo";
  /** Paseo daemon URL for kind `paseo`. */
  endpoint?: string;
  maxConcurrentSessions: number;
  state: "online" | "offline" | "draining";
  runtimes: RuntimeInfo[];
  lastSeenAt?: Instant;
}

/** Discovered by probing `initialize` on the runner. @req EXE-1 */
export interface RuntimeInfo {
  command: string[];
  name: string;
  version?: string;
  capabilities: { load: boolean; resume: boolean; fork: boolean; usage: boolean; compaction: boolean };
  models: string[];
  available: boolean;
}

/** @req OPS-1 */
export interface Usage {
  period: { from: Instant; to: Instant };
  total: Cost;
  byAgent: Array<{ agent: AgentId; cost: Cost; runs: number }>;
  byTask: Array<{ task: TaskId; cost: Cost; runs: number }>;
  router: { decisions: number; cost: Cost; p95Ms: number };
  budgets: Array<{ scope: "workspace" | "agent" | "task"; id: string; used: number; state: "ok" | "warn" | "exhausted" }>;
}

/** @req OPS-2 EXE-5 */
export interface Health {
  status: "ok" | "degraded" | "down";
  /** Release version, matching the package that built the server. */
  version: string;
  components: Array<{
    kind: "store" | "scheduler" | "router" | "runner" | "source" | "outbox" | "watchdog";
    id?: string;
    status: "ok" | "degraded" | "down";
    detail?: string;
    since: Instant;
  }>;
  stuckRuns: number;
  openAttention: number;
}

/** @req API-4 */
export interface Token {
  id: TokenId;
  name: string;
  /** `session` is a hosted login: its scopes follow the member's role. */
  kind: "owner" | "runner" | "session";
  scopes: TokenScope[];
  workspaces: WorkspaceId[] | "*";
  createdAt: Instant;
  expiresAt?: Instant;
  lastUsedAt?: Instant;
  /** Set on a session token: the user and organization it stands for. */
  user?: UserId;
  org?: OrgId;
  role?: OrgRole;
}

/** Agent tokens are minted per run and never listed here. */
export type TokenScope = "read" | "write" | "admin" | "secrets" | "runner";

/** Signed outbound event delivery (Standard Webhooks). @req API-5 */
export interface OutboundWebhook {
  id: WebhookId;
  url: string;
  events: string[];
  secretFingerprint: string;
  state: "active" | "failing" | "disabled";
}

/** @req OPS-4 IDN-5 */
export interface ExportJob {
  id: ExportId;
  what: { kind: "workspace"; workspace: WorkspaceId; include: Array<"ledger" | "notes" | "config" | "skills"> } | { kind: "agent"; agent: AgentId };
  state: "running" | "ready" | "failed";
  url?: string;
  sha256?: string;
  createdAt: Instant;
}

/** Portable agent file (Letta `.af` idea): identity, roles, notes, skills; secrets never included. @req IDN-5 */
export interface AgentFile {
  format: "obot-agent/1";
  agent: { name: string; soul: string; activeHours?: unknown };
  roles: unknown[];
  notes: Array<{ path: string; scope: "agent" | "person"; pinned: boolean; text: string }>;
  skills: Array<{ name: string; bundleSha256: string }>;
}

/**
 * Server deployment contract (config file / env). One process, one SQLite file, no external
 * control plane; runners and sources connect to it.
 * @req OPS-6
 */
export interface Deployment {
  listen: string;
  publicUrl: string;
  dataDir: string;
  /** Config repo synced by `POST /v1/config:sync`. */
  configRepo?: { url: string; ref: string };
  /** Vault key for credentials at rest (from env or a keyfile). */
  vault: { keyFrom: "env" | "file"; ref: string };
  tls?: { cert: string; key: string };
}
