# Critical review of the S2 design (2026-11-18)

This review covers `ARCHITECTURE.md` as of commit `167fd69` and the `spikes/outer-loop` code. It's measured against what the strongest systems actually ship: Conductor's API, Paperclip, OpenClaw, Hermes, Devin, AgentConnect, Letta, Anthropic Managed Agents, the OpenAI Responses API, Google ADK, and ACP's own RFDs. Sources are listed in `RESEARCH.md` §Context and §Orchestrators.

**Verdict.** The S2 spike proves that supervision works: schedules, kill/resume, and child loops. Its *ontology* and its *context model* are the wrong foundation for "forever context applied cheaply to roles". The context model is the core of the product. Today it's a 280-char record table filled by an agent's free-text `REMEMBER` lines and truncated by recency. Every serious system treats context as a compiled view over an append-only log, and treats memory as a curated, versioned artifact that the working agent doesn't write directly. The fixes below are the API contract in `API.md` and `contract/obot.ts`.

Severity: **S1** blocks the product thesis · **S2** causes a real failure under load or over time · **S3** quality.

## Ontology

| # | Sev | Problem | Evidence | Fix |
|---|---|---|---|---|
| R1 | S1 | **`Loop` conflates three things.** It's the unit of work (goal, parent), an execution attempt (attempts, inflight), and a session binding (session_id). Rollover, runtime switches and a second role on the same work all need these to vary independently | Conductor: Workspace (delegation) ≠ Session (chat). dsh: Ticket ≠ Assignment ≠ Session. OpenClaw distinguishes a logical session key, the stored incarnation, the reply operation and the backend attempt | **Task** (durable outcome) → **Run** (one execution window, leased, ends with a disposition) → **Session** (runner-side ACP handle, replaceable) |
| R2 | S1 | **No `Role`.** A bot's soul, tools, runtime and context needs are one blob. "Same context, different roles" can't even be expressed | The user's thesis; ADK's role-scoped compilation; Paperclip adapters per agent | **Agent** (who: identity, memory scope) plays a **Role** (how: instructions, capabilities, runtime, context recipe, rollover policy) on a Task |
| R3 | S2 | **No disposition contract.** A turn ends as `idle` or `done` based on a parsed line. Silence, "blocked", and "waiting on CI" all look the same | Paperclip: every run must leave done / in-review / blocked-with-owner / delegated, or it gets a corrective wake and then escalation. AgentConnect: exactly one outcome per message, including recorded silence | Run ends with a typed `Disposition`; a missing one is a failed run; `quiet` is first-class |
| R4 | S2 | **No exclusive claim.** Two supervisors (or a retry racing a slow turn) can drive the same session | Paperclip task checkout returns 409; Hermes fire-claim lease (300 s, refreshed every 60 s) | `Run.lease {holder, expiresAt, fence}`; the runner rejects a stale fence |

## Context: the thesis

| # | Sev | Problem | Evidence | Fix |
|---|---|---|---|---|
| R5 | S1 | **Memory is written by the working agent, unreviewed.** `REMEMBER fact: …` goes straight into what every future session reads. One hallucinated "tests pass", or one injected Slack line, becomes permanent context: the "artificial corruption" the user wants to avoid | OpenClaw: dreaming is the *only* writer of core memory, every entry has a source tag, and recalled text is never re-saved. Devin and OpenClaw: automation sessions don't write memory. AgentConnect Dream is a staged rebuild with a digest precondition, corrections must cite sessions, and omitted files carry forward. Anthropic memory stores warn about injection into read_write stores | Agents **propose** (`propose_memory` → ledger entry, trust `agent-claim`). A **Consolidation** run adopts versioned **Notes** that cite entries, with a staged rebuild and a precondition |
| R6 | S1 | **No source of truth below memory.** Inputs, outputs, reports and external facts aren't kept as an ordered, typed log, so a summary can't be re-derived, audited or recomputed with a better prompt | ADK: the event log is truth and context is compiled from it. Codex rollouts are append-only. ACP compaction is a boundary event, never a rewrite | **Ledger** of immutable `Entry`s (`seq`, kind, trust, scope, refs, provenance). Everything else is a projection |
| R7 | S1 | **Context is truncated by recency, not compiled per role.** The packet is "newest records until 8 KiB": a reviewer, a coder and an orchestrator get the same bytes, and an important old decision silently falls off | ADK request processors; DeepSeek inline/spill with a chain of recall; Letta pinned vs indexed memory | **Brief = compile(recipe(role), task, ledger@seq, notes@version)**. Deterministic and content-addressed. Sections are ordered for prompt-cache stability; overflow spills to handles, never drops |
| R8 | S1 | **Compaction is left to the agent, and ignored.** ACP gives the client *no* control over when or how an agent compacts, only `usage_update` and `compaction_update`. S2 consumes neither, so a long coding session silently compacts with the agent's own lossy prompt | ACP RFDs: compaction is agent-only, with no client trigger or instructions; `systemPrompt` changes may apply only after compaction. Codex auto-compacts at 90/95 %. OpenClaw flushes memory before compaction and flags degraded summaries | **Rollover**: obot watches `usage_update`. Before the agent's own threshold it asks for a **Checkpoint** (handoff tool), verifies it against observations, and starts a fresh session from a compiled Brief. Agent compactions are recorded as untrusted entries and trigger consolidation |
| R9 | S2 | **A resumed session gets no news.** An idle coding session reopened after three days gets only the new message. It doesn't learn that the plan changed, a sibling merged, or a decision was superseded | DeepSeek chain of recall; Hermes frozen snapshot + search | Each **Session** keeps a ledger **cursor**. Every turn carries a **Delta** (entries relevant to the role since the cursor, inline/spill) |
| R10 | S2 | **The rebuild prompt is too thin to continue code work.** "Last report + memory" loses the plan, decisions, dead ends and actual repo state | Codex local handoff ("Another language model started…"); dsh recovery note ("check dir/git/GitHub before repeating actions"); Hermes checkpoint notice at 90 % of budget | A structured **Checkpoint**: goal, plan, done, decisions, dead ends, open questions, next step. Agent-authored fields are marked `claim`; artifact state (branch, head, PR, CI) comes from **observations** |
| R11 | S2 | **The cheap path across roles is unused.** S2 always compiles from scratch, or reuses the same session for everything | ACP `session/fork` (unstable) with new system instructions; provider prompt caching rewards stable prefixes | A Role declares `context.inherit: "compile" \| "fork"`. Fork is cheap but carries the parent's reasoning (bad for an independent reviewer); compile is independent. Briefs are cached by hash |
| R12 | S3 | **Prior agents' words are presented as the new agent's own.** A rebuilt session reads the old one's report as if it had written it | ADK "narrative casting": `[For context]: Agent B said…` | The compiler attributes foreign outputs (`by: agent/role/run`) |

