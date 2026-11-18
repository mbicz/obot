# obot playbook

The workflow designed under `/figure-it-out`, written before any product code. Read this first. `ARCHITECTURE.md` is the target design, `RESEARCH.md` covers prior art and the answers to the open questions, and `DECISIONS.md` is the decision trail.

## A. Frame

### Goal

Stop being the cron. Today I wake an orchestrator by hand so it pushes workers, and I wake a reviewer by hand. Replace both with always-on agents that:

- consume events (Slack, GitHub, schedules, pollers, webhooks);
- each have their own intent ("soul"), skills, cheap distilled memory and policies;
- live in workspaces (personal, per-project, app);
- steer work without being asked, under written authority;
- delegate inference over ACP/AHP, or call a completions API directly;
- run on a server, with a thin web UI that can render code, diffs and generated UI.

### Definition of done (falsifiable)

Done means every one of these holds over **5 consecutive working days** on my real repositories and Slack, measured from obot's own event log and not from agent self-reports:

| # | Predicate | Measured by |
|---|---|---|
| D1 | Zero manual wake-ups of an orchestrator or reviewer session | omp/archive prompt history vs. the P0 baseline |
| D2 | Every PR opened in a watched repo gets a reviewer verdict within 15 min p95 | `ticket` rows joined to GitHub `pull_request.opened` triggers |
| D3 | A Slack message linking an open PR, with no @mention, reaches that PR's worker within 60 s, and a recorded disposition (steered / ignored / asked me) follows within 10 min | `disposition` + `report` rows |
| D4 | Agents post nowhere their policy disallows (0 violations), and bots/CI never authorize work | outbox audit vs. compiled policy |
| D5 | Injected memory is ≤ 8 KiB per session start; no raw transcript is replayed into a prompt | prompt-assembly log |
| D6 | Router spend ≤ a budget I set at P2 (start: $2/day), with p95 router decision ≤ 5 s | decision-model usage log |
| D7 | Ambient by default: in a working day I enter ≤ 3 sessions, every one from a feed card, and every worker session opens in Paseo web/mobile with tool calls and diffs rendered. No worker shows up in Paseo tabs or notifications unless I open it | feed click log + Paseo agent list (`background` flag) |

### Scope (rough)

| Unit | Size | Known blockers |
|---|---|---|
| Event core: envelope, sources, CEL gate, subscriptions, store | 2–3 k LOC | none; spike S0 is green |
| Router + eval harness | 1–2 k LOC + labeled corpus of 200+ events | needs a Slack/GitHub event export to label |
| Worker MCP tools (report / ask / subscribe / remember / act) + credential broker | 1–1.5 k LOC | steer delivery has no "read into history" receipt; use the next `report` as the ack |
| Memory (records, recall chain, dream) | 1 k LOC | none |
| Paseo SessionHost + router ACP shim | 1 k LOC | Paseo SDK is pre-1.0 (daemon 0.15 vs client 0.16 worked in S1) |
| Paseo plugin: feed/inbox screen, cards, `/obot` | 1.5–2.5 k LOC | plugin client bundles limited to host modules |
| Two migrated roles (orchestrator, reviewer) | prompts + skills | access to my existing skills |

That's about 9–12 k LOC. Using Paseo as the session layer removed the agent spawner, the session UI and the diff rendering. The lifted MIT domain core from `dsh-superagent-prototype` (about 3 k LOC plus tests) covers part of the event core and router.

### Rigor: high

Two one-way doors and a large blast radius:

