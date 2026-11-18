# obot architecture

The target design. `PLAYBOOK.md` gives the build order and gates, and `DECISIONS.md` explains why.

## What obot is

The **outer loop**. The inner loops already work: an ACP coding session that starts from an async task, opens a PR, awaits GitHub responses through plugins, and can be steered. What's missing is the layer that keeps many of them going without me:

- **Bots** with their own identity (soul, skills, policies), a schedule, and memory that lives *outside* any session.
- **Loops**: one inner loop each. A scheduled ambient **run** (one turn), or a long coding **session** that lives until it reports done. Loops form trees: a coder bot spawns worker loops and watches them.
- **Supervision**: schedules fire on time, dead sessions come back, crash loops stop and ask for help, and steering is never lost.
- **Routing**: events find the loop that owns them, or the router decides (spawn / deliver / ask me / ignore).

Everything about identity, memory, routing and the bot list is obot's. Inference stays behind ACP.

## Shape (AgentConnect-style split)

The planes follow [AgentConnect's architecture](https://github.com/agentconnect-md/agentconnect#architecture): a control plane that owns configuration and coordination, runners close to the workspaces that own sessions, and an optional relay for callback ingress. The code is not a fork (DECISIONS #2).

```mermaid
flowchart LR
  subgraph CP[obot control plane]
    REG[Bot registry\nsoul · skills · policies · schedule]
    SUP[Outer loop\nschedules · reconcile · recovery]
    RT[Router\nCEL fast path → decision model → ask me]
    MEM[(Memory records\n+ loop tree)]
    API[API + thin web UI\nfeed · bots · loops]
  end
  subgraph IN[Intake]
    SL[Slack socket mode]
    GH[GitHub webhooks / poll]
    WH[Webhooks + CEL]
  end
  IN --> RT
  RT --> SUP
  REG --> SUP
  SUP <--> MEM
  SUP -- SessionBroker port --> B1[Local stdio runner\nobot spawns the ACP agent]
  SUP -- SessionBroker port --> B2[Remote runner\non my machines]
  SUP -. optional .-> B3[Paseo daemon\nas ACP broker]
  B1 & B2 & B3 --> A[ACP agents\nomp · Claude Code · Codex · …]
  API --- SUP
  API --- MEM
```

| Plane | Owns | Doesn't own |
|---|---|---|
| **Control plane** (obot server, one process, SQLite) | bots, identity, schedules, memory, loop tree + state, routing, policy and authority, feed, API | agent processes, transcripts |
| **Runner** (a `SessionBroker` implementation) | spawning ACP agents near a workspace; stdio ↔ protocol | identity, memory, scheduling |
| **Relay** (optional, later) | webhook / callback ingress forwarded to the control plane | state |

## SessionBroker port

Everything obot needs from a runner. It maps 1:1 onto ACP, so any ACP agent works and any ACP host can be a runner:

| Operation | ACP | Notes |
|---|---|---|
| `open(bot) → {canLoad}` | spawn + `initialize` | `canLoad` = `agentCapabilities.loadSession` |
| `newSession(cwd)` / `loadSession(id, cwd)` | `session/new` / `session/load` | load is the resume path after a crash |
| `prompt(id, text) → {stopReason, text}` | `session/prompt` + `session/update` stream | every update is a liveness beat |
| `cancel(id)` | `session/cancel` | |
| `exited` | process / connection end | drives recovery |

Implementations:

1. **Local stdio**: `spikes/outer-loop/src/acp-runner.ts`, verified with `omp acp`.
2. **Remote runner**: the same thing behind an outbound WebSocket on another machine. This is BYOM: the runner keeps no state.
3. **Paseo daemon**, optional. It can host the agent process and give me its desktop/phone view of a session (`spikes/paseo-hands`). It's an adapter, not the UI or the system of record.

## Outer loop semantics

These are proven by `spikes/outer-loop` (7 deterministic tests, plus a real `omp acp` kill/resume smoke):

| Concern | Behavior |
|---|---|
| **Schedules** | 5-field cron + IANA tz per bot. A due slot creates one `run` loop. Missed slots collapse into one catch-up (AHP `runOnce`). The same slot never fires twice |
| **Reconcile** | `tick()` walks every loop not `done`/`failed` and moves it toward running its next turn. Idempotent; a new supervisor on the same store resumes where the old one stopped |
| **Liveness** | every `session/update` stamps `last_activity_at` and emits `active` once per turn. A watchdog can flag a `running` loop whose activity goes stale (alive but stuck) |
| **Recovery ladder** | process died → `recovering` with exponential backoff → reopen. If the agent supports `loadSession`: **resume** the same session id, and **re-send the interrupted request** (`inflight`), because the agent may not have persisted it. Otherwise: **rebuild** in a fresh session from the reference packet + last report. After `maxAttempts`: `failed`, which becomes an Attention item |
| **Steering** | `steer(loop, text)` queues in an inbox. It's delivered on the next turn and marked delivered only when that turn completes, so a turn that dies gets its steer redelivered (at-least-once) |
| **Idle loops hold no process** | after a turn the process closes. Memory + session id are enough to come back when the next steer, event or schedule arrives |
| **Orchestration** | a loop can spawn child loops for other bots; the parent bot's next packet lists them `[LN] bot state report` |

Loop states: `pending → running → idle | done`, `running → recovering → running | failed`.

## Memory by reference

No transcript is ever replayed. Every fresh or rebuilt session starts from a **reference packet**, as in the DeepSeek harness's chain of recall:

```
SOUL: <bot soul>
CONTEXT (by reference; ask for an id to expand):
[m12] (decision) chose sqlite for the store
[m9]  (fact) reviewer flags missing tests first
[L5]  worker state=idle report="waiting: CI red on #42"
TASK: <goal>
```

- **Records**: `memory(id, bot_id, kind, text ≤ 280 chars, from_loop, refs[], pinned, expires)`, newest first, within an 8 KiB budget. Records are written by the agent through `remember`, distilled from final reports, and consolidated nightly by a **dream** pass that opens a PR against the config repo.
- **Expansion**: `recall(query)` / `open(id)` tools walk one hop at a time. Transcripts stay in the agent's own storage, reachable by session id for audit.
- **Verified**: a scheduled bot's second run was a fresh session with no history (`HISTORY:0`), yet it carried `[m1]` from the first run.

## Agent ↔ obot channel

The spike uses text directives (`REMEMBER kind: …`, `REPORT state: …`, `SPAWN bot: goal`). The product passes an MCP server in `session/new.mcpServers` with the same verbs as tools:

| Tool | Purpose |
|---|---|
| `report(state, summary, human_action?)` | loop state; `human_action` raises Attention |
| `remember(kind, text, refs)` / `recall(query)` / `open(id)` | memory |
| `spawn(bot, goal)` / `steer(loop, text)` | orchestrate child loops (coder) |
| `subscribe(thread)` / `handback(trigger)` | route follow-up events to this loop or back to the router |
| `act(kind, args)` | brokered side effects (comment, push, post); policy-checked server-side; the agent never holds tokens |

For harnesses that drop MCP in ACP mode, the same verbs ship as an `obot` CLI + `SKILL.md` (the Rex pattern).

## Bots and workspaces

Configuration is files in a git repo, so it's reviewable and agents can propose edits as PRs. CEL and policies are checked at load, and a bad file is rejected whole.

```yaml
# workspaces/obot/bots/coder.yaml
soul: soul.md                      # identity, intent, voice, when to stay quiet
runtime:
  broker: local                    # local | remote:<runner> | paseo:<daemon>
  command: [omp, acp]
  cwd: ~/code/src/github.com/mbicz/obot
schedule: { cron: "0 9-18 * * 1-5", tz: Europe/Warsaw }
task: Review open feature loops; unblock, re-plan or spawn workers.
spawns: [worker, reviewer]         # bots this one may start loops for
memory: { essential_kib: 8 }
may:                               # enforced by the act broker, not by the prompt
  github: [read, comment, review, push-branch]
  slack: { post: [C_ENG], max_words: 100 }
```

Workspaces (personal / per-project / app) group bots, intake rules and budgets:

```yaml
# workspaces/obot/workspace.yaml
repos: [mbicz/obot]
slack: { team: T01, channels: [C_ENG] }
rules:                             # fast path, first match wins, CEL over Envelope `e`
  - { id: random-noise, when: 'e.where == "C_RANDOM"', mode: ignore }
  - { id: eng-mentions, when: 'e.where == "C_ENG" && e.addressed', mode: explicit }
  - id: pr-and-plan-talk
    when: >
      e.where == "C_ENG" &&
      (e.threads.exists(t, t.startsWith("github:mbicz/obot:")) ||
       e.text.lowerAscii().matches("\\b(plan|scope|milestone)\\b"))
    mode: candidate
policies:
  - { id: plan-drift, mode: observe, text: "When discussion changes scope or order of planned work, route it to the coder." }
budgets: { router_usd_per_day: 2, concurrent_loops: 6 }
```

## Intake and routing

From `dsh-superagent-prototype` (MIT), with obot's additions:

1. **Normalize** each event to an `Envelope` (`spikes/event-core/src/envelope.ts`): id, source, where, actor, `addressed`, and `threads[]`. The first thread key is home; the rest are correlations, such as a PR URL found in a Slack message.
2. **Fast path**, in code: drop self/duplicates; **pass through** a person's message on any subscribed thread straight to the owning loop as a steer; otherwise apply the first matching CEL rule (`ignore | explicit | candidate`). Bots and CI never authorize work.
3. **Router**, for candidates only. It never executes. A decision model (Clef via LiteLLM `/v1/decisions`, or Jev) chooses `deliver(loop) | spawn(bot, goal) | ask_me | ignore`. Low confidence escalates to a light LLM with an inline card, then to me. Thresholds come from the P2 eval.
4. **Mandate**: an accepted spawn records strength (`explicit | inferred`) and scope. `act` checks the action class against it: comment allows inferred; push needs explicit or an `auto` policy; merge always needs me.

Every semantic policy starts in `observe` ("would act" is logged) and is promoted to `auto` only after I agree with ≥ 90 % of its calls.

## UI: thin web, ambient first

The control plane serves a small web app, the first and only UI to start:

| View | Content |
|---|---|
| **Feed** (home) | bot messages and asks in one stream, Grok/Muse-style: "PR #42 dropped the auth change after Alice's comment", "Need a call: merge plan B?". Reply inline to steer |
| **Bots** | soul, schedule, next run, memory records (edit / pin / expire), policies with observe stats |
| **Loops** | the loop tree per bot: state, last report, attempts, last activity, and failed loops on top |
| **Session** (drill-down only) | the ACP transcript the control plane already receives (messages, tool calls, diffs), or a link to the broker's own view (e.g. Paseo) |

Sessions never appear unless I open one from a card. The feed mirrors to a Slack DM. AG-UI/AHP endpoints can come later so other clients can attach. Nothing in the design depends on them.

## Interfaces

| Concern | Choice | License |
|---|---|---|
| Downstream sessions | ACP client, `@agentclientprotocol/sdk` 2.x | Apache-2.0 |
| Store | SQLite WAL (`bun:sqlite`); effects + inbox acks in the same transaction | — |
| Schedules | `croner`, 5-field cron + tz, `runOnce` misfire | MIT |
| Rules | `@marcbachmann/cel-js` + load-time regex portability gate | MIT |
| Slack | `@slack/bolt` Socket Mode | MIT |
| Decision model | LiteLLM `/v1/decisions` (Clef) or TypeSafe `/v1/systemone` (Jev) | — |
| Optional broker | `@getpaseo/client` | Apache-2.0 |
