# obot requirements

What we're building, stated so that every item can be checked. `contract/` must satisfy every requirement below: `bun contract/check.ts` fails if any ID has no contract element tagged `@req <ID>`, or if any operation, tool or event is untagged. `WALKTHROUGHS.md` exercises the requirements end to end using only contract operations.

## Product statement

**obot is a self-hosted control plane for a team of ambient, proactive agents working for one owner.** It turns events (Slack, GitHub, Linear, email, webhooks, polls), schedules and mentions into durable **tasks**. It runs them as ACP coding-agent sessions on machines the owner controls, keeps their context forever outside any session, applies that context cheaply to each role, enforces written authority over every side effect, and surfaces only what needs the owner through an ambient feed.

It replaces two manual habits: waking an orchestrator session to push workers, and waking a reviewer session to review. "I don't want to be the cron anymore."

**For:** one owner first (multi-device), with a small team later. **Runs on:** the owner's server (single process + SQLite), with runners on any machine. **Agents:** any ACP runtime (omp, opencode, Claude Code, Codex, Grok Build, Gemini, Pi …), plus direct chat-completion models through an adapter.

## Distilled from other products

Each row lists what we adopt and, where it matters, what we deliberately don't.

| Product | Adopt | Don't adopt |
|---|---|---|
| **Meta Muse** | separate permission authority (Sentinel); agents hold surrogate tokens while real credentials stay outside; approvals as scoped capabilities (one-time / task / session / time-bounded / perpetual); "tainted egress" after reading untrusted data | one VM per user, hosted only |
| **Grok Bot** | several named bots, each with its own memory plus a few shared user facts; a primary bot coordinates; routines on schedule or event; reset keeps memory; "memory is not a source of truth" | one shared computer and login set across bots |
| **DeepSeek dsh / Super-agent** | router never executes; workers isolated; Source → Trigger → Thread → Eval (gate + assessment) → Mandate → Ticket; subscriptions with person-only pass-through; inline / spill / chain of recall; structured `human_action`; 100-word chat replies; observe → auto policies; speculative silent work; watchdog; batch routing | single repo, single agent |
| **OpenBot** | persistent agents with workspaces; FIFO queue with steer / interrupt / reorder / cancel; handoffs between agents; workflows with approval steps; provider fallback on quota that keeps the agent; mobile + web clients; 8 KiB essential memory | PolyForm NC code; WebRTC + account-service coupling |
| **ChatGPT dots** | agent-decided wake-ups (no fixed schedule); its own notes; delegates to coding tasks and checks the results; pause stops the main task only | hosted only |
| **Conductor** | task ↔ isolated branch / worktree; client-supplied `messageId`; message `source` provenance; idle / working / error status; read-only SQL over transcripts; routines with rotatable webhook URL; reassign / follow; archive / sleep | session-centric continuity (transcript + `.context` folder) |
| **Paperclip** | every run ends with a disposition, else corrective wake → escalation; exclusive task checkout; no-progress cooldown; budgets warn 80 % / pause 100 %; timer heartbeats off by default; `heartbeat-context` preview | org-chart ceremony |
| **OpenClaw** | input lifecycle with "uncertain is never blindly replayed"; steer / followup / collect / interrupt; dreaming is the sole writer of core memory; source tag on every entry; recalled text never re-saved; standing intents (fire budget, cooldown, expiry); quiet results; active hours | auto-capture of runtime noise |
| **Hermes Agent** | fresh session per scheduled run; frozen memory snapshot per session; fire-claim lease + pending slot; unknown deliveries never retried; PR completion contracts; skill curator that never auto-deletes | two writers to one memory |
| **Devin** | Bots that own outcomes and spawn children; "Needs you" queue; memory entries tagged with source and date; Recycle (fresh session, same memory); playbooks; knowledge | automation sessions excluded from memory entirely |
| **AgentConnect** | control plane / daemon / relay split; Decisions (typed, probabilistic); staged Dream memory rebuild; follow-ups with `nextCheck`; exactly one outcome per message; knowledge by reference | ~1M-LOC fork |
| **Letta, Anthropic, OpenAI, ADK, ACP** | log as truth, context as compiled view; versioned memory stores with `sha256` preconditions; readable compaction boundaries; narrative casting; ACP `usage_update`, `compaction_update`, `session/fork`, `idempotencyKey`, `_meta` trace propagation | opaque (encrypted) compaction as truth |
| **Rex, Paseo, AHP** | management through CLI + skill + MCP; runners as replaceable brokers; automations catalogue semantics (cron + misfire) | coupling to any one client |

## Requirements

MUST unless stated otherwise. "Verified by" names the walkthrough (W*), backtest (B*) or test that shows it.

### IDN: identity, agents, workspaces

