import { createHash } from "node:crypto";
import type { ChatMessage, ServerEvent, WorkspaceId } from "../../contract/index.ts";
import { CommandConflict, Ledger, hash } from "./ledger.ts";
import { COORDINATOR_SOUL, type InferenceProvider, type Turn } from "./providers.ts";

export class IdempotencyMismatch extends Error {}

/** Deterministic reply entry id for a durable input id. Shared with the AHP turn projection. */
export const replyIdFor = (inputId: string): string =>
  `ent_${inputId.slice(3).replace(/[^A-Za-z0-9_-]/g, "")}_reply`;

export interface ChatFailure {
  inputId: string;
  workspace: WorkspaceId;
  message: string;
}

export interface ChatCommand {
  id: string;
  workspace: WorkspaceId;
  text: string;
  via: ChatMessage["via"];
}

interface LiveTurn {
  text: string;
  promise: Promise<ChatMessage>;
}

/**
 * A chat id identifies one durable owner command, not one HTTP attempt.
 *
 * Durable semantics:
 * - `commands` holds a claim written before inference and before the owner entry.
 * - Concurrent attempts in one process coalesce onto one promise, so both get the reply.
 * - A provider failure leaves the claim and the owner entry. A retry reuses them, calls
 *   inference again, and commits the reply + completion record atomically.
 * - A reply is appended at most once because its id is derived from the input id.
 */
export class ChatService {
  readonly #turns = new Map<string, LiveTurn>();
  readonly #queues = new Map<WorkspaceId, Promise<unknown>>();
  onEvents?: (events: ServerEvent[]) => void;
  /** Fired after the owner entry exists and inference or commit failed. */
  onFailed?: (failure: ChatFailure) => void;

  constructor(private readonly ledger: Ledger, private readonly provider: InferenceProvider) {}

  async submit(command: ChatCommand): Promise<ChatMessage> {
    const key = `${command.workspace}/${command.id}`;
    const live = this.#turns.get(key);
    if (live) {
      if (live.text !== command.text) throw new IdempotencyMismatch("Same id used with different text");
      return live.promise;
    }
    const promise = this.#enqueue(command.workspace, () => this.#perform(key, command));
    const turn: LiveTurn = { text: command.text, promise };
    this.#turns.set(key, turn);
    try {
      return await promise;
    } finally {
      if (this.#turns.get(key) === turn) this.#turns.delete(key);
    }
  }

  async #enqueue<T>(ws: WorkspaceId, work: () => Promise<T>): Promise<T> {
    const prior = this.#queues.get(ws) ?? Promise.resolve();
    const result = prior.catch(() => {}).then(work);
    const tail = result.catch(() => {});
    this.#queues.set(ws, tail);
    void tail.finally(() => {
      if (this.#queues.get(ws) === tail) this.#queues.delete(ws);
    });
    return result;
  }

  async #perform(key: string, command: ChatCommand): Promise<ChatMessage> {
    const { id, workspace, text, via } = command;
    const requestHash = hash(text);
    const prior = this.ledger.commandGet(key);
    if (prior && prior.requestHash !== requestHash) {
      throw new IdempotencyMismatch("Same id used with different text");
    }
    if (prior?.state === "completed" && prior.resultId) {
      const replay = this.ledger.messageById(prior.resultId);
      if (replay) return replay;
    }

    try {
      this.ledger.claimCommand(key, workspace, "chat", requestHash);
    } catch (error) {
      if (error instanceof CommandConflict) throw new IdempotencyMismatch(String(error.message));
      throw error;
    }

    // The owner input is durable before inference starts. A retry or a crash between
    // steps finds it by id and never inserts a second owner turn.
    const appended = this.ledger.appendIfAbsent({
      id, workspace, kind: "chat.owner", actor: "owner", text, cards: [], via,
    });
    if (appended.created && appended.result) this.onEvents?.([appended.result.event]);

    const history = this.ledger.chat(workspace, 0, 12).data;
    const turns: Turn[] = [
      { role: "system", text: COORDINATOR_SOUL },
      ...history.map((m): Turn => ({
        role: m.from === "owner" ? "user" : "assistant",
        text: m.text,
      })),
    ];
    try {
      const reply = await this.provider.reply(turns);
      const replyId = replyIdFor(id);
      const completed = this.ledger.completeChat(key, requestHash, {
        id: replyId,
        workspace,
        kind: "chat.agent",
        actor: this.ledger.coordinatorFor(workspace),
        text: reply.text,
        cards: [{ kind: "markdown", text: reply.text }],
        via,
      });
      this.onEvents?.([completed.event]);
      console.log(`[chat] ${workspace} ${id} provider=${this.provider.id} ${reply.ms}ms chars=${reply.text.length}`);
      return this.ledger.messageById(replyId)!;
    } catch (error) {
      this.onFailed?.({ inputId: id, workspace, message: String(error).slice(0, 500) });
      throw error;
    }
  }
}

/** Stable request hash used by generic command idempotency. */
export function commandHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