## Supervision

| # | Sev | Problem | Evidence | Fix |
|---|---|---|---|---|
| R13 | S2 | **Re-sending inputs after a kill can repeat side effects.** S2 re-sends `inflight` blindly | OpenClaw: an input whose commit is uncertain is *never* replayed. Hermes: `unknown` deliveries are never retried | Inputs go `accepted → claimed → consumed \| uncertain`. On recovery an uncertain input is re-sent **with a recovery note** (verify via repo/PR before repeating actions). Outbound side effects go through `act` with idempotency keys and are never auto-retried when uncertain; they become Attention |
| R14 | S2 | **Timer-first scheduling.** The coder bot's example schedule (hourly, weekdays) is the anti-pattern Paperclip documents: runs that mostly say nothing | Paperclip timer heartbeats off by default; AgentConnect and dots self-scheduled `nextCheck`; OpenClaw standing intents | Event wakes first. Cron for real cadences only. Tasks self-schedule follow-ups (`schedule_check`). Overlap policy `skip \| coalesce \| queue` |
| R15 | S2 | **No no-progress throttle.** A loop that wakes, reports "waiting" and repeats burns money forever | Paperclip cooldown 2 → 30 min after 2 no-progress runs; repeated "blocked" comment anti-pattern | Progress detection: ledger delta per run. Backoff on no-progress; dedupe identical reports |
| R16 | S3 | **The process closes after every turn.** That loses provider prompt caches and runtime warm state | Hermes frozen snapshot keeps the cache; OpenClaw shared vs isolated sessions | `Role.session.keepWarm` TTL; close on TTL or rollover |
| R17 | S3 | **Budgets and limits are named but not modeled** | Paperclip: monthly caps, warn at 80 %, pause at 100 %. Devin ACU tree | `Budget` on workspace / agent / task; `usage_update.cost` feeds it |

## What holds up

- The ACP-only runner port. Every system that scales across runtimes does this: Paperclip adapters, OpenBot, AgentConnect. Keep it.
- Fresh session per scheduled run with memory by reference. Hermes cron, OpenClaw isolated jobs and Devin automations all do this.
- Inbox acked on turn completion; idle tasks hold no process; parent/child work; the `inflight` finding (refined by R13).
- CEL fast path + correlation routing (S0), and the router never executing (DeepSeek).

## Conductor, specifically

Conductor is the cleanest *session-level* API (`/v0`). Borrowed into the contract:

- the workspace-as-delegation-unit split;
- **client-supplied `messageId`** for idempotent sends;
- `source {kind, url, label}` provenance on messages;
- `idle | working | error` status with the "wait for `working` before trusting `idle`" caveat;
- **read-only SQL over transcripts** (`/v0/sql`) as a cheap "forever context" query path;
- routines whose webhook URL is the credential, with `rotate-secret`;
- a `.context` folder for handoffs.

What Conductor doesn't do, and obot must: identity outside sessions, curated memory, role-scoped context, rollover, a disposition contract, and an ambient feed. Its continuity model is "transcript + a folder of notes", which is the problem obot exists to solve.
