import type { ActionId, AgentId, AttentionId, CredentialId, EntryId, GrantId, Instant, RunId, SessionRef, TaskId } from "./primitives";

/** Classes of side effects. Egress classes lose auto-allow on tainted runs. @req AUT-1 AUT-5 */
export type ActionClass =
  | "read"
  | "comment"
  | "post"
  | "label"
  | "push"
  | "open_pr"
  | "merge"
  | "deploy"
  | "email"
  | "purchase"
  | "spend";

export const EGRESS_CLASSES: readonly ActionClass[] = ["post", "push", "open_pr", "merge", "deploy", "email", "purchase", "spend"];

/**
 * Scoped capability (Muse-style). Checked by the `act` broker and by ACP permission requests.
 * @req AUT-2 EXE-8
 */
export interface Grant {
  id: GrantId;
  agent: AgentId;
  class: ActionClass;
  /** Target pattern, e.g. `github:mbicz/obot`, `slack:C_ENG`, `email:*@example.com`. */
  target: string;
  scope:
    | { kind: "once"; consumedBy?: ActionId }
    | { kind: "task"; task: TaskId }
    | { kind: "session"; session: SessionRef }
    | { kind: "until"; at: Instant }
    | { kind: "perpetual" };
  /** Allowed on tainted runs only if true. @req AUT-5 */
  allowTainted: boolean;
  grantedBy: EntryId;
  revokedAt?: Instant;
}

/**
 * One brokered side effect. obot holds the credential; the agent supplies the idempotency key.
 * `unknown` outcomes become Attention and are never retried automatically.
 * @req AUT-3 AUT-4 AUT-7
 */
export interface Action {
  id: ActionId;
  idempotencyKey: string;
  run: RunId;
  task: TaskId;
  agent: AgentId;
  class: ActionClass;
  target: string;
  payload: unknown;
  authorization: { by: "mandate" | "grant" | "owner"; grant?: GrantId; strength?: "explicit" | "inferred" };
  state: "denied" | "pending-approval" | "executing" | "done" | "failed" | "unknown";
  result?: { ref?: string; url?: string; error?: string };
  attention?: AttentionId;
  createdAt: Instant;
}

/** Secret stored by obot; only its reference ever leaves the vault. @req AUT-3 AUT-6 */
export interface Credential {
  id: CredentialId;
  name: string;
  kind: "github-app" | "github-token" | "slack-bot" | "linear" | "imap" | "gmail-oauth" | "api-key" | "ssh-key";
  /** Agent that owns it; absent for workspace-level source credentials. */
  agent?: AgentId;
  fingerprint: string;
  createdAt: Instant;
  rotatedAt?: Instant;
}
