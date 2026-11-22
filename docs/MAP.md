# Build map and comparison

A single review sheet: what exists, what is thin, what is absent, and how it
compares to the products and protocols it borrows from. Use it to decide the
next cut rather than to admire the green gates.

Status legend: **real** (durable and exercised end to end), **thin** (works but
narrow), **absent** (not built).

## 1. Layer map

```
contract/             typed source of truth (80 reqs, 134 ops, 17 agent tools)
  └─ generated/       OpenAPI, MCP schemas, reference, walkthroughs
app/server/
  ledger.ts           SQLite append-only ledger, outbox seq, commands, turns
  ambient.ts          sources → envelopes → subscriptions/triggers → tasks
  supervisor.ts       tasks → leased runs → sessions → one disposition
  runtime.ts          ACP / CLI / completion / fake adapters
  chat-service.ts     one room, @handle routing, rounds, control blocks
  ahp.ts              AHP 1.1 projection of the ledger over WebSocket
  index.ts            Management REST /v1, MCP /mcp, CloudEvents /v1/events
app/studio/           Room, Bots, Work, Schedules, Settings
app/eval/             six agent-behaviour scenarios against a real model
```

Two wire APIs share one ledger: Management REST `/v1` and Session AHP 1.1 over
`/ahp`. Event ingestion adds MCP JSON-RPC `/mcp` and CloudEvents
`POST /v1/events`. ACP stays downstream, host-to-runner. The ledger is truth;
AHP and the Studio are projections.

## 2. What is built

| Area | State | What is real |
|---|---|---|
| Durable ledger | real | append-only entries, `seq`, outbox, feed projection, attention, notes, grants, actions, commands, AHP turns/actions (migrations v1–v9) |
| Chat round | real | durable owner claim before inference, idempotent reply id, one shared room per workspace, `@handle` routing, bounded six-turn round, `chat.round`, multi-speaker markdown parts |
| Room control blocks | real | coordinator-only `spawn`, `handoff`, `configure`, `create-child`; fenced block stripped from transcript |
| AHP chat | real | `dispatchAction` accepts `chat/turnStarted` only; host owns `chat/turnStarted`/`responsePart`/`turnComplete`/`error`; snapshots and seq replay |
| Manifest | real | `Agent.parent`, `skills`, `plugins`, `subscriptions`; cycle/cross-workspace rejection; `:child` |
| Event intake | real | MCP `emit_event`, CloudEvents structured/binary, Standard Webhooks HMAC, source allowlists, subscriptions before triggers/router |
| Subscriptions | real | CEL over the envelope, `start`/`queue`/`observe`, `self`/`orchestrator`, goal templates |
| Tasks and runs | real | durable tasks, leases and fences, recovery ladder, exactly one disposition, corrective wake, attention |
| Runtime | real | direct ACP, CLI shell-out with allowlists, completion provider, deterministic fake |
| A2UI | real | Basic Catalog renderer, bindings, tolerant buttons, surface serialization, pinned bot profile surface |
| Studio | real | room-first shell with explicit project rooms and DMs, roster rail, Stop/Steer composer with AHP-first and LAN HTTP fallback, bot profiles with time wakes, Tasks, Schedules, Settings |
| Verification | real | 45 app tests / 252 assertions, 45 app e2e checks, 48 studio e2e checks, contract gen/check/typecheck, six-scenario eval on DeepSeek |

## 3. What is thin

| Area | Why it is thin | Consequence |
|---|---|---|
| Streaming | the LiteLLM provider streams internally and keeps the partial; AHP still projects whole parts | no token deltas in AHP; the partial appears when the cancelled turn commits |
| Interrupt / steer | abort at the provider boundary plus a corrected turn seeded with the persisted partial | the owner can stop or redirect a live turn; there is no mid-stream injection |
| Autonomy | bounded task loop (`obot.loop.*`); a satisfied claim is accepted when a declared contract is verified by durable evidence, otherwise the owner decides | checks without evidence still need a real CI/PR observation feed |
| Event channels | generic labels exist (MCP, Kafka, webhook/CloudEvents, GitHub, Slack, Linear), but no Kafka consumer or MCP push adapter | "what wakes this bot" is legible; transport adapters are still bridges |
| Room presence | presence is a state dot; no typing, join/leave, or per-room membership | the room reads as a place now, but not a live social space |
| Multi-room | explicit project rooms and one-bot DMs are implemented; the Lobby is the only default | no topic channels or room-level ACLs yet |
| Eval matrix | DeepSeek passes six scenarios; GLM/Qwen were unavailable | model-neutral claim is not proven |

