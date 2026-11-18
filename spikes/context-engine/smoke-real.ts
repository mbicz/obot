/**
 * Real agents: work starts on `omp acp`, obot takes a verified checkpoint, then the task
 * continues on `opencode acp` in a fresh session that starts only from the compiled brief.
 */
import { mkdirSync } from "node:fs";
import { Store } from "./src/store";
import { recipe, TaskEngine } from "./src/engine";

const TASK = "task_real" as const;
const cwd = "/tmp/obot-s3";
mkdirSync(cwd, { recursive: true });
const runtimes = [
  (process.env.FROM ?? "omp acp").split(" "),
  (process.env.TO ?? "opencode acp").split(" "),
];
const store = new Store();
const engine = new TaskEngine({
  store,
  agent: { id: "agt_obot", soul: { text: "A careful engineer. Terse. Never uses tools when asked a question about the conversation.", version: 1 } },
  role: {
    id: "coder",
    instructions: { text: "You are planning a change; do not edit files or run commands in this task.", version: 1 },
    recipe: recipe("coder", TASK),
    session: { keepWarmSeconds: 0, rollover: { atContextFraction: 0.99, onAgentCompaction: "rollover" }, continuity: "resume", correctiveWakes: 1, maxAttempts: 3, stuckAfter: "PT10M" },
  },
  task: { id: TASK, goal: "Plan rate limiting for the public API", mandate: "explicit: planning only" },
  runtimes,
  cwd,
  observe: () => ({ branch: "rate-limit", pr: "42", ci: "failing" }),
  onEvent: (k, d) => console.log(`[${k}] ${d}`),
});

const first = await engine.send(
  "The codeword for this task is ZEBRA-17. We decided to limit per API key at 100 requests per minute. I tried an IP-based limiter and it failed because customers share NAT addresses. Acknowledge in one short line.",
);
console.log("A said:", first.trim().slice(0, 200));
console.log("A usage:", JSON.stringify(engine.usage));

const cp = await engine.rollover({ reason: "runtime-switch", runtime: 1 });
console.log("checkpoint:", JSON.stringify(cp));

const answer = await engine.send(
  "QUESTION: answer from context only, no tools, one line, exactly: codeword=<codeword>; limit=<what and how much>; deadend=<what failed and why>; ci=<current CI state>",
);
console.log("B said:", answer.trim());
console.log("B usage:", JSON.stringify(engine.usage), "brief bytes:", engine.briefs[1]!.bytes, "brief id:", engine.briefs[1]!.id);

const ok =
  /ZEBRA-17/.test(answer) &&
  /api[ -]?key/i.test(answer) &&
  /100/.test(answer) &&
  /(ip|nat)/i.test(answer) &&
  /fail/i.test(answer) &&
  engine.lastPrompt.includes("# Who you are"); // B's first prompt was the brief, not a transcript
console.log(ok ? "S3-real VERIFIED" : "S3-real NOT VERIFIED");
await engine.close();
process.exit(ok ? 0 : 1);
