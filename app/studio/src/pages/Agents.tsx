import { useEffect, useState, type FormEvent } from "react";
import type { Agent, AgentSubscription, Role, Source, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { randomId } from "../ids.ts";
import { ErrorLine, StateBadge, shortId, usePolling } from "../ui.tsx";

interface AgentsPageProps {
  api: ApiClient;
  workspace: Workspace;
  epoch: number;
  focusAgent?: string;
  onChanged: () => void;
  onOpenRoom: () => void;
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

export function AgentsPage({ api, workspace, epoch, focusAgent, onChanged, onOpenRoom }: AgentsPageProps) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [selected, setSelected] = useState<string>();
  const [name, setName] = useState("");
  const [soul, setSoul] = useState("");
  const [draft, setDraft] = useState<Agent>();
  const [handles, setHandles] = useState("");
  const [skillsText, setSkillsText] = useState("");
  const [childName, setChildName] = useState("");
  const [childSoul, setChildSoul] = useState("");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [agentPage, rolePage, sourcePage] = await Promise.all([
      api.agents(workspace.id), api.roles(), api.sources(workspace.id),
    ]);
    setAgents(agentPage.data);
    setRoles(rolePage.data);
    setSources(sourcePage.data);
    setSelected((current) => agentPage.data.some((agent) => agent.id === current) ? current : agentPage.data[0]?.id);
  };
  const polling = usePolling(load, 4000, [workspace.id, epoch]);

  useEffect(() => {
    if (focusAgent) setSelected(focusAgent);
  }, [focusAgent]);

  const current = agents.find((agent) => agent.id === selected);
  useEffect(() => {
    if (!current) { setDraft(undefined); setHandles(""); setSkillsText(""); return; }
    setDraft(current);
    setHandles(current.chat.handles.join(", "));
    setSkillsText(current.skills.join(", "));
  }, [current?.id]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !name.trim() || !soul.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      const created = await api.createAgent(workspace.id, name.trim(), soul.trim());
      setName(""); setSoul("");
      setSelected(created.id);
      await load(); onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const save = async () => {
    if (!draft || busy) return;
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const updated = await api.updateAgent(draft.id, {
        name: draft.name,
        soul: draft.soul.text,
        chat: {
          ...draft.chat,
          handles: handles.split(",").map((handle) => handle.trim().replace(/^@/, "")).filter(Boolean),
        },
      });
      const manifest = await api.putManifest(draft.id, {
        parent: draft.parent ?? null,
        skills: skillsText.split(",").map((skill) => skill.trim()).filter(Boolean) as Agent["skills"],
        plugins: draft.plugins,
        subscriptions: draft.subscriptions,
      });
      const next: Agent = {
        ...updated,
        parent: manifest.parent,
        skills: manifest.skills,
        plugins: manifest.plugins,
        subscriptions: manifest.subscriptions,
      };
      setDraft(next);
      setHandles(next.chat.handles.join(", "));
      setSkillsText(next.skills.join(", "));
      setNotice("Saved.");
      await load(); onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const action = async (agent: Agent, verb: "pause" | "resume" | "archive" | "spawn") => {
    setError(undefined);
    try {
      const next = await api.agentAction(agent.id, verb);
      if (verb === "spawn") { setSelected(next.id); setNotice(`Spawned ${next.name}.`); }
      await load(); onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const addChild = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || busy || !childName.trim() || !childSoul.trim()) return;
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const child = await api.createChild(draft.id, { name: childName.trim(), soul: childSoul.trim() });
      setChildName(""); setChildSoul("");
      setNotice(`Created ${child.name}.`);
      await load(); onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const updateSubscription = (id: AgentSubscription["id"], patch: Partial<AgentSubscription>) => {
    setDraft((value) => value ? {
      ...value,
      subscriptions: value.subscriptions.map((sub) => sub.id === id ? { ...sub, ...patch } : sub),
    } : value);
  };

  const removeSubscription = (id: AgentSubscription["id"]) => {
    setDraft((value) => value ? { ...value, subscriptions: value.subscriptions.filter((sub) => sub.id !== id) } : value);
  };

  const updatePlugin = (id: Agent["plugins"][number]["id"], patch: Partial<Agent["plugins"][number]>) => {
    setDraft((value) => value ? {
      ...value,
      plugins: value.plugins.map((plugin) => plugin.id === id ? { ...plugin, ...patch } : plugin),
    } : value);
  };

  const removePlugin = (id: Agent["plugins"][number]["id"]) => {
    setDraft((value) => value ? { ...value, plugins: value.plugins.filter((plugin) => plugin.id !== id) } : value);
  };

  const children = draft ? agents.filter((agent) => agent.parent === draft.id) : [];

  return (
    <div className="content-page">
      <div className="page-intro">
        <div>
          <h2>Bots</h2>
          <p>Identity, hierarchy, injected skills/plugins and the event sources that wake each bot. Subscriptions are configuration the intake loop evaluates before any model routing.</p>
        </div>
        <span className="count-pill">{agents.length}</span>
      </div>

      <form className="creation-panel" onSubmit={create} data-testid="agent-form">
        <div className="form-row">
          <input data-testid="agent-name" value={name} placeholder="Bot name" onChange={(event) => setName(event.target.value)} />
          <button className="btn btn-primary" data-testid="agent-create" disabled={busy || !name.trim() || !soul.trim()}>Create bot</button>
        </div>
        <textarea data-testid="agent-soul" value={soul} placeholder="Soul: durable identity and operating instructions" onChange={(event) => setSoul(event.target.value)} />
      </form>

      <ErrorLine>{error ?? polling.error}</ErrorLine>

      <div className="bots-layout">
        <div className="bot-list" data-testid="agents-list">
          {agents.length === 0 ? <div className="empty-line">No bots yet.</div> : agents.map((agent) => (
            <button
              key={agent.id}
              type="button"
              className={`bot-row ${agent.id === selected ? "selected" : ""}`}
              data-testid="agent-row"
              onClick={() => { setSelected(agent.id); setNotice(undefined); }}
            >
              <span className="bot-orb">{agent.name.slice(0, 1).toUpperCase()}</span>
              <span className="bot-row-main">
                <strong>{agent.name}</strong>
                <span>@{agent.chat.handles[0]} · {agent.subscriptions.filter((sub) => sub.enabled).length} subs · {agent.skills.length} skills</span>
              </span>
              <StateBadge state={agent.state} />
              {agent.id === workspace.coordinator && <span className="pill">primary</span>}
              {agent.parent && <span className="pill">child</span>}
            </button>
          ))}
        </div>

        <div className="bot-detail">
          {!draft ? <div className="empty-line">Select a bot to configure it.</div> : (
            <>
              <div className="bot-detail-head">
                <span className="bot-orb">{draft.name.slice(0, 1).toUpperCase()}</span>
                <div className="bot-detail-name">
                  <h2>{draft.name}</h2>
                  <span>{shortId(draft.id)} · soul v{draft.soul.version}{draft.parent ? ` · child of ${shortId(draft.parent)}` : ""}</span>
                </div>
                <div className="item-actions">
                  <button type="button" className="btn btn-small" onClick={onOpenRoom}>Talk in room</button>
                  {draft.state === "active" && <button className="btn btn-small" onClick={() => void action(draft, "pause")}>Pause</button>}
                  {draft.state === "paused" && <button className="btn btn-small" onClick={() => void action(draft, "resume")}>Resume</button>}
                  {draft.state !== "archived" && <button className="btn btn-small btn-danger" onClick={() => void action(draft, "archive")}>Archive</button>}
                  <button className="btn btn-small" onClick={() => void action(draft, "spawn")}>Spawn sibling</button>
                </div>
              </div>

              <div className="panel">
                <div className="panel-title">Identity</div>
                <div className="field">
                  <label htmlFor="bot-name">Name</label>
                  <input id="bot-name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
                </div>
                <div className="field" style={{ marginTop: 10 }}>
                  <label htmlFor="bot-soul">Soul</label>
                  <textarea id="bot-soul" rows={4} value={draft.soul.text} onChange={(event) => setDraft({ ...draft, soul: { ...draft.soul, text: event.target.value } })} />
                </div>
              </div>

              <div className="panel">
                <div className="panel-title">Room</div>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="bot-handles">Handles</label>
                    <input id="bot-handles" value={handles} placeholder="coder, dev" onChange={(event) => setHandles(event.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="bot-capacity">Capacity</label>
                    <input id="bot-capacity" type="number" min={1} max={8} value={draft.chat.capacity} onChange={(event) => setDraft({ ...draft, chat: { ...draft.chat, capacity: Number(event.target.value) || 1 } })} />
                  </div>
                  <div className="field">
                    <label>Behaviour</label>
                    <label className="check"><input type="checkbox" checked={draft.chat.autoJoin} onChange={(event) => setDraft({ ...draft, chat: { ...draft.chat, autoJoin: event.target.checked } })} /> Auto-join agent threads</label>
                    <label className="check"><input type="checkbox" checked={draft.chat.spawnOnCapacity} onChange={(event) => setDraft({ ...draft, chat: { ...draft.chat, spawnOnCapacity: event.target.checked } })} /> Spawn at capacity</label>
                  </div>
                </div>
                <div className="sub-hint" style={{ marginTop: 8 }}>Handles are how the owner reaches this bot in the room: <code>@{draft.chat.handles[0]}</code>.</div>
              </div>

              <div className="panel" data-testid="manifest-panel">
                <div className="panel-title">Manifest</div>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="bot-parent">Parent</label>
                    <select id="bot-parent" value={draft.parent ?? ""} onChange={(event) => setDraft({ ...draft, parent: (event.target.value || undefined) as Agent["id"] | undefined })}>
                      <option value="">none (primary or sibling)</option>
                      {agents.filter((agent) => agent.id !== draft.id).map((agent) => (
                        <option key={agent.id} value={agent.id}>{agent.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="bot-skills">Skills</label>
                    <input id="bot-skills" value={skillsText} placeholder="skill_review, skill_release" onChange={(event) => setSkillsText(event.target.value)} />
                  </div>
                </div>

                <div className="subs" style={{ marginTop: 12 }}>
                  <div className="field-label">Plugins injected into sessions</div>
                  {draft.plugins.length === 0 ? <div className="sub-empty">No plugins. Add an MCP server or a runtime tool.</div> : draft.plugins.map((plugin) => (
                    <div className="sub-card" key={plugin.id}>
                      <div className="sub-card-head">
                        <label className="check"><input type="checkbox" checked={plugin.enabled} onChange={(event) => updatePlugin(plugin.id, { enabled: event.target.checked })} /> enabled</label>
                        <span className="sub-hint">{plugin.id}</span>
                        <button type="button" className="btn btn-small btn-danger" onClick={() => removePlugin(plugin.id)}>Remove</button>
                      </div>
                      <div className="sub-card-fields">
                        <div className="field">
                          <label>Name</label>
                          <input value={plugin.name} onChange={(event) => updatePlugin(plugin.id, { name: event.target.value })} />
                        </div>
                        <div className="field">
                          <label>Kind</label>
                          <select value={plugin.kind} onChange={(event) => updatePlugin(plugin.id, { kind: event.target.value as "mcp" | "tool" })}>
                            <option value="mcp">mcp server</option>
                            <option value="tool">runtime tool</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>Command or URL</label>
                          <input
                            className="mono"
                            value={plugin.url ?? plugin.command?.join(" ") ?? ""}
                            placeholder="npx -y @modelcontextprotocol/server-github"
                            onChange={(event) => {
                              const value = event.target.value;
                              if (value.startsWith("http")) updatePlugin(plugin.id, { url: value, command: undefined });
                              else updatePlugin(plugin.id, { command: value.split(/\s+/).filter(Boolean), url: undefined });
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                  <button type="button" className="btn btn-small" onClick={() => setDraft({ ...draft, plugins: [...draft.plugins, blankPlugin()] })}>Add plugin</button>
                </div>
              </div>

              <div className="panel">
                <div className="panel-title">Children</div>
                {children.length === 0 ? <div className="sub-empty">No children.</div> : children.map((child) => (
                  <div className="next-row" key={child.id}>
                    <div>
                      <strong>{child.name}</strong>
                      <div><span>@{child.chat.handles[0]} · {child.state}</span></div>
                    </div>
                    <button type="button" className="btn btn-small" onClick={() => setSelected(child.id)}>Configure</button>
                  </div>
                ))}
                <form className="stack-form" style={{ marginTop: 10 }} onSubmit={addChild}>
                  <div className="form-row">
                    <input value={childName} placeholder="Child name" onChange={(event) => setChildName(event.target.value)} />
                    <button className="btn btn-small" disabled={busy || !childName.trim() || !childSoul.trim()}>Add child</button>
                  </div>
                  <textarea rows={2} value={childSoul} placeholder="Child soul" onChange={(event) => setChildSoul(event.target.value)} />
                </form>
              </div>

              <div className="panel">
                <div className="panel-title">Event subscriptions</div>
                <div className="subs" data-testid="subscriptions">
                  {draft.subscriptions.length === 0 ? (
                    <div className="sub-empty">No subscriptions. This bot only wakes from schedules and direct work.</div>
                  ) : draft.subscriptions.map((sub) => (
                    <div className="sub-card" key={sub.id}>
                      <div className="sub-card-head">
                        <label className="check"><input type="checkbox" checked={sub.enabled} onChange={(event) => updateSubscription(sub.id, { enabled: event.target.checked })} /> enabled</label>
                        <span className="sub-hint">{sub.id}</span>
                        <button type="button" className="btn btn-small btn-danger" onClick={() => removeSubscription(sub.id)}>Remove</button>
                      </div>
                      <div className="sub-card-fields">
                        <div className="field">
                          <label>When (CEL over <code>e</code>)</label>
                          <input className="mono" value={sub.when} placeholder="e.kind == 'push' && e.text.contains('deploy')" onChange={(event) => updateSubscription(sub.id, { when: event.target.value })} />
                        </div>
                        <div className="field">
                          <label>Mode</label>
                          <select value={sub.mode} onChange={(event) => updateSubscription(sub.id, { mode: event.target.value as AgentSubscription["mode"] })}>
                            <option value="start">start: run now</option>
                            <option value="queue">queue: durable task</option>
                            <option value="observe">observe: context only</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>Handler</label>
                          <select value={sub.handler} onChange={(event) => updateSubscription(sub.id, { handler: event.target.value as AgentSubscription["handler"] })}>
                            <option value="self">self: this bot runs</option>
                            <option value="orchestrator">orchestrator: coordinator routes</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>Goal template</label>
                          <input value={sub.goal ?? ""} placeholder="Handle ${kind} in ${where}" onChange={(event) => updateSubscription(sub.id, { goal: event.target.value })} />
                        </div>
                        <div className="field">
                          <label>Source</label>
                          <select value={sub.source ?? ""} onChange={(event) => updateSubscription(sub.id, { source: (event.target.value || undefined) as Source["id"] | undefined })}>
                            <option value="">any source</option>
                            {sources.map((source) => <option key={source.id} value={source.id}>{source.kind} · {source.id}</option>)}
                          </select>
                        </div>
                        <div className="field">
                          <label>Role</label>
                          <select value={sub.role ?? ""} onChange={(event) => updateSubscription(sub.id, { role: (event.target.value || undefined) as Role["id"] | undefined })}>
                            <option value="">default role</option>
                            {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
                          </select>
                        </div>
                      </div>
                      <div className="sub-hint">Empty CEL matches every event. <code>${"{text}"}</code>, <code>${"{kind}"}</code> and <code>${"{where}"}</code> expand from the envelope.</div>
                    </div>
                  ))}
                </div>
                <div className="form-row" style={{ marginTop: 10 }}>
                  <button type="button" className="btn btn-small" onClick={() => setDraft({ ...draft, subscriptions: [...draft.subscriptions, blankSubscription()] })}>Add subscription</button>
                </div>
              </div>

              <div className="form-row">
                <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>Save bot</button>
                {notice && <span className="pill pill-ok">{notice}</span>}
              </div>
            </>
          )}
        </div>
      </div>

      <h3 className="section-heading">Roles</h3>
      <div className="role-grid">
        {roles.map((role) => (
          <div className="role-card" key={role.id}>
            <strong>{role.name}</strong>
            <span className="mono">{role.id}</span>
            <span>{role.executes ? "execution" : "routing only"}</span>
            <span>{role.runtime.prefer.map((runtime) => runtime.kind).join(" → ") || "default runtime"}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
