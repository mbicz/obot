import type {
  Agent,
  AgentChatConfig,
  AgentManifest,
  AgentSubscription,
  Attention,
  ChatMessage,
  Consolidation,
  Entry,
  ExportJob,
  FeedItem,
  Health,
  Input,
  Note,
  Page,
  RecallHit,
  Role,
  Room,
  RoomId,
  Run,
  Session,
  Source,
  Task,
  Token,
  Trigger,
  Delivery,
  NotificationPrefs,
  OutboundWebhook,
  Presence,
  Usage,
  TriggerAction,
  Workspace,
  WorkspaceId,
} from "../../../contract/index.ts";
import { randomId } from "./ids.ts";
import { activeProfile, loadServerStore } from "./servers.ts";

export interface GraphNode {
  id: string;
  label: string;
  notes: string[];
}

export interface GraphEdge {
  from: string;
  relation: string;
  to: string;
  notes: string[];
}

export interface MemoryGraph {
  roots: string[];
  root: string | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface SkillBundle {
  id: string;
  name: string;
  description: string;
  instructions: string;
  files: string[];
  sha256: string;
  root: string;
}

export interface SkillSource {
  root: string;
  git?: { url?: string; ref?: string; commit?: string };
}

export interface SkillCommit {
  commit: string;
  at: string;
  subject: string;
}

export interface SkillCommitFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  from?: string;
}

export interface SkillCommitView extends SkillCommit {
  author: string;
  current: boolean;
  skills: string[];
  files: SkillCommitFile[];
  diff: string;
  truncated: boolean;
}

export interface ChannelLink {
  code: string;
  workspace: string;
  plugin: string;
  agent?: string;
  handle?: string;
  createdAt: string;
  expiresAt: string;
  claimedAt?: string;
}

export interface PluginConfigField {
  key: string;
  label?: string;
  placeholder?: string;
  required?: boolean;
  secret?: boolean;
  type?: "string" | "number" | "argv";
}

export interface PluginInfo {
  id: string;
  name: string;
  description?: string;
  mode: "poll" | "push" | "channel";
  config: PluginConfigField[];
  channel: boolean;
}

export interface PairingOffer {
  id: string;
  code: string;
  expiresAt: string;
  qr: string;
  publicKey: string;
  fingerprint: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  publicKey: string;
  fingerprint: string;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
}

export interface ApiErrorBody {
  code: string;
  userMessage: string;
  detail?: unknown;
}

export interface AgentSurface {
  agent: string;
  workspace: string;
  messages: unknown[];
  updatedAt: string;
}

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

export interface TaskDetail extends Task {
  runs: Run[];
  children: Task[];
  session?: Session;
}

export interface TaskBrief {
  task: string;
  goal: string;
  state: string;
  role: string;
  contracts: Task["contracts"];
  subscriptions: Task["subscriptions"];
  entries: Array<{ seq: number; kind: string; text: string; at?: string }>;
  memory: Note[];
}

export interface TranscriptEntry {
  seq: number;
  session: Session["ref"];
  kind: string;
  text: string;
  at: string;
}

export type TriggerWithNext = Trigger & { nextFireAt?: string; url?: string };

export interface CreateTaskBody {
  workspace: WorkspaceId;
  agent?: Agent["id"];
  role?: Role["id"];
  goal: string;
  priority?: Task["priority"];
  visibility?: Task["visibility"];
  input?: string;
  env?: Record<string, string>;
}

export interface AnswerBody {
  inputId?: Input["id"];
  text?: string;
  option?: string;
}

const DEFAULT_API = "http://127.0.0.1:8787";

export function defaultApiBase(): string {
  const fromQuery = new URLSearchParams(window.location.search).get("api");
  if (fromQuery) return fromQuery.replace(/\/+$/, "");
  const profile = activeProfile(loadServerStore());
  if (profile?.api) return profile.api.replace(/\/+$/, "");
  // Vite replaces this at build time; a direct Bun import has no define.
  const configured = typeof __OBOT_API__ === "string" ? __OBOT_API__ : "";
  if (configured) return configured.replace(/\/+$/, "");
  // serve.ts injects this flag and proxies /v1 + /ahp on the Studio origin.
  // That keeps an HTTPS tunnel from blocking plain-HTTP loopback calls.
  if (window.__OBOT_SAME_ORIGIN__) return window.location.origin.replace(/\/+$/, "");
  return DEFAULT_API;
}

