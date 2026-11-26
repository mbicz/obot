import type { Card } from "../../contract/index.ts";

/**
 * Why a task or observation exists. Stored on `task.env["obot.cause"]` and
 * rendered as a table card on Activity, so the owner sees the source,
 * subscription or trigger that woke an agent instead of a bare result.
 */
export interface WakeCause {
  kind: "event" | "schedule" | "check" | "webhook" | "decision";
  source?: string;
  subscription?: string;
  trigger?: string;
  event?: string;
  where?: string;
  decision?: string;
  detail?: string;
}

const FIELDS = ["source", "subscription", "trigger", "event", "where", "decision", "detail"] as const;

export function causeRows(cause: WakeCause): string[][] {
  const rows: string[][] = [["kind", cause.kind]];
  for (const field of FIELDS) {
    const value = cause[field];
    if (value) rows.push([field, value]);
  }
  return rows;
}

export function causeCard(cause: WakeCause): Card {
  return { kind: "table", columns: ["why", "detail"], rows: causeRows(cause) };
}

export function causeEnv(cause: WakeCause): Record<string, string> {
  return { "obot.cause": JSON.stringify(cause) };
}

export function causeFromEnv(env?: Record<string, string>): WakeCause | undefined {
  const raw = env?.["obot.cause"];
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as WakeCause;
    return parsed && typeof parsed.kind === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}
