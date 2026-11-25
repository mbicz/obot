import type { Note, NoteId } from "../../contract/index.ts";

/**
 * Memory as a graph. A note's `path` is a slash chain of nodes: `me/has/campervan`
 * is the edge `me --has--> me/has/campervan`. Nothing in the graph knows what a
 * "person" is; a person is one projection (a root selector) over the same nodes.
 */
export interface MemoryNode {
  /** Full slash path, for example `me/has`. */
  id: string;
  /** Last path segment. */
  label: string;
  /** Notes that end at this node. */
  notes: NoteId[];
}

export interface MemoryEdge {
  from: string;
  relation: string;
  to: string;
  /** Notes that end at the target node. */
  notes: NoteId[];
}

export interface MemoryGraph {
  /** Every first segment present in the notes, sorted. */
  roots: string[];
  /** Selected projection root, or null for the whole graph. */
  root: string | null;
  nodes: MemoryNode[];
  edges: MemoryEdge[];
}

export function projectGraph(notes: Note[], root?: string): MemoryGraph {
  const active = notes.filter((note) => note.status === "active" && note.path.trim());
  const roots = [...new Set(active.map((note) => note.path.split("/")[0]!))].sort();
  const selected = root ?? null;
  const scoped = selected
    ? active.filter((note) => note.path === selected || note.path.startsWith(`${selected}/`))
    : active;

  const nodes = new Map<string, MemoryNode>();
  const edges = new Map<string, MemoryEdge>();

  for (const note of scoped) {
    const segments = note.path.split("/").filter(Boolean);
    for (let index = 0; index < segments.length; index += 1) {
      const id = segments.slice(0, index + 1).join("/");
      const leaf = index === segments.length - 1;
      const node = nodes.get(id) ?? { id, label: segments[index]!, notes: [] };
      if (leaf) node.notes.push(note.id);
      nodes.set(id, node);

      if (index > 0) {
        const from = segments.slice(0, index).join("/");
        const key = `${from}\u0000${segments[index]}\u0000${id}`;
        const edge = edges.get(key) ?? { from, relation: segments[index]!, to: id, notes: [] };
        if (leaf) edge.notes.push(note.id);
        edges.set(key, edge);
      }
    }
  }

  return {
    roots,
    root: selected,
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...edges.values()].sort((a, b) => a.to.localeCompare(b.to)),
  };
}
