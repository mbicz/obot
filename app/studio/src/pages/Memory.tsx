import { useEffect, useState } from "react";
import type { Consolidation, Note, RecallHit, Workspace } from "../../../../contract/index.ts";
import { type ApiClient, type MemoryGraph } from "../api.ts";
import { Empty, ErrorLine, count, formatTime, usePolling } from "../ui.tsx";

export function MemoryPage({ api, workspace, epoch, onChanged }: {
  api: ApiClient;
  workspace: Workspace;
  epoch: number;
  onChanged: () => void;
}) {
  const [notes, setNotes] = useState<Note[]>([]);
  const [consolidations, setConsolidations] = useState<Consolidation[]>([]);
  const [hits, setHits] = useState<RecallHit[]>([]);
  const [graph, setGraph] = useState<MemoryGraph>();
  const [root, setRoot] = useState<string>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "pinned" | "learned">("all");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [dreaming, setDreaming] = useState(false);

  const load = async () => {
    const [notePage, consolidationPage, graphPage] = await Promise.all([
      api.notes(workspace.id), api.consolidations(workspace.id), api.memoryGraph(workspace.id, root),
    ]);
    setNotes(notePage.data);
    setConsolidations(consolidationPage.data);
    setGraph(graphPage);
  };
  const polling = usePolling(load, 8_000, [workspace.id, epoch, root]);

  useEffect(() => {
    setNotes([]); setConsolidations([]); setHits([]); setGraph(undefined); setRoot(undefined);
    void load().catch((cause: unknown) => setError(String(cause)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id, epoch]);

  const dream = async () => {
    if (dreaming) return;
    setDreaming(true);
    setError(undefined);
    try {
      await api.dream(workspace.id);
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDreaming(false);
    }
  };

  const togglePin = async (note: Note) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.putNote(note.id, {
        workspace: workspace.id, path: note.path, text: note.text, pinned: !note.pinned, scope: note.scope,
      });
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const forget = async (note: Note) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.retireNote(note.id, "owner forgot it in the Memory page");
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const search = async () => {
    if (!query.trim()) return;
    setError(undefined);
    try {
      setHits(await api.recall(workspace.id, query.trim()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const latest = consolidations[0];
  const pinned = notes.filter((note) => note.pinned);
  const learned = notes.filter((note) => !note.pinned);
  const visible = filter === "pinned" ? pinned : filter === "learned" ? learned : notes;

  return (
    <div className="memory-page">
      <header className="memory-header">
        <div>
          <h1>Memory</h1>
          <p>Facts the bots carry across sessions. Pinned facts survive every dream cycle.</p>
        </div>
        <button type="button" className="btn btn-primary" data-testid="memory-dream" onClick={() => void dream()} disabled={dreaming}>
          {dreaming ? "Dreaming…" : "Dream now"}
        </button>
      </header>

      <ErrorLine>{error ?? polling.error}</ErrorLine>

      <section className="memory-search">
        <input
          value={query}
          aria-label="Search memory"
          placeholder="Search memory, e.g. deploy target"
          data-testid="memory-search"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") void search(); }}
        />
        <button type="button" className="btn btn-small" onClick={() => void search()}>Search</button>
      </section>
      {hits.length > 0 && (
        <div className="memory-hits" data-testid="memory-hits">
          {hits.map((hit) => (
            <div className="memory-hit" key={hit.id}>
              <span className="pill">{hit.kind}</span>
              <span>{hit.digest}</span>
              <span className="meta-faint">{hit.score}</span>
            </div>
          ))}
        </div>
      )}

      <section className="memory-list" data-testid="memory-list">
        <div className="memory-filters" data-testid="memory-filters">
          {([
            ["all", "All", notes.length],
            ["pinned", "Pinned", pinned.length],
            ["learned", "Learned", learned.length],
          ] as const).map(([value, label, count]) => (
            <button
              key={value}
              type="button"
              className={`btn btn-small${filter === value ? " active" : ""}`}
              data-testid={`memory-filter-${value}`}
              onClick={() => setFilter(value)}
            >
              {label} <span className="meta-faint">{count}</span>
            </button>
          ))}
        </div>
        {visible.length === 0 && (
          <Empty loading={polling.loading}>
            {filter === "pinned" ? "Say “remember …” in the room to pin a fact." : "The dream cycle adds facts here with citations."}
          </Empty>
        )}
        {visible.map((note) => (
          <NoteCard key={note.id} note={note} busy={busy} onPin={() => void togglePin(note)} onForget={() => void forget(note)} />
        ))}
      </section>

      <details className="memory-graph" data-testid="memory-graph">
        <summary>
          <span>Graph</span>
          <span className="meta-faint">
            {graph ? `${count(graph.nodes.length, "node")} · ${count(graph.edges.length, "edge")}` : "loading"}
          </span>
        </summary>
        <div className="memory-graph-roots" data-testid="memory-graph-roots">
          <button
            type="button"
            className={`btn btn-small${root === undefined ? " active" : ""}`}
            onClick={() => setRoot(undefined)}
          >
            all
          </button>
          {graph?.roots.map((name) => (
            <button
              type="button"
              key={name}
              className={`btn btn-small${root === name ? " active" : ""}`}
              data-testid="memory-graph-root"
              onClick={() => setRoot(name)}
            >
              {name}
            </button>
          ))}
        </div>
        {graph && graph.edges.length > 0 ? (
          <ul className="memory-graph-edges">
            {graph.edges.map((edge) => (
              <li key={`${edge.from}-${edge.relation}-${edge.to}`} data-testid="memory-graph-edge">
                <code>{edge.from || "·"}</code>
                <span className="meta-faint"> —{edge.relation}→ </span>
                <code>{edge.to}</code>
                <span className="meta-faint">{edge.notes.length}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="profile-muted">No graph facts yet. Ordinary language adds edges here.</p>
        )}
      </details>

      <details className="memory-dream" data-testid="memory-consolidations">
        <summary>
          <span>Dream cycle</span>
          <span className="meta-faint">{latest ? latest.state : "not run yet"}</span>
        </summary>
        {latest ? (
          <div className="memory-dream-card">
            <div className="memory-dream-row">
              <span>Window</span>
              <code>{latest.window.fromSeq} → {latest.window.toSeq}</code>
            </div>
            <div className="memory-dream-row">
              <span>Changes</span>
              <span>{latest.upserts.length} upserts · {latest.drops.length} drops · {latest.violations.length} violations</span>
            </div>
            <div className="memory-dream-row">
              <span>Trigger</span>
              <span>{latest.trigger}</span>
            </div>
            {latest.violations.length > 0 && (
              <ul className="memory-violations" data-testid="memory-violations">
                {latest.violations.map((violation) => <li key={violation}>{violation}</li>)}
              </ul>
            )}
            {latest.state === "staged" && (
              <div className="form-row">
                <button type="button" className="btn btn-small" data-testid="memory-adopt" onClick={() => void api.adoptConsolidation(latest.id).then(load)}>Adopt</button>
                <button type="button" className="btn btn-small" data-testid="memory-reject" onClick={() => void api.rejectConsolidation(latest.id, "owner rejected").then(load)}>Reject</button>
              </div>
            )}
          </div>
        ) : (
          <p className="profile-muted">No dream has run yet. The cycle also runs automatically after enough new ledger entries.</p>
        )}
      </details>
    </div>
  );
}

function NoteCard({ note, busy, onPin, onForget }: {
  note: Note;
  busy: boolean;
  onPin: () => void;
  onForget: () => void;
}) {
  return (
    <article className={`memory-note${note.pinned ? " pinned" : ""}`} data-testid="memory-note">
      <div className="memory-note-head">
        <span className="pill">{note.path.startsWith("skill/") ? "skill" : note.pinned ? "pinned" : "learned"}</span>
        <code>{note.path}</code>
        <span className="meta-faint">{formatTime(note.updatedAt)}</span>
      </div>
      <p>{note.text}</p>
      <div className="memory-note-foot">
        <div className="memory-note-meta">
          {note.cites.length > 0 && (
            <div className="memory-cites" data-testid="memory-cites">
              <span className="meta-faint">cited by</span>
              {note.cites.map((cite) => <code key={cite}>{cite}</code>)}
            </div>
          )}
          <span className="meta-faint">{note.writtenBy.kind === "owner" ? `v${note.version}` : `${note.writtenBy.kind} · v${note.version}`}</span>
        </div>
        <div className="form-row">
          <button type="button" className="btn btn-small" disabled={busy} onClick={onPin}>{note.pinned ? "Unpin" : "Pin"}</button>
          <button type="button" className="btn btn-small" disabled={busy} onClick={onForget}>Forget</button>
        </div>
      </div>
    </article>
  );
}
