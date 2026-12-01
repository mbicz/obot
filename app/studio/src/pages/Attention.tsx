import { useState } from "react";
import type { Attention, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { Empty, ErrorLine, Markdown, formatTime, shortId, usePolling } from "../ui.tsx";

interface AttentionPageProps {
  api: ApiClient;
  workspace: Workspace;
  onOpenTask: (task: string) => void;
}

export function AttentionPage({ api, workspace, onOpenTask }: AttentionPageProps) {
  const [items, setItems] = useState<Attention[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();

  const load = async () => {
    const page = await api.attention(workspace.id, "open");
    setItems(page.data);
  };
  const polling = usePolling(load, 2000, [workspace.id]);

  const answer = async (attention: Attention, text: string, option?: string) => {
    if (!text.trim() || busy) return;
    setBusy(attention.id);
    setError(undefined);
    try {
      await api.answerAttention(attention.id, { text: text.trim(), option });
      setDrafts((previous) => ({ ...previous, [attention.id]: "" }));
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="attention-page">
      <div className="page-intro">
        <div>
          <div className="page-title">
            <h2>Needs you</h2>
            <span className="count-pill" data-testid="attention-count">{items.length}</span>
          </div>
          <p>One concrete question per item. Your answer becomes an owner input and wakes the task.</p>
        </div>
      </div>
      <ErrorLine>{error ?? polling.error}</ErrorLine>
      {items.length === 0 ? (
        <div data-testid="attention-list">
          <Empty loading={polling.loading}>Nothing needs you.</Empty>
        </div>
      ) : (
        <div className="attention-list" data-testid="attention-list">
          {items.map((item) => (
            <article
              key={item.id}
              className={`attention-card urgency-${item.urgency}`}
              data-testid="attention-item"
            >
              <div className="attention-head">
                <span className="attention-kind">{item.kind}</span>
                <span className={`pill pill-${item.urgency}`}>{item.urgency}</span>
                <span className="attention-time">{formatTime(item.createdAt)}</span>
              </div>
              <Markdown text={item.question} />
              {(item.options ?? []).length > 0 && (
                <div className="card-options">
                  {(item.options ?? []).map((option) => (
                    <button
                      key={option}
                      type="button"
                      className="btn"
                      data-testid={`attention-option-${option}`}
                      disabled={busy === item.id}
                      onClick={() => void answer(item, option, option)}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              )}
              <div className="attention-free">
                <input
                  aria-label="Answer"
                  data-testid="attention-input"
                  value={drafts[item.id] ?? ""}
                  placeholder="Or type an answer…"
                  onChange={(event) =>
                    setDrafts((previous) => ({ ...previous, [item.id]: event.target.value }))
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void answer(item, drafts[item.id] ?? "");
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  data-testid="attention-answer"
                  disabled={busy === item.id || !(drafts[item.id] ?? "").trim()}
                  onClick={() => void answer(item, drafts[item.id] ?? "")}
                >
                  Answer
                </button>
              </div>
              <div className="attention-foot">
                <span className="meta-faint">task {shortId(item.task)}</span>
                <button type="button" className="btn btn-small" onClick={() => onOpenTask(item.task)}>
                  Open task
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
