import type {
  Agent, Attention, CompletionContract, Disposition, Input, Role, Run, RunId, Session, SessionRef, Task, TaskId,
  WorkspaceId,
} from "../../contract/index.ts";
import { Ledger, newId } from "./ledger.ts";
import { RuntimeRegistry, type AnyRuntimeChoice, type OpenContext, type SessionHandle } from "./runtime.ts";
import { CLI_PRESETS } from "./runtime.ts";
import { compileBrief, compileDelta, correctivePrompt, dispositionInstructions, recoveryNote } from "./context.ts";
import { parseDisposition, toDisposition } from "./domain.ts";
import type { Config } from "./config.ts";

export interface SupervisorOptions {
  leaseMs: number;
  watchdogMs: number;
  maxConcurrentRuns: number;
  tickMs: number;
  onEvent?: (event: { kind: string; task?: TaskId; run?: RunId; detail?: string }) => void;
}

interface Live {
  run: RunId;
  task: TaskId;
  choice: AnyRuntimeChoice;
  handle: SessionHandle;
  promise: Promise<void>;
}

export function defaultChoices(cfg: Config): AnyRuntimeChoice[] {
  switch (cfg.runtimeDefault) {
    case "fake":
      return [{ kind: "fake" }];
    case "acp":
      return [{
        kind: "acp",
        runner: "local",
        command: ["opencode", "acp"],
        model: cfg.acpModel,
        env: {
          OPENCODE_MODEL: cfg.acpModel,
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: cfg.acpModel }),
        },
      }];
    case "cli": {
      const preset = CLI_PRESETS[cfg.cliPreset] ?? CLI_PRESETS.opencode;
      return [{
        kind: "cli",
        runner: "local",
        command: preset.command.map((a) => a.replace("gx10-litellm/deepseek-v4.1-flash-1017", cfg.acpModel)),
        model: cfg.acpModel,
        prompt: preset.prompt,
        resume: preset.resume?.map((a) => a.replace("gx10-litellm/deepseek-v4.1-flash-1017", cfg.acpModel)),
        sessionPattern: preset.sessionPattern,
        timeoutMs: preset.timeoutMs,
      }];
    }
    case "completion":
    default:
      return [{
        kind: "completion",
        runner: "local",
        endpoint: cfg.litellm.base,
        model: cfg.litellm.model,
        credential: "env:OBOT_LITELLM_KEY",
      }];
  }
}

/**
 * The outer loop. It owns leases, recovery, disposition enforcement and the watchdog.
 * Domain transitions live in ledger.endRun; every side effect is an adapter behind a port.
 */
export class Supervisor {
  readonly #live = new Map<RunId, Live>();
  readonly #opts: Required<Omit<SupervisorOptions, "onEvent">> & Pick<SupervisorOptions, "onEvent">;
  #timer?: ReturnType<typeof setInterval>;
  #closing = false;

