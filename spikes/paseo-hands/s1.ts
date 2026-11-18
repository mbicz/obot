/**
 * S1: obot as the brain, a Paseo daemon as the hands + UX.
 * Spawns a worker for a ticket (create), delivers a follow-up event into it as a steer
 * (the subscription pass-through path), checks both turns answered, finds the worker by
 * its obot label, then archives it.
 */
import { mkdirSync } from "node:fs";
import { createPaseoClient } from "@getpaseo/client";

const url = process.env.PASEO_URL ?? "ws://127.0.0.1:6767/ws";
const provider = process.env.S1_PROVIDER ?? "codex";
const cwd = "/tmp/obot-s1";
mkdirSync(cwd, { recursive: true });

const client = createPaseoClient({ url });
await client.connect();

const models = await client.providers.listModels(provider);
const list = (models.models ?? []) as Array<{ id: string; isDefault?: boolean }>;
const model = process.env.S1_MODEL ?? (list.find((m) => m.isDefault) ?? list[0])?.id;
if (!model) throw new Error(`no models reported for ${provider}`);
const providerId = `${provider}/${model}`;
console.log("worker model:", providerId);

const ticket = `t-s1-${Date.now()}`;
const agent = await client.agents.create({
  config: {
    provider: providerId,
    systemPrompt: "You are obot's reviewer agent. Answer with exactly what is asked, nothing else.",
  },
  cwd,
  title: `obot ${ticket}`,
  labels: { "obot.ticket": ticket, "obot.agent": "reviewer" },
  prompt: "Reply with exactly: ACK-SPAWN",
});
const first = await agent.waitForFinish(180_000);
console.log("spawn:", first.status, JSON.stringify(first.lastMessage));

// A Slack comment correlated to this ticket's PR arrives: deliver it as a steer.
await agent.send("New event on your PR thread. Reply with exactly: ACK-DELIVER", {
  activeTurnBehavior: "steer",
});
const second = await agent.waitForFinish(180_000);
console.log("deliver:", second.status, JSON.stringify(second.lastMessage));

const listed = await client.agents.list();
const mine = JSON.stringify(listed).includes(ticket);
console.log("visible in daemon list by label:", mine);

const pass =
  first.status === "idle" &&
  second.status === "idle" &&
  first.lastMessage?.includes("ACK-SPAWN") &&
  second.lastMessage?.includes("ACK-DELIVER") &&
  mine;
console.log(pass ? "S1 VERIFIED" : "S1 NOT VERIFIED");

if (!process.env.S1_KEEP) await agent.archive();
await client.close();
process.exit(pass ? 0 : 1);
