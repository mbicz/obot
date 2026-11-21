import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { ActiveTurn, ChatState, RootState, Turn } from "@microsoft/agent-host-protocol";
import type { ChatMessage, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { coordinatorName, turnError, turnText, type AhpConnection, type AhpStatus } from "../ahp.ts";
import { ErrorLine, Markdown, formatTime, shortId } from "../ui.tsx";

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
  const [pending, setPending] = useState<PendingTurn>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();
  const transcriptRef = useRef<HTMLDivElement>(null);
  const ackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const coordinator = useMemo(() => coordinatorName(root, workspace.coordinator), [root, workspace.coordinator]);
  const active = chat?.activeTurn;

  useEffect(() => {
    setHistory([]); setPending(undefined); setError(undefined);
    void api.chat(workspace.id).then((page) => setHistory(page.data)).catch((cause: unknown) => setError(String(cause)));
    return () => { if (ackTimer.current) clearTimeout(ackTimer.current); };
  }, [api, workspace.id]);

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
        <div><span className="meta-label">Coordinator</span><span className="meta-value">{coordinator}</span><span className="meta-faint">{shortId(workspace.coordinator)}</span></div>
        <div><span className={`pill pill-${ahpStatus}`} data-testid="ahp-status">AHP {ahpStatus}</span><span className="meta-faint" data-testid="ahp-detail">{ahpDetail || "no session"}</span></div>
      </div>
      <div className="chat-transcript" data-testid="chat-transcript" ref={transcriptRef}>
        {empty && <div className="chat-empty"><div className="chat-empty-mark">⬡</div><h2>Talk to your workspace coordinator</h2><p>Messages dispatch over AHP 1.1. The host owns every turn, response part, completion and error. Nothing is sent until you type.</p></div>}
        {showRest && history.map((message) => <RestMessage key={message.id} message={message} coordinator={coordinator} />)}
        {chat?.turns.map((turn) => <CompletedTurn key={turn.id} turn={turn} coordinator={coordinator} />)}
        {pending && !active && <OwnerBubble text={pending.text} at={pending.startedAt} pending />}
        {(active || pending) && <LiveTurn active={active} awaitingAck={!active && Boolean(pending)} coordinator={coordinator} />}
      </div>
      <ErrorLine>{error}</ErrorLine>
      <form className="composer" onSubmit={submit} data-testid="chat-form">
        <textarea data-testid="chat-input" value={draft} rows={1} placeholder={`Message ${coordinator}…`} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
        }} />
        <button type="submit" className="send" data-testid="chat-send" disabled={Boolean(pending || active) || !draft.trim()} aria-label="Send message">Send</button>
      </form>
      <div className="composer-hint">Enter to send · Shift+Enter for a new line · AHP dispatchAction only</div>
    </div>
  );
}

function RestMessage({ message, coordinator }: { message: ChatMessage; coordinator: string }) {
  const owner = message.from === "owner";
  return <article className={`message ${owner ? "message-owner" : "message-agent"}`} data-testid={owner ? "message-owner" : "message-agent"}><div className="message-head"><span className="message-who">{owner ? "You" : coordinator}</span><span className="message-time">{formatTime(message.at)}</span></div><div className="bubble"><Markdown text={message.text} /></div></article>;
}

function CompletedTurn({ turn, coordinator }: { turn: Turn; coordinator: string }) {
  return <div className="ahp-turn" data-testid="ahp-turn"><OwnerBubble text={turn.message.text} at={turn.startedAt} /><article className="message message-agent" data-testid="message-agent"><div className="message-head"><span className="message-who">{coordinator}</span><span className="message-time">{turn.state}</span></div><div className="bubble">{turnText(turn) ? <Markdown text={turnText(turn)} /> : <Markdown text={turnError(turn) ?? "Turn ended without a response part."} />}</div></article></div>;
}

function OwnerBubble({ text, at, pending = false }: { text: string; at?: string; pending?: boolean }) {
  return <article className="message message-owner" data-testid="message-owner"><div className="message-head"><span className="message-who">You</span><span className="message-time">{pending ? "dispatching" : formatTime(at)}</span></div><div className="bubble"><Markdown text={text} /></div></article>;
}

function LiveTurn({ active, awaitingAck, coordinator }: { active?: ActiveTurn; awaitingAck: boolean; coordinator: string }) {
  return <article className="message message-agent message-live" data-testid="message-live"><div className="message-head"><span className="message-who">{coordinator}</span><span className="message-time">{awaitingAck ? "waiting for AHP acknowledgement" : "streaming"}</span></div><div className="bubble">{active && turnText(active) ? <Markdown text={turnText(active)} /> : active && turnError(active) ? <span className="error-line">{turnError(active)}</span> : <span className="typing"><i /><i /><i /></span>}</div></article>;
}
