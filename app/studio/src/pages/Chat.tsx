import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ResponsePartKind, TurnState, type ActiveTurn, type ChatState, type RootState, type Turn } from "@microsoft/agent-host-protocol";
import type { Agent, ChatMemory, ChatMessage, Room, RoomId, Workspace } from "../../../../contract/index.ts";
import { ApiFailure, type ApiClient, type TriggerWithNext } from "../api.ts";
import { ahpInputId, turnError, type AhpConnection, type AhpStatus } from "../ahp.ts";
import { surfacesFrom, surfaceToMessages, type A2uiAction, type A2uiEnvelope } from "../a2ui.ts";
import { A2uiSurfaces } from "../A2ui.tsx";
import { hasSubtleCrypto, randomId } from "../ids.ts";
import { Avatar, ErrorLine, Markdown, agentHandle, agentName, formatTime, partSpeaker, presenceLabel, usePolling } from "../ui.tsx";

interface PendingTurn { id: string; text: string; startedAt: string }

export function ChatPage({ api, workspace, room, rooms, ahp, ahpStatus, ahpDetail, root, chat, initialDraft, draftKey, onSeedConsumed, onOpenBot, onOpenBots, onSelectRoom, onCreateRoom, onUpdateMembers }: {
  api: ApiClient;
  workspace: Workspace;
  room: Room;
  rooms: Room[];
  ahp?: AhpConnection;
  ahpStatus: AhpStatus;
  ahpDetail: string;
  root?: RootState;
  chat?: ChatState;
  initialDraft?: string;
  draftKey?: number;
  onSeedConsumed?: () => void;
  onOpenBot: (agent: string) => void;
  onOpenBots: () => void;
  onSelectRoom: (room: RoomId) => void;
  onCreateRoom: (name: string, members: Agent["id"][]) => Promise<void>;
  onUpdateMembers: (members: Agent["id"][]) => Promise<void>;
}) {
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [triggers, setTriggers] = useState<TriggerWithNext[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [newMembers, setNewMembers] = useState<Agent["id"][]>([]);
  const [showMembers, setShowMembers] = useState(false);
  const [memberDraft, setMemberDraft] = useState<Agent["id"][]>(room.members);
  const [pending, setPending] = useState<PendingTurn>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [preferRest, setPreferRest] = useState(false);
  const [restNote, setRestNote] = useState("");
  const transcriptRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const ackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const active = chat?.activeTurn;
  const activeStuck = active ? Date.now() - Date.parse(active.startedAt) > 90_000 : false;
  const members = agents.filter((agent) => room.members.includes(agent.id));
  const coordinator = useMemo(
    () => members.find((agent) => agent.id === room.lead)?.name
      ?? agentName(agents, room.lead)
      ?? root?.agents.find((entry) => entry.provider === room.lead)?.displayName
      ?? "Coordinator",
    [agents, members, root, room.lead],
  );

  const load = async () => {
    const [page, agentPage, triggerPage] = await Promise.all([
      api.roomChat(room.id), api.agents(workspace.id), api.triggers(workspace.id),
    ]);
    setHistory(page.data);
    setAgents(agentPage.data);
    setTriggers(triggerPage.data);
  };
  const polling = usePolling(load, 5000, [workspace.id]);

  useEffect(() => {
    setHistory([]); setPending(undefined); setError(undefined);
    setMemberDraft(room.members);
    void load().catch((cause: unknown) => setError(String(cause)));
    return () => { if (ackTimer.current) clearTimeout(ackTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id, room.id]);

  useEffect(() => {
    if (!pending || !chat) return;
    const acknowledged = chat.activeTurn?.id === pending.id || chat.turns.some((turn) => turn.id === pending.id);
    if (acknowledged) {
      if (ackTimer.current) clearTimeout(ackTimer.current);
      setPending(undefined);
    }
  }, [chat, pending]);

  useEffect(() => {
    const node = transcriptRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [history, chat, pending]);

  const insertMention = (handle: string) => {
    const token = `@${handle} `;
    const input = inputRef.current;
    if (!input) { setDraft((value) => value + token); return; }
    const start = input.selectionStart ?? draft.length;
    const end = input.selectionEnd ?? draft.length;
    const next = `${draft.slice(0, start)}${token}${draft.slice(end)}`;
    setDraft(next);
    requestAnimationFrame(() => {
      input.focus();
      const at = start + token.length;
      input.setSelectionRange(at, at);
    });
  };

  const insertCommand = (command: string) => {
    setDraft(command);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      const at = command.length;
      inputRef.current?.setSelectionRange(at, at);
    });
  };

  /**
   * The Management API runs the same ChatService round. It is the transport when
   * AHP is unavailable, and the retry when a dispatch is not acknowledged. Passing
   * the host's derived AHP input id makes the retry coalesce with the claim instead
   * of creating a second owner turn.
   */
  const sendRest = async (text: string, id?: string, delivery?: "steer" | "interrupt") => {
    setSending(true);
    setError(undefined);
    setRestNote("");
    // Clear before the request resolves: the POST returns only after the model
    // has answered, so clearing afterwards would keep the sent text in the box.
    setDraft("");
    try {
      const inputId = id ?? randomId("in_studio");
      await api.sendRoomChat(room.id, inputId, text, "web", delivery);
      setPreferRest(true);
      setRestNote(delivery === "steer" ? "Steered over the Management API." : "Sent over the Management API.");
      await load();
    } catch (cause) {
      if (cause instanceof ApiFailure && cause.code === "cancelled") {
        setRestNote("Turn stopped.");
        return;
      }
      // Restore the failed text unless the owner has already typed something else.
      setDraft((current) => (current.trim() ? current : text));
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSending(false);
    }
  };

  const sendText = (input: string) => {
    const text = input.trim();
    if (!text || sending) return;
    const useAhp = Boolean(ahp && ahpStatus === "connected" && !preferRest && !pending && (!active || activeStuck) && hasSubtleCrypto());
    if (!useAhp) {
      void sendRest(text);
      return;
    }
    const turn: PendingTurn = { id: randomId("turn_studio"), text, startedAt: new Date().toISOString() };
    setError(undefined);
    setRestNote("");
    try {
      ahp!.startTurn(turn.id, text);
      setDraft("");
      setPending(turn);
      ackTimer.current = setTimeout(() => {
        void (async () => {
          const inputId = await ahpInputId(turn.id);
          setPending(undefined);
          setRestNote("AHP did not acknowledge; retrying over the Management API.");
          await sendRest(turn.text, inputId);
        })();
      }, 8000);
    } catch {
      setPending(undefined);
      void sendRest(text);
    }
  };

  const send = () => sendText(draft);
  const live = Boolean(active || pending);
  const liveAhp = Boolean(ahp && ahpStatus === "connected" && !preferRest);

  /**
   * Steering is an interrupt plus a corrected turn. AHP gets an explicit
   * `chat/turnCancelled` followed by a `chat/turnStarted` marked as steered, so
   * the host aborts the live generation and treats the new text as a correction.
   */
  const steer = () => {
    const text = draft.trim();
    if (!text || sending || stopping) return;
    if (ackTimer.current) clearTimeout(ackTimer.current);
    if (liveAhp && active) {
      const turn: PendingTurn = { id: randomId("turn_studio"), text, startedAt: new Date().toISOString() };
      setError(undefined);
      setRestNote("");
      try {
        ahp!.cancelTurn(active.id);
        ahp!.startTurn(turn.id, text, { steered: true });
        setDraft("");
        setPending(turn);
        setRestNote("Steering the live turn…");
      } catch {
        void sendRest(text, undefined, "steer");
      }
      return;
    }
    void sendRest(text, undefined, "steer");
  };

  const stop = () => {
    if (stopping) return;
    setStopping(true);
    setError(undefined);
    if (ackTimer.current) clearTimeout(ackTimer.current);
    setPending(undefined);
    if (liveAhp && active) {
      try {
        ahp!.cancelTurn(active.id);
        setRestNote("Stopping the live turn…");
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setStopping(false);
      }
      return;
    }
    void api.interruptRoomChat(room.id)
      .then((result) => setRestNote(result.status === "stopped" ? "Turn stopped." : "Nothing was running."))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setStopping(false));
  };

  /**
   * An A2UI `Button` event returns to the room as an addressed turn. The host
   * stays the only writer; a surface action is a normal chat command, not a
   * side channel into the ledger.
   */
  const surfaceAction = (action: A2uiAction) => {
    const target = members.find((agent) => agent.id === room.lead)?.chat.handles[0] ?? "coordinator";
    const context = action.context && Object.keys(action.context).length > 0 ? ` ${JSON.stringify(action.context)}` : "";
    sendText(`@${target} ${action.name}${context}`);
  };

  const submit = (event: FormEvent) => { event.preventDefault(); if (live) steer(); else send(); };
  const showRest = preferRest || !chat;
  const empty = showRest ? history.length === 0 && !sending : chat!.turns.length === 0 && !active && !pending;

  const pinSurface = async (agent: string, messages: A2uiEnvelope[]) => {
    setError(undefined);
    try {
      await api.putAgentSurface(agent as Agent["id"], messages);
      setRestNote("Pinned to that profile.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => {
    if (!initialDraft) return;
    setDraft(initialDraft);
    onSeedConsumed?.();
    // The seed is consumed once per key; the parent clears it afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDraft, draftKey]);

  return (
    <div className="room-page">
      <div className="room-main">
        <div className="room-switcher" data-testid="room-switcher">
          {rooms.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={`room-chip${entry.id === room.id ? " active" : ""}`}
              data-testid="room-chip"
              onClick={() => onSelectRoom(entry.id)}
            >
              {entry.kind === "dm" ? "DM · " : ""}{entry.name}
            </button>
          ))}
          <button type="button" className="room-chip add" data-testid="room-create-open" onClick={() => setShowCreate((value) => !value)}>+ Room</button>
        </div>

        {showCreate && (
          <form className="room-create" data-testid="room-create" onSubmit={(event) => {
            event.preventDefault();
            if (!newRoomName.trim() || newMembers.length === 0) return;
            void onCreateRoom(newRoomName.trim(), newMembers).then(() => {
              setShowCreate(false);
              setNewRoomName("");
              setNewMembers([]);
            }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
          }}>
            <input value={newRoomName} placeholder="Project room name" data-testid="room-name" onChange={(event) => setNewRoomName(event.target.value)} />
            <div className="member-list">
              {agents.filter((agent) => agent.state !== "archived").map((agent) => (
                <label key={agent.id} className="member-check">
                  <input type="checkbox" checked={newMembers.includes(agent.id)} onChange={(event) => setNewMembers((current) => event.target.checked ? [...current, agent.id] : current.filter((id) => id !== agent.id))} />
                  {agent.name}
                </label>
              ))}
            </div>
            <button type="submit" className="btn btn-primary" data-testid="room-create-submit" disabled={!newRoomName.trim() || newMembers.length === 0}>Create room</button>
          </form>
        )}

        {showMembers && (
          <div className="room-members-panel" data-testid="room-members">
            <div className="member-list">
              {agents.filter((agent) => agent.state !== "archived").map((agent) => (
                <label key={agent.id} className="member-check">
                  <input type="checkbox" checked={memberDraft.includes(agent.id)} onChange={(event) => setMemberDraft((current) => event.target.checked ? [...current, agent.id] : current.filter((id) => id !== agent.id))} />
                  {agent.name}
                </label>
              ))}
            </div>
            <div className="form-row">
              <button type="button" className="btn btn-primary" onClick={() => void onUpdateMembers(memberDraft).then(() => setShowMembers(false))}>Save members</button>
              <button type="button" className="btn btn-small" onClick={() => setShowMembers(false)}>Close</button>
            </div>
          </div>
        )}

        <div className="room-header" data-testid="chat-meta">
          <div>
            <span className="meta-label">{room.kind === "dm" ? "Direct message" : "Room"}</span>
            <span className="meta-value">{room.name}</span>
            <span className="meta-faint">{workspace.name}</span>
          </div>
          <div className="room-people">
            <div className="avatar-stack">
              {members.filter((agent) => agent.state === "active").slice(0, 6).map((agent) => (
                <Avatar key={agent.id} name={agent.name} id={agent.id} size="sm" state={agent.state} />
              ))}
            </div>
            <span className="meta-faint">{members.length} {members.length === 1 ? "bot" : "bots"} · {coordinator} leads</span>
            <button type="button" className="btn btn-small" data-testid="room-members-open" onClick={() => setShowMembers((value) => !value)}>Members</button>
            <span className={`pill pill-${ahpStatus}`} title={ahpDetail || "session channel"} data-testid="ahp-status">
              {ahpStatus === "connected" ? "Live" : ahpStatus}
            </span>
          </div>
        </div>

        <div className="chat-transcript" data-testid="chat-transcript" ref={transcriptRef}>
          {empty && (
            <div className="chat-empty">
              <div className="chat-empty-mark">⬡</div>
              <h2>{room.kind === "dm" ? `Direct message with ${coordinator}` : "Say something to the room"}</h2>
              <p>
                {room.kind === "dm"
                  ? "Only the two of you are here. This is a private thread with that bot."
                  : <>Everyone in this room can see the thread. Mention a bot with <code>@</code>, or just talk to {coordinator}.</>}
              </p>
            </div>
          )}
          {showRest && history.map((message) => (
            <RestMessage key={message.id} message={message} agents={agents} onAction={surfaceAction} onPin={pinSurface} />
          ))}
          {!showRest && chat?.turns.map((turn) => (
            <CompletedTurn key={turn.id} turn={turn} agents={agents} onAction={surfaceAction} onPin={pinSurface} />
          ))}
          {!showRest && pending && !active && <OwnerBubble text={pending.text} at={pending.startedAt} pending />}
          {!showRest && (active || pending) && <LiveTurn active={active} awaitingAck={!active && Boolean(pending)} agents={agents} coordinator={coordinator} onAction={surfaceAction} onPin={pinSurface} />}
          {sending && (
            <article className="message message-owner message-live" data-testid="message-sending">
              <div className="message-head"><span className="message-who">You</span><span className="message-time">sending</span></div>
              <div className="bubble"><span className="typing"><i /><i /><i /></span></div>
            </article>
          )}
        </div>

        <ErrorLine>{error ?? polling.error}</ErrorLine>
        <div className="mention-bar" aria-label="Mention someone">
          {members.filter((agent) => agent.state === "active").map((agent) => (
            <button key={agent.id} type="button" className="mention-chip" onClick={() => insertMention(agent.chat.handles[0] ?? agent.id)}>
              <Avatar name={agent.name} id={agent.id} size="sm" state={agent.state} />
              <span>{agent.name}</span>
            </button>
          ))}
        </div>
        <div className="composer-commands" data-testid="composer-commands">
          <button type="button" className="mention-chip" onClick={() => insertCommand("remember ")}>Remember</button>
          <button type="button" className="mention-chip" onClick={() => insertCommand("forget ")}>Forget</button>
          <button type="button" className="mention-chip" onClick={() => insertCommand("dream")}>Dream</button>
          <button type="button" className="mention-chip" onClick={() => insertCommand("wake @")}>Wake</button>
          <button type="button" className="mention-chip" onClick={() => insertCommand("watch @")}>Watch</button>
        </div>
        <form className="composer" onSubmit={submit} data-testid="chat-form">
          <textarea
            ref={inputRef}
            data-testid="chat-input"
            value={draft}
            rows={1}
            placeholder={live ? "Steer the live turn…" : `Message ${coordinator}, @mention someone, or say “remember …”`}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (live) steer(); else send(); }
            }}
          />
          {live && (
            <button type="button" className="send stop" data-testid="chat-stop" onClick={stop} disabled={stopping} aria-label="Stop the live turn">Stop</button>
          )}
          <button type="submit" className="send" data-testid="chat-send" disabled={sending || stopping || !draft.trim()} aria-label={live ? "Steer the live turn" : "Send message"}>
            {live ? "Steer" : "Send"}
          </button>
        </form>
        <div className="composer-hint">
          {restNote || (live
            ? "Enter to steer · Stop to cancel the live turn"
            : activeStuck
              ? "The last turn is taking a while; your next message will queue."
              : "Enter to send · Shift+Enter for a new line · “remember …” pins a fact")}
        </div>
      </div>

      <aside className="room-rail" data-testid="room-roster">
        <div className="rail-head">
          <h3>In this room</h3>
          <button type="button" className="rail-add" aria-label="Add a bot" onClick={() => setShowMembers(true)}>+</button>
        </div>
        <div className="rail-people">
          {members.filter((agent) => agent.state !== "archived").map((agent) => (
            <button key={agent.id} type="button" className="room-person" data-testid="room-person" onClick={() => onOpenBot(agent.id)}>
              <Avatar name={agent.name} id={agent.id} size="sm" state={agent.state} />
              <span className="room-person-main">
                <strong>{agent.name}</strong>
                <span>{presenceLabel(agent.state)} · @{agent.chat.handles[0] ?? agent.id}</span>
                <span className="room-person-wake">{wakeLabel(agent, triggers)}</span>
              </span>
            </button>
          ))}
        </div>
        <button type="button" className="btn btn-small rail-manage" onClick={onOpenBots}>Manage bots</button>
      </aside>
    </div>
  );
}

