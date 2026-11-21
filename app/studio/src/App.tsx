import { useEffect, useMemo, useRef, useState } from "react";
import type { RootState, SessionState, ChatState } from "@microsoft/agent-host-protocol";
import type { Attention, Health, Task, Workspace } from "../../../contract/index.ts";
import { ApiClient, defaultAhpUrl, defaultApiBase, wsToken } from "./api.ts";
import { AhpConnection, type AhpStatus } from "./ahp.ts";
import { usePolling } from "./ui.tsx";
import { ChatPage } from "./pages/Chat.tsx";
import { FeedPage } from "./pages/Feed.tsx";
import { AttentionPage } from "./pages/Attention.tsx";
import { TasksPage } from "./pages/Tasks.tsx";
import { SchedulesPage } from "./pages/Schedules.tsx";
import { AgentsPage } from "./pages/Agents.tsx";
import { SettingsPage } from "./pages/Settings.tsx";

type Page = "chat" | "feed" | "attention" | "tasks" | "schedules" | "agents" | "settings";

const NAV: Array<{ id: Page; label: string; hint: string }> = [
  { id: "chat", label: "Chat", hint: "Coordinator session" },
  { id: "feed", label: "Feed", hint: "Ambient results" },
  { id: "attention", label: "Needs you", hint: "Owner decisions" },
  { id: "tasks", label: "Tasks", hint: "Durable work" },
  { id: "schedules", label: "Schedules", hint: "Triggers and checks" },
  { id: "agents", label: "Agents", hint: "Identity and roles" },
  { id: "settings", label: "Settings", hint: "Health and endpoints" },
];

export interface StudioProps {
  apiBase?: string;
  ahpUrl?: string;
  initialWorkspaceId?: string;
}