| ID | Requirement | From | Verified by |
|---|---|---|---|
| IDN-1 | A workspace holds many named **agents**, each with a versioned prose **soul** | Grok Bot, OpenBot, Devin, Paperclip | W1 |
| IDN-2 | Agents play **roles**. A role bundles instructions, runtime preference, context recipe, tools, authority and allowed dispositions; one agent can play several roles | Paperclip adapters, AgentConnect | W2, B6 |
| IDN-3 | Each workspace has one **coordinator** agent that owns the conversation with the owner, routes and dispatches, and never executes | Grok primary Bot, dsh router, AgentConnect coordinator | W3 |
| IDN-4 | Agents can be paused, resumed and archived. Resetting a conversation never deletes memory | Grok reset, dots pause | W9 |
| IDN-5 | An agent (soul, roles, its notes, skills) exports to and imports from a portable file | Letta `.af`, OpenBot provider switch | W10 |
| IDN-6 | Workspaces are `personal`, `project` or `app`. App workspaces define saved **views** (filtered feeds/cards) as a home screen | owner request | W10 |

### WRK: work and orchestration

| ID | Requirement | From | Verified by |
|---|---|---|---|
| WRK-1 | **Tasks** are durable outcomes (goal, agent, role, mandate, parent) that survive any number of runs, sessions and runtimes | dsh Ticket, Paperclip issue, Conductor workspace | B1, B2, W2 |
| WRK-2 | An orchestrator spawns child tasks, steers them, and resumes when all or any finish; it sees child state by reference | Devin Bots, dots, Hermes kanban, OpenBot handoff | W2 |
| WRK-3 | Every **run** ends with exactly one typed **disposition**. A missing disposition causes one corrective wake, then Attention | Paperclip | W5 |
| WRK-4 | At most one live run per task, enforced by a lease with a fencing token. Stale fences are rejected everywhere | Paperclip checkout, Hermes lease | W5 |
| WRK-5 | A task can own an isolated **worktree** (repo, branch, path) and environment variables; one branch per task | Conductor | W2 |
| WRK-6 | Tasks can declare **completion contracts** (e.g. PR CI green, review approved) that a `done` disposition must satisfy, checked against observations | Hermes, Conductor checks | W2 |
| WRK-7 | Reusable **templates** (playbooks) instantiate a task or a multi-step task tree | Devin playbooks, OpenBot workflows | W8 |
| WRK-8 | Templates can contain **approval steps** that block until the owner approves | OpenBot workflow approvals, Paperclip approvals | W8 |
| WRK-9 | Task **inputs** support delivery modes steer / followup / interrupt / collect; queued inputs can be reordered or cancelled | OpenClaw, OpenBot queue | W4 |
| WRK-10 | Tasks have priority and visibility (`normal` or `silent`); silent tasks surface only a result | dsh speculative work | W6 |

### TRG: triggers and proactivity

| ID | Requirement | From | Verified by |
|---|---|---|---|
| TRG-1 | **Schedules**: 5-field cron + IANA tz; at most once per slot; misfire `skip` or `runOnce`; overlap `skip`, `coalesce` or `queue`; firing history | Hermes cron, AHP automations, Paperclip routines | W1, S2 tests |
| TRG-2 | **Event triggers** filter normalized envelopes with CEL; mode `ignore`, `explicit` or `candidate`; validated at activation, including regex portability | dsh admission, S0 | W3, S0 tests |
| TRG-3 | **Tagging**: @mentioning an agent, DMing it, or a GitHub label/assignee/review request naming it addresses that agent explicitly | owner request, AgentConnect, Paseo Hub | W3 |
| TRG-4 | Agents schedule their own **follow-up checks** (`nextCheck`), so they decide when to wake | dots, AgentConnect follow-ups | W1 |
| TRG-5 | **Standing intents**: event-matched reminders with fire budget, cooldown and expiry, evaluated without a model call | OpenClaw | W6 |
| TRG-6 | Prose **policies** are judged by the router in `off`, `observe` or `auto` mode, with agreement statistics; promotion to auto is explicit | dsh accept modes | W6 |
| TRG-7 | Policies can start **speculative** silent tasks that report only on a result | dsh "silently reproduce" | W6 |
| TRG-8 | **Webhook triggers** with a rotatable secret URL and idempotent delivery | Conductor routines, Paperclip | W7 |
| TRG-9 | **Polling** sources for systems without push, with persisted cursors | dsh sources | W7 |
| TRG-10 | Per-agent **active hours**; outside them only urgent items notify | OpenClaw activeHours | W9 |

### RTE: intake and routing

