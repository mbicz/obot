/**
 * One error envelope for every surface (REST, agent tools, runner wire).
 * @req API-3
 */
export interface ApiError {
  code: ErrorCode;
  userMessage: string;
  detail?: unknown;
  /** Echoed for writes; retrying with the same key is safe. */
  idempotencyKey?: string;
  retryAfterMs?: number;
}

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict" // e.g. task already leased
  | "fence_stale" // a run or runner acted with an old lease
  | "precondition_failed" // ifSha256 / baseDigest mismatch
  | "idempotency_mismatch" // same key, different body
  | "invalid_config" // CEL, recipe or schedule failed activation
  | "mandate_insufficient"
  | "grant_required"
  | "tainted" // egress refused on a run that consumed untrusted content
  | "budget_exhausted"
  | "runner_unavailable"
  | "rate_limited"
  | "payload_too_large"
  | "internal";

/**
 * Documented limits per operation class.
 * @req API-7
 */
export const LIMITS = {
  /** Requests per minute per token. */
  rate: { read: 600, write: 120, query: 30, ingest: 1200 },
  bytes: { body: 1_048_576, envelopeText: 65_536, noteText: 16_384, entryBody: 262_144, brief: 131_072 },
  page: { default: 50, max: 200 },
  /** Read-only SQL: statement timeout and row cap. */
  query: { timeoutMs: 5_000, maxRows: 5_000 },
  /** Idempotency keys are remembered this long. */
  idempotencyHours: 72,
} as const;
