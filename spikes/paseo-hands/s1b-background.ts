/**
 * S1b: ambient UX needs sessions that exist but stay out of the way.
 * A `background: true` worker must be hidden from the default agent list yet
 * addressable by id and listable on request.
 */
import { mkdirSync } from "node:fs";
import { createPaseoClient } from "@getpaseo/client";

const cwd = "/tmp/obot-s1";
mkdirSync(cwd, { recursive: true });
const client = createPaseoClient({ url: process.env.PASEO_URL ?? "ws://127.0.0.1:6767/ws" });
await client.connect();

const ticket = `t-s1b-${Date.now()}`;
const agent = await client.agents.create({
  config: { provider: "codex/gpt-6.1-sol" },
  cwd,
  title: `obot ${ticket}`,
  labels: { "obot.ticket": ticket },
  background: true,
});

const byDefault = JSON.stringify(await client.agents.list()).includes(ticket);
const withBackground = JSON.stringify(await client.agents.list({ includeBackground: true })).includes(ticket);
const byId = (await agent.refresh())?.agent.id === agent.id;
console.log({ byDefault, withBackground, byId });

await agent.archive();
await client.close();
const pass = !byDefault && withBackground && byId;
console.log(pass ? "S1b VERIFIED" : "S1b NOT VERIFIED");
process.exit(pass ? 0 : 1);
