import {
  ActionType,
  MessageKind,
  ResponsePartKind,
  chatReducer,
  type ActionEnvelope,
  type ActiveTurn,
  type ChatAction,
  type ChatState,
  type RootState,
  type SessionState,
  type Snapshot,
  type StateAction,
  type Turn,
} from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import type { AgentId, RoomId, WorkspaceId } from "../../../contract/index.ts";
import { randomId } from "./ids.ts";

export type AhpStatus = "idle" | "connecting" | "connected" | "closed" | "error";

export interface AhpHandlers {
  onStatus(status: AhpStatus, detail?: string): void;
  onRoot(root: RootState): void;
  onSession(session: SessionState | undefined): void;
  onChat(chat: ChatState | undefined): void;
  onChatUpdated(): void;
  onServerSeq(seq: number): void;
}

const ROOT = "ahp-root://";
const PROTOCOL = "1.1.0";

/**
 * Thin, browser-side AHP 1.1 connection over the official client.
 *
 * only `chat/turnStarted` is dispatched; every response action is host-emitted
 * and applied through the official chat reducer. The REST history is only a
 * pre-connection history fallback.
 */
export class AhpConnection {
  readonly #url: string;
  readonly #workspace: WorkspaceId;
  readonly #handlers: AhpHandlers;
  readonly #rootUri = ROOT;
  readonly #sessionUri: string;
  #chatUri: string;
  #client?: AhpClient;
  #closed = false;
  #lastSeq = 0;
  #chat?: ChatState;
  #root?: RootState;
  #session?: SessionState;
  #reconnectTimer?: ReturnType<typeof setTimeout>;
  #chatRefreshTimer?: ReturnType<typeof setTimeout>;
  #refreshInFlight = false;

  constructor(url: string, workspace: WorkspaceId, handlers: AhpHandlers) {
    this.#url = url;
    this.#workspace = workspace;
    this.#handlers = handlers;
    this.#sessionUri = `ahp-session:/${workspace}`;
    this.#chatUri = `ahp-chat:/${workspace}`;
  }

  get chat(): ChatState | undefined {
    return this.#chat;
  }

  get root(): RootState | undefined {
    return this.#root;
  }

  get session(): SessionState | undefined {
    return this.#session;
  }

  get lastSeq(): number {
    return this.#lastSeq;
  }

  async start(): Promise<void> {
    this.#closed = false;
    await this.#connect();
  }

  async stop(): Promise<void> {
    this.#closed = true;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    if (this.#chatRefreshTimer) clearTimeout(this.#chatRefreshTimer);
    const client = this.#client;
    this.#client = undefined;
    await client?.shutdown().catch(() => {});
  }

