import type { Scope, Trust } from "../../../contract/obot";
import type { Store } from "./store";

/**
 * Staged memory rebuild (AgentConnect Dream / OpenClaw dreaming). A consolidation run proposes
 * a set of note changes; obot adopts it only if every rule holds. The working agent never
 * writes notes.
 */
export interface StagedNote {
  id: string;
  path: string;
  scope: Scope;
  pinned: boolean;
  text: string;
  cites: string[];
}
export interface Staged {
  baseDigest: string;
  upserts: StagedNote[];
  drops: Array<{ id: string; reason: "contradicted" | "transient" | "expired" | "secret" }>;
}

/** Trust levels that can support a memory claim on their own. Agent claims and third-party text cannot. */
const GROUNDING: readonly Trust[] = ["owner", "observed", "system"];

export type Adoption = { ok: true; written: string[] } | { ok: false; reasons: string[] };

export function adopt(store: Store, staged: Staged): Adoption {
  const reasons: string[] = [];
  if (staged.baseDigest !== store.notesDigest()) reasons.push("stale: live notes changed since the staged snapshot");

  const live = new Map(store.notes().map((n) => [n.id, n]));
  for (const u of staged.upserts) {
    const prev = live.get(u.id);
    if (prev && prev.text === u.text && prev.pinned === u.pinned) continue; // unchanged: carry forward
    if (u.cites.length === 0) {
      reasons.push(`${u.path}: no citations`);
      continue;
    }
    const cited = u.cites.map((id) => store.entry(id));
    if (cited.some((e) => e === null)) {
      reasons.push(`${u.path}: cites a missing entry`);
      continue;
    }
    const usable = cited.filter((e) => e && !e.recalled);
    if (!usable.some((e) => e && GROUNDING.includes(e.trust))) {
      reasons.push(`${u.path}: only agent/untrusted/recalled support (${cited.map((e) => `${e!.id}:${e!.trust}${e!.recalled ? ":recalled" : ""}`).join(", ")})`);
    }
  }
  for (const d of staged.drops) if (!live.has(d.id)) reasons.push(`drop ${d.id}: no such note`);
  if (reasons.length) return { ok: false, reasons };

  const written: string[] = [];
  store.db.transaction(() => {
    for (const u of staged.upserts) {
      const prev = live.get(u.id);
      if (prev && prev.text === u.text && prev.pinned === u.pinned) continue;
      store.writeNote(u, (prev?.version ?? 0) + 1);
      written.push(u.id);
    }
    for (const d of staged.drops) store.retireNote(d.id, live.get(d.id)!.version);
    store.append({
      kind: "consolidation",
      trust: "system",
      scope: { kind: "workspace" },
      digest: `adopted ${written.length} note(s), dropped ${staged.drops.length}`,
      body: { written, drops: staged.drops },
    });
  })();
  // Notes absent from `upserts` and `drops` are untouched: carried forward, never lost by omission.
  return { ok: true, written };
}