/** Plain-language summary of what wakes a bot, for the room rail. */
function wakeLabel(agent: Agent, triggers: TriggerWithNext[]): string {
  const rules = agent.subscriptions.filter((subscription) => subscription.enabled);
  const schedules = triggers.filter((trigger) =>
    trigger.enabled && trigger.kind === "schedule" && trigger.action.kind === "task" && trigger.action.agent === agent.id);
  const channels = new Set<string>();
  if (schedules.length) channels.add("time");
  for (const rule of rules) {
    const kind = rule.kinds?.[0]?.split(".")[0];
    channels.add(kind === "github" || kind === "slack" || kind === "linear" ? kind : "events");
  }
  if (channels.size === 0) return "Direct messages only";
  return `Wakes on ${[...channels].join(" · ")}`;
}

function RestMessage({ message, agents, onAction, onPin }: {
  message: ChatMessage;
  agents: Agent[];
  onAction?: (action: A2uiAction) => void;
  onPin?: (agent: string, messages: A2uiEnvelope[]) => void;
}) {
  if (message.from === "owner") return <OwnerBubble text={message.text} at={message.at} />;
  return <AgentBubble agent={message.from} text={message.text} at={message.at} agents={agents} onAction={onAction} onPin={onPin} memory={message.memory} />;
}

