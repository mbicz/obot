import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { EntryKind, Scope, Trust } from "../../../contract/obot";

/**
 * Ledger (append-only Entries) + curated Notes (versioned) + attention, per the v0 contract.
 * The spike keeps one workspace and string ids; shapes follow `contract/obot.ts`.
 */

export interface EntryRow {
  id: string;
  seq: number;
  kind: EntryKind;
  trust: Trust;
  scope: Scope;
  threads: string[];
  by: { agent?: string; role?: string; run?: string; source?: string };
  digest: string;
  body: unknown;
  refs: string[];
  recalled: boolean;
  sha256: string;
}

export interface NoteRow {
  id: string;
  path: string;
  scope: Scope;
  pinned: boolean;
  version: number;
  text: string;
  cites: string[];
  status: "active" | "superseded";
  sha256: string;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const SCHEMA = `
create table if not exists entry (
  seq integer primary key, id text unique not null, kind text not null, trust text not null,
  scope text not null, threads text not null, by_ text not null, digest text not null,
  body text not null, refs text not null, recalled integer not null, sha256 text not null
);
create table if not exists note (
  id text not null, version integer not null, path text not null, scope text not null,
  pinned integer not null, text text not null, cites text not null, status text not null,
  sha256 text not null, primary key (id, version)
);
create table if not exists attention (
  id text primary key, task text not null, question text not null, state text not null
);`;

export class Store {
  readonly db: Database;

  constructor(path = ":memory:") {
    this.db = new Database(path);
    this.db.exec("pragma journal_mode = wal;");
    this.db.exec(SCHEMA);
  }

  append(e: Omit<EntryRow, "id" | "seq" | "sha256" | "recalled" | "refs" | "threads" | "by"> &
    Partial<Pick<EntryRow, "refs" | "threads" | "by" | "recalled">>): EntryRow {
    const digest = e.digest.length > 160 ? `${e.digest.slice(0, 157)}…` : e.digest;
    const payload = JSON.stringify([e.kind, e.trust, e.scope, e.body]);
    const row = this.db
      .query(
        `insert into entry (id, kind, trust, scope, threads, by_, digest, body, refs, recalled, sha256)
         values ('pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning seq`,
      )
      .get(
        e.kind,
        e.trust,
        JSON.stringify(e.scope),
        JSON.stringify(e.threads ?? []),
        JSON.stringify(e.by ?? {}),
        digest,
        JSON.stringify(e.body),
        JSON.stringify(e.refs ?? []),
        e.recalled ? 1 : 0,
        sha256(payload),
      ) as { seq: number };
    const id = `ent_${row.seq}`;
    this.db.query("update entry set id = ? where seq = ?").run(id, row.seq);
    return this.entry(id)!;
  }

  entry(id: string): EntryRow | null {
    const r = this.db.query("select * from entry where id = ?").get(id) as Record<string, unknown> | null;
    return r ? toEntry(r) : null;
  }

  entries(after = 0): EntryRow[] {
    return (this.db.query("select * from entry where seq > ? order by seq").all(after) as Record<string, unknown>[]).map(toEntry);
  }

  head(): number {
    return (this.db.query("select coalesce(max(seq), 0) as s from entry").get() as { s: number }).s;
  }

  /** Active notes (latest version of each id). */
  notes(): NoteRow[] {
    return (
      this.db
        .query(
          `select n.* from note n join (select id, max(version) v from note group by id) m
           on n.id = m.id and n.version = m.v where n.status = 'active' order by n.path`,
        )
        .all() as Record<string, unknown>[]
    ).map(toNote);
  }

  /** Digest of the live note set: the consolidation precondition. */
  notesDigest(): string {
    return sha256(this.notes().map((n) => `${n.id}@${n.version}:${n.sha256}`).join("\n"));
  }

  writeNote(n: Omit<NoteRow, "version" | "sha256" | "status">, version: number): NoteRow {
    const sha = sha256(`${n.path}\n${n.text}`);
    this.db
      .query("insert into note (id, version, path, scope, pinned, text, cites, status, sha256) values (?, ?, ?, ?, ?, ?, ?, 'active', ?)")
      .run(n.id, version, n.path, JSON.stringify(n.scope), n.pinned ? 1 : 0, n.text, JSON.stringify(n.cites), sha);
    return { ...n, version, sha256: sha, status: "active" };
  }

  retireNote(id: string, version: number): void {
    this.db.query("insert into note (id, version, path, scope, pinned, text, cites, status, sha256) select id, ?, path, scope, pinned, text, cites, 'superseded', sha256 from note where id = ? and version = ?").run(version + 1, id, version);
  }

  ask(task: string, question: string): string {
    const { c } = this.db.query("select count(*) as c from attention").get() as { c: number };
    const id = `att_${c + 1}`;
    this.db.query("insert into attention (id, task, question, state) values (?, ?, ?, 'open')").run(id, task, question);
    return id;
  }

  openAttention(): Array<{ id: string; task: string; question: string }> {
    return this.db.query("select id, task, question from attention where state = 'open' order by id").all() as Array<{
      id: string;
      task: string;
      question: string;
    }>;
  }
}

function toEntry(r: Record<string, unknown>): EntryRow {
  return {
    id: r.id as string,
    seq: r.seq as number,
    kind: r.kind as EntryKind,
    trust: r.trust as Trust,
    scope: JSON.parse(r.scope as string),
    threads: JSON.parse(r.threads as string),
    by: JSON.parse(r.by_ as string),
    digest: r.digest as string,
    body: JSON.parse(r.body as string),
    refs: JSON.parse(r.refs as string),
    recalled: r.recalled === 1,
    sha256: r.sha256 as string,
  };
}

function toNote(r: Record<string, unknown>): NoteRow {
  return {
    id: r.id as string,
    version: r.version as number,
    path: r.path as string,
    scope: JSON.parse(r.scope as string),
    pinned: r.pinned === 1,
    text: r.text as string,
    cites: JSON.parse(r.cites as string),
    status: r.status as NoteRow["status"],
    sha256: r.sha256 as string,
  };
}
