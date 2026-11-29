import type { AgentId, Cel, Duration, EntryId, FiringId, Instant, PolicyId, RoleId, SourceId, TaskId, TemplateId, ThreadKey, TriggerId, WorkspaceId } from "./primitives";
import type { CompletionContract } from "./work";

/**
 * A configured event stream. Each kind normalizes into Envelopes; push kinds receive via
 * `POST /v1/sources/{id}/ingest` or a socket, poll kinds keep a cursor.
 * @req RTE-1 TRG-9 AUT-8
 */
export interface Source {
  id: SourceId;
  workspace: WorkspaceId;
  /** The plugin that produces this source's context. The core has no built-in kinds. */
  plugin: string;
  /** Credential reference for the source's own bot identity; never readable. */
  credential: string;
  /** Plugin-specific config (scope, command, interval). The core never interprets it. */
  config: Record<string, unknown>;
  /** Identities (in the source's own id space) allowed to originate work. Others are context only. @req AUT-8 */
  allow: string[];
  /** Bot identities whose events may become candidates (never authorize). */
  bots: string[];
  poll?: { every: Duration; cursor?: string };
  state: "active" | "paused" | "error";
}

/**
 * Normalized event. `id` is the idempotency key; `threads[0]` is home, the rest correlations.
 * @req RTE-1 RTE-2 TRG-3
 */
export interface Envelope {
  id: string;
  source: SourceId;
  kind: string;
  where: string;
  actor: { id: string; isBot: boolean; isSelf: boolean };
  /** Which agents this event addresses explicitly (@mention, DM, label, assignee, review request). @req TRG-3 */
  addressed: AgentId[];
  text: string;
  ts: number;
  threads: ThreadKey[];
  url?: string;
  /**
   * Structured completion evidence from an adapter. The core writes one durable
   * observation per matching task; it never infers this from the text.
   * @req WRK-6
   */
  observation?: {
    contract: CompletionContract["kind"];
    /** Branch, PR number or commit the evidence belongs to. */
    ref?: string;
    /** Human-readable evidence; defaults to the envelope text. */
    text?: string;
  };
}

/** @req TRG-1 TRG-2 TRG-4 TRG-5 TRG-8 */
export type Trigger =
  | ScheduleTrigger
  | EventTrigger
  | CheckTrigger
  | IntentTrigger
  | WebhookTrigger;

interface TriggerBase {
  id: TriggerId;
  workspace: WorkspaceId;
  enabled: boolean;
  /** Stop automatic firing after N fires or a date (manual fires don't count). */
  disableAfter?: { fires?: number; date?: Instant };
}

/** What a firing starts. */
export type TriggerAction =
  | { kind: "task"; agent: AgentId; role: RoleId; goal: string; visibility?: "normal" | "silent" }
  | { kind: "template"; template: TemplateId }
  | { kind: "input"; task: TaskId; text: string };

/** @req TRG-1 */
export interface ScheduleTrigger extends TriggerBase {
  kind: "schedule";
  cron: string;
  tz: string;
  misfire: "skip" | "runOnce";
  overlap: "skip" | "coalesce" | "queue";
  action: TriggerAction;
}

/** @req TRG-2 TRG-3 */
export interface EventTrigger extends TriggerBase {
  kind: "event";
  /** CEL over Envelope `e`. Checked at activation (types and regex portability). */
  when: Cel;
  mode: "ignore" | "explicit" | "candidate";
  /** Explicit mode starts this directly; candidate mode lets the router decide. */
  action?: TriggerAction;
  priority: number;
}

/** Self-scheduled follow-up created by an agent. @req TRG-4 */
export interface CheckTrigger extends TriggerBase {
  kind: "check";
  task: TaskId;
  at: Instant;
  reason: string;
  /** Wake earlier if an entry arrives on one of these threads. */
  wakeOn?: ThreadKey[];
}

/** Standing intent: when an event matches, remind; no model call. @req TRG-5 */
export interface IntentTrigger extends TriggerBase {
  kind: "intent";
  match: { keywords?: string[]; when?: Cel };
  remind: string;
  fireBudget: number;
  cooldown: Duration;
  expires: Instant;
  fired: number;
}

/** POST to the trigger's URL fires it. The URL secret is the credential; rotatable. @req TRG-8 */
export interface WebhookTrigger extends TriggerBase {
  kind: "webhook";
  /** Accepted signature schemes; URL secret alone when empty. */
  verify: Array<"standard-webhooks" | "hmac-sha256">;
  /** Rotatable URL secret. Returned once by the API. */
  secret?: string;
  action: TriggerAction;
}

/** One occurrence of a trigger, at most once per scheduled slot. @req TRG-1 */
export interface Firing {
  id: FiringId;
  trigger: TriggerId;
  scheduledFor?: Instant;
  firedAt: Instant;
  catchUp: boolean;
  outcome: "started" | "skipped-overlap" | "coalesced" | "queued" | "disabled" | "budget-paused" | "failed";
  task?: TaskId;
}

/**
 * Exactly one outcome for every envelope, with the reason.
 * @req RTE-4
 */
export interface EventDisposition {
  envelope: string;
  entry: EntryId;
  outcome:
    | { kind: "dropped"; reason: "self" | "duplicate" | "not-allowed" }
    | { kind: "filtered"; trigger?: TriggerId }
    | { kind: "delivered"; tasks: TaskId[]; via: ThreadKey[] }
    | { kind: "started"; task: TaskId; trigger: TriggerId }
    | { kind: "decided"; decision: RouterDecision };
}

/**
 * Router verdict for a candidate (batched). Distribution comes from the decision model.
 * @req RTE-3 RTE-5 IDN-3
 */
export interface RouterDecision {
  batch: string;
  choice:
    | { kind: "deliver"; task: TaskId }
    | { kind: "spawn"; agent: AgentId; role: RoleId; goal: string; strength: "explicit" | "inferred"; policy?: PolicyId }
    | { kind: "ask"; question: string }
    | { kind: "ignore"; reason: string };
  distribution: Record<string, number>;
  stage: "fast-path" | "decision-model" | "escalation" | "owner";
  /** `observe` policies record would-act decisions without starting anything. */
  observed?: boolean;
}
