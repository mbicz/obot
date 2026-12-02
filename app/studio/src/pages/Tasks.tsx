import { useEffect, useState, type FormEvent } from "react";
import type { Run, Task, Workspace } from "../../../../contract/index.ts";
import type { ApiClient, TaskBrief, TaskDetail, TranscriptEntry } from "../api.ts";
import { Empty, ErrorLine, StateBadge, count, formatTime, humanize, shortId, usePolling } from "../ui.tsx";

interface TasksPageProps {
  api: ApiClient;
  workspace: Workspace;
  selectedTask?: Task["id"];
  onSelectTask: (task?: Task["id"]) => void;
  epoch: number;
  onChanged: () => void;
}

export function TasksPage({ api, workspace, selectedTask, onSelectTask, epoch, onChanged }: TasksPageProps) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [goal, setGoal] = useState("");
  const [input, setInput] = useState("");
  const [until, setUntil] = useState("");
  const [maxRounds, setMaxRounds] = useState("5");
  const [priority, setPriority] = useState<Task["priority"]>("normal");
  const [detail, setDetail] = useState<TaskDetail>();
  const [brief, setBrief] = useState<TaskBrief>();
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [agentNames, setAgentNames] = useState<Record<string, string>>({});

  const load = async () => {
    const page = await api.tasks(workspace.id);
    setTasks([...page.data].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  };
  const polling = usePolling(load, 1500, [workspace.id, epoch]);

  // Names make a task row readable; the roster is metadata, not part of the
  // task load, so a failed lookup falls back to the short id.
  useEffect(() => {
    let cancelled = false;
    void api.agents(workspace.id).then((page) => {
      if (!cancelled) setAgentNames(Object.fromEntries(page.data.map((agent) => [agent.id, agent.name])));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [api, workspace.id]);
  const agentLabel = (id: string): string => agentNames[id] ?? shortId(id);

  // On one-column layouts the selected task is rendered above the list, so
  // bring the inspector into view instead of leaving the owner at the row.
  useEffect(() => {
    if (!selectedTask) return;
    if (!window.matchMedia("(max-width: 1020px)").matches) return;
    document.querySelector(".page-body")?.scrollTo({ top: 0 });
  }, [selectedTask]);

  useEffect(() => {
    if (!selectedTask) {
      setDetail(undefined);
      setBrief(undefined);
      setTranscript([]);
      return;
    }
    let cancelled = false;
    // A failed detail load retries until it lands, so a brief outage does not
    // leave the inspector stuck on an error the owner cannot clear.
    let loaded = false;
    const loadDetail = async (): Promise<void> => {
      try {
        const [next, nextBrief] = await Promise.all([api.task(selectedTask), api.taskBrief(selectedTask)]);
        if (cancelled) return;
        setDetail(next);
        setBrief(nextBrief);
        setError(undefined);
        loaded = true;
        const latest = next.runs[0];
        const entries = latest ? (await api.transcript(latest.id)).data : [];
        if (!cancelled) setTranscript(entries);
      } catch (cause) {
        if (!cancelled) setError(String(cause));
      }
    };
    void loadDetail();
    const retry = setInterval(() => { if (!loaded) void loadDetail(); }, 2_000);
    return () => { cancelled = true; clearInterval(retry); };
  }, [api, selectedTask, epoch]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!goal.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const rounds = Math.max(1, Math.floor(Number(maxRounds) || 1));
      const task = await api.createTask({
        workspace: workspace.id,
        role: "role_worker",
        goal: goal.trim(),
        priority,
        input: input.trim() || undefined,
        env: until.trim()
          ? { "obot.loop.until": until.trim(), "obot.loop.max": String(rounds), "obot.loop.round": "0" }
          : undefined,
      });
      setGoal("");
      setInput("");
      setUntil("");
      onSelectTask(task.id);
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const action = async (task: Task, verb: "cancel" | "pause" | "resume" | "follow" | "rollover") => {
    setError(undefined);
    try {
      await api.taskAction(task.id, verb, verb === "follow" ? { follow: !task.followed } : verb === "cancel" ? { reason: "Cancelled in Studio" } : undefined);
      await load();
      if (selectedTask === task.id) {
        setDetail(await api.task(task.id));
      }
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <div className="tasks-page">
      <div className="page-intro">
        <div>
          <div className="page-title"><h2>Tasks</h2><span className="count-pill">{tasks.length}</span></div>
          <p>Durable outcomes with leased runs and typed dispositions.</p>
        </div>
      </div>
      <div className="split-page">
      <section className="list-column">
        <form className="stack-form" onSubmit={create}>
          <div className="field">
            <label htmlFor="task-goal">Goal</label>
            <input id="task-goal" data-testid="task-goal" value={goal} placeholder="What should an agent accomplish?" onChange={(e) => setGoal(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="task-input">First input <span className="field-optional">optional</span></label>
            <input id="task-input" data-testid="task-input" value={input} placeholder="Context or a link to start with" onChange={(e) => setInput(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="task-until">Keep going until <span className="field-optional">optional</span></label>
            <input id="task-until" data-testid="task-until" value={until} placeholder="A stop condition, e.g. CI is green" onChange={(e) => setUntil(e.target.value)} />
          </div>
          <div className="field-row task-form-fields">
            <div className="field">
              <label htmlFor="task-priority">Priority</label>
              <select id="task-priority" value={priority} onChange={(e) => setPriority(e.target.value as Task["priority"])}>
                {(["low", "normal", "high", "urgent"] as const).map((value) => <option key={value}>{value}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="task-rounds">Max rounds</label>
              <input id="task-rounds" aria-label="Maximum loop rounds" data-testid="task-rounds" value={maxRounds} inputMode="numeric" placeholder="5" onChange={(e) => setMaxRounds(e.target.value)} />
            </div>
          </div>
          <button className="btn btn-primary" data-testid="task-create" disabled={busy || !goal.trim()}>Create task</button>
        </form>
        <ErrorLine>{error ?? polling.error}</ErrorLine>
        <div className="item-list" data-testid="tasks-list">
          {tasks.length === 0 ? <Empty loading={polling.loading}>No tasks yet. Create one above.</Empty> : tasks.map((task) => (
            <article key={task.id} className={`item-card ${selectedTask === task.id ? "selected" : ""}`} data-testid="task-row">
              <button type="button" className="item-main" onClick={() => onSelectTask(task.id)}>
                <span className="item-top"><StateBadge state={task.state} /><span className="item-priority">{task.priority}</span><span className="item-time">{formatTime(task.updatedAt)}</span></span>
                <span className="item-title">{task.goal}</span>
                <span className="item-meta">{agentLabel(task.agent)} · {count(task.usage.runs, "run")} · {task.followed ? "following" : "not followed"}{loopLabel(task) ? ` · ${loopLabel(task)}` : ""}</span>
              </button>
              <div className="item-actions">
                {(["queued", "running", "waiting"] as Task["state"][]).includes(task.state) && <button className="btn btn-small" onClick={() => void action(task, "pause")}>Pause</button>}
                {(["paused", "blocked", "failed"] as Task["state"][]).includes(task.state) && <button className="btn btn-small" onClick={() => void action(task, "resume")}>Resume</button>}
                <button className="btn btn-small" onClick={() => void action(task, "follow")}>{task.followed ? "Unfollow" : "Follow"}</button>
                <button className="btn btn-small" onClick={() => void action(task, "rollover")}>Restart</button>
                {task.state !== "done" && task.state !== "cancelled" && <button className="btn btn-small btn-danger" onClick={() => void action(task, "cancel")}>Cancel</button>}
              </div>
            </article>
          ))}
        </div>
      </section>
      <TaskInspector detail={detail} brief={brief} transcript={transcript} agent={detail ? agentLabel(detail.agent) : ""} onClose={() => onSelectTask(undefined)} />
      </div>
    </div>
  );
}

function TaskInspector({ detail, brief, transcript, agent, onClose }: {
  detail?: TaskDetail;
  brief?: TaskBrief;
  transcript: TranscriptEntry[];
  agent: string;
  onClose: () => void;
}) {
  if (!detail) return <aside className="inspector"><Empty>Select a task for runs, session and transcript.</Empty></aside>;
  return (
    <aside className="inspector" data-testid="task-detail" title={detail.id}>
      <div className="inspector-head"><div><StateBadge state={detail.state} /><h3>{detail.goal}</h3></div><button className="icon-btn" onClick={onClose} aria-label="Close task">×</button></div>
      <p className="item-meta">{agent} · {humanize(detail.role)}</p>
      {loopLabel(detail) && <div className="key-value"><span>Loop</span><span>{loopLabel(detail)}</span></div>}
      {detail.session && <div className="key-value"><span>Session</span><span>{shortId(detail.session.ref)} · {detail.session.runtime.kind}</span></div>}

      {brief && (
        <details className="task-truth" data-testid="task-brief">
          <summary>Brief <span className="meta-faint">{brief.entries.length} entries</span></summary>
          <div className="key-value"><span>Goal</span><span>{brief.goal}</span></div>
          <div className="key-value"><span>State</span><span>{brief.state}</span></div>
          <div className="key-value"><span>Role</span><span>{humanize(brief.role)}</span></div>
          <h4>Contracts</h4>
          {brief.contracts.length === 0 ? <Empty>No completion contract.</Empty> : brief.contracts.map((contract, index) => (
            <div className="key-value" key={index}><span>{contract.kind}</span><code>{JSON.stringify(contract)}</code></div>
          ))}
          <h4>Subscriptions</h4>
          {brief.subscriptions.length === 0 ? <Empty>No thread subscriptions.</Empty> : (
            <div className="profile-chips">{brief.subscriptions.map((thread) => <code key={thread}>{thread}</code>)}</div>
          )}
          <h4>Recent entries</h4>
          {brief.entries.length === 0 ? <Empty>No entries.</Empty> : brief.entries.slice(-8).map((entry) => (
            <div className="transcript-entry" key={entry.seq}><span>{entry.kind}</span><pre>{entry.text}</pre></div>
          ))}
          <h4>Memory</h4>
          {brief.memory.length === 0 ? <Empty>No workspace notes.</Empty> : brief.memory.map((note) => (
            <div className="key-value" key={note.id}><code>{note.path}</code><span>{note.text}</span></div>
          ))}
        </details>
      )}

      {detail.children.length > 0 && (
        <details className="task-truth" data-testid="task-children">
          <summary>Children <span className="meta-faint">{detail.children.length}</span></summary>
          {detail.children.map((child) => (
            <div className="key-value" key={child.id}><StateBadge state={child.state} /><span>{child.goal}</span></div>
          ))}
        </details>
      )}

      <h4>Runs</h4>
      <div className="run-list">
        {detail.runs.length === 0 ? <Empty>No runs yet.</Empty> : detail.runs.map((run) => <RunRow key={run.id} run={run} />)}
      </div>
      <h4>Latest transcript</h4>
      <div className="transcript-list">
        {transcript.length === 0 ? <Empty>No transcript entries.</Empty> : transcript.map((entry) => (
          <div className="transcript-entry" key={entry.seq}><span>{entry.kind}</span><pre>{entry.text}</pre></div>
        ))}
      </div>
    </aside>
  );
}

function RunRow({ run }: { run: Run }) {
  return <div className="run-row"><span className="mono">{shortId(run.id)}</span><span>{run.reason}</span><StateBadge state={run.disposition?.kind ?? run.state} /><span>attempt {run.attempt}</span><span>{formatTime(run.startedAt)}</span></div>;
}

function loopLabel(task: Task): string | undefined {
  const until = task.env?.["obot.loop.until"];
  if (!until) return undefined;
  const round = task.env?.["obot.loop.round"] ?? "0";
  const max = task.env?.["obot.loop.max"] ?? "?";
  return `round ${round}/${max} until ${until}`;
}
