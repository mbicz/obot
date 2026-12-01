# Code state and comparison

Measured on 2026-11-28 against `main`. The
counts come from the commands in §7. The comparison uses the product notes in
`REQUIREMENTS.md`; the other systems were not independently tested here. See
[`DEMO.md`](DEMO.md) for the five-minute demo script and
[`COMPLETION.md`](COMPLETION.md) for the 100-gate score.

## 1. Code inventory

| Area | Files | TypeScript LOC | Notes |
|---|---:|---:|---|
| `contract/` | 17 | 2,229 | typed source of truth and generators |
| `app/server/` | 30 | ~11,500 | ledger, intake, supervisor, chat, memory, plugins, pairing, sealed, AHP, REST |
| `app/studio/src/` | 19 | 4,688 | React console |
| `app/test/` | 7 | 2,800 | unit and harness tests |
| `app/eval/` | 3 | 500 | 4-model × 7-scenario matrix, anchored to deterministic stories |
| `app/clients/`, `app/web/` | 2 | 64 | CLI and legacy web client (assets separate) |
| `app/desktop/` | 1 | 101 | Electron shell (CommonJS glue) |
| `site/` | 2 | 281 | landing page and static server |
| **Total** | | **19,572** | TS/TSX only, plus the desktop shell and landing page |

Contract surface: **83 requirements · 163 operations · 17 agent tools · 15
server events · 200 schemas · 11 walkthroughs · 296 tagged elements**.

Server: 30 modules, SQLite migrations **v1–v19**, one process.

- `ledger.ts`: append-only entries, event outbox, commands, rooms, tasks, runs,
  sessions, inputs, triggers, attention, grants, actions, notes, surfaces.
- `ambient.ts`: sources → envelopes → subscriptions/triggers → tasks.
- `supervisor.ts`: leased runs, dispositions, recovery, bounded loop.
- `chat-service.ts`: room routing, per-room queues, partial-aware steer.
- `ahp.ts`: AHP 1.1 projection over WebSocket.
- `index.ts`: Management REST `/v1`, MCP `/mcp`, CloudEvents, webhooks.
- `relay.ts`: ciphertext-only WebSocket relay for a host behind NAT.
- `runtime.ts`: ACP, CLI, completion and fake adapters.
- `memory.ts`: notes, dream cycle, per-turn injection and inferred owner memory.
- `mem0.ts`: optional mem0-compatible semantic index; the ledger stays truth.
- `sources.ts`: native GitHub, Slack and Linear webhook normalization.
- `demo.ts`: seeded workspace for onboarding and demos.

Implemented `/v1` operations: **about 108 of 144** in `contract/api.ts`, plus
`/mcp` JSON-RPC and `/ahp` WebSocket. The remaining operations are typed and
generated but not wired to a handler. The server also exposes a few operations outside the
Management contract (`POST /v1/actions`, agent surfaces, task runs, sessions). The largest unwired groups are config, views,
skills, knowledge, templates, policies, credentials, outbox, notifications,
task budgets and outbound webhooks.

Studio: eight wired pages (`Room`, `Bots`, `Memory`, `Activity`, `Needs you`,
`Tasks`, `Schedules`, `Settings`), plus a first-run onboarding screen.
`Home.tsx` remains unwired. `app/desktop` is an Electron shell; `site/` is the
landing page and `Dockerfile`/`docker-compose.yml` are the deployment path.

## 2. Runtime boundaries

| Boundary | State | Evidence |
|---|---|---|
| Management REST `/v1` | implemented for the contract operations wired in `index.ts` | `app/server/index.ts` |
| Session AHP 1.1 `/ahp` | implemented: root, session, room chat snapshots, turn lifecycle, cancel/steer | `app/server/ahp.ts`, studio e2e |
| MCP JSON-RPC `/mcp` | implemented: `initialize`, `tools/list`, `tools/call` for `emit_event`, `list_sources`, `get_agent` | server, contract tools |
| CloudEvents / webhooks | implemented: structured/binary CloudEvents, Standard Webhooks HMAC, source ingest | `app/server/index.ts`, `ambient.ts` |
| ACP downstream | implemented: local stdio, direct ACP, CLI shell-out, completion adapter, fake | `app/server/runtime.ts` |
| Auth | bearer tokens and hosted OIDC sessions; every operation's scope enforced from `contract/generated/scopes.json`; organizations, roles and invitations | `config.ts`, `oidc.ts`, `access.ts`, `index.ts` |
| Multi-tenant | organizations share a list of workspaces; members hold owner/admin/member/viewer; one process, one database | schema, ledger |

