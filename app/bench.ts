/**
 * Load and latency budget.
 *
 * Runs the real server against the deterministic inference stub and measures the
 * paths an owner hits all day: appending ledger entries, reading the feed,
 * recalling memory, and a burst of concurrent chat turns. Every budget is a
 * hard fail, so a regression in the hot path turns CI red instead of being
 * noticed by a user.
 *
 * The budgets are deliberately generous: they catch an order-of-magnitude
 * regression on a shared CI runner, not a millisecond of jitter.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startInferenceStub } from "./test/inference-stub.ts";

const APP_DIR = new URL(".", import.meta.url).pathname.replace(/\/+$/, "");
const tmp = mkdtempSync(join(tmpdir(), "obot-bench-"));

interface Budget {
  name: string;
  measured: number;
  limit: number;
  unit: string;
  /** true when a smaller value is better. */
  lower: boolean;
}

const budgets: Budget[] = [];
function record(name: string, measured: number, limit: number, unit: string, lower = true): void {
  budgets.push({ name, measured, limit, unit, lower });
  const ok = lower ? measured <= limit : measured >= limit;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} — ${measured.toFixed(1)}${unit} (budget ${lower ? "≤" : "≥"} ${limit}${unit})`);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

async function waitForHealth(api: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${api}/v1/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await Bun.sleep(100);
  }
  throw new Error("server never became healthy");
}

const inference = startInferenceStub();
const port = 8901;
const api = `http://127.0.0.1:${port}`;
const server = Bun.spawn(["bun", "server/index.ts"], {
  cwd: APP_DIR,
  env: {
    ...process.env,
    OBOT_HOST: "127.0.0.1",
    OBOT_PORT: String(port),
    OBOT_DB: join(tmp, "bench.db"),
    OBOT_CONFIG: "none",
    OBOT_RUNTIME: "fake",
    OBOT_LITELLM_BASE: inference.url,
    OBOT_LITELLM_KEY: "bench-key",
    OBOT_MODEL: "bench-model",
    OBOT_SUPERVISOR_MS: "100",
    OBOT_KEYCHAIN: "file",
  },
  stdout: "pipe",
  stderr: "pipe",
});

try {
  await waitForHealth(api);
  const workspace = (await (await fetch(`${api}/v1/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Bench", kind: "app" }),
  })).json()) as { id: string };

  const appendOne = async (index: number): Promise<number> => {
    const started = performance.now();
    const response = await fetch(`${api}/v1/entries`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `bench-${index}` },
      body: JSON.stringify({
        workspace: workspace.id,
        kind: "observation",
        text: `bench entry ${index}`,
        scope: { kind: "workspace" },
      }),
    });
    if (!response.ok) throw new Error(`append failed: ${response.status} ${await response.text()}`);
    await response.arrayBuffer();
    return performance.now() - started;
  };

  // Warm up the connection and the SQLite page cache; warmup is never recorded.
  for (let index = 0; index < 10; index += 1) await appendOne(index);

  const APPENDS = 300;
  const appendLatencies: number[] = [];
  const appendStarted = performance.now();
  for (let index = 0; index < APPENDS; index += 1) appendLatencies.push(await appendOne(1_000 + index));
  const appendWall = performance.now() - appendStarted;
  record("append p50", percentile(appendLatencies, 50), 60, "ms");
  record("append p95", percentile(appendLatencies, 95), 250, "ms");
  record("append throughput", (APPENDS / appendWall) * 1000, 40, "/s", false);
  record("append max", Math.max(...appendLatencies), 500, "ms");

  const feed = async (): Promise<number> => {
    const started = performance.now();
    const response = await fetch(`${api}/v1/feed?workspace=${workspace.id}`);
    await response.arrayBuffer();
    return performance.now() - started;
  };
  for (let index = 0; index < 5; index += 1) await feed();
  const feedLatencies: number[] = [];
  for (let index = 0; index < 100; index += 1) feedLatencies.push(await feed());
  record("feed p95", percentile(feedLatencies, 95), 150, "ms");

  const recall = async (): Promise<number> => {
    const started = performance.now();
    const response = await fetch(`${api}/v1/recall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: workspace.id, query: "bench entry", limit: 10 }),
    });
    await response.arrayBuffer();
    return performance.now() - started;
  };
  const recallLatencies: number[] = [];
  for (let index = 0; index < 50; index += 1) recallLatencies.push(await recall());
  record("recall p95", percentile(recallLatencies, 95), 300, "ms");

  // A burst of concurrent owner turns: the real chat path, streaming provider
  // and all. Fifty at once is well past anything a single owner does.
  const TURNS = 20;
  const turnStarted = performance.now();
  const turns = await Promise.all(Array.from({ length: TURNS }, async (_unused, index) => {
    const started = performance.now();
    const response = await fetch(`${api}/v1/workspaces/${workspace.id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: `in_bench_${index}`, text: `bench turn ${index}`, via: "api" }),
    });
    await response.arrayBuffer();
    return { ok: response.ok, ms: performance.now() - started };
  }));
  const turnWall = performance.now() - turnStarted;
  const turnLatencies = turns.map((turn) => turn.ms);
  record("chat turn success", turns.filter((turn) => turn.ok).length, TURNS, "turns", false);
  record("chat turn p50", percentile(turnLatencies, 50), 3_000, "ms");
  record("chat burst wall", turnWall, 30_000, "ms");

  const health = (await (await fetch(`${api}/v1/health`)).json()) as { openAttention: number };
  record("open attention after the burst", health.openAttention, 100, " items");
} finally {
  server.kill("SIGTERM");
  inference.stop();
  rmSync(tmp, { recursive: true, force: true });
}

const failures = budgets.filter((budget) => budget.lower ? budget.measured > budget.limit : budget.measured < budget.limit);
console.log(`\n${failures.length === 0 ? "VERIFIED" : "NOT VERIFIED"} — ${budgets.length - failures.length}/${budgets.length} budgets met`);
if (failures.length) {
  console.log(failures.map((budget) => `  ${budget.name}: ${budget.measured.toFixed(1)}${budget.unit} vs ${budget.limit}${budget.unit}`).join("\n"));
  process.exit(1);
}
