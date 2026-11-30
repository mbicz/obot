import { useEffect, useState } from "react";
import { type ApiClient, type SkillBundle, type SkillCommit, type SkillSource } from "../api.ts";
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
    setBundles([]); setHistory([]); setSource(undefined);
    void load().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [epoch]);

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
    <div className="skills-page" data-testid="page-skills">
      <header className="memory-header">
        <div>
          <h1>Skills</h1>
          <p>Bundles the bots can read. The server injects SKILL.md and never runs a skill's domain code.</p>
        </div>
        <button type="button" className="btn btn-small" data-testid="skills-refresh" onClick={() => void refresh()} disabled={busy}>
          {busy ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      <ErrorLine>{error ?? polling.error}</ErrorLine>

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
        {bundles.length === 0 && <Empty loading={polling.loading}>No bundles in this root yet.</Empty>}
        {bundles.map((bundle) => (
          <details className="skill-bundle" data-testid="skill-bundle" key={bundle.id}>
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
            </div>
          </details>
        ))}
      </section>

      <details className="skills-history" data-testid="skills-history">
        <summary>
          <span>History</span>
          <span className="meta-faint">{source?.git ? `${history.length} commits` : "not a repository"}</span>
        </summary>
        {history.length === 0 && <p className="profile-muted">A git-backed skills root shows its commits here.</p>}
        {history.map((entry) => (
          <div className="skills-commit-row" key={entry.commit}>
            <code>{entry.commit.slice(0, 8)}</code>
            <span>{entry.subject}</span>
            <span className="meta-faint">{formatTime(entry.at)}</span>
          </div>
        ))}
      </details>

      <button type="button" className="btn btn-small" data-testid="skill-new-open" onClick={() => setShowNew((value) => !value)}>
        New skill
      </button>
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
