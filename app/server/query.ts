import type { Database } from "bun:sqlite";

/**
 * Read-only SQL over the ledger.
 *
 * The owner may ask arbitrary questions of their own history, but the query
 * cannot write, attach another database or reach SQLite internals. Only a
 * single SELECT over the tables below is accepted. The caller still scopes the
 * result with its own workspace predicate; this module enforces read-only, not
 * authorization.
 */
export const QUERY_TABLES = new Set([
  "entries", "events", "tasks", "runs", "sessions", "inputs", "commands", "triggers",
  "firings", "attention", "notes", "note_versions", "grants", "actions", "feed_items",
  "transcripts", "ahp_turns", "ahp_actions", "agent_surfaces", "rooms", "consolidations",
  "tokens", "channel_links", "sources", "agents", "workspaces", "roles",
]);

const FORBIDDEN = /(--|\/\*|\*\/|;|\b(?:pragma|attach|detach|insert|update|delete|drop|alter|create|replace|vacuum|reindex|begin|commit|rollback|load_extension|readfile|writefile)\b)/i;
const TABLE_REF = /\b(?:from|join)\s+["`\[]?([a-z_][a-z0-9_]*)/gi;
const MAX_ROWS = 1_000;

export class QueryError extends Error {
  constructor(readonly code: "bad_query", message: string) {
    super(message);
    this.name = "QueryError";
  }
}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
}

/** Reject anything that is not one plain SELECT over the allowlisted tables. */
export function validateReadOnly(sql: string): void {
  const text = sql.trim();
  if (!text) throw new QueryError("bad_query", "sql is required");
  if (!/^select\b/i.test(text)) throw new QueryError("bad_query", "only SELECT is allowed");
  if (FORBIDDEN.test(text)) throw new QueryError("bad_query", "the query contains a forbidden keyword");
  const tables = [...text.matchAll(TABLE_REF)].map((match) => match[1]!.toLowerCase());
  for (const table of tables) {
    if (!QUERY_TABLES.has(table)) throw new QueryError("bad_query", `table is not queryable: ${table}`);
  }
}

export function runReadOnly(db: Database, sql: string): QueryResult {
  validateReadOnly(sql);
  db.exec("PRAGMA query_only = ON");
  try {
    const statement = db.query(sql);
    const columns = statement.columnNames;
    const all = statement.values() as unknown[][];
    return {
      columns,
      rows: all.slice(0, MAX_ROWS),
      truncated: all.length > MAX_ROWS,
    };
  } catch (error) {
    throw new QueryError("bad_query", error instanceof Error ? error.message : "query failed");
  } finally {
    db.exec("PRAGMA query_only = OFF");
  }
}
