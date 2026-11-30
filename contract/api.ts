import type { Action, Credential, Grant } from "./authority";
import type { AuthConfig, AuthSession, Invitation, Org, OrgMember, OrgRole, User } from "./auth";
import type { AgentChatConfig, AgentManifest, AgentSubscription, ConfigRevision, Knowledge, NotificationPrefs, PluginRef, Policy, Role, Skill, SkillCommit, SkillCommitView, Template, View, Workspace, Agent, Budget } from "./config";
import type { Brief, Consolidation, Entry, EntryKind, Note, RecallHit } from "./context";
import type { ServerEvent, ServerEventType } from "./events";
import type { Envelope, EventDisposition, Firing, Source, Trigger } from "./intake";
import type { AgentFile, ExportJob, Health, OutboundWebhook, Runner, RuntimeInfo, Token, TokenScope, Usage } from "./ops";
import type { Attention, ChatMessage, Delivery, FeedItem, Presence, Room } from "./people";
import type {
  ActionId, AgentId, AttentionId, ConsolidationId, CredentialId, DeliveryId, EntryId, ExportId, GrantId, Instant,
  InputId, InvitationId, KnowledgeId, ListQuery, NoteId, OrgId, Page, PolicyId, RoleId, RoomId, RunId, RunnerId, Scope, Seq, SkillId, SourceId,
  TaskId, TemplateId, ThreadKey, TokenId, TriggerId, UserId, ViewId, WebhookId, WorkspaceId,
} from "./primitives";
import type { CompletionContract, Input, Run, Session, Task, TaskState, Worktree } from "./work";

/**
 * obot Control API v1. Key = "METHOD path"; value = { path?, query?, body?, res }.
 *
 * Conventions (all operations):
 * - `Authorization: Bearer <token>`; `@scope` names the token scope required.
 * - Every write accepts `Idempotency-Key`; replays with the same key return the first result,
 *   and a different body with the same key gets `idempotency_mismatch`. (API-2)
 * - Lists take `cursor` + `limit` and return `Page<T>`. (API-3)
 * - Errors are `ApiError`. Limits per `@limit` class are in `LIMITS`. (API-3, API-7)
 * - Custom verbs use `:verb` (AIP-136 style).
 *
 * @req API-1 API-2 API-3 API-4 API-7
 */
export interface ControlApi {
  // ───────── identity & system ─────────

  /** Who the token belongs to and what it may do. @req API-4 @scope read @limit read */
  "GET /v1/me": { res: { token: Token; owner: { name: string; email: string }; user?: User; org?: Org; role?: OrgRole } };
  /** The configured identity provider, if any. Open: a sign-in screen needs it. @req IAM-1 @scope read @limit read */
  "GET /v1/auth/config": { res: AuthConfig };
  /** Exchange a verified OIDC ID token for a session secret. Open. @req IAM-1 @scope read @limit write */
  "POST /v1/auth/oidc": { body: { idToken: string; org?: OrgId }; res: AuthSession };
  /** Revoke the calling session; the secret stops working immediately. @req IAM-1 @scope read @limit write */
  "DELETE /v1/auth/session": { res: { revoked: true } };
  /** List owner and runner tokens. @req API-4 @scope admin @limit read */
  "GET /v1/tokens": { query: ListQuery; res: Page<Token> };
  /** Create a scoped token; the secret is returned once. @req API-4 @scope admin @limit write */
  "POST /v1/tokens": { body: { name: string; kind: "owner" | "runner"; scopes: TokenScope[]; workspaces: WorkspaceId[] | "*"; expiresAt?: Instant }; res: { token: Token; secret: string } };
  /** Revoke a token. @req API-4 @scope admin @limit write */
  "DELETE /v1/tokens/{id}": { path: { id: TokenId }; res: { revoked: true } };

  // ───────── organizations and invitations ─────────

