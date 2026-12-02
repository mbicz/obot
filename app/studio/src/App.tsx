import { useEffect, useMemo, useRef, useState } from "react";
import type { RootState, SessionState, ChatState } from "@microsoft/agent-host-protocol";
import type { Agent, Health, Room, RoomId, Task, Workspace } from "../../../contract/index.ts";
import { ApiClient, defaultAhpUrl, defaultApiBase, wsToken } from "./api.ts";
import { AhpConnection, type AhpStatus } from "./ahp.ts";
import { BrandMark, Icon, setAttachmentSrc, usePolling } from "./ui.tsx";
import { ChatPage } from "./pages/Chat.tsx";
import { AttentionPage } from "./pages/Attention.tsx";
import { TasksPage } from "./pages/Tasks.tsx";
import { SchedulesPage } from "./pages/Schedules.tsx";
import { AgentsPage } from "./pages/Agents.tsx";
import { MemoryPage } from "./pages/Memory.tsx";
import { FeedPage } from "./pages/Feed.tsx";
import { WelcomePage } from "./pages/Welcome.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { SkillsPage } from "./pages/Skills.tsx";
import { AuditPage } from "./pages/Audit.tsx";

type Page = "room" | "agents" | "memory" | "skills" | "activity" | "attention" | "tasks" | "schedules" | "audit" | "settings";

type NavItem = { id: Page; label: string; icon: Parameters<typeof Icon>[0]["name"] };

/**
 * Quiet shell: four destinations carry the product. Everything an owner needs
 * occasionally lives behind one implied "More" disclosure.
 */
const PRIMARY: NavItem[] = [
  { id: "room", label: "Room", icon: "room" },
  { id: "memory", label: "Memory", icon: "memory" },
  { id: "tasks", label: "Tasks", icon: "task" },
  { id: "settings", label: "Settings", icon: "settings" },
];

const SECONDARY: NavItem[] = [
  { id: "agents", label: "Bots", icon: "bot" },
  { id: "skills", label: "Skills", icon: "skills" },
  { id: "activity", label: "Activity", icon: "activity" },
  { id: "attention", label: "Needs you", icon: "attention" },
  { id: "schedules", label: "Schedules", icon: "clock" },
  { id: "audit", label: "Audit", icon: "task" },
];

const NAV = [...PRIMARY, ...SECONDARY];

export interface StudioProps {
  apiBase?: string;
  ahpUrl?: string;
  initialWorkspaceId?: string;
}