  /** Switch the subscribed chat channel to one room without reconnecting. */
  setRoom(roomId: RoomId): void {
    const uri = roomId.startsWith("room_lobby_")
      ? `ahp-chat:/${this.#workspace}`
      : `ahp-chat:/${this.#workspace}/${roomId}`;
    if (uri === this.#chatUri) return;
    const previous = this.#chatUri;
    this.#chatUri = uri;
    this.#chat = undefined;
    this.#handlers.onChat(undefined);
    const client = this.#client;
    if (!client) return;
    void client.unsubscribe(previous).catch(() => {});
    void client.subscribe(uri).then(({ result, subscription }) => {
      if (this.#closed || this.#chatUri !== uri) return;
      if (result.snapshot) {
        this.#chat = result.snapshot.state as ChatState;
        this.#handlers.onChat(this.#chat);
      }
      this.#consume(subscription);
    }).catch(() => {});
  }

  async refreshChat(): Promise<void> {
    const client = this.#client;
    if (!client || this.#refreshInFlight) return;
    this.#refreshInFlight = true;
    try {
      const { result } = await client.subscribe(this.#chatUri);
      if (!result.snapshot) return;
      this.#chat = result.snapshot.state as ChatState;
      this.#handlers.onChat(this.#chat);
    } catch {
      // A missing chat channel is not fatal; the REST history still renders.
    } finally {
      this.#refreshInFlight = false;
    }
  }

  /** Submit only the owner turn. All response lifecycle actions come from the host. */
  startTurn(turnId: string, text: string, meta?: { steered?: boolean }): void {
    if (!this.#client) throw new Error("AHP session is not connected");
    const action: ChatAction = {
      type: ActionType.ChatTurnStarted,
      turnId,
      startedAt: new Date().toISOString(),
      message: { text, origin: { kind: MessageKind.User } },
      ...(meta ? { _meta: meta } : {}),
    };
    this.#client.dispatch(this.#chatUri, action as unknown as StateAction);
  }

  /** Ask the host to abort the live turn. The host confirms with chat/turnCancelled. */
  cancelTurn(turnId: string): void {
    if (!this.#client) throw new Error("AHP session is not connected");
    const action: ChatAction = {
      type: ActionType.ChatTurnCancelled,
      turnId,
      duration: 0,
    };
    this.#client.dispatch(this.#chatUri, action as unknown as StateAction);
  }

  async #connect(): Promise<void> {
    this.#handlers.onStatus("connecting");
    try {
      const transport = await WebSocketTransport.connect(this.#url);
      if (this.#closed) {
        await transport.close();
        return;
      }
      const client = new AhpClient(transport);
      this.#client = client;
      client.connect();
      const init = await client.initialize({
        clientId: "obot-studio",
        protocolVersions: [PROTOCOL],
        initialSubscriptions: [this.#rootUri, this.#sessionUri, this.#chatUri],
      });
      this.#lastSeq = init.serverSeq;
      this.#handlers.onServerSeq(init.serverSeq);
      for (const snapshot of init.snapshots) this.#applySnapshot(snapshot);

      this.#handlers.onStatus(
        "connected",
        `${init.serverInfo?.name ?? "obot"} · AHP ${init.protocolVersion}`,
      );

      for (const uri of [this.#rootUri, this.#sessionUri, this.#chatUri]) {
        this.#consume(client.attachSubscription(uri));
      }
      void this.#watchState(client);
    } catch (error) {
      this.#handlers.onStatus("error", String(error).slice(0, 240));
      this.#scheduleReconnect();
    }
  }

  async #watchState(client: AhpClient): Promise<void> {
    try {
      for await (const state of client.stateChanges()) {
        if (this.#closed) return;
        if (state.status === "closed") {
          this.#handlers.onStatus("closed", state.reason.type);
          if (this.#client === client) this.#client = undefined;
          this.#scheduleReconnect();
          return;
        }
      }
    } catch {
      // The receive loop ended; the subscription loops will stop too.
    }
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer) return;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (!this.#closed) void this.#connect();
    }, 3000);
  }

  #applySnapshot(snapshot: Snapshot): void {
    const resource = snapshot.resource;
    if (resource === this.#rootUri) {
      this.#root = snapshot.state as RootState;
      this.#handlers.onRoot(this.#root);
      return;
    }
    if (resource === this.#sessionUri) {
      this.#session = snapshot.state as SessionState;
      this.#handlers.onSession(this.#session);
      return;
    }
    if (resource === this.#chatUri) {
      this.#chat = snapshot.state as ChatState;
      this.#handlers.onChat(this.#chat);
    }
  }

  #consume(subscription: AsyncIterable<{ type: string; params: unknown }>): void {
    void (async () => {
      try {
        for await (const event of subscription) {
          if (this.#closed) return;
          if (event.type !== "action") continue;
          this.#applyAction(event.params as ActionEnvelope);
        }
      } catch {
        // Iterators terminate when the transport closes.
      }
    })();
  }

  #applyAction(envelope: ActionEnvelope): void {
    if (typeof envelope.serverSeq === "number" && envelope.serverSeq > this.#lastSeq) {
      this.#lastSeq = envelope.serverSeq;
      this.#handlers.onServerSeq(this.#lastSeq);
    }
    const action = envelope.action;
    if (envelope.channel === this.#chatUri) {
      if (!this.#chat) return;
      this.#chat = chatReducer(this.#chat, action as ChatAction);
      this.#handlers.onChat(this.#chat);
      return;
    }
    if (envelope.channel === this.#sessionUri) {
      this.#session = reduceSession(this.#session, action);
      this.#handlers.onSession(this.#session);
      if (action.type === ActionType.SessionChatUpdated && action.chat === this.#chatUri) {
        if (this.#chatRefreshTimer) clearTimeout(this.#chatRefreshTimer);
        this.#chatRefreshTimer = setTimeout(() => {
          this.#chatRefreshTimer = undefined;
          this.#handlers.onChatUpdated();
          void this.refreshChat();
        }, 250);
      }
      return;
    }
    if (envelope.channel === this.#rootUri) {
      const next = reduceRoot(this.#root, action);
      if (next) {
        this.#root = next;
        this.#handlers.onRoot(next);
      }
    }
  }
}

/** Session actions are sparse; merge the known activity fields. */
function reduceSession(state: SessionState | undefined, action: StateAction): SessionState | undefined {
  if (!state) return state;
  switch (action.type) {
    case ActionType.SessionActivityChanged:
      return { ...state, activity: action.activity };
    case ActionType.SessionChatUpdated:
      return {
        ...state,
        activity: action.changes.activity ?? state.activity,
        status: action.changes.status ?? state.status,
      };
    case ActionType.SessionTitleChanged:
      return { ...state, title: action.title };
    default:
      return state;
  }
}

function reduceRoot(state: RootState | undefined, action: StateAction): RootState | undefined {
  if (!state) return state;
  switch (action.type) {
    case ActionType.RootAgentsChanged:
      return { ...state, agents: action.agents };
    case ActionType.RootActiveSessionsChanged:
      return { ...state, activeSessions: action.activeSessions };
    default:
      return state;
  }
}

export function turnText(turn: Turn | ActiveTurn): string {
  return turn.responseParts
    .map((part) => (part.kind === ResponsePartKind.Markdown ? part.content : ""))
    .join("");
}

export function turnError(turn: Turn | ActiveTurn): string | undefined {
  for (const part of turn.responseParts) {
    if (part.kind === ResponsePartKind.Error) return part.error.message;
  }
  return undefined;
}

/**
 * The host maps an AHP turn id to `in_ahp_<sha256(turnId).slice(0,20)>`. The same
 * id can be posted to the Management API, so an unacknowledged dispatch retried
 * over HTTP coalesces with the AHP claim instead of creating a second turn.
 */
export async function ahpInputId(turnId: string): Promise<string> {
  if (!globalThis.crypto?.subtle) return randomId("in_ahp");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(turnId));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `in_ahp_${hex.slice(0, 20)}`;
}

export function coordinatorName(root: RootState | undefined, coordinator: AgentId | undefined): string {
  if (!coordinator || !root) return coordinator ? coordinator : "Coordinator";
  const agent = root.agents.find((entry) => entry.provider === coordinator);
  return agent?.displayName ?? coordinator;
}