## 3. Implemented, partial, absent

### Implemented

- Durable ledger and event outbox; migrations v1–v27.
- Workspaces, agents, souls, roles, manifests, explicit rooms and DMs.
- Chat rounds: idempotent owner input, durable replies, `@handle` routing,
  room-lead default, bounded rounds, multi-speaker parts, `chat.round`.
- Room control blocks: `spawn`, `handoff`, `configure`, `create-child`.
- AHP chat: snapshots, seq replay, server-owned turn lifecycle,
  `chat/turnCancelled`, steered turns.
- Stop and steer: provider abort, persisted partial, corrected turn seeded with
  the partial.
- Event intake: sources, allowlists, CEL subscriptions, event triggers, decision
  router, dispositions.
- Tasks and runs: leases/fences, recovery ladder, one typed disposition,
  corrective wake, attention.
- Bounded autonomy: `obot.loop.*`, `satisfied`, hybrid completion contracts
  (`owner-ack` or a task-scoped observation).
- A2UI 1.0 Basic Catalog renderer and pinned profile surfaces.
- Memory: workspace notes with version history, a dream cycle with citations and
  a digest precondition, per-turn injection stored on the reply, inferred
  memories from ordinary language (`remember`, `always`, `never`, preferences,
  frustration), background dreaming every `OBOT_DREAM_MS`, and an optional
  mem0-compatible semantic index. Pinned owner notes are never dropped by a dream.
- Studio: room-first shell, room switcher, roster rail, bot profiles, time-wake
  presets, Stop/Steer composer, a Memory page, and memory badges on replies.
- Desktop: an Electron shell that starts the Bun server and Studio in one window.

### Partial

| Area | Implemented | Missing |
|---|---|---|
| Streaming | LiteLLM streams token deltas; AHP forwards `chat/delta`; replay keeps the full part | CLI runners emit whole turns |
| Steering | abort + corrected turn from the partial | mid-stream injection |
| Autonomy | bounded loop, hybrid contract, generic `observation`; `plugins/github.ts` verifies `ci-green`/`pr-*` | forge polling (webhooks only) |
| Event channels | generic envelope + CEL; MCP/CloudEvents/webhook ingest; Slack, GitHub plugins | Linear, email, Kafka consumers, MCP push |
| Rooms | explicit rooms/DMs, membership, per-room queues | typing/join/leave presence; room-level ACL |
| Task queue | inputs with `steer`/`followup`/`interrupt`/`collect` | reorder/cancel endpoints (`PATCH /v1/inputs/{id}`) |
| Memory | ledger, notes, version history, dream cycle, per-turn injection, recall, inferred owner language, background dreaming, optional mem0 index | proposals, SQL query, automatic CI/PR observations, model-assisted dream quality not measured |
| Authority | grants, actions, tainted flag | separate authority service; credential store |
| UI | seven wired pages, memory badges, command chips, desktop shell | Home/Feed dead code; no mobile client; bundle not split; Electron packaging not configured |
| Eval | DeepSeek passes six scenarios | Wider model matrix; five deterministic user stories in `stories.test.ts` |

### Absent

- A2A delegation and AG-UI projection.
- AHP automation channels and remote runners.
- Kafka/Redis/NATS consumers and MCP server-push subscriptions.
- Budget enforcement and cost-aware routing.
- Memory proposals and read-only SQL over the ledger.
- Workflow templates with approval steps.
- Policies with observe → auto promotion.
- Config sync/revisions and workspace views.
- Credentials, outbox, notifications, exports/imports, webhooks management.

## 4. User stories

Status is relative to the stories in `REQUIREMENTS.md`. “Partial” means the
durable path exists but a user-facing step or adapter is missing.

