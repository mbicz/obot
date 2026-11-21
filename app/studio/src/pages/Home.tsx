import { useState } from "react";
import type { Agent, Attention, FeedItem, Task, Workspace } from "../../../../contract/index.ts";
import type { ApiClient, TriggerWithNext } from "../api.ts";
import { workspaceSurface, type A2uiAction } from "../a2ui.ts";
import { A2uiSurfaceView } from "../A2ui.tsx";
import { ErrorLine, formatTime, shortId, usePolling } from "../ui.tsx";

interface HomePageProps {
  api: ApiClient;
  workspace: Workspace;
  epoch: number;
  onOpenRoom: () => void;
  onOpenBots: () => void;
  onOpenBot: (agent: string) => void;
  onOpenTask: (task: string) => void;
  onAnswerAttention: (attention: Attention["id"], option: string) => Promise<void>;
}

export function HomePage({ api, workspace, epoch, onOpenRoom, onOpenBots, onOpenBot, onOpenTask, onAnswerAttention }: HomePageProps) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [attention, setAttention] = useState<Attention[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [triggers, setTriggers] = useState<TriggerWithNext[]>([]);
  const [error, setError] = useState<string>();

  const load = async () => {
    const [agentPage, feedPage, attentionPage, taskPage, triggerPage] = await Promise.all([
      api.agents(workspace.id),
      api.feed(workspace.id),
      api.attention(workspace.id),
      api.tasks(workspace.id),
      api.triggers(workspace.id),
    ]);
    setAgents(agentPage.data);
    setFeed([...feedPage.data].sort((a, b) => b.seq - a.seq).slice(0, 6));
    setAttention(attentionPage.data.slice(0, 3));
    setTasks(taskPage.data);
    setTriggers(triggerPage.data);
  };
  const polling = usePolling(load, 3000, [workspace.id, epoch]);
  const failure = error ?? polling.error;

  const running = tasks.filter((task) => task.state === "running" || task.state === "queued").length;
  const primary = agents.find((agent) => agent.id === workspace.coordinator);
  const primaryName = primary?.name ?? "Coordinator";
  const siblings = agents.filter((agent) => agent.id !== primary?.id && !agent.parent);
  const orphans = agents.filter((agent) => agent.parent && !agents.some((parent) => parent.id === agent.parent));
  const surface = workspaceSurface({
    workspace,
    coordinator: workspace.coordinator,
    agents: agents.filter((agent) => agent.state !== "archived").map((agent) => ({
      id: agent.id,
      name: agent.name,
      handle: agent.chat.handles[0] ?? agent.id,
      state: agent.state,
      parent: agent.parent,
      skills: agent.skills,
      plugins: agent.plugins.map((plugin) => plugin.name),
      subscriptions: agent.subscriptions.filter((sub) => sub.enabled).length,
    })),
    running,
    attention: attention.map((item) => ({ id: item.id, task: item.task, question: item.question, kind: item.kind, options: item.options })),
  })[0]!;
  const surfaceAction = (action: A2uiAction) => {
    const context = action.context ?? {};
    if (action.name === "openRoom") onOpenRoom();
    else if (action.name === "openBots") onOpenBots();
    else if (action.name === "openBot") {
      const agent = String(context.agent ?? "");
      if (agent) onOpenBot(agent);
    } else if (action.name === "openTask") {
      const task = String(context.task ?? "");
      if (task) onOpenTask(task);
    }
  };
  const next = [...triggers]
    .filter((trigger) => trigger.enabled && trigger.nextFireAt)
    .sort((a, b) => Date.parse(a.nextFireAt!) - Date.parse(b.nextFireAt!))
    .slice(0, 4);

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
    <div className="content-page">
      <section className="home-hero">
        <div className="home-intro">
          <p className="eyebrow">Workspace · {workspace.name}</p>
          <h2>A calmer<br /><em>workspace.</em></h2>
          <p>
            Talk to {primaryName} about anything: it owns the workspace, routes work to the
            team, and keeps the ambient loop quiet. Siblings do the work, and each declares
            the events that wake it and the capabilities injected into its sessions.
          </p>
          <div className="home-hero-actions">
            <button type="button" className="btn btn-primary" onClick={onOpenRoom}>Talk to {primaryName}</button>
            <button type="button" className="btn" onClick={onOpenBots}>Configure bots</button>
          </div>
        </div>

        <div className="primary-surface" data-testid="workspace-surface">
          <div className="primary-surface-head">
            <span className="mono">A2UI · workspace surface</span>
            <span className="led"><i aria-hidden="true" />live</span>
          </div>
          <A2uiSurfaceView surface={surface} onAction={surfaceAction} />
        </div>
      </section>

      <ErrorLine>{failure}</ErrorLine>

      <div className="home-grid">
        <div className="side-stack">
          <section>
            <div className="page-intro">
              <div><h3>Bots</h3><p>Each bot declares the events that wake it and the capabilities injected into its sessions.</p></div>
              <button type="button" className="btn btn-small" onClick={onOpenBots}>Manage</button>
            </div>
            <div className="team-tree" data-testid="home-bots">
              {agents.length === 0 ? <div className="empty-line">No bots yet. Create one from Bots.</div> : (
                <>
                  {primary && (
                    <div className="tree-branch">
                      <TreeRow agent={primary} primary onTalk={onOpenRoom} onConfigure={onOpenBots} />
                      {agents.some((child) => child.parent === primary.id) && (
                        <div className="tree-children">
                          {agents.filter((child) => child.parent === primary.id).map((child) => (
                            <TreeRow key={child.id} agent={child} child onTalk={onOpenRoom} onConfigure={onOpenBots} />
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {siblings.map((agent) => {
                    const children = agents.filter((child) => child.parent === agent.id);
                    return (
                      <div className="tree-branch" key={agent.id}>
                        <TreeRow agent={agent} onTalk={onOpenRoom} onConfigure={onOpenBots} />
                        {children.length > 0 && (
                          <div className="tree-children">
                            {children.map((child) => (
                              <TreeRow key={child.id} agent={child} child onTalk={onOpenRoom} onConfigure={onOpenBots} />
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {orphans.map((agent) => (
                    <TreeRow key={agent.id} agent={agent} onTalk={onOpenRoom} onConfigure={onOpenBots} />
                  ))}
                </>
              )}
            </div>
          </section>

          <section>
            <div className="page-intro">
              <div><h3>Recent activity</h3><p>Typed results, not a transcript.</p></div>
            </div>
            {feed.length === 0 ? <div className="empty-line">No activity yet.</div> : (
              <div className="activity-list" data-testid="home-feed">
                {feed.map((item) => (
                  <button
                    key={item.seq}
                    type="button"
                    className="activity-row"
                    onClick={() => item.task ? onOpenTask(item.task) : undefined}
                  >
                    <span className="bot-orb">{item.kind.slice(0, 1).toUpperCase()}</span>
                    <div className="activity-main">
                      <strong>{item.kind} · {shortId(item.agent)}</strong>
                      <p>{item.text}</p>
                    </div>
                    <time>{formatTime(item.at)}</time>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>

        <div className="side-stack">
          <section className="panel">
            <div className="panel-title">Needs you</div>
            {attention.length === 0 ? <div className="sub-empty">Nothing is waiting on you.</div> : attention.map((item) => (
              <div className="need-card" key={item.id}>
                <strong>{item.question}</strong>
                <p>{item.kind} · {formatTime(item.createdAt)}</p>
                <div className="card-options">
                  {(item.options ?? []).slice(0, 3).map((option) => (
                    <button key={option} type="button" className="btn btn-small" onClick={() => void answer(item.id, option)}>{option}</button>
                  ))}
                  {(!item.options || item.options.length === 0) && (
                    <button type="button" className="btn btn-small" onClick={() => item.task ? onOpenTask(item.task) : undefined}>Open task</button>
                  )}
                </div>
              </div>
            ))}
          </section>

          <section className="panel">
            <div className="panel-title">Next up</div>
            {next.length === 0 ? <div className="sub-empty">No scheduled runs.</div> : next.map((trigger) => (
              <div className="next-row" key={trigger.id}>
                <div>
                  <strong>{trigger.kind === "schedule" ? trigger.action?.kind === "task" ? trigger.action.goal : trigger.kind : trigger.kind}</strong>
                  <div><span>{trigger.kind} · {trigger.nextFireAt ? formatTime(trigger.nextFireAt) : "—"}</span></div>
                </div>
                <span className="pill">{trigger.enabled ? "live" : "off"}</span>
              </div>
            ))}
          </section>
        </div>
      </div>
    </div>
  );
}

function TreeRow({ agent, primary = false, child = false, onTalk, onConfigure }: {
  agent: Agent;
  primary?: boolean;
  child?: boolean;
  onTalk: () => void;
  onConfigure: () => void;
}) {
  const subscriptions = agent.subscriptions.filter((sub) => sub.enabled).length;
  return (
    <div className={`tree-row${primary ? " tree-primary" : ""}${child ? " tree-child" : ""}`}>
      <span className="bot-orb">{agent.name.slice(0, 1).toUpperCase()}</span>
      <div className="tree-main">
        <strong>{agent.name}{primary && <span className="pill">primary</span>}</strong>
        <span>@{agent.chat.handles[0]} · {agent.state} · {subscriptions} subs · {agent.skills.length} skills · {agent.plugins.length} plugins</span>
      </div>
      <div className="tree-actions">
        <button type="button" className="btn btn-small" onClick={onTalk}>Talk</button>
        <button type="button" className="btn btn-small" onClick={onConfigure}>Configure</button>
      </div>
    </div>
  );
}