  /** Organizations the caller belongs to; the server owner sees all. @req IAM-2 @scope read @limit read */
  "GET /v1/orgs": { query: ListQuery; res: Page<Org> };
  /** Create an organization; the caller becomes its owner. @req IAM-2 @scope read @limit write */
  "POST /v1/orgs": { body: { name: string }; res: Org };
  /** One organization with the workspaces it shares. @req IAM-2 @scope read @limit read */
  "GET /v1/orgs/{id}": { path: { id: OrgId }; res: Org };
  /** Rename an organization or replace the workspaces it shares. @req IAM-2 @scope admin @limit write */
  "PATCH /v1/orgs/{id}": { path: { id: OrgId }; body: { name?: string; workspaces?: WorkspaceId[] }; res: Org };
  /** Members and their roles. @req IAM-2 @scope read @limit read */
  "GET /v1/orgs/{id}/members": { path: { id: OrgId }; query: ListQuery; res: Page<OrgMember> };
  /** Change a member's role; the last owner cannot be demoted. @req IAM-2 @scope admin @limit write */
  "PATCH /v1/orgs/{id}/members/{user}": { path: { id: OrgId; user: UserId }; body: { role: OrgRole }; res: OrgMember };
  /** Remove a member; the last owner cannot be removed. @req IAM-2 @scope admin @limit write */
  "DELETE /v1/orgs/{id}/members/{user}": { path: { id: OrgId; user: UserId }; res: { removed: true } };
  /** Leave an organization; the last owner cannot leave. @req IAM-2 @scope read @limit write */
  "POST /v1/orgs/{id}:leave": { path: { id: OrgId }; res: { left: true } };
  /** Open and accepted invitations. @req IAM-3 @scope admin @limit read */
  "GET /v1/orgs/{id}/invitations": { path: { id: OrgId }; query: ListQuery; res: Page<Invitation> };
  /** Invite one email; the secret and link are returned once. @req IAM-3 @scope admin @limit write */
  "POST /v1/orgs/{id}:invite": { path: { id: OrgId }; body: { email: string; role: OrgRole; expiresInHours?: number }; res: { invitation: Invitation; token: string; link: string } };
  /** Revoke an open invitation. @req IAM-3 @scope admin @limit write */
  "DELETE /v1/orgs/{id}/invitations/{invitation}": { path: { id: OrgId; invitation: InvitationId }; res: { removed: true } };
  /** Accept an invitation as the signed-in identity; one use, matching email. @req IAM-3 @scope read @limit write */
  "POST /v1/invitations:accept": { body: { token: string }; res: OrgMember };
  /** Component health, stuck runs, open attention. @req OPS-2 EXE-5 @scope read @limit read */
  "GET /v1/health": { res: Health };
  /** Prometheus metrics (text). Traces propagate via ACP `_meta.traceparent`. @req OPS-5 @scope read @limit read */
  "GET /v1/metrics": { res: string };

  // ───────── workspaces, views, config ─────────

  /** List workspaces. @req IDN-6 @scope read @limit read */
  "GET /v1/workspaces": { query: ListQuery; res: Page<Workspace> };
  /** Create a personal, project or app workspace (also creates its coordinator agent). @req IDN-6 IDN-3 @scope admin @limit write */
  "POST /v1/workspaces": { body: Omit<Workspace, "id" | "coordinator" | "archivedAt"> & { coordinator?: { name: string; soul: string } }; res: Workspace };
  /** Create a workspace and, optionally, a seeded demo team, rooms, tasks and memories. @req IDN-1 HUM-1 @scope admin @limit write */
  "POST /v1/bootstrap": { body: { name: string; demo?: boolean }; res: { workspace: Workspace; rooms: Room[]; agents: Agent[]; tasks: Task[]; notes: Note[] } };
  /** Get a workspace. @req IDN-6 @scope read @limit read */
  "GET /v1/workspaces/{ws}": { path: { ws: WorkspaceId }; res: Workspace };
  /** Update name, repos, budget, concurrency, router config. @req IDN-6 OPS-1 RTE-6 EXE-6 RTE-5 @scope admin @limit write */
  "PATCH /v1/workspaces/{ws}": { path: { ws: WorkspaceId }; body: Partial<Omit<Workspace, "id">>; res: Workspace };
  /** Archive (reversible): stops triggers and new runs; data kept. @req IDN-6 @scope admin @limit write */
  "POST /v1/workspaces/{ws}:archive": { path: { ws: WorkspaceId }; res: Workspace };
  /** Saved views for app workspaces. @req IDN-6 HUM-7 @scope read @limit read */
  "GET /v1/workspaces/{ws}/views": { path: { ws: WorkspaceId }; res: Page<View> };
  /** Create or replace a view. @req IDN-6 HUM-7 @scope write @limit write */
  "PUT /v1/workspaces/{ws}/views/{id}": { path: { ws: WorkspaceId; id: ViewId }; body: Omit<View, "id" | "workspace">; res: View };
  /** Render a view's current cards. @req IDN-6 HUM-7 @scope read @limit read */
  "GET /v1/workspaces/{ws}/views/{id}/items": { path: { ws: WorkspaceId; id: ViewId }; query: ListQuery; res: Page<FeedItem> };
  /** Active config revision and its validation state. @req OPS-3 @scope read @limit read */
  "GET /v1/config": { res: { active?: ConfigRevision; pending?: ConfigRevision; repo: string } };
  /** Pull the config repo and activate if valid; the previous revision stays active on failure. @req OPS-3 TRG-2 @scope admin @limit write */
  "POST /v1/config:sync": { body: { ref?: string; dryRun?: boolean }; res: ConfigRevision };
  /** Revision history. @req OPS-3 @scope read @limit read */
  "GET /v1/config/revisions": { query: ListQuery; res: Page<ConfigRevision> };

  // ───────── agents, roles, skills, knowledge, templates, policies ─────────

