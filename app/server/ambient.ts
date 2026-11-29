import type {
  Agent, AgentId, AgentSubscription, Envelope, EventDisposition, Firing, RouterDecision, SourceId, Task, TaskId,
  Trigger, TriggerAction, TriggerId, WorkspaceId,
} from "../../contract/index.ts";
import { evalCel, validateTrigger } from "./domain.ts";
import { Ledger, newId } from "./ledger.ts";
import type { InferenceProvider } from "./providers.ts";
import type { Supervisor } from "./supervisor.ts";
import { cronNext } from "./ledger.ts";
import { causeCard, causeEnv, type WakeCause } from "./cause.ts";

const at = (): string => new Date().toISOString();

/**
 * Ambient loop: schedules with slot dedupe, verified CEL event triggers, agent checks,
 * generic webhook intake, deterministic routing, then a local model decision fallback.
 */
export class AmbientLoop {
  constructor(
    private readonly ledger: Ledger,
    private readonly supervisor: Supervisor,
    private readonly provider: InferenceProvider,
  ) {}

  async tick(now = Date.now()): Promise<void> {
    await this.#fireSchedules(now);
    await this.#fireChecks(now);
  }

  // ───────── schedules & checks ─────────

  async #fireSchedules(now: number): Promise<void> {
    for (const trigger of this.ledger.dueTriggers(new Date(now).toISOString())) {
      if (trigger.kind !== "schedule") continue;
      const slot = this.ledger.getTriggerNext(trigger.id) ?? new Date(now).toISOString();
      if (trigger.disableAfter?.fires !== undefined) {
        const fired = this.ledger.listFirings(trigger.id).data.filter((f) => f.scheduledFor).length;
        if (fired >= trigger.disableAfter.fires) {
          this.ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "disabled" });
          this.ledger.advanceTrigger(trigger.id, null);
          continue;
        }
      }
      if (trigger.disableAfter?.date && Date.parse(trigger.disableAfter.date) <= now) {
        this.ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "disabled" });
        this.ledger.advanceTrigger(trigger.id, null);
        continue;
      }

      const catchUp = Date.parse(slot) < now - 60_000;
      if (trigger.misfire === "skip" && catchUp) {
        this.ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "skipped-overlap", catchUp });
        this.#advanceSchedule(trigger, now);
        continue;
      }

      const priorTask = trigger.action.kind === "input"
        ? trigger.action.task
        : this.ledger.listFirings(trigger.id).data
          .map((f) => f.task)
          .find((task): task is TaskId => Boolean(task && this.ledger.liveRun(task as TaskId)));
      const liveTask = priorTask ? this.ledger.liveRun(priorTask) : undefined;
      if (liveTask) {
        if (trigger.overlap === "skip") {
          this.ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "skipped-overlap", task: liveTask.task, catchUp });
          this.#advanceSchedule(trigger, now);
          continue;
        }
        if (trigger.overlap === "coalesce") {
          this.ledger.addInput({ task: liveTask.task, text: scheduledText(trigger), source: { trust: "system", kind: "system" } });
          this.ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "coalesced", task: liveTask.task, catchUp });
          this.#advanceSchedule(trigger, now);
          continue;
        }
        // queue: deliver the input and let the supervisor start it after the live run ends.
        this.ledger.addInput({ task: liveTask.task, text: scheduledText(trigger), source: { trust: "system", kind: "system" } });
        this.ledger.updateTask(liveTask.task, { state: "queued" });
        this.ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "queued", task: liveTask.task, catchUp });
        this.#advanceSchedule(trigger, now);
        continue;
      }

      const recorded = this.ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "started", catchUp });
      if (!recorded.inserted) {
        this.#advanceSchedule(trigger, now);
        continue;
      }
      const task = await this.#startAction(trigger.action, trigger.workspace, "schedule", {
        kind: "schedule", trigger: trigger.id, detail: trigger.cron,
      });
      if (task) {
        this.ledger.db.query("UPDATE firings SET task = ? WHERE id = ?").run(task.id, recorded.id);
      }
      this.#advanceSchedule(trigger, now);
    }
  }

  #advanceSchedule(trigger: Extract<Trigger, { kind: "schedule" }>, now: number): void {
    const next = cronNext(trigger.cron, new Date(now), trigger.tz);
    this.ledger.advanceTrigger(trigger.id, next?.toISOString() ?? null);
  }

  async #fireChecks(now: number): Promise<void> {
    for (const trigger of this.ledger.dueTriggers(new Date(now).toISOString())) {
      if (trigger.kind !== "check") continue;
      const recorded = this.ledger.recordFiring({ trigger: trigger.id, scheduledFor: trigger.at, outcome: "started" });
      if (!recorded.inserted) continue;
      const task = this.ledger.getTask(trigger.task);
      if (!task) continue;
      this.ledger.addInput({
        task: trigger.task,
        text: `Scheduled check: ${trigger.reason}`,
        source: { trust: "system", kind: "system" },
      });
      this.ledger.updateTask(trigger.task, {
        state: "queued",
        env: { ...task.env, ...causeEnv({ kind: "check", trigger: trigger.id, detail: trigger.reason }) },
      });
      this.ledger.advanceTrigger(trigger.id, null);
      await this.supervisor.startTask(this.ledger.getTask(trigger.task)!, "check");
    }
  }

  // ───────── event intake ─────────

  async intake(envelope: Envelope, workspace: WorkspaceId): Promise<EventDisposition> {
    const duplicate = this.ledger.getEventDisposition(envelope.id);
    if (duplicate) {
      return { envelope: envelope.id, entry: duplicate.entry as never, outcome: { kind: "dropped", reason: "duplicate" } };
    }

    const source = this.ledger.getSource(envelope.source);
    if (source && envelope.actor.isSelf) {
      return this.#dispose(envelope, workspace, { kind: "dropped", reason: "self" });
    }
    if (source && source.allow.length > 0 && !source.allow.includes(envelope.actor.id) && !source.bots.includes(envelope.actor.id)) {
      return this.#dispose(envelope, workspace, { kind: "dropped", reason: "not-allowed" });
    }

    // Structured evidence is written before routing so a task can be verified
    // even when no trigger matches the event.
    if (envelope.observation) {
      this.ledger.recordObservation({
        workspace,
        contract: envelope.observation.contract,
        ...(envelope.observation.ref ? { ref: envelope.observation.ref } : {}),
        text: envelope.observation.text ?? envelope.text,
        source: envelope.where,
      });
    }

    // Explicit agent configuration comes before any trigger or model routing. A
    // subscription never authorizes: the source allowlist above already decided that.
    const subscriptions = this.#matchedSubscriptions(envelope, workspace);
    if (subscriptions.length) {
      const started: TaskId[] = [];
      const observed: AgentId[] = [];
      for (const { agent, subscription } of subscriptions) {
        if (subscription.mode === "observe") {
          this.#observe(envelope, workspace, agent, subscription);
          observed.push(agent.id);
          continue;
        }
        const goal = subscriptionGoal(subscription, envelope);
        const cause: WakeCause = {
          kind: "event",
          source: envelope.source,
          subscription: subscription.id,
          event: envelope.id,
          where: envelope.where,
        };
        const task = subscription.handler === "orchestrator"
          ? this.#spawnCoordinatorTask(workspace, agent, goal, cause)
          : this.#spawnTask(workspace, agent.id, goal, subscription.role ?? (agent.roles[0] ?? "role_worker") as never, "normal", cause);
        if (subscription.mode === "queue") this.ledger.updateTask(task.id, { state: "queued" });
        else await this.supervisor.startTask(task, "event");
        started.push(task.id);
      }
      return this.#dispose(envelope, workspace, started.length
        ? { kind: "delivered", tasks: started, via: envelope.threads.length ? [envelope.threads[0]!] : [] }
        : { kind: "filtered" });
    }

    const triggers = this.ledger.listTriggers({ workspace, kind: "event" }).data as Array<Extract<Trigger, { kind: "event" }>>;
    const matched: Array<{ trigger: Extract<Trigger, { kind: "event" }>; explicit: boolean }> = [];
    for (const trigger of triggers) {
      if (!trigger.enabled) continue;
      let hit = false;
      try {
        hit = evalCel(trigger.when, { e: envelope });
      } catch {
        hit = false;
      }
      if (hit) matched.push({ trigger, explicit: trigger.mode === "explicit" });
    }

    // Deterministic first: an explicit trigger or an addressed agent starts work with no model call.
    const explicit = matched.find((m) => m.explicit && m.trigger.action);
    if (explicit?.trigger.action) {
      const task = await this.#startAction(explicit.trigger.action, workspace, "event", {
        kind: "event", trigger: explicit.trigger.id, event: envelope.id, where: envelope.where,
      });
      return this.#dispose(envelope, workspace, { kind: "started", task: (task?.id ?? newId("task")) as TaskId, trigger: explicit.trigger.id });
    }

    if (envelope.addressed.length > 0) {
      const agent = envelope.addressed[0]!;
      const task = this.#spawnTask(
        workspace, agent, envelope.text || `${envelope.kind} from ${envelope.where}`, "role_worker", "normal",
        { kind: "event", event: envelope.id, where: envelope.where },
      );
      await this.supervisor.startTask(task, "event");
      return this.#dispose(envelope, workspace, {
        kind: "delivered",
        tasks: [task.id],
        via: envelope.threads.length ? [envelope.threads[0]!] : [],
      });
    }

    const candidates = matched.filter((m) => !m.explicit);
    if (candidates.length === 0) {
      return this.#dispose(envelope, workspace, { kind: "filtered" });
    }

    const decision = await this.#route(envelope, candidates.map((c) => c.trigger.id));
    if (decision.choice.kind === "spawn") {
      const task = this.#spawnTask(
        workspace, decision.choice.agent, decision.choice.goal, "role_worker", "normal",
        { kind: "decision", event: envelope.id, where: envelope.where, decision: decision.choice.kind },
      );
      await this.supervisor.startTask(task, "event");
      return this.#dispose(envelope, workspace, { kind: "decided", decision });
    }
    if (decision.choice.kind === "deliver") {
      this.ledger.addInput({
        task: decision.choice.task,
        text: envelope.text,
        source: { trust: "untrusted", kind: "system", url: envelope.url },
      });
      this.ledger.updateTask(decision.choice.task, { state: "queued" });
      return this.#dispose(envelope, workspace, { kind: "delivered", tasks: [decision.choice.task], via: [] });
    }
    if (decision.choice.kind === "ask") {
      const coordinator = this.ledger.coordinatorFor(workspace);
      const task = this.#spawnTask(
        workspace, coordinator, `Decide: ${envelope.text || envelope.kind}`, "role_worker", "normal",
        { kind: "decision", event: envelope.id, where: envelope.where, decision: decision.choice.kind },
      );
      this.ledger.createAttention({
        workspace, task: task.id, kind: "question", question: decision.choice.question,
        options: [], urgency: "action",
      });
      this.ledger.updateTask(task.id, { state: "blocked" });
      return this.#dispose(envelope, workspace, { kind: "decided", decision });
    }
    return this.#dispose(envelope, workspace, { kind: "decided", decision });
  }

  async #route(envelope: Envelope, triggerIds: TriggerId[]): Promise<RouterDecision> {
    const batch = `batch_${envelope.id}`;
    const fallback: RouterDecision = {
      batch,
      choice: { kind: "ignore", reason: "no deterministic match and no router decision" },
      distribution: {},
      stage: "decision-model",
    };
    try {
      const reply = await this.provider.reply([
        {
          role: "system",
          text: [
            "You are obot's router. Decide what to do with one event.",
            'Return JSON only: {"choice":{"kind":"ignore","reason":"..."}} or',
            '{"choice":{"kind":"spawn","agent":"agt_...","role":"role_...","goal":"...","strength":"inferred"}} or',
            '{"choice":{"kind":"ask","question":"..."}}.',
            "Never execute. Ignore when unsure.",
          ].join(" "),
        },
        {
          role: "user",
          text: JSON.stringify({ envelope, triggers: triggerIds }),
        },
      ]);
      const json = extractJson(reply.text);
      if (!json) return fallback;
      const choice = (json as { choice?: RouterDecision["choice"] }).choice;
      if (!choice || typeof choice !== "object") return fallback;
      if (choice.kind === "ignore" && typeof choice.reason === "string") {
        return { ...fallback, choice };
      }
      if (choice.kind === "spawn" && typeof choice.agent === "string" && typeof choice.goal === "string") {
        return { ...fallback, choice: { ...choice, role: choice.role ?? "role_worker" } };
      }
      if (choice.kind === "ask" && typeof choice.question === "string") {
        return { ...fallback, choice };
      }
      return fallback;
    } catch {
      return fallback;
    }
  }

  /** Enabled subscriptions on active agents, filtered by source and CEL. */
  #matchedSubscriptions(envelope: Envelope, workspace: WorkspaceId): Array<{ agent: Agent; subscription: AgentSubscription }> {
    const matched: Array<{ agent: Agent; subscription: AgentSubscription }> = [];
    for (const agent of this.ledger.agentsFor(workspace)) {
      for (const subscription of agent.subscriptions) {
        if (!subscription.enabled) continue;
        if (subscription.source && subscription.source !== envelope.source) continue;
        if (subscription.when.trim()) {
          try {
            if (!evalCel(subscription.when, { e: envelope })) continue;
          } catch {
            continue;
          }
        }
        matched.push({ agent, subscription });
      }
    }
    return matched;
  }

  /** Observe mode: the event becomes context for the agent, but no work starts. */
  #observe(envelope: Envelope, workspace: WorkspaceId, agent: Agent, subscription: AgentSubscription): void {
    const text = subscriptionGoal(subscription, envelope);
    const entry = this.ledger.appendLedgerEntry({
      workspace, kind: "event", actor: agent.id, text: text.slice(0, 4_000), via: "subscription",
    });
    this.ledger.appendFeedItem({
      workspace, agent: agent.id, kind: "observed", text,
      cards: [causeCard({
        kind: "event",
        source: envelope.source,
        subscription: subscription.id,
        event: envelope.id,
        where: envelope.where,
      })],
      urgency: "info",
      entry: entry.id,
      at: entry.at,
    });
  }

  #dispose(envelope: Envelope, workspace: WorkspaceId, outcome: EventDisposition["outcome"]): EventDisposition {
    const entry = this.ledger.appendLedgerEntry({
      workspace, kind: "event", actor: envelope.actor.id, text: envelope.text.slice(0, 4_000),
    });
    const disposition: EventDisposition = { envelope: envelope.id, entry: entry.id, outcome };
    this.ledger.putEventDisposition(envelope.id, workspace, entry.id, outcome);
    this.ledger.appendEvent("event.disposed", workspace, { disposition });

    // Every non-dropped event leaves one Activity row with its cause, so a
    // filtered event is explainable instead of invisible.
    if (outcome.kind !== "dropped") {
      const cause: WakeCause = {
        kind: "event",
        source: envelope.source,
        event: envelope.id,
        where: envelope.where,
        ...(outcome.kind === "decided" ? { decision: outcome.decision.choice.kind } : {}),
        ...(outcome.kind === "started" && outcome.trigger ? { trigger: outcome.trigger } : {}),
      };
      const text = outcome.kind === "filtered"
        ? `No subscription matched ${envelope.kind} from ${envelope.where}`
        : `Woke on ${envelope.kind} from ${envelope.where}`;
      this.ledger.appendFeedItem({
        workspace,
        agent: envelope.addressed[0] ?? this.ledger.coordinatorFor(workspace),
        kind: "observed",
        text,
        cards: [causeCard(cause)],
        urgency: "info",
        entry: entry.id,
        at: entry.at,
      });
    }
    return disposition;
  }

  // ───────── webhooks & manual fires ─────────

  async fireWebhook(triggerId: TriggerId, secret: string, body: Record<string, unknown>): Promise<Firing> {
    const trigger = this.ledger.getTrigger(triggerId);
    if (!trigger || trigger.kind !== "webhook") throw new Error("not_found");
    if (!trigger.secret || trigger.secret !== secret) throw new Error("unauthorized");
    const recorded = this.ledger.recordFiring({ trigger: trigger.id, outcome: "started", detail: JSON.stringify(body).slice(0, 500) });
    const action = trigger.action;
    const override = typeof body.goal === "string" ? body.goal : typeof body.text === "string" ? body.text : undefined;
    const task = await this.#startAction(
      override ? { ...action, goal: override } as TriggerAction : action,
      trigger.workspace,
      "event",
      { kind: "webhook", trigger: trigger.id },
    );
    const firing: Firing = {
      id: recorded.id as Firing["id"], trigger: trigger.id, firedAt: at(), catchUp: false,
      outcome: "started", task: task?.id,
    };
    return firing;
  }

  async fireNow(triggerId: TriggerId): Promise<Firing> {
    const trigger = this.ledger.getTrigger(triggerId);
    if (!trigger) throw new Error("not_found");
    const recorded = this.ledger.recordFiring({ trigger: trigger.id, outcome: "started" });
    const task = await this.#startAction(
      triggerAction(trigger, this.ledger.workerFor(trigger.workspace)),
      trigger.workspace,
      "schedule",
      { kind: "schedule", trigger: trigger.id, detail: trigger.kind === "schedule" ? trigger.cron : trigger.kind },
    );
    return {
      id: recorded.id as Firing["id"], trigger: trigger.id, firedAt: at(), catchUp: false,
      outcome: "started", task: task?.id,
    };
  }

  // ───────── actions ─────────

  async #startAction(
    action: TriggerAction,
    workspace: WorkspaceId,
    reason: "schedule" | "event",
    cause?: WakeCause,
  ): Promise<Task | undefined> {
    if (action.kind === "task") {
      const task = this.#spawnTask(workspace, action.agent, action.goal, action.role, action.visibility, cause);
      await this.supervisor.startTask(task, reason);
      return task;
    }
    if (action.kind === "input") {
      this.ledger.addInput({ task: action.task, text: action.text, source: { trust: "system", kind: "system" } });
      const current = this.ledger.getTask(action.task);
      this.ledger.updateTask(action.task, {
        state: "queued",
        env: cause && current ? { ...current.env, ...causeEnv(cause) } : undefined,
      });
      const task = this.ledger.getTask(action.task);
      if (task) await this.supervisor.startTask(task, reason);
      return task;
    }
    const task = this.#spawnTask(workspace, this.ledger.workerFor(workspace), `Run template ${action.template}`, "role_worker", "normal", cause);
    await this.supervisor.startTask(task, reason);
    return task;
  }

  /**
   * An orchestrator-handled event becomes a coordinator task. The coordinator owns
   * the decision; the subscribed agent is named in the goal so the decision can
   * route or hand off. This run cannot spawn work from a disposition yet.
   */
  #spawnCoordinatorTask(workspace: WorkspaceId, subscribed: Agent, goal: string, cause?: WakeCause): Task {
    const coordinator = this.ledger.coordinatorFor(workspace);
    return this.ledger.createTask({
      workspace,
      agent: coordinator,
      role: "role_coordinator" as never,
      goal: `Route for @${subscribed.chat.handles[0]}: ${goal}`,
      visibility: "normal",
      env: cause ? causeEnv(cause) : undefined,
      mandate: { strength: "inferred", scope: "triggered work", grantedBy: "ent_trigger" as never, policyVersion: "v1" },
      createdBy: { trust: "system" },
    });
  }

  #spawnTask(
    workspace: WorkspaceId,
    agent: AgentId,
    goal: string,
    role = "role_worker",
    visibility: Task["visibility"] = "normal",
    cause?: WakeCause,
  ): Task {
    const executingAgent = agent === this.ledger.coordinatorFor(workspace)
      ? this.ledger.workerFor(workspace)
      : agent;
    return this.ledger.createTask({
      workspace, agent: executingAgent, role, goal, visibility,
      env: cause ? causeEnv(cause) : undefined,
      mandate: { strength: "inferred", scope: "triggered work", grantedBy: "ent_trigger" as never, policyVersion: "v1" },
      createdBy: { trust: "system" },
    });
  }
}

/** Expand `${text}`, `${kind}` and `${where}` in a subscription goal. */
function subscriptionGoal(subscription: AgentSubscription, envelope: Envelope): string {
  const template = subscription.goal?.trim() || envelope.text || `${envelope.kind} from ${envelope.where}`;
  return template
    .replaceAll("${text}", envelope.text)
    .replaceAll("${kind}", envelope.kind)
    .replaceAll("${where}", envelope.where);
}

function scheduledText(trigger: Extract<Trigger, { kind: "schedule" }>): string {
  return trigger.action.kind === "task" ? trigger.action.goal : trigger.action.kind === "input" ? trigger.action.text : "Scheduled run";
}

function triggerAction(trigger: Trigger, worker: AgentId): TriggerAction {
  switch (trigger.kind) {
    case "schedule": return trigger.action;
    case "event": return trigger.action ?? { kind: "task", agent: worker, role: "role_worker", goal: "Event matched" };
    case "check": return { kind: "input", task: trigger.task, text: `Check: ${trigger.reason}` };
    case "intent": return { kind: "task", agent: worker, role: "role_worker", goal: trigger.remind };
    case "webhook": return trigger.action;
  }
}

function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1]! : text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}
