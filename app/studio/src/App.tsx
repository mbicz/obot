import { useEffect, useMemo, useRef, useState } from "react";
import type { RootState, SessionState, ChatState } from "@microsoft/agent-host-protocol";
import type { Attention, Health, Task, Workspace } from "../../../contract/index.ts";
import { ApiClient, defaultAhpUrl, defaultApiBase, wsToken } from "./api.ts";
import { AhpConnection, type AhpStatus } from "./ahp.ts";
import { Icon, usePolling } from "./ui.tsx";
import { HomePage } from "./pages/Home.tsx";
import { ChatPage } from "./pages/Chat.tsx";
import { AttentionPage } from "./pages/Attention.tsx";
import { TasksPage } from "./pages/Tasks.tsx";
import { SchedulesPage } from "./pages/Schedules.tsx";
import { AgentsPage } from "./pages/Agents.tsx";
import { SettingsPage } from "./pages/Settings.tsx";

type Page = "home" | "room" | "agents" | "attention" | "tasks" | "schedules" | "settings";

const NAV: Array<{ id: Page; label: string; hint: string; icon: Parameters<typeof Icon>[0]["name"]; group: string }> = [
  { id: "home", label: "Home", hint: "Your team at a glance", icon: "home", group: "Workspace" },
  { id: "room", label: "Room", hint: "One conversation, every bot", icon: "room", group: "Workspace" },
  { id: "agents", label: "Team", hint: "People, profiles and how they work", icon: "bot", group: "Workspace" },
  { id: "attention", label: "Needs you", hint: "Owner decisions", icon: "attention", group: "Work" },
  { id: "tasks", label: "Tasks", hint: "Durable work", icon: "task", group: "Work" },
  { id: "schedules", label: "Schedules", hint: "Triggers and checks", icon: "clock", group: "Work" },
  { id: "settings", label: "Settings", hint: "Health and endpoints", icon: "settings", group: "System" },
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
  const [page, setPage] = useState<Page>("home");
  const [taskFocus, setTaskFocus] = useState<Task["id"]>();
  const [agentFocus, setAgentFocus] = useState<string>();
  const [roomPrompt, setRoomPrompt] = useState("");
  const [roomKey, setRoomKey] = useState(0);
  const [epoch, setEpoch] = useState(0);
  const [bootError, setBootError] = useState<string>();
  const [health, setHealth] = useState<Health>();
  const [ahpStatus, setAhpStatus] = useState<AhpStatus>("idle");
  const [ahpDetail, setAhpDetail] = useState("");
  const [root, setRoot] = useState<RootState>();
  const [, setSession] = useState<SessionState>();
  const [chat, setChat] = useState<ChatState>();
  const [ahp, setAhp] = useState<AhpConnection>();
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
      onServerSeq: () => {},
    });
    setAhp(connection);
    void connection.start().catch((cause: unknown) => {
      if (!disposed) { setAhpStatus("error"); setAhpDetail(String(cause)); }
    });
    return () => { disposed = true; void connection.stop(); };
  }, [sessionUrl, workspaceId]);

  const refresh = () => setEpoch((value) => value + 1);
  const openTask = (task: string) => { setTaskFocus(task as Task["id"]); setPage("tasks"); };
  const openBot = (agent: string) => { setAgentFocus(agent); setPage("agents"); };
  const openRoomWith = (handle: string) => {
    setRoomPrompt(`@${handle} `);
    setRoomKey((value) => value + 1);
    setPage("room");
  };
  const customizeBot = (agent: { chat: { handles: string[] }; id: string }) => {
    const handle = agent.chat.handles[0] ?? agent.id;
    setRoomPrompt(`@${handle} design your profile surface: a short header, an About section and a Team section. Use A2UI 1.0.`);
    setRoomKey((value) => value + 1);
    setPage("room");
  };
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
  const current = NAV.find((item) => item.id === page)!;
  const groups = [...new Set(NAV.map((item) => item.group))];

  return (
    <>
      <div className="ambient" aria-hidden="true"><i /><i /><i /></div>
      <div className="dots" aria-hidden="true" />
      <div className="studio-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <div className="brand-text"><strong>obot</strong><span>studio</span></div>
        </div>
        <div className="workspace-block">
          <label className="workspace-label" htmlFor="workspace-select">Workspace</label>
          <select id="workspace-select" data-testid="workspace-select" value={workspaceId} onChange={(event) => { setWorkspaceId(event.target.value); setTaskFocus(undefined); }}>
            {workspaces.length === 0 && <option value="">Loading…</option>}
            {workspaces.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
        </div>
        <nav className="main-nav" aria-label="Studio navigation">
          {groups.map((group) => (
            <div key={group}>
              <div className="nav-label">{group}</div>
              {NAV.filter((item) => item.group === group).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={page === item.id ? "active" : ""}
                  data-testid={`nav-${item.id}`}
                  title={item.hint}
                  onClick={() => setPage(item.id)}
                >
                  <Icon name={item.icon} className="nav-icon" />
                  <span className="nav-text">{item.label}</span>
                  {navCount(item.id) && <span className="nav-count">{navCount(item.id)}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="connection-row">
            <span className={`status-dot status-${ahpStatus}`} />
            <strong data-testid="ahp-status">{ahpStatus === "connected" ? "Live" : ahpStatus}</strong>
          </div>
        </div>
      </aside>
      <main className="main-pane">
        <header className="topbar">
          <div>
            <h1>{workspace?.name ?? "obot studio"}</h1>
            <span className="topbar-hint">{current.hint}</span>
          </div>
          <div className="topbar-status">
            <span className={`pill pill-${health?.status ?? "down"}`}>backend {health?.status ?? "connecting"}</span>
            <span className="model-badge" data-testid="model-badge">{model}</span>
          </div>
        </header>
        <div className="page-body" data-testid={`page-${page}`}>
          {(bootError ?? workspacePolling.error ?? healthPolling.error) && !workspace && (
            <div className="fatal-state">
              <h2>Cannot reach obot</h2>
              <p>{bootError ?? workspacePolling.error ?? healthPolling.error}</p>
              <p>Start the backend and check the Management API URL.</p>
            </div>
          )}
          {workspace && page === "home" && (
            <HomePage api={api} workspace={workspace} epoch={epoch} onOpenBots={() => setPage("agents")} onOpenBot={openBot} onTalkTo={openRoomWith} onOpenTask={openTask} onAnswerAttention={answerAttention} />
          )}
          {workspace && page === "room" && (
            <ChatPage api={api} workspace={workspace} ahp={ahp} ahpStatus={ahpStatus} ahpDetail={ahpDetail} root={root} chat={chat} initialDraft={roomPrompt} draftKey={roomKey} onSeedConsumed={() => setRoomPrompt("")} />
          )}
          {workspace && page === "agents" && (
            <AgentsPage api={api} workspace={workspace} epoch={epoch} focusAgent={agentFocus} onChanged={refresh} onTalkTo={openRoomWith} onCustomize={customizeBot} />
          )}
          {workspace && page === "attention" && <AttentionPage api={api} workspace={workspace} onOpenTask={openTask} />}
          {workspace && page === "tasks" && <TasksPage api={api} workspace={workspace} selectedTask={taskFocus} onSelectTask={setTaskFocus} epoch={epoch} onChanged={refresh} />}
          {workspace && page === "schedules" && <SchedulesPage api={api} workspace={workspace} epoch={epoch} onChanged={refresh} />}
          {page === "settings" && <SettingsPage api={api} ahpUrl={sessionUrl} ahpStatus={ahpStatus} epoch={epoch} onWorkspaceCreated={(created) => { setWorkspaces((current) => [...current, created]); setWorkspaceId(created.id); }} />}
        </div>
      </main>
      </div>
    </>
  );
}
