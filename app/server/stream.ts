import type { RoomId } from "../../contract/index.ts";

/**
 * In-process fan-out for a live chat turn. The ledger remains the durable
 * record; this hub only carries ephemeral text deltas to open room streams.
 */
export class ChatStreamHub {
  readonly #subs = new Map<string, Set<(delta: string) => void>>();

  subscribe(room: RoomId, listener: (delta: string) => void): () => void {
    const key = String(room);
    const set = this.#subs.get(key) ?? new Set();
    set.add(listener);
    this.#subs.set(key, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#subs.delete(key);
    };
  }

  publish(room: RoomId, delta: string): void {
    if (!delta) return;
    for (const listener of this.#subs.get(String(room)) ?? []) listener(delta);
  }
}
