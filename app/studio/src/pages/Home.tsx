import { useState } from "react";
import type { Agent, Attention, FeedItem, Task, Workspace } from "../../../../contract/index.ts";
import type { ApiClient } from "../api.ts";
import { Avatar, ErrorLine, formatTime, presenceLabel, usePolling } from "../ui.tsx";

interface HomePageProps {
  api: ApiClient;
  workspace: Workspace;
  epoch: number;
  onOpenBots: () => void;
  onOpenBot: (agent: string) => void;
  onTalkTo: (handle: string) => void;
  onOpenTask: (task: string) => void;
  onAnswerAttention: (attention: Attention["id"], option: string) => Promise<void>;
}

export function HomePage({ api, workspace, epoch, onOpenBots, onOpenBot, onTalkTo, onOpenTask, onAnswerAttention }: HomePageProps) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [attention, setAttention] = useState<Attention[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState<string>();

  const load = async () => {
    const [agentPage, feedPage, attentionPage, taskPage] = await Promise.all([
      api.agents(workspace.id),
      api.feed(workspace.id),
      api.attention(workspace.id),
      api.tasks(workspace.id),
    ]);
    setAgents(agentPage.data);
    setFeed([...feedPage.data].sort((a, b) => b.seq - a.seq).slice(0, 5));
    setAttention(attentionPage.data.filter((item) => item.state === "open").slice(0, 4));
    setTasks(taskPage.data);
  };
  const polling = usePolling(load, 3000, [workspace.id, epoch]);
  const failure = error ?? polling.error;

  const visible = agents.filter((agent) => agent.state !== "archived");
  const primary = visible.find((agent) => agent.id === workspace.coordinator);
  const primaryName = primary?.name ?? "Coordinator";
  const siblings = visible.filter((agent) => agent.id !== primary?.id && !agent.parent);
  const orphans = visible.filter((agent) => agent.parent && !visible.some((parent) => parent.id === agent.parent));
  const running = tasks.filter((task) => task.state === "running" || task.state === "queued").length;
  const active = visible.filter((agent) => agent.state === "active").length;
  const workingOn = (agentId: string): Task | undefined =>
    tasks.find((task) => task.agent === agentId && (task.state === "running" || task.state === "queued"));

  const answer = async (id: Attention["id"], option: string) => {
    setError(undefined);
    try {
      await onAnswerAttention(id, option);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <div className="content-page people-page">
      <section className="people-hero">
        <div className="person-hero">
          <Avatar name={primaryName} id={primary?.id ?? workspace.coordinator} size="lg" state={primary?.state} />
          <div className="person-hero-copy">
            <p className="eyebrow">Your lead</p>
            <h2>{primaryName}</h2>
            <p className="person-status">{presenceLabel(primary?.state)} · owns the workspace and routes work</p>
            <p className="person-bio">{primary ? firstSentence(primary.soul.text) : "Talk to the team. They will route the work."}</p>
            <div className="person-actions">
              <button type="button" className="btn btn-primary" onClick={() => onTalkTo(primary?.chat.handles[0] ?? primaryName)}>Talk to {primaryName}</button>
              {primary && <button type="button" className="btn" onClick={() => onOpenBot(primary.id)}>View profile</button>}
            </div>
          </div>
        </div>
        <div className="people-summary">
          <div><b>{active}</b><span>people</span></div>
          <div><b>{attention.length}</b><span>need you</span></div>
          <div><b>{running}</b><span>working now</span></div>
        </div>
      </section>

      <ErrorLine>{failure}</ErrorLine>

      <section>
        <div className="people-section-head">
          <div>
            <h3>Your team</h3>
            <p>People you can talk to. Each one owns a part of the work.</p>
          </div>
          <button type="button" className="btn btn-small" onClick={onOpenBots}>Add a teammate</button>
        </div>
        <div className="people-groups" data-testid="people-roster">
          {visible.length === 0 ? <div className="empty-line">No one here yet. Add a teammate to start.</div> : (
            <>
              {primary && (
                <div className="people-branch">
                  <PersonCard agent={primary} role="Lead" task={workingOn(primary.id)} onTalk={() => onTalkTo(primary.chat.handles[0] ?? primary.id)} onProfile={() => onOpenBot(primary.id)} />
                  {visible.some((child) => child.parent === primary.id) && (
                    <div className="people-children">
                      {visible.filter((child) => child.parent === primary.id).map((child) => (
                        <PersonCard key={child.id} agent={child} role="Report" child task={workingOn(child.id)} onTalk={() => onTalkTo(child.chat.handles[0] ?? child.id)} onProfile={() => onOpenBot(child.id)} />
                      ))}
                    </div>
                  )}
                </div>
              )}
              {siblings.map((agent) => (
                <div className="people-branch" key={agent.id}>
                  <PersonCard agent={agent} role="Teammate" task={workingOn(agent.id)} onTalk={() => onTalkTo(agent.chat.handles[0] ?? agent.id)} onProfile={() => onOpenBot(agent.id)} />
                  {visible.some((child) => child.parent === agent.id) && (
                    <div className="people-children">
                      {visible.filter((child) => child.parent === agent.id).map((child) => (
                        <PersonCard key={child.id} agent={child} role="Report" child task={workingOn(child.id)} onTalk={() => onTalkTo(child.chat.handles[0] ?? child.id)} onProfile={() => onOpenBot(child.id)} />
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {orphans.map((agent) => (
                <PersonCard key={agent.id} agent={agent} role="Teammate" task={workingOn(agent.id)} onTalk={() => onTalkTo(agent.chat.handles[0] ?? agent.id)} onProfile={() => onOpenBot(agent.id)} />
              ))}
            </>
          )}
        </div>
      </section>

      <div className="people-columns">
        <section className="panel">
          <div className="panel-title">Needs you</div>
          {attention.length === 0 ? <div className="sub-empty">Nothing is waiting on you.</div> : attention.map((item) => {
            const task = tasks.find((entry) => entry.id === item.task);
            const agent = task ? agents.find((entry) => entry.id === task.agent) : undefined;
            return (
              <div className="need-card" key={item.id}>
                <div className="need-head">
                  {agent && <Avatar name={agent.name} id={agent.id} size="sm" state={agent.state} />}
                  <div>
                    <strong>{item.question}</strong>
                    <p>{agent?.name ?? "The team"} · {item.kind} · {formatTime(item.createdAt)}</p>
                  </div>
                </div>
                <div className="card-options">
                  {(item.options ?? []).slice(0, 3).map((option) => (
                    <button key={option} type="button" className="btn btn-small" onClick={() => void answer(item.id, option)}>{option}</button>
                  ))}
                  {(!item.options || item.options.length === 0) && (
                    <button type="button" className="btn btn-small" onClick={() => item.task ? onOpenTask(item.task) : undefined}>Open task</button>
                  )}
                </div>
              </div>
            );
          })}
        </section>

        <section className="panel">
          <div className="panel-title">Recently</div>
          {feed.length === 0 ? <div className="sub-empty">No activity yet.</div> : (
            <div className="activity-list" data-testid="home-feed">
              {feed.map((item) => {
                const agent = agents.find((entry) => entry.id === item.agent);
                return (
                  <button key={item.seq} type="button" className="activity-row" onClick={() => item.task ? onOpenTask(item.task) : undefined}>
                    <Avatar name={agent?.name ?? "Team"} id={item.agent} size="sm" state={agent?.state} />
                    <div className="activity-main">
                      <strong>{agent?.name ?? "Team"} · {item.kind}</strong>
                      <p>{item.text}</p>
                    </div>
                    <time>{formatTime(item.at)}</time>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function PersonCard({ agent, role, task, child = false, onTalk, onProfile }: {
  agent: Agent;
  role: string;
  task?: Task;
  child?: boolean;
  onTalk: () => void;
  onProfile: () => void;
}) {
  return (
    <article className={`person-card${child ? " person-child" : ""}`} data-testid="person-card">
      <Avatar name={agent.name} id={agent.id} size={child ? "sm" : "md"} state={agent.state} />
      <div className="person-main">
        <div className="person-name-row">
          <strong>{agent.name}</strong>
          <span className="person-handle">@{agent.chat.handles[0] ?? agent.id}</span>
        </div>
        <span className="person-status">
          {presenceLabel(agent.state)}{task ? ` · ${task.goal}` : ""}
        </span>
        <span className="person-role">{role}</span>
      </div>
      <div className="person-actions">
        <button type="button" className="btn btn-small btn-primary" onClick={onTalk}>Talk</button>
        <button type="button" className="btn btn-small" onClick={onProfile}>Profile</button>
      </div>
    </article>
  );
}

function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const end = clean.search(/[.!?](\s|$)/);
  const sentence = end >= 0 ? clean.slice(0, end + 1) : clean;
  return sentence.length > 150 ? `${sentence.slice(0, 147)}…` : sentence;
}
