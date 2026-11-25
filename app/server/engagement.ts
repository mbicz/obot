import type { Config } from "./config.ts";
import type { Ledger } from "./ledger.ts";
import { newId } from "./ledger.ts";
import type { Note, WorkspaceId } from "../../contract/index.ts";

/**
 * Generic proactive engagement. When the owner shares a durable fact, the
 * coordinator gets one durable task and one check trigger due later. The server
 * does not decide what the follow-up is about; the agent does, using the fact
 * and any attached skills.
 */
export class EngagementService {
  constructor(private readonly ledger: Ledger, private readonly cfg: Config) {}

  afterFacts(workspace: WorkspaceId, facts: Note[]): void {
    if (this.cfg.engage === "off" || facts.length === 0) return;
    const coordinator = this.ledger.coordinatorFor(workspace);
    const summary = facts.map((note) => note.text).join(" ");
    const task = this.ledger.createTask({
      workspace,
      agent: coordinator,
      role: "role_coordinator" as never,
      goal: [
        `The owner shared durable facts: ${summary}`,
        "Ask one useful follow-up question that builds on them.",
        "Use any attached skill if it applies. Do not repeat the facts verbatim.",
      ].join(" "),
      visibility: "normal",
      mandate: { strength: "inferred", scope: "proactive follow-up", grantedBy: "ent_owner" as never, policyVersion: "v1" },
      createdBy: { trust: "system" },
    });
    this.ledger.updateTask(task.id, { state: "waiting" });
    const at = new Date(Date.now() + Math.max(0, this.cfg.engageDelayMs)).toISOString();
    this.ledger.putTrigger({
      id: newId("trg") as never,
      workspace,
      kind: "check",
      enabled: true,
      task: task.id,
      at,
      reason: `New durable facts: ${summary.slice(0, 160)}`,
    });
  }
}
