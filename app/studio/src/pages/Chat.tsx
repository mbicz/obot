import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ResponsePartKind, TurnState, type ActiveTurn, type ChatState, type RootState, type Turn } from "@microsoft/agent-host-protocol";
import type { Agent, ChatMemory, ChatMessage, Presence, Room, RoomId, Workspace } from "../../../../contract/index.ts";
import { ApiFailure, type ApiClient, wsToken } from "../api.ts";
import { ahpInputId, turnError, type AhpConnection, type AhpStatus } from "../ahp.ts";
import { surfacesFrom, surfaceToMessages, type A2uiAction, type A2uiEnvelope } from "../a2ui.ts";
import { A2uiSurfaces } from "../A2ui.tsx";
import { hasSubtleCrypto, randomId } from "../ids.ts";
import { Avatar, ErrorLine, Loading, Markdown, agentName, formatTime, partSpeaker, usePolling } from "../ui.tsx";

interface PendingTurn { id: string; text: string; startedAt: string }

export function ChatPage({ api, workspace, room, rooms, ahp, ahpStatus, root, chat, stream, initialDraft, draftKey, onSeedConsumed, onOpenBot, onOpenBots, onOpenDM, onSelectRoom, onCreateRoom, onCreateAsk, onRenameRoom, onUpdateMembers }: {
  api: ApiClient;
  workspace: Workspace;
  room: Room;
  rooms: Room[];
  ahp?: AhpConnection;
  ahpStatus: AhpStatus;
  root?: RootState;
  chat?: ChatState;
  stream?: boolean;
  initialDraft?: string;
  draftKey?: number;
  onSeedConsumed?: () => void;
  onOpenBot: (agent: string) => void;
  onOpenBots: () => void;
  onOpenDM: (agent: Agent) => void;
  onSelectRoom: (room: RoomId) => void;
  onCreateRoom: (name: string, members: Agent["id"][]) => Promise<void>;
  onCreateAsk: () => Promise<void>;
  onRenameRoom: (room: RoomId, name: string) => void;
  onUpdateMembers: (members: Agent["id"][]) => Promise<void>;
}) {
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [attachment, setAttachment] = useState<{ url: string; name: string } | undefined>(undefined);
  const [uploading, setUploading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [newMembers, setNewMembers] = useState<Agent["id"][]>([]);
  const [showMembers, setShowMembers] = useState(false);
  const [memberDraft, setMemberDraft] = useState<Agent["id"][]>(room.members);
  const [pending, setPending] = useState<PendingTurn>();
  const [streamed, setStreamed] = useState<Array<{ speaker?: string; text: string }>>([]);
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
    const [page, agentPage] = await Promise.all([
      api.roomChat(room.id), api.agents(workspace.id),
    ]);
    setHistory(page.data);
    setAgents(agentPage.data);
  };
  const polling = usePolling(load, 5000, [workspace.id]);
  // Presence is derived on the server from live turns and runs, so it is polled
  // faster than history and never blocks the transcript.
  const [presence, setPresence] = useState<Presence>();
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const next = await api.presence(room.id);
        if (!cancelled) setPresence(next);
      } catch {
        if (!cancelled) setPresence(undefined);
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [api, room.id]);
  const speaking = new Set(presence?.speaking ?? []);
  const speakingNames = members.filter((agent) => speaking.has(agent.id)).map((agent) => agent.name);

  useEffect(() => {
    setHistory([]); setPending(undefined); setError(undefined); setStreamed([]);
    setMemberDraft(room.members);
    void load().catch((cause: unknown) => setError(String(cause)));
    return () => { if (ackTimer.current) clearTimeout(ackTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id, room.id]);

  // Live token deltas. The durable reply still arrives through AHP/REST; if the
  // stream is unavailable the room falls back to the typing indicator.
  useEffect(() => {
    if (stream === false || typeof EventSource === "undefined") return;
    const token = wsToken();
    const url = `${api.base}/v1/rooms/${encodeURIComponent(room.id)}/stream${token ? `?token=${encodeURIComponent(token)}` : ""}`;
    const source = new EventSource(url);
    const onDelta = (event: Event) => {
      const data = (event as MessageEvent).data;
      try {
        const parsed = JSON.parse(String(data)) as { delta?: string; speaker?: string };
        if (parsed.delta) {
          // Consecutive deltas from one speaker extend that bubble; a new speaker
          // starts its own, so a multi-agent round does not merge partials.
          setStreamed((current) => {
            const last = current[current.length - 1];
            if (last && last.speaker === parsed.speaker) {
              return [...current.slice(0, -1), { ...last, text: last.text + parsed.delta }];
            }
            return [...current, { speaker: parsed.speaker, text: parsed.delta! }];
          });
        }
      } catch {
        // A malformed frame is ignored; the durable reply is unaffected.
      }
    };
    source.addEventListener("delta", onDelta);
    return () => source.close();
  }, [api.base, room.id, stream]);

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
    setStreamed([]);
    if (room.name === "New ask") {
      const title = text.replace(/!\[[^\]]*\]\([^)\s]+\)/g, "").replace(/\s+/g, " ").trim().slice(0, 60) || "Image";
      void api.updateRoom(room.id, { name: title })
        .then((updated) => onRenameRoom(updated.id, updated.name))
        .catch(() => {});
    }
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

  /** Markdown attachment syntax keeps the ledger small; the server resolves it. */
  const outgoing = (text: string): string =>
    attachment ? `${text}\n\n![${attachment.name}](${attachment.url})`.trim() : text;

  const send = () => {
    const text = outgoing(draft);
    if (!text.trim() || sending) return;
    sendText(text);
    setAttachment(undefined);
  };
  const live = Boolean(active || pending);
  const liveAhp = Boolean(ahp && ahpStatus === "connected" && !preferRest);

  // A steering note describes a turn that was live. Once the turn settles the
  // note is history, not a status line; leaving it under an idle composer reads
  // as if the room were still busy.
  useEffect(() => {
    if (!live) setRestNote((note) => (/^(Steering|Stopping)/.test(note) ? "" : note));
  }, [live]);

  const attachImage = (file?: File) => {
    if (!file) return;
    setError(undefined);
    setUploading(true);
    const reader = new FileReader();
    reader.onload = () => {
      void api.uploadAttachment({ dataUrl: String(reader.result ?? ""), name: file.name })
        .then((stored) => setAttachment({ url: stored.url, name: file.name }))
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setUploading(false));
    };
    reader.onerror = () => {
      setUploading(false);
      setError("Could not read that image.");
    };
    reader.readAsDataURL(file);
  };

  /**
   * Steering is an interrupt plus a corrected turn. AHP gets an explicit
   * `chat/turnCancelled` followed by a `chat/turnStarted` marked as steered, so
   * the host aborts the live generation and treats the new text as a correction.
   */
  const steer = () => {
    const text = outgoing(draft.trim());
    if (!text.trim() || sending || stopping) return;
    setStreamed([]);
    if (ackTimer.current) clearTimeout(ackTimer.current);
    if (liveAhp && active) {
      const turn: PendingTurn = { id: randomId("turn_studio"), text, startedAt: new Date().toISOString() };
      setError(undefined);
      setRestNote("");
      try {
        ahp!.cancelTurn(active.id);
        ahp!.startTurn(turn.id, text, { steered: true });
        setDraft("");
        setAttachment(undefined);
        setPending(turn);
        setRestNote("Steering the live turn…");
      } catch {
        void sendRest(text, undefined, "steer");
      }
      return;
    }
    void sendRest(text, undefined, "steer");
    setAttachment(undefined);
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
  // Before the first history response the room is still loading, not empty.
  const firstLoad = polling.loading && history.length === 0 && !sending;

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
          <select
            className="room-select"
            data-testid="room-select"
            aria-label="Room"
            value={room.id}
            onChange={(event) => onSelectRoom(event.target.value as RoomId)}
          >
            <optgroup label="Asks">
              {rooms.filter((entry) => entry.kind === "dm").map((entry) => (
                <option key={entry.id} value={entry.id} data-testid="room-chip">
                  {entry.name}
                </option>
              ))}
            </optgroup>
            <optgroup label="Projects">
              {rooms.filter((entry) => entry.kind !== "dm").map((entry) => (
                <option key={entry.id} value={entry.id} data-testid="room-chip">
                  {entry.name}
                </option>
              ))}
            </optgroup>
          </select>
          <button type="button" className="room-add ask" data-testid="new-ask" aria-label="New ask" title="New ask" onClick={() => void onCreateAsk()}>Ask</button>
          <button type="button" className="room-add" data-testid="room-create-open" aria-label="New room" title="New project room" onClick={() => setShowCreate((value) => !value)}>+</button>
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
            <input value={newRoomName} aria-label="Project room name" placeholder="Project room name" data-testid="room-name" onChange={(event) => setNewRoomName(event.target.value)} />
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
          <div className="room-title">
            <h2>{room.name}</h2>
            <span className="meta-faint">{members.length} {members.length === 1 ? "bot" : "bots"} · {coordinator} leads</span>
            <span className="meta-faint" data-testid="room-presence" aria-live="polite">
              {speakingNames.length > 0 ? `${speakingNames.join(", ")} speaking` : presence?.working.length ? `${presence.working.length} working` : "quiet"}
            </span>
          </div>
          <div className="room-people">
            <details className="room-roster" data-testid="room-roster">
              <summary>
                <span className="avatar-stack">
                  {members.filter((agent) => agent.state === "active").slice(0, 5).map((agent) => (
                    <Avatar key={agent.id} name={agent.name} id={agent.id} size="sm" state={agent.state} />
                  ))}
                </span>
                <span>People</span>
              </summary>
              <div className="roster-panel">
                {members.filter((agent) => agent.state !== "archived").map((agent) => (
                  <div className="room-person-row" key={agent.id}>
                    <button type="button" className="room-person" data-testid="room-person" onClick={() => onOpenBot(agent.id)}>
                      <Avatar name={agent.name} id={agent.id} size="sm" state={agent.state} />
                      <span className="room-person-main">
                        <strong>{agent.name}</strong>
                        <span>@{agent.chat.handles[0] ?? agent.id}</span>
                        {speaking.has(agent.id) && <span className="presence-chip" data-testid="room-speaking">speaking</span>}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="room-session"
                      data-testid="room-session"
                      title={`Open ${agent.name}'s session`}
                      onClick={() => onOpenDM(agent)}
                    >
                      Session
                    </button>
                  </div>
                ))}
                <div className="roster-actions">
                  <button type="button" className="btn btn-small" data-testid="room-members-open" onClick={() => setShowMembers((value) => !value)}>Members</button>
                  <button type="button" className="btn btn-small" onClick={onOpenBots}>Bots</button>
                </div>
              </div>
            </details>
          </div>
        </div>

        <div className="chat-transcript" data-testid="chat-transcript" ref={transcriptRef}>
          {firstLoad && <Loading>Loading the room</Loading>}
          {empty && !firstLoad && (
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
          {!showRest && (active || pending) && (
            <LiveTurn
              active={active}
              awaitingAck={!active && Boolean(pending)}
              agents={agents}
              coordinator={coordinator}
              lead={room.lead}
              streamed={streamed}
              onAction={surfaceAction}
              onPin={pinSurface}
            />
          )}
          {sending && (
            <article className="message message-owner message-live" data-testid="message-sending">
              <div className="message-head"><span className="message-who">You</span><span className="message-time">sending</span></div>
              <div className="bubble"><span className="typing"><i /><i /><i /></span></div>
            </article>
          )}
        </div>

        <ErrorLine>{error ?? polling.error}</ErrorLine>
        <form className="composer" onSubmit={submit} data-testid="chat-form">
          {attachment && (
            <div className="attachment-chip" data-testid="chat-attachment">
              <span>{attachment.name}</span>
              <button type="button" aria-label="Remove attachment" onClick={() => setAttachment(undefined)}>×</button>
            </div>
          )}
          <div className="composer-row">
            <label className="attach" data-testid="chat-attach" title="Attach an image">
              {uploading ? "…" : "+"}
              <input
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                hidden
                onChange={(event) => {
                  attachImage(event.target.files?.[0]);
                  event.target.value = "";
                }}
              />
            </label>
            <textarea
              ref={inputRef}
              data-testid="chat-input"
              aria-label={live ? "Steer the live turn" : "Message the room"}
              value={draft}
              rows={1}
              placeholder={live ? "Steer the live turn…" : `Message ${coordinator} or @mention`}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (live) steer(); else send(); }
              }}
            />
            {live && (
              <button type="button" className="send stop" data-testid="chat-stop" onClick={stop} disabled={stopping} aria-label="Stop the live turn">Stop</button>
            )}
            <button type="submit" className="send" data-testid="chat-send" disabled={sending || stopping || uploading || (!draft.trim() && !attachment)} aria-label={live ? "Steer the live turn" : "Send message"}>
              {live ? "Steer" : "Send"}
            </button>
          </div>
        </form>
        {(restNote || live) && <div className="composer-hint">{restNote || "Enter to steer · Stop to cancel"}</div>}
      </div>
    </div>
  );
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
  const { text: prose, surfaces } = surfacesFrom(text);
  return (
    <article className="message message-agent" data-testid="message-agent">
      <div className="message-head">
        <Avatar name={name} id={agent ?? "coordinator"} size="sm" state={person?.state} />
        <span className="message-who">{name}</span>
        {at && <span className="message-time">{formatTime(at)}</span>}
        {memory && (memory.notes.length + memory.entries.length) > 0 && (
          <span
            className="memory-badge"
            data-testid="memory-badge"
            aria-label={`${memory.notes.length + memory.entries.length} memories`}
            title={memory.labels.join(" · ")}
          >
            ✦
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

function LiveTurn({ active, awaitingAck, agents, coordinator, lead, streamed, onAction, onPin }: {
  active?: ActiveTurn;
  awaitingAck: boolean;
  agents: Agent[];
  coordinator: string;
  lead: Agent["id"];
  streamed: Array<{ speaker?: string; text: string }>;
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
      {parts.length === 0 && streamed.map((entry, index) => (
        <AgentBubble
          key={`stream-${index}`}
          agent={entry.speaker ?? lead}
          text={entry.text}
          agents={agents}
          onAction={onAction}
          onPin={onPin}
        />
      ))}
      {parts.length === 0 && streamed.length === 0 && (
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
