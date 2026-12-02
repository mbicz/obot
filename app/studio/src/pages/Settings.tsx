import { useState, type FormEvent } from "react";
import type { Delivery, Health, NotificationPrefs, OutboundWebhook, Source, Token, Usage, Workspace } from "../../../../contract/index.ts";
import { wsToken, type ApiClient, type ChannelLink, type PairedDevice, type PairingOffer, type PluginInfo } from "../api.ts";
import { qrSvg } from "../qr.ts";
import { randomId } from "../ids.ts";
import { addServer, loadServerStore, normalizeApi, removeServer, saveServerStore, setActive, type ServerProfile } from "../servers.ts";
import { Empty, ErrorLine, Panel, StateBadge, formatTime, humanize, usePolling } from "../ui.tsx";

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
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [links, setLinks] = useState<ChannelLink[]>([]);
  const [issuedLink, setIssuedLink] = useState<ChannelLink>();
  const [claimCode, setClaimCode] = useState("");
  const [claimHandle, setClaimHandle] = useState("");
  const [pluginId, setPluginId] = useState("");
  const [configFields, setConfigFields] = useState<Record<string, string>>({});
  const [channelPlugin, setChannelPlugin] = useState("");
  const [serverStore, setServerStore] = useState(loadServerStore());
  const [serverName, setServerName] = useState("");
  const [serverApi, setServerApi] = useState("");
  const [serverToken, setServerToken] = useState("");
  const [serverNote, setServerNote] = useState("");
  const [pairingOffer, setPairingOffer] = useState<PairingOffer>();
  const [pairingName, setPairingName] = useState("");
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [pairingFingerprint, setPairingFingerprint] = useState("");
  const [sample, setSample] = useState("");
  const [exportInfo, setExportInfo] = useState<{ url: string; sha256: string }>();
  const [importUrl, setImportUrl] = useState("");
  const [importSha, setImportSha] = useState("");
  const [importName, setImportName] = useState("Restored workspace");
  const [budgetAmount, setBudgetAmount] = useState("");
  const [budgetWarn, setBudgetWarn] = useState("80");
  const [budgetMode, setBudgetMode] = useState<"pause" | "notify">("pause");
  const [webhooks, setWebhooks] = useState<OutboundWebhook[]>([]);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookEvents, setWebhookEvents] = useState("entry.appended, task.updated");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [prefs, setPrefs] = useState<NotificationPrefs>({ channels: [] });
  const [notifyPlugin, setNotifyPlugin] = useState("");
  const [notifyTarget, setNotifyTarget] = useState("");

  const load = async () => {
    const [nextHealth, nextMetrics, workspacePage, tokenPage, nextUsage, sourcePage, linkPage, pluginPage, pairingPage] = await Promise.all([
      api.health(), api.metrics(), api.workspaces(), api.tokens(), api.usage(workspace?.id),
      workspace ? api.sources(workspace.id) : Promise.resolve({ data: [] }),
      workspace ? api.channelLinks(workspace.id) : Promise.resolve({ data: [] }),
      api.plugins(),
      api.pairingDevices(),
    ]);
    const [hookPage, deliveryPage, nextPrefs] = await Promise.all([
      api.webhooks(), api.outbox(), api.notifications(),
    ]);
    setHealth(nextHealth); setMetrics(nextMetrics); setWorkspaces(workspacePage.data); setTokens(tokenPage.data);
    setUsage(nextUsage); setSources(sourcePage.data); setLinks(linkPage.data); setPlugins(pluginPage.data);
    setDevices(pairingPage.data); setPairingFingerprint(pairingPage.fingerprint);
    setWebhooks(hookPage.data); setDeliveries(deliveryPage.data.slice(0, 8)); setPrefs(nextPrefs);
    if (!pluginId && pluginPage.data[0]) setPluginId(pluginPage.data[0].id);
    if (!channelPlugin) setChannelPlugin(pluginPage.data.find((plugin) => plugin.channel)?.id ?? "");
  };
  const polling = usePolling(load, 5000, [api, epoch, workspace?.id]);
  const budgetRow = usage?.budgets.find((row) => row.scope === "workspace" && row.id === workspace?.id);

  const saveBudget = async () => {
    if (!workspace) return;
    setBusy(true);
    setError(undefined);
    try {
      const amount = Number(budgetAmount);
      if (!Number.isFinite(amount) || amount < 0) throw new Error("Budget must be a non-negative number");
      await api.patch(`/v1/workspaces/${encodeURIComponent(workspace.id)}`, {
        budget: {
          monthly: { amount, currency: "USD" },
          warnAt: Number(budgetWarn) || 80,
          onExhausted: budgetMode,
        },
      });
      await load();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  const addWebhook = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const events = webhookEvents.split(",").map((event) => event.trim()).filter(Boolean);
      const created = await api.createWebhook({ url: webhookUrl.trim(), events });
      setWebhookSecret(created.secret);
      setWebhookUrl("");
      await load();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  const removeWebhook = async (id: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.deleteWebhook(id);
      await load();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  const retryDelivery = async (id: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.retryDelivery(id);
      await load();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  const saveChannels = async (channels: NotificationPrefs["channels"]) => {
    setBusy(true);
    setError(undefined);
    try {
      setPrefs(await api.saveNotifications({ ...prefs, channels }));
      await load();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  const clearBudget = async () => {
    if (!workspace) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.patch(`/v1/workspaces/${encodeURIComponent(workspace.id)}`, { budget: null });
      await load();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  const selectedPlugin = plugins.find((plugin) => plugin.id === pluginId);
  const channelPlugins = plugins.filter((plugin) => plugin.channel);

  const issueLink = async () => {
    if (!workspace || !channelPlugin || busy) return;
    setBusy(true); setError(undefined);
    try {
      setIssuedLink(await api.issueChannelLink(workspace.id, channelPlugin));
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

  const addServerProfile = () => {
    const apiUrl = normalizeApi(serverApi);
    if (!apiUrl) { setError("Server URL must be an http(s) URL"); return; }
    const profile: ServerProfile = {
      id: randomId("srv"),
      name: serverName.trim() || new URL(apiUrl).host,
      api: apiUrl,
      ...(serverToken.trim() ? { token: serverToken.trim() } : {}),
    };
    const next = addServer(serverStore, profile);
    saveServerStore(next);
    setServerStore(next);
    setServerName(""); setServerApi(""); setServerToken("");
    setServerNote("Saved. Choose Use to connect.");
  };

  const activateServer = (id: string) => {
    const next = setActive(serverStore, id);
    saveServerStore(next);
    setServerStore(next);
    setServerNote("Active. Reload to connect.");
  };

  const removeServerProfile = (id: string) => {
    const next = removeServer(serverStore, id);
    saveServerStore(next);
    setServerStore(next);
  };

  const createPairing = async () => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      setPairingOffer(await api.createPairing(pairingName.trim() || undefined));
      setPairingName("");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const revokeDevice = async (id: string) => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      await api.revokePairing(id);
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
    if (!workspace || !selectedPlugin || busy) return;
    setBusy(true); setError(undefined); setSample("");
    try {
      const config: Record<string, unknown> = {};
      for (const field of selectedPlugin.config) {
        const value = configFields[field.key]?.trim();
        if (!value) continue;
        config[field.key] = field.type === "number" ? Number(value)
          : field.type === "argv" ? value.split(/\s+/)
            : value;
      }
      await api.createSource({ workspace: workspace.id, plugin: selectedPlugin.id, config, allow: [] });
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  const test = async (source: Source) => {
    setError(undefined); setSample("");
    try {
      const preview = await api.testSource(source.id);
      const result = await api.ingestSource(source.id, preview.sample ?? { text: "Sample context" }) as {
        status?: string; count?: number; outcome?: { kind?: string }; reason?: string;
      };
      setSample(`${preview.plugin ?? source.plugin}: ${result.status ?? "accepted"}${result.count ? ` · ${result.count}` : ""}${result.outcome?.kind ? ` · ${result.outcome.kind}` : ""}${result.reason ? ` · ${result.reason}` : ""}`);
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
    <div className="content-page settings-page">
      <div className="page-intro"><div><h2>Settings</h2><p>Endpoint, health and workspace administration.</p></div></div>
      <ErrorLine>{error ?? polling.error}</ErrorLine>
      <div className="settings-grid">
        <div className="settings-col">
        <Panel title="Connection">
          <div className="key-value"><span>Management API</span><code data-testid="settings-api">{api.base}</code></div>
          <div className="key-value"><span>Session API (AHP 1.1)</span><code data-testid="settings-ahp">{ahpUrl}</code></div>
          <div className="key-value"><span>AHP transport</span><StateBadge state={ahpStatus} /></div>
        </Panel>
        <Panel title="Security">
          <div className="key-value"><span><label htmlFor="owner-token">Bearer token</label></span><input id="owner-token" value={tokenDraft} aria-label="Bearer token" placeholder="Paste a token or leave empty for local open mode" onChange={(event) => setTokenDraft(event.target.value)} /></div>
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
            {tokens.length === 0 ? <Empty loading={polling.loading}>No tokens. Local open mode is active.</Empty> : tokens.map((token) => (
              <div key={token.id}>
                <strong>{token.name}</strong><span>{token.kind}</span><span>{token.scopes.join(", ")}</span>
                <button type="button" className="btn btn-small" onClick={() => void revoke(token)}>Revoke</button>
              </div>
            ))}
          </div>
        </Panel>
        <Panel title="Servers">
          <p className="panel-note">Run this Studio against a server on another host. A profile is a base URL and an optional bearer token; nothing is discovered or proxied by a third party.</p>
          <div className="key-value"><span>Current API</span><code data-testid="server-current">{api.base}</code></div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="server-name">Name</label>
              <input id="server-name" value={serverName} placeholder="Home server" data-testid="server-name" onChange={(event) => setServerName(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="server-api">API URL</label>
              <input id="server-api" value={serverApi} placeholder="https://obot.example.com" data-testid="server-api" onChange={(event) => setServerApi(event.target.value)} />
            </div>
          </div>
          <div className="form-row field-action">
            <div className="field field-grow">
              <label htmlFor="server-token">Bearer token <span className="field-optional">optional on loopback</span></label>
              <input id="server-token" value={serverToken} placeholder="Paste a token" type="password" data-testid="server-token" onChange={(event) => setServerToken(event.target.value)} />
            </div>
            <button type="button" className="btn" data-testid="server-add" disabled={!serverApi.trim()} onClick={addServerProfile}>Add server</button>
          </div>
          {serverNote && (
            <div className="token-secret" data-testid="server-note">
              {serverNote}
              <button type="button" className="btn btn-small" data-testid="server-reload" onClick={() => window.location.reload()}>Reload</button>
            </div>
          )}
          <div className="workspace-list">
            {serverStore.profiles.length === 0 ? <Empty>No saved servers.</Empty> : serverStore.profiles.map((profile) => (
              <div key={profile.id} data-testid="server-row">
                <strong>{profile.name}</strong><code>{profile.api}</code>
                <span className="meta-faint">{profile.id === serverStore.active ? "active" : profile.token ? "token saved" : "no token"}</span>
                <button type="button" className="btn btn-small" data-testid="server-activate" onClick={() => activateServer(profile.id)}>Use</button>
                <button type="button" className="btn btn-small" data-testid="server-remove" onClick={() => removeServerProfile(profile.id)}>Remove</button>
              </div>
            ))}
          </div>
        </Panel>
        <Panel title="Devices">
          <p className="panel-note">Pair a native app with a one-time QR link. The code is single-use; the app and server derive an X25519 key and seal frames with AES-256-GCM, so a relay or discovery service sees only ciphertext. Server fingerprint <code data-testid="pairing-fingerprint">{pairingFingerprint || "…"}</code>.</p>
          <div className="form-row field-action">
            <div className="field field-grow">
              <label htmlFor="pairing-name">Device name</label>
              <input id="pairing-name" value={pairingName} placeholder="e.g. iPhone" data-testid="pairing-name" onChange={(event) => setPairingName(event.target.value)} />
            </div>
            <button type="button" className="btn" data-testid="pairing-create" disabled={busy} onClick={() => void createPairing()}>Pair a device</button>
          </div>
          {pairingOffer && (
            <div className="token-secret" data-testid="pairing-offer">
              <div
                className="pairing-qr"
                data-testid="pairing-qr"
                dangerouslySetInnerHTML={{ __html: qrSvg(pairingOffer.qr) }}
              />
              <code>{pairingOffer.qr}</code>
              <code>code {pairingOffer.code} · expires {formatTime(pairingOffer.expiresAt)} · fingerprint {pairingOffer.fingerprint}</code>
            </div>
          )}
          <div className="workspace-list">
            {devices.length === 0 ? <Empty loading={polling.loading}>No paired devices.</Empty> : devices.map((device) => (
              <div key={device.id} data-testid="pairing-device">
                <strong>{device.name}</strong><span>{device.fingerprint}</span>
                <span className="meta-faint">{device.revokedAt ? "revoked" : "paired"} · {formatTime(device.createdAt)}</span>
                <button type="button" className="btn btn-small" data-testid="pairing-revoke" onClick={() => void revokeDevice(device.id)}>Revoke</button>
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
          <div className="field-row">
            <div className="field">
              <label htmlFor="import-url">Snapshot URL</label>
              <input id="import-url" value={importUrl} placeholder="https://…/snapshot.json" onChange={(event) => setImportUrl(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="import-sha">SHA-256</label>
              <input id="import-sha" value={importSha} placeholder="Checksum from export" onChange={(event) => setImportSha(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="import-name">Workspace name</label>
              <input id="import-name" value={importName} placeholder="Restored workspace" onChange={(event) => setImportName(event.target.value)} />
            </div>
          </div>
          <div className="form-row">
            <button type="button" className="btn" data-testid="import-workspace" disabled={busy || !importUrl.trim() || !importSha.trim() || !importName.trim()} onClick={() => void importWorkspace()}>Import workspace</button>
          </div>
        </Panel>
        <Panel title="Usage">
          <div className="key-value"><span>Window</span><span>{usage ? `${usage.period.from.slice(0, 10)} → ${usage.period.to.slice(0, 10)}` : "—"}</span></div>
          <div className="key-value"><span>Runs / router decisions</span><span data-testid="settings-usage">{usage?.router.decisions ?? 0} · p95 {usage?.router.p95Ms ?? 0} ms</span></div>
          <div className="key-value"><span>Cost</span><span>{usage ? `$${usage.total.amount.toFixed(4)} ${usage.total.currency}` : "—"}</span></div>
          <div className="component-list">
            {usage?.byAgent.slice(0, 6).map((row) => <div key={row.agent}><span>{row.agent}</span><span>{row.runs} runs</span><span>${row.cost.amount.toFixed(4)}</span></div>)}
          </div>
          <div className="budget-block">
            <div className="key-value">
              <span>Budget used</span>
              <span data-testid="budget-state">{budgetRow ? `${Math.round(budgetRow.used * 100)}% · ${budgetRow.state}` : "none"}</span>
            </div>
            {budgetRow && (
              <div className="budget-meter" role="progressbar" aria-label="Budget used"
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(budgetRow.used * 100)}>
                <span style={{ width: `${Math.min(100, Math.round(budgetRow.used * 100))}%` }} className={`budget-fill budget-${budgetRow.state}`} />
              </div>
            )}
            <div className="field-row">
              <div className="field">
                <label htmlFor="budget-amount">Monthly budget (USD)</label>
                <input id="budget-amount" data-testid="budget-amount" inputMode="decimal" value={budgetAmount} placeholder="e.g. 250" onChange={(event) => setBudgetAmount(event.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="budget-warn">Warn at (%)</label>
                <input id="budget-warn" data-testid="budget-warn" inputMode="numeric" value={budgetWarn} placeholder="80" onChange={(event) => setBudgetWarn(event.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="budget-mode">At the limit</label>
                <select id="budget-mode" data-testid="budget-mode" value={budgetMode} onChange={(event) => setBudgetMode(event.target.value === "notify" ? "notify" : "pause")}>
                  <option value="pause">Pause new work</option>
                  <option value="notify">Keep going and notify</option>
                </select>
              </div>
            </div>
            <div className="form-row">
              <button type="button" className="btn btn-primary" data-testid="budget-save" disabled={busy || !workspace || !budgetAmount.trim()} onClick={() => void saveBudget()}>Save budget</button>
              <button type="button" className="btn" data-testid="budget-clear" disabled={busy || !budgetRow} onClick={() => void clearBudget()}>Clear</button>
            </div>
            <p className="panel-note">Cost is estimated from tokens at the configured price. Above the warn threshold the cheap model answers; at the limit the budget either pauses new turns and runs or keeps going and writes one notice.</p>
          </div>
        </Panel>
        <Panel title="Metrics"><pre className="metrics" data-testid="settings-metrics">{metrics || "No metrics loaded."}</pre></Panel>
        </div>
        <div className="settings-col">
        <Panel title="Health">
          <div className="key-value"><span>Backend</span><StateBadge state={health?.status ?? "unknown"} /></div>
          <div className="key-value"><span>Needs you</span><span>{health?.openAttention ?? "—"}</span></div>
          <div className="key-value"><span>Stuck runs</span><span>{health?.stuckRuns ?? "—"}</span></div>
          <div className="component-list" data-testid="settings-health">{health?.components.map((component) => <div key={`${component.kind}-${component.id}`}><StateBadge state={component.status} /><span>{component.kind}</span><span>{component.detail}</span></div>)}</div>
        </Panel>
        <Panel title="Workspaces">
          <form className="form-row field-action" onSubmit={create}>
            <div className="field field-grow">
              <label htmlFor="workspace-name">New workspace</label>
              <input id="workspace-name" data-testid="workspace-name" value={name} placeholder="Name" onChange={(e) => setName(e.target.value)} />
            </div>
            <button className="btn btn-primary" data-testid="workspace-create" disabled={busy || !name.trim()}>Create</button>
            <button type="button" className="btn" data-testid="workspace-demo" disabled={busy} onClick={() => void demo()}>Load demo</button>
          </form>
          <div className="workspace-list">{workspaces.length === 0 ? <Empty loading={polling.loading}>No workspaces.</Empty> : workspaces.map((workspace) => <div key={workspace.id}><strong>{workspace.name}</strong><span>{workspace.kind}</span><code>{workspace.id}</code></div>)}</div>
        </Panel>
        <Panel title="Connections">
          <p className="panel-note">Sources are plugins. A plugin turns its own input into generic context; the core only routes that context through the ambient loop. Drop a module in the plugins directory to add one.</p>
          <div className="form-row field-action">
            <div className="field field-grow">
              <label htmlFor="source-plugin">Source</label>
              <select id="source-plugin" data-testid="source-plugin" aria-label="Source plugin" value={pluginId} onChange={(event) => {
                setPluginId(event.target.value);
                setConfigFields({});
              }}>
                {plugins.length === 0 && <option value="">No plugins loaded</option>}
                {plugins.map((plugin) => (
                  <option key={plugin.id} value={plugin.id}>{plugin.name} · {plugin.mode}</option>
                ))}
              </select>
            </div>
            <button type="button" className="btn btn-primary" data-testid="source-connect" disabled={busy || !workspace || !selectedPlugin} onClick={() => void connect()}>Connect</button>
          </div>
          {selectedPlugin && (
            <>
              {selectedPlugin.description && <p className="panel-note">{selectedPlugin.description}</p>}
              <div className="field-row">
                {selectedPlugin.config.map((field) => (
                  <div className="field" key={field.key}>
                    <label htmlFor={`source-config-${field.key}`}>{field.label ?? humanize(field.key)}</label>
                    <input
                      id={`source-config-${field.key}`}
                      data-testid={`source-config-${field.key}`}
                      aria-label={field.label ?? field.key}
                      type={field.secret ? "password" : "text"}
                      value={configFields[field.key] ?? ""}
                      placeholder={field.placeholder ?? field.label ?? field.key}
                      onChange={(event) => setConfigFields((current) => ({ ...current, [field.key]: event.target.value }))}
                    />
                  </div>
                ))}
              </div>
            </>
          )}
          <div className="workspace-list">
            {sources.length === 0 ? <Empty loading={polling.loading}>No connected sources.</Empty> : sources.map((source) => (
              <div key={source.id}>
                <strong>{source.plugin}</strong><span>{Object.values(source.config).join(" · ")}</span>
                <code className="ingest-url">{`${api.base}/v1/sources/${source.id}/ingest${wsToken() ? `?token=${encodeURIComponent(wsToken()!)}` : ""}`}</code>
                <div className="form-row">
                  <button type="button" className="btn btn-small" data-testid={`source-test-${source.plugin}`} onClick={() => void test(source)}>Send test event</button>
                  <button type="button" className="btn btn-small" onClick={() => void disconnect(source)}>Remove</button>
                </div>
              </div>
            ))}
          </div>
          {sample && <div className="token-secret" data-testid="source-sample">{sample}</div>}
        </Panel>
        <Panel title="Channels">
          <p className="panel-note">A channel message becomes a room turn only after its sender claims a one-time code. The reply lands in that bot's DM and is returned to the bridge.</p>
          <div className="form-row field-action">
            <div className="field field-grow">
              <label htmlFor="channel-plugin">Channel</label>
              <select id="channel-plugin" data-testid="channel-plugin" value={channelPlugin} onChange={(event) => setChannelPlugin(event.target.value)}>
                {channelPlugins.length === 0 && <option value="">No channel plugins</option>}
                {channelPlugins.map((plugin) => <option key={plugin.id} value={plugin.id}>{plugin.name}</option>)}
              </select>
            </div>
            <button type="button" className="btn" data-testid="channel-link-create" disabled={busy || !workspace || !channelPlugin} onClick={() => void issueLink()}>Generate link code</button>
          </div>
          {issuedLink && (
            <div className="token-secret" data-testid="channel-link-code">
              <strong>{issuedLink.code}</strong>
              <code>expires {formatTime(issuedLink.expiresAt)}</code>
            </div>
          )}
          <form className="field-row" onSubmit={claimLink}>
            <div className="field">
              <label htmlFor="channel-claim-code">Link code</label>
              <input id="channel-claim-code" value={claimCode} placeholder="obot-…" data-testid="channel-claim-code" onChange={(event) => setClaimCode(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="channel-claim-handle">Channel user id</label>
              <input id="channel-claim-handle" value={claimHandle} placeholder="e.g. U0123ABC" data-testid="channel-claim-handle" onChange={(event) => setClaimHandle(event.target.value)} />
            </div>
            <div className="form-row">
              <button type="submit" className="btn btn-primary" data-testid="channel-claim" disabled={busy || !claimCode.trim() || !claimHandle.trim()}>Claim</button>
            </div>
          </form>
          <div className="workspace-list">
            {links.length === 0 ? <Empty loading={polling.loading}>No channel links.</Empty> : links.map((link) => (
              <div key={link.code} data-testid="channel-link-row">
                <strong>{link.plugin}</strong><span>{link.handle ?? "unclaimed"}</span><code>{link.code}</code>
                <span className="meta-faint">{link.claimedAt ? "claimed" : "open"} · {formatTime(link.expiresAt)}</span>
                <button type="button" className="btn btn-small" data-testid="channel-link-revoke" onClick={() => void revokeLink(link.code)}>Revoke</button>
              </div>
            ))}
          </div>
        </Panel>
        <Panel title="Outbound webhooks">
          <p className="panel-note">Every published server event is queued before it is POSTed, signed as standard webhooks: <code>HMAC-SHA256(secret, id.timestamp.body)</code>. A failed delivery retries with backoff and can be retried by hand.</p>
          <div className="component-list" data-testid="webhook-list">
            {webhooks.length === 0 ? <Empty loading={polling.loading}>No webhooks. Events stay local.</Empty> : webhooks.map((hook) => (
              <div key={hook.id} data-testid="webhook-row">
                <StateBadge state={hook.state === "active" ? "ok" : hook.state === "failing" ? "degraded" : "unknown"} />
                <span>{hook.url}</span>
                <span>{hook.events.join(", ")}</span>
                <code>{hook.secretFingerprint}</code>
                <button type="button" className="btn btn-small" data-testid="webhook-remove" disabled={busy} onClick={() => void removeWebhook(hook.id)}>Remove</button>
              </div>
            ))}
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="webhook-url">Endpoint URL</label>
              <input id="webhook-url" data-testid="webhook-url" value={webhookUrl} placeholder="https://example.com/hook" onChange={(event) => setWebhookUrl(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="webhook-events">Events</label>
              <input id="webhook-events" data-testid="webhook-events" value={webhookEvents} placeholder="entry.appended, task.updated" onChange={(event) => setWebhookEvents(event.target.value)} />
            </div>
          </div>
          <div className="form-row">
            <button type="button" className="btn btn-primary" data-testid="webhook-create" disabled={busy || !webhookUrl.trim()} onClick={() => void addWebhook()}>Add webhook</button>
          </div>
          {webhookSecret && (
            <div className="token-secret" data-testid="webhook-secret">
              <strong>Signing secret, shown once</strong>
              <code>{webhookSecret}</code>
            </div>
          )}
          <div className="component-list" data-testid="outbox-list">
            {deliveries.length === 0 ? <Empty loading={polling.loading}>Nothing has been sent yet.</Empty> : deliveries.map((delivery) => (
              <div key={delivery.id} data-testid="outbox-row">
                <StateBadge state={delivery.state} />
                <span>{delivery.text}</span>
                <span>{delivery.channel.address}</span>
                <span>{delivery.attempts} attempts</span>
                {delivery.state !== "delivered" && (
                  <button type="button" className="btn btn-small" data-testid="outbox-retry" disabled={busy} onClick={() => void retryDelivery(delivery.id)}>Retry</button>
                )}
              </div>
            ))}
          </div>
        </Panel>
        <Panel title="Notifications">
          <p className="panel-note">Where urgent work reaches the owner. Channels are plugins; quiet hours suppress everything except urgent items.</p>
          <div className="component-list" data-testid="channel-list">
            {prefs.channels.length === 0 ? <Empty loading={polling.loading}>No notification channels.</Empty> : prefs.channels.map((channel, index) => (
              <div key={`${channel.plugin}-${channel.target}`} data-testid="channel-row">
                <span>{channel.plugin}</span>
                <span>{channel.target}</span>
                <span>{channel.minUrgency}</span>
                <button type="button" className="btn btn-small" disabled={busy}
                  onClick={() => void saveChannels(prefs.channels.filter((_, position) => position !== index))}>Remove</button>
              </div>
            ))}
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="notify-plugin">Plugin</label>
              <input id="notify-plugin" data-testid="notify-plugin" value={notifyPlugin} placeholder="slack" onChange={(event) => setNotifyPlugin(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="notify-target">Target</label>
              <input id="notify-target" data-testid="notify-target" value={notifyTarget} placeholder="D1 or an address" onChange={(event) => setNotifyTarget(event.target.value)} />
            </div>
          </div>
          <div className="form-row">
            <button type="button" className="btn" data-testid="notify-add" disabled={busy || !notifyPlugin.trim() || !notifyTarget.trim()}
              onClick={() => void saveChannels([...prefs.channels, { plugin: notifyPlugin.trim(), target: notifyTarget.trim(), minUrgency: "action" }])}>Add channel</button>
          </div>
        </Panel>
        </div>
      </div>
    </div>
  );
}