1. **Substrate.** Greenfield vs. adopting AgentConnect (DECISIONS #2). This is a checkpoint for me.
2. **Authority model.** Agents act on untrusted Slack/GitHub text with my credentials. A prompt injection becomes a push to `main`.

Rigor here means gates and artifacts: a replay corpus with expected dispositions, observe-mode before auto-mode for every proactive policy, a credential broker so agents never see tokens, and verdicts that read VERIFIED / NOT VERIFIED / INCONCLUSIVE. The UI is reversible and gets less rigor.

### Gap recorded

`figure-it-out` says to read the Principles section of the `poteto-mode` skill first. That skill is not installed on this machine (searched `~/.omp`, `~/.claude/skills`, `.omp/skills`). This playbook follows the principles named inline in `figure-it-out` itself.

## B. Designed workflow

Riskiest unknown first. Harness before features. Each phase has a gate. A phase lands only when its gate reads VERIFIED on real artifacts.

```mermaid
flowchart LR
  P0[P0 baseline + harness] --> P1[P1 event core]
  P1 --> P2[P2 router eval]
  P1 --> P3[P3 Paseo SessionHost]
  P3 --> P4a[P4a deterministic roles:\nreviewer on PR, orchestrator on cron]
  P2 --> P5[P5 proactive policies\nobserve → auto]
  P4a --> P5
  P3 --> P6[P6 memory]
  P1 --> P7[P7 router chat: obot ACP provider]
  P7 --> P8[P8 Paseo plugin: feed + inbox]
  P5 --> P9[P9 watchdog + 5-day run]
  P6 --> P9
  P8 --> P9
```

| Phase | Hypothesis / unit | Gate (VERIFIED when) | Fan-out |
|---|---|---|---|
| **S0** ✅ | CEL over normalized Slack envelopes gives a fast path, and correlation keys route a Slack PR comment to the PR worker with no model call | `spikes/event-core` tests green (9/9). Found and gated a real defect: RE2 `(?i)` type-checks, then throws at runtime | done |
| **P0** | Baseline exists | Count of manual orchestrator/reviewer wake-ups per day over the last 30 days, from omp archive; a recorded corpus of ≥ 200 real Slack + GitHub events | solo |
| **P1** | Event core is durable and idempotent | Corpus replay twice gives the same dispositions; a process kill mid-batch loses nothing (SQLite effects/outbox pattern) | solo; sets the contract |
| **P2** | A light decision model can route candidates (deliver / spawn / ask-me / ignore) well enough | On the labeled corpus: spawn precision ≥ 0.9, ask-me recall ≥ 0.9, p95 ≤ 5 s, cost within D6. Compare Clef via LiteLLM `/v1/decisions`, Jev, and a small chat model. INCONCLUSIVE if the corpus has < 30 positive cases | worktree A |
| **S1** ✅ | obot can drive Paseo as the hands: spawn, steer-deliver, find by label, hide | `spikes/paseo-hands`: S1 (create → `ACK-SPAWN`, steer send → `ACK-DELIVER`, label lookup) and S1b (`background` hidden by default, listed with `includeBackground`, addressable by id) VERIFIED against the local daemon 0.15.0 with Codex. The OpenCode free model reported "Model unavailable" | done |
| **P3** | The Paseo SessionHost runs one background worker per ticket, in a worktree, with report/ask/subscribe tools over MCP | A real ticket completes end-to-end on a scratch repo; archive stops it; obot restart reattaches by `obot.ticket` label | worktree B |
| **P4a** | Deterministic roles remove the cron with no router | Reviewer fires on `pull_request.opened`; orchestrator fires on schedule + `check_suite.completed`. D1/D2 measured for 2 days | after P3 |
| **P5** | Proactive steering is safe | Each semantic policy runs in **observe** mode for ≥ 3 days ("would act" logged); I label the would-acts; promote to **auto** only at ≥ 90 % agreement | after P2+P4a |
| **P6** | Distilled memory beats transcripts | D5 holds; a recall test (ask about a decision from 7 days ago in another channel) succeeds through the ID chain | worktree C |
| **P7** | The router is a conversation, not a dashboard | Paseo lists provider `obot`; I can chat with the router from Paseo web and phone; an event produces a proactive feed row without me prompting | worktree D |
| **P8** | Ambient surface is enough | D7; Attention card approve/answer round-trips into a ticket; "Open session" lands on the right background worker | worktree D |
| **P9** | The whole thing holds | D1–D7 for 5 consecutive working days | solo |

Parallelism is only across seams: P2, P3, P6 and P7/P8 each get their own worktree once P1's contract (envelope, disposition, ticket, report) is frozen. Workers run at medium reasoning for mechanical units (sources, UI cards). The router prompt and the policy/authority code use high.

## C. Loop discipline

Each unit is an experiment. State the hypothesis, make the smallest change, measure against the gate on the real artifact, then keep it or revert it. Delegated units are paired with a judge that reads the artifact (event log, rendered UI, PR), never the worker's summary. If a gate passes suspiciously easily, check the observation method first.

## D. Trail

`DECISIONS.md` gets one row as each step lands. Spikes keep their hypothesis and result in their README.

## E. Hand-back check

The final check runs D1–D7 against the live system, not the harness. Any correction that recurs gets encoded as a gate, for example the regex portability check S0 added to `compileRules`.