| ID | Requirement | From | Verified by |
|---|---|---|---|
| RTE-1 | **Sources**: Slack (Socket Mode), GitHub (webhook + poll), Linear, email (IMAP/Gmail), generic webhook (HMAC / Standard Webhooks). Each normalizes to an idempotent **Envelope** | dsh Source, AgentConnect, Muse email | W3, W7 |
| RTE-2 | **Threads** and correlation keys; task **subscriptions** pass a *person's* follow-ups straight to owning tasks; bots and CI never authorize work | dsh subscriptions, S0 | W3, S0 tests |
| RTE-3 | **Router**: code fast path → decision model (typed choice with probabilities) → LLM escalation → ask the owner. Never executes | DeepSeek, AgentConnect Decisions | W3 |
| RTE-4 | Every event gets a recorded **disposition** with the reason (rule, decision distribution, policy) | dsh disposition, AgentConnect | W3 |
| RTE-5 | Router decisions are **batched** under load | DeepSeek | W3 |
| RTE-6 | Router decision models are pluggable (LiteLLM `/v1/decisions`, TypeSafe `/v1/systemone`, chat fallback) with thresholds per decision | AgentConnect, Clef/Jev | W3 |

### CTX: context and memory

| ID | Requirement | From | Verified by |
|---|---|---|---|
| CTX-1 | An append-only **ledger** with five trust levels is the single source of truth | ADK, Codex rollout | B1–B10 |
| CTX-2 | Curated **notes**: versioned, cited, pinned or indexed, scoped (workspace / agent / task / person). Person-scoped notes are the shared "user facts" every agent reads | Letta, Managed Agents memory, Grok shared facts | B4, W10 |
| CTX-3 | Only consolidation or the owner writes notes. Agents propose; staged adoption with citations, grounding trust, digest precondition, carry-forward and drop reasons | OpenClaw dreaming, AgentConnect Dream, Devin | B4, W10 |
| CTX-4 | Sessions start from deterministic, previewable, cached **briefs** compiled per role; stable prefix first | ADK, Paperclip heartbeat-context | B2, B6 |
| CTX-5 | Each turn carries only the **delta** since the session's cursor | DeepSeek chain of recall | B5, B10 |
| CTX-6 | **External compaction**: verified checkpoint + rollover on usage threshold, agent compaction, max turns, manual request or runtime switch | owner thesis, Codex, OpenClaw flush | B1, B3, B8, real omp→opencode |
| CTX-7 | **Recall** by id or query over all history, plus read-only SQL | DeepSeek, Conductor `/v0/sql`, Hermes FTS | W10 |
| CTX-8 | Narrative casting for other agents' words; untrusted text fenced as data; recalled text never re-saved | ADK, OpenClaw | B9, B4 |
| CTX-9 | **Redaction** tombstones content but keeps the hash; secrets are never written to the ledger | Managed Agents redact | W10 |
| CTX-10 | Versioned **skills** attach to roles; curation archives and never auto-deletes | Hermes curator, AgentConnect, Rex | W10 |
| CTX-11 | **Knowledge** sources (docs, repos, files) attach read-only by reference | Devin knowledge, Managed Agents read_only stores | W10 |

### EXE: execution

| ID | Requirement | From | Verified by |
|---|---|---|---|
| EXE-1 | Inference-agnostic: any ACP agent; direct chat-completion models through an ACP adapter runtime | owner, OpenBot, AgentConnect | B2 |
| EXE-2 | **Runners**: local stdio, remote runner over an outbound WebSocket (stateless, BYOM), Paseo adapter | DeepSeek BYOM, AgentConnect daemon, Paseo | W7, S1 |
| EXE-3 | **Runtime fallback** on quota, outage or cost, keeping task context | OpenBot backup model | B2 |
| EXE-4 | **Recovery**: resume via `session/load`; uncertain inputs re-delivered once inside a recovery note; otherwise rebuild; `failed` after N attempts | S2, dsh recovery note | W5, S2 tests |
| EXE-5 | **Watchdog**: activity-based liveness, stuck detection, no-progress backoff | DeepSeek watchdog, Paperclip | W5 |
| EXE-6 | Keep-warm sessions; concurrency caps per runner and workspace | OpenBot memory guard, Hermes | W5 |
| EXE-7 | Session drill-down: recorded ACP transcript with tool calls, diffs and terminal output | Conductor, AgentConnect | W2 |
| EXE-8 | Agent **permission requests** are answered by grants and policy, or routed to the owner | ACP `request_permission`, Muse | W8 |

### AUT: authority and safety

