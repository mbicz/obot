# obot architecture

The target design. The ontology and API live in `API.md` and `contract/` (v1). `REVIEW.md` explains what changed from the S2 design and why. `BACKTEST.md` shows how the design holds up. `PLAYBOOK.md` has the build order, and `DECISIONS.md` the reasoning.

## What obot is

The **outer loop** over ACP inner loops, built around one idea: **the ledger is the truth, and an agent's context window is a disposable cache compiled from it.** The inner loops already work: an ACP coding session that starts from an async task, opens a PR, awaits GitHub, and can be steered. obot adds:

- **Agents** with identity (soul) and memory that live outside every session, playing **Roles** (coder, reviewer, orchestrator, scout, consolidator), each with its own context recipe, runtime and tools.
- **Tasks** that outlive any number of **Runs** and **Sessions**. Sessions can crash, fill up, roll over or move to another runtime without losing anything that matters.
- **Supervision**: schedules, event wakes, self-scheduled checks, recovery, leases, dispositions, budgets.
- **Routing**: events reach the task that owns them, or the router decides.
- **Ambient UI**: a feed and a "needs you" lane; sessions only on demand.

## Planes (AgentConnect-shaped, own code)

```mermaid
flowchart LR
  subgraph CP[obot control plane]
    CFG[Agents · Roles · Triggers]
    SUP[Supervisor\nruns · leases · dispositions · schedules]
    CTX[Context engine\nledger · notes · compiler · rollover · consolidation]
    RT[Router\nCEL fast path → decision model → ask me]
    API[Control API + thin web UI\nfeed · attention · tasks]
  end
  IN[Intake\nSlack socket · GitHub · webhooks] --> RT --> SUP
  CFG --> SUP
  SUP <--> CTX
  SUP -- Runner port (ACP) --> R1[Local stdio runner]
  SUP -- Runner port --> R2[Remote runner, BYOM]
  SUP -. optional .-> R3[Paseo daemon]
  R1 & R2 & R3 --> A[ACP agents\nomp · opencode · Claude Code · Codex …]
  A -- MCP agent tools --> CTX
  API --- SUP & CTX
```

| Plane | Owns | Doesn't own |
|---|---|---|
| Control plane (one process, SQLite WAL) | config, ledger, notes, briefs, tasks, runs, inputs, attention, feed, authority (`act`) | agent processes |
| Runner (implements the Runner port) | spawning ACP agents near a workspace; stdio ↔ protocol; reports `usage_update`/`compaction_update` | identity, memory, scheduling |
| Relay (optional, later) | callback ingress | state |

## Context engine (the core)

All of this is specified in `API.md` §Context operations and backtested in `spikes/context-engine`.

| Concern | Mechanism |
|---|---|
| Truth | append-only **Entries**: kind, **trust** (owner / observed / system / agent / untrusted), scope, threads, refs, sha256 |
| Curated memory | **Notes**: versioned, path-addressed, pinned or indexed; written only by **consolidation** (staged, cited, digest precondition, omissions carried forward) or by the owner |
| What a session sees | **Brief** = compile(recipe(role), task, ledger@seq, notes@v, observations): deterministic, content-addressed, stable prefix first, overflow spilled behind `open(id)` handles |
| Turn-by-turn | **Delta** since the session's cursor, filtered by the role's recipe |
| Window full | **Rollover**: checkpoint tool → verify claims against observations → fresh session (any runtime) from a new brief → disposition `handoff` |
| Agent compacted anyway | recorded as an `agent_compaction` entry (trust `agent`); rollover per policy; feeds consolidation |
| Cheap roles | recipes pull only their sections; briefs are cached by hash; stable prefixes hit provider prompt caches; `inherit: "fork"` (ACP `session/fork`) only where inheriting reasoning is fine |
| Safety | narrative casting (`[coder/run_7 said, not verified]`); untrusted text fenced as data; recalled content never re-saved |

## Supervision

S2's verified mechanics carry over, renamed to the new ontology:

