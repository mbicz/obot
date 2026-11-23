import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic detached async job runner fixture speaking the 3-verb JSON stdio protocol:
 * `submit` (JSON on stdin -> `{locator, endpoint, detail}`),
 * `poll <locator>` (`-> {state, text?, detail?, error?, endpoint?}`),
 * `cancel <locator>`.
 */
const [verb, locatorArg] = process.argv.slice(2);
const dir = process.env.DETACHED_STATE ?? "/tmp/obot-detached-fixture";
mkdirSync(dir, { recursive: true });

interface JobRecord {
  locator: string;
  task: string;
  prompt: string;
  model?: string;
  state: "running" | "completed" | "failed" | "cancelled";
  text?: string;
  detail?: string;
  error?: string;
  endpoint: string;
  polls: number;
}

const pathFor = (id: string) => join(dir, `${id}.json`);

if (verb === "submit") {
  const raw = await new Response(Bun.stdin.stream()).text();
  const payload = JSON.parse(raw || "{}") as { task?: string; prompt?: string; model?: string; locator?: string };
  const locator = `job-${crypto.randomUUID().slice(0, 8)}`;
  const record: JobRecord = {
    locator,
    task: payload.task ?? "task",
    prompt: payload.prompt ?? "",
    model: payload.model,
    state: "running",
    detail: "remote job running",
    endpoint: `https://remote.example/pods/${locator}`,
    polls: 0,
  };
  writeFileSync(pathFor(locator), JSON.stringify(record));
  console.log(JSON.stringify({ locator, endpoint: record.endpoint, detail: record.detail }));
  process.exit(0);
}

if (verb === "poll") {
  if (!locatorArg || !existsSync(pathFor(locatorArg))) {
    console.log(JSON.stringify({ state: "failed", error: `unknown locator ${locatorArg}` }));
    process.exit(0);
  }
  const record = JSON.parse(readFileSync(pathFor(locatorArg), "utf8")) as JobRecord;
  record.polls += 1;
  writeFileSync(pathFor(locatorArg), JSON.stringify(record));
  console.log(JSON.stringify({
    state: record.state,
    text: record.text,
    detail: record.detail,
    error: record.error,
    endpoint: record.endpoint,
  }));
  process.exit(0);
}

if (verb === "cancel") {
  if (locatorArg && existsSync(pathFor(locatorArg))) {
    const record = JSON.parse(readFileSync(pathFor(locatorArg), "utf8")) as JobRecord;
    record.state = "cancelled";
    record.detail = "cancelled";
    writeFileSync(pathFor(locatorArg), JSON.stringify(record));
  }
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}

console.error(`unknown verb: ${verb}`);
process.exit(2);
