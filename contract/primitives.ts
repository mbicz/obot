/** Shared primitives for the obot v1 contract. */

/** Prefixed opaque id, e.g. `task_01J…`. */
export type Id<K extends string> = `${K}_${string}`;
export type WorkspaceId = Id<"ws">;
export type RoomId = Id<"room">;
export type ViewId = Id<"view">;
export type AgentId = Id<"agt">;
export type RoleId = Id<"role">;
export type SkillId = Id<"skill">;
export type PluginId = Id<"plg">;
export type KnowledgeId = Id<"kn">;
export type TemplateId = Id<"tpl">;
export type PolicyId = Id<"pol">;
export type SourceId = Id<"src">;
export type SubscriptionId = Id<"sub">;
export type TriggerId = Id<"trg">;
export type FiringId = Id<"fire">;
export type TaskId = Id<"task">;
export type RunId = Id<"run">;
export type SessionRef = Id<"ses">;
export type InputId = Id<"in">;
export type EntryId = Id<"ent">;
export type NoteId = Id<"note">;
export type BriefId = Id<"brf">;
export type ConsolidationId = Id<"cons">;
export type GrantId = Id<"grant">;
export type ActionId = Id<"act">;
export type CredentialId = Id<"cred">;
export type AttentionId = Id<"att">;
export type DeliveryId = Id<"dlv">;
export type RunnerId = Id<"rnr">;
export type TokenId = Id<"tok">;
export type WebhookId = Id<"wh">;
export type ExportId = Id<"exp">;
export type RevisionId = Id<"rev">;
export type UserId = Id<"usr">;
export type OrgId = Id<"org">;
export type InvitationId = Id<"inv">;

/** ISO-8601 instant. */
export type Instant = string;
/** ISO-8601 duration, e.g. `PT15M`. */
export type Duration = string;
/** Monotonic ledger position within a workspace; doubles as the SSE event id. */
export type Seq = number;
/** Source-defined thread key: `slack:T:C:ts`, `github:o/r:pr:42`, `linear:ENG-12`, `task:task_…`. */
export type ThreadKey = string;
/** CEL expression over a typed variable (see the operation or field that takes it). */
export type Cel = string;

/**
 * Who stands behind content. The compiler and consolidation treat levels differently, and
 * an agent never sees a claim rendered as an observation.
 * @req CTX-1
 */
export type Trust = "owner" | "observed" | "system" | "agent" | "untrusted";

/**
 * Visibility and ownership boundary for entries, notes and grants.
 * `person` scope holds facts about a human, shared by every agent (Grok Bot "user facts").
 * @req CTX-2
 */
export type Scope =
  | { kind: "workspace" }
  | { kind: "agent"; agent: AgentId }
  | { kind: "task"; task: TaskId }
  | { kind: "person"; person: string };

export interface Cost {
  amount: number;
  currency: string;
}

/** Cursor page. @req API-3 */
export interface Page<T> {
  data: T[];
  /** Opaque; pass as `cursor` to get the next page. Absent on the last page. */
  next?: string;
}

/** Common list query. */
export interface ListQuery {
  cursor?: string;
  /** 1–200, default 50. */
  limit?: number;
}

/** Versioned prose (souls, role instructions, skills). */
export interface VersionedText {
  text: string;
  version: number;
  sha256: string;
}
