import type {
  Agent, Attention, CompletionContract, Disposition, Input, Role, Run, RunId, Session, SessionRef, Task, TaskId,
  WorkspaceId,
} from "../../contract/index.ts";
import { Ledger, newId } from "./ledger.ts";
import { defaultChoices, RuntimeRegistry, type AnyRuntimeChoice, type DetachedRuntimeChoice, type OpenContext, type SessionHandle } from "./runtime.ts";
import { compileBrief, compileDelta, correctivePrompt, dispositionInstructions, recoveryNote } from "./context.ts";
import { parseDisposition, toDisposition, type AgentDisposition } from "./domain.ts";
import type { Config } from "./config.ts";
import type { SkillStore } from "./skills.ts";
import { causeCard, causeFromEnv } from "./cause.ts";
import type { BudgetService } from "./budget.ts";

export { defaultChoices };

const TERMINAL_CHILD_STATES = new Set<Task["state"]>(["done", "failed", "cancelled", "in_review"]);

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

/**
 * The outer loop. It owns leases, recovery, disposition enforcement and the watchdog.
 * Domain transitions live in ledger.endRun; every side effect is an adapter behind a port.
 */
export class Supervisor {
  readonly #live = new Map<RunId, Live>();
  /** Run-scoped MCP credentials; only the live run can use one. */
  readonly #tokens = new Map<RunId, { secret: string; fence: number }>();
  readonly #lastPolled = new Map<RunId, number>();
  readonly #lastDetail = new Map<RunId, string>();
  readonly #opts: Required<Omit<SupervisorOptions, "onEvent">> & Pick<SupervisorOptions, "onEvent">;
  #timer?: ReturnType<typeof setInterval>;
  #closing = false;

