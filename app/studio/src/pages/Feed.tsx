import { useState } from "react";
import type { Agent, Attention, FeedItem, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { CardView, Empty, ErrorLine, Markdown, formatTime, shortId, usePolling, visibleCards } from "../ui.tsx";

interface FeedPageProps {
  api: ApiClient;
  workspace: Workspace;
  onOpenTask: (task: string) => void;
  onAnswerAttention: (attention: Attention["id"], option: string) => Promise<void>;
}

export function FeedPage({ api, workspace, onOpenTask, onAnswerAttention }: FeedPageProps) {
  const [items, setItems] = useState<FeedItem[]>([]);
  const [agents, setAgents] = useState<Record<string, Agent>>({});
  const [error, setError] = useState<string>();

  const load = async () => {
    const [page, agentPage] = await Promise.all([api.feed(workspace.id), api.agents(workspace.id)]);
    setItems([...page.data].sort((a, b) => b.seq - a.seq));
    setAgents(Object.fromEntries(agentPage.data.map((agent) => [agent.id, agent])));
  };

  const polling = usePolling(load, 2000, [workspace.id]);
  const failure = error ?? polling.error;

  return (
    <div className="feed-page">
      <div className="page-intro">
        <div>
          <div className="page-title"><h2>Activity</h2><span className="count-pill">{items.length}</span></div>
          <p>Typed results from your agents. Only meaningful outcomes reach this lane.</p>
        </div>
      </div>
      <ErrorLine>{failure}</ErrorLine>
      {items.length === 0 ? (
        <Empty loading={polling.loading}>No activity yet. Agents will appear here when a task runs.</Empty>
      ) : (
        <ul className="feed-list" data-testid="feed-list">
          {items.map((item) => (
            <li key={item.seq} className={`feed-card feed-${item.kind}`} data-testid="feed-item">
              <div className="feed-head">
                <span className="feed-kind">{item.kind}</span>
                <span className="feed-agent">{agents[item.agent]?.name ?? shortId(item.agent)}</span>
                <span className="feed-time">{formatTime(item.at)}</span>
              </div>
              <Markdown text={item.text} />
              {visibleCards(item.text, item.cards ?? []).map((card, index) => (
                <CardView
                  key={index}
                  card={card}
                  actions={{ onOpenTask, onAnswerAttention: (attention, option) => void onAnswerAttention(attention, option) }}
                />
              ))}
              {item.task && (
                <button type="button" className="btn btn-small" onClick={() => onOpenTask(item.task!)}>
                  Open task
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
