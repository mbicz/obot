/** Probe a real ACP agent: does it advertise loadSession (resume after crash)? */
import { mkdirSync } from "node:fs";
import { AcpRunner } from "./src/acp-runner";

const command = process.argv.slice(2);
if (command.length === 0) throw new Error("usage: bun probe.ts <agent command…>");
const cwd = "/tmp/obot-s2";
mkdirSync(cwd, { recursive: true });

const runner = await AcpRunner.spawn(command);
console.log("canLoad:", runner.canLoad);
const sid = await runner.newSession(cwd);
console.log("session:", sid);
const turn = await runner.prompt(sid, "Reply with exactly: PROBE-OK");
console.log("turn:", turn.stopReason, JSON.stringify(turn.text.trim()));
await runner.close();
