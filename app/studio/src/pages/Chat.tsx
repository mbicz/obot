import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ResponsePartKind, type ActiveTurn, type ChatState, type RootState, type Turn } from "@microsoft/agent-host-protocol";
import type { Agent, ChatMessage, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { turnError, type AhpConnection, type AhpStatus } from "../ahp.ts";
import { ErrorLine, Markdown, agentHandle, agentName, formatTime, partSpeaker, usePolling } from "../ui.tsx";

interface PendingTurn { id: string; text: string; startedAt: string }

export function ChatPage({ api, workspace, ahp, ahpStatus, ahpDetail, root, chat }: {
  api: ApiClient;
  workspace: Workspace;
  ahp?: AhpConnection;
  ahpStatus: AhpStatus;
  ahpDetail: string;
  root?: RootState;
  chat?: ChatState;
}) {
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [pending, setPending] = useState<PendingTurn>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();
  const transcriptRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const ackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const active = chat?.activeTurn;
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

  const send = () => {
    const text = draft.trim();
    if (!text || pending || active) return;
    if (!ahp || ahpStatus !== "connected") {
      setError("AHP dispatchAction is unavailable. Reconnect the session channel before sending; Studio does not fall back to a REST chat POST or fabricate a reply stream.");
      return;
    }
    const turn: PendingTurn = { id: `turn_studio_${crypto.randomUUID().replace(/-/g, "")}`, text, startedAt: new Date().toISOString() };
    setError(undefined);
    try {
      ahp.startTurn(turn.id, text);
      setDraft("");
      setPending(turn);
      ackTimer.current = setTimeout(() => {
        setPending(undefined);
        setError("The host did not acknowledge chat/turnStarted. This server may not support AHP dispatchAction; no REST fallback or synthetic stream was used.");
      }, 12_000);
    } catch (cause) {
      setPending(undefined);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const submit = (event: FormEvent) => { event.preventDefault(); send(); };
  const showRest = !chat;
  const empty = chat ? chat.turns.length === 0 && !active && !pending : history.length === 0 && !pending;

  return (
    <div className="chat-page">
      <div className="chat-meta" data-testid="chat-meta">
        <div>
          <span className="meta-label">Room</span>
          <span className="meta-value">{workspace.name}</span>
          <span className="meta-faint">{agents.length} bots · coordinator {coordinator}</span>
        </div>
        <div>
          <span className={`pill pill-${ahpStatus}`} data-testid="ahp-status">AHP {ahpStatus}</span>
          <span className="meta-faint" data-testid="ahp-detail">{ahpDetail || "no session"}</span>
        </div>
      </div>

      <div className="chat-transcript" data-testid="chat-transcript" ref={transcriptRef}>
        {empty && (
          <div className="chat-empty">
            <div className="chat-empty-mark">⬡</div>
            <h2>One room for the whole team</h2>
            <p>
              Mention a bot to route the turn to it: <code>@coder are you done?</code>. With no mention the
              coordinator answers. A reply may pull in a teammate, and a bot set to auto-join picks up an
              agent-to-agent thread without being named.
            </p>
          </div>
        )}
        {showRest && history.map((message) => (
          <RestMessage key={message.id} message={message} agents={agents} />
        ))}
        {chat?.turns.map((turn) => (
          <CompletedTurn key={turn.id} turn={turn} agents={agents} />
        ))}
        {pending && !active && <OwnerBubble text={pending.text} at={pending.startedAt} pending />}
        {(active || pending) && <LiveTurn active={active} awaitingAck={!active && Boolean(pending)} agents={agents} coordinator={coordinator} />}
      </div>

      <ErrorLine>{error ?? polling.error}</ErrorLine>
      <div className="mention-bar" aria-label="Mention a bot">
        {agents.filter((agent) => agent.state === "active").map((agent) => (
          <button key={agent.id} type="button" className="mention-chip" onClick={() => insertMention(agent.chat.handles[0] ?? agent.id)}>
            @{agent.chat.handles[0] ?? agent.name}
          </button>
        ))}
      </div>
      <form className="composer" onSubmit={submit} data-testid="chat-form">
        <textarea
          ref={inputRef}
          data-testid="chat-input"
          value={draft}
          rows={1}
          placeholder={`Message the room… mention @${agents[0]?.chat.handles[0] ?? "a-bot"} to route`}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
          }}
        />
        <button type="submit" className="send" data-testid="chat-send" disabled={Boolean(pending || active) || !draft.trim()} aria-label="Send message">Send</button>
      </form>
      <div className="composer-hint">Enter to send · Shift+Enter for a new line · AHP dispatchAction only</div>
    </div>
  );
}

function RestMessage({ message, agents }: { message: ChatMessage; agents: Agent[] }) {
  if (message.from === "owner") return <OwnerBubble text={message.text} at={message.at} />;
  return <AgentBubble agent={message.from} text={message.text} at={message.at} agents={agents} />;
}

function CompletedTurn({ turn, agents }: { turn: Turn; agents: Agent[] }) {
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

function AgentBubble({ agent, text, at, agents }: { agent?: string; text: string; at?: string; agents: Agent[] }) {
  const name = agent ? agentName(agents, agent) : "Coordinator";
  const handle = agent ? agentHandle(agents, agent) : "coordinator";
  return (
    <article className="message message-agent" data-testid="message-agent">
      <div className="message-head">
        <span className="bot-orb">{name.slice(0, 1).toUpperCase()}</span>
        <span className="message-who">{name}</span>
        <span className="message-time">@{handle}{at ? ` · ${formatTime(at)}` : ""}</span>
      </div>
      <div className="bubble"><Markdown text={text} /></div>
    </article>
  );
}

function LiveTurn({ active, awaitingAck, agents, coordinator }: { active?: ActiveTurn; awaitingAck: boolean; agents: Agent[]; coordinator: string }) {
  const parts = active?.responseParts.filter((part) => part.kind === ResponsePartKind.Markdown) ?? [];
  return (
    <>
      {parts.map((part) => (
        <AgentBubble key={part.id} agent={partSpeaker(part.id, agents)} text={part.content} agents={agents} />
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
