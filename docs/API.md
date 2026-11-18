# obot ontology and API (v0 draft)

The typed contract is `contract/obot.ts` (`tsc` clean). This page explains it. `REVIEW.md` covers why it replaces the S2 model, and `BACKTEST.md` covers how it holds up against concrete scenarios and other systems.

## The idea in one paragraph

**The ledger is the truth; a session's context window is a disposable cache compiled from it.** Every input, output, report, decision and observation goes into an append-only, typed ledger, and each entry records who stands behind it (`Trust`). Curated memory (**Notes**) is a versioned projection of the ledger. Only consolidation or the owner write Notes, and every claim in a Note cites ledger entries. A session never "remembers". It is started from a **Brief**: a deterministic compilation of (role recipe, task, ledger position, note versions, fresh observations). After that, every turn gets only the **Delta** since its cursor. When the window fills, obot doesn't let the agent compact it opaquely. It takes a **Checkpoint**, verifies the checkpoint against ground truth, and **rolls over** into a fresh session (possibly another runtime) from a new Brief. That's "forever context": unbounded history, a bounded window, and no lossy step whose output becomes the new truth.

```mermaid
flowchart LR
  subgraph Truth
    L[(Ledger\nappend-only Entries\ntrust · scope · refs)]
  end
  subgraph Curated
    N[(Notes\nversioned · cite entries)]
  end
  L -- consolidate\nstaged, precondition --> N
  L & N & O[Observations\ngit · PR · CI] -- "compile(recipe(role))" --> B[Brief\ncontent-addressed]
  B --> S1[Session\nACP window = cache]
  L -- delta since cursor --> S1
  S1 -- outputs · reports · proposals --> L
  S1 -- usage ≥ threshold --> C[Checkpoint\nclaims + verified observations]
  C --> L
  C -- rollover --> S2[New session\nsame or other runtime]
  B2[Brief'] --> S2
```

## Ontology

| Noun | Is | Owned by | Lifetime | Prior art it takes from |
|---|---|---|---|---|
| **Workspace** | scope for config, budget, repos, channels | owner | forever | AgentConnect workspace, Paperclip company |
| **Agent** | *who*: soul, memory scopes, budget | owner | forever | Grok Bot / Devin Bot, Letta agent |
| **Role** | *how*: instructions, runtime preference, **context recipe**, session policy, tools, `may` | owner | versioned | Paperclip adapter + ADK request processors |
| **Trigger** | schedule · event (CEL) · self-scheduled check · webhook | owner / agent (check) | until removed | Hermes cron, OpenClaw standing intents, Conductor routines |
| **Task** | *what*: a durable outcome with a mandate, subscriptions, worktree, checkpoint | obot | until done/cancelled | dsh Ticket, Paperclip issue, Conductor workspace |
| **Run** | *when*: one leased execution window of a task; ends with exactly one **Disposition** | obot | minutes–hours | Paperclip heartbeat run, dsh Assignment |
| **Session** | *where*: the runner's ACP session; holds a ledger **cursor** | runner | replaceable at any time | ACP session |
| **Input** | a message into a task, tracked `accepted → claimed → consumed \| uncertain` | obot | until consumed | OpenClaw session controller, Conductor `messageId` |
| **Entry** | an immutable ledger record with trust, scope, threads, refs, digest | obot | forever (redaction keeps the hash) | ADK event log, Codex rollout |
| **Note** | curated memory, path-addressed, pinned or indexed, cites entries | consolidation / owner | versioned | Letta MemFS, Managed Agents memory stores, OpenClaw MEMORY.md |
| **Brief** | the compiled context a session starts from; reproducible | obot | cached by hash | ADK compiled view, Paperclip heartbeat-context |
| **Checkpoint** | handoff state: plan, decisions, dead ends, next step; claims verified against observations | agent writes, obot verifies | per rollover | Codex local handoff, dsh recovery note |
| **Attention** | one concrete question waiting on me; its answer is an owner Input | agent / obot | until answered | dsh `human_action`, Devin "Needs you" |

Two splits matter most:

- **Agent ≠ Role.** One identity, several ways of working. The `obot` agent can be the orchestrator on the feature task and the reviewer on its own PR, with different context recipes, tools and runtimes.
- **Task ≠ Run ≠ Session.** The outcome outlives every attempt, and every attempt outlives none of its sessions' context. Runtime switches, rollovers and crashes change only the bottom two layers.

## Context operations (the core API)