| ID | Requirement | From | Verified by |
|---|---|---|---|
| AUT-1 | **Mandates**: strength (explicit / inferred), scope, policy version. Each action class needs a minimum strength | dsh | W3 |
| AUT-2 | **Grants**: scoped capabilities (one-time, task, session, until, perpetual) per agent and action class | Muse Sentinel | W8 |
| AUT-3 | **Credential broker**: agents never hold real credentials; `act` performs side effects under per-agent identities | Muse surrogate tokens, DeepSeek | W2 |
| AUT-4 | Outbound actions are idempotent per key. An unknown outcome becomes Attention and is never auto-retried | Hermes, OpenClaw | W5 |
| AUT-5 | **Taint**: a run that consumed untrusted content loses auto-allow for egress action classes | Muse tainted egress | W6 |
| AUT-6 | Per-agent identity isolation: no shared logins across agents | Grok anti-pattern | W1 |
| AUT-7 | Every decision and action is in the audit trail (ledger + action log) | all | W5 |
| AUT-8 | Who may originate work is decided by per-source identity allowlists | dsh policy, Paseo `from_users` | W3 |

### HUM: human interaction

| ID | Requirement | From | Verified by |
|---|---|---|---|
| HUM-1 | **Ambient feed**: agent messages ≤ 100 words with typed cards; quiet results hidden | Grok, Muse, dots, dsh replies | W1 |
| HUM-2 | **Needs-you** lane: one concrete question with options; the answer becomes an owner input | Devin, dsh attention, Paperclip | W8 |
| HUM-3 | **Chat** with the coordinator from the web, Slack DM, or any client of the API | Grok, Muse, OpenBot mobile | W3 |
| HUM-4 | **Channel replies** in the originating thread (Slack, GitHub) via an outbox, with per-channel style rules; acknowledge once | dsh replies, AgentConnect | W3 |
| HUM-5 | Steer, pause, resume, cancel, reassign or follow any task; pause or resume any agent | Conductor, OpenBot | W4, W9 |
| HUM-6 | **Notification preferences**: channels, digest, quiet hours, urgency threshold | OpenClaw, Devin | W9 |
| HUM-7 | Typed **card** catalog (task, decision, approval, diff, PR, CI, table, markdown) for rendering. Generative UI without a vendor runtime | owner request (CopilotKit / OpenUI interest) | W1 |
| HUM-8 | Multi-client live sync with a resumable stream | AHP, Conductor multiplayer | W4 |

### OPS: operations

| ID | Requirement | From | Verified by |
|---|---|---|---|
| OPS-1 | **Budgets** per workspace, agent and task; warn and pause; cost accounting from `usage_update` | Paperclip, Devin | W9 |
| OPS-2 | **Health** of runners, sources, router and scheduler, queryable and streamed | DeepSeek watchdog, dsh health board | W5 |
| OPS-3 | **Config as code**: git-backed config with validation at activation; the previous revision stays active on failure | Paseo Hub, AgentConnect | W10 |
| OPS-4 | **Export / import** of ledger, notes and config | OpenBot local data | W10 |
| OPS-5 | Metrics endpoint; OpenTelemetry propagation through ACP `_meta.traceparent` | ACP meta-propagation | W5 |
| OPS-6 | Self-hosted single process; no third-party control plane required | owner, OpenBot self-hosted | — (deployment) |

### AUTH: hosted identity and organizations

| ID | Requirement | From | Verified by |
|---|---|---|---|
| IAM-1 | **Hosted sign-in**: with an OIDC issuer configured, the server verifies an identity token (issuer, audience, signature, expiry) and exchanges it for its own expiring session; bearer tokens remain the default when no issuer is configured | owner request, AgentConnect | W11 |
| IAM-2 | **Organizations** own workspaces; members hold one role (owner / admin / member / viewer), the role decides the session's scopes, and an organization always keeps at least one owner | owner request, Paperclip | W11 |
| IAM-3 | **Invitations** are single-use, expiring, addressed to one email, and accepted only by the matching identity | owner request | W11 |

### API: interface qualities

| ID | Requirement | From | Verified by |
|---|---|---|---|
| API-1 | Versioned `/v1`; the typed contract generates OpenAPI 3.1 and MCP tool schemas | — | `contract/gen.ts` |
| API-2 | `Idempotency-Key` on every write; client-supplied ids for inputs and actions | Conductor `messageId`, ACP v2 | W4 |
| API-3 | Cursor pagination; one error envelope with `code` and `userMessage` | Conductor | all |
| API-4 | **Auth**: scoped owner tokens; agent tokens bound to (run, fence); runner tokens; webhook URL secrets | — | W7 |
| API-5 | SSE stream resumable by `Last-Event-ID` (= ledger seq); signed outbound webhooks | AHP replay, Managed Agents webhooks | W4 |
| API-6 | Management by coding agents: an MCP server and CLI mirroring the API, plus a skill | Conductor MCP, Rex, Paseo | `contract/gen.ts` (generated management MCP) |
| API-7 | Documented rate limits and payload limits per operation class | — | API-REFERENCE |

## Non-goals (v1)

- Multi-tenant SaaS.
- Agent-to-agent chat outside tasks and inputs. Hermes: "comments are the protocol".
- A plugin marketplace.
- A computer-use/browser runtime of our own. Runtimes bring their own tools.
- Hosting models.
