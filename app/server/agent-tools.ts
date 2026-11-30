import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  Action, ActionClass, Agent, Attention, Card, Checkpoint, CompletionContract, Delivery, DeliveryId, Disposition,
  Entry, EntryId, Input, InputId, NoteId, RecallHit, Role, Run, Scope, Task, TaskId, ThreadKey, Token, Trigger,
  TriggerId,
} from "../../contract/index.ts";
import type { Ledger } from "./ledger.ts";
import type { MemoryService } from "./memory.ts";
import { newId } from "./ledger.ts";

/**
 * The 17 agent tools from `contract/generated/agent-tools.json`.
 *
 * A runner token is bound to one (run, fence). Every call re-checks that binding
 * against the live run, so a token from an ended or superseded run is inert:
 * the only error is `fence_stale`. The core stays generic; there is no
 * integration kind here, only ledger transitions and durable records.
 */
export interface AgentCall {
  run: Run;
  task: Task;
  agent: Agent;
  fence: number;
}

export interface AgentToolDeps {
  ledger: Ledger;
  memory: MemoryService;
  /** The brokered side effect. Injected so the tool surface has no authority code. */
  act: (input: {
    idempotencyKey: string;
    run: Run["id"];
    fence: number;
    task: TaskId;
    agent: Agent["id"];
    class: ActionClass;
    target: string;
    payload: unknown;
  }) => Promise<Action>;
  /** Start a task the agent just spawned. */
  start?: (task: Task) => unknown;
}

export type AgentToolResult = { value: unknown; error?: undefined } | { value?: undefined; error: string };

const KINDS = new Set(["done", "quiet", "waiting", "blocked", "in_review", "delegated", "handoff", "failed"]);
const INPUT_DELIVERY = new Set<Input["delivery"]>(["steer", "followup", "interrupt", "collect"]);
const PURPOSES = new Set<Delivery["purpose"]>(["ack", "result", "attention", "answer"]);
const URGENCY = new Set(["info", "action", "urgent"]);
const MAX_PAGE = 4_000;

class ToolError extends Error {}

function fail(message: string): never {
  throw new ToolError(message);
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max = 100_000): string {
  if (typeof value !== "string" || !value.trim()) fail(`${field} must be a non-empty string`);
  if (value.length > max) fail(`${field} is longer than ${max} characters`);
  return value.trim();
}

function optionalText(value: unknown, field: string, max = 100_000): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return text(value, field, max);
}

function strings(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    fail(`${field} must be an array of non-empty strings`);
  }
  return value.map((entry) => entry.trim());
}

function instant(value: unknown, field: string): string {
  const at = text(value, field, 64);
  if (!Number.isFinite(Date.parse(at))) fail(`${field} must be an ISO instant`);
  return at;
}

/** Follow the binding. A token with no run is not an agent token. */
export function resolveAgentCall(ledger: Ledger, tokenId: Token["id"]): { call: AgentCall } | { error: string } {
  const binding = ledger.agentBinding(tokenId);
  if (!binding) return { error: "this token is not bound to a run" };
  const run = ledger.getRun(binding.run);
  if (!run || run.state === "ended" || run.lease.fence !== binding.fence) return { error: "fence_stale" };
  if (Date.parse(run.lease.expiresAt) <= ledger.clock.ms()) return { error: "fence_stale" };
  const task = ledger.getTask(run.task);
  const agent = task ? ledger.getAgent(task.agent) : undefined;
  if (!task || !agent) return { error: "fence_stale" };
  return { call: { run, task, agent, fence: binding.fence } };
}

/** The generated schemas are the only tool list; no hand-written copy. */
let cached: Array<{ name: string; description?: string; inputSchema: unknown }> | undefined;
export function agentToolSchemas(): Array<{ name: string; description?: string; inputSchema: unknown }> {
  if (cached) return cached;
  try {
    const file = join(import.meta.dir, "../../contract/generated/agent-tools.json");
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown }> };
    cached = (parsed.tools ?? []).flatMap((tool) =>
      typeof tool.name === "string" && tool.inputSchema
        ? [{ name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}), inputSchema: tool.inputSchema }]
        : [],
    );
  } catch {
    cached = [];
  }
  return cached;
}

function contractFailures(ledger: Ledger, task: Task): string[] {
  return task.contracts.filter((contract) => !verified(ledger, task, contract)).map((contract) => contract.kind);
}

function verified(ledger: Ledger, task: Task, contract: CompletionContract): boolean {
  if (contract.kind === "owner-ack") {
    return ledger.listAttention({ workspace: task.workspace, state: "answered" }).data
      .some((item) => item.task === task.id);
  }
  return ledger.observationsFor(task.id).some((entry) =>
    String((entry.body as { text?: string } | undefined)?.text ?? "")
      .toLowerCase().replace(/\s+/g, "-").includes(contract.kind),
  );
}