| Story | obot | DeepSeek dsh | OpenBot | Grok Bot | Others |
|---|---|---|---|---|---|
| Talk to named bots in shared/project rooms and DMs | yes: explicit rooms, DMs, per-room queues | no: single repo/single agent | yes: bot rooms | partial: named bots, one conversation | AgentConnect: no room; Paseo: workspace chat |
| Persistent agents with versioned identity | yes: agents, souls, roles, manifests | yes: isolated workers | yes: persistent agents, 8 KiB memory | yes: named bots, own memory + shared facts | Letta: memory stores |
| Steer / interrupt / queue | partial: steer and interrupt; reorder/cancel typed only | partial: batch routing, no live steer | yes: FIFO with steer/interrupt/reorder/cancel | unknown | Conductor: message ids, status |
| Ambient wakes from events, schedules, mentions | partial: intake + schedules + mentions; adapters missing | yes: Source → Trigger → Thread → Eval → Mandate → Ticket | yes: triggers | yes: routines on schedule/event | Paseo: schedules |
| Durable tasks and runs | yes: task/run/session, leases, dispositions, recovery | yes: Ticket | yes: tasks/workflows | partial: routines | Conductor, Paperclip |
| Autonomy until satisfied | partial: bounded loop + hybrid contract | yes: eval gate | partial | partial | Paperclip: disposition/cooldown; Hermes: PR contracts |
| Approvals / “Needs you” | yes: Attention; answer only, no withdraw | yes: `human_action` | yes: workflow approvals | partial | Paperclip |
| Memory as a compiled view | partial: notes, dream cycle and per-turn injection; no proposals or SQL recall | yes: inline/spill/chain recall | partial | partial: shared facts | AgentConnect: Dream; Letta |
| Natural-language configuration | partial: inferred memory, preferences and frustration; explicit `forget`/`recall`/`wake`/`watch` remain as text fallbacks | yes: `human_action` | partial | partial: routines | Paperclip: approvals |
| Mobile or multi-client | partial: responsive web; no native client | CLI/TUI | yes: mobile + web | yes: app | Paseo: desktop |
| Open protocols and self-hosting | yes: REST, AHP, MCP, CloudEvents, ACP, SQLite | partial: internal, single repo | no: proprietary, PolyForm NC | no | AgentConnect: proprietary; Muse: hosted VM |

## 5. Technology

| Dimension | obot | DeepSeek dsh | OpenBot | Grok Bot | Others |
|---|---|---|---|---|---|
| Durable truth | SQLite ledger + outbox | internal service | service | proprietary | Conductor: tasks; AgentConnect: control plane |
| Protocol surface | REST `/v1`, AHP, MCP, CloudEvents, ACP | internal | proprietary API (~431 ops) | proprietary | AHP: open; others proprietary |
| Auth | bearer tokens, hosted OIDC sessions, organization roles | unknown | account service | account | Muse: Sentinel authority |
| Isolation | organization → workspace boundary, one process | single repo, isolated workers | hosted service | hosted | Muse: one VM per user; AgentConnect: plane/daemon/relay |
| Streaming | provider streams internally; AHP whole parts | unknown | unknown | unknown | AHP has no token delta here |
| Autonomy | task → run → disposition; bounded loop; hybrid contract | eval gate + mandate | bot loop | routines | Paperclip: disposition/cooldown; Hermes: PR contracts |
| Memory | ledger notes + dream cycle + optional mem0 semantic index | inline/spill/chain recall | 8 KiB essential memory | own memory + shared facts | AgentConnect: Dream; Letta: stores |
| UI | web Studio, room-first | CLI/TUI | mobile + web | app | Paseo: desktop |
| Deployment | single process + SQLite + local runners | single repo | hosted account service | hosted | Muse: hosted VM; AgentConnect: plane/daemon/relay |

### DeepSeek dsh / Super-agent

Adopted: router never executes; isolated workers; Source → Trigger → Thread →
Eval → Mandate → Ticket; person-only subscription pass-through; inline/spill/
chain recall; structured `human_action`; 100-word replies; observe → auto
policies; speculative silent work; watchdog; batch routing.

obot has: durable ledger, tasks/runs, subscriptions, event intake, rooms, AHP,
ACP runners. obot does not have: the eval gate, policy promotion, recall chain,
speculative work, batch routing, or the mandate pipeline as a single typed path.

### OpenBot

Adopted: persistent agents and workspaces; FIFO queue with steer/interrupt/
reorder/cancel; handoffs; workflow approvals; provider fallback; mobile + web;
8 KiB essential memory.

obot has: persistent agents, rooms, steer/interrupt, handoffs, ACP runners,
open API. obot does not have: the full FIFO reorder/cancel UI, workflow
approvals, provider fallback as a user-facing flow, a mobile client, or OpenBot's
API breadth.

### Grok Bot

Adopted: several named bots with own memory plus shared user facts; a primary
bot coordinates; routines on schedule or event; reset keeps memory; memory is
not a source of truth.

