import type { WorkspaceId } from "../../contract/index.ts";
import type { SemanticIndex } from "./memory.ts";

interface Mem0Config {
  url: string;
  key?: string;
}

interface Mem0SearchItem {
  id?: string;
  memory?: string;
  text?: string;
  score?: number;
  metadata?: { id?: string; path?: string };
}

/**
 * Optional semantic memory index backed by mem0 (or a compatible REST server).
 *
 * The ledger remains the source of truth: notes are written locally first, then
 * mirrored here for semantic retrieval. If the service is unavailable, lexical
 * retrieval in MemoryService is used instead.
 */
export class Mem0Index implements SemanticIndex {
  constructor(private readonly cfg: Mem0Config) {}

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      ...(this.cfg.key ? { authorization: `Bearer ${this.cfg.key}` } : {}),
    };
  }

  async add(input: { workspace: WorkspaceId; id: string; text: string; metadata?: Record<string, unknown> }): Promise<void> {
    const response = await fetch(`${this.cfg.url}/memories`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        messages: [{ role: "user", content: input.text }],
        user_id: input.workspace,
        metadata: { ...input.metadata, id: input.id },
      }),
    });
    if (!response.ok) throw new Error(`mem0 add ${response.status}`);
  }

  async search(input: { workspace: WorkspaceId; query: string; limit?: number }): Promise<Array<{ id: string; text: string; score: number }>> {
    const response = await fetch(`${this.cfg.url}/search`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        query: input.query,
        user_id: input.workspace,
        limit: input.limit ?? 8,
      }),
    });
    if (!response.ok) throw new Error(`mem0 search ${response.status}`);
    const payload = await response.json() as { results?: Mem0SearchItem[] } | Mem0SearchItem[];
    const items = Array.isArray(payload) ? payload : payload.results ?? [];
    return items
      .map((item) => ({
        id: item.metadata?.id ?? item.id ?? "",
        text: item.memory ?? item.text ?? "",
        score: Number(item.score ?? 0),
      }))
      .filter((item) => item.id && item.text);
  }

  async remove(input: { workspace: WorkspaceId; id: string }): Promise<void> {
    const response = await fetch(`${this.cfg.url}/memories/${encodeURIComponent(input.id)}?user_id=${encodeURIComponent(input.workspace)}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!response.ok && response.status !== 404) throw new Error(`mem0 remove ${response.status}`);
  }
}