function CompletedTurn({ turn, agents, onAction, onPin }: {
  turn: Turn;
  agents: Agent[];
  onAction?: (action: A2uiAction) => void;
  onPin?: (agent: string, messages: A2uiEnvelope[]) => void;
}) {
  const parts = turn.responseParts.filter((part) => part.kind === ResponsePartKind.Markdown);
  return (
    <div className="ahp-turn" data-testid="ahp-turn">
      <OwnerBubble text={turn.message.text} at={turn.startedAt} />
      {parts.map((part) => (
        <AgentBubble
          key={part.id}
          agent={partSpeaker(part.id, agents)}
          text={part.content}
          at={turn.startedAt}
          agents={agents}
          onAction={onAction}
          onPin={onPin}
          memory={(part as { _meta?: { memory?: ChatMemory } })._meta?.memory}
        />
      ))}
      {parts.length === 0 && (turn.state === TurnState.Cancelled
        ? <div className="turn-cancelled" data-testid="turn-cancelled">Interrupted by you</div>
        : <ErrorLine>{turnError(turn) ?? "Turn ended without a response part."}</ErrorLine>)}
    </div>
  );
}

function OwnerBubble({ text, at, pending = false }: { text: string; at?: string; pending?: boolean }) {
  return (
    <article className="message message-owner" data-testid="message-owner">
      <div className="message-head"><span className="message-who">You</span><span className="message-time">{pending ? "dispatching" : formatTime(at)}</span></div>
      <div className="bubble"><Markdown text={text} /></div>
    </article>
  );
}

