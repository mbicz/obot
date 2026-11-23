# API boundaries

obot exposes two wire APIs with different jobs. Both read the same durable ledger.
Neither is a re-implementation of another product's API.

## The two APIs

| API | Transport | Job | Owner |
|---|---|---|---|
| **Management** `/v1` | HTTP REST + SSE | Create and control ambient agents, workspaces, schedules, triggers, tasks, feed, attention, grants, config, ops | `app/server/index.ts`, `contract/` |
| **Session** `/ahp` | AHP 1.1.0, JSON-RPC 2.0 over WebSocket | Project shared session state to clients: root, sessions, chats, replay | `app/server/ahp.ts` |

**ACP is downstream, not a client API.** Clients never speak ACP to a session.
obot owns the session and the ledger; a runner speaks ACP to the agent process.

```
web / CLI / editor / mobile
        │  management: REST /v1 + SSE
        │  session:    AHP /ahp (WS)
        ▼
      obot (ledger = truth)
        │  ACP (session/new, prompt, load, cancel)
        ▼
      agent runtime (opencode, Claude Code, Codex, …)
```

## Standards map

| Standard | Where | Status |
|---|---|---|
| **AHP 1.1.0** | `/ahp` session/sync API | Implemented read-only slice; version negotiated at `initialize` |
| **ACP** | Runner port, downstream agent sessions | Implemented (`DirectAcpRuntime`, CLI adapter) |
| **MCP** | Agent tools and management tools generated from `contract/`; event push at `/mcp` | Tool list generated; `/mcp` JSON-RPC implements `initialize`, `tools/list`, `tools/call` for `emit_event`, `list_sources`, `get_agent` |
| **A2A** | Agent-to-agent, later | Not adopted |
| **AG-UI** | Optional generative-UI transport, later | Not adopted; A2UI is carried in markdown |
| **A2UI 1.0** | Studio surfaces and agent-rendered UI | Implemented renderer for the Basic Catalog |
| **CloudEvents 1.0** | `POST /v1/events` | Structured JSON and binary `ce-*` headers |
| **Standard Webhooks** | Source webhooks | HMAC-SHA256 over `id.timestamp.body`, five-minute window |
| **OpenAPI 3.1** | Management API description | Generated from `contract/` |
| **RFC 9457** | Target management error format (`application/problem+json`) | Target convention; current `/v1` returns the typed `ApiError` envelope |
| **cursor + limit** | Management list operations | Partly present: `limit` and `after`; `Page<T>.next` exists but not every list fills it. Target is opaque cursors on every list |
| **Idempotency-Key** | Management writes | Client-supplied ids and durable command claims exist; the header mapping is a later convention |

## AHP channels in obot

| Channel | Projection | Status |
|---|---|---|
| `ahp-root://` | `RootState.agents` from ledger agents; `_meta` carries host, version and ledger seq | Implemented |
| `ahp-session:/<workspace>` | Ambient session for one workspace: title, status, activity, chat catalog, `defaultChat` | Implemented |
| `ahp-chat:/<workspace>` | Lobby (legacy URI): completed owner turns, one part per agent reply, live turn actions, `dispatchAction` for `chat/turnStarted` and `chat/turnCancelled` | Implemented |
| `ahp-chat:/<workspace>/<room>` | Explicit project room or DM with the same projection | Implemented |
| `ahp-automations://` | Schedules and triggers as an automation catalogue | Later, feature-flagged (AHP automation is experimental) |
| `ahp-automation-run:/<id>` | One firing or task run as an automation run | Later, feature-flagged |

`ahp-session` is a workspace, not an ACP session. Task ACP sessions and transcripts
stay behind `/v1` until their projection is specified. `ahp-chat` is a room
room; it is not a task transcript.

## Agent subscriptions and room routing

Two pieces of agent configuration cross the Management boundary and shape the
Session boundary:

- **`Agent.subscriptions`** (`PATCH /v1/agents/{id}`) is the explicit list of
  events that wake a bot: CEL over the normalized envelope, a mode (`start`,
  `queue`, `observe`), an optional source, a role and a goal template. Intake
  evaluates enabled subscriptions before event triggers, addressed agents and the
  decision router. A subscription never authorizes; the source allowlist does.
