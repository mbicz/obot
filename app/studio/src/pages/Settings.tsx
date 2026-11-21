import { useState, type FormEvent } from "react";
import type { Health, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { Empty, ErrorLine, Panel, StateBadge, usePolling } from "../ui.tsx";

export function SettingsPage({ api, ahpUrl, ahpStatus, epoch, onWorkspaceCreated }: { api: ApiClient; ahpUrl: string; ahpStatus: string; epoch: number; onWorkspaceCreated: (workspace: Workspace) => void }) {
  const [health, setHealth] = useState<Health>();
  const [metrics, setMetrics] = useState("");
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const [nextHealth, nextMetrics, workspacePage] = await Promise.all([api.health(), api.metrics(), api.workspaces()]);
    setHealth(nextHealth); setMetrics(nextMetrics); setWorkspaces(workspacePage.data);
  };
  const polling = usePolling(load, 5000, [api, epoch]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true); setError(undefined);
    try {
      const workspace = await api.createWorkspace(name.trim(), "app");
      setName(""); await load(); onWorkspaceCreated(workspace);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  return (
    <div className="settings-grid">
      <div className="page-intro full-width"><div><h2>Settings</h2><p>Endpoint, health and workspace administration.</p></div></div>
      <ErrorLine>{error ?? polling.error}</ErrorLine>
      <Panel title="Connection">
        <div className="key-value"><span>Management API</span><code data-testid="settings-api">{api.base}</code></div>
        <div className="key-value"><span>Session API (AHP 1.1)</span><code data-testid="settings-ahp">{ahpUrl}</code></div>
        <div className="key-value"><span>AHP transport</span><StateBadge state={ahpStatus} /></div>
      </Panel>
      <Panel title="Health">
        <div className="key-value"><span>Backend</span><StateBadge state={health?.status ?? "unknown"} /></div>
        <div className="key-value"><span>Open attention / stuck runs</span><span>{health?.openAttention ?? "—"} / {health?.stuckRuns ?? "—"}</span></div>
        <div className="component-list" data-testid="settings-health">{health?.components.map((component) => <div key={`${component.kind}-${component.id}`}><StateBadge state={component.status} /><span>{component.kind}</span><span>{component.detail}</span></div>)}</div>
      </Panel>
      <Panel title="Workspaces">
        <form className="form-row" onSubmit={create}><input data-testid="workspace-name" value={name} placeholder="New workspace name" onChange={(e) => setName(e.target.value)} /><button className="btn btn-primary" data-testid="workspace-create" disabled={busy || !name.trim()}>Create</button></form>
        <div className="workspace-list">{workspaces.length === 0 ? <Empty>No workspaces.</Empty> : workspaces.map((workspace) => <div key={workspace.id}><strong>{workspace.name}</strong><span>{workspace.kind}</span><code>{workspace.id}</code></div>)}</div>
      </Panel>
      <Panel title="Metrics"><pre className="metrics" data-testid="settings-metrics">{metrics || "No metrics loaded."}</pre></Panel>
    </div>
  );
}
