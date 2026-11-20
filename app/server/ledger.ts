import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AgentId, Card, ChatMessage, Entry, EntryId, FeedItem, InputId, Instant, Page,
  Seq, ServerEvent, Workspace, WorkspaceId,
} from "../../contract/index.ts";
import type { Config } from "./config.ts";

export const COORDINATOR_ID = "agt_coordinator" as AgentId;

export interface AppendRow {
  id: string;
  workspace: WorkspaceId;
  kind: "chat.owner" | "chat.agent";
  actor: "owner" | AgentId;
  text: string;
  cards: Card[];
  via: "web" | "api" | "slack-dm";
}

interface EntryRow {
  seq: number;
  id: string;
  workspace: string;
  kind: string;
  actor: string;
  text: string;
  cards: string;
  via: string;
  at: string;
}

interface WorkspaceRow {
  id: string;
  name: string;
  kind: string;
  coordinator: string;
  router: string;
  max_concurrent_runs: number;
  created_at: string;
}

/** The append-only ledger is the truth; chat, feed and stream events are projections of it. */
export class Ledger {
  readonly db: Database;

  constructor(private readonly cfg: Config, path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        coordinator TEXT NOT NULL,
        router TEXT NOT NULL,
        max_concurrent_runs INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        workspace TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        text TEXT NOT NULL,
        cards TEXT NOT NULL DEFAULT '[]',
        via TEXT NOT NULL DEFAULT 'web',
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        request_text TEXT NOT NULL,
        reply_id TEXT NOT NULL
      );
    `);
  }

  private defaultRouter(): Workspace["router"] {
    const { base, model } = this.cfg.litellm;
    const endpoint = { endpoint: base, model, credential: "env:OBOT_LITELLM_KEY" };
    return {
      decision: { provider: "chat", ...endpoint },
      escalation: endpoint,
      thresholds: { escalateBelow: 0.5, askBelow: 0.25 },
      batch: { maxEvents: 20, maxWait: "PT1S" },
    };
  }

  private toWorkspace(row: WorkspaceRow): Workspace {
    return {
      id: row.id as WorkspaceId,
      name: row.name,
      kind: row.kind as Workspace["kind"],
      repos: [],
      coordinator: row.coordinator as AgentId,
      maxConcurrentRuns: row.max_concurrent_runs,
      router: JSON.parse(row.router) as Workspace["router"],
    };
  }

  createWorkspace(name: string, kind: Workspace["kind"], coordinator: AgentId): Workspace {
    const id = `ws_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const at = new Date().toISOString();
    this.db.query(
      "INSERT INTO workspaces (id,name,kind,coordinator,router,max_concurrent_runs,created_at) VALUES (?,?,?,?,?,?,?)",
    ).run(id, name, kind, coordinator, JSON.stringify(this.defaultRouter()), 2, at);
    return this.getWorkspace(id as WorkspaceId)!;
  }

  listWorkspaces(): Page<Workspace> {
    const rows = this.db.query("SELECT * FROM workspaces ORDER BY created_at").all() as WorkspaceRow[];
    return { data: rows.map((r) => this.toWorkspace(r)) };
  }

  getWorkspace(id: WorkspaceId): Workspace | undefined {
    const row = this.db.query("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | null;
    return row ? this.toWorkspace(row) : undefined;
  }

  /** One append produces exactly one stream event, in the same transaction order. */
  append(row: AppendRow): { seq: Seq; at: Instant; event: ServerEvent } {
    const at = new Date().toISOString();
    const result = this.db.query(
      "INSERT INTO entries (id,workspace,kind,actor,text,cards,via,at) VALUES (?,?,?,?,?,?,?,?)",
    ).run(row.id, row.workspace, row.kind, row.actor, row.text, JSON.stringify(row.cards), row.via, at);
    const seq = Number(result.lastInsertRowid);
    const stored: EntryRow = { seq, ...row, cards: JSON.stringify(row.cards), at };
    return { seq, at, event: this.eventFor(stored) };
  }

  chat(ws: WorkspaceId, after: Seq = 0, limit = 50): Page<ChatMessage> {
    const rows = this.db.query(
      `SELECT * FROM entries WHERE workspace = ? AND kind IN ('chat.owner','chat.agent') AND seq > ?
       ORDER BY seq ASC LIMIT ?`,
    ).all(ws, after, limit) as EntryRow[];
    return { data: rows.map((r) => this.toChat(r)) };
  }

  messageById(id: string): ChatMessage | undefined {
    const r = this.db.query(
      "SELECT * FROM entries WHERE id = ? AND kind IN ('chat.owner','chat.agent')",
    ).get(id) as EntryRow | null;
    return r ? this.toChat(r) : undefined;
  }

  private toChat(r: EntryRow): ChatMessage {
    return {
      id: r.id as InputId | EntryId,
      workspace: r.workspace as WorkspaceId,
      from: r.kind === "chat.owner" ? "owner" : (r.actor as AgentId),
      text: r.text,
      cards: JSON.parse(r.cards) as Card[],
      via: r.via as ChatMessage["via"],
      at: r.at,
    };
  }

  feed(ws?: WorkspaceId, after: Seq = 0): Page<FeedItem> {
    const rows = (ws
      ? this.db.query("SELECT * FROM entries WHERE workspace = ? AND kind = 'chat.agent' AND seq > ? ORDER BY seq ASC LIMIT 200").all(ws, after)
      : this.db.query("SELECT * FROM entries WHERE kind = 'chat.agent' AND seq > ? ORDER BY seq ASC LIMIT 200").all(after)
    ) as EntryRow[];
    return { data: rows.map((r) => this.toFeed(r)) };
  }

  private toFeed(r: EntryRow): FeedItem {
    return {
      seq: r.seq,
      workspace: r.workspace as WorkspaceId,
      agent: r.actor as AgentId,
      kind: "said",
      text: r.text,
      cards: JSON.parse(r.cards) as Card[],
      urgency: "info",
      entry: `ent_${r.seq}` as EntryId,
      at: r.at,
    };
  }

  private toEntry(r: EntryRow): Entry {
    return {
      id: `ent_${r.seq}` as EntryId,
      seq: r.seq,
      workspace: r.workspace as WorkspaceId,
      kind: r.kind === "chat.owner" ? "input" : "output",
      trust: r.kind === "chat.owner" ? "owner" : "agent",
      scope: { kind: "workspace" },
      threads: [],
      by: r.kind === "chat.owner" ? {} : { agent: COORDINATOR_ID },
      digest: r.text.slice(0, 160),
      body: { text: r.text, via: r.via },
      refs: [],
      recalled: false,
      at: r.at,
      sha256: createHash("sha256").update(r.text).digest("hex"),
    };
  }

  private eventFor(r: EntryRow): ServerEvent {
    return r.kind === "chat.owner"
      ? { type: "entry.appended", seq: r.seq, entry: this.toEntry(r) }
      : { type: "feed.item", seq: r.seq, item: this.toFeed(r) };
  }

  /** Replayable stream; the SSE id is the ledger seq (API-5). */
  eventsAfter(after: Seq): ServerEvent[] {
    const rows = this.db.query("SELECT * FROM entries WHERE seq > ? ORDER BY seq ASC LIMIT 500").all(after) as EntryRow[];
    return rows.map((r) => this.eventFor(r));
  }

  idempotencyGet(key: string): { requestText: string; replyId: string } | undefined {
    const r = this.db.query("SELECT request_text, reply_id FROM idempotency WHERE key = ?").get(key) as
      | { request_text: string; reply_id: string }
      | null;
    return r ? { requestText: r.request_text, replyId: r.reply_id } : undefined;
  }

  idempotencyPut(key: string, ws: WorkspaceId, requestText: string, replyId: string): void {
    this.db.query("INSERT INTO idempotency (key,workspace,request_text,reply_id) VALUES (?,?,?,?)")
      .run(key, ws, requestText, replyId);
  }

  close(): void {
    this.db.close();
  }
}