- **`Agent.chat`** is the room contract: `handles` for `@mention`, `autoJoin` for
  picking up an agent-to-agent thread, `capacity` and `spawnOnCapacity`. The
  coordinator may emit one typed `obot-action` control block (`spawn`,
  `handoff`, `configure` or `create-child`), which the host strips from the
  transcript and executes through the ledger.
- **`AgentManifest`** (`GET/PUT /v1/agents/{id}/manifest`) is the protocol object
  for one bot: `parent`, injected `skills`, `plugins` (MCP servers or runtime
  tools), and the full subscription list. A parent must be in the same workspace
  and cannot form a cycle; `POST /v1/agents/{id}:child` creates a child under a
  sibling. The workspace coordinator is the primary agent; siblings have no
  parent; children point at the sibling that owns them. The tree is derived, not
  stored twice.
- **`AgentSurface`** (`GET/PUT/DELETE /v1/agents/{id}/surface`) is the generated
  A2UI profile surface pinned to one bot. The body is the raw A2UI message array
  (capped at 200 KB); the Studio replays it through the same reducer as a chat
  surface. The default profile is rendered by the Studio, so deleting the row
  restores it.

**Memory** is a ledger projection. `GET/PUT /v1/notes` and
`POST /v1/notes/{id}:retire` manage workspace-scoped, versioned notes with
citations. `POST /v1/consolidations` stages a dream cycle over a ledger window;
`POST /v1/consolidations/{id}:adopt` applies it only when the live notes digest
still matches, and `POST /v1/recall` returns lexical hits. Per-turn injection is
stored on `ChatMessage.memory`, not in the stable system prefix. An optional
mem0-compatible semantic index can be configured with `OBOT_MEM0_URL`; the
ledger remains the source of truth.

**Memory** is a ledger projection. `GET/PUT /v1/notes` and
`POST /v1/notes/{id}:retire` manage workspace-scoped, versioned notes with
citations. `POST /v1/consolidations` stages a dream cycle over a ledger window;
`POST /v1/consolidations/{id}:adopt` applies it only when the live notes digest
still matches, and `POST /v1/recall` returns lexical hits. Per-turn injection is
stored on `ChatMessage.memory`, not in the stable system prefix. An optional
mem0-compatible semantic index can be configured with `OBOT_MEM0_URL`; the
ledger remains the source of truth.

**Rooms and DMs** are explicit containers. `GET/POST /v1/rooms`,
`GET/PATCH/DELETE /v1/rooms/{id}`, `GET/POST /v1/rooms/{id}/chat` and
`POST /v1/rooms/{id}/chat:interrupt` are the protocol. A bot is a member only
when added; a DM is a room with one bot. Every workspace starts with a Lobby
whose only member is the coordinator. The legacy
`/v1/workspaces/{ws}/chat` maps to the Lobby. AHP exposes each room as a chat
resource: the Lobby keeps `ahp-chat:/<workspace>` for compatibility, other rooms
use `ahp-chat:/<workspace>/<room>`.

A room round is bounded. Every reply is a durable `chat.agent` entry; a turn may
collect several markdown parts, each identified by its speaker. `chat.round`
closes the turn after all replies commit, so a later speaker is never dropped by
`lastSeenServerSeq` replay.

A live turn can be interrupted. AHP accepts `chat/turnCancelled` (client
dispatchable) and the host confirms it after aborting the provider request. The
Management API has room-scoped `POST /v1/rooms/{id}/chat:interrupt` (and the
legacy workspace route) for the LAN-safe path, and the normal chat POST accepts
`delivery: "steer" | "interrupt"`. A steer is an abort followed by a corrected
turn that continues from the persisted partial; the owner entry is durable, the
command is marked `cancelled`, and a cancelled turn keeps its partial but no
fabricated completion. An unlabelled mid-turn message is classified
deterministically (stop / steer / queue).

