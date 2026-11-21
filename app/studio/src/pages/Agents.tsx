import { useEffect, useState, type FormEvent } from "react";
import type { Agent, AgentSubscription, Role, Source, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { ErrorLine, StateBadge, shortId, usePolling } from "../ui.tsx";

interface AgentsPageProps {
  api: ApiClient;
  workspace: Workspace;
  epoch: number;
  onChanged: () => void;
  onOpenRoom: () => void;
}

const blankSubscription = (): AgentSubscription => ({
  id: `sub_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}` as AgentSubscription["id"],
  when: "",
  mode: "start",
  goal: "${text}",
  enabled: true,
});

export function AgentsPage({ api, workspace, epoch, onChanged, onOpenRoom }: AgentsPageProps) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [selected, setSelected] = useState<string>();
  const [name, setName] = useState("");
  const [soul, setSoul] = useState("");
  const [draft, setDraft] = useState<Agent>();
  const [handles, setHandles] = useState("");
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

  const current = agents.find((agent) => agent.id === selected);
  useEffect(() => {
    if (!current) { setDraft(undefined); setHandles(""); return; }
    setDraft(current);
    setHandles(current.chat.handles.join(", "));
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
        subscriptions: draft.subscriptions,
        chat: {
          ...draft.chat,
          handles: handles.split(",").map((handle) => handle.trim().replace(/^@/, "")).filter(Boolean),
        },
      });
      setDraft(updated);
      setHandles(updated.chat.handles.join(", "));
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

  const updateSubscription = (id: AgentSubscription["id"], patch: Partial<AgentSubscription>) => {
    setDraft((value) => value ? {
      ...value,
      subscriptions: value.subscriptions.map((sub) => sub.id === id ? { ...sub, ...patch } : sub),
    } : value);
  };

  const removeSubscription = (id: AgentSubscription["id"]) => {
    setDraft((value) => value ? { ...value, subscriptions: value.subscriptions.filter((sub) => sub.id !== id) } : value);
  };

  return (
    <div className="content-page">
      <div className="page-intro">
        <div>
          <h2>Bots</h2>
          <p>Identity, room handles, and the events that wake each bot. Subscriptions are configuration the intake loop evaluates before any model routing.</p>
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
                <span>@{agent.chat.handles[0]} · {agent.subscriptions.filter((sub) => sub.enabled).length} subscriptions</span>
              </span>
              <StateBadge state={agent.state} />
              {agent.id === workspace.coordinator && <span className="pill">coordinator</span>}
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
                  <span>{shortId(draft.id)} · soul v{draft.soul.version}</span>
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
                  <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>Save bot</button>
                  {notice && <span className="pill pill-ok">{notice}</span>}
                </div>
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
