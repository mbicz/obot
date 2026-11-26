import { useState, type FormEvent } from "react";
import type { Health, Source, Token, Usage, Workspace } from "../../../../contract/index.ts";
import { wsToken, type ApiClient, type ChannelLink } from "../api.ts";
import { Empty, ErrorLine, Panel, StateBadge, formatTime, usePolling } from "../ui.tsx";

export function SettingsPage({ api, ahpUrl, ahpStatus, epoch, workspace, onWorkspaceCreated }: { api: ApiClient; ahpUrl: string; ahpStatus: string; epoch: number; workspace?: Workspace; onWorkspaceCreated: (workspace: Workspace) => void }) {
  const [health, setHealth] = useState<Health>();
  const [metrics, setMetrics] = useState("");
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [tokenDraft, setTokenDraft] = useState(wsToken() ?? "");
  const [createdSecret, setCreatedSecret] = useState("");
  const [usage, setUsage] = useState<Usage>();
  const [sources, setSources] = useState<Source[]>([]);
  const [links, setLinks] = useState<ChannelLink[]>([]);
  const [issuedLink, setIssuedLink] = useState<ChannelLink>();
  const [claimCode, setClaimCode] = useState("");
  const [claimHandle, setClaimHandle] = useState("");
  const [sourceKind, setSourceKind] = useState<Source["kind"]>("github");
  const [sourceConfig, setSourceConfig] = useState("acme/launch");
  const [sourceCommand, setSourceCommand] = useState("gog inbox --json --limit 25");
  const [sample, setSample] = useState("");
  const [exportInfo, setExportInfo] = useState<{ url: string; sha256: string }>();
  const [importUrl, setImportUrl] = useState("");
  const [importSha, setImportSha] = useState("");
  const [importName, setImportName] = useState("Restored workspace");

  const load = async () => {
    const [nextHealth, nextMetrics, workspacePage, tokenPage, nextUsage, sourcePage, linkPage] = await Promise.all([
      api.health(), api.metrics(), api.workspaces(), api.tokens(), api.usage(workspace?.id),
      workspace ? api.sources(workspace.id) : Promise.resolve({ data: [] }),
      workspace ? api.channelLinks(workspace.id) : Promise.resolve({ data: [] }),
    ]);
    setHealth(nextHealth); setMetrics(nextMetrics); setWorkspaces(workspacePage.data); setTokens(tokenPage.data);
    setUsage(nextUsage); setSources(sourcePage.data); setLinks(linkPage.data);
  };
  const polling = usePolling(load, 5000, [api, epoch, workspace?.id]);

  const issueLink = async () => {
    if (!workspace || busy) return;
    setBusy(true); setError(undefined);
    try {
      setIssuedLink(await api.issueChannelLink(workspace.id));
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const claimLink = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !claimCode.trim() || !claimHandle.trim()) return;
    setBusy(true); setError(undefined);
    try {
      await api.claimChannelLink(claimCode.trim(), claimHandle.trim());
      setClaimCode(""); setClaimHandle("");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const revokeLink = async (code: string) => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      await api.revokeChannelLink(code);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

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

  const exportWorkspace = async () => {
    if (!workspace || busy) return;
    setBusy(true); setError(undefined);
    try {
      const job = await api.createExport(workspace.id);
      setExportInfo({ url: `${api.base}${job.url}`, sha256: job.sha256 ?? "" });
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const importWorkspace = async () => {
    if (busy || !importUrl.trim() || !importSha.trim() || !importName.trim()) return;
    setBusy(true); setError(undefined);
    try {
      const restored = await api.importWorkspace({ url: importUrl.trim(), sha256: importSha.trim(), name: importName.trim() });
      await load(); onWorkspaceCreated(restored);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const connect = async () => {
    if (!workspace || busy) return;
    setBusy(true); setError(undefined); setSample("");
    try {
      const polled = sourceKind === "gmail" || sourceKind === "email-imap" || sourceKind === "calendar" || sourceKind === "drive" || sourceKind === "notion";
      const scopeKey = sourceKind === "calendar" ? "calendar" : sourceKind === "drive" ? "drive" : sourceKind === "notion" ? "database" : "mailbox";
      const config = sourceKind === "github" ? { repo: sourceConfig.trim() || "acme/launch" }
        : sourceKind === "slack-socket" ? { channel: sourceConfig.trim() || "C1" }
        : sourceKind === "linear" ? { team: sourceConfig.trim() || "ENG" }
        : polled ? {
          [scopeKey]: sourceConfig.trim() || (scopeKey === "mailbox" ? "inbox" : "default"),
          command: sourceCommand.trim() ? sourceCommand.trim().split(/\s+/) : [],
          pollMs: 300_000,
        }
        : {};
      await api.createSource({ workspace: workspace.id, kind: sourceKind, config, allow: [] });
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const sampleFor = (source: Source): Record<string, unknown> => {
    if (source.kind === "github") {
      return {
        action: "opened",
        repository: { full_name: String(source.config.repo ?? "acme/launch") },
        pull_request: { number: 1, title: "Sample pull request", html_url: "https://github.com/acme/launch/pull/1" },
      };
    }
    if (source.kind === "slack-socket") {
      return { type: "event_callback", event: { type: "message", text: "Sample message from Slack", user: "U1", channel: String(source.config.channel ?? "C1") } };
    }
    if (source.kind === "linear") {
      return { data: { identifier: "ENG-1", title: "Sample issue", url: "https://linear.app/acme/issue/ENG-1" } };
    }
    return { text: "Sample event", kind: "message" };
  };

  const test = async (source: Source) => {
    setError(undefined); setSample("");
    try {
      const payload = sampleFor(source);
      const result = await api.ingestSource(source.id, payload);
      const disposition = result as { kind?: string; task?: string; reason?: string } | undefined;
      setSample(`${payload.action ?? payload.type ?? "event"} accepted${disposition?.kind ? ` · ${disposition.kind}` : ""}${disposition?.task ? ` · ${disposition.task}` : ""}`);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const disconnect = async (source: Source) => {
    setBusy(true); setError(undefined);
    try { await api.deleteSource(source.id); await load(); }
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
      <Panel title="Connections">
        <p className="panel-note">Point a GitHub, Slack or Linear webhook at the ingest URL, or let a Gmail source poll a command that owns its auth. Native payloads are normalized and routed through the same ambient loop.</p>
        <div className="form-row">
          <select data-testid="source-kind" value={sourceKind} onChange={(event) => {
            const kind = event.target.value as Source["kind"];
            setSourceKind(kind);
            setSourceConfig(kind === "github" ? "acme/launch"
              : kind === "slack-socket" ? "C1"
              : kind === "linear" ? "ENG"
              : kind === "gmail" || kind === "email-imap" ? "inbox"
              : kind === "calendar" ? "primary"
              : kind === "drive" ? "root"
              : kind === "notion" ? "database-id"
              : "");
            setSourceCommand(kind === "calendar" ? "gcal list --json --calendar {calendar} --after {cursor}"
              : kind === "drive" ? "gdrive list --json --folder {drive} --after {cursor}"
              : kind === "notion" ? "notion query --json --database {database} --after {cursor}"
              : "gog inbox --json --limit 25");
          }}>
            <option value="github">GitHub</option>
            <option value="slack-socket">Slack</option>
            <option value="linear">Linear</option>
            <option value="gmail">Gmail</option>
            <option value="email-imap">Email (IMAP)</option>
            <option value="calendar">Calendar</option>
            <option value="drive">Drive</option>
            <option value="notion">Notion</option>
            <option value="webhook">Webhook</option>
          </select>
          <input data-testid="source-config" value={sourceConfig} placeholder="repo, channel, team, mailbox, calendar or database" onChange={(event) => setSourceConfig(event.target.value)} />
          {(sourceKind === "gmail" || sourceKind === "email-imap" || sourceKind === "calendar" || sourceKind === "drive" || sourceKind === "notion") && (
            <input data-testid="source-command" value={sourceCommand} placeholder="command that prints JSON; {cursor}, {limit}, {calendar}, {drive}, {database} are substituted" onChange={(event) => setSourceCommand(event.target.value)} />
          )}
          <button type="button" className="btn btn-primary" data-testid="source-connect" disabled={busy || !workspace} onClick={() => void connect()}>Connect</button>
        </div>
        <div className="workspace-list">
          {sources.length === 0 ? <Empty>No connected sources.</Empty> : sources.map((source) => (
            <div key={source.id}>
              <strong>{source.kind}</strong><span>{Object.values(source.config).join(" · ")}</span>
              <code className="ingest-url">{`${api.base}/v1/sources/${source.id}/ingest${wsToken() ? `?token=${encodeURIComponent(wsToken()!)}` : ""}`}</code>
              <div className="form-row">
                <button type="button" className="btn btn-small" data-testid={`source-test-${source.kind}`} onClick={() => void test(source)}>Send test event</button>
                <button type="button" className="btn btn-small" onClick={() => void disconnect(source)}>Remove</button>
              </div>
            </div>
          ))}
        </div>
        {sample && <div className="token-secret" data-testid="source-sample">{sample}</div>}
      </Panel>
      <Panel title="Slack">
        <p className="panel-note">A Slack DM becomes a room turn only after its user claims a one-time code. The reply lands in that bot's DM and is returned to the bridge.</p>
        <div className="form-row">
          <button type="button" className="btn" data-testid="channel-link-create" disabled={busy || !workspace} onClick={() => void issueLink()}>Generate link code</button>
        </div>
        {issuedLink && (
          <div className="token-secret" data-testid="channel-link-code">
            <strong>{issuedLink.code}</strong>
            <code>expires {formatTime(issuedLink.expiresAt)}</code>
          </div>
        )}
        <form className="form-row" onSubmit={claimLink}>
          <input value={claimCode} placeholder="obot-…" data-testid="channel-claim-code" onChange={(event) => setClaimCode(event.target.value)} />
          <input value={claimHandle} placeholder="Slack user id, e.g. U0123" data-testid="channel-claim-handle" onChange={(event) => setClaimHandle(event.target.value)} />
          <button type="submit" className="btn btn-primary" data-testid="channel-claim" disabled={busy || !claimCode.trim() || !claimHandle.trim()}>Claim</button>
        </form>
        <div className="workspace-list">
          {links.length === 0 ? <Empty>No channel links.</Empty> : links.map((link) => (
            <div key={link.code} data-testid="channel-link-row">
              <strong>{link.system}</strong><span>{link.handle ?? "unclaimed"}</span><code>{link.code}</code>
              <span className="meta-faint">{link.claimedAt ? "claimed" : "open"} · {formatTime(link.expiresAt)}</span>
              <button type="button" className="btn btn-small" data-testid="channel-link-revoke" onClick={() => void revokeLink(link.code)}>Revoke</button>
            </div>
          ))}
        </div>
      </Panel>
      <Panel title="Data">
        <p className="panel-note">Export the workspace ledger, notes and config as one signed JSON file. Restore it into a fresh workspace with the same checksum.</p>
        <div className="form-row">
          <button type="button" className="btn" data-testid="export-workspace" disabled={busy || !workspace} onClick={() => void exportWorkspace()}>Export workspace</button>
        </div>
        {exportInfo && (
          <div className="token-secret" data-testid="export-info">
            <strong>Download and checksum</strong>
            <code>{exportInfo.url}</code>
            <code>{exportInfo.sha256}</code>
          </div>
        )}
        <div className="form-row">
          <input value={importUrl} placeholder="Export URL" onChange={(event) => setImportUrl(event.target.value)} />
          <input value={importSha} placeholder="sha256" onChange={(event) => setImportSha(event.target.value)} />
          <input value={importName} placeholder="New workspace name" onChange={(event) => setImportName(event.target.value)} />
          <button type="button" className="btn" data-testid="import-workspace" disabled={busy || !importUrl.trim() || !importSha.trim() || !importName.trim()} onClick={() => void importWorkspace()}>Import</button>
        </div>
      </Panel>
      <Panel title="Usage">
        <div className="key-value"><span>Window</span><span>{usage ? `${usage.period.from.slice(0, 10)} → ${usage.period.to.slice(0, 10)}` : "—"}</span></div>
        <div className="key-value"><span>Runs / router decisions</span><span data-testid="settings-usage">{usage?.router.decisions ?? 0} · p95 {usage?.router.p95Ms ?? 0} ms</span></div>
        <div className="key-value"><span>Cost</span><span>{usage ? `$${usage.total.amount.toFixed(4)} ${usage.total.currency}` : "—"}</span></div>
        <div className="component-list">
          {usage?.byAgent.slice(0, 6).map((row) => <div key={row.agent}><span>{row.agent}</span><span>{row.runs} runs</span><span>${row.cost.amount.toFixed(4)}</span></div>)}
        </div>
      </Panel>
      <Panel title="Metrics"><pre className="metrics" data-testid="settings-metrics">{metrics || "No metrics loaded."}</pre></Panel>
    </div>
  );
}