An autonomy loop is task configuration, not a hidden runtime: `task.env` carries
`obot.loop.until`, `obot.loop.max` and `obot.loop.round`. The agent ends a round
with `done` plus `satisfied`; the supervisor re-queues the same task with a
follow-up input until satisfied or the round budget ends, then creates one owner
Attention. The loop survives restarts because the task is the durable unit.

Satisfaction is a hybrid oracle. A `done` claim is accepted when every declared
`CompletionContract` is verified by durable evidence:

- `owner-ack` is verified by an answered Attention on the task.
- `ci-green`, `pr-approved` and `pr-merged` are verified by an `observation`
  entry scoped to the task whose text names the contract (for example
  `ci-green passed on the branch`). The check is evidence, not the bot's claim.
- A satisfied loop with no declared contract asks the owner once instead of
  closing silently.

Evidence enters through `POST /v1/entries` with
`{ workspace, kind: "observation" | "decision", scope, text, threads?, refs? }`.
An observation is a ledger entry with trust `observed` and a typed scope, so it
can be replayed and audited. CI and PR adapters should write observations through
the same route; no separate verification store exists.

A subscription's `handler` decides who acts on a match: `self` runs the subscribed
agent, `orchestrator` creates a coordinator task that names the subscribed agent.
The coordinator task can report a disposition; it cannot yet spawn work from a
disposition, so orchestrator routing is currently a decision surface, not a full
delegation loop.

## Event ingestion

Three entry points converge on `AmbientLoop.intake`, so source allowlists and
subscriptions are the only policy:

- **MCP JSON-RPC** at `POST /mcp`. `initialize` negotiates protocol `2025-06-18`;
  `tools/list` returns `emit_event`, `list_sources` and `get_agent`; `tools/call`
  runs them. `emit_event` builds a CloudEvents-shaped envelope and calls intake.
- **CloudEvents 1.0** at `POST /v1/events`. Structured JSON carries
  `specversion`, `id`, `source`, `type`, `subject` and `data`; binary mode uses
  `ce-specversion`, `ce-id`, `ce-source`, `ce-type`, `ce-subject` and `ce-time`
  with the body as data. The workspace comes from `?workspace=`, the body, the
  data, or the source row, in that order.
- **Plain envelope** at `POST /v1/events` (`id`, `source`, `workspace`, `kind`,
  `where`, `text`, `actor`, `addressed`, `threads`) remains the low-level form.
- **Source ingest** at `POST /v1/sources/{id}/ingest` normalizes a transport-
  neutral body (`id`, `kind`, `where`, `text`, `actor`, `isBot`, `addressed`,
  `threads`, `url`) into the same `Envelope`. This is the bridge for Kafka, MCP
  streams or any other producer that cannot speak CloudEvents: the source
  allowlist and subscriptions still decide, and the source's workspace is the
  target.

A source that sets `config.requireSignature`, or any request carrying
`webhook-signature`, is verified with Standard Webhooks: HMAC-SHA256 over
`webhook-id.webhook-timestamp.body`, base64, `v1,` prefixed, with a five-minute
replay window. A missing, stale or mismatched signature is `401`; the payload
never reaches intake.

## Projection rules

- **The ledger is truth.** Snapshots are recomputed from durable tables; AHP never
  owns state of its own.
- **`serverSeq` is the durable AHP action sequence (`ahp_actions`).** It is
  projected from ledger events and gives every action its own seq, so
  `lastSeenServerSeq` replay cannot skip a second action from one ledger event.
  SSE keeps the ledger event seq; the two cursors are intentionally separate.
- **Live actions are projections of durable events.** `chat/turnStarted` comes
  from the owner entry event, `chat/responsePart` from every agent reply
  (`part_<agentId>_<entryId>`), `chat/turnComplete` from `chat.round`, `chat/error`
  from a provider/commit failure, `session/chatUpdated` from owner/reply entries,
  and `session/activityChanged` from run, task or attention changes.
- **One reply is one ledger event, but several AHP actions.** Each
  `chat/responsePart` and the closing `chat/turnComplete` get distinct `serverSeq`s
  from `ahp_actions`; replay cannot skip a part or the completion. A failure has
  no new ledger event, so `chat/error` is ephemeral and not replayed.
