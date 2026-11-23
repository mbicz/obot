import { useEffect, useMemo, useRef, useState } from "react";
import type { RootState, SessionState, ChatState } from "@microsoft/agent-host-protocol";
import type { Agent, Health, Room, RoomId, Task, Workspace } from "../../../contract/index.ts";
import { ApiClient, defaultAhpUrl, defaultApiBase, wsToken } from "./api.ts";
import { AhpConnection, type AhpStatus } from "./ahp.ts";
import { Icon, usePolling } from "./ui.tsx";
import { ChatPage } from "./pages/Chat.tsx";
import { AttentionPage } from "./pages/Attention.tsx";
import { TasksPage } from "./pages/Tasks.tsx";
import { SchedulesPage } from "./pages/Schedules.tsx";
import { AgentsPage } from "./pages/Agents.tsx";
import { MemoryPage } from "./pages/Memory.tsx";
import { FeedPage } from "./pages/Feed.tsx";
import { WelcomePage } from "./pages/Welcome.tsx";
import { SettingsPage } from "./pages/Settings.tsx";

type Page = "room" | "agents" | "memory" | "activity" | "attention" | "tasks" | "schedules" | "settings";

const NAV: Array<{ id: Page; label: string; hint: string; icon: Parameters<typeof Icon>[0]["name"] }> = [
  { id: "room", label: "Room", hint: "One conversation, every bot", icon: "room" },
  { id: "agents", label: "Bots", hint: "People, profiles and what wakes them", icon: "bot" },
  { id: "memory", label: "Memory", hint: "Facts, citations and the dream cycle", icon: "memory" },
  { id: "activity", label: "Activity", hint: "Typed results from your agents", icon: "activity" },
  { id: "attention", label: "Needs you", hint: "Owner decisions", icon: "attention" },
  { id: "tasks", label: "Tasks", hint: "Durable work and loops", icon: "task" },
  { id: "schedules", label: "Schedules", hint: "Time-based wakes and checks", icon: "clock" },
  { id: "settings", label: "Settings", hint: "Health and endpoints", icon: "settings" },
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
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);
  const [workspaceId, setWorkspaceId] = useState<string>(initialWorkspaceId ?? "");
  const [page, setPage] = useState<Page>("room");
  const [taskFocus, setTaskFocus] = useState<Task["id"]>();
  const [agentFocus, setAgentFocus] = useState<string>();
  const [rooms, setRooms] = useState<Room[]>([]);
  const [roomId, setRoomId] = useState<RoomId | "">("");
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
    setWorkspacesLoaded(true);
    setWorkspaceId((current) => result.data.some((workspace) => workspace.id === current) ? current : result.data[0]?.id ?? "");
  };
  const workspacePolling = usePolling(loadWorkspaces, 15_000, [api]);
  const healthPolling = usePolling(async () => setHealth(await api.health()), 5000, [api]);
  const workspace = workspaces.find((entry) => entry.id === workspaceId);
  const selectedRoom = rooms.find((room) => room.id === roomId);

  const loadRooms = async (ws: string) => {
    if (!ws) { setRooms([]); setRoomId(""); return; }
    const page = await api.rooms(ws as Workspace["id"]);
    setRooms(page.data);
    setRoomId((current) => page.data.some((room) => room.id === current)
      ? current
      : (page.data.find((room) => room.name === "Lobby") ?? page.data[0])?.id ?? "");
  };
  useEffect(() => {
    void loadRooms(workspaceId).catch((cause: unknown) => setBootError(String(cause)));
  }, [workspaceId]);

  useEffect(() => {
    if (ahp && roomId) ahp.setRoom(roomId);
  }, [ahp, roomId]);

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

  const refresh = () => { setEpoch((value) => value + 1); void loadRooms(workspaceId); };
  const openTask = (task: string) => { setTaskFocus(task as Task["id"]); setPage("tasks"); };
  const openBot = (agent: string) => { setAgentFocus(agent); setPage("agents"); };
  const selectRoom = (room: RoomId) => { setRoomId(room); setPage("room"); };

  /** Open a DM with one bot, reusing the existing DM room when there is one. */
  const openDM = async (agent: Agent) => {
    const existing = rooms.find((room) => room.kind === "dm" && room.members.includes(agent.id));
    if (existing) { selectRoom(existing.id); return; }
    const created = await api.createRoom({
      workspace: workspaceId as Workspace["id"],
      kind: "dm",
      name: agent.name,
      lead: agent.id,
      members: [agent.id],
    });
    setRooms((current) => [...current, created]);
    selectRoom(created.id);
  };

  const createRoom = async (name: string, members: Agent["id"][]) => {
    const created = await api.createRoom({
      workspace: workspaceId as Workspace["id"],
      name,
      kind: "room",
      members,
    });
    setRooms((current) => [...current, created]);
    selectRoom(created.id);
  };

  const updateRoomMembers = async (room: Room, members: Agent["id"][]) => {
    const updated = await api.updateRoom(room.id, { members });
    setRooms((current) => current.map((entry) => entry.id === updated.id ? updated : entry));
  };

  const customizeBot = async (agent: Agent) => {
    await openDM(agent);
    const handle = agent.chat.handles[0] ?? agent.id;
    setRoomPrompt(`@${handle} design your profile surface: a short header, an About section and a Team section. Use A2UI 1.0.`);
    setRoomKey((value) => value + 1);
  };

  const navCount = (id: Page): string | undefined => {
    if (id === "attention" && health?.openAttention) return String(health.openAttention);
    return undefined;
  };
  const runner = health?.components.find((component) => component.kind === "runner");
  const model = runner?.detail?.match(/model=(\S+)/)?.[1] ?? "model —";
  const current = NAV.find((item) => item.id === page)!;

  if (workspacesLoaded && workspaces.length === 0 && !bootError) {
    return (
      <WelcomePage
        api={api}
        onReady={(created) => {
          setWorkspaces([created]);
          setWorkspaceId(created.id);
          setPage("room");
        }}
      />
    );
  }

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
          {NAV.map((item) => (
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
              <p>Start the backend and check the Management API URL. If the API requires a token, open Settings → Security and paste it.</p>
            </div>
          )}
          {workspace && page === "room" && selectedRoom && (
            <ChatPage
              api={api}
              workspace={workspace}
              room={selectedRoom}
              rooms={rooms}
              ahp={ahp}
              ahpStatus={ahpStatus}
              ahpDetail={ahpDetail}
              root={root}
              chat={chat}
              initialDraft={roomPrompt}
              draftKey={roomKey}
              onSeedConsumed={() => setRoomPrompt("")}
              onOpenBot={openBot}
              onOpenBots={() => setPage("agents")}
              onSelectRoom={selectRoom}
              onCreateRoom={createRoom}
              onUpdateMembers={(members) => updateRoomMembers(selectedRoom, members)}
            />
          )}
          {workspace && page === "agents" && (
            <AgentsPage api={api} workspace={workspace} epoch={epoch} focusAgent={agentFocus} onChanged={refresh} onMessage={(agent) => void openDM(agent)} onCustomize={customizeBot} />
          )}
          {workspace && page === "memory" && (
            <MemoryPage api={api} workspace={workspace} epoch={epoch} onChanged={refresh} />
          )}
          {workspace && page === "activity" && (
            <FeedPage
              api={api}
              workspace={workspace}
              onOpenTask={openTask}
              onAnswerAttention={async (attention, option) => {
                await api.answerAttention(attention, { text: option, option });
                refresh();
              }}
            />
          )}
          {workspace && page === "attention" && <AttentionPage api={api} workspace={workspace} onOpenTask={openTask} />}
          {workspace && page === "tasks" && <TasksPage api={api} workspace={workspace} selectedTask={taskFocus} onSelectTask={setTaskFocus} epoch={epoch} onChanged={refresh} />}
          {workspace && page === "schedules" && <SchedulesPage api={api} workspace={workspace} epoch={epoch} onChanged={refresh} />}
          {page === "settings" && <SettingsPage api={api} ahpUrl={sessionUrl} ahpStatus={ahpStatus} epoch={epoch} workspace={workspace} onWorkspaceCreated={(created) => { setWorkspaces((current) => [...current, created]); setWorkspaceId(created.id); }} />}
        </div>
      </main>
      </div>
    </>
  );
}
