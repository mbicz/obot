import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "../../app/server/ledger.ts";
import type { Config } from "../../app/server/config.ts";

/** Real-process witnesses for desired properties. Exit 1 = product property failed; 2 = harness error. */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const APP = join(ROOT, "app");
const WORK = join(HERE, ".work", "witness");
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

type Reply = { status: number; data: any; raw: string };

function propertyResult(name: string, failures: string[]): boolean {
  if (failures.length === 0) {
    console.log(`PASS real-code ${name}`);
    return true;
  }
  console.log(`PRODUCT FINDING real-code ${name}: ${failures.join("; ")}`);
  return false;
}

function probeOwnerUniqueness(): boolean {
  const path = join(WORK, "owner-unique.sqlite");
  const cfg: Config = {
    port: 0,
    host: "127.0.0.1",
    dbPath: path,
    provider: "litellm",
    litellm: { base: "http://127.0.0.1:1", model: "unused", key: "unused" },
    acpModel: "unused",
    runtimeDefault: "fake",
    supervisorTickMs: 1_000,
    watchdogMs: 300_000,
    leaseMs: 60_000,
    maxConcurrentRuns: 2,
    workspaceRoot: HERE,
    cliAllow: ["bun"],
    envAllow: ["PATH", "HOME"],
  };
  const ledger = new Ledger(cfg, path);
  try {
    const row = {
      id: "in_real_uniqueness_probe",
      workspace: "ws_real_uniqueness_probe" as any,
      kind: "chat.owner" as const,
      actor: "owner" as const,
      text: "one durable owner entry",
      cards: [],
      via: "api" as const,
    };
    ledger.append(row);
    let secondError = "";
    try {
      ledger.append(row);
    } catch (error) {
      secondError = String(error);
    }
    const { count } = ledger.db.query("SELECT count(*) AS count FROM entries WHERE id = ?").get(row.id) as { count: number };
    return propertyResult("Ledger.append owner uniqueness", [
      ...(!/UNIQUE constraint failed: entries\.id/.test(secondError)
        ? [`second same-id append was not rejected by entries.id uniqueness (error=${JSON.stringify(secondError)})`]
        : []),
      ...(count !== 1 ? [`stored owner count=${count}, expected 1`] : []),
    ]);
  } finally {
    ledger.close();
  }
}

async function post(api: string, path: string, body: unknown): Promise<Reply> {
  const res = await fetch(`${api}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    data = raw;
  }
  return { status: res.status, data, raw };
}

async function startApp(db: string): Promise<{ proc: any; api: string; stderr: Promise<string> }> {
  const proc = Bun.spawn(["bun", "server/index.ts"], {
    cwd: APP,
    env: {
      ...process.env,
      OBOT_HOST: "127.0.0.1",
      OBOT_PORT: "0",
      OBOT_DB: db,
      OBOT_PROVIDER: "litellm",
      OBOT_MODEL: "verification-model",
      OBOT_LITELLM_BASE: process.env.OBOT_WITNESS_PROVIDER!,
      OBOT_LITELLM_KEY: "local-verification-only",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = proc.stderr.text();
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (true) {
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(10_000).then(() => "timeout" as const),
      ]);
      if (next === "timeout") throw new Error("app did not report its listening port within 10s");
      if (next.done) throw new Error(`app exited before startup: ${await stderr}`);
      output += decoder.decode(next.value, { stream: true });
      const match = /\[obot\] api http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
      if (match) return { proc, api: `http://127.0.0.1:${match[1]}`, stderr };
    }
  } finally {
    reader.releaseLock();
  }
}

