/**
 * Real-agent smoke: run an inner loop on `omp acp` under the supervisor, SIGKILL it
 * mid-turn, and check that the outer loop resumes the same session by `session/load`
 * with its context intact, delivering the steer that arrived while it was down.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Supervisor, type LoopEvent } from "./src/supervisor";

const cwd = "/tmp/obot-s2";
mkdirSync(cwd, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "obot-s2-omp-"));
const command = process.argv.slice(2).length ? process.argv.slice(2) : ["omp", "acp"];

const waiters: Array<{ kind: LoopEvent["kind"]; resolve: (e: LoopEvent) => void }> = [];
const sup = new Supervisor(join(dir, "obot.sqlite"), {
  backoffMs: () => 0,
  onEvent: (e) => {
    console.log(`[event] L${e.loop} ${e.kind}${e.detail ? ` ${e.detail.slice(0, 160).replace(/\n/g, " | ")}` : ""}`);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.kind === e.kind) waiters.splice(i, 1)[0]!.resolve(e);
    }
  },
});
const next = (kind: LoopEvent["kind"]) => {
  const { promise, resolve } = Promise.withResolvers<LoopEvent>();
  waiters.push({ kind, resolve });
  return promise;
};

sup.upsertBot({ id: "coder", soul: "A careful engineer. Terse.", command, cwd });
const loop = sup.startLoop(
  "coder",
  "The codeword for this task is ZEBRA-17; keep it in mind. Now run the shell command `sleep 60` and wait for it to finish, then reply with the single line: REPORT waiting: slept",
);

const active = next("active");
await sup.tick();
await active;
const sessionId = sup.loop(loop).session_id;
console.log("session before kill:", sessionId);
sup.steer(loop, "Ignore the sleep. What codeword were you given? Reply with exactly one line: REPORT waiting: codeword=<the codeword>");
const recovering = next("recovering");
// How far into the turn to kill: right after first activity (0) or later, mid tool call.
await Bun.sleep(Number(process.env.KILL_DELAY_MS ?? 0));
sup.runner(loop)!.kill();
await recovering;

await sup.tick();
await sup.drain();
const after = sup.loop(loop);
console.log("session after recovery:", after.session_id, "state:", after.state, "report:", after.last_report);
const pass = after.session_id === sessionId && after.state === "idle" && /ZEBRA-17/.test(after.last_report ?? "");
console.log(pass ? "S2-omp VERIFIED" : "S2-omp NOT VERIFIED");
await sup.close();
process.exit(pass ? 0 : 1);
