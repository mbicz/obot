# obot playbook

The workflow designed under `/figure-it-out`. Read this first. `ARCHITECTURE.md` is the target design, `RESEARCH.md` covers prior art, and `DECISIONS.md` is the decision trail.

## A. Frame

### Goal

Stop being the cron. The inner loops already work: an ACP session started as an async task, which completes a PR, awaits GitHub responses through plugins, and can be steered. What's missing is the **outer loop**. It should:

- run **ambient bots** on a schedule, each with its own identity and with memory kept outside the ACP session and passed in by reference;
- let a **coder bot** watch many coding sessions and orchestrate feature delivery;
- keep every inner loop going: consistent schedules, recovery when they get killed, steering that's never lost;
- route events (Slack, GitHub, webhooks with CEL) to the task that owns them, or decide;
- stay inference-agnostic: everything downstream is ACP, with Paseo usable as one broker among others;
- show it through a thin, ambient-first web UI: a feed and needs-you lane first, sessions only on demand;
- keep context forever and apply it cheaply to different roles, with compaction and handoff controlled by obot, outside the session.

### Definition of done (falsifiable)

Done means every one of these holds over **5 consecutive working days** on my real repos and Slack. Each is measured from obot's store, not from agent self-reports.

| # | Predicate | Measured by |
|---|---|---|
| D1 | Zero manual wake-ups of an orchestrator or reviewer session | omp/archive prompt history vs. the P0 baseline |
| D2 | Every PR opened in a watched repo gets a reviewer verdict within 15 min p95 | reviewer `task` rows joined to `pull_request.opened` entries |
| D3 | A Slack message linking an open PR, with no @mention, reaches that PR's task within 60 s, and a disposition follows within 10 min | `event` entries → `input` entries → `disposition` entries |
| D4 | 0 posts where policy disallows; bots/CI never authorize work | `act` broker audit vs. compiled policy |
| D5 | Every session starts from a Brief ≤ its role's budget; no transcript is ever replayed; every brief rebuilds byte-identically from the ledger | brief log + replay check |
| D6 | Router spend ≤ budget (start $2/day), p95 decision ≤ 5 s | decision-model usage log |
| D7 | Ambient: I open ≤ 3 sessions per day, each from a feed card; every task shows state, last disposition and last activity | UI click log + `task`/`run` tables |
| D8 | Every killed or crashed run is running again or `failed` with Attention within 5 min; 0 lost inputs; 0 blind replays of uncertain actions; 0 duplicate scheduled tasks | `run` / `input` / `act` tables |
| D9 | Long tasks survive rollovers: across ≥ 10 real rollovers I never re-explain anything to an agent, and every contradicted checkpoint claim reaches Needs-you | owner labels on post-rollover turns; `checkpoint.verification` vs attention |

### Scope (rough)

| Unit | Size | State |
|---|---|---|
| Supervisor on Task / Run / Session: leases, dispositions, input lifecycle, schedules, recovery, liveness | 1.5–2 k LOC | **S2 seed verified** (7 tests + real omp kill/resume); contract `contract/obot.ts` |
| Context engine: ledger, notes, compiler, delta, checkpoint, rollover, consolidation | 1.5 k LOC | **S3 seed verified** (10 backtests + real omp → opencode rollover) |
| Agent MCP tools (report / checkpoint / propose_memory / recall / open / spawn_task / send_input / subscribe / schedule_check / ask / act) + credential broker | 1–1.5 k LOC | contract typed |
| Thin web UI: feed, needs-you, tasks, memory, session drill-down | 2–3 k LOC | designed |
| Intake: Slack socket, GitHub webhooks/poll, CEL fast path, subscriptions | 2 k LOC | **S0 verified** (CEL + correlation routing) |
| Router (decision model) + eval harness | 1–2 k LOC + 200+ labeled events | needs an event export to label |
| Consolidation role (dream) driven by a real model | 0.5 k LOC | adoption rules verified in S3 B4 |
| Remote runner (BYOM); Paseo broker adapter | 0.5–1 k LOC | Paseo seam shown in S1 |

That's about 10–13 k LOC.

### Rigor: high

There are two one-way doors. Agents act on untrusted Slack/GitHub text with real credentials, and the outer loop's semantics (what "recovered", "delivered" and "due" mean) are hard to change once bots depend on them. Rigor here means gates and artifacts:

- deterministic tests against a fake ACP agent for every recovery path;
- real-agent kill smokes;
- observe-mode before auto-mode for every proactive policy;
- a credential broker;
- verdicts read VERIFIED / NOT VERIFIED / INCONCLUSIVE.

The UI is reversible and gets less rigor.

### Gap recorded

`figure-it-out` says to read the Principles section of the `poteto-mode` skill first. That skill isn't installed on this machine. This playbook follows the principles stated inline in `figure-it-out`.

## B. Designed workflow

Phases are ordered by what removes me as the cron soonest. The router's quality is still unknown, but it isn't on that path: deterministic triggers are enough for D1/D2. So the router eval runs in parallel.