export function App({ apiBase = defaultApiBase(), ahpUrl, initialWorkspaceId }: StudioProps) {
  const api = useMemo(() => new ApiClient(apiBase, wsToken()), [apiBase]);
  const sessionUrl = ahpUrl ?? defaultAhpUrl(apiBase);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string>(initialWorkspaceId ?? "");
  const [page, setPage] = useState<Page>("chat");
  const [taskFocus, setTaskFocus] = useState<Task["id"]>();
  const [epoch, setEpoch] = useState(0);
  const [bootError, setBootError] = useState<string>();
  const [health, setHealth] = useState<Health>();
  const [ahpStatus, setAhpStatus] = useState<AhpStatus>("idle");
  const [ahpDetail, setAhpDetail] = useState("");
  const [root, setRoot] = useState<RootState>();
  const [, setSession] = useState<SessionState>();
  const [chat, setChat] = useState<ChatState>();
  const [ahp, setAhp] = useState<AhpConnection>();
  const [serverSeq, setServerSeq] = useState(0);
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;

  const loadWorkspaces = async () => {
    const result = await api.workspaces();
    setWorkspaces(result.data);
    setWorkspaceId((current) => result.data.some((workspace) => workspace.id === current) ? current : result.data[0]?.id ?? "");
  };
  const workspacePolling = usePolling(loadWorkspaces, 15_000, [api]);
  const healthPolling = usePolling(async () => setHealth(await api.health()), 5000, [api]);
  const workspace = workspaces.find((entry) => entry.id === workspaceId);

  useEffect(() => {
    if (!workspaceId) {
      setAhp(undefined); setAhpStatus("idle"); setAhpDetail("select a workspace"); setChat(undefined);
      return;
    }
    let disposed = false;
    setChat(undefined); setRoot(undefined); setSession(undefined); setAhpStatus("idle");
    const connection = new AhpConnection(sessionUrl, workspaceId as Workspace["id"], {
      onStatus: (status, detail = "") => { if (!disposed) { setAhpStatus(status); setAhpDetail(detail); } },
      onRoot: (next) => { if (!disposed) setRoot(next); },
      onSession: (next) => { if (!disposed) setSession(next); },
      onChat: (next) => { if (!disposed) setChat(next); },
      onChatUpdated: () => { if (!disposed) setEpoch((value) => value + 1); },
      onServerSeq: (seq) => { if (!disposed) setServerSeq(seq); },
    });
    setAhp(connection);
    void connection.start().catch((cause: unknown) => {
      if (!disposed) { setAhpStatus("error"); setAhpDetail(String(cause)); }
    });
    return () => { disposed = true; void connection.stop(); };
  }, [sessionUrl, workspaceId]);

  const refresh = () => setEpoch((value) => value + 1);
  const openTask = (task: string) => { setTaskFocus(task as Task["id"]); setPage("tasks"); };
  const answerAttention = async (attention: Attention["id"], option: string) => {
    await api.answerAttention(attention, { text: option, option });
    refresh();
  };

  const navCount = (id: Page): string | undefined => {
    if (id === "attention" && health?.openAttention) return String(health.openAttention);
    return undefined;
  };
  const runner = health?.components.find((component) => component.kind === "runner");
  const model = runner?.detail?.match(/model=(\S+)/)?.[1] ?? "model —";

  return (
    <div className="studio-shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">⬡</span><div><strong>obot</strong><span>studio</span></div></div>
        <label className="workspace-label" htmlFor="workspace-select">Workspace</label>
        <select id="workspace-select" data-testid="workspace-select" value={workspaceId} onChange={(event) => { setWorkspaceId(event.target.value); setTaskFocus(undefined); }}>
          {workspaces.length === 0 && <option value="">Loading…</option>}
          {workspaces.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
        <nav className="main-nav" aria-label="Studio navigation">
          {NAV.map((item) => <button key={item.id} type="button" className={page === item.id ? "active" : ""} data-testid={`nav-${item.id}`} title={item.hint} onClick={() => setPage(item.id)}><span>{item.label}</span>{navCount(item.id) && <span className="nav-count">{navCount(item.id)}</span>}</button>)}
        </nav>
        <div className="sidebar-foot">
          <div className="connection-row"><span className={`status-dot status-${ahpStatus}`} /><div><strong>AHP {ahpStatus}</strong><span>seq {serverSeq || "—"}</span></div></div>
          <code>{api.base}</code>
        </div>
      </aside>
      <main className="main-pane">
        <header className="topbar">
          <div><h1>{workspace?.name ?? "obot studio"}</h1><span>{NAV.find((item) => item.id === page)?.hint}</span></div>
          <div className="topbar-status"><span className={`pill pill-${health?.status ?? "down"}`}>backend {health?.status ?? "connecting"}</span><span className="model-badge" data-testid="model-badge">{model}</span></div>
        </header>
        <div className="page-body" data-testid={`page-${page}`}>
          {(bootError ?? workspacePolling.error ?? healthPolling.error) && !workspace && <div className="fatal-state"><h2>Cannot reach obot</h2><p>{bootError ?? workspacePolling.error ?? healthPolling.error}</p><p>Start the backend and check the Management API URL.</p></div>}
          {workspace && page === "chat" && <ChatPage api={api} workspace={workspace} ahp={ahp} ahpStatus={ahpStatus} ahpDetail={ahpDetail} root={root} chat={chat} />}
          {workspace && page === "feed" && <FeedPage api={api} workspace={workspace} onOpenTask={openTask} onAnswerAttention={answerAttention} />}
          {workspace && page === "attention" && <AttentionPage api={api} workspace={workspace} onOpenTask={openTask} />}
          {workspace && page === "tasks" && <TasksPage api={api} workspace={workspace} selectedTask={taskFocus} onSelectTask={setTaskFocus} epoch={epoch} onChanged={refresh} />}
          {workspace && page === "schedules" && <SchedulesPage api={api} workspace={workspace} epoch={epoch} onChanged={refresh} />}
          {workspace && page === "agents" && <AgentsPage api={api} workspace={workspace} epoch={epoch} onChanged={refresh} />}
          {page === "settings" && <SettingsPage api={api} ahpUrl={sessionUrl} ahpStatus={ahpStatus} epoch={epoch} onWorkspaceCreated={(created) => { setWorkspaces((current) => [...current, created]); setWorkspaceId(created.id); }} />}
        </div>
      </main>
    </div>
  );
}