## 4. What is absent

- OAuth/OIDC (only the optional bearer seam).
- Multi-tenant isolation.
- A2A delegation and AG-UI projection.
- AHP automation channels and remote runners.
- Kafka/Redis/NATS consumers and MCP server-push subscriptions.
- Budget enforcement and cost-aware routing (fields exist, enforcement is thin).
- A satisfaction oracle independent of the agent's own claim.

## 5. Event model map

```
Source ──► Envelope ──► intake
  kind        id           1. duplicate check
  allow       source       2. self / allowlist
  bots        actor        3. enabled agent subscriptions
  config      addressed    4. explicit event triggers
  poll        text         5. addressed agents
              threads      6. decision router
              url
                    │
                    ▼
        Task ──► Run ──► Disposition ──► Feed / Attention
```

Today the generic part is the envelope, CEL matcher, delivery modes and one
intake path. The non-generic part is the adapter layer: each source kind has its
own shape, and the Studio hides the whole thing behind a CEL field.

### Proposed generic wake interface

One vocabulary for "what wakes this bot", regardless of transport:

| Channel | Example | Maps to |
|---|---|---|
| Time | every weekday at 09:00 | `ScheduleTrigger` (implemented first) |
| MCP | a tool or resource event from an MCP server | `Source(kind: mcp)` + subscription |
| Kafka | a message on `build-events` | `Source(kind: kafka)` + normalized ingest |
| Webhook / CloudEvents | a signed HTTP event | `Source(kind: webhook/cloud)` |
| Room | `@handle` or auto-join | `AgentChatConfig` |

Every channel normalizes to the same `Envelope` and enters `AmbientLoop.intake`.
A bot's profile should list these in plain language, not CEL. CEL remains the
precise editor behind "Advanced".

## 6. Autonomy map

Today:

```
queued task → leased run → one session turn → one disposition
```

Implemented "loop until satisfied":

```
task.env obot.loop.{until,max,round}
  run → disposition done + satisfied:false
      → append followup input "continue until …"
      → task queued again (round + 1)
  disposition done + satisfied:true → done
  round == max → Attention ("loop budget exhausted")
```

The agent declares satisfaction; the host bounds it. The loop survives process
restarts because it lives on the durable task. An owner interrupt can stop it.
The missing piece is an independent satisfaction oracle (CI green, owner ack,
CEL over observations).

Comparison:

| System | Loop model | Difference |
|---|---|---|
| LangGraph | graph nodes + checkpoints, explicit cycles | obot keeps a durable task/run ledger and typed dispositions instead of a graph runtime |
| AutoGPT / OpenHands | agent loop in one process | obot's loop survives process death and is bounded by budget and attention |
| Paseo | task/workspace agents with schedules | obot adds event subscriptions and a shared room |
| OpenBot | bot rooms and tasks | obot owns the ledger and protocol boundaries; no OpenBot API |

## 7. Room map

Rooms are explicit. Every workspace starts with a Lobby whose only member is the
coordinator; a bot joins a room only when added. `@handle` routes to room
members, no mention goes to the room lead, a reply may pull in a teammate,
`autoJoin` picks up an agent-to-agent thread among members, capacity can spawn,
and replies can carry A2UI. A DM is a room with one bot.

Implemented room-first shell:

- the room is the landing surface, not a drill-down;
- a room switcher creates project rooms and DMs; **Members** edits the explicit
  membership;
