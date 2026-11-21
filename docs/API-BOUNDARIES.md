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
| **MCP** | Agent tools and management tools, generated from `contract/` | Contract surface; not wired to AHP |
| **A2A** | Agent-to-agent, later | Not adopted |
| **AG-UI** | Optional generative-UI transport, later | Not adopted |
| **OpenAPI 3.1** | Management API description | Generated from `contract/` |
| **RFC 9457** | Target management error format (`application/problem+json`) | Target convention; current `/v1` returns the typed `ApiError` envelope |
| **cursor + limit** | Management list operations | Partly present: `limit` and `after`; `Page<T>.next` exists but not every list fills it. Target is opaque cursors on every list |
| **Idempotency-Key** | Management writes | Client-supplied ids and durable command claims exist; the header mapping is a later convention |

## AHP channels in obot

| Channel | Projection | Status |
|---|---|---|
| `ahp-root://` | `RootState.agents` from ledger agents; `_meta` carries host, version and ledger seq | Implemented |
| `ahp-session:/<workspace>` | Ambient session for one workspace: title, status, activity, chat catalog, `defaultChat` | Implemented |
| `ahp-chat:/<workspace>` | Coordinator chat: completed owner/reply turns from ledger entries, live turn actions, and `dispatchAction` for `chat/turnStarted` | Implemented |
| `ahp-automations://` | Schedules and triggers as an automation catalogue | Later, feature-flagged (AHP automation is experimental) |
| `ahp-automation-run:/<id>` | One firing or task run as an automation run | Later, feature-flagged |

`ahp-session` is a workspace, not an ACP session. Task ACP sessions and transcripts
stay behind `/v1` until their projection is specified. `ahp-chat` is the coordinator
conversation; it is not a task transcript.

## Projection rules

- **The ledger is truth.** Snapshots are recomputed from durable tables; AHP never
  owns state of its own.
- **`serverSeq` is the durable AHP action sequence (`ahp_actions`).** It is
  projected from ledger events and gives every action its own seq, so
  `lastSeenServerSeq` replay cannot skip a second action from one ledger event.
  SSE keeps the ledger event seq; the two cursors are intentionally separate.
- **Live actions are projections of durable events.** `chat/turnStarted` comes
  from the owner entry event, `chat/responsePart` and `chat/turnComplete` from the
  coordinator reply event, `chat/error` from a provider/commit failure,
  `session/chatUpdated` from owner/reply entries, and `session/activityChanged`
  from run, task or attention changes.
- **One reply is one ledger event, but several AHP actions.** `chat/responsePart`
  and `chat/turnComplete` get distinct `serverSeq`s from `ahp_actions`; replay
  cannot skip the completion. A failure has no new ledger event, so `chat/error`
  is ephemeral and not replayed.
- **Turn ids are durable.** A client `turnId` maps to `in_ahp_<hash(turnId)>` and
  is stored in `ahp_turns`, so snapshots and replay return the same id.
- **`dispatchAction` is narrow.** Only `chat/turnStarted` on `ahp-chat:/<workspace>`
  is accepted. It maps to `ChatService.submit` (`via: "api"`), so the durable
  command claim makes a re-dispatched turn id idempotent. Invalid actions get an
  envelope with `rejectionReason`; the connection is never thrown away.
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
  query token for SSE and the AHP upgrade. OAuth 2.1/OIDC is a later seam; no
  cookie or OAuth flow is implemented now.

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
2. **Landed.** `dispatchAction` for `chat/turnStarted`; `chat/turnStarted`,
   `chat/responsePart`, `chat/turnComplete`, `chat/error`; active turn in snapshots.
3. **Next.** `createSession`, `createChat`, `completions`, `fetchTurns`/paging,
   multi-chat, then feature-flagged automation channels; OAuth 2.1/OIDC; optional
   AG-UI.

## Non-goals for this slice

No OpenBot API, `ahpd`, OpenBot client, full AHP command surface, automation
channel, AG-UI, A2A, or OpenBot UI port.
