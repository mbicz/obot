import { useState, type FormEvent } from "react";
import type { Agent, Role, Task, Trigger, Workspace } from "../../../../contract/index.ts";
import { checkTrigger, eventTrigger, scheduleTrigger, webhookTrigger, type ApiClient, type TriggerWithNext } from "../api.ts";
import { Empty, ErrorLine, StateBadge, formatTime, shortId, usePolling } from "../ui.tsx";

type TriggerKind = "schedule" | "event" | "check" | "webhook";

export function SchedulesPage({ api, workspace, epoch, onChanged }: { api: ApiClient; workspace: Workspace; epoch: number; onChanged: () => void }) {
  const [triggers, setTriggers] = useState<TriggerWithNext[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [kind, setKind] = useState<TriggerKind>("schedule");
  const [goal, setGoal] = useState("");
  const [cron, setCron] = useState("*/15 * * * *");
  const [tz, setTz] = useState("UTC");
  const [when, setWhen] = useState("e.kind == \"message\"");
  const [taskId, setTaskId] = useState("");
  const [checkAt, setCheckAt] = useState(() => new Date(Date.now() + 3600_000).toISOString());
  const [reason, setReason] = useState("Follow up");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = async () => {
    const [triggerPage, agentPage, taskPage] = await Promise.all([api.triggers(workspace.id), api.agents(workspace.id), api.tasks(workspace.id)]);
    setTriggers(triggerPage.data);
    setAgents(agentPage.data);
    setTasks(taskPage.data);
    if (!taskId && taskPage.data[0]) setTaskId(taskPage.data[0].id);
  };
  const polling = usePolling(load, 4000, [workspace.id, epoch]);
  const worker = agents.find((agent) => agent.id !== workspace.coordinator && agent.state === "active");
  const role = "role_worker" as Role["id"];

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setError(undefined);
    setNotice(undefined);
    try {
      let trigger: Trigger;
      if (kind === "check") {
        if (!taskId) throw new Error("Create a task before adding a check trigger");
        trigger = checkTrigger(workspace.id, taskId as Task["id"], reason, checkAt);
      } else {
        if (!worker) throw new Error("No active execution worker in this workspace");
        if (!goal.trim()) throw new Error("A goal is required");
        if (kind === "schedule") trigger = scheduleTrigger(workspace.id, worker.id, role, goal.trim(), cron, tz);
        else if (kind === "event") trigger = eventTrigger(workspace.id, worker.id, role, goal.trim(), when);
        else trigger = webhookTrigger(workspace.id, worker.id, role, goal.trim());
      }
      await api.putTrigger(trigger);
      setGoal("");
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const runAction = async (trigger: TriggerWithNext, action: "fire" | "rotateSecret" | "delete") => {
    setError(undefined);
    setNotice(undefined);
    try {
      if (action === "fire") await api.fireTrigger(trigger.id);
      else if (action === "rotateSecret") setNotice((await api.rotateSecret(trigger.id)).url);
      else await api.deleteTrigger(trigger.id);
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <div className="content-page">
      <div className="page-intro"><div><div className="page-title"><h2>Schedules & triggers</h2><span className="count-pill">{triggers.length}</span></div><p>Cron, CEL events, task checks and signed webhook entry points.</p></div></div>
      <form className="creation-panel" onSubmit={create} data-testid="schedule-form">
        <div className="field-row">
          <div className="field">
            <label htmlFor="schedule-kind">Trigger</label>
            <select id="schedule-kind" data-testid="schedule-kind" value={kind} onChange={(e) => setKind(e.target.value as TriggerKind)}>
              <option value="schedule">Schedule</option><option value="event">Event (CEL)</option><option value="check">Task check</option><option value="webhook">Webhook</option>
            </select>
          </div>
          {kind !== "check" && (
            <div className="field">
              <label htmlFor="schedule-goal">Goal for each firing</label>
              <input id="schedule-goal" data-testid="schedule-goal" value={goal} placeholder="What should the bot do?" onChange={(e) => setGoal(e.target.value)} />
            </div>
          )}
        </div>
        {kind === "schedule" && (
          <div className="field-row">
            <div className="field">
              <label htmlFor="schedule-cron">Cron</label>
              <input id="schedule-cron" data-testid="schedule-cron" value={cron} aria-label="Cron schedule" placeholder="*/15 * * * *" onChange={(e) => setCron(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="schedule-tz">Timezone</label>
              <input id="schedule-tz" value={tz} aria-label="Timezone" onChange={(e) => setTz(e.target.value)} />
            </div>
          </div>
        )}
        {kind === "event" && (
          <div className="field">
            <label htmlFor="schedule-when">When</label>
            <input id="schedule-when" value={when} aria-label="CEL condition" placeholder={'e.kind == "pull_request"'} onChange={(e) => setWhen(e.target.value)} />
          </div>
        )}
        {kind === "check" && (
          <>
            <div className="field-row">
              <div className="field">
                <label htmlFor="schedule-task">Task</label>
                <select id="schedule-task" value={taskId} onChange={(e) => setTaskId(e.target.value)}>{tasks.map((task) => <option key={task.id} value={task.id}>{task.goal}</option>)}</select>
              </div>
              <div className="field">
                <label htmlFor="schedule-at">Check at</label>
                <input id="schedule-at" value={checkAt} aria-label="Check time" onChange={(e) => setCheckAt(e.target.value)} />
              </div>
            </div>
            <div className="field">
              <label htmlFor="schedule-reason">Why</label>
              <input id="schedule-reason" value={reason} aria-label="Check reason" onChange={(e) => setReason(e.target.value)} />
            </div>
          </>
        )}
        <button className="btn btn-primary" data-testid="schedule-create">Create {kind} trigger</button>
      </form>
      <ErrorLine>{error ?? polling.error}</ErrorLine>
      {notice && <div className="notice-line">Webhook URL: <code>{notice}</code></div>}
      <div className="item-list" data-testid="schedules-list">
        {triggers.length === 0 ? <Empty loading={polling.loading}>No schedules or triggers.</Empty> : triggers.map((trigger) => (
          <article className="item-card horizontal" key={trigger.id} data-testid="schedule-row">
            <div className="item-main"><span className="item-top"><StateBadge state={trigger.kind} /><span className={trigger.enabled ? "text-ok" : "text-muted"}>{trigger.enabled ? "enabled" : "disabled"}</span></span><span className="item-title">{describe(trigger)}</span><span className="item-meta">{shortId(trigger.id)} · next {trigger.nextFireAt ? formatTime(trigger.nextFireAt) : "manual"}</span></div>
            <div className="item-actions"><button className="btn btn-small" onClick={() => void runAction(trigger, "fire")}>Fire now</button>{trigger.kind === "webhook" && <button className="btn btn-small" onClick={() => void runAction(trigger, "rotateSecret")}>Rotate secret</button>}<button className="btn btn-small btn-danger" onClick={() => void runAction(trigger, "delete")}>Delete</button></div>
          </article>
        ))}
      </div>
    </div>
  );
}

function describe(trigger: TriggerWithNext): string {
  switch (trigger.kind) {
    case "schedule": return `${trigger.cron} (${trigger.tz}) → ${trigger.action.kind === "task" ? trigger.action.goal : trigger.action.kind}`;
    case "event": return `${trigger.when} → ${trigger.action?.kind === "task" ? trigger.action.goal : "router"}`;
    case "check": return `${trigger.reason} at ${trigger.at}`;
    case "webhook": return `Webhook → ${trigger.action.kind === "task" ? trigger.action.goal : trigger.action.kind}`;
    case "intent": return trigger.remind;
  }
}