| Concern | Behavior | Status |
|---|---|---|
| Schedules | 5-field cron + tz; one Task per due slot; `runOnce` collapses missed slots; overlap `skip \| coalesce \| queue`; timers are for real cadences only | verified in S2 (overlap is new) |
| Wakes | event (subscribed thread entry), input, `schedule_check`, schedule, attention answered | contract |
| Runs | leased with a fence; must end with exactly one Disposition. None → corrective wake → Attention | contract; P1 |
| Recovery | backoff → resume (`session/load`) with uncertain inputs re-sent once inside a recovery note → else rollover from checkpoint/brief → `failed` after max attempts | resume + re-send verified in S2 against real omp |
| Liveness | every `session/update` stamps activity; the watchdog flags stale `working` runs | S2 |
| No-progress | a run that adds no meaningful entries backs off (2 → 30 min) and dedupes identical reports | contract; P1 |
| Budgets | workspace / agent: warn at 80 %, pause new runs at 100 %; cost from `usage_update.cost` | contract |
| Side effects | `act` only; credentials stay in the control plane; idempotency key; an unknown outcome becomes Attention, never an automatic retry | contract |

## Configuration

Files in a git repo, mirrored by the Control API. CEL and recipes are checked at load.

```yaml
# agents/obot.yaml
soul: souls/obot.md
roles: [orchestrator, coder, reviewer]
memory: { read: [workspace, { agent: obot }], pinnedBudgetBytes: 4096 }
budget: { monthlyUsd: 150, warnAt: 0.8 }

# roles/coder.yaml
instructions: roles/coder.md
runtime:
  prefer:
    - { runner: local, command: [omp, acp] }
    - { runner: local, command: [opencode, acp] }      # rollover target on quota/outage
context:
  budgetBytes: 12000
  inherit: compile
  sections:
    - { kind: notes, scopes: [workspace] }
    - { kind: checkpoint }
    - { kind: observations, of: [branch, pr, ci] }
    - { kind: attention }
    - { kind: entries, kinds: [input, decision, observation, output], scope: task }
session: { keepWarmSeconds: 900, continuity: resume, rollover: { atContextFraction: 0.6, onAgentCompaction: rollover } }
tools: [report, checkpoint, propose_memory, recall, open, subscribe, ask, act, schedule_check]
may: { comment: inferred, push: explicit, open_pr: explicit, merge: attention }
dispositions: [done, quiet, waiting, blocked, in_review, handoff, failed]

# roles/reviewer.yaml: independent view, fresh compile
context:
  inherit: compile
  sections:
    - { kind: notes, scopes: [workspace], pinnedOnly: true }
    - { kind: observations, of: [branch, pr, ci] }
    - { kind: entries, kinds: [input, decision], trust: [owner, system], scope: task }
    - { kind: entries, kinds: [checkpoint], scope: task }
```

Workspace intake rules (CEL fast path), policies with observe → auto promotion, and the router are unchanged from earlier revisions. See `DECISIONS.md` #5–#8 and S0.

## UI

The control plane's own thin web app (DECISIONS #18):

| View | Content |
|---|---|
| **Feed** (home) | `FeedItem` projection of the ledger; `quiet` never shows; reply inline = Input |
| **Needs you** | open Attention, answered in place |
| **Tasks** | tree per agent: state, last disposition, runs, current brief (`GET /tasks/{id}/brief`), rollover button |
| **Memory** | notes with citations and versions; staged consolidations to approve |
| **Session** (drill-down) | the run's raw ACP transcript |

## Interfaces

| Concern | Choice | License |
|---|---|---|
| Contract | `contract/*.ts` (v1); OpenAPI 3.1, MCP tool schemas, runner-protocol and deployment schemas generated by `contract/gen.ts` | — |
| Downstream | ACP client, `@agentclientprotocol/sdk` 2.x | Apache-2.0 |
| Store | SQLite WAL (`bun:sqlite`) | — |
| Schedules | `croner` | MIT |
| Rules | `@marcbachmann/cel-js` + load-time regex gate | MIT |
| Slack | `@slack/bolt` Socket Mode | MIT |
| Decision model | LiteLLM `/v1/decisions` (Clef) or `/v1/systemone` (Jev) | — |
| Optional runner | `@getpaseo/client` | Apache-2.0 |