export function App({ apiBase = defaultApiBase(), ahpUrl, initialWorkspaceId }: StudioProps) {
  const api = useMemo(() => new ApiClient(apiBase, wsToken()), [apiBase]);
  useEffect(() => {
    setAttachmentSrc((url) => (url.startsWith("/v1/attachments/") ? api.attachmentUrl(url) : url));
  }, [api]);
  const sessionUrl = ahpUrl ?? defaultAhpUrl(apiBase);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);
  const [workspaceId, setWorkspaceId] = useState<string>(initialWorkspaceId ?? "");
  const [page, setPage] = useState<Page>("room");
  const [taskFocus, setTaskFocus] = useState<Task["id"]>();
  const [agentFocus, setAgentFocus] = useState<string>();
  const [moreOpen, setMoreOpen] = useState(false);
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

  /**
   * A ChatGPT-style ephemeral session: a fresh DM with one agent. The project
   * rooms stay for group work; this keeps a quick question out of the Lobby
   * where every bot checks in.
   */
  const createAsk = async () => {
    if (!workspaceId) return;
    const lead = selectedRoom?.lead ?? rooms.find((room) => room.name === "Lobby")?.lead;
    if (!lead) return;
    const created = await api.createRoom({
      workspace: workspaceId as Workspace["id"],
      kind: "dm",
      name: "New ask",
      lead,
      members: [lead],
    });
    setRooms((current) => [...current, created]);
    selectRoom(created.id);
  };

  const renameRoom = (id: RoomId, name: string) => {
    setRooms((current) => current.map((room) => room.id === id ? { ...room, name } : room));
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
  const current = NAV.find((item) => item.id === page)!;
  const streamEnabled = !(globalThis as { __OBOT_NO_STREAM__?: boolean }).__OBOT_NO_STREAM__;

  useEffect(() => {
    if (SECONDARY.some((item) => item.id === page)) setMoreOpen(true);
    else setMoreOpen(false);
  }, [page]);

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
      <div className="studio-shell">
      <aside className="sidebar">
        <div className="brand">
          <BrandMark />
          <div className="brand-text"><strong>obot</strong><span>studio</span></div>
          <span className={`nav-live status-${ahpStatus}`} title={ahpDetail || "AHP session channel"} aria-hidden="true" />
        </div>
        <div className="workspace-block">
          <select aria-label="Workspace" id="workspace-select" data-testid="workspace-select" value={workspaceId} onChange={(event) => { setWorkspaceId(event.target.value); setTaskFocus(undefined); }}>
            {workspaces.length === 0 && <option value="">Loading…</option>}
            {workspaces.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
        </div>
        <nav className="main-nav" data-testid="nav-primary" aria-label="Studio navigation">
          {PRIMARY.map((item) => (
            <button
              key={item.id}
              type="button"
              className={page === item.id ? "active" : ""}
              aria-current={page === item.id ? "page" : undefined}
              data-testid={`nav-${item.id}`}
              onClick={() => setPage(item.id)}
            >
              <Icon name={item.icon} className="nav-icon" />
              <span className="nav-text">{item.label}</span>
              {navCount(item.id) && <span className="nav-count">{navCount(item.id)}</span>}
            </button>
          ))}
        </nav>
        <details
          className="nav-more"
          data-testid="nav-more"
          open={moreOpen}
          onToggle={(event) => setMoreOpen((event.target as HTMLDetailsElement).open)}
        >
          <summary aria-label="More">
            <span className="nav-text">More</span>
            {navCount("attention") && <span className="nav-count">{navCount("attention")}</span>}
          </summary>
          <div className="more-nav">
            {SECONDARY.map((item) => (
              <button
                key={item.id}
                type="button"
                className={page === item.id ? "active" : ""}
                aria-current={page === item.id ? "page" : undefined}
                data-testid={`nav-${item.id}`}
                onClick={() => setPage(item.id)}
              >
                <Icon name={item.icon} className="nav-icon" />
                <span className="nav-text">{item.label}</span>
              </button>
            ))}
          </div>
        </details>
      </aside>
      <main className="main-pane">
        <header className="topbar">
          <div className="topbar-title">
            <h1>{workspace?.name ?? "obot studio"}</h1>
            <span className="topbar-page">{current.label}</span>
          </div>
          <div className="topbar-status">
            <span className={`status-dot status-${ahpStatus}`} title={ahpDetail || "AHP session channel"} />
            <span className="topbar-live" data-testid="ahp-status">{ahpStatus === "connected" ? "Live" : ahpStatus}</span>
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
              root={root}
              chat={chat}
              stream={streamEnabled}
              initialDraft={roomPrompt}
              draftKey={roomKey}
              onSeedConsumed={() => setRoomPrompt("")}
              onOpenBot={openBot}
              onOpenBots={() => setPage("agents")}
              onSelectRoom={selectRoom}
              onCreateRoom={createRoom}
              onCreateAsk={createAsk}
              onRenameRoom={renameRoom}
              onOpenDM={(agent) => void openDM(agent)}
              onUpdateMembers={(members) => updateRoomMembers(selectedRoom, members)}
            />
          )}
          {workspace && page === "agents" && (
            <AgentsPage api={api} workspace={workspace} epoch={epoch} focusAgent={agentFocus} onChanged={refresh} onMessage={(agent) => void openDM(agent)} onCustomize={customizeBot} />
          )}
          {workspace && page === "memory" && (
            <MemoryPage api={api} workspace={workspace} epoch={epoch} onChanged={refresh} />
          )}
          {page === "skills" && <SkillsPage api={api} epoch={epoch} />}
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
          {workspace && page === "audit" && <AuditPage api={api} workspace={workspace} />}
          {page === "settings" && <SettingsPage api={api} ahpUrl={sessionUrl} ahpStatus={ahpStatus} epoch={epoch} workspace={workspace} onWorkspaceCreated={(created) => { setWorkspaces((current) => [...current, created]); setWorkspaceId(created.id); }} />}
        </div>
      </main>
      </div>
    </>
  );
}
