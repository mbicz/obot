import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ResponsePartKind, type ActiveTurn, type ChatState, type RootState, type Turn } from "@microsoft/agent-host-protocol";
import type { Agent, ChatMessage, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { ahpInputId, turnError, type AhpConnection, type AhpStatus } from "../ahp.ts";
import { surfacesFrom, surfaceToMessages, type A2uiAction, type A2uiEnvelope } from "../a2ui.ts";
import { A2uiSurfaces } from "../A2ui.tsx";
import { hasSubtleCrypto, randomId } from "../ids.ts";
import { Avatar, ErrorLine, Markdown, agentHandle, agentName, formatTime, partSpeaker, usePolling } from "../ui.tsx";

interface PendingTurn { id: string; text: string; startedAt: string }

export function ChatPage({ api, workspace, ahp, ahpStatus, ahpDetail, root, chat, initialDraft, draftKey, onSeedConsumed }: {
  api: ApiClient;
  workspace: Workspace;
  ahp?: AhpConnection;
  ahpStatus: AhpStatus;
  ahpDetail: string;
  root?: RootState;
  chat?: ChatState;
  initialDraft?: string;
  draftKey?: number;
  onSeedConsumed?: () => void;
}) {
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [pending, setPending] = useState<PendingTurn>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [preferRest, setPreferRest] = useState(false);
  const [restNote, setRestNote] = useState("");
  const transcriptRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const ackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const active = chat?.activeTurn;
  const activeStuck = active ? Date.now() - Date.parse(active.startedAt) > 90_000 : false;
  const coordinator = useMemo(
    () => agents.find((agent) => agent.id === workspace.coordinator)?.name
      ?? root?.agents.find((entry) => entry.provider === workspace.coordinator)?.displayName
      ?? "Coordinator",
    [agents, root, workspace.coordinator],
  );

  const load = async () => {
    const [page, agentPage] = await Promise.all([api.chat(workspace.id), api.agents(workspace.id)]);
    setHistory(page.data);
    setAgents(agentPage.data);
  };
  const polling = usePolling(load, 5000, [workspace.id]);

  useEffect(() => {
    setHistory([]); setPending(undefined); setError(undefined);
    void load().catch((cause: unknown) => setError(String(cause)));
    return () => { if (ackTimer.current) clearTimeout(ackTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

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

  /**
   * The Management API runs the same ChatService round. It is the transport when
   * AHP is unavailable, and the retry when a dispatch is not acknowledged. Passing
   * the host's derived AHP input id makes the retry coalesce with the claim instead
   * of creating a second owner turn.
   */
  const sendRest = async (text: string, id?: string) => {
    setSending(true);
    setError(undefined);
    setRestNote("");
    try {
      const inputId = id ?? randomId("in_studio");
      await api.sendChat(workspace.id, inputId, text, "web");
      setDraft("");
      setPreferRest(true);
      setRestNote("Sent over the Management API.");
      await load();
    } catch (cause) {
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

  /**
   * An A2UI `Button` event returns to the room as an addressed turn. The host
   * stays the only writer; a surface action is a normal chat command, not a
   * side channel into the ledger.
   */
  const surfaceAction = (action: A2uiAction) => {
    const target = agents.find((agent) => agent.id === workspace.coordinator)?.chat.handles[0] ?? "coordinator";
    const context = action.context && Object.keys(action.context).length > 0 ? ` ${JSON.stringify(action.context)}` : "";
    sendText(`@${target} ${action.name}${context}`);
  };

  const submit = (event: FormEvent) => { event.preventDefault(); send(); };
  const showRest = preferRest || !chat;
  const busy = !preferRest && ahpStatus === "connected" && Boolean(pending) && !activeStuck;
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
    <div className="chat-page">
      <div className="chat-meta" data-testid="chat-meta">
        <div>
          <span className="meta-label">The room</span>
          <span className="meta-value">{workspace.name}</span>
        </div>
        <div className="room-people">
          <div className="avatar-stack">
            {agents.filter((agent) => agent.state === "active").slice(0, 6).map((agent) => (
              <Avatar key={agent.id} name={agent.name} id={agent.id} size="sm" state={agent.state} />
            ))}
          </div>
          <span className="meta-faint">{agents.length} people · {coordinator} leads</span>
          <span className={`pill pill-${ahpStatus}`} title={ahpDetail || "session channel"} data-testid="ahp-status">
            {ahpStatus === "connected" ? "Live" : ahpStatus}
          </span>
        </div>
      </div>

      <div className="chat-transcript" data-testid="chat-transcript" ref={transcriptRef}>
        {empty && (
          <div className="chat-empty">
            <div className="chat-empty-mark">⬡</div>
            <h2>Say something to the team</h2>
            <p>
              Mention someone with <code>@</code>, or just talk to {coordinator}. Replies stay in this room so
              everyone can follow the thread.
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
        {agents.filter((agent) => agent.state === "active").map((agent) => (
          <button key={agent.id} type="button" className="mention-chip" onClick={() => insertMention(agent.chat.handles[0] ?? agent.id)}>
            <Avatar name={agent.name} id={agent.id} size="sm" state={agent.state} />
            <span>{agent.name}</span>
          </button>
        ))}
      </div>
      <form className="composer" onSubmit={submit} data-testid="chat-form">
        <textarea
          ref={inputRef}
          data-testid="chat-input"
          value={draft}
          rows={1}
          placeholder={`Message ${coordinator} or @mention someone`}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
          }}
        />
        <button type="submit" className="send" data-testid="chat-send" disabled={sending || busy || !draft.trim()} aria-label="Send message">Send</button>
      </form>
      <div className="composer-hint">
        {restNote || (activeStuck
          ? "The last turn is taking a while; your next message will queue."
          : "Enter to send · Shift+Enter for a new line")}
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
  return <AgentBubble agent={message.from} text={message.text} at={message.at} agents={agents} onAction={onAction} onPin={onPin} />;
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
        />
      ))}
      {parts.length === 0 && <ErrorLine>{turnError(turn) ?? "Turn ended without a response part."}</ErrorLine>}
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

function AgentBubble({ agent, text, at, agents, onAction, onPin }: {
  agent?: string;
  text: string;
  at?: string;
  agents: Agent[];
  onAction?: (action: A2uiAction) => void;
  onPin?: (agent: string, messages: A2uiEnvelope[]) => void;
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
        <AgentBubble key={part.id} agent={partSpeaker(part.id, agents)} text={part.content} agents={agents} onAction={onAction} onPin={onPin} />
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
