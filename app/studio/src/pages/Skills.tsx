import { useEffect, useState } from "react";
import { type ApiClient, type SkillBundle, type SkillCommit, type SkillCommitView, type SkillSource } from "../api.ts";
import { Empty, ErrorLine, formatTime, shortId, usePolling } from "../ui.tsx";

/**
 * Skills are disk bundles with a git source. The page shows where the root comes
 * from and the commit it was read at, lets the owner refresh a cloned root, and
 * writes a new SKILL.md (committing it when the root is a repository).
 */
export function SkillsPage({ api, epoch }: { api: ApiClient; epoch: number }) {
  const [bundles, setBundles] = useState<SkillBundle[]>([]);
  const [source, setSource] = useState<SkillSource>();
  const [history, setHistory] = useState<SkillCommit[]>([]);
  const [error, setError] = useState<string>();
  const [commitError, setCommitError] = useState<string>();
  const [commits, setCommits] = useState<Record<string, SkillCommit[]>>({});
  const [view, setView] = useState<SkillCommitView>();
  const [busy, setBusy] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ id: "", name: "", instructions: "" });

  const load = async (refresh = false) => {
    const page = await api.skills(refresh);
    setBundles(page.data);
    setSource(page.source);
    setHistory(page.history ?? []);
    if (page.refreshError) setError(page.refreshError);
  };

  const polling = usePolling(() => load(), 20_000, [epoch]);

  useEffect(() => {
    setBundles([]); setHistory([]); setSource(undefined); setCommits({}); setView(undefined);
    void load().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [epoch]);

  /** Open one commit in place; a second click on the same row closes it. */
  const openCommit = async (commit: string) => {
    if (view?.commit === commit) {
      setView(undefined);
      return;
    }
    setCommitError(undefined);
    try {
      setView(await api.skillCommit(commit));
    } catch (cause) {
      setCommitError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  /** Load a bundle's own commits the first time it is expanded. */
  const expand = async (id: string, opened: boolean) => {
    if (!opened || commits[id] || !source?.git) return;
    try {
      const page = await api.skillCommits(id);
      setCommits((current) => ({ ...current, [id]: page.data }));
    } catch (cause) {
      setCommitError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await load(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    if (busy || !form.id.trim() || !form.name.trim() || !form.instructions.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.writeSkill({ id: form.id.trim(), name: form.name.trim(), instructions: form.instructions });
      setForm({ id: "", name: "", instructions: "" });
      setShowNew(false);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="skills-page">
      <header className="memory-header">
        <div>
          <h1>Skills</h1>
          <p>Bundles the bots can read. The server injects SKILL.md and never runs a skill's domain code.</p>
        </div>
        <div className="form-row">
          <button type="button" className="btn btn-small" data-testid="skill-new-open" onClick={() => setShowNew((value) => !value)}>New skill</button>
          <button type="button" className="btn btn-small" data-testid="skills-refresh" onClick={() => void refresh()} disabled={busy}>
            {busy ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      <ErrorLine>{error ?? commitError ?? polling.error}</ErrorLine>

      {source && (
        <section className="skills-source" data-testid="skills-source">
          <span className="pill">{source.git ? "git" : "directory"}</span>
          <span className="skills-root">{source.root}</span>
          {source.git?.commit && (
            <span className="meta-faint" data-testid="skills-commit">commit {shortId(source.git.commit)}</span>
          )}
          {source.git?.url && <span className="meta-faint">{source.git.url}{source.git.ref ? `#${source.git.ref}` : ""}</span>}
        </section>
      )}

      <section className="skills-list" data-testid="skills-list">
        {bundles.length === 0 && <Empty loading={polling.loading}>No skills yet. A skill is a folder with SKILL.md; bots read it, the server never runs its code.</Empty>}
        {bundles.map((bundle) => (
          <details
            className="skill-bundle"
            data-testid="skill-bundle"
            key={bundle.id}
            onToggle={(event) => void expand(bundle.id, event.currentTarget.open)}
          >
            <summary>
              <span className="skill-name">{bundle.name}</span>
              <span className="pill">{bundle.id}</span>
              <span className="meta-faint">{bundle.files.length} {bundle.files.length === 1 ? "file" : "files"}</span>
              <span className="meta-faint">{shortId(bundle.sha256)}</span>
            </summary>
            <div className="skill-body">
              <pre className="skill-instructions" data-testid="skill-instructions">{bundle.instructions}</pre>
              <div className="skill-files">
                {bundle.files.map((file) => <code key={file}>{file}</code>)}
              </div>
              {source?.git && (
                <div className="skill-commits" data-testid="skill-bundle-commits">
                  <span className="meta-faint">Last changes</span>
                  {(commits[bundle.id] ?? []).slice(0, 3).map((entry) => (
                    <button
                      type="button"
                      className="skills-commit-row"
                      data-testid="skill-bundle-commit"
                      key={entry.commit}
                      aria-expanded={view?.commit === entry.commit}
                      onClick={() => void openCommit(entry.commit)}
                    >
                      <code>{shortId(entry.commit)}</code>
                      <span>{entry.subject}</span>
                    </button>
                  ))}
                  {commits[bundle.id]?.length === 0 && <span className="meta-faint">No commits touch this bundle.</span>}
                </div>
              )}
            </div>
          </details>
        ))}
      </section>

      {view && (
        <section className="skill-commit-view" data-testid="skill-commit-view" aria-label={`Commit ${shortId(view.commit)}`}>
          <header className="skill-commit-head">
            <div>
              <h2>Commit <code>{view.commit.slice(0, 8)}</code></h2>
              <p className="profile-muted">{view.subject}</p>
              <p className="meta-faint">
                {view.author} · {formatTime(view.at)} · {view.current ? "current" : "older"} · {view.skills.join(", ") || "root"}
              </p>
            </div>
            <button type="button" className="btn btn-small" aria-label="Close commit view" onClick={() => setView(undefined)}>Close</button>
          </header>
          <ul className="skill-commit-files" data-testid="skill-commit-files">
            {view.files.map((file) => (
              <li key={file.path}>
                <span className="pill">{file.status}</span>
                <code>{file.path}</code>
                {file.from && <span className="meta-faint">from {file.from}</span>}
              </li>
            ))}
          </ul>
          <pre className="skill-commit-diff" data-testid="skill-commit-diff">{view.diff || "(no textual diff)"}</pre>
          {view.truncated && <p className="meta-faint">Diff truncated at 64 KiB.</p>}
        </section>
      )}

      <details className="skills-history" data-testid="skills-history">
        <summary>
          <span>History</span>
          <span className="meta-faint">{source?.git ? `${history.length} commits` : "not a repository"}</span>
        </summary>
        {history.length === 0 && <p className="profile-muted">A git-backed skills root shows its commits here.</p>}
        {history.map((entry) => (
          <button
            type="button"
            className="skills-commit-row"
            data-testid="skill-commit"
            key={entry.commit}
            aria-expanded={view?.commit === entry.commit}
            onClick={() => void openCommit(entry.commit)}
          >
            <code>{entry.commit.slice(0, 8)}</code>
            <span>{entry.subject}</span>
            <span className="meta-faint">{formatTime(entry.at)}</span>
          </button>
        ))}
      </details>

      {showNew && (
        <form className="skill-new" data-testid="skill-new" onSubmit={(event) => { event.preventDefault(); void create(); }}>
          <input value={form.id} aria-label="Skill id" placeholder="id, e.g. reserve-california" data-testid="skill-id" onChange={(event) => setForm((current) => ({ ...current, id: event.target.value }))} />
          <input value={form.name} aria-label="Skill name" placeholder="Name" data-testid="skill-name" onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} />
          <textarea value={form.instructions} aria-label="Skill instructions" placeholder="# Name&#10;&#10;When to use this skill and what to do." data-testid="skill-instructions-input" rows={6} onChange={(event) => setForm((current) => ({ ...current, instructions: event.target.value }))} />
          <button type="submit" className="btn btn-primary" data-testid="skill-create" disabled={busy || !form.id.trim() || !form.name.trim() || !form.instructions.trim()}>
            {busy ? "Writing…" : "Create"}
          </button>
        </form>
      )}
    </div>
  );
}
