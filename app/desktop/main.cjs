const { app, BrowserWindow, shell } = require("electron");
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join, resolve } = require("node:path");

const root = process.env.OBOT_ROOT || resolve(__dirname, "../..");
const serverPort = Number(process.env.OBOT_PORT || 8787);
const studioPort = Number(process.env.OBOT_STUDIO_PORT || 5174);
const dbPath = process.env.OBOT_DB || join(app.getPath("userData"), "obot.db");
const children = [];
let window;

function start(command, args, cwd, env) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => process.stdout.write(`[obot] ${chunk}`));
  child.stderr.on("data", (chunk) => process.stderr.write(`[obot] ${chunk}`));
  child.on("exit", (code) => {
    if (!app.isQuitting && code !== 0) console.error(`[obot] child exited with ${code}`);
  });
  children.push(child);
  return child;
}

async function waitFor(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // server is still starting
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function boot() {
  const bun = process.env.OBOT_BUN || "bun";
  const packaged = app.isPackaged;
  const bundleDir = packaged ? join(process.resourcesPath, "build") : undefined;
  const serverEntry = join(root, "app", "server", "index.ts");
  const studioDir = join(root, "app", "studio");
  if (!packaged && (!existsSync(serverEntry) || !existsSync(join(studioDir, "serve.ts")))) {
    throw new Error(`obot root not found at ${root}. Set OBOT_ROOT to the repository root.`);
  }
  if (packaged && (!existsSync(join(bundleDir, "obot-server")) || !existsSync(join(bundleDir, "obot-studio")))) {
    throw new Error(`bundled obot runtime not found at ${bundleDir}`);
  }

  const remoteApi = process.env.OBOT_REMOTE_API ? process.env.OBOT_REMOTE_API.replace(/\/+$/, "") : "";
  const remoteToken = process.env.OBOT_REMOTE_TOKEN ?? "";
  const apiBase = remoteApi || `http://127.0.0.1:${serverPort}`;

  if (!remoteApi) {
    start(packaged ? join(bundleDir, "obot-server") : bun, packaged ? [] : ["server/index.ts"], packaged ? bundleDir : join(root, "app"), {
      OBOT_HOST: "127.0.0.1",
      OBOT_PORT: String(serverPort),
      OBOT_DB: dbPath,
      ...(process.env.OBOT_SKILLS_ROOT ? {} : { OBOT_SKILLS_ROOT: packaged ? join(bundleDir, "skills") : join(root, "skills") }),
      ...(process.env.OBOT_PLUGINS_DIR ? {} : { OBOT_PLUGINS_DIR: packaged ? join(bundleDir, "plugins") : join(root, "plugins") }),
      ...(process.env.OBOT_RUNTIME ? { OBOT_RUNTIME: process.env.OBOT_RUNTIME } : {}),
    });
  }
  start(packaged ? join(bundleDir, "obot-studio") : bun, packaged ? [] : ["serve.ts"], packaged ? bundleDir : studioDir, {
    OBOT_STUDIO_HOST: "127.0.0.1",
    OBOT_STUDIO_PORT: String(studioPort),
    OBOT_API: apiBase,
    OBOT_STUDIO_DIST: packaged ? join(bundleDir, "dist") : undefined,
  });

  await waitFor(`${apiBase}/v1/health`);
  await waitFor(`http://127.0.0.1:${studioPort}/`);

  window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    title: "obot",
    backgroundColor: "#0a0a0c",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.loadURL(`http://127.0.0.1:${studioPort}/${remoteToken ? `?token=${encodeURIComponent(remoteToken)}` : ""}`);
  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  window.on("closed", () => { window = undefined; });
}

app.whenReady().then(boot).catch((error) => {
  console.error(`[obot] desktop boot failed: ${error}`);
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  app.isQuitting = true;
  for (const child of children) {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  }
});
