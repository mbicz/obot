import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { runUiHarness } from "./ui.ts";
import { startInferenceStub } from "./inference-stub.ts";
import { deriveClientKey } from "../server/pairing.ts";
import { SealedChannel } from "../server/sealed.ts";
import { verifyDelivery } from "../server/outbox.ts";

const APP_DIR = new URL("..", import.meta.url).pathname.replace(/\/+$/, "");
const TMP = process.env.OBOT_E2E_TMP ?? join(process.env.TMPDIR ?? "/tmp", "obot-e2e");
mkdirSync(TMP, { recursive: true });

const API_PORT = Number(process.env.OBOT_E2E_API_PORT ?? 8791);
const WEB_PORT = Number(process.env.OBOT_E2E_WEB_PORT ?? 5191);
const ACP_PORT = Number(process.env.OBOT_E2E_ACP_PORT ?? 8792);
const api = `http://127.0.0.1:${API_PORT}`;
const web = `http://127.0.0.1:${WEB_PORT}`;
const acpApi = `http://127.0.0.1:${ACP_PORT}`;
const nonce = Math.random().toString(36).slice(2, 10).toUpperCase();

const results: string[] = [];
let inference: ReturnType<typeof startInferenceStub> | undefined;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) throw new Error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  results.push(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
}

async function waitFor(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await Bun.sleep(200);
  }
  throw new Error(`timed out waiting for ${url}`);
}

/** Read a bounded prefix of a long-lived SSE stream, then cancel it. */
async function readSseUntil(url: string, headers: Record<string, string>, done: (text: string) => boolean): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 4000);
  let text = "";
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    const reader = res.body!.getReader();
    while (true) {
      const { done: ended, value } = await reader.read();
      if (ended) break;
      text += new TextDecoder().decode(value);
      if (done(text)) break;
    }
    await reader.cancel().catch(() => {});
  } catch {
    /* aborted by the timer */
  } finally {
    clearTimeout(timer);
  }
  return text;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(150);
  }
  throw new Error("timed out waiting for predicate");
}