- a compact roster rail shows who is in the room, presence and what wakes them;
- the composer has **Send**, **Steer** and **Stop** while a turn is live;
- profiles are one click from the rail, and configuration stays behind Advanced.

This was the correction to the bots-first Home: the extra dashboard made the room
feel secondary. The room is the product; the roster is its index.

## 8. Comparison

| Dimension | obot | OpenBot | Grok / Muse | AgentConnect | Paseo | dsh | Kafka-style bus |
|---|---|---|---|---|---|---|---|
| Primary object | workspace, bot, task, run | bot + room | conversation + feed | control plane / runners | workspace + agent | ticket / worker | topic / consumer |
| Shared room | yes, one per workspace | yes | conversation | no | workspace chat | no | no |
| Durable truth | ledger + SQLite | their service | proprietary | control plane | local | SQLite | log |
| Event model | envelope + CEL + sources | triggers | feed | subscriptions | schedules | rules | topics + consumer groups |
| Autonomy | task → run → disposition | bot loop | ambient | runners | agent loop | worker loop | consumer loop |
| Protocols | REST `/v1`, AHP, MCP, CloudEvents, ACP | proprietary | proprietary | proprietary | proprietary | internal | Kafka protocol |
| UI | thin React console | polished app | polished app | dashboard | desktop app | CLI/TUI | none |
| Strength | standards boundaries, durable state | product polish | conversation feel | plane split | local agents | routing rigor | scale |
| Weakness | UI still busy, no streaming/interrupt | closed API | closed | no room | no ledger | no UI | no agent semantics |

The honest read: obot is stronger than the references on durable semantics and
open boundaries, and weaker on room feel, streaming, event legibility and
autonomy. The next cut should close those four without importing a proprietary
API.

## 9. Verification map

| Gate | Command | Current |
|---|---|---|
| App tests | `bun test --cwd app` | 45 pass / 252 assertions |
| App e2e | `bun run --cwd app e2e` | 45 checks |
| Studio e2e | `bun run --cwd app/studio e2e` | 48 checks |
| Contract | `bun run gen -- --check && bun run check` | up to date; 80/143/17/10 |
| Eval | `bun run --cwd app eval` | DeepSeek passes all six scenarios (2026-11-21) |

All four gates were re-run after the rooms/DMs, time-wake and partial-steering
cut.

## 10. Review questions

1. ~~**Rooms**~~ — decided: explicit project rooms and one-bot DMs, with a
   coordinator-only Lobby.
2. ~~**Channels**~~ — decided: time first (`ScheduleTrigger`), then MCP push,
   Kafka bridge and signed HTTP through the same envelope intake.
3. ~~**Satisfaction**~~ — decided: hybrid. The agent declares `satisfied`; the
   host verifies every declared completion contract against durable evidence
   (`owner-ack` or an observation scoped to the task). A satisfied loop with no
   contract asks the owner once instead of closing silently.
4. ~~**Interrupt**~~ — decided: abort and start a corrected turn seeded with the
   persisted partial. Token injection remains a later option.
5. ~~**Visibility**~~ — decided: plain-language time presets on the profile
   (“Every weekday at 9”, “Every hour”, “Custom…”), with raw cron only under
   Custom. Raw event subscriptions stay in Advanced.

## 11. Suggested next cut

1. ~~Make the room the landing page and add the roster rail (UI only).~~ Done.
2. ~~Add **Stop / Steer** to the composer and the AHP/REST path.~~ Done.
3. ~~Replace the CEL-first wake editor with plain-language channels; keep CEL in
   Advanced.~~ Done; time is the first real channel.
4. ~~Add a bounded task loop with `satisfied`.~~ Done.
5. ~~Add explicit project rooms and one-bot DMs.~~ Done.
6. ~~Re-run all gates.~~ Done: 45/252, 45, 48, contract 80/143/17/10.
7. Next: AHP token deltas, Kafka/MCP push adapters, and a CI/PR observation
   feed that can verify `ci-green` and `pr-*` contracts without the owner.