  /** List agents. @req IDN-1 @scope read @limit read */
  "GET /v1/agents": { query: ListQuery & { workspace?: WorkspaceId; state?: Agent["state"] }; res: Page<Agent> };
  /** Create an agent with a soul and roles. @req IDN-1 IDN-2 AUT-6 @scope write @limit write */
  "POST /v1/agents": { body: Omit<Agent, "id" | "state" | "soul"> & { soul: string }; res: Agent };
  /** Get an agent with open/waiting/blocked task counts. @req IDN-1 @scope read @limit read */
  "GET /v1/agents/{id}": { path: { id: AgentId }; res: Agent & { tasks: { open: number; waiting: number; blocked: number } } };
  /** Edit soul (new version), roles, memory scopes, identities, active hours, budget. @req IDN-1 TRG-10 OPS-1 @scope write @limit write */
  "PATCH /v1/agents/{id}": { path: { id: AgentId }; body: Partial<Omit<Agent, "id" | "soul" | "state">> & { soul?: string }; res: Agent };
  /** Pause: no new runs; live runs finish their turn; triggers hold. Memory untouched. @req IDN-4 HUM-5 @scope write @limit write */
  "POST /v1/agents/{id}:pause": { path: { id: AgentId }; body: { reason?: string }; res: Agent };
  /** Resume a paused agent; held triggers fire per their misfire policy. @req IDN-4 HUM-5 @scope write @limit write */
  "POST /v1/agents/{id}:resume": { path: { id: AgentId }; res: Agent };
  /** Archive: cancels open tasks after their turn; notes and ledger kept. @req IDN-4 @scope admin @limit write */
  "POST /v1/agents/{id}:archive": { path: { id: AgentId }; res: Agent };
  /** Clone an agent's soul, subscriptions and room config into a sibling with a fresh handle. @req IDN-1 HUM-2 @scope write @limit write */
  "POST /v1/agents/{id}:spawn": { path: { id: AgentId }; res: Agent };
  /** Read one bot's manifest: parent, injected skills/plugins and event bindings. @req IDN-1 TRG-2 AUT-8 @scope read @limit read */
  "GET /v1/agents/{id}/manifest": { path: { id: AgentId }; res: AgentManifest };
  /** Replace a bot's manifest. A parent must be in the same workspace and cannot form a cycle. @req IDN-1 TRG-2 AUT-8 @scope write @limit write */
  "PUT /v1/agents/{id}/manifest": { path: { id: AgentId }; body: Omit<AgentManifest, "agent">; res: AgentManifest };
  /** Create a child bot under a sibling; the child inherits the workspace, not the parent's soul. @req IDN-1 @scope write @limit write */
  "POST /v1/agents/{id}:child": { path: { id: AgentId }; body: { name: string; soul: string; skills?: SkillId[]; plugins?: PluginRef[]; subscriptions?: AgentSubscription[]; chat?: Partial<AgentChatConfig> }; res: Agent };
  /** Portable agent file (no secrets). @req IDN-5 @scope read @limit read */
  "GET /v1/agents/{id}:export": { path: { id: AgentId }; res: AgentFile };
  /** Import an agent file into a workspace; notes arrive as owner-written versions. @req IDN-5 @scope admin @limit write */
  "POST /v1/agents:import": { body: { workspace: WorkspaceId; file: AgentFile; name?: string }; res: Agent };

  /** List roles. @req IDN-2 @scope read @limit read */
  "GET /v1/roles": { query: ListQuery; res: Page<Role> };
  /** Create or replace a role (instructions get a new version). Validated like config. @req IDN-2 CTX-4 CTX-6 AUT-1 @scope write @limit write */
  "PUT /v1/roles/{id}": { path: { id: RoleId }; body: Omit<Role, "id" | "instructions"> & { instructions: string }; res: Role };
  /** Get a role with its current instructions version. @req IDN-2 @scope read @limit read */
  "GET /v1/roles/{id}": { path: { id: RoleId }; res: Role };

  /** List skills. @req CTX-10 @scope read @limit read */
  "GET /v1/skills": { query: ListQuery & { state?: Skill["state"] }; res: Page<Skill> };
  /** Publish a skill version (bundle upload or git source). @req CTX-10 @scope write @limit write */
  "PUT /v1/skills/{id}": { path: { id: SkillId }; body: Omit<Skill, "id" | "version" | "state" | "bundle"> & { bundle: { files: Record<string, string> } | { git: { repo: string; path: string; ref: string } } }; res: Skill };
  /** Archive (never auto-deleted; restorable). @req CTX-10 @scope write @limit write */
  "POST /v1/skills/{id}:archive": { path: { id: SkillId }; res: Skill };
  /** Restore an archived skill. @req CTX-10 @scope write @limit write */
  "POST /v1/skills/{id}:restore": { path: { id: SkillId }; res: Skill };
  /** Record a finished run's demonstration into a versioned skill bundle. @req CTX-10 @scope write @limit write */
  "POST /v1/skills:record": { body: { run: RunId; name: string; description?: string; id?: string }; res: Skill };
  /** Commits that touched one skill bundle, newest first. @req CTX-10 @scope read @limit read */
  "GET /v1/skills/{id}/commits": { path: { id: SkillId }; query: ListQuery; res: Page<SkillCommit> };
  /** Inspect a commit: author, changed files and a capped unified diff. @req CTX-10 @scope read @limit read */
  "GET /v1/skills/commits/{commit}": { path: { commit: string }; res: SkillCommitView };

