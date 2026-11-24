import type { Agent, Note, Room, Task, Trigger, TriggerId, Workspace } from "../../contract/index.ts";
import { Ledger, newId } from "./ledger.ts";
import type { MemoryService } from "./memory.ts";

export interface DemoSeed {
  workspace: Workspace;
  rooms: Room[];
  agents: Agent[];
  tasks: Task[];
  notes: Note[];
}

/**
 * A seeded workspace for onboarding and demos. It uses only durable ledger
 * operations, so every object survives a restart and behaves like real data.
 */
export function seedDemo(ledger: Ledger, memory: MemoryService, name = "Acme Launch"): DemoSeed {
  const workspace = ledger.createWorkspace(name, "app");
  const coordinator = ledger.getAgent(workspace.coordinator)!;
  ledger.updateAgent(coordinator.id, {
    name: "Ava",
    soul: [
      "You are Ava, the coordinator. You own the conversation with the owner.",
      "Answer directly and briefly. Route work; never claim you executed it.",
      "When the owner asks for status, summarize the durable state and the one next step.",
    ].join(" "),
    chat: { handles: ["ava"], autoJoin: true, capacity: 2 },
  });

  const workerId = ledger.workerFor(workspace.id);
  const worker = ledger.getAgent(workerId)!;
  ledger.updateAgent(worker.id, {
    name: "Milo",
    soul: [
      "You are Milo, the launch operator. You keep the checklist moving.",
      "Report blockers with one concrete next step. End every run with a typed disposition.",
    ].join(" "),
    chat: { handles: ["milo"], capacity: 2, autoJoin: true },
  });

  const coder = ledger.createAgent({
    workspace: workspace.id,
    name: "Nia",
    soul: [
      "You are Nia, the engineer. You review changes and write precise notes.",
      "Prefer small, reversible steps. Never claim a check passed unless you observed it.",
    ].join(" "),
    chat: { handles: ["nia"], capacity: 2, spawnOnCapacity: true },
  });

  const lobby = ledger.ensureLobby(workspace.id);
  ledger.updateRoom(lobby.id, { members: [coordinator.id, worker.id, coder.id] });
  const launch = ledger.createRoom({
    workspace: workspace.id,
    name: "Launch",
    kind: "room",
    lead: coordinator.id,
    members: [coordinator.id, worker.id, coder.id],
  });
  const dm = ledger.createRoom({
    workspace: workspace.id,
    name: "Nia",
    kind: "dm",
    lead: coder.id,
    members: [coder.id],
  });

  const notes = [
    memory.remember(workspace.id, "The launch is Friday. The deploy target is staging."),
    memory.remember(workspace.id, "Prefer short updates and one concrete next step."),
    memory.remember(workspace.id, "The repo is github.com/acme/launch."),
  ];

  const schedule: Trigger = {
    id: newId("trg") as TriggerId,
    workspace: workspace.id,
    kind: "schedule",
    enabled: true,
    cron: "0 9 * * 1-5",
    tz: "UTC",
    misfire: "runOnce",
    overlap: "skip",
    action: {
      kind: "task",
      agent: worker.id,
      role: (worker.roles[0] ?? "role_worker") as never,
      goal: "Check the launch checklist and report blockers with one next step.",
    },
  };
  ledger.putTrigger(schedule);

  const manifest = ledger.manifest(coder.id);
  if (manifest) {
    ledger.putManifest(coder.id, {
      subscriptions: [
        ...manifest.subscriptions,
        {
          id: newId("sub") as never,
          when: "e.kind == 'pull_request'",
          mode: "start",
          handler: "self",
          goal: "Review ${where}: ${text}",
          enabled: true,
        },
      ],
    });
  }

  const checklist = ledger.createTask({
    workspace: workspace.id,
    agent: worker.id,
    role: (worker.roles[0] ?? "role_worker") as never,
    goal: "Prepare the launch checklist and identify blockers.",
    mandate: { strength: "explicit", scope: "launch checklist", grantedBy: "ent_owner" as never, policyVersion: "v1" },
    createdBy: { trust: "owner" },
    contracts: [{ kind: "owner-ack" }],
  });
  ledger.updateTask(checklist.id, { state: "in_review" });
  ledger.createAttention({
    workspace: workspace.id,
    task: checklist.id,
    kind: "approval",
    question: "Approve the launch checklist before Milo sends it to the team?",
    options: ["approve", "revise"],
    urgency: "action",
  });

  const email = ledger.createTask({
    workspace: workspace.id,
    agent: coder.id,
    role: (coder.roles[0] ?? "role_worker") as never,
    goal: "Draft the launch email with the Friday date and staging target.",
    mandate: { strength: "explicit", scope: "launch email", grantedBy: "ent_owner" as never, policyVersion: "v1" },
    createdBy: { trust: "owner" },
  });

  const at = new Date().toISOString();
  const ownerInput = ledger.append({
    id: newId("in") as never,
    workspace: workspace.id,
    room: launch.id,
    kind: "chat.owner",
    actor: "owner",
    text: "Launch is Friday and we deploy to staging. Give me the launch status and the one thing you need from me.",
    cards: [],
    via: "api",
  });

  // Seed notes cite the owner message that established them, so the Memory page
  // and the room badge can prove provenance instead of asserting it.
  const citedNotes = notes.map((note) => ledger.upsertNote({
    id: note.id,
    workspace: note.workspace,
    path: note.path,
    scope: note.scope,
    pinned: note.pinned,
    text: note.text,
    cites: [`ent_${ownerInput.seq}` as never],
    status: note.status,
    writtenBy: note.writtenBy,
  }));

  ledger.append({
    id: newId("ent") as never,
    workspace: workspace.id,
    room: launch.id,
    kind: "chat.agent",
    actor: coordinator.id,
    text: [
      "Launch is Friday; the deploy target is staging.",
      "Milo has the checklist ready and needs your approval. Nia is drafting the launch email.",
    ].join(" "),
    cards: [{ kind: "markdown", text: "Launch is Friday; the deploy target is staging." }],
    via: "api",
  });
  ledger.appendFeedItem({
    workspace: workspace.id,
    agent: worker.id,
    task: checklist.id,
    kind: "done",
    text: "Launch checklist drafted. One approval needed.",
    cards: [],
    urgency: "action",
    entry: `ent_${ledger.latestSeq()}` as never,
    at,
  });

  return {
    workspace: ledger.getWorkspace(workspace.id)!,
    rooms: [lobby, launch, dm],
    agents: ledger.listAgents(workspace.id).data,
    tasks: [checklist, email],
    notes: citedNotes,
  };
}