function tasksOwned(ledger: Ledger, call: AgentCall, id: TaskId): Task | undefined {
  const target = ledger.getTask(id);
  if (!target || target.workspace !== call.task.workspace) return undefined;
  return target.parent === call.task.id ? target : undefined;
}

async function callTool(name: string, args: Record<string, unknown>, call: AgentCall, deps: AgentToolDeps): Promise<AgentToolResult> {
  const { ledger, memory } = deps;
  switch (name) {
    case "report": {
      const disposition = args.disposition;
      if (!disposition || typeof disposition !== "object" || Array.isArray(disposition)) fail("disposition must be an object");
      const kind = (disposition as { kind?: unknown }).kind;
      if (typeof kind !== "string" || !KINDS.has(kind)) fail("disposition.kind is not a known disposition");
      const summary = optionalText(args.summary, "summary", 4_000) ?? kind;
      const failures = kind === "done" ? contractFailures(ledger, call.task) : [];
      ledger.reportRun(call.run.id, call.fence, disposition as Disposition, summary);
      return { value: { accepted: true, ...(failures.length ? { contractFailures: failures } : {}) } };
    }

    case "checkpoint": {
      const input = object(args, "checkpoint");
      const assert = input.assert && typeof input.assert === "object" && !Array.isArray(input.assert)
        ? input.assert as Checkpoint["artifacts"]
        : undefined;
      const checkpoint: Checkpoint = {
        goal: optionalText(input.goal, "goal", 2_000) ?? call.task.goal,
        plan: Array.isArray(input.plan) ? input.plan as Checkpoint["plan"] : [],
        decisions: Array.isArray(input.decisions) ? input.decisions as Checkpoint["decisions"] : [],
        deadEnds: strings(input.deadEnds, "deadEnds") ?? [],
        openQuestions: strings(input.openQuestions, "openQuestions") ?? [],
        next: optionalText(input.next, "next", 2_000) ?? "",
        artifacts: assert ?? {},
        verification: [],
      };
      const observations = ledger.observationsFor(call.task.id).map((entry) =>
        String((entry.body as { text?: string } | undefined)?.text ?? "").toLowerCase(),
      );
      checkpoint.verification = Object.entries(assert ?? {}).flatMap(([claim, value]) => {
        if (value === undefined) return [];
        const needle = String(value).toLowerCase();
        return [{
          claim: `${claim}=${String(value)}`,
          result: observations.some((seen) => seen.includes(needle)) ? "confirmed" : "unverifiable",
        }];
      }) as Checkpoint["verification"];
      const entry = ledger.appendLedgerEntry({
        workspace: call.task.workspace,
        kind: "checkpoint",
        actor: call.agent.id,
        text: JSON.stringify(checkpoint),
        scope: { kind: "task", task: call.task.id },
      });
      ledger.updateTask(call.task.id, { checkpoint: entry.id });
      return { value: { entry: entry.id, verification: checkpoint.verification } };
    }

    case "propose_memory": {
      const path = text(args.path, "path", 200);
      const proposed = text(args.text, "text", 8_000);
      const scope = args.scope === undefined
        ? { kind: "task", task: call.task.id } as Scope
        : object(args.scope, "scope") as unknown as Scope;
      const why = text(args.why, "why", 2_000);
      const cites = strings(args.cites, "cites") ?? [];
      const entry = ledger.appendLedgerEntry({
        workspace: call.task.workspace,
        kind: "memory_proposal",
        actor: call.agent.id,
        text: `PROPOSE ${path}\n${proposed}\nWHY ${why}`,
        scope,
        ...(cites.length ? { refs: cites as EntryId[] } : {}),
      });
      return { value: { entry: entry.id } };
    }

    case "recall": {
      const query = text(args.query, "query", 2_000);
      const limit = Math.max(1, Math.min(50, Number(args.limit ?? 12) || 12));
      const wanted = strings(args.kinds, "kinds");
      const hits: RecallHit[] = memory.recall(call.task.workspace, query, { limit })
        .filter((hit) => !wanted || wanted.includes(hit.kind));
      return { value: hits };
    }

    case "open": {
      const id = text(args.id, "id", 100);
      const page = Math.max(0, Math.floor(Number(args.page ?? 0) || 0));
      const entry = ledger.entryById(id);
      if (entry) {
        const full = String((entry.body as { text?: string } | undefined)?.text ?? "");
        const offset = page * MAX_PAGE;
        const chunk = full.slice(offset, offset + MAX_PAGE);
        const nextPage = offset + MAX_PAGE < full.length ? page + 1 : undefined;
        return { value: { text: chunk, refs: entry.refs, ...(nextPage !== undefined ? { nextPage } : {}) } };
      }
      const note = ledger.note(id as NoteId);
      if (note) {
        const offset = page * MAX_PAGE;
        const chunk = note.text.slice(offset, offset + MAX_PAGE);
        const nextPage = offset + MAX_PAGE < note.text.length ? page + 1 : undefined;
        return { value: { text: chunk, refs: note.cites, ...(nextPage !== undefined ? { nextPage } : {}) } };
      }
      return { error: "not_found: no entry, note or brief has that id" };
    }

    case "spawn_task": {
      const agentId = text(args.agent, "agent", 100) as Agent["id"];
      const roleId = text(args.role, "role", 100) as Role["id"];
      const goal = text(args.goal, "goal", 8_000);
      const scope = text(args.scope, "scope", 500);
      const agent = ledger.getAgent(agentId);
      if (!agent || agent.workspace !== call.task.workspace) fail("agent must be in this workspace");
      const role = ledger.getRole(roleId);
      if (!role) fail("unknown role");
      const visibility = args.visibility === "silent" ? "silent" : "normal";
      const worktree = args.worktree && typeof args.worktree === "object" && !Array.isArray(args.worktree)
        ? { ...args.worktree as { repo: string; branch: string; base: string }, runner: "local" as const }
        : undefined;
      const task = ledger.createTask({
        workspace: call.task.workspace,
        agent: agent.id,
        role: role.id,
        goal,
        parent: call.task.id,
        priority: "normal",
        visibility,
        ...(worktree ? { worktree } : {}),
        mandate: {
          strength: call.task.mandate.strength,
          scope,
          grantedBy: call.task.mandate.grantedBy,
          policyVersion: call.task.mandate.policyVersion,
        },
        createdBy: { trust: "agent" },
      });
      await deps.start?.(task);
      return { value: { task: task.id } };
    }

    case "get_tasks": {
      const ids = strings(args.ids, "ids");
      const parent = optionalText(args.parent, "parent", 100) as TaskId | undefined;
      const states = strings(args.states, "states");
      const tasks = ledger.listTasks({ parent: parent ?? call.task.id, workspace: call.task.workspace }).data
        .filter((task) => !ids || ids.includes(task.id))
        .filter((task) => !states || states.includes(task.state));
      return {
        value: tasks.map((task) => {
          const disposition = ledger.listRuns(task.id)[0]?.disposition;
          return {
            id: task.id, agent: task.agent, role: task.role, goal: task.goal, state: task.state,
            ...(disposition ? { lastDisposition: disposition } : {}),
          };
        }),
      };
    }

    case "send_input": {
      const task = tasksOwned(ledger, call, text(args.task, "task", 100) as TaskId);
      if (!task) fail("task must be a child this task owns");
      const delivery = String(args.delivery ?? "followup") as Input["delivery"];
      if (!INPUT_DELIVERY.has(delivery)) fail("delivery must be steer, followup, interrupt or collect");
      const input = ledger.addInput({
        id: optionalText(args.id, "id", 100) as InputId | undefined,
        task: task.id,
        text: text(args.text, "text", 8_000),
        delivery,
        source: { trust: "agent", kind: "agent" },
      });
      return { value: { input: input.id } };
    }

    case "subscribe": {
      const thread = text(args.thread, "thread", 300) as ThreadKey;
      ledger.addTaskSubscription(call.task.id, thread);
      return { value: { subscribed: true } };
    }

    case "unsubscribe": {
      const thread = text(args.thread, "thread", 300) as ThreadKey;
      ledger.removeTaskSubscription(call.task.id, thread);
      return { value: { unsubscribed: true } };
    }

    case "handback": {
      const entry = ledger.entryById(text(args.entry, "entry", 100));
      if (!entry || entry.workspace !== call.task.workspace) fail("entry must be in this workspace");
      const reason = text(args.reason, "reason", 2_000);
      ledger.appendLedgerEntry({
        workspace: call.task.workspace,
        kind: "handback",
        actor: call.agent.id,
        text: `HANDED BACK ${entry.id}: ${reason}`,
        scope: { kind: "task", task: call.task.id },
        refs: [entry.id],
      });
      return { value: { accepted: true } };
    }

    case "schedule_check": {
      const trigger: Trigger = {
        id: newId("trg") as TriggerId,
        workspace: call.task.workspace,
        kind: "check",
        enabled: true,
        task: call.task.id,
        at: instant(args.at, "at"),
        reason: text(args.reason, "reason", 2_000),
        ...(strings(args.wakeOn, "wakeOn") ? { wakeOn: strings(args.wakeOn, "wakeOn") as ThreadKey[] } : {}),
      };
      ledger.putTrigger(trigger);
      return { value: { trigger: trigger.id } };
    }

    case "create_intent": {
      const keywords = strings(args.keywords, "keywords");
      if (!keywords?.length) fail("keywords must name at least one word");
      const expires = args.expires === undefined
        ? new Date(ledger.clock.ms() + 30 * 86_400_000).toISOString()
        : instant(args.expires, "expires");
      if (Date.parse(expires) <= ledger.clock.ms()) fail("expires must be in the future");
      const trigger: Trigger = {
        id: newId("trg") as TriggerId,
        workspace: call.task.workspace,
        kind: "intent",
        enabled: true,
        match: { keywords },
        remind: text(args.remind, "remind", 2_000),
        fireBudget: Math.max(1, Math.min(100, Number(args.fireBudget ?? 3) || 3)),
        cooldown: "1h",
        expires,
        fired: 0,
      };
      ledger.putTrigger(trigger);
      return { value: { trigger: trigger.id } };
    }

    case "ask": {
      const urgency = String(args.urgency ?? "action");
      if (!URGENCY.has(urgency)) fail("urgency must be info, action or urgent");
      const options = strings(args.options, "options");
      const attention: Attention = ledger.createAttention({
        workspace: call.task.workspace,
        task: call.task.id,
        kind: "question",
        question: text(args.question, "question", 4_000),
        ...(options ? { options } : {}),
        urgency: urgency as Attention["urgency"],
      });
      return { value: { attention: attention.id } };
    }

    case "say": {
      const coordinator = ledger.getWorkspace(call.task.workspace)?.coordinator;
      if (call.task.agent !== coordinator && !call.task.followed) {
        fail("only the coordinator or a followed task may say something in the feed");
      }
      const body = text(args.text, "text", 4_000);
      if (body.split(/\s+/).length > 100) fail("say takes at most 100 words");
      const urgency = String(args.urgency ?? "info");
      if (!URGENCY.has(urgency)) fail("urgency must be info, action or urgent");
      const cards = Array.isArray(args.cards) ? args.cards as Card[] : [];
      const entry = ledger.appendLedgerEntry({
        workspace: call.task.workspace,
        kind: "chat.agent",
        actor: call.agent.id,
        text: body,
        cards,
        scope: { kind: "task", task: call.task.id },
      });
      ledger.appendFeedItem({
        workspace: call.task.workspace,
        agent: call.agent.id,
        task: call.task.id,
        kind: "said",
        text: body.slice(0, 400),
        cards,
        urgency: urgency as "info" | "action" | "urgent",
        entry: entry.id,
      });
      return { value: { entry: entry.id } };
    }

    case "reply": {
      const thread = text(args.thread, "thread", 300);
      const purpose = String(args.purpose);
      if (!PURPOSES.has(purpose as Delivery["purpose"])) fail("purpose must be ack, result, attention or answer");
      const id = text(args.id, "id", 200);
      const existing = ledger.listReplies({ task: call.task.id }).find((reply) => reply.ref === id);
      if (existing) return { value: { delivery: existing.id } };
      const [plugin, ...rest] = thread.split(":");
      const delivery = ledger.enqueueReply({
        task: call.task.id,
        plugin: plugin || "webhook",
        address: rest.join(":") || thread,
        thread,
        purpose: purpose as Delivery["purpose"],
        text: text(args.text, "text", 8_000),
        ref: id,
      });
      return { value: { delivery: delivery.id } };
    }

    case "act": {
      const idempotencyKey = text(args.idempotencyKey, "idempotencyKey", 200);
      const target = text(args.target, "target", 2_000);
      const action = await deps.act({
        idempotencyKey,
        run: call.run.id,
        fence: call.fence,
        task: call.task.id,
        agent: call.agent.id,
        class: text(args.class, "class", 100) as ActionClass,
        target,
        payload: args.payload,
      });
      const state = action.state === "done" || action.state === "denied" || action.state === "pending-approval"
        ? action.state
        : "unknown";
      return {
        value: {
          action: action.id,
          state,
          ...(action.result?.ref ? { ref: action.result.ref } : {}),
          ...(action.result?.error ? { reason: action.result.error } : {}),
        },
      };
    }

    default:
      return { error: `unknown tool ${name}` };
  }
}

/** Dispatch one call. Tool errors become text results, never thrown HTTP failures. */
export async function callAgentTool(
  name: string,
  args: Record<string, unknown>,
  call: AgentCall,
  deps: AgentToolDeps,
): Promise<AgentToolResult> {
  if (!agentToolSchemas().some((tool) => tool.name === name)) return { error: `unknown tool ${name}` };
  try {
    return await callTool(name, args, call, deps);
  } catch (error) {
    if (error instanceof ToolError) return { error: error.message };
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("fence_stale") || message.includes("run_already_ended")) return { error: "fence_stale" };
    return { error: message.slice(0, 300) };
  }
}
