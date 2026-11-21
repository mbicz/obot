import { useState, type FormEvent } from "react";
import type { Agent, Role, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { Empty, ErrorLine, StateBadge, shortId, usePolling } from "../ui.tsx";

export function AgentsPage({ api, workspace, epoch, onChanged }: { api: ApiClient; workspace: Workspace; epoch: number; onChanged: () => void }) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [name, setName] = useState("");
  const [soul, setSoul] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [agentPage, rolePage] = await Promise.all([api.agents(workspace.id), api.roles()]);
    setAgents(agentPage.data);
    setRoles(rolePage.data);
  };
  const polling = usePolling(load, 4000, [workspace.id, epoch]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !name.trim() || !soul.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.createAgent(workspace.id, name.trim(), soul.trim());
      setName(""); setSoul("");
      await load(); onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const action = async (agent: Agent, verb: "pause" | "resume" | "archive") => {
    setError(undefined);
    try { await api.agentAction(agent.id, verb); await load(); onChanged(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  return (
    <div className="content-page">
      <div className="page-intro"><div><h2>Agents & roles</h2><p>Who does the work, and how each role is allowed to work.</p></div><span className="count-pill">{agents.length}</span></div>
      <form className="creation-panel" onSubmit={create} data-testid="agent-form">
        <div className="form-row"><input data-testid="agent-name" value={name} placeholder="Agent name" onChange={(e) => setName(e.target.value)} /><button className="btn btn-primary" data-testid="agent-create" disabled={busy || !name.trim() || !soul.trim()}>Create agent</button></div>
        <textarea data-testid="agent-soul" value={soul} placeholder="Soul: durable identity and operating instructions" onChange={(e) => setSoul(e.target.value)} />
      </form>
      <ErrorLine>{error ?? polling.error}</ErrorLine>
      <div className="item-list" data-testid="agents-list">
        {agents.length === 0 ? <Empty>No agents.</Empty> : agents.map((agent) => (
          <article className="item-card horizontal" key={agent.id} data-testid="agent-row">
            <div className="item-main"><span className="item-top"><strong>{agent.name}</strong><StateBadge state={agent.state} />{agent.id === workspace.coordinator && <span className="pill">coordinator</span>}</span><span className="item-title">{agent.soul.text}</span><span className="item-meta">{shortId(agent.id)} · soul v{agent.soul.version}</span></div>
            <div className="item-actions">{agent.state === "active" && <button className="btn btn-small" onClick={() => void action(agent, "pause")}>Pause</button>}{agent.state === "paused" && <button className="btn btn-small" onClick={() => void action(agent, "resume")}>Resume</button>}{agent.state !== "archived" && <button className="btn btn-small btn-danger" onClick={() => void action(agent, "archive")}>Archive</button>}</div>
          </article>
        ))}
      </div>
      <h3 className="section-heading">Roles</h3>
      <div className="role-grid">{roles.map((role) => <div className="role-card" key={role.id}><strong>{role.name}</strong><span className="mono">{role.id}</span><span>{role.executes ? "execution" : "routing only"}</span><span>{role.runtime.prefer.map((runtime) => runtime.kind).join(" → ") || "default runtime"}</span></div>)}</div>
    </div>
  );
}