export function defaultAhpUrl(apiBase: string): string {
  const fromQuery = new URLSearchParams(window.location.search).get("ahp");
  if (fromQuery) return fromQuery;
  const profile = activeProfile(loadServerStore());
  if (profile?.ahp) return profile.ahp;
  const configured = typeof __OBOT_AHP__ === "string" ? __OBOT_AHP__ : "";
  if (configured) return configured;
  const url = new URL(apiBase);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ahp";
  url.search = "";
  const token = wsToken();
  if (token) url.searchParams.set("token", token);
  return url.toString();
}

export function wsToken(): string | undefined {
  const fromQuery = new URLSearchParams(window.location.search).get("token");
  if (fromQuery) return fromQuery;
  const profile = activeProfile(loadServerStore());
  if (profile?.token) return profile.token;
  try {
    return window.localStorage.getItem("obot_token") ?? undefined;
  } catch {
    return undefined;
  }
}

export function id(prefix: string): string {
  return randomId(prefix);
}

export class ApiClient {
  readonly base: string;
  readonly token?: string;

  constructor(base: string, token?: string) {
    this.base = base.replace(/\/+$/, "");
    this.token = token;
  }

  private headers(json: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (json) headers["content-type"] = "application/json";
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    return headers;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers: this.headers(body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      let payload: ApiErrorBody | undefined;
      try {
        payload = (await response.json()) as ApiErrorBody;
      } catch {
        // The body was not JSON.
      }
      throw new ApiFailure(
        response.status,
        payload?.code ?? "http_error",
        payload?.userMessage ?? `${method} ${path} failed with ${response.status}`,
        payload?.detail,
      );
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, body ?? {});
  }