```mermaid
flowchart LR
  S0[S0 CEL fast path ✅] --> P4
  S2[S2 outer loop ✅] --> P1[P1 contract core:\nsupervisor + context engine + MCP tools]
  S3[S3 context engine ✅] --> P1
  P0[P0 baseline + event corpus] --> P5
  P1 --> P2[P2 coder + reviewer bots\nremove the cron]
  P1 --> P3[P3 thin web UI]
  P1 --> P4[P4 intake + routing]
  P4 --> P5[P5 router eval → proactive\nobserve → auto]
  P1 --> P6[P6 memory: tools, recall, dream]
  P1 --> P7[P7 remote runner; Paseo adapter]
  P2 & P3 & P5 & P6 --> P9[P9 5-day run: D1–D9]
```

| Phase | Hypothesis / unit | Gate (VERIFIED when) | Fan-out |
|---|---|---|---|
| **S0** ✅ | CEL over normalized envelopes + correlation keys route a Slack PR comment to the PR's loop without a model call | `spikes/event-core`: 9/9; caught and gated the RE2 `(?i)` runtime failure | done |
| **S1** ✅ | Paseo can serve as a downstream broker | `spikes/paseo-hands`: spawn, steer, label lookup, hidden background agents | done; adapter only (DECISIONS #17) |
| **S2** ✅ | A small supervisor keeps ACP inner loops going: schedules, memory by reference, orchestration, recovery | `spikes/outer-loop`: 7/7 × 5 runs; real `omp acp` SIGKILL → resume of the same session id. Found that omp loses a request killed early → `inflight` re-send (DECISIONS #20) | done |
| **S3** ✅ | Ledger-as-truth + compiled briefs + external rollover gives forever context, cheap per role | `spikes/context-engine`: B1–B10 green ×3; real `omp acp` → checkpoint → `opencode acp` fresh session answered every fact correctly, ×2. Added checkpoint `assert` and the "rebuild from ledger alone" invariant | done |
| **P0** | Baseline exists | manual orchestrator/reviewer wake-ups per day over the last 30 days (omp archive); ≥ 200 real Slack + GitHub events recorded | solo |
| **P1** | The contract runs for real | implement `contract/obot.ts` on SQLite: supervisor on Task/Run/Session (lease, disposition, input lifecycle), context engine from S3, MCP agent tools served to the session. Gates: a chaos test SIGKILLs random agents across ≥ 100 turns and ≥ 10 tasks with D8 holding; B11–B14 executed; D5 replay check; rollover with the MCP `checkpoint` tool on two real runtimes | solo; freezes the contract |
| **P2** | Deterministic agents remove the cron | the orchestrator role re-plans and steers child tasks on events and `schedule_check`; the reviewer role fires on `pull_request.opened`/`synchronize`. D1/D2 measured over 2 days | after P1 |
| **P3** | Ambient UI is enough | D7; replying in the feed becomes an Input; a failed run shows as an Attention card; session drill-down shows tool calls + diffs from the recorded ACP stream | worktree A |
| **P4** | Events reach owning tasks | D3 on recorded corpus replay + live Slack; `subscribe` from a task routes later events to it | worktree B |
| **P5** | A decision model routes candidates well enough | on the labeled corpus: spawn precision ≥ 0.9, ask-me recall ≥ 0.9, p95 ≤ 5 s, D6. Clef vs Jev vs a small chat model. INCONCLUSIVE if < 30 positives. Each policy then runs ≥ 3 days in observe; promoted at ≥ 90 % agreement | worktree C |
| **P6** | Consolidated memory beats transcripts | D5; a decision from 7 days ago is recalled in another task through note citations; a model-driven consolidation passes the S3 adoption rules and is shown as a staged change in the UI | worktree D |
| **P7** | Runners are pluggable | the same bot runs via local stdio, a remote runner and the Paseo adapter with an identical store trail | worktree E |
| **P9** | The whole thing holds | D1–D9 for 5 consecutive working days | solo |

Parallelism is only across seams, once P1 freezes the contract (`contract/obot.ts`: Task/Run/Session rows, Runner port, MCP tool schemas, entry kinds). Mechanical units (UI views, intake sources) run at medium reasoning. Recovery semantics, context compilation, authority and router prompts run at high.

## C. Loop discipline

Each unit is an experiment. State the hypothesis, make the smallest change, measure against the gate on the real artifact, then keep it or revert it. Delegated units are paired with a judge that reads the artifact (store rows, the rendered UI, a PR), never the worker's summary. If a gate passes suspiciously easily, check the observation method first.

## D. Trail

`DECISIONS.md` gets a row as each step lands. Spikes record their hypothesis and result in their own README.

## E. Hand-back check

The final check runs D1–D9 against the live system, not the harness. A recurring correction becomes a gate: S0's regex check, S2's `inflight` re-send with its test "a request the agent lost when killed is re-sent on resume", and S3's brief-rebuild invariant.