async function runScenario(mode: "retry" | "concurrent"): Promise<boolean> {
  let providerCalls = 0;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      providerCalls += 1;
      await req.json();
      if (mode === "retry" && providerCalls === 1) {
        return new Response("one bounded transient outage", { status: 500 });
      }
      // Keep the first request in flight long enough for a concurrent retry to
      // pass idempotencyGet before idempotencyPut can exist.
      if (mode === "concurrent") await Bun.sleep(150);
      return Response.json({ choices: [{ message: { content: "verified reply" } }] });
    },
  });
  process.env.OBOT_WITNESS_PROVIDER = `http://127.0.0.1:${provider.port}`;
  let app: Awaited<ReturnType<typeof startApp>> | undefined;
  try {
    app = await startApp(join(WORK, `${mode}.sqlite`));
    const created = await post(app.api, "/v1/workspaces", { name: `formal-${mode}`, kind: "app" });
    if (created.status !== 201) throw new Error(`workspace creation failed: ${created.raw}`);
    const ws = created.data.id as string;
    const coordinator = created.data.coordinator as string;
    if (!/^agt_/.test(coordinator)) throw new Error(`workspace creation returned no coordinator: ${created.raw}`);
    const input = { id: "in_formal_same_input", text: "reply once", via: "api" };

    if (mode === "retry") {
      const first = await post(app.api, `/v1/workspaces/${ws}/chat`, input);
      if (first.status !== 503 || providerCalls !== 1) {
        throw new Error(`fault-injection precondition failed: first=${first.status} providerCalls=${providerCalls}`);
      }
      const retry = await post(app.api, `/v1/workspaces/${ws}/chat`, input);
      const history = await (await fetch(`${app.api}/v1/workspaces/${ws}/chat`)).json();
      const roles = history.data?.map((m: any) => m.from);
      const failures = [
        ...(retry.status !== 200 ? [`same-id retry status=${retry.status}, expected 200`] : []),
        ...(providerCalls !== 2 ? [`providerCalls=${providerCalls}, expected a second inference after the transient failure`] : []),
        ...(retry.data?.from !== coordinator ? [`retry response from=${JSON.stringify(retry.data?.from)}, expected ${coordinator}`] : []),
        ...(retry.data?.text !== "verified reply" ? ["retry did not return the verified agent reply"] : []),
        ...(JSON.stringify(roles) !== JSON.stringify(["owner", coordinator])
          ? [`history=${JSON.stringify(roles)}, expected ["owner", ${JSON.stringify(coordinator)}]`]
          : []),
      ];
      console.log(`TRACE retry: first=${first.status} retry=${retry.status} providerCalls=${providerCalls} history=${JSON.stringify(roles)}`);
      return propertyResult("retry after one transient inference failure", failures);
    }

    const results = await Promise.all([
      post(app.api, `/v1/workspaces/${ws}/chat`, input),
      post(app.api, `/v1/workspaces/${ws}/chat`, input),
    ]);
    const history = await (await fetch(`${app.api}/v1/workspaces/${ws}/chat`)).json();
    const statuses = results.map((r) => r.status).sort((a, b) => a - b);
    const roles = history.data?.map((m: any) => m.from);
    const sameReply = Boolean(results[0].data?.id) && results[0].data?.id === results[1].data?.id;
    const failures = [
      ...(!results.every((r) => r.status === 200) ? [`statuses=${statuses.join(",")}, expected both 200`] : []),
      ...(!sameReply ? ["responses do not contain the same nonempty reply id"] : []),
      ...(providerCalls !== 1 ? [`providerCalls=${providerCalls}, expected 1`] : []),
      ...(JSON.stringify(roles) !== JSON.stringify(["owner", coordinator])
        ? [`history=${JSON.stringify(roles)}, expected ["owner", ${JSON.stringify(coordinator)}]`]
        : []),
    ];
    console.log(`TRACE concurrent: statuses=${statuses.join(",")} providerCalls=${providerCalls} history=${JSON.stringify(roles)}`);
    return propertyResult("concurrent same-id requests converge", failures);
  } finally {
    if (app) {
      app.proc.kill("SIGTERM");
      await app.proc.exited;
      // Drain stderr even on the expected SQLite unique-constraint witnesses.
      await app.stderr;
    }
    provider.stop(true);
  }
}

let exitCode = 0;
try {
  const unique = probeOwnerUniqueness();
  const retry = await runScenario("retry");
  const concurrent = await runScenario("concurrent");
  if (!unique || !retry || !concurrent) {
    console.log("REAL-CODE RESULT: NOT VERIFIED — at least one desired user-facing property failed");
    exitCode = 1;
  } else {
    console.log("REAL-CODE RESULT: VERIFIED — all desired properties hold on real code");
  }
} catch (error) {
  console.error("WITNESS HARNESS ERROR", error);
  exitCode = 2;
} finally {
  rmSync(WORK, { recursive: true, force: true });
}
process.exitCode = exitCode;
