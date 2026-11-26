import type { AgentId, RoomId } from "../../contract/index.ts";

/**
 * In-process fan-out for a live chat turn. The ledger remains the durable
 * record; this hub only carries ephemeral text deltas to open room streams.
 * A delta names its speaker so a multi-agent round does not merge two partial
 * replies into one bubble.
 */
export interface StreamDelta {
  delta: string;
  speaker?: AgentId;
}

export class ChatStreamHub {
  readonly #subs = new Map<string, Set<(event: StreamDelta) => void>>();

  subscribe(room: RoomId, listener: (event: StreamDelta) => void): () => void {
    const key = String(room);
    const set = this.#subs.get(key) ?? new Set();
    set.add(listener);
    this.#subs.set(key, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#subs.delete(key);
    };
  }

  publish(room: RoomId, delta: string, speaker?: AgentId): void {
    if (!delta) return;
    for (const listener of this.#subs.get(String(room)) ?? []) listener({ delta, ...(speaker ? { speaker } : {}) });
  }
}