  constructor(
    private readonly ledger: Ledger,
    private readonly runtimes: RuntimeRegistry,
    private readonly cfg: Config,
    opts: Partial<SupervisorOptions> = {},
  ) {
    this.#opts = {
      leaseMs: opts.leaseMs ?? cfg.leaseMs,
      watchdogMs: opts.watchdogMs ?? cfg.watchdogMs,
      maxConcurrentRuns: opts.maxConcurrentRuns ?? cfg.maxConcurrentRuns,
      tickMs: opts.tickMs ?? cfg.supervisorTickMs,
      onEvent: opts.onEvent,
    };
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.tick().catch((error) => console.error("[supervisor] tick failed", error));
    }, this.#opts.tickMs);
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.#closing) return;
    await this.recoverExpired(now);
    await this.watchdog(now);

    const queued = [
      ...this.ledger.listTasks({ state: "queued" }).data,
      ...this.ledger.listTasks({ state: "waiting" }).data.filter((t) =>
        this.ledger.listInputs(t.id).data.some((i) => i.state === "queued" || i.state === "uncertain")),
    ];
    for (const task of queued) {
      if (this.#live.size >= this.#opts.maxConcurrentRuns) break;
      if (this.ledger.liveRun(task.id)) continue;
      const agent = this.ledger.getAgent(task.agent);
      if (!agent || agent.state !== "active") continue;
      const live = this.ledger.liveRuns(task.workspace);
      if (live.length >= this.cfg.maxConcurrentRuns) continue;
      await this.startTask(task);
    }
  }

  /** Start one run for a task. Session opening precedes the lease so a crash cannot orphan a lease. */
  async startTask(task: Task, reason: Run["reason"] = "start"): Promise<Run | undefined> {
    const role = this.ledger.getRole(task.role) ?? this.ledger.defaultRole();
    const agent = this.ledger.getAgent(task.agent);
    if (!agent || agent.state !== "active") return undefined;
    if (this.ledger.liveRun(task.id)) return undefined;

    const attempt = this.ledger.nextAttempt(task.id);
    const ctx = this.#context(task, undefined as unknown as RunId);
    let session: Session;
    let choice: AnyRuntimeChoice;
    let handle: SessionHandle;
    try {
      const plan = await this.#sessionFor(task, role, ctx);
      session = plan.session;
      choice = plan.choice;
      handle = plan.handle;
    } catch (error) {
      await this.#openFailed(task, error);
      return undefined;
    }

    let run: Run;
    try {
      run = this.ledger.createRun({
        task: task.id,
        sessionRef: session.ref,
        reason,
        holder: "supervisor",
        leaseMs: this.#opts.leaseMs,
        attempt,
      });
    } catch (error) {
      await this.runtimes.close(choice, handle).catch(() => {});
      throw error;
    }

    const promise = this.#execute(run, task, role, session, choice, handle)
      .catch((error) => {
        if (this.#closing) return;
        void this.#recover(run, task, role, `execute failed: ${String(error)}`);
      })
      .finally(() => {
        this.#live.delete(run.id);
      });
    this.#live.set(run.id, { run: run.id, task: task.id, choice, handle, promise });
    this.#event("run.started", task.id, run.id);
    return run;
  }

  async drain(): Promise<void> {
    for (;;) {
      const pending = [...this.#live.values()].map((l) => l.promise);
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  async close(): Promise<void> {
    this.#closing = true;
    if (this.#timer) clearInterval(this.#timer);
    for (const live of this.#live.values()) {
      await this.runtimes.cancel(live.choice, live.handle).catch(() => {});
    }
    await this.drain();
    for (const live of this.#live.values()) {
      await this.runtimes.close(live.choice, live.handle).catch(() => {});
    }
    this.#live.clear();
  }

  /** Boot recovery: expired leases are failed over to the next attempt or Attention. */
  async recoverExpired(now = Date.now()): Promise<void> {
    for (const run of this.ledger.recoverableRuns(new Date(now).toISOString())) {
      if (this.#live.has(run.id)) continue;
      const task = this.ledger.getTask(run.task);
      if (!task) continue;
      const role = this.ledger.getRole(task.role) ?? this.ledger.defaultRole();
      await this.#recover(run, task, role, "lease expired; session activity stopped");
    }
  }

  /** Activity-based liveness. A run with no session update past `stuckAfter` is stuck. */
  async watchdog(now = Date.now()): Promise<void> {
    for (const run of this.ledger.stuckRuns(this.#opts.watchdogMs, now)) {
      if (this.#live.has(run.id)) {
        const live = this.#live.get(run.id)!;
        await this.runtimes.cancel(live.choice, live.handle).catch(() => {});
        this.ledger.setRunState(run.id, run.lease.fence, "stuck");
        continue;
      }
      const task = this.ledger.getTask(run.task);
      if (!task) continue;
      const role = this.ledger.getRole(task.role) ?? this.ledger.defaultRole();
      await this.#recover(run, task, role, "watchdog: no session activity");
    }
  }

  // ───────── internals ─────────

  #context(task: Task, run: RunId): OpenContext {
    return {
      cwd: task.worktree?.path ?? this.cfg.workspaceRoot,
      env: task.env ?? {},
      task: task.id,
      run,
    };
  }

  async #sessionFor(task: Task, role: Role, ctx: OpenContext): Promise<{ session: Session; choice: AnyRuntimeChoice; handle: SessionHandle }> {
    const choices = role.runtime.prefer.length ? role.runtime.prefer : defaultChoices(this.cfg);
    const prior = this.ledger.listSessions(task.id).filter((s) => !s.closedReason).at(-1);

    if (role.session.continuity === "resume" && prior) {
      try {
        const handle = await this.runtimes.resume(prior.runtime, prior.acpSessionId, ctx);
        const session = this.ledger.updateSession(prior.ref, { cursor: this.ledger.latestSeq() })!;
        return { session, choice: prior.runtime, handle };
      } catch {
        // The backend lost the session: rebuild from the brief. Never blind-replay.
      }
    }

    if (prior) this.ledger.updateSession(prior.ref, { closedReason: "crash" });
    const opened = await this.runtimes.open(choices, ctx);
    const ref = newId("ses") as SessionRef;
    const session = this.ledger.createSession({
      ref,
      task: task.id,
      runner: "local",
      acpSessionId: opened.handle.locator,
      runtime: opened.choice as never,
      capabilities: opened.handle.capabilities,
      cursor: this.ledger.latestSeq(),
      origin: prior ? { kind: "rebuild", brief: `brf_rebuild_${task.id}` } : { kind: "new" },
    });
    return { session, choice: opened.choice, handle: opened.handle };
  }

  async #execute(run: Run, task: Task, role: Role, session: Session, choice: AnyRuntimeChoice, handle: SessionHandle): Promise<void> {
    const fence = run.lease.fence;
    const heartbeat = setInterval(() => {
      this.ledger.touchRun(run.id, fence, undefined, this.#opts.leaseMs);
    }, Math.max(5_000, Math.floor(this.#opts.leaseMs / 2)));
    try {
      this.ledger.setRunState(run.id, fence, "working");
      // Capture uncertainty before claiming: claimInputs moves uncertain rows to claimed.
      const uncertain = this.ledger.listInputs(task.id).data.filter((i) => i.state === "uncertain");
      const redeliver = uncertain.filter((i) => !i.redelivered);
      this.ledger.claimInputs(task.id, run.id);
      for (const input of uncertain) {
        if (input.redelivered) this.ledger.markInput(input.id, "cancelled", run.id);
        else this.ledger.setInputRedelivered(input.id);
      }
      const inputs = this.ledger.listInputs(task.id).data;
      const brief = compileBrief({
        agent: this.ledger.getAgent(task.agent)!,
        role,
        task,
        notes: this.ledger.listNotes({ workspace: task.workspace }).data,
        attention: this.ledger.listAttention({ workspace: task.workspace, state: "open" }).data,
        inputs,
        runs: this.ledger.listRuns(task.id),
        checkpoint: task.checkpoint ? String(this.ledger.entryById(task.checkpoint)?.body ?? "") : undefined,
      });
      this.ledger.appendTranscript(session.ref, "brief", `${brief.id} ${brief.bytes}B`);
      const ctx: OpenContext = {
        ...this.#context(task, run.id),
        onActivity: () => this.ledger.touchRun(run.id, fence, undefined, this.#opts.leaseMs),
      };
      const prompt = [
        brief.text,
        dispositionInstructions(role),
        compileDelta(inputs, this.ledger.listRuns(task.id), Date.parse(session.warmUntil ?? run.startedAt)),
        recoveryNote(redeliver),
      ].filter(Boolean).join("\n\n");

      let turn = await this.runtimes.prompt(choice, handle, prompt, ctx);
      this.#transcribe(session.ref, turn.transcript);
      this.#persistLocator(session, handle);
      let parsed = parseDisposition(turn.text);
      if (!parsed) {
        turn = await this.runtimes.prompt(choice, handle, correctivePrompt(), ctx);
        this.#transcribe(session.ref, turn.transcript);
        this.#persistLocator(session, handle);
        parsed = parseDisposition(turn.text);
      }
      if (!parsed) {
        const attention = this.#attention(task, "failure", "The run ended without a typed disposition after one corrective wake.", ["retry", "cancel"], "action");
        const disposition: Disposition = { kind: "blocked", attention: attention.id };
        this.#finish(run, task, session, disposition, attention, turn.text);
        return;
      }

      const agent = parsed.disposition;
      let attention: Attention | undefined;
      let disposition: Disposition;
      const contractsVerified = agent.kind === "done"
        ? task.contracts.every((contract) => this.#contractVerified(task, contract))
        : true;

      // Autonomy loop: the agent declares satisfaction, the host bounds the rounds.
      // A loop lives in the task env so it survives restarts without a new table.
      const loop = loopConfig(task);
      if (agent.kind === "done" && loop && agent.satisfied !== true) {
        if (loop.round >= loop.max) {
          const exhausted = this.#attention(
            task,
            "approval",
            `Loop budget exhausted after ${loop.round} rounds. Until: ${loop.until}`,
            ["continue", "stop"],
            "action",
          );
          this.#finish(run, task, session, { kind: "in_review", reviewer: "owner", artifact: agent.result }, exhausted, agent.summary ?? agent.result ?? "");
          return;
        }
        const nextRound = loop.round + 1;
        this.ledger.addInput({
          task: task.id,
          text: `Loop round ${nextRound}/${loop.max}. Continue until satisfied: ${loop.until}. Report done with "satisfied": true only when that condition is met; otherwise keep working.`,
          delivery: "followup",
          source: { trust: "system", kind: "system" },
        });
        this.ledger.updateTask(task.id, { env: { ...(task.env ?? {}), "obot.loop.round": String(nextRound) } });
        this.#finish(
          run, task, session,
          { kind: "done", summary: `Round ${loop.round} complete; continuing until satisfied.`, result: agent.result },
          undefined,
          `Round ${loop.round} complete; continuing until satisfied.`,
        );
        return;
      }

      if (agent.kind === "blocked") {
        attention = this.#attention(task, "question", agent.question ?? "The agent is blocked.", agent.options ?? [], "action");
        disposition = toDisposition(agent, attention.id);
      } else if (agent.kind === "failed") {
        attention = this.#attention(task, "failure", agent.error ?? agent.reason ?? "The run failed.", ["retry", "cancel"], "urgent");
        disposition = toDisposition(agent, attention.id);
      } else if (agent.kind === "done" && (!contractsVerified || (loop !== undefined && agent.satisfied === true && task.contracts.length === 0))) {
        // Hybrid satisfaction: a declared contract must be verified by durable
        // evidence. An autonomous loop that declares itself satisfied without a
        // contract asks the owner once instead of closing silently.
        const unmet = task.contracts.find((contract) => !this.#contractVerified(task, contract));
        attention = this.#attention(
          task,
          "approval",
          unmet
            ? `Completion contract ${unmet.kind} is not verified by an observation. Approve or provide evidence.`
            : "The bot reports the loop satisfied. Confirm the outcome or send it back.",
          ["approve", "reject"],
          "action",
        );
        disposition = { kind: "in_review", reviewer: "owner", artifact: agent.result };
      } else {
        disposition = toDisposition(agent);
      }

      this.#finish(run, task, session, disposition, attention, parsed.text || agent.summary || agent.result || agent.question || agent.error || agent.reason || "");
    } catch (error) {
      if (this.#closing) return;
      // A shell-out can emit its locator before failing; keep it so recovery can resume.
      this.#persistLocator(session, handle);
      await this.#recover(run, task, role, `turn failed: ${String(error)}`);
    } finally {
      clearInterval(heartbeat);
      await this.runtimes.close(choice, handle).catch(() => {});
    }
  }

  #finish(run: Run, task: Task, session: Session, disposition: Disposition, attention: Attention | undefined, text: string): void {
    const ended = this.ledger.endRun(run.id, run.lease.fence, disposition);
    for (const input of this.ledger.listInputs(task.id).data) {
      if (input.state === "claimed") this.ledger.markInput(input.id, "consumed", run.id);
    }
    this.ledger.appendTranscript(session.ref, "disposition", JSON.stringify(disposition));
    const feedKind = disposition.kind === "done" ? "done"
      : disposition.kind === "failed" ? "failed"
      : disposition.kind === "blocked" || disposition.kind === "in_review" ? "asked"
      : "said";
    if (disposition.kind !== "quiet") {
      const body = text || disposition.kind;
      const entry = this.ledger.appendLedgerEntry({
        workspace: task.workspace,
        kind: "disposition",
        actor: task.agent,
        text: body.slice(0, 4_000),
      });
      const cards = attention
        ? [{ kind: "approval" as const, attention: attention.id, question: attention.question, options: attention.options ?? [] }]
        : [{ kind: "markdown" as const, text: body }];
      this.ledger.appendFeedItem({
        workspace: task.workspace,
        agent: task.agent,
        task: task.id,
        kind: feedKind,
        text: body.slice(0, 400),
        cards,
        urgency: disposition.kind === "failed" ? "urgent" : attention ? "action" : "info",
        entry: entry.id,
      });
    }
    this.#event("run.ended", task.id, ended.id, disposition.kind);
  }

  async #recover(run: Run, task: Task, role: Role, why: string): Promise<void> {
    if (this.ledger.getRun(run.id)?.state === "ended") return;
    const maxAttempts = role.session.maxAttempts;
    this.ledger.markInputsUncertain(task.id);
    this.ledger.appendTranscript(run.session, "error", why);
    if (run.attempt >= maxAttempts) {
      const attention = this.#attention(task, "failure", `Run failed after ${run.attempt} attempts: ${why}`, ["retry", "cancel"], "urgent");
      const ended = this.ledger.endRun(run.id, run.lease.fence, { kind: "failed", error: why, retryable: false });
      const entry = this.ledger.appendLedgerEntry({
        workspace: task.workspace, kind: "disposition", actor: task.agent, text: why.slice(0, 4_000),
      });
      this.ledger.appendFeedItem({
        workspace: task.workspace, agent: task.agent, task: task.id, kind: "failed",
        text: why.slice(0, 400), cards: [{ kind: "approval", attention: attention.id, question: attention.question, options: attention.options ?? [] }],
        urgency: "urgent", entry: entry.id,
      });
      this.#event("run.failed", task.id, ended.id, why);
      return;
    }
    this.ledger.endRun(run.id, run.lease.fence, { kind: "failed", error: why, retryable: true });
    this.#event("run.recovering", task.id, run.id, `${why}; attempt ${run.attempt}/${maxAttempts}`);
  }

  async #openFailed(task: Task, error: unknown): Promise<void> {
    const why = `runtime open failed: ${String(error)}`;
    const entry = this.ledger.appendLedgerEntry({
      workspace: task.workspace, kind: "disposition", actor: task.agent, text: why.slice(0, 4_000),
    });
    this.ledger.appendFeedItem({
      workspace: task.workspace, agent: task.agent, task: task.id, kind: "failed",
      text: why.slice(0, 400), cards: [{ kind: "markdown", text: why }], urgency: "urgent",
      entry: entry.id,
    });
    this.ledger.updateTask(task.id, { state: "blocked" });
    this.#attention(task, "failure", why, ["retry", "cancel"], "urgent");
    this.#event("task.blocked", task.id, undefined, why);
  }

  #attention(task: Task, kind: Attention["kind"], question: string, options: string[], urgency: Attention["urgency"]): Attention {
    return this.ledger.createAttention({ workspace: task.workspace, task: task.id, kind, question, options, urgency });
  }

  #transcribe(sessionRef: SessionRef, events: Array<{ kind: string; text: string }>): void {
    for (const event of events) this.ledger.appendTranscript(sessionRef, event.kind, event.text);
  }

  /** Shell-out locators only exist after the first turn; persist them for a later resume. */
  #persistLocator(session: Session, handle: SessionHandle): void {
    this.ledger.updateSession(session.ref, {
      acpSessionId: handle.locator,
      cursor: this.ledger.latestSeq(),
    });
  }

  /** A contract is verified only by durable evidence: an owner answer or an observation. */
  #contractVerified(task: Task, contract: CompletionContract): boolean {
    if (contract.kind === "owner-ack") {
      return this.ledger.listAttention({ workspace: task.workspace, state: "answered" }).data
        .some((item) => item.task === task.id);
    }
    return this.ledger.observationsFor(task.id).some((entry) => {
      const text = String((entry.body as { text?: string } | undefined)?.text ?? "")
        .toLowerCase().replace(/\s+/g, "-");
      return text.includes(contract.kind);
    });
  }

  #event(kind: string, task?: TaskId, run?: RunId, detail?: string): void {
    this.#opts.onEvent?.({ kind, task, run, detail });
  }
}

/** A bounded autonomy loop stored on the task, so it survives restarts. */
function loopConfig(task: Task): { until: string; max: number; round: number } | undefined {
  const until = task.env?.["obot.loop.until"]?.trim();
  const max = Number(task.env?.["obot.loop.max"] ?? 0);
  if (!until || !Number.isFinite(max) || max <= 0) return undefined;
  const round = Number(task.env?.["obot.loop.round"] ?? 0);
  return { until, max, round: Number.isFinite(round) ? round : 0 };
}