  /** List knowledge attachments. @req CTX-11 @scope read @limit read */
  "GET /v1/knowledge": { query: ListQuery; res: Page<Knowledge> };
  /** Attach read-only knowledge by reference. @req CTX-11 @scope write @limit write */
  "POST /v1/knowledge": { body: Omit<Knowledge, "id">; res: Knowledge };
  /** Detach knowledge. @req CTX-11 @scope write @limit write */
  "DELETE /v1/knowledge/{id}": { path: { id: KnowledgeId }; res: { removed: true } };

  /** List templates. @req WRK-7 @scope read @limit read */
  "GET /v1/templates": { query: ListQuery; res: Page<Template> };
  /** Create or replace a template; steps form a DAG with approval gates. @req WRK-7 WRK-8 @scope write @limit write */
  "PUT /v1/templates/{id}": { path: { id: TemplateId }; body: Omit<Template, "id">; res: Template };
  /** Instantiate: creates a parent task and gated child tasks. @req WRK-7 WRK-8 WRK-2 @scope write @limit write */
  "POST /v1/templates/{id}:instantiate": { path: { id: TemplateId }; body: { workspace: WorkspaceId; vars?: Record<string, string> }; res: Task };

  /** List policies with agreement stats. @req TRG-6 @scope read @limit read */
  "GET /v1/policies": { query: ListQuery & { workspace?: WorkspaceId }; res: Page<Policy> };
  /** Create or replace a prose policy (new version; starts in observe). @req TRG-6 TRG-7 @scope write @limit write */
  "PUT /v1/policies/{id}": { path: { id: PolicyId }; body: Pick<Policy, "workspace" | "text" | "action"> & { mode?: Policy["mode"] }; res: Policy };
  /** Would-act decisions recorded in observe mode, to label. @req TRG-6 @scope read @limit read */
  "GET /v1/policies/{id}/observations": { path: { id: PolicyId }; query: ListQuery; res: Page<{ entry: EntryId; decision: EventDisposition; label?: "agree" | "disagree" }> };
  /** Label a would-act decision; updates agreement stats. @req TRG-6 @scope write @limit write */
  "POST /v1/policies/{id}/observations/{entry}:label": { path: { id: PolicyId; entry: EntryId }; body: { label: "agree" | "disagree"; note?: string }; res: Policy };
  /** Set the mode explicitly (observe → auto is never automatic). @req TRG-6 @scope admin @limit write */
  "POST /v1/policies/{id}:setMode": { path: { id: PolicyId }; body: { mode: Policy["mode"] }; res: Policy };

  // ───────── runners, sources, triggers ─────────

  /** Runners with discovered runtimes. @req EXE-2 EXE-1 @scope read @limit read */
  "GET /v1/runners": { query: ListQuery; res: Page<Runner> };
  /** Register a remote runner (returns a runner token) or a Paseo daemon. @req EXE-2 API-4 @scope admin @limit write */
  "POST /v1/runners": { body: Pick<Runner, "name" | "kind" | "endpoint" | "maxConcurrentSessions">; res: { runner: Runner; token?: string } };
  /** Drain (no new sessions) or remove a runner. @req EXE-2 EXE-6 @scope admin @limit write */
  "PATCH /v1/runners/{id}": { path: { id: RunnerId }; body: { state?: "online" | "draining"; maxConcurrentSessions?: number }; res: Runner };
  /** Remove a runner (must be drained). @req EXE-2 @scope admin @limit write */
  "DELETE /v1/runners/{id}": { path: { id: RunnerId }; res: { removed: true } };
  /** Re-probe runtimes (ACP initialize) on a runner. @req EXE-1 @scope write @limit write */
  "POST /v1/runners/{id}:probe": { path: { id: RunnerId }; res: RuntimeInfo[] };

  /** List sources and their state. @req RTE-1 @scope read @limit read */
  "GET /v1/sources": { query: ListQuery & { workspace?: WorkspaceId }; res: Page<Source> };
  /** Add a source (Slack socket, GitHub, Linear, email, webhook) with allowlists. @req RTE-1 TRG-9 AUT-8 @scope admin @limit write */
  "POST /v1/sources": { body: Omit<Source, "id" | "state">; res: Source };
  /** Update a source's config, allowlist, bots or polling. @req RTE-1 AUT-8 @scope admin @limit write */
  "PATCH /v1/sources/{id}": { path: { id: SourceId }; body: Partial<Omit<Source, "id" | "workspace" | "kind">>; res: Source };
  /** Remove a source; its threads and entries stay in the ledger. @req RTE-1 @scope admin @limit write */
  "DELETE /v1/sources/{id}": { path: { id: SourceId }; res: { removed: true } };
  /** Check credentials and reachability; returns a sample envelope. @req RTE-1 @scope write @limit write */
  "POST /v1/sources/{id}:test": { path: { id: SourceId }; res: { ok: boolean; sample?: Envelope; error?: string } };
  /** Push ingress for a source (GitHub/Linear webhook delivery), verified by the source's signature scheme. @req RTE-1 @scope none @limit ingest */
  "POST /v1/sources/{id}/ingest": { path: { id: SourceId }; body: unknown; res: { accepted: number } };