  put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PUT", path, body ?? {});
  }

  patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PATCH", path, body ?? {});
  }

  delete<T>(path: string): Promise<T> {
    return this.request<T>("DELETE", path);
  }

  health(): Promise<Health> {
    return this.get<Health>("/v1/health");
  }

  createExport(workspace: WorkspaceId): Promise<ExportJob & { url: string }> {
    return this.post<ExportJob & { url: string }>("/v1/exports", {
      kind: "workspace", workspace, include: ["ledger", "notes", "config"],
    });
  }

  importWorkspace(body: { url: string; sha256: string; name: string }): Promise<Workspace> {
    return this.post<Workspace>("/v1/imports", body);
  }

  usage(workspace?: WorkspaceId): Promise<Usage> {
    return this.get<Usage>(`/v1/usage${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`);
  }

  presence(room: string): Promise<Presence> {
    return this.get<Presence>(`/v1/rooms/${encodeURIComponent(room)}/presence`);
  }

  webhooks(): Promise<Page<OutboundWebhook>> {
    return this.get<Page<OutboundWebhook>>("/v1/webhooks");
  }

  createWebhook(body: { url: string; events: string[] }): Promise<{ webhook: OutboundWebhook; secret: string }> {
    return this.post<{ webhook: OutboundWebhook; secret: string }>("/v1/webhooks", body);
  }

  deleteWebhook(id: string): Promise<{ removed: boolean }> {
    return this.delete<{ removed: boolean }>(`/v1/webhooks/${encodeURIComponent(id)}`);
  }

  outbox(state?: Delivery["state"]): Promise<Page<Delivery>> {
    return this.get<Page<Delivery>>(`/v1/outbox${state ? `?state=${encodeURIComponent(state)}` : ""}`);
  }

  retryDelivery(id: string): Promise<Delivery> {
    return this.post<Delivery>(`/v1/outbox/${encodeURIComponent(id)}:retry`);
  }

  notifications(): Promise<NotificationPrefs> {
    return this.get<NotificationPrefs>("/v1/notifications");
  }

  saveNotifications(body: NotificationPrefs): Promise<NotificationPrefs> {
    return this.put<NotificationPrefs>("/v1/notifications", body);
  }

  metrics(): Promise<string> {
    return fetch(`${this.base}/v1/metrics`, { headers: this.headers(false) }).then((response) => {
      if (!response.ok) throw new ApiFailure(response.status, "http_error", "metrics failed");
      return response.text();
    });
  }

  tokens(): Promise<Page<Token>> {
    return this.get<Page<Token>>("/v1/tokens");
  }

  createToken(body: { name: string; kind: Token["kind"]; scopes: Token["scopes"]; workspaces: Token["workspaces"]; expiresAt?: string }): Promise<{ token: Token; secret: string }> {
    return this.post<{ token: Token; secret: string }>("/v1/tokens", body);
  }

  revokeToken(id: Token["id"]): Promise<{ revoked: boolean }> {
    return this.delete<{ revoked: boolean }>(`/v1/tokens/${encodeURIComponent(id)}`);
  }

  bootstrap(name: string, demo = true): Promise<{ workspace: Workspace }> {
    return this.post<{ workspace: Workspace }>("/v1/bootstrap", { name, demo });
  }

  workspaces(): Promise<Page<Workspace>> {
    return this.get<Page<Workspace>>("/v1/workspaces");
  }

  createWorkspace(name: string, kind: Workspace["kind"] = "app"): Promise<Workspace> {
    return this.post<Workspace>("/v1/workspaces", { name, kind });
  }

  agents(workspace: WorkspaceId): Promise<Page<Agent>> {
    return this.get<Page<Agent>>(`/v1/agents?workspace=${encodeURIComponent(workspace)}`);
  }

  createAgent(workspace: WorkspaceId, name: string, soul: string): Promise<Agent> {
    return this.post<Agent>("/v1/agents", { workspace, name, soul });
  }

  agentAction(agent: Agent["id"], verb: "pause" | "resume" | "archive" | "spawn"): Promise<Agent> {
    return this.post<Agent>(`/v1/agents/${encodeURIComponent(agent)}:${verb}`);
  }

  updateAgent(agent: Agent["id"], patch: {
    name?: string;
    soul?: string;
    parent?: Agent["id"];
    skills?: Agent["skills"];
    plugins?: Agent["plugins"];
    subscriptions?: AgentSubscription[];
    chat?: Partial<AgentChatConfig>;
  }): Promise<Agent> {
    return this.patch<Agent>(`/v1/agents/${encodeURIComponent(agent)}`, patch);
  }

  manifest(agent: Agent["id"]): Promise<AgentManifest> {
    return this.get<AgentManifest>(`/v1/agents/${encodeURIComponent(agent)}/manifest`);
  }

  putManifest(agent: Agent["id"], manifest: {
    parent?: Agent["id"] | null;
    skills?: Agent["skills"];
    plugins?: Agent["plugins"];
    subscriptions?: AgentSubscription[];
  }): Promise<AgentManifest> {
    return this.put<AgentManifest>(`/v1/agents/${encodeURIComponent(agent)}/manifest`, manifest);
  }

  createChild(parent: Agent["id"], body: {
    name: string;
    soul: string;
    skills?: Agent["skills"];
    plugins?: Agent["plugins"];
    subscriptions?: AgentSubscription[];
    chat?: Partial<AgentChatConfig>;
  }): Promise<Agent> {
    return this.post<Agent>(`/v1/agents/${encodeURIComponent(parent)}:child`, body);
  }

  /** A user-generated A2UI profile surface, or undefined when the default applies. */
  async agentSurface(agent: Agent["id"]): Promise<AgentSurface | undefined> {
    try {
      return await this.get<AgentSurface>(`/v1/agents/${encodeURIComponent(agent)}/surface`);
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 404) return undefined;
      throw error;
    }
  }

  putAgentSurface(agent: Agent["id"], messages: unknown[]): Promise<AgentSurface> {
    return this.put<AgentSurface>(`/v1/agents/${encodeURIComponent(agent)}/surface`, { messages });
  }

  deleteAgentSurface(agent: Agent["id"]): Promise<{ removed: boolean }> {
    return this.delete<{ removed: boolean }>(`/v1/agents/${encodeURIComponent(agent)}/surface`);
  }

  skills(refresh = false): Promise<{ data: SkillBundle[]; source: SkillSource; history: SkillCommit[]; refreshError?: string }> {
    return this.get(`/v1/skills${refresh ? "?refresh=1" : ""}`);
  }

  skillCommits(id: string): Promise<{ data: SkillCommit[] }> {
    return this.get(`/v1/skills/${encodeURIComponent(id)}/commits`);
  }

  skillCommit(commit: string): Promise<SkillCommitView> {
    return this.get<SkillCommitView>(`/v1/skills/commits/${encodeURIComponent(commit)}`);
  }

  roles(): Promise<Page<Role>> {
    return this.get<Page<Role>>("/v1/roles");
  }

  sources(workspace: WorkspaceId): Promise<Page<Source>> {
    return this.get<Page<Source>>(`/v1/sources?workspace=${encodeURIComponent(workspace)}`);
  }

  plugins(): Promise<Page<PluginInfo>> {
    return this.get<Page<PluginInfo>>("/v1/plugins");
  }

  createSource(body: { workspace: WorkspaceId; plugin: string; config?: Record<string, unknown>; allow?: string[]; bots?: string[] }): Promise<Source> {
    return this.post<Source>("/v1/sources", { credential: "none", ...body });
  }

  updateSource(id: Source["id"], patch: Partial<Omit<Source, "id" | "workspace" | "plugin">>): Promise<Source> {
    return this.patch<Source>(`/v1/sources/${encodeURIComponent(id)}`, patch);
  }

  deleteSource(id: Source["id"]): Promise<{ removed: boolean }> {
    return this.delete<{ removed: boolean }>(`/v1/sources/${encodeURIComponent(id)}`);
  }

  testSource(id: Source["id"]): Promise<{ ok: boolean; plugin?: string; sample?: Record<string, unknown>; error?: string }> {
    return this.post<{ ok: boolean; plugin?: string; sample?: Record<string, unknown>; error?: string }>(`/v1/sources/${encodeURIComponent(id)}:test`, {});
  }

  ingestSource(id: Source["id"], body: unknown): Promise<unknown> {
    return this.post<unknown>(`/v1/sources/${encodeURIComponent(id)}/ingest`, body);
  }

  tasks(workspace: WorkspaceId): Promise<Page<Task>> {
    return this.get<Page<Task>>(`/v1/tasks?workspace=${encodeURIComponent(workspace)}`);
  }

  createTask(body: CreateTaskBody): Promise<Task> {
    return this.post<Task>("/v1/tasks", body);
  }

  task(task: Task["id"]): Promise<TaskDetail> {
    return this.get<TaskDetail>(`/v1/tasks/${encodeURIComponent(task)}`);
  }

  taskBrief(task: Task["id"]): Promise<TaskBrief> {
    return this.get<TaskBrief>(`/v1/tasks/${encodeURIComponent(task)}/brief`);
  }

  taskAction(
    task: Task["id"],
    verb: "cancel" | "pause" | "resume" | "follow" | "rollover",
    body?: unknown,
  ): Promise<Task | Run> {
    return this.post<Task | Run>(`/v1/tasks/${encodeURIComponent(task)}:${verb}`, body);
  }

  transcript(run: Run["id"]): Promise<Page<TranscriptEntry>> {
    return this.get<Page<TranscriptEntry>>(`/v1/runs/${encodeURIComponent(run)}/transcript`);
  }

  memoryGraph(workspace: WorkspaceId, root?: string): Promise<MemoryGraph> {
    const query = new URLSearchParams({ workspace });
    if (root) query.set("root", root);
    return this.request("GET", `/v1/memory/graph?${query.toString()}`);
  }

  notes(workspace: WorkspaceId): Promise<Page<Note>> {
    return this.get<Page<Note>>(`/v1/notes?workspace=${encodeURIComponent(workspace)}`);
  }

  note(id: Note["id"]): Promise<Note> {
    return this.get<Note>(`/v1/notes/${encodeURIComponent(id)}`);
  }

  putNote(id: Note["id"], body: { workspace: WorkspaceId; path: string; text: string; pinned?: boolean; scope?: Note["scope"]; ifSha256?: string }): Promise<Note> {
    return this.put<Note>(`/v1/notes/${encodeURIComponent(id)}`, body);
  }

  retireNote(id: Note["id"], reason?: string): Promise<Note> {
    return this.post<Note>(`/v1/notes/${encodeURIComponent(id)}:retire`, { reason });
  }

  recall(workspace: WorkspaceId, query: string, limit = 12): Promise<RecallHit[]> {
    return this.post<RecallHit[]>("/v1/recall", { workspace, query, limit });
  }

  consolidations(workspace: WorkspaceId): Promise<Page<Consolidation>> {
    return this.get<Page<Consolidation>>(`/v1/consolidations?workspace=${encodeURIComponent(workspace)}`);
  }

  dream(workspace: WorkspaceId): Promise<Consolidation> {
    return this.post<Consolidation>("/v1/consolidations", { workspace, scope: { kind: "workspace" } });
  }

  adoptConsolidation(id: Consolidation["id"]): Promise<{ consolidation: Consolidation; notes: Note[] }> {
    return this.post<{ consolidation: Consolidation; notes: Note[] }>(`/v1/consolidations/${encodeURIComponent(id)}:adopt`, {});
  }

  rejectConsolidation(id: Consolidation["id"], reason: string): Promise<Consolidation> {
    return this.post<Consolidation>(`/v1/consolidations/${encodeURIComponent(id)}:reject`, { reason });
  }

  triggers(workspace: WorkspaceId): Promise<Page<TriggerWithNext>> {
    return this.get<Page<TriggerWithNext>>(`/v1/triggers?workspace=${encodeURIComponent(workspace)}`);
  }

  putTrigger(trigger: Trigger): Promise<TriggerWithNext> {
    return this.put<TriggerWithNext>(`/v1/triggers/${encodeURIComponent(trigger.id)}`, trigger);
  }

  fireTrigger(trigger: Trigger["id"]): Promise<unknown> {
    return this.post<unknown>(`/v1/triggers/${encodeURIComponent(trigger)}:fire`);
  }

  rotateSecret(trigger: Trigger["id"]): Promise<{ url: string }> {
    return this.post<{ url: string }>(`/v1/triggers/${encodeURIComponent(trigger)}:rotateSecret`);
  }

  deleteTrigger(trigger: Trigger["id"]): Promise<{ removed: boolean }> {
    return this.delete<{ removed: boolean }>(`/v1/triggers/${encodeURIComponent(trigger)}`);
  }

  attention(workspace: WorkspaceId, state: Attention["state"] = "open"): Promise<Page<Attention>> {
    return this.get<Page<Attention>>(
      `/v1/attention?workspace=${encodeURIComponent(workspace)}&state=${encodeURIComponent(state)}`,
    );
  }

  answerAttention(attention: Attention["id"], body: AnswerBody): Promise<Attention> {
    return this.post<Attention>(`/v1/attention/${encodeURIComponent(attention)}:answer`, body);
  }

  feed(workspace: WorkspaceId): Promise<Page<FeedItem>> {
    return this.get<Page<FeedItem>>(`/v1/feed?workspace=${encodeURIComponent(workspace)}`);
  }

  entries(workspace: WorkspaceId, options: { after?: number; kinds?: string[]; trust?: string; limit?: number } = {}): Promise<Page<Entry>> {
    const params = new URLSearchParams({ workspace });
    if (options.after) params.set("after", String(options.after));
    if (options.kinds?.length) params.set("kinds", options.kinds.join(","));
    if (options.trust) params.set("trust", options.trust);
    if (options.limit) params.set("limit", String(options.limit));
    return this.get<Page<Entry>>(`/v1/entries?${params.toString()}`);
  }

  chat(workspace: WorkspaceId): Promise<Page<ChatMessage>> {
    return this.get<Page<ChatMessage>>(`/v1/workspaces/${encodeURIComponent(workspace)}/chat?tail=1&limit=100`);
  }

  rooms(workspace: WorkspaceId): Promise<Page<Room>> {
    return this.get<Page<Room>>(`/v1/rooms?workspace=${encodeURIComponent(workspace)}`);
  }

  room(id: RoomId): Promise<Room> {
    return this.get<Room>(`/v1/rooms/${encodeURIComponent(id)}`);
  }

  createRoom(body: { workspace: WorkspaceId; name?: string; kind?: Room["kind"]; lead?: Agent["id"]; members?: Agent["id"][] }): Promise<Room> {
    return this.post<Room>("/v1/rooms", body);
  }

  updateRoom(id: RoomId, body: { name?: string; lead?: Agent["id"]; members?: Agent["id"][] }): Promise<Room> {
    return this.patch<Room>(`/v1/rooms/${encodeURIComponent(id)}`, body);
  }

  deleteRoom(id: RoomId): Promise<{ removed: boolean }> {
    return this.delete<{ removed: boolean }>(`/v1/rooms/${encodeURIComponent(id)}`);
  }

  uploadAttachment(body: { dataUrl: string; name?: string }): Promise<{ id: string; url: string; mime: string; bytes: number }> {
    return this.post("/v1/attachments", body);
  }

  writeSkill(body: { id: string; name: string; instructions: string }): Promise<{ bundle: SkillBundle; commit?: string }> {
    return this.post("/v1/skills", body);
  }

  channelLinks(workspace?: string): Promise<Page<ChannelLink>> {
    return this.get(`/v1/channels${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`);
  }

  issueChannelLink(workspace: string, plugin: string, agent?: string): Promise<ChannelLink> {
    return this.post("/v1/channels/link", { workspace, plugin, agent });
  }

  claimChannelLink(code: string, handle: string): Promise<ChannelLink> {
    return this.post("/v1/channels/link:claim", { code, handle });
  }

  revokeChannelLink(code: string): Promise<{ removed: boolean }> {
    return this.delete(`/v1/channels/${encodeURIComponent(code)}`);
  }

  pairingDevices(): Promise<{ data: PairedDevice[]; fingerprint: string }> {
    return this.get("/v1/pairings");
  }

  createPairing(name?: string): Promise<PairingOffer> {
    return this.post("/v1/pairings", { name });
  }

  revokePairing(id: string): Promise<{ removed: boolean }> {
    return this.delete(`/v1/pairings/${encodeURIComponent(id)}`);
  }

  /** Same-origin URL for an <img>; the bearer token rides in the query. */
  attachmentUrl(url: string): string {
    if (!this.token) return `${this.base}${url}`;
    return `${this.base}${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(this.token)}`;
  }

  roomChat(room: RoomId): Promise<Page<ChatMessage>> {
    return this.get<Page<ChatMessage>>(`/v1/rooms/${encodeURIComponent(room)}/chat?tail=1&limit=100`);
  }

  sendRoomChat(room: RoomId, id: string, text: string, via: "web" | "api" = "web", delivery?: "steer" | "interrupt"): Promise<ChatMessage> {
    return this.post<ChatMessage>(`/v1/rooms/${encodeURIComponent(room)}/chat`, { id, text, via, delivery });
  }

  interruptRoomChat(room: RoomId, turnId?: string): Promise<{ status: "idle" | "stopped"; turnId?: string }> {
    return this.post<{ status: "idle" | "stopped"; turnId?: string }>(`/v1/rooms/${encodeURIComponent(room)}/chat:interrupt`, { turnId });
  }

  /**
   * Management-API chat send. This is the fallback when AHP is unavailable or a
   * dispatch is not acknowledged; the server runs the same ChatService round, so
   * an AHP turn id and an HTTP input id can share one durable command.
   */
  sendChat(workspace: WorkspaceId, id: string, text: string, via: "web" | "api" = "web", delivery?: "steer" | "interrupt"): Promise<ChatMessage> {
    return this.post<ChatMessage>(`/v1/workspaces/${encodeURIComponent(workspace)}/chat`, { id, text, via, delivery });
  }

  /** Stop the live room turn over the Management API (the LAN-safe path). */
  interruptChat(workspace: WorkspaceId, turnId?: string): Promise<{ status: "idle" | "stopped"; turnId?: string }> {
    return this.post<{ status: "idle" | "stopped"; turnId?: string }>(`/v1/workspaces/${encodeURIComponent(workspace)}/chat:interrupt`, { turnId });
  }
}

