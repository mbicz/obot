import { useEffect, useRef, useState } from "react";
import type { Entry, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { Empty, ErrorLine, formatTime, shortId } from "../ui.tsx";

const KINDS = [
  "event", "input", "output", "report", "decision", "observation", "checkpoint",
  "memory_proposal", "agent_compaction", "consolidation", "disposition", "action",
  "grant", "attention", "config", "chat.owner", "chat.agent",
];
const TRUST = ["owner", "observed", "system", "agent", "untrusted"];

/**
 * The audit lane is the raw ledger, not a summary. The owner can filter by kind
 * and trust and page forward by sequence; every row is immutable evidence.
 */
export function AuditPage({ api, workspace }: { api: ApiClient; workspace: Workspace }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [kind, setKind] = useState("");
  const [trust, setTrust] = useState("");
  const [error, setError] = useState<string>();
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const run = useRef(0);

  const load = async (after = 0, append = false) => {
    const ticket = ++run.current;
    try {
      const page = await api.entries(workspace.id, {
        after,
        limit: 100,
        ...(kind ? { kinds: [kind] } : {}),
        ...(trust ? { trust } : {}),
      });
      if (ticket !== run.current) return;
      setEntries((current) => append ? [...current, ...page.data] : page.data);
      setMore(page.data.length >= 100);
      setError(undefined);
    } catch (cause) {
      if (ticket === run.current) setError(String(cause));
    } finally {
      if (ticket === run.current) setLoading(false);
    }
  };

  useEffect(() => {
    void load(0, false);
    // A workspace or filter change starts a new page from seq zero.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id, kind, trust]);

  const lastSeq = entries.at(-1)?.seq ?? 0;

  return (
    <div className="audit-page" data-testid="audit-page">
      <div className="page-intro">
        <div>
          <div className="page-title"><h2>Audit</h2><span className="count-pill">{entries.length}</span></div>
          <p>Every ledger entry, in sequence order. Nothing is edited; redactions keep the hash.</p>
        </div>
      </div>

      <div className="form-row audit-filters">
        <label>
          Kind
          <select value={kind} onChange={(event) => setKind(event.target.value)} data-testid="audit-kind">
            <option value="">All kinds</option>
            {KINDS.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
        <label>
          Trust
          <select value={trust} onChange={(event) => setTrust(event.target.value)} data-testid="audit-trust">
            <option value="">Any trust</option>
            {TRUST.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      </div>

      <ErrorLine>{error}</ErrorLine>
      {entries.length === 0 ? (
        <Empty loading={loading}>No ledger entries match this filter yet.</Empty>
      ) : (
        <ul className="feed-list" data-testid="audit-list">
          {entries.map((entry) => (
            <li key={entry.id} className="feed-card" data-testid="audit-entry">
              <div className="feed-head">
                <span className="feed-kind">{entry.kind}</span>
                <span className="feed-agent">{entry.trust}</span>
                <span className="feed-time">#{entry.seq} · {formatTime(entry.at)}</span>
              </div>
              <p>{entry.redacted ? "[redacted]" : entry.digest}</p>
              <div className="audit-meta meta-faint">
                <code>{shortId(entry.id)}</code>
                <span>{entry.by.agent ?? entry.by.source ?? entry.by.role ?? "owner"}</span>
                {entry.scope.kind !== "workspace" && <span>scope:{entry.scope.kind}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}

      {more && (
        <button type="button" className="btn btn-small" onClick={() => void load(lastSeq, true)} data-testid="audit-more">
          Load more
        </button>
      )}
    </div>
  );
}