  /** List triggers with next fire times. @req TRG-1 TRG-2 TRG-4 TRG-5 TRG-8 @scope read @limit read */
  "GET /v1/triggers": { query: ListQuery & { workspace?: WorkspaceId; kind?: Trigger["kind"]; task?: TaskId }; res: Page<Trigger> };
  /** Create or replace a trigger; CEL and cron validated at save. @req TRG-1 TRG-2 TRG-3 TRG-5 TRG-8 @scope write @limit write */
  "PUT /v1/triggers/{id}": { path: { id: TriggerId }; body: Trigger; res: Trigger & { nextFireAt?: Instant; url?: string } };
  /** Remove a trigger. @req TRG-1 @scope write @limit write */
  "DELETE /v1/triggers/{id}": { path: { id: TriggerId }; res: { removed: true } };
  /** Fire now (manual fires never count toward `disableAfter`). @req TRG-1 TRG-8 @scope write @limit write */
  "POST /v1/triggers/{id}:fire": { path: { id: TriggerId }; res: Firing };
  /** Firing history, one row per scheduled slot. @req TRG-1 @scope read @limit read */
  "GET /v1/triggers/{id}/firings": { path: { id: TriggerId }; query: ListQuery; res: Page<Firing> };
  /** Replace a webhook trigger's URL secret; returns the new URL once. @req TRG-8 API-4 @scope admin @limit write */
  "POST /v1/triggers/{id}:rotateSecret": { path: { id: TriggerId }; res: { url: string } };
  /** Dry-run a CEL rule against the last N envelopes. @req TRG-2 @scope read @limit query */
  "POST /v1/triggers:test": { body: { workspace: WorkspaceId; when: string; last?: number }; res: { matched: Envelope[]; errors: string[] } };
  /** Webhook trigger endpoint; the URL secret is the credential. @req TRG-8 @scope none @limit ingest */
  "POST /v1/hooks/{trigger}/{secret}": { path: { trigger: TriggerId; secret: string }; body: unknown; res: { firing: Firing } };
  /** Generic envelope intake (Idempotency-Key = envelope.id). @req RTE-1 RTE-4 @scope write @limit ingest */
  "POST /v1/events": { body: Envelope & { workspace: WorkspaceId }; res: EventDisposition };
  /** Recent event dispositions with reasons. @req RTE-4 RTE-3 RTE-5 @scope read @limit read */
  "GET /v1/events": { query: ListQuery & { workspace: WorkspaceId; outcome?: string }; res: Page<EventDisposition> };

  // ───────── tasks, inputs, runs ─────────

  /** Create a task (explicit owner mandate unless `strength` given by a system caller). @req WRK-1 WRK-5 WRK-6 WRK-10 AUT-1 @scope write @limit write */
  "POST /v1/tasks": {
    body: { workspace: WorkspaceId; agent: AgentId; role: RoleId; goal: string; parent?: TaskId; priority?: Task["priority"]; visibility?: Task["visibility"]; worktree?: Omit<Worktree, "path">; env?: Record<string, string>; contracts?: CompletionContract[]; subscriptions?: ThreadKey[]; input?: string; mandateScope?: string };
    res: Task;
  };
  /** List tasks. @req WRK-1 @scope read @limit read */
  "GET /v1/tasks": { query: ListQuery & { workspace?: WorkspaceId; agent?: AgentId; state?: TaskState; parent?: TaskId; followed?: boolean }; res: Page<Task> };
  /** Task with runs, children and current session. @req WRK-1 WRK-2 @scope read @limit read */
  "GET /v1/tasks/{id}": { path: { id: TaskId }; res: Task & { runs: Run[]; children: Task[]; session?: Session } };
  /** Change goal, priority, agent/role (reassign), contracts. @req HUM-5 WRK-6 @scope write @limit write */
  "PATCH /v1/tasks/{id}": { path: { id: TaskId }; body: Partial<Pick<Task, "goal" | "priority" | "agent" | "role" | "contracts" | "visibility">>; res: Task };
  /** Cancel a task (optionally its subtree); the live run finishes its turn. @req HUM-5 @scope write @limit write */
  "POST /v1/tasks/{id}:cancel": { path: { id: TaskId }; body: { reason: string; cascade?: boolean }; res: Task };
  /** Pause: the live run finishes its turn; no new runs until resumed. @req HUM-5 @scope write @limit write */
  "POST /v1/tasks/{id}:pause": { path: { id: TaskId }; res: Task };
  /** Resume a paused task. @req HUM-5 @scope write @limit write */
  "POST /v1/tasks/{id}:resume": { path: { id: TaskId }; res: Task };
  /** Follow or unfollow (followed tasks reach the feed at a lower urgency threshold). @req HUM-5 @scope write @limit write */
  "POST /v1/tasks/{id}:follow": { path: { id: TaskId }; body: { follow: boolean }; res: Task };
  /** External compaction now, optionally switching runtime. @req CTX-6 EXE-3 @scope write @limit write */
  "POST /v1/tasks/{id}:rollover": { path: { id: TaskId }; body: { runtimeIndex?: number; reason?: string }; res: Run };
  /** Preview exactly what the next session would see (Paperclip heartbeat-context). @req CTX-4 @scope read @limit read */
  "GET /v1/tasks/{id}/brief": { path: { id: TaskId }; query: { role?: RoleId }; res: Brief };
  /** Ledger entries for this task's scope (timeline). @req CTX-1 EXE-7 @scope read @limit read */
  "GET /v1/tasks/{id}/timeline": { path: { id: TaskId }; query: ListQuery & { after?: Seq; kinds?: EntryKind[] }; res: Page<Entry> };
  /** Add a thread subscription. @req RTE-2 @scope write @limit write */
  "POST /v1/tasks/{id}/subscriptions": { path: { id: TaskId }; body: { thread: ThreadKey }; res: Task };
  /** Drop a thread subscription. @req RTE-2 @scope write @limit write */
  "DELETE /v1/tasks/{id}/subscriptions": { path: { id: TaskId }; query: { thread: ThreadKey }; res: Task };

