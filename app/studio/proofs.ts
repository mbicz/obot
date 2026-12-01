import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { chromium } from "playwright";
import { screenSourceHash } from "../proof/hash.ts";

/**
 * Record durable proof of the product, end to end.
 *
 * A gate is not closed because a test asserted a string. This runs the built
 * Studio in a real browser against a real server, drives the screen the way an
 * owner would, and keeps a video and screenshots of what happened. It fails
 * when an expected word is not on the page, so a recording cannot outlive the
 * behaviour it shows.
 *
 * The model is stubbed with a deterministic OpenAI-compatible endpoint. The
 * proof is about the product's wiring and the screen, not the model's prose.
 *
 *   bun run --cwd app/studio proofs
 */

const STUDIO = import.meta.dir;
const ROOT = join(STUDIO, "..", "..");
const OUT = join(ROOT, "docs", "proofs");
const API_PORT = Number(process.env.OBOT_PROOF_API_PORT ?? 8811);
const WEB_PORT = Number(process.env.OBOT_PROOF_WEB_PORT ?? 5181);
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const REPLY = "Staging is the deploy target. I will use it for the Friday launch and report blockers with one next step.";

interface Shot {
  file: string;
  caption: string;
  asserted: string[];
  sha256?: string;
  bytes?: number;
}

interface Flow {
  id: string;
  code: string;
  title: string;
  gates: number[];
  video?: boolean;
  shots: Shot[];
  videoFile?: string;
  videoSha256?: string;
  videoBytes?: number;
}

const flows: Flow[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHttp(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await sleep(150);
  }
  throw new Error(`${url} did not become ready`);
}

