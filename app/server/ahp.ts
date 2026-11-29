import type { Server, ServerWebSocket } from "bun";
import {
  ActionType,
  AhpErrorCodes,
  JsonRpcErrorCodes,
  MessageKind,
  PROTOCOL_VERSION,
  ReconnectResultType,
  ResponsePartKind,
  SessionLifecycle,
  SessionStatus,
  SUPPORTED_PROTOCOL_VERSIONS,
  TurnState,
  negotiateProtocolVersion,
  type ActionEnvelope,
  type ActionOrigin,
  type AgentInfo,
  type ChatState,
  type ChatSummary,
  type InitializeResult,
  type ListSessionsResult,
  type ReconnectResult,
  type RootState,
  type SessionState,
  type SessionSummary,
  type Snapshot,
  type StateAction,
  type Turn,
  type URI,
} from "@microsoft/agent-host-protocol";
import type { Room, RoomId, ServerEvent, Workspace, WorkspaceId } from "../../contract/index.ts";
import { IdempotencyMismatch, replyIdFor, type ChatCancelled, type ChatService } from "./chat-service.ts";
import { hash, type Ledger } from "./ledger.ts";

/**
 * AHP session API over the durable ledger.
 *
 * Channels:
 * - `ahp-root://`                host + agents
 * - `ahp-session:/<workspace>`   ambient session (workspace)
 * - `ahp-chat:/<workspace>`      coordinator chat
 *
 * `serverSeq` is the durable AHP action sequence (`ahp_actions`), projected from
 * ledger events. One ledger event can produce several actions, each with its own
 * seq, so `lastSeenServerSeq` replay cannot skip the second action. SSE keeps the
 * ledger event seq. The only accepted write is `dispatchAction` with
 * `chat/turnStarted`, mapped onto ChatService's durable command claim.
 */
export interface AhpOptions {
  /** Model id advertised for every agent. */
  model: string;
  /** Host version reported in `serverInfo`. */
  version?: string;
  /** Durable chat command path. */
  chat: ChatService;
}

export interface AhpSocketData {
  clientId?: string;
  initialized: boolean;
  subscriptions: Set<URI>;
  /** Present when the socket is the sealed device transport, not AHP. */
  sealed?: import("./sealed.ts").SealedChannel;
  deviceId?: string;
}

const ROOT_CHANNEL: URI = "ahp-root://";
const SESSION_PREFIX = "ahp-session:/";
const CHAT_PREFIX = "ahp-chat:/";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const EPOCH = new Date(0).toISOString();

type Channel =
  | { kind: "root" }
  | { kind: "session"; workspace: WorkspaceId }
  | { kind: "chat"; workspace: WorkspaceId; room?: RoomId };

function channelOf(uri: string): Channel | undefined {
  if (uri === ROOT_CHANNEL) return { kind: "root" };
  if (uri.startsWith(SESSION_PREFIX) && uri.length > SESSION_PREFIX.length) {
    return { kind: "session", workspace: uri.slice(SESSION_PREFIX.length) as WorkspaceId };
  }
  if (uri.startsWith(CHAT_PREFIX) && uri.length > CHAT_PREFIX.length) {
    const rest = uri.slice(CHAT_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash < 0) return { kind: "chat", workspace: rest as WorkspaceId };
    const workspace = rest.slice(0, slash) as WorkspaceId;
    const room = rest.slice(slash + 1);
    return { kind: "chat", workspace, room: room ? room as RoomId : undefined };
  }
  return undefined;
}

const sessionUri = (workspace: WorkspaceId): URI => `${SESSION_PREFIX}${workspace}`;
/** The Lobby keeps the legacy workspace chat URI; every other room is explicit. */
const chatUri = (workspace: WorkspaceId, room: RoomId): URI =>
  room.startsWith("room_lobby_") ? `${CHAT_PREFIX}${workspace}` : `${CHAT_PREFIX}${workspace}/${room}`;

interface View {
  status: SessionStatus;
  activity: string | undefined;
}

interface MappedAction {
  channel: URI;
  action: StateAction;
  origin?: ActionOrigin;
}

interface ActiveTurn {
  workspace: WorkspaceId;
  turnId: string;
  partId: string;
  startedAt: string;
  inputId: string;
  text: string;
  seq: number;
}