| Operation | What happens | Why it's cheap | Why it's safe |
|---|---|---|---|
| **compile**(task, role) | Runs the role's `ContextRecipe` sections in a fixed order: soul → role instructions → pinned notes → checkpoint → observations → entries/children/attention → thread. Overflow is **spilled** behind `open(id)` handles, never dropped | deterministic → cached by hash; stable prefix → provider prompt cache hits; each role pulls only its sections | output is reproducible from inputs; preview with `GET /v0/tasks/{id}/brief` |
| **delta**(session) | Each turn prepends the entries relevant to the role since `session.cursor`, inline/spill | a resumed session gets only what changed | it knows the plan changed before acting on stale context |
| **checkpoint**(run) | obot asks the agent (tool `checkpoint`) for handoff state, then fills `artifacts` from observations and marks each claim confirmed / contradicted / unverifiable | one short turn | agent claims never pass as facts; contradictions reach Attention |
| **rollover**(run) | Triggered at `usage.used/size ≥ rollover.atContextFraction`, at `maxTurns`, when an agent compaction is observed, or by `POST /tasks/{id}/rollover`. Does checkpoint → close session → new session (any runtime in `prefer`) from a fresh Brief → disposition `handoff` | the new window is small again; the runtime can change for quota or cost | replaces the agent's opaque compaction with an auditable, verified handoff |
| **fork**(run, role) | If `recipe.inherit = "fork"` and the runner supports ACP `session/fork`, the new role session forks from the source session with its own system prompt | reuses the agent-side cache | allowed only for roles where inheriting reasoning is fine (explainer, follow-up); reviewers compile fresh for independence |
| **consolidate**(scope) | A run of the `consolidator` role reads the notes snapshot plus entries since the last consolidation, and writes a *staged* note set. Adoption requires: every change cites entries, the live notes are unchanged (sha precondition), and dropped notes give a reason (contradicted / transient / expired / secret). Omitted notes carry forward | runs on schedule, at rollover or on compaction, never in the working session | the working agent can't overwrite memory. Recalled content (`recalled: true`) and `untrusted` entries can't be cited alone |

Trust rules the compiler enforces:

1. `observed` and `owner` entries render as facts.
2. `agent` entries render attributed: `[reviewer/run_12 reported] …`. This is narrative casting, so a new session never mistakes a previous agent's words for its own.
3. `untrusted` entries render quoted, inside a data fence, and can't create tasks except through a CEL `candidate` rule plus a router decision.

## Control API

REST + SSE under `/v0`. Every write takes `Idempotency-Key`, and lists paginate with `cursor`. The full list is in `ControlApi` in the contract. The shape:

| Area | Endpoints | Note |
|---|---|---|
| Config | `agents`, `roles`, `triggers`, `webhooks/{id}/rotate-secret` | also file-backed in a config repo; the API writes the same objects |
| Work | `POST /tasks`, `GET /tasks/{id}` (with runs, children), `POST /tasks/{id}/inputs`, `/cancel`, **`/rollover`**, **`GET /tasks/{id}/brief`** | `brief` previews exactly what the next session would see |
| Drill-down | `GET /runs/{id}`, `GET /runs/{id}/transcript` | raw ACP updates; never needed for continuity |
| Context | `GET /entries`, **`POST /entries:query`** (read-only SQL over ledger views), `GET/PUT /notes`, `POST /consolidations` | SQL is the cheap "search forever" path, as in Conductor's `/v0/sql` |
| People | `GET /attention`, `POST /attention/{id}/answer`, `GET /feed`, `GET /stream` (SSE) | the feed is the ambient UI; `quiet` never shows |
| Intake | `POST /events` (Envelope; `Idempotency-Key` = envelope id) + Slack socket + signed webhooks | everything lands as `event` entries first |

## Agent API

MCP tools injected per run. The token is bound to `(run, fence)`, so a stale run is rejected:

`report` (required disposition) · `checkpoint` · `propose_memory` · `recall` / `open` (chain of recall; results marked `recalled`) · `spawn_task` · `send_input` · `subscribe` / `unsubscribe` · `schedule_check` · `ask` · `act` (brokered side effect, idempotent per key; uncertain → Attention, never auto-retried).

## Runner port

`Runner.open → RunnerConnection {capabilities, newSession, loadSession, forkSession?, prompt(idempotencyKey), cancel, onUpdate(usage, compaction, …), exited, close}`. It maps 1:1 onto ACP v1 plus the unstable fork. Implementations: local stdio (done), remote runner, Paseo adapter.

## State machines

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: run leased
  running --> waiting: disposition waiting
  running --> blocked: disposition blocked (Attention)
  running --> in_review: disposition in_review
  running --> running: disposition handoff (rollover / runtime switch)
  running --> done: disposition done
  running --> failed: no disposition after corrective wake / maxAttempts
  waiting --> running: subscribed entry · check due · input
  blocked --> running: attention answered
  in_review --> running: review input
  queued --> cancelled
  waiting --> cancelled
  blocked --> cancelled
```

An Input moves `accepted → claimed (by run) → consumed (turn completed) | uncertain (run died after claim)`. An uncertain input is re-delivered once, wrapped in a recovery note ("this may have partly happened; check the repo/PR before repeating actions"). Outbound actions are idempotent per key and are never re-executed when their outcome is unknown.

## Deliberately not in v0

- **Agent-to-agent chat.** Agents coordinate through tasks, inputs and the ledger (Hermes: "comments are the inter-agent protocol").
- **A plugin system.**
- **Multi-tenant auth beyond owner + agent tokens.**
- **AHP / AG-UI surfaces.** They're possible later as projections of `/stream`.
