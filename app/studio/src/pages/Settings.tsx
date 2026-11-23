import { useState, type FormEvent } from "react";
import type { Health, Token, Workspace } from "../../../../contract/index.ts";
import { wsToken, type ApiClient } from "../api.ts";
import { Empty, ErrorLine, Panel, StateBadge, usePolling } from "../ui.tsx";

export function SettingsPage({ api, ahpUrl, ahpStatus, epoch, onWorkspaceCreated }: { api: ApiClient; ahpUrl: string; ahpStatus: string; epoch: number; onWorkspaceCreated: (workspace: Workspace) => void }) {
  const [health, setHealth] = useState<Health>();
  const [metrics, setMetrics] = useState("");
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [tokenDraft, setTokenDraft] = useState(wsToken() ?? "");
  const [createdSecret, setCreatedSecret] = useState("");

  const load = async () => {
    const [nextHealth, nextMetrics, workspacePage, tokenPage] = await Promise.all([
      api.health(), api.metrics(), api.workspaces(), api.tokens(),
    ]);
    setHealth(nextHealth); setMetrics(nextMetrics); setWorkspaces(workspacePage.data); setTokens(tokenPage.data);
  };
  const polling = usePolling(load, 5000, [api, epoch]);

  const demo = async () => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      const result = await api.bootstrap(name.trim() || "Acme Launch", true);
      setName(""); await load(); onWorkspaceCreated(result.workspace);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const saveToken = () => {
    try {
      if (tokenDraft.trim()) window.localStorage.setItem("obot_token", tokenDraft.trim());
      else window.localStorage.removeItem("obot_token");
      window.location.reload();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const mintToken = async () => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      const result = await api.createToken({
        name: "owner", kind: "owner", scopes: ["read", "write", "admin"], workspaces: "*",
      });
      setCreatedSecret(result.secret);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const revoke = async (token: Token) => {
    setBusy(true); setError(undefined);
    try { await api.revokeToken(token.id); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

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
      <Panel title="Security">
        <div className="key-value"><span>Bearer token</span><input value={tokenDraft} placeholder="Paste a token or leave empty for local open mode" onChange={(event) => setTokenDraft(event.target.value)} /></div>
        <div className="form-row">
          <button type="button" className="btn" data-testid="token-save" onClick={saveToken}>Save & reload</button>
          <button type="button" className="btn" data-testid="token-create" disabled={busy} onClick={() => void mintToken()}>Create owner token</button>
        </div>
        {createdSecret && (
          <div className="token-secret" data-testid="token-secret">
            <strong>Copy this now. It is shown once.</strong>
            <code>{createdSecret}</code>
          </div>
        )}
        <div className="workspace-list">
          {tokens.length === 0 ? <Empty>No tokens. Local open mode is active.</Empty> : tokens.map((token) => (
            <div key={token.id}>
              <strong>{token.name}</strong><span>{token.kind}</span><span>{token.scopes.join(", ")}</span>
              <button type="button" className="btn btn-small" onClick={() => void revoke(token)}>Revoke</button>
            </div>
          ))}
        </div>
      </Panel>
      <Panel title="Health">
        <div className="key-value"><span>Backend</span><StateBadge state={health?.status ?? "unknown"} /></div>
        <div className="key-value"><span>Open attention / stuck runs</span><span>{health?.openAttention ?? "—"} / {health?.stuckRuns ?? "—"}</span></div>
        <div className="component-list" data-testid="settings-health">{health?.components.map((component) => <div key={`${component.kind}-${component.id}`}><StateBadge state={component.status} /><span>{component.kind}</span><span>{component.detail}</span></div>)}</div>
      </Panel>
      <Panel title="Workspaces">
        <form className="form-row" onSubmit={create}><input data-testid="workspace-name" value={name} placeholder="New workspace name" onChange={(e) => setName(e.target.value)} /><button className="btn btn-primary" data-testid="workspace-create" disabled={busy || !name.trim()}>Create</button><button type="button" className="btn" data-testid="workspace-demo" disabled={busy} onClick={() => void demo()}>Load demo</button></form>
        <div className="workspace-list">{workspaces.length === 0 ? <Empty>No workspaces.</Empty> : workspaces.map((workspace) => <div key={workspace.id}><strong>{workspace.name}</strong><span>{workspace.kind}</span><code>{workspace.id}</code></div>)}</div>
      </Panel>
      <Panel title="Metrics"><pre className="metrics" data-testid="settings-metrics">{metrics || "No metrics loaded."}</pre></Panel>
    </div>
  );
}