obot has: named bots, a coordinator per workspace, schedules and event wakes,
durable memory rows, reset-by-session. obot does not have: shared user-fact
scope wired end to end, the same conversational UI, or hosted multi-bot
conversation.

### Meta Muse, AgentConnect, Paseo, Conductor, Paperclip, OpenClaw, Hermes

- Muse: obot has grants/actions/tainted flag, not a separate Sentinel authority
  or per-user VM isolation.
- AgentConnect: obot has a single process + SQLite, not the control-plane/
  daemon/relay split or staged Dream rebuild.
- Paseo: obot has a web console, not a desktop app; both use local agents.
- Conductor: obot has tasks, worktrees, message ids and provenance; it does not
  expose Conductor's SQL-over-transcripts path.
- Paperclip: obot has dispositions, leases/fences, recovery and attention; it
  does not have the full budget/cooldown enforcement.
- OpenClaw: obot has input lifecycle and quiet results; it does not have the
  consolidation writer or the standing-intent budget model.
- Hermes: obot has fresh sessions per run and recovery notes; it does not have
  PR completion contracts wired to observations.

## 6. Paths to explore

Ordered by user-story impact, not by novelty.

1. **Wire the missing owner-loop operations.** `GET /v1/entries`,
   `POST /v1/attention/{id}:withdraw`, `PATCH /v1/inputs/{id}`,
   `GET /v1/runs`, `POST /v1/runs/{id}:cancel`, task brief/timeline/
   subscriptions, source patch/delete/test, runner registration. This closes the
   gap between the 143-operation contract and the 69 wired operations.
2. **AHP token deltas and mid-stream steering.** Project provider chunks as AHP
   deltas, keep the persisted partial, and let a steer continue from the live
   prefix instead of restarting the turn.
3. **Event adapters.** Slack Socket Mode, GitHub webhook + poll, Linear, email
   IMAP/Gmail, Kafka consumer, MCP server-push. Each writes the same `Envelope`;
   no second policy surface.
4. **Memory depth.** Proposals, read-only SQL query over the ledger, and a
   measured model-assisted dream cycle. Run the dream cycle against real
   conversations and evaluate precision/recall; keep mem0 optional until it
   proves better than lexical retrieval on this data.
5. **CI/PR observation feed.** Write task-scoped observations from CI and PR
   events so `ci-green`, `pr-approved` and `pr-merged` verify without the owner.
6. **Auth and isolation.** Token management, OAuth/OIDC, workspace isolation,
   optional hosted mode. **Done:** hosted OIDC sessions, organizations, roles,
   invitations and contract-derived scope enforcement.
7. **Studio and desktop polish.** Remove `Home.tsx` and `Feed.tsx`, split the
   bundle, add a mobile/PWA target, and finish Electron packaging (icons, signed
   builds, auto-update). Keep machine configuration under Advanced.
8. **Eval matrix.** Run the six scenarios on DeepSeek, GLM and Qwen; add a
   deterministic user-story eval that does not depend on a model. **Done:**
   `app/test/stories.test.ts` runs five journeys with no model or network.
9. **Observability and budgets.** Usage, budget enforcement, outbox/notifications,
   cost-aware runtime fallback.
10. **Remote runners.** Runner registration, outbound WebSocket runner, Paseo
    adapter. Keep ACP as the downstream port.

## 7. Verification

| Gate | Command | Result (2026-11-23) |
|---|---|---|
| App typecheck | `bun run --cwd app typecheck` | pass |
| Studio typecheck | `bun run --cwd app/studio typecheck` | pass |
| App tests | `bun run --cwd app test` | 219 pass / 7,861 assertions |
| App e2e | `bun run --cwd app e2e` | 219 checks |
| Studio e2e | `bun run --cwd app/studio e2e` | 181 checks |
| UX proof | `bun run --cwd app/studio proofs` | 6 flows, 3 videos, 24 screenshots |
| Contract | `bun run gen -- --check && bun run check` | up to date; 83/163/17/11, 200 schemas |
| Proofs | `bun run --cwd app/studio proofs` | `docs/proofs/manifest.json`; hash-bound to the Studio source |
| Eval | `OBOT_EVAL_MODELS=deepseek-v4.1-flash-1017 bun run --cwd app eval` | six scenarios pass (host capacity permitting; a blocked run keeps the last report) |

The composer fix is covered by “clears the composer when a turn is sent”. The
memory cut is covered by remember/inference/dream/injection checks in the Studio
e2e and by memory tests in `app/test/core.test.ts`.