  /** Send an input (client-supplied id = idempotency key). @req WRK-9 API-2 HUM-5 @scope write @limit write */
  "POST /v1/tasks/{id}/inputs": { path: { id: TaskId }; body: Pick<Input, "id" | "text" | "delivery"> & { source?: Input["source"] }; res: Input };
  /** The task's input queue and history. @req WRK-9 @scope read @limit read */
  "GET /v1/tasks/{id}/inputs": { path: { id: TaskId }; query: ListQuery & { state?: Input["state"] }; res: Page<Input> };
  /** Reorder or cancel a queued input. @req WRK-9 @scope write @limit write */
  "PATCH /v1/inputs/{id}": { path: { id: InputId }; body: { position?: number; state?: "cancelled" }; res: Input };

  /** List runs. @req WRK-3 EXE-4 @scope read @limit read */
  "GET /v1/runs": { query: ListQuery & { task?: TaskId; state?: Run["state"] }; res: Page<Run> };
  /** Get a run: lease, attempt, usage, disposition. @req WRK-3 WRK-4 @scope read @limit read */
  "GET /v1/runs/{id}": { path: { id: RunId }; res: Run };
  /** Raw ACP updates: tool calls, diffs, terminal output. Drill-down only. @req EXE-7 @scope read @limit read */
  "GET /v1/runs/{id}/transcript": { path: { id: RunId }; query: ListQuery & { after?: number }; res: Page<{ n: number; at: Instant; update: unknown }> };
  /** Cancel the live turn (ACP session/cancel); the task stays open. @req HUM-5 @scope write @limit write */
  "POST /v1/runs/{id}:cancel": { path: { id: RunId }; res: Run };

  // ───────── context: ledger, recall, notes, consolidation ─────────

  /** Ledger entries; `after` resumes. @req CTX-1 AUT-7 @scope read @limit read */
  "GET /v1/entries": { query: ListQuery & { workspace: WorkspaceId; after?: Seq; kinds?: EntryKind[]; thread?: ThreadKey; task?: TaskId; trust?: Entry["trust"] }; res: Page<Entry> };
  /** Get one ledger entry. @req CTX-1 @scope read @limit read */
  "GET /v1/entries/{id}": { path: { id: EntryId }; res: Entry };
  /** Owner adds a decision, fact or observation to the ledger (trust owner). @req CTX-1 @scope write @limit write */
  "POST /v1/entries": { body: { workspace: WorkspaceId; kind: "decision" | "observation"; scope: Scope; text: string; threads?: ThreadKey[]; refs?: EntryId[] }; res: Entry };
  /** Tombstone an entry's content (hash kept); cascades to note citations as `redacted`. @req CTX-9 @scope admin @limit write */
  "POST /v1/entries/{id}:redact": { path: { id: EntryId }; body: { reason: string }; res: Entry };
  /** Search all history and notes (chain of recall). @req CTX-7 @scope read @limit query */
  "POST /v1/recall": { body: { workspace: WorkspaceId; query: string; kinds?: Array<EntryKind | "note">; scope?: Scope; limit?: number }; res: RecallHit[] };
  /** Read-only SQL over ledger views (entries, tasks, runs, inputs, actions, notes). @req CTX-7 @scope read @limit query */
  "POST /v1/query": { body: { workspace: WorkspaceId; sql: string }; res: { columns: string[]; rows: unknown[][]; truncated: boolean } };

  /** List notes. @req CTX-2 @scope read @limit read */
  "GET /v1/notes": { query: ListQuery & { workspace: WorkspaceId; scope?: string; path?: string; status?: Note["status"] }; res: Page<Note> };
  /** Current version. @req CTX-2 @scope read @limit read */
  "GET /v1/notes/{id}": { path: { id: NoteId }; res: Note };
  /** All versions. @req CTX-2 CTX-3 @scope read @limit read */
  "GET /v1/notes/{id}/versions": { path: { id: NoteId }; res: Note[] };
  /** Owner write (new version) with optimistic precondition. @req CTX-2 CTX-3 @scope write @limit write */
  "PUT /v1/notes/{id}": { path: { id: NoteId }; body: Pick<Note, "path" | "scope" | "pinned" | "text"> & { workspace: WorkspaceId; ifSha256?: string; cites?: EntryId[] }; res: Note };
  /** Retire (keeps history). @req CTX-2 @scope write @limit write */
  "POST /v1/notes/{id}:retire": { path: { id: NoteId }; body: { reason: string }; res: Note };
  /** Agent memory proposals waiting for consolidation. @req CTX-3 @scope read @limit read */
  "GET /v1/proposals": { query: ListQuery & { workspace: WorkspaceId }; res: Page<Entry> };

