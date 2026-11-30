import { useEffect, useState, type FormEvent } from "react";
import type { Agent, AgentSubscription, Role, Source, Task, Trigger, Workspace } from "../../../../contract/index.ts";
import { scheduleTrigger, type ApiClient, type AgentSurface, type TriggerWithNext } from "../api.ts";
import { applyEnvelopes, type A2uiAction, type A2uiEnvelope, type A2uiSurface } from "../a2ui.ts";
import { A2uiSurfaceView } from "../A2ui.tsx";
import { randomId } from "../ids.ts";
import { Avatar, Empty, ErrorLine, formatTime, presenceLabel, shortId, usePolling } from "../ui.tsx";

interface AgentsPageProps {
  api: ApiClient;
  workspace: Workspace;
  epoch: number;
  focusAgent?: string;
  onChanged: () => void;
  onMessage: (agent: Agent) => void;
  onCustomize: (agent: Agent) => void;
}

const blankSubscription = (): AgentSubscription => ({
  id: randomId("sub", 8) as AgentSubscription["id"],
  when: "",
  mode: "start",
  handler: "self",
  goal: "${text}",
  enabled: true,
});

const blankPlugin = (): Agent["plugins"][number] => ({
  id: randomId("plg", 8) as Agent["plugins"][number]["id"],
  name: "mcp",
  kind: "mcp",
  command: [],
  enabled: true,
});

/**
 * A generic wake channel. The channel is a human label and a CEL template; the
 * subscription's `when` stays authoritative and editable underneath.
 */
const WAKE_CHANNELS = [
  { id: "any", label: "Any event", when: "" },
  { id: "mcp", label: "MCP stream", when: "e.kind.startsWith('mcp.')" },
  { id: "kafka", label: "Kafka topic", when: "e.kind.startsWith('kafka.')" },
  { id: "webhook", label: "Webhook / CloudEvents", when: "e.kind.startsWith('webhook.')" },
  { id: "github", label: "GitHub", when: "e.kind.startsWith('github.')" },
  { id: "slack", label: "Slack", when: "e.kind.startsWith('slack.')" },
  { id: "linear", label: "Linear", when: "e.kind.startsWith('linear.')" },
] as const;