export function scheduleTrigger(
  workspace: WorkspaceId,
  agent: Agent["id"],
  role: Role["id"],
  goal: string,
  cron: string,
  tz: string,
): Trigger {
  const action: TriggerAction = { kind: "task", agent, role, goal };
  return {
    id: id("trg") as Trigger["id"],
    workspace,
    kind: "schedule",
    enabled: true,
    cron,
    tz,
    misfire: "runOnce",
    overlap: "skip",
    action,
  };
}

export function eventTrigger(
  workspace: WorkspaceId,
  agent: Agent["id"],
  role: Role["id"],
  goal: string,
  when: string,
): Trigger {
  const action: TriggerAction = { kind: "task", agent, role, goal };
  return {
    id: id("trg") as Trigger["id"],
    workspace,
    kind: "event",
    enabled: true,
    when,
    mode: "explicit",
    action,
    priority: 0,
  };
}

export function checkTrigger(
  workspace: WorkspaceId,
  task: Task["id"],
  reason: string,
  at: string,
): Trigger {
  return {
    id: id("trg") as Trigger["id"],
    workspace,
    kind: "check",
    enabled: true,
    task,
    at,
    reason,
  };
}

export function webhookTrigger(
  workspace: WorkspaceId,
  agent: Agent["id"],
  role: Role["id"],
  goal: string,
): Trigger {
  const action: TriggerAction = { kind: "task", agent, role, goal };
  return {
    id: id("trg") as Trigger["id"],
    workspace,
    kind: "webhook",
    enabled: true,
    verify: [],
    action,
  };
}