  /** List consolidations. @req CTX-3 @scope read @limit read */
  "GET /v1/consolidations": { query: ListQuery & { workspace: WorkspaceId; state?: Consolidation["state"] }; res: Page<Consolidation> };
  /** Start a consolidation run for a scope. @req CTX-3 @scope write @limit write */
  "POST /v1/consolidations": { body: { workspace: WorkspaceId; scope: Scope }; res: Consolidation };
  /** Staged diff with violations. @req CTX-3 @scope read @limit read */
  "GET /v1/consolidations/{id}": { path: { id: ConsolidationId }; res: Consolidation };
  /** Adopt a staged consolidation (fails on violations or stale digest). @req CTX-3 @scope write @limit write */
  "POST /v1/consolidations/{id}:adopt": { path: { id: ConsolidationId }; res: { consolidation: Consolidation; notes: Note[] } };
  /** Reject a staged consolidation; live notes are unchanged. @req CTX-3 @scope write @limit write */
  "POST /v1/consolidations/{id}:reject": { path: { id: ConsolidationId }; body: { reason: string }; res: Consolidation };

  // ───────── authority ─────────

  /** List grants. @req AUT-2 @scope read @limit read */
  "GET /v1/grants": { query: ListQuery & { agent?: AgentId; active?: boolean }; res: Page<Grant> };
  /** Grant a scoped capability. @req AUT-2 AUT-5 EXE-8 @scope admin @limit write */
  "POST /v1/grants": { body: Omit<Grant, "id" | "grantedBy" | "revokedAt">; res: Grant };
  /** Revoke a grant. @req AUT-2 @scope admin @limit write */
  "DELETE /v1/grants/{id}": { path: { id: GrantId }; res: Grant };
  /** Action audit log (brokered side effects). @req AUT-3 AUT-7 @scope read @limit read */
  "GET /v1/actions": { query: ListQuery & { workspace?: WorkspaceId; task?: TaskId; state?: Action["state"] }; res: Page<Action> };
  /** Get one brokered action. @req AUT-7 @scope read @limit read */
  "GET /v1/actions/{id}": { path: { id: ActionId }; res: Action };
  /** Owner resolves an action: approve a pending one, or settle an `unknown` outcome. @req AUT-4 WRK-8 @scope write @limit write */
  "POST /v1/actions/{id}:resolve": { path: { id: ActionId }; body: { resolution: "approve" | "deny" | "mark-done" | "mark-failed" | "retry"; ref?: string }; res: Action };
  /** Credential references (secrets never returned). @req AUT-3 @scope secrets @limit read */
  "GET /v1/credentials": { query: ListQuery; res: Page<Credential> };
  /** Store or rotate a secret. @req AUT-3 AUT-6 @scope secrets @limit write */
  "PUT /v1/credentials/{id}": { path: { id: CredentialId }; body: Pick<Credential, "name" | "kind" | "agent"> & { secret: string }; res: Credential };
  /** Delete a credential (fails while a source or agent uses it). @req AUT-3 @scope secrets @limit write */
  "DELETE /v1/credentials/{id}": { path: { id: CredentialId }; res: { removed: true } };

  // ───────── people: feed, attention, chat, outbox, notifications ─────────

