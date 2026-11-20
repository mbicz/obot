import type { Action, ActionClass, AgentId, Attention, AttentionId, EntryId, Grant, RunId, TaskId } from "../../contract/index.ts";
import { Ledger, newId } from "./ledger.ts";
import type { Config } from "./config.ts";

export interface ActionRequest {
  idempotencyKey: string;
  run: RunId;
  fence: number;
  task: TaskId;
  agent: AgentId;
  class: ActionClass;
  target: string;
  payload: unknown;
}

export interface Authorization {
  decision: "allow" | "attention" | "deny";
  reason: string;
  grant?: Grant;
  strength?: "explicit" | "inferred";
}

export interface ExecutionResult {
  ref?: string;
  url?: string;
  error?: string;
  unknown?: boolean;
}

export interface ActionExecutor {
  execute(action: Action): Promise<ExecutionResult>;
}

/** Real argv-only executor. It never fabricates success; a non-zero exit is a failure. */
export class LocalCommandExecutor implements ActionExecutor {
  constructor(private readonly command: string[], private readonly timeoutMs = 60_000) {}

  async execute(action: Action): Promise<ExecutionResult> {
    const proc = Bun.spawn(this.command, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin?.write(JSON.stringify({ action: action.id, class: action.class, target: action.target, payload: action.payload }));
    proc.stdin?.end();
    const timer = setTimeout(() => proc.kill(), this.timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (code !== 0) return { error: stderr.slice(0, 500) || `exit ${code}` };
    return { ref: stdout.trim().slice(0, 500) };
  }
}

/**
 * Minimal real authority. Grants and role policy decide; unknown outcomes become Attention
 * and are never retried automatically (AUT-3, AUT-4). No executor configured means the
 * action is recorded as `unknown`, never as a fake success.
 */
export class AuthorityBroker {
  constructor(
    private readonly ledger: Ledger,
    private readonly cfg: Config,
    private readonly executor?: ActionExecutor,
  ) {}

  authorize(request: Omit<ActionRequest, "idempotencyKey" | "payload">): Authorization {
    const task = this.ledger.getTask(request.task);
    if (!task) return { decision: "deny", reason: "unknown task" };
    if (task.agent !== request.agent) return { decision: "deny", reason: "agent does not own task" };
    const role = this.ledger.getRole(task.role) ?? this.ledger.defaultRole();
    const may = role.may[request.class];
    if (may === "attention") return { decision: "attention", reason: `role requires owner attention for ${request.class}` };
    if (task.tainted && ["post", "push", "open_pr", "merge", "deploy", "email", "purchase", "spend"].includes(request.class)) {
      const grants = this.ledger.listGrants(request.agent).data.filter((g) => g.class === request.class && matches(g.target, request.target));
      if (!grants.some((g) => g.allowTainted)) return { decision: "attention", reason: "tainted run loses auto-allow for egress" };
    }
    const grant = this.ledger.listGrants(request.agent).data.find((g) => this.#grantActive(g, task.id, request.run) && g.class === request.class && matches(g.target, request.target));
    if (grant) return { decision: "allow", reason: `grant ${grant.id}`, grant, strength: task.mandate.strength };
    if (may === "inferred" && task.mandate.strength === "explicit") {
      return { decision: "allow", reason: "explicit mandate covers inferred action", strength: "explicit" };
    }
    if (may === "explicit" && task.mandate.strength === "explicit" && request.class === "read") {
      return { decision: "allow", reason: "explicit mandate read", strength: "explicit" };
    }
    return { decision: "attention", reason: `no grant for ${request.class} on ${request.target}` };
  }

  #grantActive(grant: Grant, task: TaskId, run: RunId): boolean {
    if (grant.revokedAt) return false;
    switch (grant.scope.kind) {
      case "once": return !grant.scope.consumedBy;
      case "task": return grant.scope.task === task;
      case "session": return this.ledger.getRun(run)?.session === grant.scope.session;
      case "until": return Date.parse(grant.scope.at) > Date.now();
      case "perpetual": return true;
    }
  }

  async act(request: ActionRequest): Promise<Action> {
    const existing = this.ledger.actionByIdempotencyKey(request.idempotencyKey);
    if (existing) return existing;

    const run = this.ledger.getRun(request.run);
    if (!run) throw new Error("unknown run");
    if (run.lease.fence !== request.fence) throw new Error("fence_stale");
    if (run.state === "ended") throw new Error("run_ended");

    const auth = this.authorize(request);
    if (auth.decision === "deny") {
      return this.ledger.createAction({
        idempotencyKey: request.idempotencyKey, run: request.run, task: request.task, agent: request.agent,
        class: request.class, target: request.target, payload: request.payload,
        authorization: { by: "mandate" },
        state: "denied", result: { error: auth.reason },
      });
    }
    if (auth.decision === "attention") {
      const attention = this.ledger.createAttention({
        workspace: this.ledger.getTask(request.task)!.workspace,
        task: request.task,
        kind: "permission",
        question: `Approve ${request.class} on ${request.target}? ${auth.reason}`,
        options: ["approve", "reject"],
        urgency: "action",
      });
      return this.ledger.createAction({
        idempotencyKey: request.idempotencyKey, run: request.run, task: request.task, agent: request.agent,
        class: request.class, target: request.target, payload: request.payload,
        authorization: { by: "owner" }, state: "pending-approval", attention: attention.id,
      });
    }

    const authorization: Action["authorization"] = auth.grant
      ? { by: "grant", grant: auth.grant.id, strength: auth.strength }
      : { by: "mandate", strength: auth.strength };

    if (!this.executor) {
      const attention = this.ledger.createAttention({
        workspace: this.ledger.getTask(request.task)!.workspace,
        task: request.task,
        kind: "action-unknown",
        question: `No executor is configured for ${request.class} on ${request.target}. The outcome is unknown; do not retry automatically.`,
        options: ["acknowledge"],
        urgency: "action",
      });
      const action = this.ledger.createAction({
        idempotencyKey: request.idempotencyKey, run: request.run, task: request.task, agent: request.agent,
        class: request.class, target: request.target, payload: request.payload,
        authorization, state: "unknown", attention: attention.id,
      });
      this.consumeOnce(auth.grant, action.id);
      return action;
    }

    const pending = this.ledger.createAction({
      idempotencyKey: request.idempotencyKey, run: request.run, task: request.task, agent: request.agent,
      class: request.class, target: request.target, payload: request.payload,
      authorization, state: "executing",
    });
    try {
      const result = await this.executor.execute(pending);
      if (result.unknown) {
        const attention = this.ledger.createAttention({
          workspace: this.ledger.getTask(request.task)!.workspace,
          task: request.task,
          kind: "action-unknown",
          question: `Outcome unknown for ${request.class} on ${request.target}: ${result.error ?? "no confirmation"}. Do not retry automatically.`,
          options: ["acknowledge"], urgency: "action",
        });
        const unknown = this.ledger.updateAction(pending.id, { state: "unknown", result, attention: attention.id })!;
        this.consumeOnce(auth.grant, unknown.id);
        return unknown;
      }
      const done = this.ledger.updateAction(pending.id, { state: result.error ? "failed" : "done", result })!;
      this.consumeOnce(auth.grant, done.id);
      return done;
    } catch (error) {
      const attention = this.ledger.createAttention({
        workspace: this.ledger.getTask(request.task)!.workspace,
        task: request.task,
        kind: "action-unknown",
        question: `Executor failed for ${request.class} on ${request.target}: ${String(error)}. Outcome unknown.`,
        options: ["acknowledge"], urgency: "action",
      });
      return this.ledger.updateAction(pending.id, { state: "unknown", result: { error: String(error) }, attention: attention.id })!;
    }
  }

  private consumeOnce(grant: Grant | undefined, action: Action["id"]): void {
    if (grant?.scope.kind !== "once") return;
    this.ledger.db.query("UPDATE grants SET scope = ? WHERE id = ?").run(JSON.stringify({ kind: "once", consumedBy: action }), grant.id);
  }

  /** Owner approval of a pending action executes it once, idempotently. */
  async approve(actionId: Action["id"]): Promise<Action | undefined> {
    const action = this.ledger.getAction(actionId);
    if (!action || action.state !== "pending-approval") return action;
    const authorization: Action["authorization"] = { by: "owner" };
    const pending = this.ledger.updateAction(actionId, { state: "executing" })!;
    this.ledger.db.query("UPDATE actions SET authorization = ? WHERE id = ?").run(JSON.stringify(authorization), actionId);
    if (!this.executor) {
      const attention = this.ledger.createAttention({
        workspace: this.ledger.getTask(action.task)!.workspace,
        task: action.task,
        kind: "action-unknown",
        question: `Owner approved ${action.class} on ${action.target}, but no executor is configured. The outcome is unknown.`,
        options: ["acknowledge"], urgency: "action",
      });
      return this.ledger.updateAction(pending.id, { state: "unknown", attention: attention.id });
    }
    try {
      const result = await this.executor.execute(pending);
      return this.ledger.updateAction(pending.id, { state: result.error ? "failed" : "done", result });
    } catch (error) {
      const attention = this.ledger.createAttention({
        workspace: this.ledger.getTask(action.task)!.workspace,
        task: action.task,
        kind: "action-unknown",
        question: `Approved action failed with an unknown outcome: ${String(error)}`,
        options: ["acknowledge"], urgency: "action",
      });
      return this.ledger.updateAction(pending.id, { state: "unknown", result: { error: String(error) }, attention: attention.id });
    }
  }
}

function matches(pattern: string, target: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return target.startsWith(pattern.slice(0, -1));
  return pattern === target;
}