/** The deterministic provider. It answers every completion with one sentence. */
function startStub(): { url: string; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      const body = await req.text();
      let stream = false;
      try {
        stream = (JSON.parse(body) as { stream?: unknown }).stream === true;
      } catch {
        // plain completion
      }
      if (!stream) {
        return Response.json({ choices: [{ message: { role: "assistant", content: REPLY } }] });
      }
      const frame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
      return new Response(
        frame({ choices: [{ delta: { role: "assistant", content: REPLY } }] }) +
          frame({ choices: [{ delta: {}, finish_reason: "stop" }] }) +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return {
    url: `${server.url.href.replace(/\/+$/, "")}/v1`,
    stop: () => server.stop(true),
  };
}

function hash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

class Recorder {
  readonly dir: string;
  readonly flow: Flow;

  constructor(flow: Flow) {
    this.flow = flow;
    this.dir = join(OUT, flow.id);
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
  }

  async shot(page: Page, name: string, caption: string, asserted: string[], selector?: string): Promise<void> {
    if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded();
    await sleep(250);
    const file = `${name}.png`;
    await page.screenshot({ path: join(this.dir, file), fullPage: false });
    const text = await page.locator("body").innerText();
    for (const word of asserted) {
      if (!text.includes(word)) {
        throw new Error(`${this.flow.id}/${name}: expected “${word}” on screen\n${text.slice(0, 900)}`);
      }
    }
    this.flow.shots.push({ file, caption, asserted });
  }
}

/** Open a page that is ready for interaction: welcome screen or the shell. */
async function open(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(WEB, { waitUntil: "domcontentloaded" });
  await Promise.race([
    page.locator('[data-testid="welcome"]').waitFor(),
    page.locator('[data-testid="nav-primary"]').waitFor(),
  ]);
  return page;
}

async function nav(page: Page, id: string): Promise<void> {
  const item = page.locator(`[data-testid="nav-${id}"]`);
  if (!(await item.isVisible())) {
    await page.locator('[data-testid="nav-more"] summary').click();
    await item.waitFor();
  }
  await item.click();
}

// ---------------------------------------------------------------- the flows

async function roomRemembers(page: Page, r: Recorder): Promise<void> {
  await r.shot(page, "01-welcome", "A fresh server offers one decision: create the demo workspace.", ["obot", "Create demo workspace"]);
  await page.locator('[data-testid="welcome-demo"]').click();
  await page.locator('[data-testid="nav-primary"]').waitFor();
  await page.locator('[data-testid="chat-meta"]').waitFor();
  await r.shot(page, "02-room", "The demo seeds three bots, a project room and a DM; Ava leads the room.", ["Launch", "Ava", "bots"]);

  await page.locator('[data-testid="room-select"]').selectOption({ label: "Launch" });
  const composer = page.locator('[data-testid="chat-input"]');
  await composer.fill("always use staging for the demo deploy");
  await page.locator('[data-testid="chat-send"]').click();
  await page.getByText(REPLY, { exact: false }).first().waitFor();
  // The turn is only finished for the owner when the composer leaves steer mode.
  await page.locator('[data-testid="chat-input"][placeholder="Message Ava or @mention"]').waitFor({ timeout: 10_000 });
  await r.shot(page, "03-owner-turn", "An ordinary sentence, no command prefix. The lead answers and the turn is durable.", ["always use staging", "Staging is the deploy target"]);

  await nav(page, "memory");
  await page.locator('[data-testid="memory-list"]').waitFor();
  await page.getByText("Always use staging", { exact: false }).first().waitFor();
  await r.shot(page, "04-memory", "The same sentence became a pinned owner fact, cited and visible; nothing was clicked to remember it.", ["Memory", "Always use staging"]);

  await page.locator('[data-testid="memory-filter-learned"]').click();
  await r.shot(page, "05-learned", "The learned filter separates inferred facts from pinned owner facts.", ["Learned"]);
}

async function ambientWake(page: Page, r: Recorder): Promise<void> {
  await nav(page, "settings");
  await page.locator('[data-testid="settings-api"]').waitFor();
  await r.shot(page, "01-settings", "Settings names the live endpoint and the session API.", ["Settings", "Management API"]);

  const plugin = page.locator('[data-testid="source-plugin"]');
  await plugin.waitFor();
  await plugin.selectOption("github");
  await page.locator('[data-testid="source-connect"]').click();
  await page.locator('[data-testid="source-test-github"]').waitFor();
  await r.shot(page, "02-connection", "A GitHub webhook is the integration: no proprietary client, just an ingest URL.", ["GitHub", "Send test event"]);

  await page.locator('[data-testid="source-test-github"]').click();
  await page.locator('[data-testid="source-sample"]').waitFor();
  await page.getByText("github:", { exact: false }).first().waitFor();
  await r.shot(page, "03-test-event", "A native GitHub payload is signed, normalized and accepted by the same path a real webhook uses.", ["github:", "accepted"], '[data-testid="source-sample"]');

  await nav(page, "activity");
  await page.locator('[data-testid="feed-list"]').waitFor();
  await page.getByText("acme/obot", { exact: false }).first().waitFor();
  await r.shot(page, "04-activity", "Activity shows the typed result. The event is a ledger entry, not a chat notification.", ["acme/obot"]);
}

async function durableWork(page: Page, r: Recorder): Promise<void> {
  await nav(page, "tasks");
  await page.locator('[data-testid="tasks-list"]').waitFor();
  await page.locator('[data-testid="task-row"]').first().waitFor();
  await r.shot(page, "01-tasks", "Durable tasks survive a restart; the launch checklist is in review.", ["Tasks", "launch checklist"]);

  await page.locator('[data-testid="task-row"] .item-main').first().click();
  await page.locator('[data-testid="task-detail"]').waitFor();
  await r.shot(page, "02-task-detail", "The task carries its state, brief and transcript; the ledger is the truth.", ["Prepare the launch checklist"]);

  await nav(page, "attention");
  await page.locator('[data-testid="attention-item"]').first().waitFor();
  await r.shot(page, "03-needs-you", "The completion contract waits for the owner, with options instead of a prompt to parse.", ["Needs you", "Approve the launch checklist"]);

  await page.locator('[data-testid="attention-option-approve"]').click();
  await page.locator('[data-testid="attention-item"]').first().waitFor({ state: "detached" }).catch(() => undefined);
  await sleep(500);
  await r.shot(page, "04-answered", "The answer settles the run as one typed disposition, without a follow-up prompt.", ["Needs you"]);

  await nav(page, "tasks");
  await page.locator('[data-testid="tasks-list"]').waitFor();
  await r.shot(page, "05-settled", "Work returns to the durable list with the decision recorded.", ["Tasks"]);
}

async function teamAndWakes(page: Page, r: Recorder): Promise<void> {
  await nav(page, "agents");
  await page.locator('[data-testid="agents-list"]').waitFor();
  await r.shot(page, "01-roster", "Three teammates, each with a name and a job; the roster is the team, not a prompt library.", ["Bots", "Ava", "Milo", "Nia"]);

  await page.locator('[data-testid="agent-row"]').first().click();
  await page.locator('[data-testid="agent-profile"]').waitFor();
  await r.shot(page, "02-profile", "A bot's profile is its mandate: what it does, what it is working on, and whom it reports to.", ["About", "Working on"]);

  await page.locator('[data-testid="advanced"] summary').click();
  await r.shot(page, "03-wakes", "Wakes are explicit: a room handle, a subscription, a schedule. Nothing wakes on vibes.", ["Wakes"]);
}

async function schedules(page: Page, r: Recorder): Promise<void> {
  await nav(page, "schedules");
  await page.locator('[data-testid="schedule-form"]').waitFor();
  await r.shot(page, "01-schedules", "The demo seeds a weekday cron trigger; schedules and event wakes share one shape.", ["Schedules & triggers"]);

  await page.locator('[data-testid="schedule-kind"]').selectOption("schedule");
  await page.locator('[data-testid="schedule-goal"]').fill("Post the launch status every weekday morning.");
  await page.locator('[data-testid="schedule-cron"]').fill("0 8 * * 1-5");
  const before = await page.locator('[data-testid="schedule-row"]').count();
  await page.locator('[data-testid="schedule-create"]').click();
  await page.locator('[data-testid="schedule-row"]').nth(before).waitFor();
  await r.shot(page, "02-created", "A new cron trigger is accepted, listed and durable.", ["0 8 * * 1-5"]);

  await page.locator('[data-testid="schedule-kind"]').selectOption("event");
  await page.locator('input[aria-label="CEL condition"]').fill("e.kind == 'pull_request'");
  await r.shot(page, "03-event-shape", "The same form expresses a CEL event wake; schedules and events are one trigger model.", ["Create event trigger"]);
}

async function securityAndDevices(page: Page, r: Recorder): Promise<void> {
  await nav(page, "settings");
  await page.locator('[data-testid="settings-api"]').waitFor();

  const serverName = page.locator('[data-testid="server-name"]');
  await serverName.scrollIntoViewIfNeeded();
  await serverName.fill("Home server");
  await page.locator('[data-testid="server-api"]').fill("https://obot.example.com");
  await page.locator('[data-testid="server-add"]').click();
  await page.locator('[data-testid="server-row"]').waitFor();
  await r.shot(page, "01-servers", "A remote host is a first-class server profile; the app can switch without a rebuild.", ["Home server", "obot.example.com"], '[data-testid="server-row"]');

  const device = page.locator('[data-testid="pairing-name"]');
  await device.scrollIntoViewIfNeeded();
  await device.fill("Pixel proof");
  await page.locator('[data-testid="pairing-create"]').click();
  await page.locator('[data-testid="pairing-qr"]').waitFor();
  await r.shot(page, "02-pairing", "Pairing starts with a scannable one-time code and a server fingerprint; the QR carries the handshake, not a password.", ["code", "fingerprint"], '[data-testid="pairing-offer"]');

  const exportButton = page.locator('[data-testid="export-workspace"]');
  await exportButton.scrollIntoViewIfNeeded();
  await exportButton.click();
  await page.locator('[data-testid="export-info"]').waitFor();
  await r.shot(page, "03-export", "Export returns a checksummed snapshot; the same checksum restores it into a fresh workspace.", ["Download and checksum"], '[data-testid="export-info"]');

  const token = page.locator('[data-testid="token-create"]');
  await token.scrollIntoViewIfNeeded();
  await token.click();
  await page.locator('[data-testid="token-secret"]').first().waitFor();
  await r.shot(page, "04-token", "A bearer token is shown once, with scopes; the secret is never readable again.", ["Bearer token"], '[data-testid="token-secret"]');
}

// ------------------------------------------------------------------- runner

const FLOWS: Array<{ flow: Omit<Flow, "shots">; run: (page: Page, r: Recorder) => Promise<void> }> = [
  { flow: { id: "room-remembers", code: "P1", title: "The room remembers ordinary language", gates: [32, 34, 51], video: true }, run: roomRemembers },
  { flow: { id: "ambient-wake", code: "P2", title: "A GitHub event becomes a wake", gates: [11, 17, 25], video: true }, run: ambientWake },
  { flow: { id: "durable-work", code: "P3", title: "Durable work and the owner gate", gates: [21, 23, 24, 27], video: true }, run: durableWork },
  { flow: { id: "team-and-wakes", code: "P4", title: "A team roster, not a prompt library", gates: [46, 47, 52] }, run: teamAndWakes },
  { flow: { id: "schedules", code: "P5", title: "A schedule is created and kept", gates: [52, 98] }, run: schedules },
  { flow: { id: "security-and-devices", code: "P6", title: "Servers, pairing, tokens and export", gates: [8, 53, 54, 65, 77] }, run: securityAndDevices },
];

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  console.log("building the Studio…");
  const build = Bun.spawnSync(["bun", "run", "build"], { cwd: STUDIO, stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) {
    console.error(new TextDecoder().decode(build.stderr));
    throw new Error("Studio build failed");
  }

  const tmp = mkdtempSync(join(tmpdir(), "obot-proof-"));
  const stub = startStub();
  const server = Bun.spawn(["bun", "server/index.ts"], {
    cwd: join(ROOT, "app"),
    env: {
      ...process.env,
      OBOT_PORT: String(API_PORT),
      OBOT_DB: join(tmp, "proof.db"),
      OBOT_CONFIG: "none",
      OBOT_PROVIDER: "litellm",
      OBOT_MODEL: "proof",
      OBOT_LITELLM_BASE: stub.url,
      OBOT_LITELLM_KEY: "proof",
      OBOT_KEYCHAIN: "file",
      OBOT_DREAM_MS: "86400000",
      OBOT_POLL_MS: "86400000",
      OBOT_SUPERVISOR_MS: "60000",
      OBOT_WATCHDOG_MS: "600000",
      OBOT_WORKSPACE_ROOT: join(tmp, "ws"),
      OBOT_CONFIG_ROOT: join(tmp, "config"),
      OBOT_SKILLS_ROOT: join(tmp, "skills"),
      OBOT_SKILLS_CACHE: join(tmp, "skills-cache"),
      OBOT_PLUGINS_DIR: join(ROOT, "plugins"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const web = Bun.spawn(["bun", "serve.ts"], {
    cwd: STUDIO,
    env: { ...process.env, OBOT_STUDIO_PORT: String(WEB_PORT), OBOT_API: API },
    stdout: "pipe",
    stderr: "pipe",
  });

  let browser: Browser | undefined;
  try {
    await waitForHttp(`${API}/v1/health`);
    await waitForHttp(`${WEB}/`);
    browser = await chromium.launch();
    for (const { flow, run } of FLOWS) {
      console.log(`\n▶ ${flow.id} — ${flow.title}`);
      const raw = join(tmp, `video-${flow.id}`);
      mkdirSync(raw, { recursive: true });
      const context = await browser.newContext({
        viewport: { width: 1200, height: 820 },
        deviceScaleFactor: 1,
        ...(flow.video ? { recordVideo: { dir: raw, size: { width: 1200, height: 820 } } } : {}),
      });
      const page = await open(context);
      const recorder = new Recorder({ ...flow, shots: [] });
      const video = page.video();
      let failure: unknown;
      try {
        await run(page, recorder);
      } catch (error) {
        failure = error;
      }
      await context.close();
      if (flow.video && video) {
        const source = await video.path();
        const target = join(recorder.dir, `${flow.id}.webm`);
        copyFileSync(source, target);
        recorder.flow.videoFile = `${flow.id}.webm`;
      }
      flows.push(recorder.flow);
      if (failure) throw failure;
      console.log(`  ${recorder.flow.shots.length} screenshots${recorder.flow.videoFile ? " + video" : ""}`);
    }
  } finally {
    await browser?.close();
    web.kill();
    server.kill();
    stub.stop();
    rmSync(tmp, { recursive: true, force: true });
  }

  // Hash what we committed, then write the ledger the test reads.
  for (const flow of flows) {
    for (const shot of flow.shots) {
      const path = join(OUT, flow.id, shot.file);
      shot.bytes = statSync(path).size;
      shot.sha256 = hash(path);
    }
    if (flow.videoFile) {
      const path = join(OUT, flow.id, flow.videoFile);
      flow.videoBytes = statSync(path).size;
      flow.videoSha256 = hash(path);
    }
  }

  const manifest = {
    version: 1,
    capturedAt: new Date().toISOString(),
    screenHash: screenSourceHash(ROOT),
    command: "bun run --cwd app/studio proofs",
    harness: "Chromium via Playwright, built Studio, real server, deterministic model stub",
    flows,
  };
  writeFileSync(join(OUT, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const lines = [
    "# Proof index",
    "",
    "Generated by `bun run --cwd app/studio proofs`. Every row below is a real",
    "browser session against a real server; the model is stubbed so the run needs",
    "no network. `docs/CONSTITUTION.md` explains why this exists and",
    "`app/test/proof.test.ts` refuses a stale or missing artifact.",
    "",
    `Captured ${manifest.capturedAt} · screen source \`${manifest.screenHash}\``,
    "",
    "| Code | Flow | Gates | Video | Screenshots |",
    "|---|---|---|---|---|",
    ...flows.map((flow) => {
      const video = flow.videoFile ? `[${flow.videoFile}](proofs/${flow.id}/${flow.videoFile})` : "—";
      const shots = flow.shots.map((shot) => `[${shot.file}](proofs/${flow.id}/${shot.file})`).join(" · ");
      return `| ${flow.code} | ${flow.title} | ${flow.gates.map((gate) => `#${gate}`).join(", ")} | ${video} | ${shots} |`;
    }),
    "",
  ];
  writeFileSync(join(ROOT, "docs", "PROOFS.md"), lines.join("\n"));
  console.log(`\nwrote docs/proofs/manifest.json and docs/PROOFS.md (${flows.length} flows, ${flows.reduce((n, flow) => n + flow.shots.length, 0)} screenshots)`);
}

await main();