  /** Ambient feed. @req HUM-1 HUM-7 @scope read @limit read */
  "GET /v1/feed": { query: ListQuery & { workspace?: WorkspaceId; after?: Seq; agent?: AgentId; minUrgency?: FeedItem["urgency"] }; res: Page<FeedItem> };
  /** Needs-you lane. @req HUM-2 @scope read @limit read */
  "GET /v1/attention": { query: ListQuery & { workspace?: WorkspaceId; state?: Attention["state"]; kind?: Attention["kind"] }; res: Page<Attention> };
  /** Answer (becomes an owner Input on the task; approvals unblock template steps). @req HUM-2 WRK-8 EXE-8 @scope write @limit write */
  "POST /v1/attention/{id}:answer": { path: { id: AttentionId }; body: { inputId: InputId; text?: string; option?: string }; res: Attention };
  /** Withdraw an open question. @req HUM-2 @scope write @limit write */
  "POST /v1/attention/{id}:withdraw": { path: { id: AttentionId }; body: { reason: string }; res: Attention };
  /** Talk to the workspace coordinator. @req HUM-3 IDN-3 @scope write @limit write */
  "POST /v1/workspaces/{ws}/chat": { path: { ws: WorkspaceId }; body: { id: InputId; text: string; delivery?: "steer" | "interrupt" }; res: ChatMessage };
  /** Conversation history with the coordinator. @req HUM-3 @scope read @limit read */
  "GET /v1/workspaces/{ws}/chat": { path: { ws: WorkspaceId }; query: ListQuery & { after?: Seq }; res: Page<ChatMessage> };
  /** Stop the live workspace room turn. @req HUM-3 @scope write @limit write */
  "POST /v1/workspaces/{ws}/chat:interrupt": { path: { ws: WorkspaceId }; body: { turnId?: string }; res: { status: "idle" | "stopped"; turnId?: string } };
  /** Rooms and DMs in a workspace. @req HUM-3 IDN-1 @scope read @limit read */
  "GET /v1/rooms": { query: ListQuery & { workspace?: WorkspaceId }; res: Page<Room> };
  /** Create an explicit room or DM. Membership is never implicit. @req HUM-3 IDN-1 @scope write @limit write */
  "POST /v1/rooms": { body: { workspace: WorkspaceId; name?: string; kind?: Room["kind"]; lead?: AgentId; members?: AgentId[] }; res: Room };
  /** One room, including its explicit membership. @req HUM-3 IDN-1 @scope read @limit read */
  "GET /v1/rooms/{id}": { path: { id: RoomId }; res: Room };
  /** Rename a room, change its lead or replace its membership. @req HUM-3 IDN-1 @scope write @limit write */
  "PATCH /v1/rooms/{id}": { path: { id: RoomId }; body: { name?: string; lead?: AgentId; members?: AgentId[] }; res: Room };
  /** Delete a room; its messages stay in the ledger. @req HUM-3 @scope write @limit write */
  "DELETE /v1/rooms/{id}": { path: { id: RoomId }; res: { removed: boolean } };
  /** Derived presence: who is speaking or working in the room right now. @req HUM-3 @scope read @limit read */
  "GET /v1/rooms/{id}/presence": { path: { id: RoomId }; res: Presence };
  /** Room conversation history. @req HUM-3 @scope read @limit read */
  "GET /v1/rooms/{id}/chat": { path: { id: RoomId }; query: ListQuery & { after?: Seq }; res: Page<ChatMessage> };
  /** Send a message into one room. @req HUM-3 IDN-1 @scope write @limit write */
  "POST /v1/rooms/{id}/chat": { path: { id: RoomId }; body: { id: InputId; text: string; delivery?: "steer" | "interrupt" }; res: ChatMessage };
  /** Stop the live turn in one room. @req HUM-3 @scope write @limit write */
  "POST /v1/rooms/{id}/chat:interrupt": { path: { id: RoomId }; body: { turnId?: string }; res: { status: "idle" | "stopped"; turnId?: string } };
  /** Outbound deliveries (Slack/GitHub/email) and their states. @req HUM-4 AUT-4 @scope read @limit read */
  "GET /v1/outbox": { query: ListQuery & { workspace?: WorkspaceId; state?: Delivery["state"]; task?: TaskId }; res: Page<Delivery> };
  /** Owner-only retry of a failed or unknown delivery. @req AUT-4 HUM-4 @scope write @limit write */
  "POST /v1/outbox/{id}:retry": { path: { id: DeliveryId }; res: Delivery };
  /** Get notification preferences. @req HUM-6 @scope read @limit read */
  "GET /v1/notifications": { res: NotificationPrefs };
  /** Set notification channels, digest and quiet hours. @req HUM-6 TRG-10 @scope write @limit write */
  "PUT /v1/notifications": { body: NotificationPrefs; res: NotificationPrefs };

  // ───────── ops: usage, budgets, export, stream, webhooks ─────────

  /** Cost and router usage by agent/task, budget states. @req OPS-1 @scope read @limit read */
  "GET /v1/usage": { query: { workspace?: WorkspaceId; from?: Instant; to?: Instant }; res: Usage };
  /** Set a task-level budget (workspace/agent budgets live on those resources). @req OPS-1 @scope write @limit write */
  "PUT /v1/tasks/{id}/budget": { path: { id: TaskId }; body: Budget; res: Task };
  /** Start an export (workspace ledger/notes/config/skills, or one agent). @req OPS-4 IDN-5 @scope admin @limit write */
  "POST /v1/exports": { body: ExportJob["what"]; res: ExportJob };
  /** Get an export job and its download URL. @req OPS-4 @scope admin @limit read */
  "GET /v1/exports/{id}": { path: { id: ExportId }; res: ExportJob };
  /** Restore a workspace export into a new workspace. @req OPS-4 @scope admin @limit write */
  "POST /v1/imports": { body: { url: string; sha256: string; name: string }; res: Workspace };
  /** Server-sent events; resume with `Last-Event-ID` (= ledger seq). @req HUM-8 API-5 @scope read @limit read */
  "GET /v1/stream": { query: { workspace?: WorkspaceId; types?: ServerEventType[] }; res: ServerEvent };
  /** List outbound webhooks. @req API-5 @scope admin @limit read */
  "GET /v1/webhooks": { query: ListQuery; res: Page<OutboundWebhook> };
  /** Subscribe a URL to server events (Standard Webhooks signatures). @req API-5 @scope admin @limit write */
  "POST /v1/webhooks": { body: { url: string; events: ServerEventType[] }; res: { webhook: OutboundWebhook; secret: string } };
  /** Remove an outbound webhook. @req API-5 @scope admin @limit write */
  "DELETE /v1/webhooks/{id}": { path: { id: WebhookId }; res: { removed: true } };
}

export type OperationKey = keyof ControlApi;
