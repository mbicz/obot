import { Database } from "bun:sqlite";
import { Cron } from "croner";
import { AcpRunner } from "./acp-runner";

/**
 * Outer loop: keeps many inner loops (ACP sessions) going.
 *
 * - Bots own identity (soul), runtime command, optional schedule, and memory.
 * - A loop is one inner loop: a scheduled ambient `run` (one turn) or a long `session`
 *   (a coding task that lives until it reports done).
 * - Memory lives here, never in the session. Each fresh or rebuilt session gets a
 *   reference packet: soul + `[mN]` memory records + `[LN]` owned-loop states.
 * - Recovery: a dead process is retried with backoff; the session is resumed with
 *   `session/load` when the agent supports it, otherwise rebuilt from the packet and
 *   the last report. Undelivered steering is redelivered (at-least-once).
 * - Idle loops hold no process; a steer reopens them.
 *
 * In the spike, agents talk back with text directives (REMEMBER / REPORT / SPAWN). The
 * product replaces these with MCP tools passed in `session/new`.
 */

export interface BotSpec {
  id: string;
  soul: string;
  command: string[];
  cwd: string;
  env?: Record<string, string>;
  /** 5-field cron; a due slot creates one `run` loop (missed slots collapse: runOnce). */
  schedule?: string;
  timezone?: string;
  /** Prompt for scheduled runs. */
  task?: string;
}

export type LoopState = "pending" | "running" | "idle" | "recovering" | "failed" | "done";

export interface LoopRow {
  id: number;
  bot_id: string;
  parent_bot: string | null;
  kind: "run" | "session";
  goal: string;
  state: LoopState;
  session_id: string | null;
  attempts: number;
  next_attempt_at: number;
  last_report: string | null;
  /** The request of the turn in flight; cleared when the turn completes. */
  inflight: string | null;
}

export interface LoopEvent {
  loop: number;
  kind: "opened" | "turn_started" | "active" | "turn_ended" | "exited" | "recovering" | "failed" | "done";
  detail?: string;
}

export interface SupervisorOptions {
  maxAttempts?: number;
  backoffMs?: (attempt: number) => number;
  essentialBytes?: number;
  onEvent?: (e: LoopEvent) => void;
}

type OpenMode = "fresh" | "resume" | "rebuild";

interface Live {
  runner: AcpRunner;
  busy: Promise<void> | null;
  /** How the session was opened; consumed by the first turn to pick its prompt. */
  mode: OpenMode | null;
  /** The agent sent at least one update this turn (emits `active` once per turn). */
  active: boolean;
}

const SCHEMA = `
create table if not exists bot (
  id text primary key, spec text not null, created_at integer not null, last_slot integer
);
create table if not exists loop (
  id integer primary key, bot_id text not null, parent_bot text, kind text not null,
  goal text not null, state text not null, session_id text, attempts integer not null default 0,
  next_attempt_at integer not null default 0, last_report text, last_activity_at integer, inflight text
);
create table if not exists memory (
  id integer primary key, bot_id text not null, kind text not null, text text not null,
  from_loop integer, created_at integer not null
);
create table if not exists inbox (
  id integer primary key, loop_id integer not null, text text not null, delivered integer not null default 0
);
create table if not exists event (
  id integer primary key, loop_id integer, kind text not null, detail text, at integer not null
);`;

export class Supervisor {
  readonly db: Database;
  readonly #live = new Map<number, Live>();
  /** Set by close(): turns that end because we stopped them leave their loop row untouched. */
  #closing = false;
  readonly #opts: Required<Omit<SupervisorOptions, "onEvent">> & Pick<SupervisorOptions, "onEvent">;

