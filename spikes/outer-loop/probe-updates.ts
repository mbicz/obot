/** Which session/update kinds does a real agent emit (usage_update? compaction_update?) */
import { mkdirSync } from "node:fs";
import { AcpRunner } from "./src/acp-runner";

const command = process.argv.slice(2);
const cwd = "/tmp/obot-s2";
mkdirSync(cwd, { recursive: true });
const kinds = new Map<string, number>();
let lastUsage: unknown = null;
const runner = await AcpRunner.spawn(command, {}, (_sid, u) => {
  kinds.set(u.sessionUpdate, (kinds.get(u.sessionUpdate) ?? 0) + 1);
  if (u.sessionUpdate === "usage_update") lastUsage = { used: u.used, size: u.size, cost: u.cost };
});
const sid = await runner.newSession(cwd);
await runner.prompt(sid, "Reply with exactly: OK");
console.log("kinds:", Object.fromEntries(kinds));
console.log("usage:", JSON.stringify(lastUsage));
await runner.close();