export class Ahp {
  readonly #sockets = new Set<ServerWebSocket<AhpSocketData>>();
  /** In-flight turn per room. Rooms are independent conversations. */
  readonly #active = new Map<RoomId, ActiveTurn>();
  /** AHP-dispatched input id -> origin, consumed by the owner entry projection. */
  readonly #pending = new Map<string, ActionOrigin>();
  /** Live streamed text per response part, until the durable part lands. */
  readonly #streamed = new Map<string, { turnId: string; speaker: string; text: string }>();

  readonly websocket = {
    data: {} as AhpSocketData,
    open: (ws: ServerWebSocket<AhpSocketData>): void => {
      this.#sockets.add(ws);
    },
    message: (ws: ServerWebSocket<AhpSocketData>, message: string | Buffer): void => {
      this.#onMessage(ws, message);
    },
    close: (ws: ServerWebSocket<AhpSocketData>): void => {
      this.#sockets.delete(ws);
    },
  };

  constructor(private readonly ledger: Ledger, private readonly options: AhpOptions) {}

  upgrade(req: Request, server: Server<AhpSocketData>): boolean {
    return server.upgrade(req, { data: { initialized: false, subscriptions: new Set() } });
  }

  /** Project ledger events into durable AHP actions and fan them out. */
  publish(events: ServerEvent[]): void {
    for (const event of events) {
      this.#actionsFor(event, true).forEach((mapped, ordinal) => {
        const stored = this.ledger.ahpActionAppend({
          ledgerSeq: event.seq,
          ordinal,
          channel: mapped.channel,
          action: mapped.action,
          origin: mapped.origin,
        });
        // A second flush of the same ledger event must not duplicate the action.
        if (!stored.inserted) return;
        let action = mapped.action;
        // Live subscribers already appended the streamed tokens to an empty
        // part. Send only the unstreamed suffix; replay still sees the full
        // durable part, because the stored action above is untouched.
        if (action.type === ActionType.ChatResponsePart && action.part.kind === ResponsePartKind.Markdown) {
          let streamedId = action.part.id;
          let streamed = this.#streamed.get(streamedId);
          // Later replies in a round get a generated entry id, so the durable
          // part id differs from the id the deltas used. Match by speaker.
          if (!streamed) {
            for (const [key, value] of this.#streamed) {
              if (value.turnId === action.turnId && action.part.id.startsWith(`part_${value.speaker}_`)) {
                streamedId = key;
                streamed = value;
                break;
              }
            }
          }
          if (streamed && streamed.turnId === action.turnId) {
            const suffix = action.part.content.slice(streamed.text.length);
            this.#streamed.delete(streamedId);
            if (!suffix) return;
            action = { type: ActionType.ChatDelta, turnId: action.turnId, partId: streamedId, content: suffix };
          }
        }
        const frame = JSON.stringify({
          jsonrpc: "2.0",
          method: "action",
          params: {
            channel: mapped.channel,
            action,
            serverSeq: stored.seq,
            origin: mapped.origin,
          } satisfies ActionEnvelope,
        });
        for (const ws of this.#sockets) {
          if (ws.data.subscriptions.has(mapped.channel)) ws.send(frame);
        }
      });
    }
  }

  /** Project an inference or commit failure as `chat/error` for the active turn. */
  turnFailed(failure: { inputId: string; workspace: WorkspaceId; room: RoomId; message: string }): void {
    const active = this.#active.get(failure.room);
    if (!active || active.inputId !== failure.inputId) return;
    this.#active.delete(failure.room);
    this.#clearStreamed(active.turnId);
    const duration = Math.max(0, Date.now() - Date.parse(active.startedAt));
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method: "action",
      params: {
        channel: chatUri(failure.workspace, failure.room),
        action: {
          type: ActionType.ChatError,
          turnId: active.turnId,
          duration,
          part: { kind: ResponsePartKind.Error, error: { errorType: "provider", message: failure.message } },
        },
        serverSeq: this.ledger.latestAhpSeq(),
        origin: undefined,
      } satisfies ActionEnvelope,
    });
    for (const ws of this.#sockets) {
      if (ws.data.subscriptions.has(chatUri(failure.workspace, failure.room))) ws.send(frame);
    }
  }

  /** Project an owner or steer cancellation as `chat/turnCancelled`. */
  turnCancelled(cancelled: ChatCancelled): void {
    const active = this.#active.get(cancelled.room);
    if (active && active.turnId !== cancelled.turnId) return;
    this.#active.delete(cancelled.room);
    this.#clearStreamed(cancelled.turnId);
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method: "action",
      params: {
        channel: chatUri(cancelled.workspace, cancelled.room),
        action: {
          type: ActionType.ChatTurnCancelled,
          turnId: cancelled.turnId,
          duration: cancelled.duration,
        },
        serverSeq: this.ledger.latestAhpSeq(),
        origin: undefined,
      } satisfies ActionEnvelope,
    });
    for (const ws of this.#sockets) {
      if (ws.data.subscriptions.has(chatUri(cancelled.workspace, cancelled.room))) ws.send(frame);
    }
  }

  /**
   * Stream one token chunk to AHP subscribers. The first chunk creates an empty
   * markdown part; the durable `chat/responsePart` later closes it. Deltas are
   * ephemeral (no ledger row), so a reconnect replays the full part instead.
   */
  delta(room: RoomId, delta: string, speaker?: string): void {
    if (!delta) return;
    const active = this.#active.get(room);
    if (!active) return;
    const partId = `part_${speaker ?? "agent"}_${replyIdFor(active.inputId)}`;
    let streamed = this.#streamed.get(partId);
    if (!streamed) {
      streamed = { turnId: active.turnId, speaker: speaker ?? "agent", text: "" };
      this.#streamed.set(partId, streamed);
      this.#broadcast(chatUri(active.workspace, room), {
        type: ActionType.ChatResponsePart,
        turnId: active.turnId,
        part: { kind: ResponsePartKind.Markdown, id: partId, content: "" },
      });
    }
    streamed.text += delta;
    this.#broadcast(chatUri(active.workspace, room), {
      type: ActionType.ChatDelta,
      turnId: active.turnId,
      partId,
      content: delta,
    });
  }

  #broadcast(channel: URI, action: StateAction): void {
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method: "action",
      params: { channel, action, serverSeq: this.ledger.latestAhpSeq(), origin: undefined } satisfies ActionEnvelope,
    });
    for (const ws of this.#sockets) {
      if (ws.data.subscriptions.has(channel)) ws.send(frame);
    }
  }

  #clearStreamed(turnId: string): void {
    for (const [partId, streamed] of this.#streamed) {
      if (streamed.turnId === turnId) this.#streamed.delete(partId);
    }
  }

  #onMessage(ws: ServerWebSocket<AhpSocketData>, raw: string | Buffer): void {
    if (typeof raw !== "string") return;
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      this.#error(ws, null, JsonRpcErrorCodes.ParseError, "Parse error");
      return;
    }
    if (typeof message !== "object" || message === null) {
      this.#error(ws, null, JsonRpcErrorCodes.InvalidRequest, "Expected a JSON-RPC message");
      return;
    }
    const frame = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    if (frame.jsonrpc !== "2.0" || typeof frame.method !== "string") {
      this.#error(ws, this.#rpcId(frame.id), JsonRpcErrorCodes.InvalidRequest, "Expected JSON-RPC 2.0");
      return;
    }
    const id = this.#rpcId(frame.id);
    const params = typeof frame.params === "object" && frame.params !== null
      ? frame.params as Record<string, unknown>
      : {};
    try {
      this.#dispatch(ws, frame.method, params, id);
    } catch (error) {
      if (id !== undefined) this.#error(ws, id, JsonRpcErrorCodes.InternalError, String(error).slice(0, 300));
      else console.error("[ahp] notification failed", error);
    }
  }

  #dispatch(
    ws: ServerWebSocket<AhpSocketData>,
    method: string,
    params: Record<string, unknown>,
    id: number | string | undefined,
  ): void {
    if (method === "initialize") return this.#initialize(ws, params, id);
    // AHP requires ping to answer even before initialize (transport liveness).
    if (method === "ping") {
      if (id !== undefined) this.#result(ws, id, null);
      return;
    }
    if (!ws.data.initialized) {
      if (id !== undefined) this.#error(ws, id, JsonRpcErrorCodes.InvalidRequest, "initialize must be the first request");
      return;
    }
    switch (method) {
      case "subscribe":
        return this.#subscribe(ws, params, id);
      case "unsubscribe":
        return this.#unsubscribe(ws, params);
      case "reconnect":
        return this.#reconnect(ws, params, id);
      case "listSessions":
        return this.#listSessions(ws, params, id);
      case "dispatchAction":
        return this.#dispatchAction(ws, params);
      default:
        // Unknown requests fail; unknown notifications are ignored (tolerant reader).
        if (id !== undefined) this.#error(ws, id, JsonRpcErrorCodes.MethodNotFound, `Unknown method ${method}`);
    }
  }

  #initialize(ws: ServerWebSocket<AhpSocketData>, params: Record<string, unknown>, id: number | string | undefined): void {
    if (id === undefined) return;
    const offered = Array.isArray(params.protocolVersions)
      ? params.protocolVersions.filter((value): value is string => typeof value === "string" && SEMVER.test(value))
      : [];
    let selected: string | undefined;
    try {
      selected = negotiateProtocolVersion(offered);
    } catch {
      selected = undefined;
    }
    if (!selected) {
      this.#error(ws, id, AhpErrorCodes.UnsupportedProtocolVersion, "Unsupported protocol version", {
        supportedVersions: [...new Set([PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS])],
      });
      return;
    }
    if (typeof params.clientId === "string" && params.clientId) ws.data.clientId = params.clientId;
    ws.data.initialized = true;

    const requested = Array.isArray(params.initialSubscriptions)
      ? params.initialSubscriptions.filter((value): value is string => typeof value === "string")
      : [];
    const snapshots: Snapshot[] = [];
    for (const uri of new Set(requested)) {
      const snapshot = this.#snapshot(uri);
      if (!snapshot) continue;
      ws.data.subscriptions.add(uri);
      snapshots.push(snapshot);
    }

    const result: InitializeResult = {
      protocolVersion: selected,
      serverSeq: this.ledger.latestAhpSeq(),
      serverInfo: { name: "obot", version: this.options.version ?? "0.2.0" },
      snapshots,
      _meta: {
        host: "obot",
        ledger: "sqlite",
        managementApi: "/v1",
        sessionApi: "/ahp",
        channels: [ROOT_CHANNEL, `${SESSION_PREFIX}<id>`, `${CHAT_PREFIX}<id>`],
      },
    };
    this.#result(ws, id, result);
  }

  #subscribe(ws: ServerWebSocket<AhpSocketData>, params: Record<string, unknown>, id: number | string | undefined): void {
    if (id === undefined) return;
    const channel = params.channel;
    if (typeof channel !== "string") {
      this.#error(ws, id, JsonRpcErrorCodes.InvalidParams, "channel is required");
      return;
    }
    const snapshot = this.#snapshot(channel);
    if (!snapshot) {
      this.#error(ws, id, AhpErrorCodes.NotFound, `Unknown or missing channel ${channel}`);
      return;
    }
    ws.data.subscriptions.add(channel);
    this.#result(ws, id, { snapshot });
  }

  #unsubscribe(ws: ServerWebSocket<AhpSocketData>, params: Record<string, unknown>): void {
    const channel = params.channel;
    if (typeof channel === "string") ws.data.subscriptions.delete(channel);
  }

  #reconnect(ws: ServerWebSocket<AhpSocketData>, params: Record<string, unknown>, id: number | string | undefined): void {
    if (id === undefined) return;
    const lastSeen = Number(params.lastSeenServerSeq);
    if (!Number.isFinite(lastSeen) || lastSeen < 0) {
      this.#error(ws, id, JsonRpcErrorCodes.InvalidParams, "lastSeenServerSeq must be a non-negative number");
      return;
    }
    const requested = Array.isArray(params.subscriptions)
      ? params.subscriptions.filter((value): value is string => typeof value === "string")
      : [];

    ws.data.subscriptions.clear();
    const missing: URI[] = [];
    for (const uri of requested) {
      if (this.#snapshot(uri)) ws.data.subscriptions.add(uri);
      else missing.push(uri);
    }

    const result: ReconnectResult = {
      type: ReconnectResultType.Replay,
      actions: this.#replay(lastSeen, ws.data.subscriptions),
      missing,
    };
    this.#result(ws, id, result);
  }

  #listSessions(ws: ServerWebSocket<AhpSocketData>, params: Record<string, unknown>, id: number | string | undefined): void {
    if (id === undefined) return;
    const rawLimit = Number(params.limit ?? 50);
    const limit = Math.min(200, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));
    const cursor = typeof params.cursor === "string" ? params.cursor : undefined;
    const offset = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isInteger(offset) || offset < 0) {
      this.#error(ws, id, JsonRpcErrorCodes.InvalidParams, "Invalid cursor");
      return;
    }

    const items = this.ledger.listWorkspaces().data
      .map((workspace) => this.#sessionSummary(workspace))
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    const page = items.slice(offset, offset + limit);
    const result: ListSessionsResult = { items: page };
    if (offset + limit < items.length) result.nextCursor = String(offset + limit);
    this.#result(ws, id, result);
  }

  #dispatchAction(ws: ServerWebSocket<AhpSocketData>, params: Record<string, unknown>): void {
    const channel = params.channel;
    const clientSeq = params.clientSeq;
    const action = params.action;

    const chat = typeof channel === "string" ? channelOf(channel) : undefined;
    if (!chat || chat.kind !== "chat") {
      this.#reject(ws, channel, clientSeq, action, "dispatchAction requires ahp-chat:/<workspace>");
      return;
    }
    const workspace = this.ledger.getWorkspace(chat.workspace);
    if (!workspace) {
      this.#reject(ws, channel, clientSeq, action, "Unknown workspace");
      return;
    }
    const room = this.#roomFor(chat.workspace, chat.room);
    if (!room) {
      this.#reject(ws, channel, clientSeq, action, "Unknown room");
      return;
    }
    if (typeof clientSeq !== "number" || !Number.isFinite(clientSeq)) {
      this.#reject(ws, channel, clientSeq, action, "clientSeq must be a number");
      return;
    }
    if (!action || typeof action !== "object" || Array.isArray(action)) {
      this.#reject(ws, channel, clientSeq, action, "action must be an object");
      return;
    }
    const candidate = action as Record<string, unknown>;
    if (candidate.type === ActionType.ChatTurnCancelled) {
      const turnId = candidate.turnId;
      if (typeof turnId !== "string" || !turnId.trim() || turnId.length > 200) {
        this.#reject(ws, channel, clientSeq, action, "turnId must be a non-empty string of at most 200 chars");
        return;
      }
      void this.options.chat.interrupt({ workspace: workspace.id, room: room.id, turnId })
        .then((result) => {
          if (result.status === "idle") {
            this.#reject(ws, channel, clientSeq, action, "No live turn with that id");
          }
        })
        .catch((error) => this.#reject(ws, channel, clientSeq, action, String(error).slice(0, 300)));
      return;
    }
    if (candidate.type !== ActionType.ChatTurnStarted) {
      this.#reject(ws, channel, clientSeq, action, "Only chat/turnStarted and chat/turnCancelled are supported");
      return;
    }
    const turnId = candidate.turnId;
    if (typeof turnId !== "string" || !turnId.trim() || turnId.length > 200) {
      this.#reject(ws, channel, clientSeq, action, "turnId must be a non-empty string of at most 200 chars");
      return;
    }
    const message = candidate.message;
    const text = message && typeof message === "object" && !Array.isArray(message)
      ? (message as Record<string, unknown>).text
      : undefined;
    if (typeof text !== "string" || !text.trim()) {
      this.#reject(ws, channel, clientSeq, action, "message.text must be a non-empty string");
      return;
    }
    if (text.length > 65_536) {
      this.#reject(ws, channel, clientSeq, action, "message.text exceeds 65536 bytes");
      return;
    }

    const inputId = `in_ahp_${hash(turnId).slice(0, 20)}`;
    const meta = candidate._meta && typeof candidate._meta === "object" && !Array.isArray(candidate._meta)
      ? candidate._meta as Record<string, unknown>
      : undefined;
    const steered = meta?.steered === true;
    this.ledger.putAhpTurn(inputId, workspace.id, turnId);
    if (!this.#pending.has(inputId)) {
      this.#pending.set(inputId, { clientId: ws.data.clientId ?? "anonymous", clientSeq });
    }
    void this.options.chat.submit({ id: inputId, workspace: workspace.id, room: room.id, text: text.trim(), via: "api", steered })
      .catch((error) => {
        // A failure after the owner entry is already projected as chat/error.
        if (this.ledger.messageById(inputId)) return;
        this.#reject(
          ws, channel, clientSeq, action,
          error instanceof IdempotencyMismatch ? "Same turnId used with different text" : String(error).slice(0, 300),
        );
      })
      .finally(() => {
        this.#pending.delete(inputId);
      });
  }

  /** Resolve a chat URI's room, defaulting to the workspace Lobby. */
  #roomFor(workspace: WorkspaceId, room?: RoomId): Room | undefined {
    if (room) {
      const found = this.ledger.getRoom(room);
      return found && found.workspace === workspace ? found : undefined;
    }
    return this.ledger.ensureLobby(workspace);
  }

  #reject(
    ws: ServerWebSocket<AhpSocketData>,
    channel: unknown,
    clientSeq: unknown,
    action: unknown,
    reason: string,
  ): void {
    const envelope = {
      channel: typeof channel === "string" && channel ? channel : ROOT_CHANNEL,
      action: (action ?? { type: ActionType.ChatTurnStarted }) as StateAction,
      serverSeq: this.ledger.latestAhpSeq(),
      origin: typeof clientSeq === "number" && Number.isFinite(clientSeq)
        ? { clientId: ws.data.clientId ?? "anonymous", clientSeq }
        : undefined,
      rejectionReason: reason,
    } satisfies ActionEnvelope;
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: envelope }));
  }

  #snapshot(uri: URI): Snapshot | undefined {
    const channel = channelOf(uri);
    if (!channel) return undefined;
    const fromSeq = this.ledger.latestAhpSeq();
    if (channel.kind === "root") {
      return { resource: uri, state: this.#rootState(), fromSeq };
    }
    const workspace = this.ledger.getWorkspace(channel.workspace);
    if (!workspace) return undefined;
    if (channel.kind === "session") return { resource: uri, state: this.#sessionState(workspace), fromSeq };
    const room = this.#roomFor(channel.workspace, channel.room);
    if (!room) return undefined;
    return { resource: uri, state: this.#chatState(room), fromSeq };
  }

  #rootState(): RootState {
    const agents = this.ledger.listAgents().data.map((agent): AgentInfo => ({
      provider: agent.id,
      displayName: agent.name,
      description: agent.soul.text,
      models: [{ id: this.options.model, provider: agent.id, name: this.options.model }],
    }));
    return {
      agents,
      activeSessions: this.ledger.listWorkspaces().data.length,
      _meta: {
        host: "obot",
        version: this.options.version ?? "0.2.0",
        ledgerSeq: this.ledger.latestSeq(),
        managementApi: "/v1",
        sessionApi: "/ahp",
      },
    };
  }

  #sessionState(workspace: Workspace): SessionState {
    const view = this.#view(workspace.id);
    const chats = this.#chatSummaries(workspace, view);
    const lobby = chats.find((chat) => chat.resource.includes("room_lobby_")) ?? chats[0];
    return {
      provider: workspace.coordinator,
      title: workspace.name,
      status: view.status,
      activity: view.activity,
      lifecycle: SessionLifecycle.Ready,
      activeClients: [],
      chats,
      defaultChat: lobby?.resource ?? chatUri(workspace.id, this.ledger.ensureLobby(workspace.id).id),
      _meta: { workspace: workspace.id, kind: workspace.kind },
    };
  }

  #chatState(room: Room): ChatState {
    const summary = this.#chatSummary(room, this.#view(room.workspace));
    const active = this.#active.get(room.id);
    return {
      ...summary,
      turns: this.#turns(room.id),
      ...(active
        ? {
            activeTurn: {
              id: active.turnId,
              startedAt: active.startedAt,
              message: { text: active.text, origin: { kind: MessageKind.User } },
              responseParts: [],
              usage: undefined,
            },
          }
        : {}),
    };
  }

  #chatSummaries(workspace: Workspace, view: View): ChatSummary[] {
    const rooms = this.ledger.rooms(workspace.id);
    const all = rooms.length ? rooms : [this.ledger.ensureLobby(workspace.id)];
    return all.map((room) => this.#chatSummary(room, view));
  }

  #chatSummary(room: Room, view: View): ChatSummary {
    return {
      resource: chatUri(room.workspace, room.id),
      title: room.name,
      status: view.status,
      activity: view.activity,
      modifiedAt: this.#modifiedAt(room.workspace, room.id),
      provider: room.lead,
    };
  }

  #sessionSummary(workspace: Workspace): SessionSummary {
    const view = this.#view(workspace.id);
    const chats = this.#chatSummaries(workspace, view);
    const lobby = chats.find((chat) => chat.resource.includes("room_lobby_")) ?? chats[0];
    return {
      resource: sessionUri(workspace.id),
      provider: workspace.coordinator,
      title: workspace.name,
      status: view.status,
      activity: view.activity,
      createdAt: this.ledger.workspaceCreatedAt(workspace.id) ?? lobby?.modifiedAt ?? EPOCH,
      modifiedAt: lobby?.modifiedAt ?? EPOCH,
      chats,
      defaultChat: lobby?.resource ?? chatUri(workspace.id, this.ledger.ensureLobby(workspace.id).id),
      _meta: { workspace: workspace.id, kind: workspace.kind },
    };
  }

  #view(workspace: WorkspaceId): View {
    const attention = this.ledger.listAttention({ workspace, state: "open" }).data;
    if (attention.length) {
      return { status: SessionStatus.InputNeeded, activity: `Needs you: ${attention[0]!.question}` };
    }
    const runs = this.ledger.liveRuns(workspace);
    if (runs.length) {
      return { status: SessionStatus.InProgress, activity: `${runs.length} run${runs.length === 1 ? "" : "s"} active` };
    }
    return { status: SessionStatus.Idle, activity: undefined };
  }

  #modifiedAt(workspace: WorkspaceId, room?: RoomId): string {
    const last = this.ledger.chatTail(workspace, 1, room).data.at(-1);
    return last?.at ?? this.ledger.workspaceCreatedAt(workspace) ?? EPOCH;
  }

  /**
   * Completed owner turns, oldest first. One owner message may collect several agent
   * replies in the room; each becomes a markdown part whose id names its speaker.
   */
  #turns(room: RoomId): Turn[] {
    const row = this.ledger.getRoom(room);
    if (!row) return [];
    const workspace = row.workspace;
    const messages = this.ledger.chatTail(workspace, 200, room).data;
    const turns: Turn[] = [];
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]!;
      if (message.from !== "owner") continue;
      const parts = [];
      let cursor = index + 1;
      while (cursor < messages.length && messages[cursor]!.from !== "owner") {
        const reply = messages[cursor]!;
        parts.push({
          kind: ResponsePartKind.Markdown as const,
          id: `part_${reply.from}_${reply.id}`,
          content: reply.text,
          ...(reply.memory ? { _meta: { memory: reply.memory } } : {}),
        });
        cursor++;
      }
      const cancelled = this.ledger.commandGet(`${workspace}/${room}/${message.id}`)?.state === "cancelled";
      if (parts.length === 0 && !cancelled) continue;
      turns.push({
        id: this.ledger.ahpTurnId(String(message.id)) ?? `turn_${message.id}`,
        startedAt: message.at,
        message: { text: message.text, origin: { kind: MessageKind.User } },
        responseParts: parts,
        usage: undefined,
        state: cancelled ? TurnState.Cancelled : TurnState.Complete,
      });
      index = cursor - 1;
    }
    return turns;
  }

  #replay(lastSeen: number, subscriptions: Set<URI>): ActionEnvelope[] {
    const actions: ActionEnvelope[] = [];
    let cursor = lastSeen;
    for (;;) {
      const batch = this.ledger.ahpActionsAfter(cursor, 500);
      for (const row of batch) {
        if (!subscriptions.has(row.channel)) continue;
        actions.push({
          channel: row.channel,
          action: row.action as StateAction,
          serverSeq: row.seq,
          origin: row.origin as ActionOrigin | undefined,
        });
      }
      if (batch.length < 500) break;
      cursor = batch[batch.length - 1]!.seq;
    }
    return actions;
  }

  /**
   * Project ledger events into AHP actions. Owner and reply entries are durable,
   * so turns replay from the outbox. `track` updates the in-memory active turn and
   * consumes a dispatch origin; replay passes false.
   */
  #actionsFor(event: ServerEvent, track: boolean): MappedAction[] {
    switch (event.type) {
      case "entry.appended": {
        if (event.entry.kind !== "input") return [];
        const inputId = this.ledger.entryIdAt(event.entry.seq);
        if (!inputId) return [];
        const message = this.ledger.messageById(inputId);
        const room = event.entry.room ?? this.ledger.ensureLobby(event.entry.workspace).id;
        const turnId = this.ledger.ahpTurnId(inputId) ?? `turn_${inputId}`;
        const origin = track ? this.#pending.get(inputId) : undefined;
        if (track) {
          if (origin) this.#pending.delete(inputId);
          this.#active.set(room, {
            workspace: event.entry.workspace,
            turnId,
            partId: `part_${replyIdFor(inputId)}`,
            startedAt: message?.at ?? event.entry.at,
            inputId,
            text: message?.text ?? "",
            seq: event.seq,
          });
        }
        return [
          {
            channel: chatUri(event.entry.workspace, room),
            action: {
              type: ActionType.ChatTurnStarted,
              turnId,
              startedAt: message?.at ?? event.entry.at,
              message: { text: message?.text ?? "", origin: { kind: MessageKind.User } },
            },
            origin,
          },
          this.#chatUpdated(event.entry.workspace, room),
        ];
      }
      case "feed.item": {
        const workspace = event.item.workspace;
        if (event.item.kind !== "said") return [];
        const replyEntry = this.ledger.entryById(event.item.entry);
        const room = replyEntry?.room ?? this.ledger.ensureLobby(workspace).id;
        const chatUpdated = this.#chatUpdated(workspace, room);
        // Task dispositions can also be `said`; only room replies have no task.
        if (event.item.task) return [chatUpdated];
        const replySeq = Number(String(event.item.entry).replace(/^ent_/, ""));
        const replyId = Number.isFinite(replySeq) ? this.ledger.entryIdAt(replySeq) : undefined;
        const owner = Number.isFinite(replySeq) ? this.ledger.ownerBefore(workspace, replySeq, room) : undefined;
        if (!replyId || !owner) return [chatUpdated];
        const turnId = this.ledger.ahpTurnId(String(owner.id)) ?? `turn_${owner.id}`;
        // One owner turn may have several speakers. Each reply is a part; the turn
        // stays active until `chat.round`, so a later speaker is never lost.
        return [
          {
            channel: chatUri(workspace, room),
            action: {
              type: ActionType.ChatResponsePart,
              turnId,
              part: {
                kind: ResponsePartKind.Markdown,
                id: `part_${event.item.agent}_${replyId}`,
                content: event.item.text,
                ...(this.ledger.messageById(replyId)?.memory
                  ? { _meta: { memory: this.ledger.messageById(replyId)!.memory } }
                  : {}),
              },
            },
          },
          chatUpdated,
        ];
      }
      case "chat.round": {
        if (track) {
          this.#active.delete(event.room);
          this.#clearStreamed(event.turnId);
        }
        return [
          {
            channel: chatUri(event.workspace, event.room),
            action: {
              type: ActionType.ChatTurnComplete,
              turnId: event.turnId,
              duration: Math.max(0, event.duration),
            },
          },
          this.#chatUpdated(event.workspace, event.room),
        ];
      }
      case "run.updated": {
        const task = this.ledger.getTask(event.run.task);
        return task ? [this.#activityChanged(task.workspace)] : [];
      }
      case "task.updated":
        return [this.#activityChanged(event.task.workspace)];
      case "attention.updated":
        return [this.#activityChanged(event.attention.workspace)];
      default:
        return [];
    }
  }

  #chatUpdated(workspace: WorkspaceId, room: RoomId): MappedAction {
    const view = this.#view(workspace);
    return {
      channel: sessionUri(workspace),
      action: {
        type: ActionType.SessionChatUpdated,
        chat: chatUri(workspace, room),
        changes: { status: view.status, activity: view.activity, modifiedAt: this.#modifiedAt(workspace, room) },
      },
    };
  }

  #activityChanged(workspace: WorkspaceId): MappedAction {
    return {
      channel: sessionUri(workspace),
      action: { type: ActionType.SessionActivityChanged, activity: this.#view(workspace).activity },
    };
  }

  #rpcId(value: unknown): number | string | undefined {
    return typeof value === "number" || typeof value === "string" ? value : undefined;
  }

  #result(ws: ServerWebSocket<AhpSocketData>, id: number | string, result: unknown): void {
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  #error(
    ws: ServerWebSocket<AhpSocketData>,
    id: number | string | null | undefined,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    ws.send(JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    }));
  }
}