export function AgentsPage({ api, workspace, epoch, focusAgent, onChanged, onMessage, onCustomize }: AgentsPageProps) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [triggers, setTriggers] = useState<TriggerWithNext[]>([]);
  const [selected, setSelected] = useState<string>();
  const [custom, setCustom] = useState<A2uiSurface>();
  const [surfaceError, setSurfaceError] = useState<string>();
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [soul, setSoul] = useState("");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = async () => {
    const [agentPage, rolePage, sourcePage, taskPage, triggerPage] = await Promise.all([
      api.agents(workspace.id), api.roles(), api.sources(workspace.id), api.tasks(workspace.id), api.triggers(workspace.id),
    ]);
    setAgents(agentPage.data);
    setRoles(rolePage.data);
    setSources(sourcePage.data);
    setTasks(taskPage.data);
    setTriggers(triggerPage.data);
    setSelected((current) => agentPage.data.some((agent) => agent.id === current) ? current : agentPage.data[0]?.id);
  };
  const polling = usePolling(load, 4000, [workspace.id, epoch]);

  useEffect(() => {
    if (focusAgent) setSelected(focusAgent);
  }, [focusAgent]);

  const agent = agents.find((entry) => entry.id === selected);
  const visible = agents.filter((entry) => entry.state !== "archived");
  const primary = visible.find((entry) => entry.id === workspace.coordinator);
  const siblings = visible.filter((entry) => entry.id !== primary?.id && !entry.parent);
  const orphans = visible.filter((entry) => entry.parent && !visible.some((parent) => parent.id === entry.parent));

  useEffect(() => {
    if (!agent) { setCustom(undefined); return; }
    let cancelled = false;
    setSurfaceError(undefined);
    void api.agentSurface(agent.id).then((surface: AgentSurface | undefined) => {
      if (cancelled) return;
      const surfaces = surface ? applyEnvelopes({}, surface.messages as A2uiEnvelope[]) : {};
      setCustom(Object.values(surfaces)[0]);
    }).catch((cause: unknown) => {
      if (!cancelled) setSurfaceError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { cancelled = true; };
  }, [agent?.id, epoch]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !soul.trim()) return;
    setError(undefined);
    try {
      const created = await api.createAgent(workspace.id, name.trim(), soul.trim());
      setName(""); setSoul(""); setShowCreate(false);
      setSelected(created.id);
      await load(); onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const resetSurface = async () => {
    if (!agent) return;
    setError(undefined);
    try {
      await api.deleteAgentSurface(agent.id);
      setCustom(undefined);
      setNotice("Default profile restored.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const surfaceAction = (action: A2uiAction) => {
    if (!agent) return;
    const context = action.context ?? {};
    if (action.name === "talk") onMessage(agent);
    else if (action.name === "customize") onCustomize(agent);
    else if (action.name === "reset") void resetSurface();
    else if (action.name === "openBot") {
      const target = String(context.agent ?? "");
      if (target) setSelected(target);
    }
  };

  return (
    <div className="content-page team-page">
      <div className="page-intro">
        <div>
          <h2>Bots</h2>
          <p>Open a bot to talk, see what wakes it, or change how it works.</p>
        </div>
        <button type="button" className="btn btn-small" data-testid="add-teammate" onClick={() => setShowCreate((value) => !value)}>
          {showCreate ? "Close" : "Add a bot"}
        </button>
      </div>

      {showCreate && (
        <form className="creation-panel" onSubmit={create} data-testid="agent-form">
          <div className="form-row">
            <input data-testid="agent-name" aria-label="Teammate name" value={name} placeholder="Name" onChange={(event) => setName(event.target.value)} />
            <button className="btn btn-primary" data-testid="agent-create" disabled={!name.trim() || !soul.trim()}>Add</button>
          </div>
          <textarea data-testid="agent-soul" aria-label="What the teammate does" rows={2} value={soul} placeholder="What do they do?" onChange={(event) => setSoul(event.target.value)} />
        </form>
      )}

      <ErrorLine>{error ?? surfaceError ?? polling.error}</ErrorLine>

      <div className="team-layout">
        <div className="team-roster" data-testid="agents-list">
          {primary && <RosterRow agent={primary} role="Lead" selected={primary.id === selected} onClick={() => setSelected(primary.id)} />}
          {siblings.map((entry) => (
            <div className="roster-branch" key={entry.id}>
              <RosterRow agent={entry} role="Teammate" selected={entry.id === selected} onClick={() => setSelected(entry.id)} />
              {visible.filter((child) => child.parent === entry.id).map((child) => (
                <RosterRow key={child.id} agent={child} role="Report" child selected={child.id === selected} onClick={() => setSelected(child.id)} />
              ))}
            </div>
          ))}
          {orphans.map((entry) => (
            <RosterRow key={entry.id} agent={entry} role="Teammate" selected={entry.id === selected} onClick={() => setSelected(entry.id)} />
          ))}
          {visible.length === 0 && <Empty loading={polling.loading}>No teammates yet.</Empty>}
        </div>

        <div className="team-detail">
          {!agent ? <div className="empty-line">Select someone to see their profile.</div> : custom ? (
            <div className="custom-profile" data-testid="custom-profile">
              <div className="custom-profile-bar">
                <span className="mono">Generated profile</span>
                <div className="item-actions">
                  <button type="button" className="btn btn-small" onClick={() => onCustomize(agent)}>Customize</button>
                  <button type="button" className="btn btn-small" onClick={() => void resetSurface()}>Reset</button>
                </div>
              </div>
              <A2uiSurfaceView surface={custom} onAction={surfaceAction} />
              {notice && <span className="pill pill-ok">{notice}</span>}
            </div>
          ) : (
            <Profile
              api={api}
              workspace={workspace}
              agent={agent}
              agents={agents}
              roles={roles}
              sources={sources}
              tasks={tasks}
              triggers={triggers}
              onChanged={onChanged}
              onMessage={onMessage}
              onCustomize={onCustomize}
              onSelect={setSelected}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function RosterRow({ agent, role, child = false, selected, onClick }: {
  agent: Agent;
  role: string;
  child?: boolean;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className={`roster-row${selected ? " selected" : ""}${child ? " roster-child" : ""}`} data-testid="agent-row" onClick={onClick}>
      <Avatar name={agent.name} id={agent.id} size={child ? "sm" : "md"} state={agent.state} />
      <span className="roster-main">
        <strong>{agent.name}</strong>
        <span>{presenceLabel(agent.state)} · {role}</span>
      </span>
      <span className="roster-handle">@{agent.chat.handles[0] ?? agent.id}</span>
    </button>
  );
}

function Profile({ api, workspace, agent, agents, roles, sources, tasks, triggers, onChanged, onMessage, onCustomize, onSelect }: {
  api: ApiClient;
  workspace: Workspace;
  agent: Agent;
  agents: Agent[];
  roles: Role[];
  sources: Source[];
  tasks: Task[];
  triggers: TriggerWithNext[];
  onChanged: () => void;
  onMessage: (agent: Agent) => void;
  onCustomize: (agent: Agent) => void;
  onSelect: (id: string) => void;
}) {
  const parent = agent.parent ? agents.find((entry) => entry.id === agent.parent) : undefined;
  const children = agents.filter((entry) => entry.parent === agent.id);
  const working = tasks.filter((task) => task.agent === agent.id && (task.state === "running" || task.state === "queued"));
  const recent = tasks.filter((task) => task.agent === agent.id && task.state !== "running" && task.state !== "queued").slice(-2).reverse();
  const role = agent.id === workspace.coordinator ? "Lead" : agent.parent ? "Report" : "Teammate";
  const enabled = agent.subscriptions.filter((subscription) => subscription.enabled);
  type Schedule = Extract<Trigger, { kind: "schedule" }> & { nextFireAt?: string };
  const schedules = triggers.filter((trigger): trigger is Schedule =>
    trigger.enabled && trigger.kind === "schedule" && trigger.action.kind === "task" && trigger.action.agent === agent.id);

  return (
    <div className="profile" data-testid="agent-profile">
      <div className="profile-hero">
        <Avatar name={agent.name} id={agent.id} size="lg" state={agent.state} />
        <div className="profile-copy">
          <h2>{agent.name}</h2>
          <p className="profile-status">{presenceLabel(agent.state)} · {role} · @{agent.chat.handles[0] ?? agent.id}</p>
          <div className="profile-actions">
            <button type="button" className="btn btn-primary" onClick={() => onMessage(agent)}>Message {agent.name}</button>
            <button type="button" className="btn" onClick={() => onCustomize(agent)}>Customize profile</button>
          </div>
        </div>
      </div>

      <section className="profile-section">
        <h3>About</h3>
        <p className="profile-about">{agent.soul.text}</p>
      </section>

      <section className="profile-section">
        <h3>Working on</h3>
        {working.length === 0 && recent.length === 0 ? <p className="profile-muted">Nothing right now.</p> : (
          <div className="profile-tasks">
            {working.map((task) => (
              <div className="profile-task" key={task.id}>
                <span className="pill pill-active">{task.state}</span>
                <span>{task.goal}</span>
              </div>
            ))}
            {recent.map((task) => (
              <div className="profile-task" key={task.id}>
                <span className="pill">{task.state}</span>
                <span>{task.goal}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      {(parent || children.length > 0) && (
        <section className="profile-section">
          <h3>Team</h3>
          <div className="profile-team">
            {parent && (
              <button type="button" className="profile-person" onClick={() => onSelect(parent.id)}>
                <Avatar name={parent.name} id={parent.id} size="sm" state={parent.state} />
                <span>{parent.name}<small>leads</small></span>
              </button>
            )}
            {children.map((child) => (
              <button type="button" className="profile-person" key={child.id} onClick={() => onSelect(child.id)}>
                <Avatar name={child.name} id={child.id} size="sm" state={child.state} />
                <span>{child.name}<small>reports to {agent.name}</small></span>
              </button>
            ))}
          </div>
        </section>
      )}

      <details className="profile-section">
        <summary>Capabilities</summary>
        <div className="profile-detail-grid">
          <div>
            <h4>Skills</h4>
            {agent.skills.length === 0 ? <p className="profile-muted">None injected.</p> : <div className="profile-chips">{agent.skills.map((skill) => <span className="pill" key={skill}>{skill}</span>)}</div>}
          </div>
          <div>
            <h4>Tools</h4>
            {agent.plugins.length === 0 ? <p className="profile-muted">None injected.</p> : <div className="profile-chips">{agent.plugins.map((plugin) => <span className="pill" key={plugin.id}>{plugin.name} · {plugin.kind}</span>)}</div>}
          </div>
        </div>
      </details>

      <details className="profile-section" open data-testid="wakes">
        <summary>Wakes on</summary>
        {schedules.length === 0 && enabled.length === 0 ? <p className="profile-muted">Direct messages and assigned tasks only.</p> : (
          <div className="profile-subs">
            {schedules.map((trigger) => (
              <div className="profile-sub" key={trigger.id}>
                <div className="profile-sub-head">
                  <span className="pill">time</span>
                  <span className="profile-muted">{trigger.nextFireAt ? `next ${formatTime(trigger.nextFireAt)}` : "not scheduled"}</span>
                </div>
                <code>{describeCron(trigger.cron, trigger.tz)}</code>
                <span className="profile-muted">{trigger.action.kind === "task" ? trigger.action.goal : trigger.kind}</span>
              </div>
            ))}
            {enabled.map((subscription) => (
              <div className="profile-sub" key={subscription.id}>
                <div className="profile-sub-head">
                  <span className="pill">{wakeChannel(subscription, sources)}</span>
                  <span className="profile-muted">{subscription.mode === "start" ? "starts work" : subscription.mode === "queue" ? "queues work" : "observes"}</span>
                  <span className="profile-muted">{subscription.handler === "orchestrator" ? "coordinator routes" : "handles it"}</span>
                </div>
                <code>{subscription.when || "every event"}</code>
                {subscription.goal && <span className="profile-muted">{subscription.goal}</span>}
              </div>
            ))}
          </div>
        )}
        <TimeWakeEditor api={api} workspace={workspace} agent={agent} roles={roles} onChanged={onChanged} />
      </details>

      <details className="profile-section" data-testid="advanced">
        <summary>Advanced</summary>
        <ManifestEditor api={api} agent={agent} agents={agents} roles={roles} sources={sources} onChanged={onChanged} />
      </details>
    </div>
  );
}

const TIME_PRESETS = [
  { id: "weekday-9", label: "Every weekday at 9", cron: "0 9 * * 1-5" },
  { id: "daily-9", label: "Every day at 9", cron: "0 9 * * *" },
  { id: "hourly", label: "Every hour", cron: "0 * * * *" },
  { id: "monday-9", label: "Every Monday at 9", cron: "0 9 * * 1" },
  { id: "custom", label: "Custom…", cron: "" },
] as const;

/** Plain-language cadence for the common presets; raw cron stays available. */
export function describeCron(cron: string, tz: string): string {
  switch (cron.trim()) {
    case "0 9 * * 1-5": return `Every weekday at 9 (${tz})`;
    case "0 9 * * *": return `Every day at 9 (${tz})`;
    case "0 * * * *": return `Every hour (${tz})`;
    case "0 9 * * 1": return `Every Monday at 9 (${tz})`;
    default: return `${cron} (${tz})`;
  }
}

function TimeWakeEditor({ api, workspace, agent, roles, onChanged }: {
  api: ApiClient;
  workspace: Workspace;
  agent: Agent;
  roles: Role[];
  onChanged: () => void;
}) {
  const [preset, setPreset] = useState<(typeof TIME_PRESETS)[number]["id"]>("weekday-9");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [tz, setTz] = useState("UTC");
  const [goal, setGoal] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const choosePreset = (id: (typeof TIME_PRESETS)[number]["id"]) => {
    setPreset(id);
    const found = TIME_PRESETS.find((entry) => entry.id === id);
    if (found?.cron) setCron(found.cron);
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!goal.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const role = (agent.roles[0] ?? "role_worker") as Role["id"];
      await api.putTrigger(scheduleTrigger(workspace.id, agent.id, role, goal.trim(), cron.trim() || "0 9 * * 1-5", tz.trim() || "UTC"));
      setGoal("");
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="time-wake" onSubmit={add} data-testid="time-wake">
      <div className="field-label">Add a time wake</div>
      <div className="sub-card-fields">
        <div className="field"><label>What should it do?<input value={goal} placeholder="Check the build" onChange={(event) => setGoal(event.target.value)} /></label></div>
        <div className="field">
          <label>How often</label>
          <select data-testid="time-wake-preset" value={preset} onChange={(event) => choosePreset(event.target.value as (typeof TIME_PRESETS)[number]["id"])}>
            {TIME_PRESETS.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
          </select>
        </div>
        <div className="field"><label>Timezone<input value={tz} onChange={(event) => setTz(event.target.value)} /></label></div>
        {preset === "custom" && (
          <div className="field"><label>Cron<input className="mono" value={cron} onChange={(event) => setCron(event.target.value)} /></label></div>
        )}
      </div>
      <div className="form-row">
        <button type="submit" className="btn btn-small" data-testid="time-wake-add" disabled={busy || !goal.trim()}>Add time wake</button>
        {error && <span className="error-line">{error}</span>}
      </div>
    </form>
  );
}

function wakeChannel(subscription: AgentSubscription, sources: Source[]): string {
  if (subscription.source) {
    const source = sources.find((entry) => entry.id === subscription.source);
    return source ? source.plugin.replace("-", " ") : "source";
  }
  const kind = subscription.kinds?.[0]?.split(".")[0];
  return kind ?? "any event";
}

function ManifestEditor({ api, agent, agents, roles, sources, onChanged }: {
  api: ApiClient;
  agent: Agent;
  agents: Agent[];
  roles: Role[];
  sources: Source[];
  onChanged: () => void;
}) {
  const [draft, setDraft] = useState<Agent>(agent);
  const [handles, setHandles] = useState(agent.chat.handles.join(", "));
  const [skillsText, setSkillsText] = useState(agent.skills.join(", "));
  const [availableSkills, setAvailableSkills] = useState<Array<{ id: string; name: string }>>([]);
  const [childName, setChildName] = useState("");
  const [childSoul, setChildSoul] = useState("");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDraft(agent);
    setHandles(agent.chat.handles.join(", "));
    setSkillsText(agent.skills.join(", "));
  }, [agent.id, agent.soul.version, agent.name]);

  useEffect(() => {
    void api.skills()
      .then((page) => setAvailableSkills(page.data))
      .catch(() => setAvailableSkills([]));
  }, [api]);

  const save = async () => {
    if (busy) return;
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const updated = await api.updateAgent(draft.id, {
        name: draft.name,
        soul: draft.soul.text,
        chat: { ...draft.chat, handles: handles.split(",").map((handle) => handle.trim().replace(/^@/, "")).filter(Boolean) },
      });
      const manifest = await api.putManifest(draft.id, {
        parent: draft.parent ?? null,
        skills: skillsText.split(",").map((skill) => skill.trim()).filter(Boolean) as Agent["skills"],
        plugins: draft.plugins,
        subscriptions: draft.subscriptions,
      });
      setDraft({ ...updated, parent: manifest.parent, skills: manifest.skills, plugins: manifest.plugins, subscriptions: manifest.subscriptions });
      setNotice("Saved.");
      onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const action = async (verb: "pause" | "resume" | "archive" | "spawn") => {
    setError(undefined);
    try {
      await api.agentAction(agent.id, verb);
      onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const addChild = async (event: FormEvent) => {
    event.preventDefault();
    if (!childName.trim() || !childSoul.trim()) return;
    setError(undefined);
    try {
      await api.createChild(agent.id, { name: childName.trim(), soul: childSoul.trim() });
      setChildName(""); setChildSoul("");
      setNotice("Report added.");
      onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const updateSubscription = (id: AgentSubscription["id"], patch: Partial<AgentSubscription>) => {
    setDraft((value) => ({ ...value, subscriptions: value.subscriptions.map((sub) => sub.id === id ? { ...sub, ...patch } : sub) }));
  };
  const removeSubscription = (id: AgentSubscription["id"]) => {
    setDraft((value) => ({ ...value, subscriptions: value.subscriptions.filter((sub) => sub.id !== id) }));
  };
  const updatePlugin = (id: Agent["plugins"][number]["id"], patch: Partial<Agent["plugins"][number]>) => {
    setDraft((value) => ({ ...value, plugins: value.plugins.map((plugin) => plugin.id === id ? { ...plugin, ...patch } : plugin) }));
  };
  const removePlugin = (id: Agent["plugins"][number]["id"]) => {
    setDraft((value) => ({ ...value, plugins: value.plugins.filter((plugin) => plugin.id !== id) }));
  };

  return (
    <div className="advanced-editor">
      <ErrorLine>{error}</ErrorLine>
      <div className="field-row">
        <div className="field">
          <label htmlFor="bot-name">Name</label>
          <input id="bot-name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="bot-handles">Room handles</label>
          <input id="bot-handles" value={handles} onChange={(event) => setHandles(event.target.value)} />
        </div>
      </div>
      <div className="field" style={{ marginTop: 10 }}>
        <label htmlFor="bot-soul">Soul</label>
        <textarea id="bot-soul" rows={3} value={draft.soul.text} onChange={(event) => setDraft({ ...draft, soul: { ...draft.soul, text: event.target.value } })} />
      </div>

      <div className="field-row" style={{ marginTop: 10 }}>
        <div className="field">
          <label htmlFor="bot-parent">Reports to</label>
          <select id="bot-parent" value={draft.parent ?? ""} onChange={(event) => setDraft({ ...draft, parent: (event.target.value || undefined) as Agent["id"] | undefined })}>
            <option value="">No one (teammate)</option>
            {agents.filter((entry) => entry.id !== draft.id).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="bot-skills">Skills</label>
          <input id="bot-skills" list={`bot-skill-options-${draft.id}`} value={skillsText} placeholder="skill_review" onChange={(event) => setSkillsText(event.target.value)} />
          <datalist id={`bot-skill-options-${draft.id}`}>
            {availableSkills.map((skill) => <option key={skill.id} value={skill.id}>{skill.name}</option>)}
          </datalist>
        </div>
      </div>

      <div className="subs" style={{ marginTop: 12 }}>
        <div className="field-label">Tools</div>
        {draft.plugins.length === 0 ? <div className="sub-empty">No tools.</div> : draft.plugins.map((plugin) => (
          <div className="sub-card" key={plugin.id}>
            <div className="sub-card-head">
              <label className="check"><input type="checkbox" checked={plugin.enabled} onChange={(event) => updatePlugin(plugin.id, { enabled: event.target.checked })} /> enabled</label>
              <span className="sub-hint">{plugin.id}</span>
              <button type="button" className="btn btn-small btn-danger" onClick={() => removePlugin(plugin.id)}>Remove</button>
            </div>
            <div className="sub-card-fields">
              <div className="field"><label>Name</label><input value={plugin.name} onChange={(event) => updatePlugin(plugin.id, { name: event.target.value })} /></div>
              <div className="field"><label>Kind</label><select value={plugin.kind} onChange={(event) => updatePlugin(plugin.id, { kind: event.target.value as "mcp" | "tool" })}><option value="mcp">mcp</option><option value="tool">tool</option></select></div>
              <div className="field">
                <label>Command or URL</label>
                <input className="mono" value={plugin.url ?? plugin.command?.join(" ") ?? ""} placeholder="npx -y @modelcontextprotocol/server-github" onChange={(event) => {
                  const value = event.target.value;
                  if (value.startsWith("http")) updatePlugin(plugin.id, { url: value, command: undefined });
                  else updatePlugin(plugin.id, { command: value.split(/\s+/).filter(Boolean), url: undefined });
                }} />
              </div>
            </div>
          </div>
        ))}
        <button type="button" className="btn btn-small" onClick={() => setDraft({ ...draft, plugins: [...draft.plugins, blankPlugin()] })}>Add tool</button>
      </div>

      <div className="subs" style={{ marginTop: 12 }} data-testid="subscriptions">
        <div className="field-label">Wakes on</div>
        {draft.subscriptions.length === 0 ? <div className="sub-empty">Schedules and direct work only.</div> : draft.subscriptions.map((sub) => (
          <div className="sub-card" key={sub.id}>
            <div className="sub-card-head">
              <label className="check"><input type="checkbox" checked={sub.enabled} onChange={(event) => updateSubscription(sub.id, { enabled: event.target.checked })} /> enabled</label>
              <span className="sub-hint">{sub.id}</span>
              <button type="button" className="btn btn-small btn-danger" onClick={() => removeSubscription(sub.id)}>Remove</button>
            </div>
            <div className="sub-card-fields">
              <div className="field">
                <label>Channel</label>
                <select value={sub.kinds?.[0] ?? "any"} onChange={(event) => {
                  const preset = WAKE_CHANNELS.find((channel) => channel.id === event.target.value) ?? WAKE_CHANNELS[0];
                  updateSubscription(sub.id, { kinds: preset.id === "any" ? undefined : [preset.id], when: sub.when || preset.when });
                }}>
                  {WAKE_CHANNELS.map((channel) => <option key={channel.id} value={channel.id}>{channel.label}</option>)}
                </select>
              </div>
              <div className="field"><label>When (CEL over e)</label><input className="mono" value={sub.when} placeholder="e.kind == 'push'" onChange={(event) => updateSubscription(sub.id, { when: event.target.value })} /></div>
              <div className="field"><label>Mode</label><select value={sub.mode} onChange={(event) => updateSubscription(sub.id, { mode: event.target.value as AgentSubscription["mode"] })}><option value="start">start</option><option value="queue">queue</option><option value="observe">observe</option></select></div>
              <div className="field"><label>Handler</label><select value={sub.handler} onChange={(event) => updateSubscription(sub.id, { handler: event.target.value as AgentSubscription["handler"] })}><option value="self">self</option><option value="orchestrator">orchestrator</option></select></div>
              <div className="field"><label>Goal</label><input value={sub.goal ?? ""} placeholder="${text}" onChange={(event) => updateSubscription(sub.id, { goal: event.target.value })} /></div>
              <div className="field"><label>Source</label><select value={sub.source ?? ""} onChange={(event) => updateSubscription(sub.id, { source: (event.target.value || undefined) as Source["id"] | undefined })}><option value="">any</option>{sources.map((source) => <option key={source.id} value={source.id}>{source.plugin}</option>)}</select></div>
              <div className="field"><label>Role</label><select value={sub.role ?? ""} onChange={(event) => updateSubscription(sub.id, { role: (event.target.value || undefined) as Role["id"] | undefined })}><option value="">default</option>{roles.map((roleEntry) => <option key={roleEntry.id} value={roleEntry.id}>{roleEntry.name}</option>)}</select></div>
            </div>
          </div>
        ))}
        <button type="button" className="btn btn-small" onClick={() => setDraft({ ...draft, subscriptions: [...draft.subscriptions, blankSubscription()] })} data-testid="add-wake">Add wake rule</button>
      </div>

      <div className="form-row" style={{ marginTop: 12 }}>
        <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy} data-testid="save-bot">Save changes</button>
        {agent.state === "active" && <button type="button" className="btn btn-small" onClick={() => void action("pause")}>Pause</button>}
        {agent.state === "paused" && <button type="button" className="btn btn-small" onClick={() => void action("resume")}>Resume</button>}
        {agent.state !== "archived" && <button type="button" className="btn btn-small btn-danger" onClick={() => void action("archive")}>Archive</button>}
        <button type="button" className="btn btn-small" onClick={() => void action("spawn")}>Add teammate like this</button>
        {notice && <span className="pill pill-ok">{notice}</span>}
      </div>

      <form className="stack-form" style={{ marginTop: 12 }} onSubmit={addChild}>
        <div className="form-row">
          <input value={childName} aria-label="Report name" placeholder="Report name" data-testid="child-name" onChange={(event) => setChildName(event.target.value)} />
          <button className="btn btn-small" disabled={!childName.trim() || !childSoul.trim()} data-testid="child-add">Add report</button>
        </div>
        <textarea rows={2} value={childSoul} aria-label="What the report does" placeholder="What do they do?" data-testid="child-soul" onChange={(event) => setChildSoul(event.target.value)} />
      </form>

      <div className="profile-muted" style={{ marginTop: 10 }}>
        {shortId(agent.id)} · soul v{agent.soul.version} · roles {agent.roles.join(", ") || "default"}
      </div>
    </div>
  );
}