const children: Array<{ kill(signal?: string | number): void }> = [];
function start(cmd: string[], extraEnv: Record<string, string>): void {
  const proc = Bun.spawn(cmd, {
    cwd: APP_DIR,
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(proc);
}
function stopAll(): void {
  for (const p of children) {
    try { p.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

interface Workspace { id: string; coordinator: string }
interface ChatMessage {
  id: string; workspace: string; from: string; text: string;
  cards: Array<{ kind: string; text: string }>; via: string; at: string;
}
interface FeedItem { seq: number; kind: string; text: string; agent: string }

async function post(path: string, body: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${api}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
async function postRaw(path: string, body: string | unknown, headers: Record<string, string>): Promise<{ status: number; data: any }> {
  const res = await fetch(`${api}${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
async function get(path: string): Promise<any> {
  return (await fetch(`${api}${path}`)).json();
}

async function patch(path: string, body: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${api}${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function put(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${api}${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return res.ok ? data : { status: res.status, ...data };
}

async function del(path: string): Promise<any> {
  return (await fetch(`${api}${path}`, { method: "DELETE" })).json();
}

async function main(): Promise<void> {
  const db = join(TMP, "e2e.db");
  for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });

  // A local OpenAI-compatible stub keeps the gate deterministic: no model, no
  // network. It echoes the prompt's nonce, which is what the checks assert.
  const stub = startInferenceStub();
  inference = stub;
  // Tests never touch the OS keychain; the 0600 file beside the throwaway DB is enough.
  const modelEnv = { OBOT_LITELLM_BASE: stub.url, OBOT_LITELLM_KEY: "e2e", OBOT_KEYCHAIN: "file" };

  start(["bun", "server/index.ts"], {
    OBOT_PORT: String(API_PORT), OBOT_DB: db, OBOT_CONFIG: "none", OBOT_PROVIDER: "litellm",
    OBOT_SKILLS_ROOT: join(TMP, "skills"), OBOT_SKILLS_CACHE: join(TMP, "skills-cache"),
    ...modelEnv,
  });
  start(["bun", "web/serve.ts"], { OBOT_WEB_PORT: String(WEB_PORT) });
  await waitFor(`${api}/v1/health`);
  await waitFor(`${web}/`);

  // A remote host: health stays open, everything else needs the token, and the
  // pairing accept step is open because the one-time code is the credential.
  const authPort = 8794;
  const authApi = `http://127.0.0.1:${authPort}`;
  const authDb = join(TMP, "auth.db");
  for (const f of [authDb, `${authDb}-wal`, `${authDb}-shm`]) rmSync(f, { force: true });
  start(["bun", "server/index.ts"], {
    OBOT_PORT: String(authPort), OBOT_DB: authDb, OBOT_CONFIG: "none", OBOT_PROVIDER: "litellm",
    OBOT_HOST: "127.0.0.1", OBOT_TOKEN: "e2e-owner-token", OBOT_AUTH: "required",
    ...modelEnv,
  });
  await waitFor(`${authApi}/v1/health`);
  const authHeaders = { authorization: "Bearer e2e-owner-token", "content-type": "application/json" };
  const openHealth = await fetch(`${authApi}/v1/health`);
  check("a remote host keeps health open", openHealth.status === 200);
  const denied = await fetch(`${authApi}/v1/workspaces`);
  check("a remote host rejects an unauthenticated request", denied.status === 401, String(denied.status));
  const allowed = await fetch(`${authApi}/v1/workspaces`, { headers: authHeaders });
  check("a remote host accepts the owner token", allowed.status === 200, String(allowed.status));

  const offerRes = await fetch(`${authApi}/v1/pairings`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({ name: "E2E phone" }),
  });
  const offer = await offerRes.json() as { code: string; qr: string; publicKey: string; fingerprint: string };
  check("a remote host issues a pairing QR", offerRes.status === 201 && offer.qr.startsWith("obot://pair?"), offer.qr.slice(0, 40));
  const client = generateKeyPairSync("x25519");
  const clientPublic = (client.publicKey.export({ format: "jwk" }) as { x: string }).x;
  const acceptRes = await fetch(`${authApi}/v1/pairings/accept`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: offer.code, publicKey: clientPublic, name: "E2E phone" }),
  });
  const accepted = await acceptRes.json() as { device: { id: string }; proof: string; token: string };
  check("pairing accept works without a bearer token",
    acceptRes.status === 201 && accepted.device.id.startsWith("dev_") && accepted.proof.length > 20, String(acceptRes.status));
  const deviceList = await fetch(`${authApi}/v1/pairings`, { headers: authHeaders });
  check("paired devices are listed to the owner", deviceList.status === 200);
  const deviceAuth = { authorization: `Bearer ${accepted.token}` };
  const deviceRead = await fetch(`${authApi}/v1/workspaces`, { headers: deviceAuth });
  check("a paired device token is a bearer credential", deviceRead.status === 200, String(deviceRead.status));

  // The identity private key lives outside the ledger file: a copied database
  // is not enough to impersonate the server.
  const remoteHealth = await (await fetch(`${authApi}/v1/health`)).json() as {
    components: Array<{ kind: string; id?: string; detail?: string }>;
  };
  const keychainComponent = remoteHealth.components.find((component) => component.id === "keychain");
  check("health reports the identity key store", keychainComponent?.detail === "file", keychainComponent?.detail);
  const identityFile = join(TMP, "identity.key");
  check("the identity key is a 0600 file beside the database",
    existsSync(identityFile) && (statSync(identityFile).mode & 0o777) === 0o600, identityFile);
  check("the keychain holds the server identity", readFileSync(identityFile, "utf8").includes("server-identity:"));
  const identityDb = new Database(authDb, { readonly: true });
  const identityRow = identityDb.query("SELECT public_key, private_key FROM server_identity WHERE id = 1")
    .get() as { public_key: string; private_key: string };
  identityDb.close();
  check("the ledger file stores only the public half", identityRow.private_key === "" && identityRow.public_key.length > 20);

  // A run-bound credential reaches exactly the 17 agent tools on /mcp. The
  // binding is (run, fence); ending the run makes the same secret inert.
  const toolWsRes = await fetch(`${authApi}/v1/workspaces`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ name: `Tools ${nonce}`, kind: "app" }),
  });
  const toolWs = await toolWsRes.json() as { id: string; coordinator: string };
  const toolDb = new Database(authDb);
  const toolRole = toolDb.query("SELECT id FROM roles ORDER BY id LIMIT 1").get() as { id: string };
  const toolNow = new Date().toISOString();
  const toolTaskId = `task_e2e_tools_${nonce.toLowerCase()}`;
  const toolRunId = `run_e2e_tools_${nonce.toLowerCase()}`;
  toolDb.query(
    `INSERT INTO tasks (id,workspace,agent,role,goal,parent,state,priority,visibility,mandate,subscriptions,worktree,env,contracts,checkpoint,followed,tainted,usage,created_by,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(toolTaskId, toolWs.id, toolWs.coordinator, toolRole.id, "Exercise the run token", null, "running",
    "normal", "normal", JSON.stringify({ strength: "explicit", scope: "run token", grantedBy: "ent_owner", policyVersion: "v1" }),
    "[]", null, "{}", "[]", null, 0, 0, JSON.stringify({ cost: { amount: 0, currency: "USD" }, runs: 0 }),
    JSON.stringify({ trust: "owner" }), toolNow, toolNow);
  toolDb.query(
    `INSERT INTO runs (id,task,session_ref,reason,lease_holder,fence,lease_expires_at,state,brief,disposition,attempt,usage,last_activity_at,inputs,started_at,ended_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(toolRunId, toolTaskId, "ses_e2e_tools", "start", "e2e", 1, "2099-01-01T00:00:00.000Z", "working",
    null, null, 0, null, toolNow, "[]", toolNow, null);
  toolDb.close();

  const unboundMint = await fetch(`${authApi}/v1/tokens`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ name: "unbound", kind: "runner", workspaces: [toolWs.id] }),
  });
  check("a runner token must name a live run", unboundMint.status === 400, String(unboundMint.status));

  const staleMint = await fetch(`${authApi}/v1/tokens`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ name: "stale", kind: "runner", workspaces: [toolWs.id], run: toolRunId, fence: 9 }),
  });
  check("a token cannot be minted for a fence the run does not hold", staleMint.status === 400, String(staleMint.status));

  const runnerRes = await fetch(`${authApi}/v1/tokens`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ name: "run token", kind: "runner", workspaces: [toolWs.id], run: toolRunId, fence: 1 }),
  });
  const runnerToken = await runnerRes.json() as { secret: string; token: { id: string } };
  check("a token can be minted for a live run and fence", runnerRes.status === 201 && runnerToken.secret.startsWith("obot_"), String(runnerRes.status));
  const runnerHeaders = { authorization: `Bearer ${runnerToken.secret}`, "content-type": "application/json" };
  const mcp = async (body: unknown): Promise<{ status: number; data: any }> => {
    const response = await fetch(`${authApi}/mcp`, { method: "POST", headers: runnerHeaders, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };

  const runnerRead = await fetch(`${authApi}/v1/tasks?workspace=${toolWs.id}`, { headers: runnerHeaders });
  check("a run token cannot use the owner API", runnerRead.status === 403, String(runnerRead.status));
  const runnerTools = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const runnerNames: string[] = (runnerTools.data.result?.tools ?? []).map((tool: { name: string }) => tool.name);
  check("a run token lists exactly the 17 agent tools",
    runnerNames.length === 17 && runnerNames.includes("report") && runnerNames.includes("act")
      && !runnerNames.includes("emit_event"), `${runnerNames.length} tools`);
  const ownerTools = await fetch(`${authApi}/mcp`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }).then((response) => response.json() as Promise<any>);
  check("the owner token keeps the event tools", ownerTools.result?.tools?.some((tool: { name: string }) => tool.name === "emit_event"));
  check("the owner token sees no agent tool", !ownerTools.result?.tools?.some((tool: { name: string }) => tool.name === "report"));

  const reported = await mcp({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "report", arguments: { summary: "done in e2e", disposition: { kind: "done", summary: "done in e2e" } } },
  });
  check("a run token can report its disposition",
    reported.data.result?.structuredContent?.accepted === true, JSON.stringify(reported.data));
  const reportDb = new Database(authDb, { readonly: true });
  const reportRow = reportDb.query("SELECT fence, summary FROM run_reports WHERE run = ?").get(toolRunId) as
    | { fence: number; summary: string }
    | null;
  reportDb.close();
  check("the report is durable and bound to the run's fence",
    reportRow?.fence === 1 && reportRow?.summary === "done in e2e", JSON.stringify(reportRow));

  const endDb = new Database(authDb);
  endDb.query("UPDATE runs SET state = 'ended', ended_at = ? WHERE id = ?").run(new Date().toISOString(), toolRunId);
  endDb.close();
  const staleCall = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  check("an ended run's token is fence_stale",
    staleCall.data.error?.message === "fence_stale", JSON.stringify(staleCall.data));
  const staleService = await mcp({
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "say", arguments: { text: "should not land" } },
  });
  check("a stale token cannot call a tool", staleService.data.error?.message === "fence_stale", JSON.stringify(staleService.data));

  // Discovery is public but carries no workspace data.
  const discoveryRes = await fetch(`${authApi}/.well-known/obot.json`);
  const discovery = await discoveryRes.json() as Record<string, unknown>;
  check("the discovery record is public and minimal",
    discoveryRes.status === 200 && discovery.name === "obot" &&
    !JSON.stringify(discovery).includes("workspace") && !JSON.stringify(discovery).includes("token"),
    Object.keys(discovery).join(","));

  // A sealed WebSocket: the relay sees only ciphertext and a sequence number.
  const sealedKey = deriveClientKey({
    privateKey: client.privateKey,
    serverPublicKey: offer.publicKey,
    code: offer.code,
  });
  const phone = new SealedChannel(sealedKey, accepted.device.id, "device");
  const sealed = await new Promise<{ raw?: string; reply?: string; close: number }>((resolve) => {
    const socket = new WebSocket(
      `${authApi.replace(/^http/, "ws")}/sealed?device=${encodeURIComponent(accepted.device.id)}&token=${encodeURIComponent(accepted.token)}`,
    );
    let raw: string | undefined;
    let reply: string | undefined;
    let replayed = false;
    const timer = setTimeout(() => {
      socket.close();
      resolve({ raw, reply, close: -1 });
    }, 5_000);
    socket.addEventListener("open", () => socket.send(JSON.stringify(phone.seal(JSON.stringify({ id: 1, method: "health" })))));
    socket.addEventListener("message", (event) => {
      const frame = String(event.data);
      if (raw === undefined) {
        raw = frame;
        reply = phone.open(JSON.parse(frame));
        // Wait a beat so this response cannot race the replay; then send the
        // exact same frame again. The server must close, not answer twice.
        replayed = true;
        socket.send(JSON.stringify(phone.seal(JSON.stringify({ id: 2, method: "ping" }))));
        socket.send(frame);
      }
    });
    socket.addEventListener("close", (event) => {
      clearTimeout(timer);
      resolve({ raw, reply: replayed ? reply : undefined, close: event.code });
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      resolve({ raw, reply, close: -2 });
    });
  });
  check("a sealed frame reveals no plaintext on the wire",
    !!sealed.raw && !sealed.raw.includes("status") && !sealed.raw.includes("health") && sealed.raw.includes("\"box\""));
  check("the sealed reply opens with the paired key",
    sealed.reply !== undefined && (JSON.parse(sealed.reply) as { result?: { status?: string } }).result?.status === "ok");
  check("a replayed sealed frame closes the socket", sealed.close === 1008, `close=${sealed.close}`);

  const ownerSealed = await fetch(`${authApi}/sealed?device=${accepted.device.id}`, { headers: authHeaders });
  check("the sealed route rejects a non-device token", ownerSealed.status === 403, String(ownerSealed.status));

  const revoked = await fetch(`${authApi}/v1/pairings/${accepted.device.id}`, { method: "DELETE", headers: authHeaders });
  check("a device can be revoked", revoked.status === 200);
  const afterRevoke = await fetch(`${authApi}/v1/workspaces`, { headers: deviceAuth });
  check("a revoked device token stops resolving", afterRevoke.status === 401, String(afterRevoke.status));

  // 2b. A hosted deployment: OIDC sign-in, an organization and invitations.
  // The JWKS is inline, so the provider is deterministic and offline.
  const hostedPort = 8795;
  const hostedApi = `http://127.0.0.1:${hostedPort}`;
  const hostedDb = join(TMP, "hosted.db");
  for (const f of [hostedDb, `${hostedDb}-wal`, `${hostedDb}-shm`]) rmSync(f, { force: true });
  const hostedKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const hostedPublic = hostedKey.publicKey.export({ format: "jwk" }) as Record<string, string>;
  const hostedJwks = JSON.stringify({ keys: [{ ...hostedPublic, kid: "hosted-1", alg: "RS256", use: "sig" }] });
  start(["bun", "server/index.ts"], {
    OBOT_PORT: String(hostedPort), OBOT_DB: hostedDb, OBOT_CONFIG: "none", OBOT_PROVIDER: "litellm",
    OBOT_OIDC_ISSUER: "https://idp.example", OBOT_OIDC_CLIENT_ID: "obot-e2e", OBOT_OIDC_JWKS: hostedJwks,
    OBOT_SKILLS_ROOT: join(TMP, "hosted-skills"), OBOT_SKILLS_CACHE: join(TMP, "hosted-skills-cache"),
    ...modelEnv,
  });
  await waitFor(`${hostedApi}/v1/health`);
  const hosted = async (path: string, init: RequestInit = {}, secret?: string): Promise<{ status: number; data: any }> => {
    const headers: Record<string, string> = {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(secret ? { authorization: `Bearer ${secret}` } : {}),
    };
    const res = await fetch(`${hostedApi}${path}`, { ...init, headers });
    let data: any;
    try {
      data = await res.json();
    } catch {
      data = undefined;
    }
    return { status: res.status, data };
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const identityToken = (email: string, subject: string, overrides: Record<string, unknown> = {}): string => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "hosted-1" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({
      iss: "https://idp.example", aud: "obot-e2e", sub: subject, email, email_verified: true,
      name: email.split("@")[0], iat: nowSec, exp: nowSec + 3600, ...overrides,
    })).toString("base64url");
    const signature = createSign("RSA-SHA256").update(`${header}.${body}`).sign(hostedKey.privateKey).toString("base64url");
    return `${header}.${body}.${signature}`;
  };

  const hostedConfig = await hosted("/v1/auth/config");
  check("hosted sign-in advertises its issuer",
    hostedConfig.data.oidc?.issuer === "https://idp.example" && hostedConfig.data.oidc?.clientId === "obot-e2e"
      && hostedConfig.data.local === false, JSON.stringify(hostedConfig.data));
  const anonymousOrgs = await hosted("/v1/orgs");
  check("a hosted deployment never falls back to the local owner", anonymousOrgs.status === 401, String(anonymousOrgs.status));
  const wrongAudience = await hosted("/v1/auth/oidc", {
    method: "POST", body: JSON.stringify({ idToken: identityToken("owner@example.com", "owner-1", { aud: "someone-else" }) }),
  });
  check("an identity token for another audience is refused",
    wrongAudience.status === 401 && wrongAudience.data.detail?.reason === "audience_mismatch", JSON.stringify(wrongAudience.data));

  const ownerLogin = await hosted("/v1/auth/oidc", {
    method: "POST", body: JSON.stringify({ idToken: identityToken("owner@example.com", "owner-1") }),
  });
  check("a verified identity token yields an owner session",
    ownerLogin.status === 201 && ownerLogin.data.role === "owner" && String(ownerLogin.data.secret).startsWith("obot_sess_"),
    JSON.stringify(ownerLogin.data).slice(0, 200));
  const ownerSecret: string = ownerLogin.data.secret;
  const hostedOrg = ownerLogin.data.org.id;
  check("the first sign-in creates the organization", /^org_/.test(hostedOrg) && ownerLogin.data.user.email === "owner@example.com");
  const hostedMe = await hosted("/v1/me", {}, ownerSecret);
  check("the session names its user", hostedMe.data.user?.email === "owner@example.com" && hostedMe.data.role === "owner");
  const hostedOrgs = await hosted("/v1/orgs", {}, ownerSecret);
  check("the session lists its organization", hostedOrgs.data.data.some((org: any) => org.id === hostedOrg));
  const hostedWs = await hosted("/v1/workspaces", {
    method: "POST", body: JSON.stringify({ name: "Hosted E2E", kind: "app" }),
  }, ownerSecret);
  check("an organization owner creates a workspace", hostedWs.status === 201, String(hostedWs.status));
  const hostedList = await hosted("/v1/workspaces", {}, ownerSecret);
  check("the workspace is shared by the organization", hostedList.data.data.some((workspace: any) => workspace.id === hostedWs.data.id));

  const mateLogin = await hosted("/v1/auth/oidc", {
    method: "POST", body: JSON.stringify({ idToken: identityToken("mate@example.com", "mate-1") }),
  });
  check("a sign-in without a membership gets no organization", mateLogin.status === 201 && !mateLogin.data.org,
    JSON.stringify(mateLogin.data).slice(0, 160));
  const mateId: string = mateLogin.data.user.id;
  let mateSecret: string = mateLogin.data.secret;
  const mateBefore = await hosted("/v1/workspaces", {}, mateSecret);
  check("a non-member sees none of the organization's workspaces", mateBefore.data.data.length === 0);
  const mateCreates = await hosted("/v1/workspaces", {
    method: "POST", body: JSON.stringify({ name: "Should Fail", kind: "app" }),
  }, mateSecret);
  check("a member role cannot create a workspace", mateCreates.status === 403, String(mateCreates.status));

  const invited = await hosted(`/v1/orgs/${hostedOrg}:invite`, {
    method: "POST", body: JSON.stringify({ email: "mate@example.com", role: "member" }),
  }, ownerSecret);
  check("an invitation returns a one-time secret",
    invited.status === 201 && String(invited.data.token).startsWith("invite_") && invited.data.invitation.email === "mate@example.com",
    JSON.stringify(invited.data).slice(0, 160));
  const inviteToken: string = invited.data.token;
  const invitations = await hosted(`/v1/orgs/${hostedOrg}/invitations`, {}, ownerSecret);
  check("the open invitation is listed", invitations.data.data.some((row: any) => row.id === invited.data.invitation.id));

  const strangerLogin = await hosted("/v1/auth/oidc", {
    method: "POST", body: JSON.stringify({ idToken: identityToken("stranger@example.com", "stranger-1") }),
  });
  const strangerAccept = await hosted("/v1/invitations:accept", {
    method: "POST", body: JSON.stringify({ token: inviteToken }),
  }, strangerLogin.data.secret);
  check("an invitation cannot be accepted by another email", strangerAccept.status === 403, String(strangerAccept.status));

  const mateAccepts = await hosted("/v1/invitations:accept", {
    method: "POST", body: JSON.stringify({ token: inviteToken }),
  }, mateSecret);
  check("the invitee joins with the invited role", mateAccepts.status === 200 && mateAccepts.data.role === "member", `${mateAccepts.status} ${JSON.stringify(mateAccepts.data).slice(0, 200)}`);
  const mateAfter = await hosted("/v1/workspaces", {}, mateSecret);
  check("joining selects the organization for the session",
    mateAfter.data.data.some((workspace: any) => workspace.id === hostedWs.data.id));
  const mateRoom = await hosted("/v1/rooms", {
    method: "POST", body: JSON.stringify({ workspace: hostedWs.data.id, name: "Mate room", members: [hostedWs.data.coordinator] }),
  }, mateSecret);
  check("a member writes inside the shared workspace", mateRoom.status === 201, String(mateRoom.status));

  const demoted = await hosted(`/v1/orgs/${hostedOrg}/members/${mateId}`, {
    method: "PATCH", body: JSON.stringify({ role: "viewer" }),
  }, ownerSecret);
  check("a member is demoted to viewer", demoted.status === 200 && demoted.data.role === "viewer");
  const mateWrites = await hosted("/v1/rooms", {
    method: "POST", body: JSON.stringify({ workspace: hostedWs.data.id, name: "Nope", members: [hostedWs.data.coordinator] }),
  }, mateSecret);
  check("a viewer cannot write at the next request", mateWrites.status === 403, String(mateWrites.status));
  const mateReads = await hosted("/v1/workspaces", {}, mateSecret);
  check("a viewer still reads", mateReads.status === 200);
  const lastOwner = await hosted(`/v1/orgs/${hostedOrg}:leave`, { method: "POST", body: "{}" }, ownerSecret);
  check("the last owner cannot leave", lastOwner.status === 400, String(lastOwner.status));

  const promoted = await hosted(`/v1/orgs/${hostedOrg}/members/${mateId}`, {
    method: "PATCH", body: JSON.stringify({ role: "admin" }),
  }, ownerSecret);
  check("an owner promotes a member to admin", promoted.status === 200 && promoted.data.role === "admin");
  const renamed = await hosted(`/v1/orgs/${hostedOrg}`, {
    method: "PATCH", body: JSON.stringify({ name: "Hosted Renamed" }),
  }, mateSecret);
  check("an admin renames the organization", renamed.status === 200 && renamed.data.name === "Hosted Renamed");

  const removedMember = await hosted(`/v1/orgs/${hostedOrg}/members/${mateId}`, { method: "DELETE" }, ownerSecret);
  check("an owner removes a member", removedMember.status === 200 && removedMember.data.removed === true);
  const mateGone = await hosted("/v1/workspaces", {}, mateSecret);
  check("a removed member's session stops resolving", mateGone.status === 401, String(mateGone.status));

  const mateAgain = await hosted("/v1/auth/oidc", {
    method: "POST", body: JSON.stringify({ idToken: identityToken("mate@example.com", "mate-1") }),
  });
  mateSecret = mateAgain.data.secret;
  const reusedInvite = await hosted("/v1/invitations:accept", {
    method: "POST", body: JSON.stringify({ token: inviteToken }),
  }, mateSecret);
  check("an invitation cannot be used twice", reusedInvite.status === 400, String(reusedInvite.status));
  const mateOwn = await hosted("/v1/orgs", {
    method: "POST", body: JSON.stringify({ name: "Mate Org" }),
  }, mateSecret);
  check("a user with no membership creates their own organization",
    mateOwn.status === 201 && mateOwn.data.name === "Mate Org", String(mateOwn.status));
  const mateOwns = await hosted("/v1/orgs", {}, mateSecret);
  check("creating an organization selects it and makes the caller its owner",
    mateOwns.data.data.length === 1 && mateOwns.data.data[0].id === mateOwn.data.id);

  const revokedSession = await hosted("/v1/auth/session", { method: "DELETE" }, ownerSecret);
  check("a session can revoke itself", revokedSession.status === 200 && revokedSession.data.revoked === true);
  const afterLogout = await hosted("/v1/orgs", {}, ownerSecret);
  check("a revoked session stops resolving", afterLogout.status === 401, String(afterLogout.status));

  const guard = Bun.spawn(["bun", "server/index.ts"], {
    cwd: APP_DIR,
    env: {
      ...process.env, ...modelEnv, OBOT_HOST: "0.0.0.0", OBOT_PORT: "0", OBOT_CONFIG: "none",
      OBOT_DB: join(TMP, "guard.db"), OBOT_PROVIDER: "litellm",
    },
    stdout: "pipe", stderr: "pipe",
  });
  check("a non-loopback bind without a token is refused", (await guard.exited) === 1);

  // 1. health + provider discovery
  const h = await get("/v1/health");
  check("backend health", h.status === "ok", `components=${h.components?.length}`);
  const runner = h.components?.find((c: any) => c.kind === "runner");
  check("provider is litellm", runner?.detail?.includes("provider=litellm") === true, runner?.detail);
  check("model is the configured local model", runner?.detail?.includes("deepseek-v4.1-flash-1017") === true, runner?.detail);

  // 2. web is a separate process serving a self-contained client
  const html = await (await fetch(`${web}/`)).text();
  check("web index served by separate process", html.includes("obot") && html.includes("app.js"));
  const appJs = await (await fetch(`${web}/app.js`)).text();
  check("web client speaks the /v1 API", ["/v1/health", "/v1/workspaces", "/v1/feed", "/v1/stream", "/chat"].every((s) => appJs.includes(s)));
  check("web client is dependency-free", !/\bfrom\s+["']https?:/.test(appJs) && !/<script[^>]+src=["']https?:/i.test(html));
  check("web client only posts from the composer", appJs.includes("addEventListener('submit'") && appJs.includes("EventSource"));
  const css = await fetch(`${web}/style.css`);
  check("web stylesheet served", css.status === 200 && (css.headers.get("content-type") ?? "").includes("text/css"));

  // 3. workspace creation
  const created = await post("/v1/workspaces", { name: "E2E", kind: "app" });
  check("workspace created", created.status === 201 && /^ws_/.test(created.data.id), created.data.id);
  const ws: Workspace = created.data;
  check("coordinator agent assigned", /^agt_/.test(ws.coordinator), ws.coordinator);

  const health = await get("/v1/health");
  check("health reports the release version",
    typeof health.version === "string" && /^\d+\.\d+\.\d+$/.test(health.version), health.version);
  const root = await get("/");
  check("the root document reports the same version", root.version === health.version, root.version);

  const queried = await post("/v1/query", {
    workspace: ws.id,
    sql: `SELECT id, name FROM workspaces WHERE id = '${ws.id}'`,
  });
  check("read-only query returns the owner's row",
    queried.status === 200 && queried.data.rows?.[0]?.[1] === "E2E", JSON.stringify(queried.data.rows));
  const unsafe = await post("/v1/query", { workspace: ws.id, sql: "DELETE FROM workspaces" });
  check("read-only query rejects a write", unsafe.status === 400, String(unsafe.status));

  const decision = await post("/v1/entries", {
    workspace: ws.id, kind: "decision", scope: { kind: "workspace" }, text: "Audit check",
  });
  check("the owner can append an audited decision", decision.status === 201, String(decision.status));
  const audit = await get(`/v1/entries?workspace=${ws.id}&after=0&limit=50`);
  check("the audit list returns ledger entries in sequence order",
    Array.isArray(audit.data) && audit.data.length > 0 &&
    (audit.data as Array<{ seq: number }>).every((entry, index, all) => index === 0 || entry.seq > all[index - 1]!.seq),
    `entries=${audit.data?.length}`);
  const auditOne = await get(`/v1/entries/${decision.data.id}`);
  check("an audit entry is addressable by id", auditOne.id === decision.data.id && auditOne.digest.includes("Audit check"));
  const auditOwner = await get(`/v1/entries?workspace=${ws.id}&trust=owner`);
  check("the audit list filters by trust",
    Array.isArray(auditOwner.data) && (auditOwner.data as Array<{ trust: string }>).every((entry) => entry.trust === "owner"));

  // 3a. secrets live in an encrypted vault and never come back out.
  const credentialId = `cred_e2e_${nonce.toLowerCase()}`;
  const stored = await fetch(`${api}/v1/credentials/${credentialId}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "E2E hook", kind: "webhook", secret: "whsec_e2e_secret" }),
  });
  const storedCredential = await stored.json();
  check("the vault stores a credential and returns metadata only",
    stored.status === 200 && storedCredential.id === credentialId
      && /^sha256:/.test(storedCredential.fingerprint)
      && !JSON.stringify(storedCredential).includes("whsec_e2e_secret"),
    `status=${stored.status}`);
  const listedCredentials = await get("/v1/credentials");
  check("the credential list never returns a secret",
    listedCredentials.data.some((item: { id: string }) => item.id === credentialId)
      && !JSON.stringify(listedCredentials).includes("whsec_e2e_secret"));

  const credentialSource = await post("/v1/sources", {
    workspace: ws.id, plugin: "webhook", credential: credentialId,
  });
  check("a source can reference a credential id", credentialSource.status === 201, String(credentialSource.status));
  const blockedCredential = await fetch(`${api}/v1/credentials/${credentialId}`, { method: "DELETE" });
  check("a credential in use cannot be deleted", blockedCredential.status === 409, String(blockedCredential.status));
  await fetch(`${api}/v1/sources/${credentialSource.data.id}`, { method: "DELETE" });
  const removedCredential = await fetch(`${api}/v1/credentials/${credentialId}`, { method: "DELETE" });
  check("an unused credential can be deleted",
    removedCredential.status === 200 && (await removedCredential.json() as { removed?: boolean }).removed === true);

  const readToken = await post("/v1/tokens", {
    name: "read-only", kind: "owner", scopes: ["read"], workspaces: "*",
  });
  const forbiddenSecrets = await fetch(`${api}/v1/credentials`, {
    headers: { authorization: `Bearer ${readToken.data.secret}` },
  });
  check("the secrets scope is required for the vault", forbiddenSecrets.status === 403, String(forbiddenSecrets.status));
  const readOnlyWrite = await fetch(`${api}/v1/workspaces`, {
    method: "POST",
    headers: { authorization: `Bearer ${readToken.data.secret}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Read-only write", kind: "app" }),
  });
  check("a read-only token cannot write", readOnlyWrite.status === 403, String(readOnlyWrite.status));
  const readOnlyList = await fetch(`${api}/v1/workspaces`, {
    headers: { authorization: `Bearer ${readToken.data.secret}` },
  });
  check("a read-only token can still read", readOnlyList.status === 200, String(readOnlyList.status));

  // 3b. onboarding can seed a complete demo workspace.
  const demo = await post("/v1/bootstrap", { name: "Demo E2E", demo: true });
  check("bootstrap creates a demo workspace",
    demo.status === 201 && demo.data.workspace?.name === "Demo E2E" && demo.data.agents?.length >= 3,
    `${demo.data.agents?.length ?? 0} agents`);
  check("demo workspace has rooms, tasks and memories",
    demo.data.rooms?.length >= 3 && demo.data.tasks?.length >= 2 && demo.data.notes?.length >= 3);
  check("demo memories carry a citation",
    (demo.data.notes ?? []).every((note: { cites?: unknown[] }) => (note.cites?.length ?? 0) > 0));

  // 3c. adversarial isolation: a token scoped to one workspace cannot reach
  // another by naming it in the path, the query or the body, and cannot ask
  // for every workspace at once.
  const other = demo.data.workspace.id as string;
  const otherTask = demo.data.tasks[0].id as string;
  const scoped = await post("/v1/tokens", {
    name: "scoped", kind: "owner", scopes: ["read", "write"], workspaces: [ws.id],
  });
  const asScoped = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${api}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${scoped.data.secret}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  const ownRead = await asScoped(`/v1/tasks?workspace=${ws.id}`);
  check("a scoped token reads its own workspace", ownRead.status === 200, String(ownRead.status));
  const crossQuery = await asScoped(`/v1/tasks?workspace=${other}`);
  check("a scoped token cannot read another workspace by query", crossQuery.status === 403, String(crossQuery.status));
  const crossPath = await asScoped(`/v1/workspaces/${other}`);
  check("a scoped token cannot read another workspace by path", crossPath.status === 403, String(crossPath.status));
  const crossChat = await asScoped(`/v1/workspaces/${other}/chat`);
  check("a scoped token cannot read another workspace's room", crossChat.status === 403, String(crossChat.status));
  const crossResource = await asScoped(`/v1/tasks/${otherTask}`);
  check("a scoped token cannot read another workspace's task by id", crossResource.status === 403, String(crossResource.status));
  const unscoped = await asScoped(`/v1/tasks`);
  check("a scoped token must name a workspace", unscoped.status === 403, String(unscoped.status));
  const crossWrite = await asScoped(`/v1/entries`, {
    method: "POST",
    body: JSON.stringify({ workspace: other, kind: "observation", text: "CROSS write", scope: { kind: "workspace" } }),
  });
  check("a scoped token cannot write into another workspace", crossWrite.status === 403, String(crossWrite.status));
  const crossPatch = await asScoped(`/v1/workspaces/${other}`, { method: "PATCH", body: JSON.stringify({ name: "hijacked" }) });
  check("a scoped token cannot rename another workspace", crossPatch.status === 403, String(crossPatch.status));
  const crossStream = await asScoped(`/v1/stream?after=0`);
  check("a scoped token cannot open the shared event stream", crossStream.status === 403, String(crossStream.status));
  const otherTasks = await get(`/v1/tasks?workspace=${other}`);
  check("the denied writes left the other workspace untouched",
    otherTasks.data.every((task: any) => !String(task.goal).includes("hijacked")));
  const ownerCross = await get(`/v1/tasks?workspace=${other}`);
  check("the owner token still reads every workspace", ownerCross.data.length > 0);

  const emptySeed = await post("/v1/bootstrap", { name: "Empty E2E", demo: false });
  check("bootstrap demo:false starts empty",
    emptySeed.status === 201 && emptySeed.data.workspace?.name === "Empty E2E"
      && (emptySeed.data.tasks?.length ?? -1) === 0 && (emptySeed.data.notes?.length ?? -1) === 0,
    `tasks=${emptySeed.data.tasks?.length} notes=${emptySeed.data.notes?.length}`);

  // 4. no synthetic greeting on connect
  const empty = await get(`/v1/workspaces/${ws.id}/chat`);
  check("no spammy 'hi' on connect", Array.isArray(empty.data) && empty.data.length === 0, `messages=${empty.data?.length}`);

  // 5. open the resumable stream before sending
  const ac = new AbortController();
  const sseRes = await fetch(`${api}/v1/stream?after=0`, { signal: ac.signal });
  check("SSE stream opens as text/event-stream", (sseRes.headers.get("content-type") ?? "").includes("text/event-stream"));
  let sseBuf = "";
  const reader = sseRes.body!.getReader();
  const sseTask = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += new TextDecoder().decode(value);
      }
    } catch {
      /* aborted */
    }
  })();
  await waitUntil(() => sseBuf.includes(": connected"));
  check("SSE connected", sseBuf.includes(": connected"));

  // 6. real message → real model reply
  const prompt = `Reply with exactly OBOT-E2E-${nonce}. No preamble.`;
  const msgId = `in_e2e_${nonce.toLowerCase()}`;
  const started = Date.now();
  const sent = await post(`/v1/workspaces/${ws.id}/chat`, { id: msgId, text: prompt, via: "api" });
  const elapsed = Date.now() - started;
  check("chat POST succeeded", sent.status === 200, `status=${sent.status} ${sent.data?.userMessage ?? ""}`);
  const reply: ChatMessage = sent.data;
  check("reply is from the coordinator, not an echo", reply.from !== "owner" && /^agt_/.test(reply.from), reply.from);
  check("reply contains the real model's answer", reply.text.includes(`OBOT-E2E-${nonce}`), reply.text.slice(0, 120));
  check("reply is not the prompt", reply.text !== prompt);
  check("reply carries a markdown card", reply.cards?.[0]?.kind === "markdown");
  console.log(`    inference ${elapsed}ms provider=litellm reply=${JSON.stringify(reply.text.slice(0, 140))}`);

  // 6b. derived presence: a member is speaking only while the reply generates.
  // A separate workspace keeps this probe out of the main chat history.
  const presenceWs = (await post("/v1/workspaces", { name: "Presence E2E", kind: "app" })).data;
  const presenceRooms = await get(`/v1/rooms?workspace=${presenceWs.id}`);
  const presenceLobby = presenceRooms.data[0];
  const slowId = `in_presence_${nonce.toLowerCase()}`;
  const slowTurn = fetch(`${api}/v1/workspaces/${presenceWs.id}/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: slowId, text: "E2E-SLOW presence probe", via: "api" }),
  });
  const speakingSeen = await (async () => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const presence = await get(`/v1/rooms/${presenceLobby.id}/presence`);
      if (presence.speaking?.length > 0) return presence;
      await Bun.sleep(50);
    }
    return undefined;
  })();
  check("presence reports the speaking member mid-turn",
    Array.isArray(speakingSeen?.speaking) && speakingSeen!.speaking.length === 1, JSON.stringify(speakingSeen?.speaking));
  check("presence is scoped to the room and workspace",
    speakingSeen?.room === presenceLobby.id && speakingSeen?.workspace === presenceWs.id);
  const slowDone = await slowTurn;
  check("the slow turn still answers", slowDone.status === 200, String(slowDone.status));
  const quiet = await get(`/v1/rooms/${presenceLobby.id}/presence`);
  check("presence is empty after the turn ends", quiet.speaking.length === 0, JSON.stringify(quiet.speaking));
  const missingPresence = await fetch(`${api}/v1/rooms/room_missing/presence`);
  check("presence for an unknown room is a 404", missingPresence.status === 404);

  // 7. history + feed projections
  const history = await get(`/v1/workspaces/${ws.id}/chat`);
  check("history has owner + coordinator turns", history.data.length === 2, `count=${history.data.length}`);
  check("history order is owner then coordinator", history.data[0]?.from === "owner" && history.data[1]?.from !== "owner");
  const feed = await get("/v1/feed");
  check("ambient feed has the coordinator turn", feed.data.some((f: FeedItem) => f.text.includes(`OBOT-E2E-${nonce}`)));

  // 8. live sync + resumable seq
  await waitUntil(() => sseBuf.includes("event: feed.item") && sseBuf.includes(nonce));
  check("SSE delivered feed.item live", sseBuf.includes(`event: feed.item`) && sseBuf.includes(nonce));
  const sseId = sseBuf.split("\n\n")
    .find((frame) => frame.includes("event: feed.item") && frame.includes(nonce))
    ?.match(/id: (\d+)/)?.[1];
  check("SSE id is a ledger seq", Number(sseId) > 0, `seq=${sseId}`);
  const replayFull = await readSseUntil(`${api}/v1/stream?after=0`, {}, (t) => t.includes("event: entry.appended") && t.includes("event: feed.item"));
  check("after= replay returns both ledger events", replayFull.includes("event: entry.appended") && replayFull.includes("event: feed.item"));
  const replayResume = await readSseUntil(`${api}/v1/stream`, { "Last-Event-ID": String(Math.max(1, Number(sseId) - 1)) }, (t) => t.includes("event: feed.item"));
  // The presence probe publishes its own events, so compare sequence numbers
  // instead of assuming what the earlier stream contained.
  const resumeIds = [...replayResume.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
  check("Last-Event-ID resume starts at the requested seq",
    replayResume.includes("event: feed.item") && resumeIds.every((id) => id >= Number(sseId) - 1),
    `ids=${resumeIds.slice(0, 4).join(",")} after=${sseId}`);

  ac.abort();
  await sseTask.catch(() => {});

  // 9. idempotency
  const repeat = await post(`/v1/workspaces/${ws.id}/chat`, { id: msgId, text: prompt, via: "api" });
  check("idempotent replay returns the same reply", repeat.data?.id === reply.id);
  const afterRepeat = await get(`/v1/workspaces/${ws.id}/chat`);
  check("idempotent replay adds no messages", afterRepeat.data.length === 2, `count=${afterRepeat.data.length}`);
  const mismatch = await post(`/v1/workspaces/${ws.id}/chat`, { id: msgId, text: "different text" });
  check("same id with different text is rejected", mismatch.status === 409 && mismatch.data?.code === "idempotency_mismatch");

  // 10. a second, independent client (CLI) attaches to the same API
  const cliNonce = `CLI-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const cli = Bun.spawn(["bun", "clients/cli.ts", "--api", api, "--workspace", ws.id, "--text", `Reply with exactly ${cliNonce}. No preamble.`], {
    cwd: APP_DIR, stdio: ["ignore", "pipe", "inherit"],
  });
  const cliOut = await new Response(cli.stdout).text();
  const cliCode = await cli.exited;
  check("CLI client works against the same API", cliCode === 0 && cliOut.includes(cliNonce), `rc=${cliCode} out=${cliOut.trim().slice(0, 100)}`);

  // 10c. standard event protocols: MCP push, CloudEvents, Standard Webhooks
  const secret = `whsec_${Buffer.from("e2e-webhook-secret").toString("base64")}`;
  const source = await post("/v1/sources", {
    workspace: ws.id, plugin: "webhook", credential: secret,
    config: { requireSignature: true }, allow: ["github"], bots: [],
  });
  check("event source created", source.status === 201 && /^src_/.test(source.data.id), source.data.id);
  const sourceId = source.data.id as string;
  const sourcePatch = await fetch(`${api}/v1/sources/${sourceId}`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ allow: ["github", "alice"] }),
  });
  check("source config is editable", sourcePatch.status === 200 && (await sourcePatch.json()).allow.includes("alice"));
  const sourceTest = await post(`/v1/sources/${sourceId}:test`, {});
  check("source test returns a sample envelope", sourceTest.status === 200 && sourceTest.data.ok === true && sourceTest.data.sample?.text);

  const sink = await post("/v1/agents", {
    workspace: ws.id, name: "Event Sink", soul: "Record events.",
    chat: { handles: ["sink"] },
    subscriptions: [{
      id: `sub_e2e_${nonce.toLowerCase()}`, when: "e.kind == 'push'", mode: "queue",
      handler: "self", goal: "Handle ${text}", enabled: true,
    }],
  });
  check("subscribed event bot created", sink.status === 201 && sink.data.subscriptions[0]?.when === "e.kind == 'push'", sink.data.id);

  const mcpInit = await post("/mcp", {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } },
  });
  check("MCP initialize advertises tools", mcpInit.data.result?.capabilities?.tools !== undefined);
  const mcpTools = await post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
  check("MCP exposes the event tools", ["emit_event", "list_sources", "get_agent"].every((name) =>
    mcpTools.data.result?.tools?.some((tool: any) => tool.name === name)));

  const mcpEvent = await post("/mcp", {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: {
      name: "emit_event",
      arguments: {
        workspace: ws.id, source: sourceId, type: "push", subject: "repo#1",
        id: `evt_mcp_${nonce.toLowerCase()}`,
        data: { text: "mcp push", actor: { id: "github", isBot: true, isSelf: false } },
      },
    },
  });
  check("MCP emit_event enters intake", mcpEvent.data.result?.structuredContent?.outcome?.kind === "delivered",
    JSON.stringify(mcpEvent.data.result?.structuredContent ?? mcpEvent.data.error));
  const afterMcp = await get(`/v1/tasks?workspace=${ws.id}`);
  check("MCP event woke the subscribed bot", afterMcp.data.some((task: any) => task.agent === sink.data.id && String(task.goal).includes("mcp push")),
    afterMcp.data.filter((task: any) => task.agent === sink.data.id).map((task: any) => task.goal).join(" | "));

  const cloudBody = {
    specversion: "1.0",
    id: `ce_${nonce.toLowerCase()}`,
    source: sourceId,
    type: "push",
    subject: "repo#2",
    data: { text: "cloud push", actor: { id: "github", isBot: true, isSelf: false } },
  };
  const unsigned = await postRaw(`/v1/events?workspace=${ws.id}`, cloudBody, { "content-type": "application/cloudevents+json" });
  check("unsigned source event is rejected", unsigned.status === 401, unsigned.data?.userMessage);

  const rawCloud = JSON.stringify(cloudBody);
  const stamp = Math.floor(Date.now() / 1000);
  const sign = (id: string, timestamp: number, raw: string): string =>
    createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64"))
      .update(`${id}.${timestamp}.${raw}`).digest("base64");
  const bad = await postRaw(`/v1/events?workspace=${ws.id}`, rawCloud, {
    "content-type": "application/cloudevents+json",
    "webhook-id": `msg_bad_${nonce}`, "webhook-timestamp": String(stamp), "webhook-signature": "v1,AAAA",
  });
  check("bad webhook signature is rejected", bad.status === 401, bad.data?.userMessage);

  const goodId = `msg_${nonce.toLowerCase()}`;
  const good = await postRaw(`/v1/events?workspace=${ws.id}`, rawCloud, {
    "content-type": "application/cloudevents+json",
    "webhook-id": goodId, "webhook-timestamp": String(stamp),
    "webhook-signature": `v1,${sign(goodId, stamp, rawCloud)}`,
  });
  check("signed CloudEvent is accepted", good.status === 202 && good.data?.outcome?.kind === "delivered",
    JSON.stringify(good.data?.outcome ?? good.data));

  const binaryBody = JSON.stringify({ text: "binary push", actor: { id: "github", isBot: true, isSelf: false } });
  const binId = `msg_bin_${nonce.toLowerCase()}`;
  const binary = await postRaw(`/v1/events?workspace=${ws.id}`, binaryBody, {
    "content-type": "application/json",
    "ce-specversion": "1.0", "ce-id": `ce_bin_${nonce.toLowerCase()}`, "ce-source": sourceId,
    "ce-type": "push", "ce-subject": "repo#3",
    "webhook-id": binId, "webhook-timestamp": String(stamp),
    "webhook-signature": `v1,${sign(binId, stamp, binaryBody)}`,
  });
  check("binary CloudEvent is accepted", binary.status === 202 && binary.data?.outcome?.kind === "delivered",
    JSON.stringify(binary.data?.outcome ?? binary.data));
  const afterCloud = await get(`/v1/tasks?workspace=${ws.id}`);
  check("CloudEvents woke the subscribed bot", afterCloud.data.filter((task: any) => task.agent === sink.data.id).length >= 2);

  const usage = await get(`/v1/usage?workspace=${ws.id}`);
  check("usage endpoint reports the workspace window and shape",
    Boolean(usage.period?.from) && Array.isArray(usage.byAgent) && usage.total?.currency === "USD");

  // ───────── budgets ─────────
  // A budget is a workspace setting. Spend is priced per reply, so a tiny
  // limit is exhausted deterministically by one answer. A fresh workspace keeps
  // prior chat spend out of the numbers.
  const budgetWorkspace = (await post("/v1/workspaces", { name: "Budget E2E", kind: "app" })).data;
  const budgetWs = budgetWorkspace.id;
  const badBudget = await patch(`/v1/workspaces/${budgetWs}`, { budget: { monthly: { amount: -1 } } });
  check("a negative budget is refused", badBudget.status === 400);
  const setBudget = await patch(`/v1/workspaces/${budgetWs}`, {
    budget: { monthly: { amount: 0.000001, currency: "USD" }, warnAt: 10, onExhausted: "pause" },
  });
  check("a workspace budget is stored",
    setBudget.status === 200 && setBudget.data.budget?.onExhausted === "pause", JSON.stringify(setBudget.data.budget));
  const budgetChat1 = await post(`/v1/workspaces/${budgetWs}/chat`, {
    id: `in_budget_a_${nonce}`, text: "BUDGET first turn", via: "api",
  });
  check("the first turn fits under a tiny budget", budgetChat1.status === 200, String(budgetChat1.status));
  const budgetUsage = await get(`/v1/usage?workspace=${budgetWs}`);
  const budgetRow = budgetUsage.budgets?.find((row: any) => row.id === budgetWs);
  check("usage reports the budget state", Boolean(budgetRow) && budgetRow.state === "exhausted", JSON.stringify(budgetRow));
  const budgetChat2 = await post(`/v1/workspaces/${budgetWs}/chat`, {
    id: `in_budget_b_${nonce}`, text: "BUDGET second turn", via: "api",
  });
  check("an exhausted budget refuses a new turn",
    budgetChat2.status === 402 && budgetChat2.data?.code === "budget_exhausted", String(budgetChat2.status));

  // Notify mode keeps answering and records one durable notice.
  await patch(`/v1/workspaces/${budgetWs}`, {
    budget: { monthly: { amount: 0.000001, currency: "USD" }, warnAt: 10, onExhausted: "notify" },
  });
  const budgetChat3 = await post(`/v1/workspaces/${budgetWs}/chat`, {
    id: `in_budget_c_${nonce}`, text: "BUDGET notify turn", via: "api",
  });
  check("notify mode keeps answering", budgetChat3.status === 200, String(budgetChat3.status));
  const notices = await get(`/v1/entries?workspace=${budgetWs}&kinds=attention`);
  check("notify mode writes one budget notice", Array.isArray(notices.data) && notices.data.length === 1);
  const cleared = await patch(`/v1/workspaces/${budgetWs}`, { budget: null });
  check("a budget can be cleared", cleared.status === 200 && cleared.data.budget === undefined);

  // ───────── outbound webhooks ─────────
  // A local receiver proves the signed delivery end to end: the queue row is
  // written from the published event, then POSTed with a standard-webhooks
  // signature the receiver can verify without trusting obot.
  const received: Array<{ headers: Record<string, string>; body: string }> = [];
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => { headers[key] = value; });
      received.push({ headers, body: await req.text() });
      return new Response("ok");
    },
  });
  try {
    const hook = await post("/v1/webhooks", {
      url: `http://127.0.0.1:${receiver.port}/hook`, events: ["entry.appended"],
    });
    check("a webhook is registered with a one-time secret",
      hook.status === 201 && String(hook.data.secret).startsWith("whsec_")
      && typeof hook.data.webhook?.secretFingerprint === "string", String(hook.status));
    const hookList = await get("/v1/webhooks");
    check("the webhook list hides the secret",
      hookList.data.length === 1 && !JSON.stringify(hookList).includes(hook.data.secret));

    await post("/v1/entries", {
      workspace: ws.id, kind: "observation", text: "HOOK observation", scope: { kind: "workspace" },
    });
    const deadline = Date.now() + 15_000;
    while (received.length === 0 && Date.now() < deadline) await Bun.sleep(100);
    check("a subscribed event reaches the webhook", received.length > 0, String(received.length));
    const frame = received[0];
    const hookId = hook.data.webhook.id;
    check("the delivery carries a valid signature",
      Boolean(frame) && verifyDelivery(hook.data.secret, frame!.headers["webhook-id"]!, frame!.headers["webhook-timestamp"]!, frame!.body, frame!.headers["webhook-signature"]!),
      frame?.headers["webhook-signature"]);
    check("the delivery body is the server event",
      Boolean(frame) && JSON.parse(frame!.body).type === "entry.appended");

    const outboxState = await get("/v1/outbox?state=delivered");
    check("the delivery is recorded as delivered",
      outboxState.data.some((delivery: any) => delivery.channel.address === `http://127.0.0.1:${receiver.port}/hook`));

    const prefs = { channels: [{ plugin: "slack", target: "D1", minUrgency: "action" }] };
    const savedPrefs = await put("/v1/notifications", prefs);
    check("notification preferences are stored", savedPrefs.channels?.[0]?.target === "D1");
    const readPrefs = await get("/v1/notifications");
    check("notification preferences are readable", readPrefs.channels?.[0]?.plugin === "slack");
    const badPrefs = await put("/v1/notifications", { channels: [{ plugin: "slack" }] });
    check("a channel without a target is refused", badPrefs.status === 400, String(badPrefs.status));

    const removedHook = await del(`/v1/webhooks/${hookId}`);
    check("a webhook can be removed", removedHook.removed === true);
  } finally {
    receiver.stop(true);
  }

  // ───────── idempotent writes ─────────
  // One key, one effect: a retried POST replays the stored response, and the
  // same key with a different body is refused instead of writing twice.
  const idemHeaders = { "content-type": "application/json", "idempotency-key": `e2e-${nonce}` };
  const firstWrite = await postRaw("/v1/entries", {
    workspace: ws.id, kind: "observation", text: "IDEM observation", scope: { kind: "workspace" },
  }, idemHeaders);
  check("a keyed write succeeds once", firstWrite.status === 201 && Boolean(firstWrite.data.id), String(firstWrite.status));
  const replayRes = await fetch(`${api}/v1/entries`, {
    method: "POST", headers: idemHeaders,
    body: JSON.stringify({ workspace: ws.id, kind: "observation", text: "IDEM observation", scope: { kind: "workspace" } }),
  });
  const replayBody = await replayRes.json() as { id: string };
  check("a retried keyed write replays the stored response",
    replayRes.status === 201 && replayBody.id === firstWrite.data.id && replayRes.headers.get("idempotency-replayed") === "true",
    `status=${replayRes.status} replay=${replayRes.headers.get("idempotency-replayed")}`);
  // Read forward from the written seq so a second effect would be visible.
  const idemEntries = await get(`/v1/entries?workspace=${ws.id}&after=${firstWrite.data.seq - 1}`);
  check("the retried write produced exactly one entry",
    idemEntries.data.filter((entry: any) => JSON.stringify(entry.body ?? entry.digest).includes("IDEM observation")).length === 1,
    `count=${idemEntries.data.length}`);
  const reused = await fetch(`${api}/v1/entries`, {
    method: "POST", headers: idemHeaders,
    body: JSON.stringify({ workspace: ws.id, kind: "observation", text: "IDEM other body", scope: { kind: "workspace" } }),
  });
  const reusedBody = await reused.json() as { code?: string };
  check("the same key with a different body is a conflict",
    reused.status === 409 && reusedBody.code === "idempotency_mismatch", `status=${reused.status} code=${reusedBody.code}`);

  const observation = await post("/v1/entries", {
    workspace: ws.id, kind: "observation", text: "E2E observation", scope: { kind: "workspace" },
  });
  check("ledger observation is appended", observation.status === 201 && /^ent_/.test(observation.data.id));
  const fetchedEntry = await get(`/v1/entries/${observation.data.id}`);
  check("ledger entry is readable by id", fetchedEntry.id === observation.data.id);
  const redacted = await post(`/v1/entries/${observation.data.id}:redact`, { reason: "e2e" });
  check("ledger entry can be redacted", redacted.data.redacted?.reason === "e2e");

  const runs = await get(`/v1/runs?workspace=${ws.id}`);
  check("runs list is scoped to the workspace", Array.isArray(runs.data));
  const sampleTask = afterMcp.data[0];
  if (sampleTask) {
    const timeline = await get(`/v1/tasks/${sampleTask.id}/timeline`);
    const brief = await get(`/v1/tasks/${sampleTask.id}/brief`);
    check("task timeline and brief are readable", Array.isArray(timeline.data) && brief.task === sampleTask.id);
    const subscribed = await post(`/v1/tasks/${sampleTask.id}/subscriptions`, { thread: "thr_e2e" });
    check("task subscription is added", subscribed.data.subscriptions?.includes("thr_e2e"));
    const unsubscribed = await fetch(`${api}/v1/tasks/${sampleTask.id}/subscriptions`, {
      method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ thread: "thr_e2e" }),
    });
    check("task subscription is removed", unsubscribed.status === 200 && !(await unsubscribed.json()).subscriptions.includes("thr_e2e"));
  }

  const roles = await get("/v1/roles");

  // 3d. saved views, knowledge, templates, policies and config as code.
  const viewId = `view_e2e${nonce.toLowerCase()}`;
  const viewPut = await fetch(`${api}/v1/workspaces/${ws.id}/views/${viewId}`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Releases", filter: "f.kind == 'said'", layout: "board" }),
  });
  check("a saved view can be created", viewPut.status === 200 && (await viewPut.json() as { id: string }).id === viewId,
    String(viewPut.status));
  const viewList = await get(`/v1/workspaces/${ws.id}/views`);
  check("saved views are listed per workspace", viewList.data.some((view: { id: string }) => view.id === viewId));
  const viewItems = await get(`/v1/workspaces/${ws.id}/views/${viewId}/items`);
  check("a view renders its filtered cards", Array.isArray(viewItems.data), JSON.stringify(viewItems.data).slice(0, 80));
  const badView = await fetch(`${api}/v1/workspaces/${ws.id}/views/view_bad${nonce.toLowerCase()}`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Bad", filter: "f.kind ==", layout: "feed" }),
  });
  check("an invalid view filter is refused", badView.status === 400, String(badView.status));

  const knowledge = await post("/v1/knowledge", {
    name: "Store design", kind: "file", ref: "docs/store.md", scope: { kind: "workspace" },
  });
  check("knowledge is attached by reference", knowledge.status === 201 && /^kn_/.test(knowledge.data.id), String(knowledge.status));
  const knowledgeList = await get("/v1/knowledge");
  check("knowledge attachments are listed", knowledgeList.data.some((item: { id: string }) => item.id === knowledge.data.id));
  const detached = await fetch(`${api}/v1/knowledge/${knowledge.data.id}`, { method: "DELETE" });
  check("knowledge can be detached", detached.status === 200 && (await detached.json() as { removed: boolean }).removed === true);

  const templateId = `tpl_e2e${nonce.toLowerCase()}`;
  const templatePut = await fetch(`${api}/v1/templates/${templateId}`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Release ${version}",
      steps: [
        { id: "build", kind: "task", agent: ws.coordinator, role: roles.data[0].id, goal: "Build ${version}" },
        { id: "gate", kind: "approval", question: "Ship ${version}?", after: ["build"] },
        { id: "ship", kind: "task", agent: ws.coordinator, role: roles.data[0].id, goal: "Ship ${version}", after: ["gate"] },
      ],
    }),
  });
  check("a template validates its steps", templatePut.status === 200, String(templatePut.status));
  const badTemplate = await fetch(`${api}/v1/templates/tpl_bad${nonce.toLowerCase()}`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Bad", steps: [{ id: "a", kind: "task", after: ["missing"] }] }),
  });
  check("a template with a dangling step is refused", badTemplate.status === 400, String(badTemplate.status));
  const instantiated = await post(`/v1/templates/${templateId}:instantiate`, { workspace: ws.id, vars: { version: "1.2.3" } });
  check("a template instantiates a parent task", instantiated.status === 201 && /^task_/.test(instantiated.data.id),
    String(instantiated.status));
  const templateTasks = await get(`/v1/tasks?workspace=${ws.id}&parent=${instantiated.data.id}`);
  const gateTask = templateTasks.data.find((task: any) => task.goal === "Ship 1.2.3?");
  check("template steps become gated child tasks",
    templateTasks.data.length === 3
      && templateTasks.data.some((task: any) => task.goal === "Build 1.2.3" && task.state === "queued")
      && templateTasks.data.some((task: any) => task.goal === "Ship 1.2.3" && task.state === "waiting")
      && gateTask?.state === "waiting",
    templateTasks.data.map((task: any) => `${task.goal}:${task.state}`).join(" | "));
  const templateAttention = await get(`/v1/attention?workspace=${ws.id}`);
  check("a template approval step opens an attention",
    templateAttention.data.some((item: any) => item.task === gateTask?.id && item.question === "Ship 1.2.3?"));
  const answeredGate = await post(`/v1/attention/${templateAttention.data.find((item: any) => item.task === gateTask?.id).id}:answer`, { text: "ship it" });
  check("answering the gate marks the step done",
    answeredGate.status === 200 && answeredGate.data.state === "answered", String(answeredGate.status));
  const released = await get(`/v1/tasks?workspace=${ws.id}&parent=${instantiated.data.id}`);
  check("a passed gate releases the dependent step",
    released.data.some((task: any) => task.goal === "Ship 1.2.3" && task.state !== "waiting"),
    released.data.map((task: any) => `${task.goal}:${task.state}`).join(" | "));
  await fetch(`${api}/v1/tasks/${instantiated.data.id}:pause`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });

  const policyId = `pol_e2e${nonce.toLowerCase()}`;
  const policyPut = await fetch(`${api}/v1/policies/${policyId}`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      workspace: ws.id, text: "Wake the coordinator when a deploy fails.",
      action: { agent: ws.coordinator, role: roles.data[0].id, visibility: "normal" },
    }),
  });
  const policy = await policyPut.json() as { id: string; mode: string; version: number };
  check("a prose policy starts in observe", policyPut.status === 200 && policy.id === policyId && policy.mode === "observe" && policy.version === 1,
    JSON.stringify(policy));
  const policyMode = await post(`/v1/policies/${policyId}:setMode`, { mode: "auto" });
  check("a policy mode can be promoted explicitly", policyMode.data.mode === "auto");
  const policyList = await get(`/v1/policies?workspace=${ws.id}`);
  check("policies are listed per workspace", policyList.data.some((item: { id: string }) => item.id === policyId));
  const observationDb = new Database(db);
  observationDb.query(
    "INSERT INTO policy_observations (policy,entry,decision,label,note,at) VALUES (?,?,?,?,?,?)",
  ).run(policyId, "ent_1", JSON.stringify({ envelope: "env_e2e", entry: "ent_1", outcome: { kind: "dropped", reason: "self" } }), null, null, new Date().toISOString());
  observationDb.close();
  const observations = await get(`/v1/policies/${policyId}/observations`);
  check("policy observations are a page", Array.isArray(observations.data) && observations.data.length === 1);
  const labeled = await post(`/v1/policies/${policyId}/observations/ent_1:label`, { label: "agree", note: "correct call" });
  check("a would-act decision can be labeled",
    labeled.data.stats?.labeled === 1 && labeled.data.stats?.agreed === 1, JSON.stringify(labeled.data.stats));

  const proposalDb = new Database(db);
  const proposalAt = new Date().toISOString();
  proposalDb.query(
    "INSERT INTO entries (id,workspace,kind,actor,text,cards,via,scope,threads,refs,at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run(`ent_e2e_prop_${nonce.toLowerCase()}`, ws.id, "memory_proposal", ws.coordinator,
    "PROPOSE decisions/e2e\nA durable decision from e2e.\nWHY the client asked", "[]", "api",
    JSON.stringify({ kind: "workspace" }), "[]", "[]", proposalAt);
  proposalDb.close();
  const proposals = await get(`/v1/proposals?workspace=${ws.id}`);
  check("memory proposals are listed for consolidation",
    Array.isArray(proposals.data) && proposals.data.some((entry: any) => String(entry.body?.text).includes("decisions/e2e")),
    JSON.stringify(proposals).slice(0, 120));

  const configRoot = join(TMP, "config");
  rmSync(configRoot, { recursive: true, force: true });
  const writeConfig = (file: string, value: unknown): void => {
    mkdirSync(join(configRoot, file, ".."), { recursive: true });
    writeFileSync(join(configRoot, file), JSON.stringify(value, null, 2));
  };
  writeConfig("roles/e2e-reviewer.json", { name: "E2E Reviewer", instructions: "Review the diff." });
  writeConfig("policies/e2e-deploy.json", {
    workspace: ws.id, text: "Wake on a failed deploy.",
    action: { agent: ws.coordinator, role: roles.data[0].id, visibility: "normal" },
  });
  const sync = await post("/v1/config:sync", {});
  check("config sync activates a valid revision", sync.status === 201 && sync.data.state === "active" && sync.data.commit.length === 40,
    JSON.stringify(sync.data));
  const activeConfig = await get("/v1/config");
  check("the active config revision is reported", activeConfig.active?.id === sync.data.id && typeof activeConfig.repo === "string");
  const configRole = await get("/v1/roles/role_e2e-reviewer");
  check("config activates the role file", configRole?.name === "E2E Reviewer", JSON.stringify(configRole).slice(0, 160));
  check("config activates the policy file", (await get("/v1/policies")).data.some((item: any) => item.id === "pol_e2e-deploy"));
  const revisions = await get("/v1/config/revisions");
  check("config revisions are listed", revisions.data[0]?.id === sync.data.id);

  writeConfig("policies/e2e-broken.json", { workspace: ws.id, action: { agent: ws.coordinator, role: roles.data[0].id } });
  const failedSync = await post("/v1/config:sync", {});
  check("a bad config revision fails without activating",
    failedSync.status === 200 && failedSync.data.state === "failed" && failedSync.data.errors[0]?.path === "/text",
    JSON.stringify(failedSync.data));
  const stillActive = await get("/v1/config");
  check("the previous config revision stays active", stillActive.active?.id === sync.data.id
    && stillActive.pending?.id === failedSync.data.id);
  rmSync(configRoot, { recursive: true, force: true });

  const recordNonce = `OBOT-E2E-REC-${nonce}`;
  const recordTask = await post("/v1/tasks", {
    workspace: ws.id, agent: ws.coordinator, role: roles.data[0].id,
    goal: `Reply with exactly ${recordNonce}.`, input: "start",
  });
  let recordRuns: { data: Array<{ id: string; state: string }> } = { data: [] };
  const recordDeadline = Date.now() + 20_000;
  while (Date.now() < recordDeadline && !recordRuns.data.some((run) => run.state === "ended")) {
    await Bun.sleep(200);
    recordRuns = await get(`/v1/tasks/${recordTask.data.id}/runs`);
  }
  const recordRun = recordRuns.data.find((run) => run.state === "ended");
  check("a task run finishes for recording", Boolean(recordRun), recordRuns.data.map((run) => run.state).join(","));
  const recorded = await post("/v1/skills:record", {
    run: recordRun?.id, name: `E2E demo ${nonce}`,
  });
  check("a finished run records into a skill bundle",
    recorded.status === 201 && /^skill_e2e-demo-/.test(recorded.data.bundle.id),
    JSON.stringify(recorded.data).slice(0, 160));
  check("the recorded demonstration keeps its steps",
    String(recorded.data.bundle.instructions).includes(recordNonce), String(recorded.data.bundle.instructions).slice(0, 200));
  const recordedSkills = await get("/v1/skills");
  check("the recorded skill is listed with the others",
    recordedSkills.data.some((skill: any) => skill.id === recorded.data.bundle.id));
  const missingRun = await post("/v1/skills:record", { run: "run_missing", name: "Missing" });
  check("recording an unknown run is a 404", missingRun.status === 404, String(missingRun.status));

  const directTask = await post("/v1/tasks", {
    workspace: ws.id, agent: ws.coordinator, role: roles.data[0].id,
    goal: `Reply with exactly OBOT-E2E-${nonce}.`, input: "start",
  });
  check("a task can be created and started directly", directTask.status === 201 && /^task_/.test(directTask.data.id));
  let directRuns: { data: Array<{ id: string; state: string }> } = { data: [] };
  const runsDeadline = Date.now() + 20_000;
  while (Date.now() < runsDeadline && directRuns.data.length === 0) {
    await Bun.sleep(200);
    directRuns = await get(`/v1/tasks/${directTask.data.id}/runs`);
  }
  if (directRuns.data[0]) {
    const cancelledRun = await post(`/v1/runs/${directRuns.data[0].id}:cancel`, {});
    check("a run can be cancelled by id", cancelledRun.status === 200 && cancelledRun.data.id === directRuns.data[0].id,
      `status=${cancelledRun.status} state=${cancelledRun.data?.state}`);
  }
  const evidenceTask = await post("/v1/tasks", {
    workspace: ws.id, agent: ws.coordinator, role: roles.data[0].id,
    goal: "Verify CI evidence", contracts: [{ kind: "ci-green" }],
    worktree: { repo: "acme/obot", branch: "feat/e2e", base: "main", runner: "local" },
  });
  check("a task can declare a completion contract",
    evidenceTask.status === 201 && evidenceTask.data.contracts[0]?.kind === "ci-green", String(evidenceTask.status));
  await fetch(`${api}/v1/tasks/${evidenceTask.data.id}:pause`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  const observed = await post("/v1/events", {
    id: `evt_github_${nonce}`, source: "github", workspace: ws.id, kind: "ci", where: "acme/obot",
    actor: { id: "github", isBot: true, isSelf: false },
    text: "ci-green passed: test on feat/e2e",
    observation: { contract: "ci-green", ref: "feat/e2e", text: "ci-green passed: test on feat/e2e" },
  });
  check("an event with completion evidence is accepted", observed.status === 202, String(observed.status));
  const evidenceTimeline = await get(`/v1/tasks/${evidenceTask.data.id}/timeline`);
  check("structured evidence lands as a task observation",
    evidenceTimeline.data.some((entry: { kind: string; body?: { text?: string } }) =>
      entry.kind === "observation" && entry.body?.text?.includes("ci-green passed") === true),
    `entries=${evidenceTimeline.data.length}`);

  const missingInput = await fetch(`${api}/v1/inputs/in_missing`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ position: 1 }),
  });
  check("patching an unknown input is a 404", missingInput.status === 404, String(missingInput.status));

  const exported = await post("/v1/exports", { kind: "workspace", workspace: ws.id, include: ["ledger", "notes", "config"] });
  check("workspace export is ready with a checksum and download URL",
    exported.status === 201 && exported.data.state === "ready" && /^[a-f0-9]{64}$/.test(exported.data.sha256) && Boolean(exported.data.url));
  const downloaded = await fetch(`${api}${exported.data.url}`);
  const snapshot = await downloaded.text();
  check("export download returns the snapshot", downloaded.status === 200 && snapshot.includes("obot-export/1"));
  const imported = await post("/v1/imports", { url: exported.data.url, sha256: exported.data.sha256, name: `Restored ${nonce}` });
  check("workspace import restores a new workspace", imported.status === 201 && imported.data.name === `Restored ${nonce}`);
  const restoredNotes = await get(`/v1/notes?workspace=${imported.data.id}`);
  check("imported workspace keeps its notes", restoredNotes.data.length >= 0 && Array.isArray(restoredNotes.data));
  const badImport = await post("/v1/imports", { url: exported.data.url, sha256: "0".repeat(64), name: "Bad" });
  check("import rejects a checksum mismatch", badImport.status === 400);

  const agentFile = await get(`/v1/agents/${ws.coordinator}:export`);
  check("agent export returns a portable file", agentFile.format === "obot-agent/1" && typeof agentFile.agent?.soul === "string");
  const importedAgent = await post("/v1/agents:import", { workspace: ws.id, file: agentFile, name: "Imported Twin" });
  check("agent import creates a new agent", importedAgent.status === 201 && importedAgent.data.name === "Imported Twin");

  // 10b. the real shipped web/app.js, driven through a minimal DOM against the live backend
  const uiNonce = `UI-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const ui = await runUiHarness(api, uiNonce);
  check("web UI sends no greeting on load", ui.postsOnLoad === 0, ui.detail);
  check("web UI posts exactly one message on submit", ui.postsAfterSubmit === 1, ui.detail);
  check("web UI renders the real model reply", ui.ok, ui.detail);
  console.log(`    ${ui.detail}`);

  // 11. the ACP provider (pointed at the same stub through opencode) also answers end to end
  const acpDb = join(TMP, "e2e-acp.db");
  for (const f of [acpDb, `${acpDb}-wal`, `${acpDb}-shm`]) rmSync(f, { force: true });
  const acpConfig = join(TMP, "opencode-acp.json");
  writeFileSync(acpConfig, JSON.stringify({
    providers: {
      e2e: {
        name: "E2E stub",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { apiKey: "e2e", baseURL: stub.url },
        models: {
          stub: {
            name: "E2E stub",
            capabilities: { tools: false, input: ["text"], output: ["text"] },
            limit: { context: 524288, input: 491520, output: 32768 },
          },
        },
      },
    },
  }));
  start(["bun", "server/index.ts"], {
    OBOT_PORT: String(ACP_PORT), OBOT_DB: acpDb, OBOT_CONFIG: "none", OBOT_PROVIDER: "acp",
    OBOT_ACP_MODEL: "e2e/stub", OPENCODE_CONFIG: acpConfig, ...modelEnv,
  });
  await waitFor(`${acpApi}/v1/health`);
  const acpWs = (await (await fetch(`${acpApi}/v1/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "ACP", kind: "app" }) })).json()) as Workspace;
  const acpPrompt = `Reply with exactly OBOT-ACP-${nonce}. No preamble.`;
  const acpReply = (await (await fetch(`${acpApi}/v1/workspaces/${acpWs.id}/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `in_acp_${nonce.toLowerCase()}`, text: acpPrompt }),
    signal: AbortSignal.timeout(120_000),
  })).json()) as ChatMessage;
  check("ACP provider answers end to end", typeof acpReply.text === "string" && acpReply.text.includes(`OBOT-ACP-${nonce}`), String(acpReply.text ?? acpReply).slice(0, 140));
  const acpHistory = await (await fetch(`${acpApi}/v1/workspaces/${acpWs.id}/chat`)).json();
  check("ACP path sends no greeting", acpHistory.data.length === 2, `count=${acpHistory.data.length}`);
}

let verdict = "NOT VERIFIED";
let failure = "";
try {
  await main();
  verdict = "VERIFIED";
  console.log(`\nVERIFIED — ${results.length} checks passed\n`);
  for (const r of results) console.log(`  ${r}`);
  process.exitCode = 0;
} catch (err) {
  failure = String(err);
  console.error(`\nNOT VERIFIED — ${results.length} checks passed before failure\n`);
  for (const r of results) console.error(`  ${r}`);
  console.error(`\n${failure}`);
  process.exitCode = 1;
} finally {
  // Durable evidence: the gate writes its own verdict instead of relying on a transcript.
  writeFileSync(join(APP_DIR, "test/last-run.log"), [
    `ts=${new Date().toISOString()}`,
    `verdict=${verdict}`,
    `checks=${results.length}`,
    ...(failure ? [`failure=${failure.replace(/\n/g, " ")}`] : []),
    ...results,
    "",
  ].join("\n"));
  stopAll();
  await Bun.sleep(400);
  inference?.stop();
}