- **Turn ids are durable.** A client `turnId` maps to `in_ahp_<hash(turnId)>` and
  is stored in `ahp_turns`, so snapshots and replay return the same id.
- **`dispatchAction` is narrow.** `chat/turnStarted` and `chat/turnCancelled` are
  accepted on a room chat channel. A start maps to `ChatService.submit`
  (`via: "api"`), so the durable command claim makes a re-dispatched turn
  idempotent. A cancel maps to `ChatService.interrupt` for that room. Invalid
  actions get an envelope with `rejectionReason`; the connection is never thrown
  away.
- **Unknown methods fail, unknown notifications are ignored.** The host is a
  tolerant reader of newer AHP clients; unknown events never throw.
- **Still no `createSession`, `createChat`, `completions`, `dispose*`, resource,
  terminal, automation, A2A, AG-UI or OAuth commands.** They return `-32601` or
  are absent from the advertised capabilities.

## Management conventions

- Paths stay `/v1`. This slice does not change them.
- Errors keep the typed `ApiError` envelope (`code`, `userMessage`, optional
  `detail`). RFC 9457 `application/problem+json` is the target; the mapping is a
  later, additive change.
- Lists use `limit` and `after`. `Page<T>` has an optional `next`, but not every
  list fills it; opaque cursors on every list is the target.
- Writes are idempotent by client-supplied ids. The `Idempotency-Key` header is a
  later mapping over the same durable command claim.
- Enums are read tolerantly: an unknown value from a newer peer is preserved or
  ignored, never treated as a crash.
- Auth is the existing optional bearer check (`OBOT_TOKEN`), also accepted as a
  query token for SSE, the AHP upgrade and source ingest URLs. `POST /v1/tokens`
  mints owner tokens stored only as SHA-256; `OBOT_AUTH=required` rejects requests
  without one. Webhook ingress at `/v1/hooks/{trigger}/{secret}` authenticates with
  its path secret instead. OAuth 2.1/OIDC is a later seam; no cookie or OAuth flow
  is implemented now.

## What we borrow from OpenBot

Conventions and later UI pieces only: typed feed cards, an attention lane, queue
semantics, and workflow approvals as product ideas. We do **not** adopt the
431-operation Team API, `ahpd`, its generated client, its WebRTC account service,
or its `bots`/`conversations` naming. Our domain stays agents, workspaces, tasks,
runs and sessions.

## One-way doors

| Decision | Why it is hard to reverse | Guard |
|---|---|---|
| AHP as the session wire format | Clients and editors bind to channel URIs and action semantics | Pin 1.1.0; negotiate at `initialize`; tolerant reader; replay from ledger |
| AHP action seq as `serverSeq` | AHP reconnect binds to `ahp_actions`; one ledger event may project to several actions | One durable action outbox; unique seq per action; SSE keeps the ledger seq |
| ACP downstream | Every runner implements ACP; AHP must not leak ACP shapes | Session broker port maps 1:1 to ACP (#17) |
| No OpenBot API | Its licence and moving Team API would become a permanent diff | Ideas only |
| No OAuth now | Auth changes are additive if the seam stays | Optional bearer check stays; token identity is already `tok_local` |

## Phasing

1. **Landed.** Read-only AHP: `initialize`, `ping`, `subscribe`, `unsubscribe`,
   `reconnect`, `listSessions`; root/session/chat snapshots; replay.
2. **Landed.** `dispatchAction` for `chat/turnStarted` and `chat/turnCancelled`;
   `chat/turnStarted`, one or more `chat/responsePart`, `chat/turnComplete` on
   `chat.round`, `chat/error`; active turn in snapshots; `@mention` routing,
   auto-join, explicit rooms and DMs, partial-aware steer.
3. **Next.** `createSession`, `createChat`, `completions`, `fetchTurns`/paging,
   token deltas, then feature-flagged automation channels; OAuth 2.1/OIDC;
   optional AG-UI.

## Non-goals for this slice

No OpenBot API, `ahpd`, OpenBot generated client, full AHP command surface,
automation channel, AG-UI, or A2A. Studio borrows OpenBot's visual language, not
its app or client.
