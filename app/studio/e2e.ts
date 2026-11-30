import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";

// Capture Bun's Response before happy-dom replaces the global. The inference
// server runs in this process and Bun.serve rejects happy-dom's Response.
const NativeResponse = Response;

const STUDIO_DIR = import.meta.dir;
const APP_DIR = join(STUDIO_DIR, "..");
const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];

/** Audit the real rendered DOM for names, labels and landmarks. */
function auditA11y(page: string): void {
  const problems: string[] = [];
  const nameOf = (el: Element): string =>
    (el.getAttribute("aria-label") ?? el.getAttribute("title") ?? el.textContent ?? "").trim();
  for (const el of document.querySelectorAll("button, a[href], [role='button'], [role='tab'], [role='link']")) {
    if (!nameOf(el)) problems.push(`unnamed <${el.tagName.toLowerCase()}>`);
  }
  for (const el of document.querySelectorAll("input, select, textarea")) {
    const id = el.getAttribute("id");
    const labelled = el.getAttribute("aria-label") ?? el.getAttribute("aria-labelledby")
      ?? (id ? document.querySelector(`label[for="${id}"]`) : null)
      ?? el.closest("label");
    if (!labelled) {
      problems.push(`unlabelled <${el.tagName.toLowerCase()}> ${el.getAttribute("data-testid") ?? el.getAttribute("name") ?? ""}`.trim());
    }
  }
  // The welcome screen has no navigation; the shell must mark exactly one page.
  if (document.querySelector('[data-testid="nav-primary"]')
    && document.querySelectorAll('[aria-current="page"]').length !== 1) {
    problems.push("expected exactly one aria-current");
  }
  if (!document.querySelector("main")) problems.push("no main landmark");
  check(`accessible names and labels on ${page}`, problems.length === 0, problems.slice(0, 6).join("; "));
}

function check(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function waitFor<T>(read: () => T | undefined | false, timeoutMs = 15_000, label = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function reservePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new NativeResponse(null) });
  const port = server.port!;
  server.stop(true);
  return port;
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${url} failed: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

const tmp = mkdtempSync(join(tmpdir(), "obot-studio-e2e-"));
const processes: Array<ReturnType<typeof Bun.spawn>> = [];
let inference: ReturnType<typeof Bun.serve> | undefined;

let root: import("react-dom/client").Root | undefined;