  constructor(path: string, opts: SupervisorOptions = {}) {
    this.db = new Database(path);
    this.db.exec("pragma journal_mode = wal;");
    this.db.exec(SCHEMA);
    this.#opts = {
      maxAttempts: opts.maxAttempts ?? 3,
      backoffMs: opts.backoffMs ?? ((n) => Math.min(60_000, 1_000 * 2 ** n)),
      essentialBytes: opts.essentialBytes ?? 8 * 1024,
      onEvent: opts.onEvent,
    };
  }

  upsertBot(spec: BotSpec, now = Date.now()): void {
    this.db
      .query("insert into bot (id, spec, created_at) values (?1, ?2, ?3) on conflict(id) do update set spec = ?2")
      .run(spec.id, JSON.stringify(spec), now);
  }

  startLoop(botId: string, goal: string, kind: LoopRow["kind"] = "session", parentBot: string | null = null): number {
    const row = this.db
      .query("insert into loop (bot_id, parent_bot, kind, goal, state) values (?, ?, ?, ?, 'pending') returning id")
      .get(botId, parentBot, kind, goal) as { id: number };
    return row.id;
  }

  /** Queue a message for a loop. Delivered on its next turn; redelivered if that turn dies. */
  steer(loopId: number, text: string): void {
    this.db.query("insert into inbox (loop_id, text) values (?, ?)").run(loopId, text);
  }

  loop(id: number): LoopRow {
    return this.db.query("select * from loop where id = ?").get(id) as LoopRow;
  }

  memory(botId: string): Array<{ id: number; kind: string; text: string }> {
    return this.db.query("select id, kind, text from memory where bot_id = ? order by id").all(botId) as Array<{
      id: number;
      kind: string;
      text: string;
    }>;
  }

  loopsOf(botId: string): LoopRow[] {
    return this.db.query("select * from loop where bot_id = ? order by id").all(botId) as LoopRow[];
  }

  /** Test seam: the live runner of a loop, if its process is up. */
  runner(loopId: number): AcpRunner | undefined {
    return this.#live.get(loopId)?.runner;
  }

  /** One reconcile pass: fire due schedules, then bring every loop toward its desired state. */
  async tick(now = Date.now()): Promise<void> {
    this.#fireSchedules(now);
    const loops = this.db
      .query("select * from loop where state not in ('done', 'failed') order by id")
      .all() as LoopRow[];
    for (const loop of loops) {
      const live = this.#live.get(loop.id);
      if (live?.busy) continue;
      const pending = this.#pendingInbox(loop.id).length > 0;
      if (loop.state === "idle" && !pending) continue;
      if (!live && loop.next_attempt_at > now) continue;
      const opened = live ?? (await this.#open(loop));
      if (!opened) continue;
      opened.busy = this.#turn(this.loop(loop.id), opened).finally(() => {
        opened.busy = null;
      });
    }
  }

  /** Wait until no turn is in flight. */
  async drain(): Promise<void> {
    for (;;) {
      const busy = [...this.#live.values()].map((l) => l.busy).filter((b): b is Promise<void> => b !== null);
      if (busy.length === 0) return;
      await Promise.all(busy);
    }
  }

  /**
   * Stop the supervisor. Running loops stay `running` in the store, so the next
   * supervisor on this database recovers them, which is the same path as a crash.
   */
  async close(): Promise<void> {
    this.#closing = true;
    for (const live of this.#live.values()) await live.runner.close();
    await this.drain();
    this.#live.clear();
    this.db.close();
  }

  #bot(id: string): BotSpec {
    const row = this.db.query("select spec from bot where id = ?").get(id) as { spec: string } | null;
    if (!row) throw new Error(`unknown bot ${id}`);
    return JSON.parse(row.spec) as BotSpec;
  }

  #event(loop: number, kind: LoopEvent["kind"], detail?: string): void {
    this.db.query("insert into event (loop_id, kind, detail, at) values (?, ?, ?, ?)").run(loop, kind, detail ?? null, Date.now());
    this.#opts.onEvent?.({ loop, kind, detail });
  }

  #fireSchedules(now: number): void {
    const bots = this.db.query("select id, spec, created_at, last_slot from bot").all() as Array<{
      id: string;
      spec: string;
      created_at: number;
      last_slot: number | null;
    }>;
    for (const b of bots) {
      const spec = JSON.parse(b.spec) as BotSpec;
      if (!spec.schedule) continue;
      const cron = new Cron(spec.schedule, { timezone: spec.timezone, paused: true });
      const next = cron.nextRun(new Date(b.last_slot ?? b.created_at));
      if (!next || next.getTime() > now) continue;
      // runOnce misfire policy: however many slots were missed, fire one run and jump to now.
      this.db.query("update bot set last_slot = ? where id = ?").run(now, b.id);
      this.startLoop(b.id, spec.task ?? "Scheduled check-in.", "run");
    }
  }

  #pendingInbox(loopId: number): Array<{ id: number; text: string }> {
    return this.db
      .query("select id, text from inbox where loop_id = ? and delivered = 0 order by id")
      .all(loopId) as Array<{ id: number; text: string }>;
  }

  /** Reference packet: identity + memory and owned loops by id, newest first, within budget. */
  #packet(botId: string, selfLoop: number): string {
    const bot = this.#bot(botId);
    const lines: string[] = [];
    let used = 0;
    const push = (line: string) => {
      if (used + line.length > this.#opts.essentialBytes) return false;
      lines.push(line);
      used += line.length + 1;
      return true;
    };
    const mem = this.db
      .query("select id, kind, text from memory where bot_id = ? order by id desc")
      .all(botId) as Array<{ id: number; kind: string; text: string }>;
    for (const m of mem) if (!push(`[m${m.id}] (${m.kind}) ${m.text}`)) break;
    const owned = this.db
      .query("select id, bot_id, state, last_report from loop where parent_bot = ? and id != ? order by id desc")
      .all(botId, selfLoop) as Array<{ id: number; bot_id: string; state: string; last_report: string | null }>;
    for (const l of owned) if (!push(`[L${l.id}] ${l.bot_id} state=${l.state} report=${JSON.stringify(l.last_report ?? "")}`)) break;
    return [`SOUL: ${bot.soul}`, "CONTEXT (by reference; ask for an id to expand):", ...lines].join("\n");
  }

  async #open(loop: LoopRow): Promise<Live | null> {
    const bot = this.#bot(loop.bot_id);
    let runner: AcpRunner | null = null;
    try {
      const loopId = loop.id;
      runner = await AcpRunner.spawn(bot.command, bot.env, () => {
        // Liveness for a watchdog: a running loop whose last_activity_at goes stale is stuck.
        this.db.query("update loop set last_activity_at = ? where id = ?").run(Date.now(), loopId);
        const l = this.#live.get(loopId);
        if (l && !l.active) {
          l.active = true;
          this.#event(loopId, "active");
        }
      });
      let mode: OpenMode = loop.session_id ? "rebuild" : "fresh";
      let sessionId = loop.session_id;
      if (sessionId && runner.canLoad) {
        try {
          await runner.loadSession(sessionId, bot.cwd);
          mode = "resume";
        } catch {
          // The agent lost the session; fall through to a rebuild from memory + last report.
        }
      }
      if (mode !== "resume") sessionId = await runner.newSession(bot.cwd);
      this.db.query("update loop set session_id = ? where id = ?").run(sessionId, loop.id);
      const live: Live = { runner, busy: null, mode, active: false };
      this.#live.set(loop.id, live);
      this.#event(loop.id, "opened", mode);
      return live;
    } catch (err) {
      await runner?.close();
      this.#crashed(loop, `open failed: ${String(err)}`);
      return null;
    }
  }

  async #turn(loop: LoopRow, live: Live): Promise<void> {
    const inbox = this.#pendingInbox(loop.id);
    const mode = live.mode;
    live.mode = null;
    // `request` is this turn's own input (not inbox). It is stored before sending, because a
    // killed agent may not have persisted it: omp loses a request killed in its first moments.
    let request = "";
    if (mode === "fresh" || mode === "rebuild") {
      request = [this.#packet(loop.bot_id, loop.id), `TASK: ${loop.goal}`].join("\n\n");
      if (mode === "rebuild") request += `\n\nPREVIOUS SESSION LOST. Last report: ${loop.last_report ?? "none"}. Continue from there.`;
    } else if (mode === "resume" && loop.inflight) {
      request = loop.inflight;
    }
    const parts: string[] = [];
    if (mode === "resume") {
      parts.push(
        loop.inflight
          ? "RESUMED after an interruption. Your history may be missing the interrupted request, so here it is again. Skip steps you already completed.\n\n" + loop.inflight
          : "RESUMED after an interruption. Continue the task.",
      );
    } else if (request) {
      parts.push(request);
    }
    for (const m of inbox) parts.push(`MESSAGE: ${m.text}`);

    this.db.query("update loop set state = 'running', inflight = ? where id = ?").run(request || null, loop.id);
    live.active = false;
    this.#event(loop.id, "turn_started", mode ?? "steer");
    const sessionId = this.loop(loop.id).session_id!;
    const outcome = await Promise.race([
      live.runner.prompt(sessionId, parts.join("\n\n")).then((r) => ({ ok: true as const, r })),
      live.runner.exited.then((code) => ({ ok: false as const, code })),
    ]).catch((err: unknown) => ({ ok: false as const, code: String(err) }));

    if (this.#closing) return;
    if (!outcome.ok) {
      this.#live.delete(loop.id);
      this.#event(loop.id, "exited", String(outcome.code));
      this.#crashed(this.loop(loop.id), `agent exited: ${String(outcome.code)}`);
      return;
    }

    // Apply the turn's effects and acknowledge its inbox atomically.
    const text = outcome.r.text;
    this.db.transaction(() => {
      let report: string | null = null;
      let done = loop.kind === "run";
      for (const line of text.split("\n")) {
        const rem = /^REMEMBER (\w+): (.+)$/.exec(line);
        if (rem) {
          this.db
            .query("insert into memory (bot_id, kind, text, from_loop, created_at) values (?, ?, ?, ?, ?)")
            .run(loop.bot_id, rem[1]!, rem[2]!, loop.id, Date.now());
        }
        const rep = /^REPORT (\w+): (.+)$/.exec(line);
        if (rep) {
          report = `${rep[1]}: ${rep[2]}`;
          if (rep[1] === "done") done = true;
        }
        const spawn = /^SPAWN ([\w-]+): (.+)$/.exec(line);
        if (spawn) this.startLoop(spawn[1]!, spawn[2]!, "session", loop.bot_id);
      }
      for (const m of inbox) this.db.query("update inbox set delivered = 1 where id = ?").run(m.id);
      this.db
        .query("update loop set state = ?, attempts = 0, inflight = null, last_report = coalesce(?, last_report) where id = ?")
        .run(done ? "done" : "idle", report, loop.id);
    })();
    const after = this.loop(loop.id);
    this.#event(loop.id, "turn_ended", text);
    // Idle loops hold no process: memory and the session id are enough to come back.
    this.#live.delete(loop.id);
    await live.runner.close();
    if (after.state === "done") this.#event(loop.id, "done", after.last_report ?? undefined);
  }

  #crashed(loop: LoopRow, why: string): void {
    const attempts = loop.attempts + 1;
    if (attempts > this.#opts.maxAttempts) {
      this.db.query("update loop set state = 'failed', attempts = ? where id = ?").run(attempts, loop.id);
      this.#event(loop.id, "failed", why);
      return;
    }
    const at = Date.now() + this.#opts.backoffMs(attempts);
    this.db
      .query("update loop set state = 'recovering', attempts = ?, next_attempt_at = ? where id = ?")
      .run(attempts, at, loop.id);
    this.#event(loop.id, "recovering", `${why}; attempt ${attempts}`);
  }
}