  constructor(
    private readonly ledger: Ledger,
    private readonly runtimes: RuntimeRegistry,
    private readonly cfg: Config,
    opts: Partial<SupervisorOptions> = {},
    private readonly skills?: SkillStore,
    /** Monthly budget gate; absent means no limit is enforced. */
    private readonly budget?: BudgetService,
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
    await this.reconcileDetached(now);
    this.reconcileDelegated();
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
    // An exhausted budget stops new runs before a session is opened. The task
    // stays queued, so raising the budget (or the month rolling over) resumes
    // it without any repair, and a live run still finishes its turn.
    const gate = this.budget?.status(task.workspace);
    if (gate && !gate.allow) {
      this.ledger.noticeBudget(task.workspace, this.ledger.clock.now().slice(0, 7), gate.spent, gate.limit, "pause");
      return undefined;
    }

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

    // A runner gets its own credential, bound to this run and fence. It is not
    // an owner token: the agent-tool dispatcher re-checks the binding on every
    // call, and an ended run makes it inert.
    const minted = this.ledger.createToken({
      name: `run ${run.id}`,
      kind: "runner",
      scopes: ["runner"],
      workspaces: [task.workspace],
      run: run.id,
      fence: run.lease.fence,
      expiresAt: new Date(this.ledger.clock.ms() + 24 * 3_600_000).toISOString(),
    });
    this.#tokens.set(run.id, { secret: minted.secret, fence: run.lease.fence });

    if (this.runtimes.isDetached(choice)) {
      this.#event("run.started", task.id, run.id);
      await this.#executeDetached(run, task, role, session, choice, handle);
      return this.ledger.getRun(run.id) ?? run;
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

  /** Cancel a live local or detached run belonging to a task. */
  async cancelTask(taskId: TaskId): Promise<void> {
    const run = this.ledger.liveRun(taskId);
    if (!run) return;
    await this.cancelRun(run.id);
  }

  /** Cancel one run, whether it is local, detached or already ended. */
  async cancelRun(runId: RunId): Promise<Run | undefined> {
    const run = this.ledger.getRun(runId);
    if (!run) return undefined;
    if (run.state === "ended") return run;
    const live = this.#live.get(runId);
    if (live) {
      await this.runtimes.cancel(live.choice, live.handle).catch(() => {});
      return this.ledger.getRun(runId) ?? run;
    }
    const session = this.ledger.getSession(run.session);
    const task = this.ledger.getTask(run.task);
    if (session && task && this.runtimes.isDetached(session.runtime as AnyRuntimeChoice) && session.acpSessionId) {
      await this.runtimes.cancelLocator(session.runtime as AnyRuntimeChoice, session.acpSessionId, this.#context(task, run.id)).catch(() => {});
    }
    if (this.ledger.getRun(runId)?.state === "ended") return this.ledger.getRun(runId);
    this.ledger.endRun(run.id, run.lease.fence, { kind: "failed", error: "cancelled by owner", retryable: false });
    this.#lastPolled.delete(run.id);
    this.#lastDetail.delete(run.id);
    return this.ledger.getRun(runId) ?? run;
  }

  /**
   * Reconcile live runs executing on detached external backends. Survives laptop sleep
   * and server restarts: expired leases are refreshed from remote status instead of
   * spawning duplicate runs.
   */
  async reconcileDetached(now = Date.now()): Promise<void> {
    for (const run of this.ledger.allLiveRuns()) {
      if (this.#live.has(run.id)) continue;
      const session = this.ledger.getSession(run.session);
      if (!session || !session.acpSessionId) continue;
      const choice = session.runtime as AnyRuntimeChoice;
      if (!this.runtimes.isDetached(choice)) continue;
      const pollMs = (choice as DetachedRuntimeChoice).pollMs ?? 10_000;
      const last = this.#lastPolled.get(run.id) ?? 0;
      if (now - last < pollMs) continue;
      this.#lastPolled.set(run.id, now);

      const task = this.ledger.getTask(run.task);
      if (!task) continue;
      const role = this.ledger.getRole(task.role) ?? this.ledger.defaultRole();
      try {
        const result = await this.runtimes.poll(choice, session.acpSessionId, this.#context(task, run.id));
        if (result.endpoint && result.endpoint !== session.runner) {
          this.ledger.updateSession(session.ref, { runner: result.endpoint as Session["runner"] });
        }
        if (result.state === "running") {
          this.ledger.touchRun(run.id, run.lease.fence, new Date(now).toISOString(), Math.max(this.#opts.leaseMs, pollMs * 3));
          if (result.detail && this.#lastDetail.get(run.id) !== result.detail) {
            this.#lastDetail.set(run.id, result.detail);
            this.ledger.appendTranscript(session.ref, "status", result.detail);
          }
          continue;
        }
        this.#lastPolled.delete(run.id);
        this.#lastDetail.delete(run.id);
        if (result.state === "completed") {
          const raw = result.text ?? result.detail ?? "";
          if (raw) this.ledger.appendTranscript(session.ref, "output", raw);
          const reported = this.ledger.runReport(run.id);
          if (reported) {
            this.#applyDisposition(run, task, session, reportAgent(reported.disposition, reported.summary), reported.summary || raw);
            continue;
          }
          const parsed = parseDisposition(raw);
          const agent: AgentDisposition = parsed?.disposition ?? {
            kind: "done",
            summary: result.detail ?? "Remote task completed",
            result: raw || result.endpoint || session.acpSessionId,
          };
          const body = parsed?.text || agent.summary || agent.result || raw;
          this.#applyDisposition(run, task, session, agent, body);
          continue;
        }
        if (result.state === "cancelled") {
          const reason = result.error ?? result.detail ?? "remote task cancelled";
          const attention = this.#attention(task, "failure", reason, ["retry", "cancel"], "action");
          this.#finish(run, task, session, { kind: "failed", error: reason, retryable: false }, attention, reason);
          continue;
        }
        await this.#recover(run, task, role, result.error ?? result.detail ?? "remote task failed");
      } catch (error) {
        // Transient poll failure (offline laptop, brief API hiccup): keep the remote run
        // durable and retry on the next poll window without duplicating work.
        this.ledger.appendTranscript(session.ref, "poll_error", String(error));
      }
    }
  }

  /**
   * Durable parent-loop reconciliation: wake any `waiting` task whose last run ended with
   * `delegated` once its child tasks reach terminal states in SQLite.
   */
  reconcileDelegated(): void {
    for (const task of this.ledger.listTasks({ state: "waiting" }).data) {
      if (this.ledger.liveRun(task.id)) continue;
      const pendingInputs = this.ledger.listInputs(task.id).data.some((i) => i.state === "queued" || i.state === "uncertain");
      if (pendingInputs) continue;
      const lastRun = this.ledger.listRuns(task.id)[0];
      const disp = lastRun?.disposition;
      if (!disp || disp.kind !== "delegated" || !disp.children.length) continue;

      const children = disp.children.map((childId) => ({ id: childId, task: this.ledger.getTask(childId) }));
      const isDone = (c: { task?: Task }): boolean => Boolean(c.task && TERMINAL_CHILD_STATES.has(c.task.state));
      const satisfied = disp.resumeWhen === "any-done" ? children.some(isDone) : children.every(isDone);
      if (!satisfied) continue;

      const lines = children.map(({ id, task: child }) => {
        if (!child) return `- ${id}: missing`;
        const childRun = this.ledger.listRuns(id)[0];
        const summary = childRun?.disposition
          ? JSON.stringify(childRun.disposition)
          : child.state;
        return `- ${id} (${child.state}): ${child.goal} → ${summary}`;
      });
      this.ledger.addInput({
        task: task.id,
        text: `Delegated child tasks reached ${disp.resumeWhen}:\n${lines.join("\n")}`,
        delivery: "followup",
        source: { trust: "system", kind: "system" },
      });
      this.#event("task.delegated_ready", task.id);
    }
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
      if (this.#isDetachedLive(run)) continue;
      const task = this.ledger.getTask(run.task);
      if (!task) continue;
      const role = this.ledger.getRole(task.role) ?? this.ledger.defaultRole();
      await this.#recover(run, task, role, "lease expired; session activity stopped");
    }
  }

  /** Activity-based liveness. A run with no session update past `stuckAfter` is stuck. */
  async watchdog(now = Date.now()): Promise<void> {
    for (const run of this.ledger.stuckRuns(this.#opts.watchdogMs, now)) {
      if (this.#isDetachedLive(run)) continue;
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

  #isDetachedLive(run: Run): boolean {
    const session = this.ledger.getSession(run.session);
    return Boolean(session && session.acpSessionId && this.runtimes.isDetached(session.runtime as AnyRuntimeChoice));
  }

  #context(task: Task, run: RunId): OpenContext {
    const credential = this.#tokens.get(run);
    return {
      cwd: task.worktree?.path ?? this.cfg.workspaceRoot,
      env: {
        ...task.env,
        ...(credential
          ? {
            OBOT_API: this.#apiBase(),
            OBOT_MCP_TOKEN: credential.secret,
            OBOT_RUN: run,
            OBOT_FENCE: String(credential.fence),
          }
          : {}),
      },
      task: task.id,
      run,
      goal: task.goal,
    };
  }

  /** The URL a runner on this machine uses. A bind address is not dialable. */
  #apiBase(): string {
    const host = this.cfg.host === "0.0.0.0" || this.cfg.host === "::" ? "127.0.0.1" : this.cfg.host;
    return `http://${host}:${this.cfg.port}`;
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

  async #executeDetached(run: Run, task: Task, role: Role, session: Session, choice: AnyRuntimeChoice, handle: SessionHandle): Promise<void> {
    const fence = run.lease.fence;
    try {
      this.ledger.setRunState(run.id, fence, "working");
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
      const prompt = [
        brief.text,
        this.skills?.inject(this.ledger.getAgent(task.agent)!) ?? "",
        dispositionInstructions(role),
        compileDelta(inputs, this.ledger.listRuns(task.id), Date.parse(session.warmUntil ?? run.startedAt)),
        recoveryNote(redeliver),
      ].filter(Boolean).join("\n\n");

      const ctx: OpenContext = {
        ...this.#context(task, run.id),
        onActivity: () => this.ledger.touchRun(run.id, fence, undefined, this.#opts.leaseMs),
      };
      const submitted = await this.runtimes.submit(choice, handle, prompt, ctx);
      this.#transcribe(session.ref, submitted.transcript);
      this.ledger.updateSession(session.ref, {
        acpSessionId: submitted.locator,
        ...(submitted.endpoint ? { runner: submitted.endpoint as Session["runner"] } : {}),
        cursor: this.ledger.latestSeq(),
      });
      const pollMs = (choice as DetachedRuntimeChoice).pollMs ?? 10_000;
      this.ledger.touchRun(run.id, fence, undefined, Math.max(this.#opts.leaseMs, pollMs * 3));
      this.#lastPolled.set(run.id, Date.now());
      this.#event("run.submitted", task.id, run.id, submitted.locator);
    } catch (error) {
      if (this.#closing) return;
      await this.#recover(run, task, role, `detached submit failed: ${String(error)}`);
    }
  }

  #applyDisposition(run: Run, task: Task, session: Session, agent: AgentDisposition, bodyText: string): void {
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

    this.#finish(run, task, session, disposition, attention, bodyText || agent.summary || agent.result || agent.question || agent.error || agent.reason || "");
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
        this.skills?.inject(this.ledger.getAgent(task.agent)!) ?? "",
        dispositionInstructions(role),
        compileDelta(inputs, this.ledger.listRuns(task.id), Date.parse(session.warmUntil ?? run.startedAt)),
        recoveryNote(redeliver),
      ].filter(Boolean).join("\n\n");

      let turn = await this.runtimes.prompt(choice, handle, prompt, ctx);
      this.budget?.charge(task.workspace, prompt, { text: turn.text, ms: 0 });
      this.#transcribe(session.ref, turn.transcript);
      this.#persistLocator(session, handle);
      // A report tool call is authoritative: the agent already said how the
      // run ended, so the text does not need a JSON block.
      const reported = this.ledger.runReport(run.id);
      if (reported) {
        this.#applyDisposition(run, task, session, reportAgent(reported.disposition, reported.summary), reported.summary || turn.text);
        return;
      }
      let parsed = parseDisposition(turn.text);
      if (!parsed) {
        turn = await this.runtimes.prompt(choice, handle, correctivePrompt(), ctx);
        this.budget?.charge(task.workspace, correctivePrompt(), { text: turn.text, ms: 0 });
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
      this.#applyDisposition(run, task, session, agent, parsed.text || agent.summary || agent.result || agent.question || agent.error || agent.reason || "");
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
    this.#tokens.delete(run.id);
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
      const cause = causeFromEnv(task.env);
      const cards = [
        ...(attention
          ? [{ kind: "approval" as const, attention: attention.id, question: attention.question, options: attention.options ?? [] }]
          : [{ kind: "markdown" as const, text: body }]),
        ...(cause ? [causeCard(cause)] : []),
      ];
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
      const cause = causeFromEnv(task.env);
      this.ledger.appendFeedItem({
        workspace: task.workspace, agent: task.agent, task: task.id, kind: "failed",
        text: why.slice(0, 400),
        cards: [
          { kind: "approval", attention: attention.id, question: attention.question, options: attention.options ?? [] },
          ...(cause ? [causeCard(cause)] : []),
        ],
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

/** Turn a reported disposition into the agent shape the host knows how to apply. */
function reportAgent(disposition: Disposition, summary: string): AgentDisposition {
  switch (disposition.kind) {
    case "done": return { kind: "done", summary: disposition.summary || summary, result: disposition.result };
    case "quiet": return { kind: "quiet", reason: disposition.reason };
    case "waiting": return { kind: "waiting", on: disposition.on, until: disposition.until };
    case "blocked": return { kind: "blocked", question: summary };
    case "in_review": return { kind: "in_review", reviewer: disposition.reviewer, artifact: disposition.artifact };
    case "delegated": return { kind: "delegated", children: disposition.children, resumeWhen: disposition.resumeWhen };
    case "handoff": return { kind: "handoff", checkpoint: disposition.checkpoint, reason: disposition.reason };
    case "failed": return { kind: "failed", error: disposition.error, retryable: disposition.retryable };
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