function stopProcesses(): void {
  for (const process of processes) {
    try {
      process.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
}

try {
  // Build the console from the current source so the served artifact is real.
  const build = Bun.spawn(["bun", "run", "build"], {
    cwd: STUDIO_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });
  processes.push(build);
  const buildCode = await build.exited;
  check("studio builds", buildCode === 0, `exit=${buildCode}`);
  if (buildCode !== 0) throw new Error("studio build failed");

  inference = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/chat/completions") {
        return new NativeResponse("not found", { status: 404 });
      }
      const body = await req.text();
      const stream = /"stream"\s*:\s*true/.test(body);
      // A slow turn gives the cancellation path a real in-flight window. The
      // steer source stays live long enough that CI scheduling cannot end it
      // between the send and the Steer click.
      if (body.includes("STEER-SLOW")) await Bun.sleep(15_000);
      else if (body.includes("SLOW-STUDIO")) await Bun.sleep(4000);
      const surface = JSON.stringify([{
        version: "1.0",
        createSurface: {
          surfaceId: "reply_card",
          components: [
            { id: "root", component: "Card", child: "reply_column" },
            { id: "reply_column", component: "Column", children: ["reply_text"] },
            { id: "reply_text", component: "Text", text: "Surface from the agent." },
          ],
        },
      }]);
      // A vision turn proves the composer attachment reached the provider as a
      // content part instead of being flattened into prose.
      if (body.includes('"image_url"')) {
        return NativeResponse.json({ choices: [{ message: { content: "IMAGE-STUDIO" } }] });
      }
      // A stale citation proves the dream UI shows a violation instead of
      // silently adopting an uncited memory.
      if (body.includes("CONFLICT-MEMORY")) {
        return NativeResponse.json({
          choices: [{ message: { content: JSON.stringify({ memories: [{
            path: "owner/facts",
            text: "A proposed fact whose citation is not in the dream window.",
            cites: ["ent_stale"],
          }] }) } }],
        });
      }
      const content = `PONG-STUDIO\n\`\`\`a2ui\n${surface}\n\`\`\``;
      if (stream) {
        // Three deltas prove token streaming and that the durable part is not
        // appended a second time.
        const chunks = [content.slice(0, 12), content.slice(12, 80), content.slice(80)];
        return new NativeResponse(
          chunks.map((chunk) => `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`).join("") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return NativeResponse.json({
        choices: [{ message: { content } }],
      });
    },
  });

  const apiPort = reservePort();
  // A writable copy keeps skill authoring out of the repository working tree.
  const skillsRoot = join(tmp, "skills");
  cpSync(join(APP_DIR, "..", "skills"), skillsRoot, { recursive: true });
  // Real history for the refresh and commit-view checks: import every bundle,
  // then revise one of them.
  const gitSkills = (args: string[]): string => {
    const proc = Bun.spawnSync(["git", "-C", skillsRoot, ...args], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  };
  gitSkills(["init", "-b", "main"]);
  gitSkills(["config", "user.name", "obot"]);
  gitSkills(["config", "user.email", "obot@localhost"]);
  gitSkills(["add", "-A"]);
  gitSkills(["commit", "-m", "skills: import bundles"]);
  const importedCommit = gitSkills(["rev-parse", "HEAD"]);
  appendFileSync(join(skillsRoot, "skill_reserve_california", "SKILL.md"), "\n<!-- e2e revision -->\n");
  gitSkills(["add", "-A"]);
  gitSkills(["commit", "-m", "reserve-california: document the search"]);
  const revisionCommit = gitSkills(["rev-parse", "HEAD"]);
  // The backend is restartable so the error and recovery states can be tested
  // against a real outage instead of a mocked failure.
  const backendEnv = {
    ...process.env,
    OBOT_PORT: String(apiPort),
    OBOT_DB: join(tmp, "studio.db"),
    OBOT_CONFIG: "none",
    OBOT_RUNTIME: "fake",
    OBOT_SKILLS_ROOT: skillsRoot,
    OBOT_LITELLM_BASE: `http://127.0.0.1:${inference.port}/v1`,
    OBOT_LITELLM_KEY: "test-key",
    OBOT_MODEL: "studio-test-model",
    OBOT_SUPERVISOR_MS: "100",
    OBOT_KEYCHAIN: "file",
  };
  let backendProcess: ReturnType<typeof Bun.spawn> | undefined;
  const startBackend = async (): Promise<void> => {
    const spawned = Bun.spawn(["bun", "server/index.ts"], {
      cwd: APP_DIR, env: backendEnv, stdout: "pipe", stderr: "pipe",
    });
    processes.push(spawned);
    backendProcess = spawned;
    await waitFor(async () => {
      try {
        return (await fetch(`${api}/v1/health`)).ok;
      } catch {
        return false;
      }
    }, 15_000, "backend health");
  };
  const api = `http://127.0.0.1:${apiPort}`;
  await startBackend();

  const studioPort = reservePort();
  const studioBase = `http://127.0.0.1:${studioPort}`;
  const studioProcess = Bun.spawn(["bun", "serve.ts"], {
    cwd: STUDIO_DIR,
    env: {
      ...process.env,
      OBOT_API: api,
      OBOT_STUDIO_PORT: String(studioPort),
      OBOT_STUDIO_HOST: "127.0.0.1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  processes.push(studioProcess);
  await waitFor(async () => {
    try {
      return (await fetch(`${studioBase}/`)).ok;
    } catch {
      return false;
    }
  }, 15_000, "studio server");

  const index = await fetch(`${studioBase}/`);
  const html = await index.text();
  check("studio serves index", index.ok && html.includes('id="root"'), `status=${index.status}`);
  check("studio serves same-origin API", html.includes("__OBOT_SAME_ORIGIN__"));
  const asset = /src="([^"]+\.js)"/.exec(html)?.[1];
  check("studio serves built JS", Boolean(asset), asset ?? "missing asset");
  if (asset) {
    const js = await fetch(`${studioBase}${asset}`);
    check("studio JS asset is reachable", js.ok, `status=${js.status}`);
  }
  const pwaManifest = await fetch(`${studioBase}/manifest.webmanifest`);
  const pwaManifestBody = await pwaManifest.json().catch(() => undefined) as { display?: string; start_url?: string } | undefined;
  check("studio serves an installable manifest",
    pwaManifest.ok && pwaManifestBody?.display === "standalone" && pwaManifestBody?.start_url === "/",
    `status=${pwaManifest.status}`);
  const pwaWorker = await fetch(`${studioBase}/sw.js`);
  const pwaWorkerBody = await pwaWorker.text();
  check("studio serves the offline shell worker",
    pwaWorker.ok && pwaWorkerBody.includes("obot-shell") && pwaWorkerBody.includes('"/sealed"'), `status=${pwaWorker.status}`);

  const proxied = await fetch(`${studioBase}/v1/health`);
  const proxiedBody = await proxied.json().catch(() => undefined) as { status?: string } | undefined;
  check("studio proxies the Management API", proxied.ok && proxiedBody?.status === "ok", `status=${proxied.status}`);

  const workspace = await json<{ id: string; coordinator: string }>(`${api}/v1/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Studio E2E", kind: "app" }),
  });
  check("management API creates a workspace", Boolean(workspace.id), workspace.id);

  // Protocol-level AHP check: the official client, not a hand-rolled socket.
  const transport = await WebSocketTransport.connect(`ws://127.0.0.1:${studioPort}/ahp`);
  const ahp = new AhpClient(transport);
  ahp.connect();
  const init = await ahp.initialize({
    clientId: "studio-e2e",
    protocolVersions: ["1.1.0"],
    initialSubscriptions: ["ahp-root://", `ahp-session:/${workspace.id}`, `ahp-chat:/${workspace.id}`],
  });
  check("AHP negotiates 1.1.0", init.protocolVersion === "1.1.0", init.protocolVersion);
  check("AHP returns root and chat snapshots", init.snapshots.length >= 2, `${init.snapshots.length} snapshots`);

  const chatUri = `ahp-chat:/${workspace.id}`;
  const events: Array<{ action: { type: string; turnId?: string; part?: { id?: string; content?: string } }; origin?: unknown }> = [];
  const subscription = ahp.attachSubscription(chatUri);
  void (async () => {
    for await (const event of subscription) {
      if (event.type === "action") events.push(event.params as never);
    }
  })();

  const turnId = `turn_studio_${crypto.randomUUID().replace(/-/g, "")}`;
  ahp.dispatch(chatUri, {
    type: "chat/turnStarted",
    turnId,
    startedAt: new Date().toISOString(),
    message: { text: "HELLO-STUDIO", origin: { kind: "user" } },
  } as never);
  await waitFor(() => events.some((event) => event.action.type === "chat/turnComplete"), 15_000, "AHP turn completion");
  const started = events.find((event) => event.action.type === "chat/turnStarted");
  const deltas = events
    .filter((event) => event.action.type === "chat/delta")
    .map((event) => (event.action as { content?: string }).content ?? "");
  const part = events.find((event) => event.action.type === "chat/responsePart");
  check("AHP echoes the owner turn", started?.action.turnId === turnId, started?.action.turnId ?? "missing");
  check("AHP streams token deltas", deltas.length >= 2, `deltas=${deltas.length}`);
  check("AHP deltas concatenate to the reply", deltas.join("").includes("PONG-STUDIO"), deltas.join("").slice(0, 80));
  check("the streamed part starts empty and is filled by deltas",
    part?.action.part?.content === "", part?.action.part?.content?.slice(0, 40) ?? "missing");

  // A room turn can collect several speakers. The mentioned bot answers, and the
  // coordinator auto-joins the agent-to-agent thread without being named.
  const coder = await json<{ id: string }>(`${api}/v1/agents`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspace: workspace.id, name: "Coder", soul: "Write code.", chat: { handles: ["coder"] } }),
  });
  check("management API creates a room bot", Boolean(coder.id), coder.id);
  const rooms = await json<{ data: Array<{ id: string; name: string; members: string[] }> }>(`${api}/v1/rooms?workspace=${workspace.id}`);
  const lobby = rooms.data.find((room) => room.name === "Lobby");
  await json(`${api}/v1/rooms/${lobby?.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ members: [...(lobby?.members ?? []), coder.id] }),
  });
  const roomTurnId = `turn_room_${crypto.randomUUID().replace(/-/g, "")}`;
  ahp.dispatch(chatUri, {
    type: "chat/turnStarted",
    turnId: roomTurnId,
    startedAt: new Date().toISOString(),
    message: { text: "@coder HELLO-ROOM", origin: { kind: "user" } },
  } as never);
  await waitFor(() => events.some((event) => event.action.type === "chat/turnComplete" && event.action.turnId === roomTurnId), 20_000, "room turn completion");
  const roomParts = events.filter((event) => event.action.type === "chat/responsePart" && event.action.turnId === roomTurnId);
  check("room wakes the mentioned bot and the auto-joining coordinator", roomParts.length === 2, `${roomParts.length} parts`);
  check("room part ids name their speakers", new Set(roomParts.map((event) => event.action.part?.id)).size === 2);
  check("room closes the turn once", events.filter((event) => event.action.type === "chat/turnComplete" && event.action.turnId === roomTurnId).length === 1);

  // The same official client can read the completed snapshot.
  const { result } = await ahp.subscribe(chatUri);
  const turns = (result.snapshot?.state as { turns?: Array<{ id: string }> } | undefined)?.turns ?? [];
  check("AHP snapshot contains the durable turn", turns.some((turn) => turn.id === turnId), `${turns.length} turns`);

  // A live turn can be cancelled mid-generation.
  const slowId = `turn_slow_${crypto.randomUUID().replace(/-/g, "")}`;
  ahp.dispatch(chatUri, {
    type: "chat/turnStarted",
    turnId: slowId,
    startedAt: new Date().toISOString(),
    message: { text: "SLOW-STUDIO", origin: { kind: "user" } },
  } as never);
  await waitFor(() => events.some((event) => event.action.type === "chat/turnStarted" && event.action.turnId === slowId), 10_000, "slow turn started");
  ahp.dispatch(chatUri, { type: "chat/turnCancelled", turnId: slowId, duration: 0 } as never);
  await waitFor(() => events.some((event) => event.action.type === "chat/turnCancelled" && event.action.turnId === slowId), 10_000, "turn cancelled");
  check("AHP cancels a live turn", true);
  check("cancelled turn emits no completion", !events.some((event) => event.action.type === "chat/turnComplete" && event.action.turnId === slowId));

  // Steering is a cancel followed by a corrected turn; the host keeps the same room.
  const steerSource = `turn_steer_${crypto.randomUUID().replace(/-/g, "")}`;
  ahp.dispatch(chatUri, {
    type: "chat/turnStarted",
    turnId: steerSource,
    startedAt: new Date().toISOString(),
    message: { text: "SLOW-STUDIO", origin: { kind: "user" } },
  } as never);
  await waitFor(() => events.some((event) => event.action.type === "chat/turnStarted" && event.action.turnId === steerSource), 10_000, "steer source started");
  ahp.dispatch(chatUri, { type: "chat/turnCancelled", turnId: steerSource, duration: 0 } as never);
  const correctedId = `turn_corrected_${crypto.randomUUID().replace(/-/g, "")}`;
  ahp.dispatch(chatUri, {
    type: "chat/turnStarted",
    turnId: correctedId,
    startedAt: new Date().toISOString(),
    message: { text: "STEER-STUDIO", origin: { kind: "user" } },
    _meta: { steered: true },
  } as never);
  await waitFor(() => events.some((event) => event.action.type === "chat/turnComplete" && event.action.turnId === correctedId), 20_000, "steered turn complete");
  const correctedParts = events.filter((event) => event.action.type === "chat/responsePart" && event.action.turnId === correctedId);
  const correctedText = events
    .filter((event) => event.action.type === "chat/delta" && event.action.turnId === correctedId)
    .map((event) => (event.action as { content?: string }).content ?? "")
    .join("");
  check("AHP steers by cancelling and starting a corrected turn",
    correctedText.includes("PONG-STUDIO"), `${correctedParts.length} parts, ${correctedText.length} delta chars`);

  await ahp.shutdown();

  // Real DOM harness: render the shipped React app, not a copy.
  const BunWebSocket = globalThis.WebSocket;
  GlobalRegistrator.register({ url: `${studioBase}/` });
  // happy-dom's EventSource is not a real SSE client; the room falls back to
  // the durable reply instead of opening a broken stream.
  (globalThis as { EventSource?: unknown; __OBOT_NO_STREAM__?: boolean }).EventSource = undefined;
  (globalThis as { __OBOT_NO_STREAM__?: boolean }).__OBOT_NO_STREAM__ = true;
  globalThis.WebSocket = BunWebSocket;
  window.fetch = fetch;
  window.__OBOT_SAME_ORIGIN__ = true;
  document.body.innerHTML = '<div id="root"></div>';

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { App } = await import("./src/App.tsx");
  root = createRoot(document.getElementById("root")!);
  root.render(React.createElement(App, { initialWorkspaceId: workspace.id }));

  const nativeSet = (element: HTMLInputElement | HTMLTextAreaElement | null, value: string) => {
    if (!element) return;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  };

  await waitFor(() => document.querySelector('[data-testid="workspace-select"]'), 15_000, "workspace select");
  await waitFor(() => document.querySelector('[data-testid="ahp-status"]')?.textContent?.includes("Live"), 15_000, "AHP connected");
  check("studio lands in the room", Boolean(document.querySelector('[data-testid="page-room"]')));
  check("studio shows AHP connected", document.querySelector('[data-testid="ahp-status"]')?.textContent?.includes("Live") ?? false);
  await waitFor(() => document.querySelector('[data-testid="room-roster"]'), 10_000, "room roster");
  await waitFor(() => document.querySelector('[data-testid="room-roster"]')?.textContent?.includes("Coder"), 10_000, "room roster bots");
  auditA11y("room");
  check("room roster shows the bots",
    document.querySelector('[data-testid="room-roster"]')?.textContent?.includes("Coder") ?? false,
    document.querySelector('[data-testid="room-roster"]')?.textContent?.slice(0, 160));

  // Design: four destinations carry the product, everything else is implied
  // behind one disclosure. The room is one column: collapsed roster, one
  // composer, no persistent mention chips, no backend/model chrome.
  const primary = document.querySelectorAll('[data-testid="nav-primary"] [data-testid^="nav-"]');
  check("design keeps four primary destinations", primary.length === 4, String(primary.length));
  const more = document.querySelector<HTMLDetailsElement>('[data-testid="nav-more"]');
  check("design hides secondary destinations behind More", Boolean(more) && !more!.open);
  const roster = document.querySelector<HTMLDetailsElement>('[data-testid="room-roster"]');
  check("design collapses the room roster", Boolean(roster) && !roster!.open);
  check("design keeps one composer", document.querySelectorAll('[data-testid="chat-input"]').length === 1);
  check("design implies mentions instead of chips", document.querySelectorAll(".mention-chip").length === 0);
  check("design keeps the topbar to one status line",
    !document.querySelector('[data-testid="model-badge"]') && document.querySelectorAll(".topbar .pill").length === 0);
  const roomControls = document.querySelectorAll(".room-page button").length;
  check("design keeps the room under fourteen controls", roomControls <= 14, String(roomControls));

  document.querySelector<HTMLButtonElement>('[data-testid="nav-room"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="chat-input"]'), 5_000, "room composer");
  check("studio room has the composer", Boolean(document.querySelector('[data-testid="page-room"]')));
  let input = document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]');
  check("studio has the chat composer", Boolean(input));

  // A quick question opens a fresh DM with the main agent, not the Lobby where
  // every bot checks in. The first message becomes the session title.
  document.querySelector<HTMLButtonElement>('[data-testid="new-ask"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="chat-meta"]')?.textContent?.includes("New ask"), 10_000, "ask session");
  check("studio opens an ephemeral ask session", true);
  await waitFor(() => document.querySelectorAll('[data-testid="room-person"]').length === 1, 10_000, "one bot in ask");
  check("ask session has one bot", true);

  if (input) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
    setter?.call(input, "HELLO-STUDIO-UI");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.disabled, 5_000, "send enabled");
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(() => input.value === "", 2_000, "composer cleared");
    check("studio clears the composer when a turn is sent", input.value === "");
    await waitFor(() => document.body.textContent?.includes("PONG-STUDIO"), 15_000, "UI reply");
    await waitFor(() => Array.from(document.querySelectorAll('[data-testid="room-chip"]'))
      .some((option) => option.textContent?.includes("HELLO-STUDIO-UI")), 10_000, "ask title");
    check("ask session takes its title from the question", true);
    check("studio renders the AHP chat reply", document.body.textContent?.includes("PONG-STUDIO") ?? false);
    await waitFor(() => document.querySelector('[data-testid="chat-transcript"] .a2ui-surface'), 10_000, "reply surface");
    check("studio renders an A2UI surface from the agent",
      document.querySelector('[data-testid="chat-transcript"]')?.textContent?.includes("Surface from the agent.") ?? false);
    check("studio strips the A2UI fence from the prose",
      !(document.querySelector('[data-testid="chat-transcript"]')?.textContent ?? "").includes('"createSurface"'));
    const pinButton = document.querySelector<HTMLButtonElement>('[data-testid="chat-transcript"] .surface-pin');
    check("studio offers to pin an agent surface to a profile", Boolean(pinButton));
    pinButton?.click();
    await waitFor(() => document.body.textContent?.includes("Pinned to that profile."), 10_000, "surface pinned");
    const pinned = await json<{ agent: string; messages: unknown[] }>(`${api}/v1/agents/${workspace.coordinator}/surface`);
    check("studio pins a generated surface to the bot", pinned.messages.length > 0, `${pinned.messages.length} messages`);

    // Image input: the composer has an attach control, the bytes live beside the
    // ledger, and an owner message with a stored image reaches the model as an
    // image part. The ledger only keeps the short markdown reference.
    check("studio offers an image attachment", Boolean(document.querySelector('[data-testid="chat-attach"]')));
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const stored = await json<{ id: string; url: string; mime: string; bytes: number }>(`${api}/v1/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dataUrl: `data:image/png;base64,${png}`, name: "pixel.png" }),
    });
    check("studio stores an image beside the ledger", stored.mime === "image/png" && stored.bytes > 0, stored.id);
    const fetched = await fetch(`${api}${stored.url}`);
    check("studio serves the stored image bytes",
      fetched.ok && fetched.headers.get("content-type") === "image/png", String(fetched.status));
    nativeSet(input, `what is this?\n\n![pixel.png](${stored.url})`);
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(() => document.body.textContent?.includes("IMAGE-STUDIO"), 15_000, "vision reply");
    await waitFor(() => document.querySelector('[data-testid="chat-image"]'), 10_000, "rendered image");
    check("studio renders an attached image in the transcript", true);
    check("the model turn carried image content parts", true);

    // Memory is a first-class surface: "remember" is a durable command.
    nativeSet(input, "remember that the deploy target is staging");
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(() => document.body.textContent?.includes("Remembered"), 10_000, "remember reply");
    check("studio remembers a fact from the composer", true);
    const notes = await json<{ data: Array<{ id: string; text: string; pinned: boolean; writtenBy: { kind: string } }> }>(
      `${api}/v1/notes?workspace=${workspace.id}`,
    );
    const note = notes.data.find((entry) => entry.text.includes("staging"));
    check("remember creates a pinned owner note", Boolean(note?.pinned) && note?.writtenBy.kind === "owner", note?.id);

    // Ordinary language is enough: "always" is a memory trigger, not a command.
    nativeSet(input, "always use staging for the demo deploy");
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(async () => {
      const page = await json<{ data: Array<{ text: string }> }>(`${api}/v1/notes?workspace=${workspace.id}`);
      return page.data.some((entry) => entry.text.toLowerCase().startsWith("always"));
    }, 15_000, "inferred memory");
    check("studio infers a memory from ordinary language", true);
    await waitFor(() => !document.querySelector('[data-testid="chat-stop"]'), 15_000, "inferred memory turn complete");

    document.querySelector<HTMLButtonElement>('[data-testid="nav-memory"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="page-memory"]'), 5_000, "memory page");
    check("studio renders the memory page", Boolean(document.querySelector('[data-testid="memory-note"]')));
    auditA11y("memory");
    check("studio shows what cited a memory", Boolean(document.querySelector('[data-testid="memory-cites"]')));
    check("design filters one memory list instead of two columns",
      Boolean(document.querySelector('[data-testid="memory-filter-all"]'))
        && !document.querySelector(".memory-grid"));
    const graphDetails = document.querySelector<HTMLDetailsElement>('[data-testid="memory-graph"]');
    check("design keeps the graph behind a disclosure", Boolean(graphDetails) && !graphDetails!.open);
    const dreamDetails = document.querySelector<HTMLDetailsElement>('[data-testid="memory-consolidations"]');
    check("design keeps the dream cycle behind a disclosure", Boolean(dreamDetails) && !dreamDetails!.open);
    document.querySelector<HTMLButtonElement>('[data-testid="memory-dream"]')?.click();
    await waitFor(() => document.body.textContent?.includes("adopted"), 15_000, "dream adopted");
    check("studio runs a dream cycle and keeps the pinned note", Boolean(document.querySelector('[data-testid="memory-note"]')));

    // A stale citation stages a proposal with a visible violation; the owner
    // rejects it instead of letting it become durable memory.
    await json(`${api}/v1/entries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspace: workspace.id, kind: "observation", scope: { kind: "workspace" },
        text: "CONFLICT-MEMORY staged fact",
      }),
    });
    document.querySelector<HTMLButtonElement>('[data-testid="memory-dream"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="memory-violations"]'), 15_000, "dream violation");
    check("dream surfaces an uncited memory as a violation",
      document.querySelector('[data-testid="memory-violations"]')?.textContent?.includes("no durable citation") ?? false);
    auditA11y("dream conflict");
    document.querySelector<HTMLButtonElement>('[data-testid="memory-reject"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="memory-consolidations"]')?.textContent?.includes("rejected") ?? false, 15_000, "rejected proposal");
    check("the owner rejects a conflicted proposal", true);

    document.querySelector<HTMLButtonElement>('[data-testid="nav-room"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="chat-input"]'), 5_000, "room after memory");
    const roomInput = document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
    nativeSet(roomInput, "What is the deploy target?");
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="memory-badge"]'), 15_000, "memory badge");
    check("studio shows the memories used by a reply", Boolean(document.querySelector('[data-testid="memory-badge"]')));
    await waitFor(() => !document.querySelector('[data-testid="chat-stop"]'), 15_000, "memory turn complete");

    // Generic profile memory: the server stores a durable fact from ordinary
    // language and schedules one follow-up without knowing the subject.
    nativeSet(roomInput, 'I have a campervan (21") near 94901');
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(async () => {
      const page = await json<{ data: Array<{ path: string }> }>(`${api}/v1/notes?workspace=${workspace.id}`);
      return page.data.some((entry) => entry.path === "me/has/campervan-21");
    }, 15_000, "profile fact");
    check("studio stores a generic profile fact", true);
    const triggers = await json<{ data: Array<{ kind: string; reason: string }> }>(
      `${api}/v1/triggers?workspace=${workspace.id}`,
    );
    check("profile fact schedules one decoupled follow-up",
      triggers.data.some((trigger) => trigger.kind === "check" && trigger.reason.includes("campervan")));
    await waitFor(() => !document.querySelector('[data-testid="chat-stop"]'), 15_000, "profile turn complete");

    // Presence is derived on the server from the live turn, so a member shows
    // as speaking only while the reply is generating.
    check("studio shows quiet presence when nobody is replying",
      (document.querySelector('[data-testid="room-presence"]')?.textContent ?? "").includes("quiet"));
    nativeSet(roomInput, "SLOW-STUDIO presence probe");
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(() => (document.querySelector('[data-testid="room-presence"]')?.textContent ?? "").includes("speaking"), 15_000, "presence speaking");
    check("studio shows the member who is speaking",
      Boolean(document.querySelector('[data-testid="room-speaking"]')));
    await waitFor(() => !document.querySelector('[data-testid="chat-stop"]'), 20_000, "presence turn complete");
    await waitFor(() => (document.querySelector('[data-testid="room-presence"]')?.textContent ?? "").includes("quiet"), 10_000, "presence quiet again");
    check("studio clears presence when the turn ends", true);

    // Memory is a graph. `me`, `owner`, `person` are all just roots; the server
    // does not hardcode any of them.
    document.querySelector<HTMLButtonElement>('[data-testid="nav-memory"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="memory-graph-edge"]'), 10_000, "memory graph");
    check("studio projects memory as a graph", true);
    const roots = Array.from(document.querySelectorAll('[data-testid="memory-graph-root"]'))
      .map((button) => button.textContent?.trim());
    check("studio offers graph roots as projections",
      roots.includes("me") && roots.includes("owner"), roots.join(","));
    const meGraph = await json<{ root: string; edges: Array<{ to: string }> }>(
      `${api}/v1/memory/graph?workspace=${workspace.id}&root=me`,
    );
    check("graph projection is rooted at me",
      meGraph.root === "me" && meGraph.edges.length > 0 && meGraph.edges.every((edge) => edge.to.startsWith("me/")),
      meGraph.edges.map((edge) => edge.to).join(","));

    // Skills are disk bundles. The server lists them and injects SKILL.md into
    // the agent prompt; it never imports the skill's domain code.
    const skillPage = await json<{ data: Array<{ id: string; name: string }> }>(`${api}/v1/skills`);
    check("studio lists the injectable skill",
      skillPage.data.some((skill) => skill.id === "skill_reserve_california"));
    const skill = await json<{ instructions: string; files: string[] }>(`${api}/v1/skills/skill_reserve_california`);
    check("skill bundle carries instructions and files",
      skill.instructions.includes("Reserve California") && skill.files.includes("search.ts"));

    // Skills are authorable from the studio, and a git root commits the write.
    const authored = await json<{ bundle: { id: string; name: string }; commit?: string }>(`${api}/v1/skills`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "skill_test_authored",
        name: "Test authored skill",
        instructions: "Use this only in the studio e2e.",
      }),
    });
    check("the API authors a skill bundle and commits it",
      authored.bundle.id === "skill_test_authored" && typeof authored.commit === "string");
    const skillsPage = await json<{
      data: Array<{ id: string }>;
      source: { root: string; git?: { commit?: string } };
      history: Array<{ commit: string; subject: string }>;
    }>(`${api}/v1/skills`);
    check("authored skill is listed",
      skillsPage.data.some((entry) => entry.id === "skill_test_authored"));
    check("git skills root reports its commit", skillsPage.source.git?.commit === authored.commit);
    check("skills history includes the import and the revision",
      skillsPage.history.some((entry) => entry.commit === importedCommit)
      && skillsPage.history.some((entry) => entry.commit === revisionCommit));

    // The commit view names the files it changed and returns their diff; a
    // per-skill log narrows the same history to one bundle.
    const authoredCommit = await json<{
      commit: string; subject: string; current: boolean;
      files: Array<{ path: string; status: string }>; diff: string; truncated: boolean;
    }>(`${api}/v1/skills/commits/${authored.commit}`);
    check("a commit view lists its changed files",
      authoredCommit.files.some((file) => file.path === "skill_test_authored/SKILL.md" && file.status === "added"));
    check("a commit view carries the diff",
      authoredCommit.diff.includes("+Use this only in the studio e2e.") && authoredCommit.current);
    const revisionView = await json<{ files: Array<{ path: string; status: string }>; diff: string }>(
      `${api}/v1/skills/commits/${revisionCommit}`,
    );
    check("a commit view shows a modification",
      revisionView.files.some((file) => file.path === "skill_reserve_california/SKILL.md" && file.status === "modified")
      && revisionView.diff.includes("+<!-- e2e revision -->"));
    const skillLog = await json<{ data: Array<{ commit: string }> }>(
      `${api}/v1/skills/skill_reserve_california/commits`,
    );
    check("a skill's own log only has commits that touch it",
      skillLog.data.some((entry) => entry.commit === revisionCommit)
      && skillLog.data.every((entry) => entry.commit !== authored.commit));
    const unknown = await fetch(`${api}/v1/skills/commits/${"a".repeat(40)}`);
    check("an unknown commit is a 404", unknown.status === 404);

    document.querySelector<HTMLButtonElement>('[data-testid="nav-skills"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="page-skills"]'), 10_000, "skills page");
    await waitFor(() => Array.from(document.querySelectorAll('[data-testid="skill-bundle"]'))
      .some((bundle) => bundle.textContent?.includes("skill_test_authored")), 10_000, "skill listed in UI");
    check("studio lists skill bundles", true);
    auditA11y("skills");
    check("studio shows the skills source", Boolean(document.querySelector('[data-testid="skills-source"]')));
    check("studio offers a refresh for a git skills root",
      Boolean(document.querySelector('[data-testid="skills-refresh"]')));
    check("studio keeps skill history behind a disclosure",
      Boolean(document.querySelector('[data-testid="skills-history"]')));
    check("studio shows the commit the bundles were read from",
      document.querySelector('[data-testid="skills-commit"]')?.textContent?.includes(authored.commit!.slice(0, 8)) === true);

    // Clicking a history row opens its file list and diff in place.
    document.querySelector<HTMLElement>('[data-testid="skills-history"] summary')?.click();
    await waitFor(() => document.querySelector('[data-testid="skill-commit"]'), 5_000, "commit rows");
    document.querySelector<HTMLButtonElement>('[data-testid="skill-commit"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="skill-commit-view"]'), 5_000, "commit view");
    check("studio opens a commit with its files and diff",
      document.querySelector('[data-testid="skill-commit-view"]')?.textContent?.includes("skill_test_authored/SKILL.md") === true
      && document.querySelector('[data-testid="skill-commit-diff"]')?.textContent?.includes("+Use this only in the studio e2e.") === true);
    auditA11y("skill commit");

    // A bundle's disclosure lists only the commits that touched it.
    const bundle = Array.from(document.querySelectorAll<HTMLDetailsElement>('[data-testid="skill-bundle"]'))
      .find((entry) => entry.textContent?.includes("skill_reserve_california"));
    bundle?.querySelector("summary")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await waitFor(() => bundle?.querySelector('[data-testid="skill-bundle-commit"]'), 5_000, "bundle commits");
    const bundleCommit = bundle?.querySelector<HTMLButtonElement>('[data-testid="skill-bundle-commit"]');
    check("a bundle lists its own commits",
      bundle?.textContent?.includes("reserve-california: document the search") === true);
    bundleCommit?.click();
    await waitFor(() => document.querySelector('[data-testid="skill-commit-diff"]')?.textContent?.includes("+<!-- e2e revision -->"), 5_000, "revision diff");
    check("a bundle commit opens its diff", true);
    document.querySelector<HTMLButtonElement>('[data-testid="skill-new-open"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="skill-new"]'), 5_000, "skill authoring form");
    check("studio offers skill authoring", Boolean(document.querySelector('[data-testid="skill-create"]')));
    auditA11y("skill authoring");

    document.querySelector<HTMLButtonElement>('[data-testid="nav-room"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="chat-input"]'), 5_000, "room after skills");
    const roomAgain = document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
    await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]');
      return button && button.textContent?.trim() === "Send";
    }, 10_000, "idle send after remount");

    // Stop a live turn over the Management API (the LAN-safe path).
    nativeSet(roomAgain, "SLOW-STUDIO");
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="chat-stop"]'), 10_000, "stop button");
    check("studio shows Stop while a turn is live", Boolean(document.querySelector('[data-testid="chat-stop"]')));
    document.querySelector<HTMLButtonElement>('[data-testid="chat-stop"]')?.click();
    await waitFor(() => !document.querySelector('[data-testid="chat-stop"]'), 15_000, "turn cleared");
    await waitFor(() => document.querySelector('[data-testid="chat-send"]')?.textContent?.trim() === "Send", 15_000, "idle after stop");
    check("studio stops the live turn", true);

    // Steer: the next send cancels the live turn and starts a corrected one.
    nativeSet(roomAgain, "STEER-SLOW");
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="chat-stop"]'), 15_000, "second stop button");
    nativeSet(roomAgain, "STEER-STUDIO");
    await waitFor(() => document.querySelector('[data-testid="chat-send"]')?.textContent?.trim() === "Steer", 5_000, "steer button");
    document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
    await waitFor(() => /Steer(ing|ed)/.test(document.body.textContent ?? ""), 20_000, "steer note");
    check("studio steers the live turn", true);

    // A project room is explicit: create it, then add a bot.
    document.querySelector<HTMLButtonElement>('[data-testid="room-create-open"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="room-create"]'), 5_000, "room create form");
    auditA11y("room create");
    nativeSet(document.querySelector<HTMLInputElement>('[data-testid="room-name"]'), "Project Atlas");
    const coderCheck = Array.from(document.querySelectorAll<HTMLLabelElement>(".room-create .member-check"))
      .find((label) => label.textContent?.trim() === "Coder")?.querySelector("input");
    coderCheck?.click();
    await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="room-create-submit"]')?.disabled, 5_000, "room create enabled");
    document.querySelector<HTMLButtonElement>('[data-testid="room-create-submit"]')?.click();
    await waitFor(() => Array.from(document.querySelectorAll('[data-testid="room-chip"]')).some((chip) => chip.textContent?.includes("Project Atlas")), 10_000, "project room chip");
    check("studio creates an explicit project room", true);
    check("the project room shows only its added bot",
      document.querySelector('[data-testid="room-roster"]')?.textContent?.includes("Coder") ?? false);
    check("project sessions let each bot report directly",
      document.querySelectorAll('[data-testid="room-session"]').length > 0);
  }

  document.querySelector<HTMLButtonElement>('[data-testid="nav-agents"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="add-teammate"]'), 5_000, "team page");
  auditA11y("agents");
  await waitFor(() => document.querySelector('[data-testid="custom-profile"]'), 10_000, "custom profile");
  auditA11y("teammate profile");
  check("team shows the generated profile surface",
    document.querySelector('[data-testid="custom-profile"]')?.textContent?.includes("Surface from the agent.") ?? false,
    document.querySelector('[data-testid="custom-profile"]')?.textContent?.slice(0, 80));
  const resetSurface = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="custom-profile"] button'))
    .find((button) => button.textContent?.trim() === "Reset");
  resetSurface?.click();
  await waitFor(() => document.querySelector('[data-testid="agent-profile"]'), 10_000, "profile reset");
  check("studio restores the default profile", Boolean(document.querySelector('[data-testid="agent-profile"]')));

  document.querySelector<HTMLButtonElement>('[data-testid="add-teammate"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="agent-form"]'), 5_000, "agent form");
  const agentName = document.querySelector<HTMLInputElement>('[data-testid="agent-name"]');
  const agentSoul = document.querySelector<HTMLTextAreaElement>('[data-testid="agent-soul"]');
  nativeSet(agentName, "Studio Worker");
  nativeSet(agentSoul, "Own the work. Report one disposition.");
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="agent-create"]')?.disabled, 5_000, "agent create enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="agent-create"]')?.click();
  await waitFor(() => document.body.textContent?.includes("Studio Worker"), 10_000, "agent created");
  check("studio creates an agent through the management API", document.body.textContent?.includes("Studio Worker") ?? false);

  // Event subscriptions are bot configuration, edited in the advanced profile section.
  await waitFor(() => document.querySelector('[data-testid="subscriptions"]'), 5_000, "subscription editor");
  document.querySelector<HTMLButtonElement>('[data-testid="add-wake"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="subscriptions"] .sub-card-fields input.mono'), 3_000, "subscription fields");
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="subscriptions"] .sub-card-fields input.mono'), "e.kind == 'push'");
  document.querySelector<HTMLButtonElement>('[data-testid="save-bot"]')?.click();
  await waitFor(() => document.body.textContent?.includes("Saved."), 10_000, "bot save");
  const agentPage = await json<{ data: Array<{ id: string; name: string; parent?: string; skills: string[]; subscriptions: Array<{ when: string }> }> }>(
    `${api}/v1/agents?workspace=${workspace.id}`,
  );
  const worker = agentPage.data.find((agent) => agent.name === "Studio Worker");
  check("studio saves an explicit event subscription", worker?.subscriptions[0]?.when === "e.kind == 'push'", worker?.subscriptions[0]?.when ?? "missing");

  // Time is the first-class wake channel: a plain-language preset adds one from the profile.
  const preset = document.querySelector<HTMLSelectElement>('[data-testid="time-wake-preset"]');
  if (preset) {
    preset.value = "hourly";
    preset.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const timeInputs = document.querySelectorAll<HTMLInputElement>('[data-testid="time-wake"] input');
  nativeSet(timeInputs[0] ?? null, "Check the build");
  document.querySelector<HTMLButtonElement>('[data-testid="time-wake-add"]')?.click();
  await waitFor(async () => {
    const page = await json<{ data: Array<{ kind: string; cron?: string; action: { kind: string; agent?: string } }> }>(`${api}/v1/triggers?workspace=${workspace.id}`);
    return page.data.some((trigger) => trigger.kind === "schedule" && trigger.cron === "0 * * * *" && trigger.action.kind === "task" && trigger.action.agent === worker?.id);
  }, 10_000, "time wake");
  check("studio adds a time wake from a preset", true);

  await waitFor(() => document.querySelector("#bot-skills"), 5_000, "manifest editor");
  await waitFor(() => Array.from(document.querySelectorAll<HTMLOptionElement>("datalist option"))
    .some((option) => option.value === "skill_reserve_california"), 5_000, "skill options");
  check("studio offers discovered skills when injecting", true);
  nativeSet(document.querySelector<HTMLInputElement>("#bot-skills"), "skill_review");
  document.querySelector<HTMLButtonElement>('[data-testid="save-bot"]')?.click();
  await waitFor(async () => {
    const manifest = await json<{ skills: string[] }>(`${api}/v1/agents/${worker?.id}/manifest`);
    return manifest.skills[0] === "skill_review";
  }, 10_000, "manifest skills");
  const manifest = await json<{ skills: string[] }>(`${api}/v1/agents/${worker?.id}/manifest`);
  check("studio saves injected skills in the manifest", manifest.skills[0] === "skill_review", manifest.skills.join(","));

  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="child-name"]'), "Studio Reviewer");
  nativeSet(document.querySelector<HTMLTextAreaElement>('[data-testid="child-soul"]'), "Review the change.");
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="child-add"]')?.disabled, 5_000, "child create enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="child-add"]')?.click();
  await waitFor(() => document.body.textContent?.includes("Studio Reviewer"), 10_000, "child created");
  const withChild = await json<{ data: Array<{ id: string; name: string; parent?: string }> }>(
    `${api}/v1/agents?workspace=${workspace.id}`,
  );
  const child = withChild.data.find((agent) => agent.name === "Studio Reviewer");
  check("studio creates a child under its parent", Boolean(child?.parent) && child?.parent === worker?.id, child?.parent ?? "missing");

  // A DM is a room with exactly one bot; it is created from the bot's profile.
  const messageButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((button) => button.textContent?.trim() === "Message Studio Worker");
  messageButton?.click();
  await waitFor(() => Array.from(document.querySelectorAll('[data-testid="room-chip"]')).some((chip) => chip.textContent?.includes("Studio Worker")), 10_000, "dm room chip");
  check("studio opens a DM with a bot", true);
  document.querySelector<HTMLButtonElement>('[data-testid="nav-agents"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="agent-profile"]'), 5_000, "profile after dm");

  document.querySelector<HTMLButtonElement>('[data-testid="nav-schedules"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="schedule-form"]'), 5_000, "schedules page");
  auditA11y("schedules");
  nativeSet(document.querySelector('[data-testid="schedule-goal"]'), "Studio schedule");
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="schedule-create"]')?.disabled, 5_000, "schedule create enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="schedule-create"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="schedule-row"]'), 10_000, "schedule row");
  check("studio creates a schedule trigger", Boolean(document.querySelector('[data-testid="schedule-row"]')));

  document.querySelector<HTMLButtonElement>('[data-testid="nav-tasks"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="task-goal"]'), 5_000, "tasks page");
  auditA11y("tasks");
  nativeSet(document.querySelector('[data-testid="task-goal"]'), "Studio task");
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="task-create"]')?.disabled, 5_000, "task create enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="task-create"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="task-row"]'), 10_000, "task row");
  check("studio creates a durable task", Boolean(document.querySelector('[data-testid="task-row"]')));
  await waitFor(() => document.querySelector('[data-testid="task-brief"]'), 10_000, "task brief");
  check("studio shows the task brief", true);

  // A loop task keeps running until satisfied, then asks the owner when its budget ends.
  const loopTask = await json<{ id: string }>(`${api}/v1/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      workspace: workspace.id,
      goal: "Loop until green",
      input: "start",
      env: { "obot.loop.until": "the checks are green", "obot.loop.max": "2", "obot.loop.round": "0" },
    }),
  });
  const loopState = await waitFor(async () => {
    const task = await json<{ state: string }>(`${api}/v1/tasks/${loopTask.id}`);
    return task.state === "in_review" ? task : undefined;
  }, 25_000, "loop budget");
  check("autonomous loop runs until the round budget and asks the owner", loopState?.state === "in_review", loopState?.state);
  const loopAttention = await json<{ data: Array<{ id: string; question: string; task: string }> }>(`${api}/v1/attention?workspace=${workspace.id}`);
  check("loop exhaustion creates one owner question",
    loopAttention.data.some((item) => item.task === loopTask.id && item.question.includes("Loop budget exhausted")));

  // Needs you: the open loop question is listed and opens its task.
  document.querySelector<HTMLElement>('[data-testid="nav-more"] > summary')?.click();
  document.querySelector<HTMLButtonElement>('[data-testid="nav-attention"]')?.click();
  await waitFor(() => document.querySelectorAll('[data-testid="attention-item"]').length > 0, 10_000, "attention list");
  check("studio renders an open owner question",
    (document.querySelector('[data-testid="attention-list"]')?.textContent ?? "").includes("Loop budget exhausted"));
  const loopCard = Array.from(document.querySelectorAll('[data-testid="attention-item"]'))
    .find((element) => element.textContent?.includes("Loop budget exhausted"));
  const openTaskButton = Array.from(loopCard?.querySelectorAll("button") ?? [])
    .find((button) => button.textContent?.includes("Open task"));
  check("an attention item offers its task", Boolean(openTaskButton));
  openTaskButton?.click();
  await waitFor(() => document.querySelector('[data-testid="page-tasks"]')?.textContent?.includes("Loop until green"), 10_000, "task from attention");
  check("Needs you opens the task that asked", true);

  document.querySelector<HTMLButtonElement>('[data-testid="nav-activity"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="feed-list"]'), 10_000, "activity feed");
  check("studio renders the activity feed", (document.querySelectorAll('[data-testid="feed-item"]').length > 0));
  auditA11y("activity");

  await json(`${api}/v1/entries`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspace: workspace.id, kind: "observation", scope: { kind: "workspace" }, text: "audit observation" }),
  });
  document.querySelector<HTMLButtonElement>('[data-testid="nav-audit"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="audit-list"]'), 10_000, "audit list");
  auditA11y("audit");
  check("studio renders the raw ledger audit",
    document.querySelectorAll('[data-testid="audit-entry"]').length > 0);
  const auditKind = document.querySelector<HTMLSelectElement>('[data-testid="audit-kind"]');
  if (auditKind) {
    auditKind.value = "observation";
    auditKind.dispatchEvent(new Event("change", { bubbles: true }));
  }
  await waitFor(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="audit-entry"] .feed-kind'));
    return rows.length > 0 && rows.every((row) => row.textContent === "observation");
  }, 10_000, "audit kind filter");
  check("studio filters the audit by kind", true);

  document.querySelector<HTMLButtonElement>('[data-testid="nav-settings"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="settings-api"]'), 5_000, "settings page");
  auditA11y("settings");
  // A budget is a workspace setting with a meter. Saving it, clearing it and
  // the room refusal are all observable in the rendered console.
  auditA11y("budget");
  check("studio renders the budget meter", Boolean(document.querySelector('[data-testid="budget-state"]')));
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="budget-amount"]'), "5");
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="budget-save"]')?.disabled, 5_000, "budget save enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="budget-save"]')?.click();
  await waitFor(() => (document.querySelector('[data-testid="budget-state"]')?.textContent ?? "none").includes("%"), 10_000, "budget saved");
  check("studio saves a monthly budget",
    (document.querySelector('[data-testid="budget-state"]')?.textContent ?? "").includes("%"));
  document.querySelector<HTMLButtonElement>('[data-testid="budget-clear"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="budget-state"]')?.textContent === "none", 10_000, "budget cleared");
  check("studio clears a monthly budget", true);

  // Webhooks: a URL that cannot receive events still proves the queue, the
  // one-time secret and the manual retry. The receiver is deliberately wrong.
  check("studio shows an empty webhook list", Boolean(document.querySelector('[data-testid="webhook-list"]')));
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="webhook-url"]'), `${api}/not-a-webhook`);
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="webhook-events"]'), "entry.appended");
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')?.disabled, 5_000, "webhook create enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="webhook-create"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="webhook-secret"]'), 10_000, "webhook secret");
  check("studio shows the webhook signing secret once",
    (document.querySelector('[data-testid="webhook-secret"]')?.textContent ?? "").includes("whsec_"));
  await waitFor(() => document.querySelector('[data-testid="webhook-row"]'), 10_000, "webhook row");
  check("studio lists the registered webhook", true);
  await json(`${api}/v1/entries`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspace: workspace.id, kind: "observation", scope: { kind: "workspace" }, text: "outbox studio event" }),
  });
  await waitFor(() => document.querySelector('[data-testid="outbox-row"]'), 20_000, "outbox row");
  check("studio shows a queued delivery for a published event", true);
  check("studio offers a retry for an undelivered event",
    Boolean(document.querySelector('[data-testid="outbox-retry"]')));
  await waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>('[data-testid="outbox-retry"]');
    return Boolean(button) && !button!.disabled;
  }, 10_000, "outbox retry enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="outbox-retry"]')?.click();
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="outbox-retry"]')?.disabled, 10_000, "retry settled");
  check("studio retries a delivery", true);
  auditA11y("outbox");

  // Loading, error and empty are one contract: a page shows the placeholder
  // until its first response, never "nothing here" while a request is in
  // flight, and an error line above the content when a load fails.
  const realFetch = globalThis.fetch;
  const slowFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (target.includes("/v1/agents")) await Bun.sleep(1_200);
    return realFetch(input, init);
  }) as unknown as typeof fetch;
  globalThis.fetch = slowFetch;
  try {
    document.querySelector<HTMLButtonElement>('[data-testid="nav-agents"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="loading"]'), 3_000, "agents loading placeholder");
    check("a page shows a loading placeholder before its first response",
      (document.querySelector('[data-testid="loading"]')?.textContent ?? "").includes("Loading"));
    await waitFor(() => document.querySelector('[data-testid="agent-row"], [data-testid="agents-list"] .empty-line'), 20_000, "agents settled");
    check("the loading placeholder clears once the page has data",
      document.querySelector('[data-testid="loading"]') === null);
  } finally {
    globalThis.fetch = realFetch;
  }
  // Back to Settings for the remaining panels.
  document.querySelector<HTMLButtonElement>('[data-testid="nav-settings"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="notify-plugin"]'), 10_000, "settings after loading check");

  // Notification channels are owner preferences stored on the server.
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="notify-plugin"]'), "slack");
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="notify-target"]'), "D1");
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="notify-add"]')?.disabled, 5_000, "channel add enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="notify-add"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="channel-row"]'), 10_000, "notification channel");
  check("studio saves a notification channel",
    (document.querySelector('[data-testid="channel-row"]')?.textContent ?? "").includes("D1"));
  Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="channel-row"] button'))
    .find((button) => button.textContent === "Remove")?.click();
  await waitFor(() => !document.querySelector('[data-testid="channel-row"]'), 10_000, "channel removed");
  check("studio removes a notification channel", true);

  // The panel disables its buttons while a request is in flight; wait for the
  // remove button to be actionable so the click cannot land on a busy panel.
  await waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>('[data-testid="webhook-remove"]');
    return Boolean(button) && !button!.disabled;
  }, 10_000, "webhook remove enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="webhook-remove"]')?.click();
  await waitFor(() => !document.querySelector('[data-testid="webhook-row"]'), 15_000, "webhook removed");
  check("studio removes a webhook", true);
  check("studio settings shows the management API", document.querySelector('[data-testid="settings-api"]')?.textContent === studioBase);
  check("studio settings shows the AHP endpoint", document.querySelector('[data-testid="settings-ahp"]')?.textContent === `ws://127.0.0.1:${studioPort}/ahp`);
  const pluginSelect = document.querySelector<HTMLSelectElement>('[data-testid="source-plugin"]');
  check("studio lists source plugins",
    ["command", "github", "webhook", "slack"].every((id) =>
      Array.from(pluginSelect?.options ?? []).some((option) => option.value === id)),
    Array.from(pluginSelect?.options ?? []).map((option) => option.value).join(","));
  if (pluginSelect) {
    pluginSelect.value = "command";
    pluginSelect.dispatchEvent(new Event("change", { bubbles: true }));
  }
  await waitFor(() => document.querySelector('[data-testid="source-config-command"]'), 5_000, "plugin config");
  check("studio renders a plugin's own config fields", true);
  if (pluginSelect) {
    pluginSelect.value = "webhook";
    pluginSelect.dispatchEvent(new Event("change", { bubbles: true }));
  }
  document.querySelector<HTMLButtonElement>('[data-testid="token-create"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="token-secret"]'), 10_000, "owner token");
  check("studio mints an owner token and shows it once",
    (document.querySelector('[data-testid="token-secret"]')?.textContent ?? "").includes("obot_"));

  document.querySelector<HTMLButtonElement>('[data-testid="export-workspace"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="export-info"]'), 10_000, "workspace export");
  check("studio exports a workspace with a checksum",
    (document.querySelector('[data-testid="export-info"]')?.textContent ?? "").includes("/v1/exports/"));

  document.querySelector<HTMLButtonElement>('[data-testid="source-connect"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="source-test-webhook"]'), 10_000, "connected source");
  check("studio connects a plugin source and shows its ingest URL",
    (document.body.textContent ?? "").includes("/v1/sources/"));
  document.querySelector<HTMLButtonElement>('[data-testid="source-test-webhook"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="source-sample"]'), 15_000, "sample event");
  check("studio sends a generic event through the ambient loop",
    (document.querySelector('[data-testid="source-sample"]')?.textContent ?? "").includes("accepted"));

  // An exhausted budget refuses the next room turn before the model is called,
  // and the composer shows the refusal instead of a silent failure.
  await json(`${api}/v1/workspaces/${workspace.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ budget: { monthly: { amount: 0.000001, currency: "USD" }, warnAt: 10, onExhausted: "pause" } }),
  });
  document.querySelector<HTMLButtonElement>('[data-testid="nav-room"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="chat-input"]'), 10_000, "room with a budget");
  nativeSet(document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]'), "BUDGET studio turn");
  document.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')?.click();
  await waitFor(() => (document.querySelector(".error-line")?.textContent ?? "").toLowerCase().includes("budget"), 15_000, "budget refusal");
  check("studio shows the budget refusal in the room", true);
  await json(`${api}/v1/workspaces/${workspace.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ budget: null }),
  });
  document.querySelector<HTMLButtonElement>('[data-testid="nav-settings"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="settings-api"]'), 5_000, "settings after budget");

  // Channel DMs become room turns only after a one-time link code binds the
  // sender to the workspace. The core owns the gate; the plugin owns identity.
  const slackSource = await json<{ id: string }>(`${api}/v1/sources`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspace: workspace.id, plugin: "slack", credential: "slack-test", config: { channel: "D1" }, allow: [] }),
  });
  const slackIngest = `${api}/v1/sources/${slackSource.id}/ingest`;
  const slackEvent = (ts: string) => JSON.stringify({
    type: "event_callback",
    event: { type: "message", user: "U-STUDIO", text: "hello from slack", channel: "D1", ts },
  });
  const unlinked = await json<{ status: string }>(slackIngest, {
    method: "POST", headers: { "content-type": "application/json" }, body: slackEvent("111.1"),
  });
  check("an unlinked channel user cannot reach a room", unlinked.status === "link_required", unlinked.status);

  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="channel-link-create"]')?.disabled, 10_000, "channel plugin ready");
  document.querySelector<HTMLButtonElement>('[data-testid="channel-link-create"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="channel-link-code"]'), 10_000, "channel link code");
  const linkCode = document.querySelector('[data-testid="channel-link-code"] strong')?.textContent?.trim() ?? "";
  check("studio generates a channel link code", linkCode.startsWith("obot-"), linkCode);
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="channel-claim-code"]'), linkCode);
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="channel-claim-handle"]'), "U-STUDIO");
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="channel-claim"]')?.disabled, 5_000, "claim enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="channel-claim"]')?.click();
  await waitFor(() => Array.from(document.querySelectorAll('[data-testid="channel-link-row"]'))
    .some((row) => row.textContent?.includes("U-STUDIO")), 10_000, "claimed link row");
  check("studio claims a link code for a channel user", true);

  const linked = await json<{ status: string; reply?: string; room?: string }>(slackIngest, {
    method: "POST", headers: { "content-type": "application/json" }, body: slackEvent("111.1"),
  });
  check("a linked channel message becomes a room turn",
    linked.status === "replied" && (linked.reply ?? "").includes("PONG-STUDIO"),
    `${linked.status}: ${(linked.reply ?? "").slice(0, 80)}`);
  const retried = await json<{ status: string }>(slackIngest, {
    method: "POST", headers: { "content-type": "application/json" }, body: slackEvent("111.1"),
  });
  const dmMessages = await json<{ data: Array<{ via: string }> }>(`${api}/v1/rooms/${linked.room}/chat?tail=1`);
  check("a channel retry coalesces instead of doubling the turn",
    retried.status === "replied" && dmMessages.data.filter((message) => message.via === "channel:slack").length === 2,
    `${dmMessages.data.filter((message) => message.via === "channel:slack").length} channel messages`);

  // A poll plugin runs a command that owns auth and prints generic context.
  // Placeholders read the source config; nothing here knows the domain.
  const pollScript = join(tmp, "poll.ts");
  writeFileSync(pollScript, `const [scope] = process.argv.slice(2);
console.log(JSON.stringify([{
  id: "e2e-item", text: "Scope " + scope, where: scope, at: "2026-03-01T09:00:00Z"
}]));`);
  const pollSource = await json<{ id: string }>(`${api}/v1/sources`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      workspace: workspace.id, plugin: "command", credential: "command-managed",
      config: { scope: "primary", command: ["bun", pollScript, "{scope}", "{cursor}"], pollMs: 200 },
    }),
  });
  await waitFor(async () => {
    const feed = await json<{ data: Array<{ text: string }> }>(`${api}/v1/feed?workspace=${workspace.id}`);
    return feed.data.some((item) => item.text.includes("command:primary"));
  }, 20_000, "poll plugin");
  check("a poll plugin feeds the ambient loop", true);
  const polled = await json<{ data: Array<{ id: string; config: { cursor?: string; lastError?: string } }> }>(
    `${api}/v1/sources?workspace=${workspace.id}`,
  );
  const pollRow = polled.data.find((source) => source.id === pollSource.id);
  check("the poller records a cursor and no error",
    Boolean(pollRow?.config.cursor) && !pollRow?.config.lastError, pollRow?.config.cursor);

  // A server profile lets the same Studio run against another host.
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="server-name"]'), "E2E remote");
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="server-api"]'), api);
  await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-testid="server-add"]')?.disabled, 5_000, "server add enabled");
  document.querySelector<HTMLButtonElement>('[data-testid="server-add"]')?.click();
  await waitFor(() => Array.from(document.querySelectorAll('[data-testid="server-row"]'))
    .some((row) => row.textContent?.includes(api)), 10_000, "server profile");
  check("studio saves a server profile for another host", true);
  document.querySelector<HTMLButtonElement>('[data-testid="server-activate"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="server-note"]')?.textContent?.includes("Active"), 5_000, "active server");
  const savedServers = JSON.parse(window.localStorage.getItem("obot_servers") ?? "{}") as { active?: string; profiles?: Array<{ api: string }> };
  check("studio activates a saved server profile",
    Boolean(savedServers.active) && Boolean(savedServers.profiles?.some((profile) => profile.api === api)));

  // Pairing: a one-time QR offer, an X25519 accept and a revocable device.
  document.querySelector<HTMLButtonElement>('[data-testid="pairing-create"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="pairing-offer"]'), 10_000, "pairing offer");
  const qr = document.querySelector('[data-testid="pairing-offer"] code')?.textContent ?? "";
  check("studio creates a pairing QR payload", qr.startsWith("obot://pair?"), qr.slice(0, 40));
  check("the pairing payload carries no token or workspace",
    !qr.includes("token") && !qr.includes("ws_"));
  const qrSvg = document.querySelector('[data-testid="pairing-qr"] svg');
  check("studio renders the pairing payload as a scannable QR",
    Boolean(qrSvg) && (qrSvg?.querySelectorAll("path, rect").length ?? 0) > 0);
  await waitFor(() => (document.querySelector('[data-testid="pairing-fingerprint"]')?.textContent ?? "").length >= 16, 10_000, "pairing fingerprint");
  check("studio shows the server pairing fingerprint", true);

  const offer = await json<{ code: string; publicKey: string; fingerprint: string }>(`${api}/v1/pairings`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "E2E device" }),
  });
  const client = generateKeyPairSync("x25519");
  const clientPublic = (client.publicKey.export({ format: "jwk" }) as { x: string }).x;
  const accepted = await json<{ device: { id: string; name: string }; serverPublicKey: string; proof: string; token: string }>(
    `${api}/v1/pairings/accept`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: offer.code, publicKey: clientPublic, name: "E2E device" }) },
  );
  check("the pairing accept returns a device and a derived-key proof",
    accepted.device.name === "E2E device" && accepted.serverPublicKey === offer.publicKey && accepted.proof.length > 20);
  const pairingList = await json<{ data: Array<{ id: string; name: string }> }>(`${api}/v1/pairings`);
  check("studio lists the paired device",
    pairingList.data.some((device) => device.id === accepted.device.id));
  const revoked = await json<{ removed: boolean }>(`${api}/v1/pairings/${accepted.device.id}`, { method: "DELETE" });
  check("a paired device can be revoked", revoked.removed === true);

  document.querySelector<HTMLButtonElement>('[data-testid="nav-activity"]')?.click();
  await waitFor(() => document.querySelector('[data-testid="feed-list"]'), 10_000, "activity after sample");
  await waitFor(() => Array.from(document.querySelectorAll('[data-testid="feed-item"] .card-table'))
    .some((table) => table.textContent?.includes("source")), 10_000, "wake cause");
  check("activity shows the wake cause", true);

  // Empty and loading are different states. A cold boot into a brand-new
  // workspace starts with no schedules; while that first request is in flight
  // the page must say "loading", and only after it settles may it say "none".
  const emptyStateWs = await json<{ id: string; name: string }>(`${api}/v1/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Empty states", kind: "app" }),
  });
  const remount = async (workspaceId: string): Promise<void> => {
    root?.unmount();
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.getElementById("root")!);
    root.render(React.createElement(App, { initialWorkspaceId: workspaceId }));
    await waitFor(() => document.querySelector('[data-testid="nav-schedules"]'), 10_000, "shell after remount");
  };

  const scheduleFetch = globalThis.fetch;
  const heldFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (target.includes("/v1/triggers")) await Bun.sleep(1_500);
    return scheduleFetch(input, init);
  }) as unknown as typeof fetch;
  globalThis.fetch = heldFetch;
  try {
    await remount(emptyStateWs.id);
    document.querySelector<HTMLButtonElement>('[data-testid="nav-schedules"]')?.click();
    await waitFor(() => document.querySelector('[data-testid="loading"]'), 4_000, "empty list loading placeholder");
    const duringLoad = document.querySelector('[data-testid="schedules-list"]')?.textContent ?? "";
    check("an empty list shows the placeholder, not the empty copy, while loading",
      duringLoad.includes("Loading") && !duringLoad.includes("No schedules"), duringLoad.trim());
    await waitFor(() => (document.querySelector('[data-testid="schedules-list"]')?.textContent ?? "").includes("No schedules"), 20_000, "empty list settled");
    check("the empty copy appears once the load settles",
      document.querySelector('[data-testid="loading"]') === null);
  } finally {
    globalThis.fetch = scheduleFetch;
  }
  root?.unmount();
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!);
  root.render(React.createElement(App, { initialWorkspaceId: workspace.id }));
  await waitFor(() => document.querySelector('[data-testid="nav-tasks"]'), 10_000, "main workspace shell");
  check("studio reboots into the main workspace", true);

  // A real outage: kill the backend only, so the studio keeps serving the
  // shell while its API calls fail. Every page must say so, keep its
  // navigation, and recover on its own when the backend returns.
  backendProcess?.kill("SIGTERM");
  await waitFor(async () => {
    try {
      return !(await fetch(`${api}/v1/health`)).ok;
    } catch {
      return true;
    }
  }, 10_000, "backend down");

  const softly = async (read: () => boolean, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (read()) return true;
      await Bun.sleep(50);
    }
    return false;
  };
  const navIds = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="nav-"]'))
    .map((el) => el.getAttribute("data-testid")!)
    .filter((id) => id !== "nav-primary" && id !== "nav-more");
  const silent: string[] = [];
  for (const id of navIds) {
    document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)?.click();
    await Bun.sleep(120);
    if (!(await softly(() => Boolean(document.querySelector(".error-line")), 6_000))) silent.push(id);
  }
  check("every page surfaces an outage as an error line", silent.length === 0,
    `${navIds.length} pages, silent: ${silent.join(",") || "none"}`);
  check("the error state keeps navigation and the shell",
    Boolean(document.querySelector("main")) && Boolean(document.querySelector('[data-testid="nav-room"]')));

  document.querySelector<HTMLButtonElement>('[data-testid="nav-tasks"]')?.click();
  await softly(() => Boolean(document.querySelector(".error-line")), 5_000);
  await startBackend();
  try {
    await waitFor(() => document.querySelector(".error-line") === null, 20_000, "error line cleared");
  } catch (cause) {
    console.log("DIAG error lines:", Array.from(document.querySelectorAll(".error-line")).map((el) => el.textContent).join(" | "));
    console.log("DIAG page:", document.querySelector('[aria-current="page"]')?.textContent);
    console.log("DIAG task rows:", document.querySelectorAll('[data-testid="task-row"]').length);
    throw cause;
  }
  check("the page recovers when the server returns", document.querySelector(".error-line") === null);

  // Welcome: a server with no workspace must open on the only screen that can
  // create one, and the button must really create it.
  const welcomePort = reservePort();
  const welcomeApi = `http://127.0.0.1:${welcomePort}`;
  processes.push(Bun.spawn(["bun", "server/index.ts"], {
    cwd: APP_DIR,
    env: { ...backendEnv, OBOT_PORT: String(welcomePort), OBOT_DB: join(tmp, "welcome.db") },
    stdout: "pipe",
    stderr: "pipe",
  }));
  await waitFor(async () => {
    try {
      return (await fetch(`${welcomeApi}/v1/health`)).ok;
    } catch {
      return false;
    }
  }, 15_000, "welcome backend");
  const { ApiClient } = await import("./src/api.ts");
  const { WelcomePage } = await import("./src/pages/Welcome.tsx");
  let welcomed: { id: string; name: string } | undefined;
  root?.unmount();
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById("root")!);
  root.render(React.createElement(WelcomePage, {
    api: new ApiClient(welcomeApi),
    onReady: (created) => { welcomed = created as { id: string; name: string }; },
  }));
  await waitFor(() => document.querySelector('[data-testid="welcome"]'), 10_000, "welcome page");
  check("an empty server opens on the welcome page", true);
  nativeSet(document.querySelector<HTMLInputElement>('[data-testid="welcome-name"]'), "First Run");
  document.querySelector<HTMLButtonElement>('[data-testid="welcome-empty"]')?.click();
  await waitFor(() => welcomed, 15_000, "workspace created");
  check("welcome creates the first workspace", welcomed?.name === "First Run", welcomed?.name);
  const welcomedList = await json<{ data: Array<{ id: string }> }>(`${welcomeApi}/v1/workspaces`);
  check("the created workspace is on the server", welcomedList.data.some((entry) => entry.id === welcomed?.id));
  auditA11y("welcome");
} catch (error) {
  check("studio e2e completed without exception", false, String(error));
} finally {
  // Keep happy-dom registered: React's scheduler may still reference `window`
  // during teardown. The process exits explicitly below.
  inference?.stop(true);
  stopProcesses();
  rmSync(tmp, { recursive: true, force: true });
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${failed.length === 0 ? "VERIFIED" : "NOT VERIFIED"} — ${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