function AgentBubble({ agent, text, at, agents, onAction, onPin, memory }: {
  agent?: string;
  text: string;
  at?: string;
  agents: Agent[];
  onAction?: (action: A2uiAction) => void;
  onPin?: (agent: string, messages: A2uiEnvelope[]) => void;
  memory?: ChatMemory;
}) {
  const person = agent ? agents.find((entry) => entry.id === agent) : undefined;
  const name = agent ? agentName(agents, agent) : "Coordinator";
  const handle = agent ? agentHandle(agents, agent) : "coordinator";
  const { text: prose, surfaces } = surfacesFrom(text);
  return (
    <article className="message message-agent" data-testid="message-agent">
      <div className="message-head">
        <Avatar name={name} id={agent ?? "coordinator"} size="sm" state={person?.state} />
        <span className="message-who">{name}</span>
        <span className="message-time">@{handle}{at ? ` · ${formatTime(at)}` : ""}</span>
        {memory && (memory.notes.length + memory.entries.length) > 0 && (
          <span
            className="memory-badge"
            data-testid="memory-badge"
            title={memory.labels.join(" · ")}
          >
            {memory.notes.length + memory.entries.length} memories
          </span>
        )}
      </div>
      <div className="bubble">
        {prose ? <Markdown text={prose} /> : null}
        <A2uiSurfaces surfaces={surfaces} onAction={onAction} />
        {surfaces.length > 0 && agent && onPin && (
          <button type="button" className="surface-pin" onClick={() => onPin(agent, surfaces.flatMap(surfaceToMessages))}>
            Pin to {name}'s profile
          </button>
        )}
      </div>
    </article>
  );
}

function LiveTurn({ active, awaitingAck, agents, coordinator, onAction, onPin }: {
  active?: ActiveTurn;
  awaitingAck: boolean;
  agents: Agent[];
  coordinator: string;
  onAction?: (action: A2uiAction) => void;
  onPin?: (agent: string, messages: A2uiEnvelope[]) => void;
}) {
  const parts = active?.responseParts.filter((part) => part.kind === ResponsePartKind.Markdown) ?? [];
  return (
    <>
      {parts.map((part) => (
        <AgentBubble
          key={part.id}
          agent={partSpeaker(part.id, agents)}
          text={part.content}
          agents={agents}
          onAction={onAction}
          onPin={onPin}
          memory={(part as { _meta?: { memory?: ChatMemory } })._meta?.memory}
        />
      ))}
      {parts.length === 0 && (
        <article className="message message-agent message-live" data-testid="message-live">
          <div className="message-head"><span className="message-who">{coordinator}</span><span className="message-time">{awaitingAck ? "waiting for AHP acknowledgement" : "working"}</span></div>
          <div className="bubble">
            {active && turnError(active) ? <span className="error-line">{turnError(active)}</span> : <span className="typing"><i /><i /><i /></span>}
          </div>
        </article>
      )}
    </>
  );
}
