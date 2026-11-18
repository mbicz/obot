# obot playbook

The workflow designed under `/figure-it-out`. Read this first. `ARCHITECTURE.md` is the target design, `RESEARCH.md` covers prior art, and `DECISIONS.md` is the decision trail.

## A. Frame

### Goal

Stop being the cron. The inner loops already work: an ACP session started as an async task, which completes a PR, awaits GitHub responses through plugins, and can be steered. What's missing is the **outer loop**. It should:

- run **ambient bots** on a schedule, each with its own identity and with memory kept outside the ACP session and passed in by reference;
- let a **coder bot** watch many coding sessions and orchestrate feature delivery;
- keep every inner loop going: consistent schedules, recovery when they get killed, steering that's never lost;
- route events (Slack, GitHub, webhooks with CEL) to the loop that owns them, or decide;
- stay inference-agnostic: everything downstream is ACP, with Paseo usable as one broker among others;
- show it through a thin, ambient-first web UI: a feed and bots first, sessions only on demand.

### Definition of done (falsifiable)

Done means every one of these holds over **5 consecutive working days** on my real repos and Slack. Each is measured from obot's store, not from agent self-reports.

| # | Predicate | Measured by |
|---|---|---|
| D1 | Zero manual wake-ups of an orchestrator or reviewer session | omp/archive prompt history vs. the P0 baseline |
| D2 | Every PR opened in a watched repo gets a reviewer verdict within 15 min p95 | `loop` rows joined to `pull_request.opened` events |
| D3 | A Slack message linking an open PR, with no @mention, reaches that PR's loop within 60 s, and a recorded disposition follows within 10 min | `event` + `loop` rows |
| D4 | 0 posts where policy disallows; bots/CI never authorize work | `act` broker audit vs. compiled policy |
| D5 | ≤ 8 KiB injected per session start; no transcript replayed into a prompt | prompt-assembly log |
| D6 | Router spend ≤ budget (start $2/day), p95 decision ≤ 5 s | decision-model usage log |
| D7 | Ambient: I open ≤ 3 sessions per day, each from a feed card; every loop is visible in the loops view with state, last report and last activity | UI click log + `loop` table |
| D8 | Every killed or crashed inner loop is either running again or `failed` with an Attention item within 5 min; 0 lost steers; 0 duplicate scheduled runs | `event` table: `exited` → `opened` / `failed` latency; inbox `delivered`; one loop per (bot, slot) |

### Scope (rough)

| Unit | Size | State |
|---|---|---|
| Outer loop: store, reconcile, schedules, recovery ladder, liveness | 1.5 k LOC | **S2 seed verified** (7 tests + real `omp acp` kill/resume) |
| Agent ↔ obot MCP tools (report / remember / recall / spawn / steer / subscribe / act) + credential broker | 1–1.5 k LOC | designed |
| Thin web UI: feed, bots, loops, session drill-down | 2–3 k LOC | designed |
| Intake: Slack socket, GitHub webhooks/poll, CEL fast path, subscriptions | 2 k LOC | **S0 verified** (CEL + correlation routing) |
| Router (decision model) + eval harness | 1–2 k LOC + 200+ labeled events | needs an event export to label |
| Memory consolidation (dream), recall chain | 1 k LOC | designed |
| Remote runner (BYOM); Paseo broker adapter | 0.5–1 k LOC | Paseo seam shown in S1 |

That's about 9–12 k LOC.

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
  S2[S2 outer loop ✅] --> P1[P1 outer loop core]
  P0[P0 baseline + event corpus] --> P5
  P1 --> P2[P2 coder + reviewer bots\nremove the cron]
  P1 --> P3[P3 thin web UI]
  P1 --> P4[P4 intake + routing]
  P4 --> P5[P5 router eval → proactive\nobserve → auto]
  P1 --> P6[P6 memory: tools, recall, dream]
  P1 --> P7[P7 remote runner; Paseo adapter]
  P2 & P3 & P5 & P6 --> P9[P9 5-day run: D1–D8]
```

| Phase | Hypothesis / unit | Gate (VERIFIED when) | Fan-out |
|---|---|---|---|
| **S0** ✅ | CEL over normalized envelopes + correlation keys route a Slack PR comment to the PR's loop without a model call | `spikes/event-core`: 9/9; caught and gated the RE2 `(?i)` runtime failure | done |
| **S1** ✅ | Paseo can serve as a downstream broker | `spikes/paseo-hands`: spawn, steer, label lookup, hidden background agents | done; adapter only (DECISIONS #17) |
| **S2** ✅ | A small supervisor keeps ACP inner loops going: schedules, memory by reference, orchestration, recovery | `spikes/outer-loop`: 7/7 × 5 runs; real `omp acp` SIGKILL → resume of the same session id. Found that omp loses a request killed early → `inflight` re-send (DECISIONS #20) | done |
| **P0** | Baseline exists | manual orchestrator/reviewer wake-ups per day over the last 30 days (omp archive); ≥ 200 real Slack + GitHub events recorded | solo |
| **P1** | The S2 seed survives chaos | a chaos test SIGKILLs random agents across ≥ 100 turns and ≥ 10 loops: D8 holds, inbox loss 0, duplicate runs 0. MCP tools replace text directives. The watchdog flags a loop with no activity for N min. Concurrency cap honored | solo; sets the contract |
| **P2** | Deterministic bots remove the cron | coder bot (schedule) re-plans and steers its loops; reviewer bot fires on `pull_request.opened`/`synchronize`. D1/D2 measured over 2 days | after P1 |
| **P3** | Ambient UI is enough | D7; replying in the feed steers a loop; a failed loop shows as an Attention card; session drill-down shows tool calls + diffs from the recorded ACP stream | worktree A |
| **P4** | Events reach owning loops | D3 on recorded corpus replay + live Slack; `subscribe` from a loop routes later events to it | worktree B |
| **P5** | A decision model routes candidates well enough | on the labeled corpus: spawn precision ≥ 0.9, ask-me recall ≥ 0.9, p95 ≤ 5 s, D6. Clef vs Jev vs a small chat model. INCONCLUSIVE if < 30 positives. Each policy then runs ≥ 3 days in observe; promoted at ≥ 90 % agreement | worktree C |
| **P6** | Distilled memory beats transcripts | D5; recalling a decision from 7 days ago in another loop works through `[mN]` ids; dream proposes a reviewable PR | worktree D |
| **P7** | Runners are pluggable | the same bot runs via local stdio, a remote runner and the Paseo adapter with an identical store trail | worktree E |
| **P9** | The whole thing holds | D1–D8 for 5 consecutive working days | solo |

Parallelism is only across seams, once P1 freezes the contract (Loop row, SessionBroker port, MCP tool schemas, event kinds). Mechanical units (UI views, intake sources) run at medium reasoning. Recovery semantics, authority and router prompts run at high.

## C. Loop discipline

Each unit is an experiment. State the hypothesis, make the smallest change, measure against the gate on the real artifact, then keep it or revert it. Delegated units are paired with a judge that reads the artifact (store rows, the rendered UI, a PR), never the worker's summary. If a gate passes suspiciously easily, check the observation method first.

## D. Trail

`DECISIONS.md` gets a row as each step lands. Spikes record their hypothesis and result in their own README.

## E. Hand-back check

The final check runs D1–D8 against the live system, not the harness. A recurring correction becomes a gate: S0's regex check, and S2's `inflight` re-send with its test "a request the agent lost when killed is re-sent on resume".
