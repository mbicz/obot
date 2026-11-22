# obot — ambient core

The first complete vertical of the ambient agent framework. The primary surface is
an ambient workspace: agents wake from explicit event subscriptions and schedules,
durable tasks run as leased runs in replaceable sessions, results and questions
reach a typed feed, and only what needs the owner reaches **Needs you**. A shared
room lets the owner talk to one agent or all of them with `@handle` routing. Rooms
and DMs are explicit: a bot joins a room only when added. The backend is a
separate process; the web client, CLI and any HTTP/SSE client attach to the
management API `/v1`, and AHP clients attach to the session API `/ahp`.

See [`../docs/AMBIENT-CORE.md`](../docs/AMBIENT-CORE.md) for architecture, configuration,
CLI presets, verification evidence and remaining gaps.

## Run it

```sh
cd app

bun install                          # AHP wire types for the session API

# terminal 1 — the brain (separate process)
bun run server                       # http://127.0.0.1:8787, ws://127.0.0.1:8787/ahp

# terminal 2 — the web client (separate process)
bun run web                          # http://127.0.0.1:5173/?api=http://127.0.0.1:8787

# terminal 3 — a third client on the same API
bun run cli -- --text "What is the ledger?"

# one command that proves the whole thing
bun run e2e
bun run typecheck
bun test

# deterministic ambient proof (no external inference)
cd ..
bun .cursor/skills/verify-obot/scripts/prove.ts
```

Open `http://127.0.0.1:5173/?api=http://127.0.0.1:8787`. Nothing is sent until you
type; connecting never manufactures a "hi".

## Architecture

```
  web SPA (port 5173) ─┐  management: HTTP /v1 + SSE
  CLI client          ─┼────────────────────────────> backend (port 8787)
  future mobile/Slack ─┘  session:    AHP /ahp (WS)      │
                                                         ├─ Ledger (bun:sqlite, migrations)
                                                         ├─ ChatService (durable claims, coalescing)
                                                         ├─ Supervisor (leases, recovery, watchdog)
                                                         ├─ AmbientLoop (schedules, triggers, intake)
                                                         ├─ ContextCompiler (deterministic briefs)
                                                         ├─ AuthorityBroker (grants, actions, Attention)
                                                         ├─ Ahp (read-only session projection)
                                                         ├─ RuntimeRegistry
                                                         │    ├─ acp         (direct ACP process)
                                                         │    ├─ cli         (argv-only shell-out + resume)
                                                         │    ├─ completion  (LiteLLM chat completion)
                                                         │    └─ fake        (deterministic tests)
                                                         └─ projections: chat / feed / tasks / stream / AHP
```

The backend is a **separate process** from every client. Two wire APIs share one
ledger: REST `/v1` is the management API and AHP 1.1.0 over WebSocket at `/ahp`
is the session/sync API. ACP remains downstream between obot and a runtime, never
a client-facing protocol. The boundary and standards map are in
[`../docs/API-BOUNDARIES.md`](../docs/API-BOUNDARIES.md).

The **append-only ledger is the truth** (DECISIONS #24). Chat history, the ambient
feed, task rows, and stream events are projections of durable state; the SSE `id` is
the durable event sequence, so `Last-Event-ID` resumes without gaps (API-5). An owner
input is durable *before* inference starts (DECISIONS #20: zero lost inputs).
`POST .../chat` is idempotent on the client-supplied `InputId` (API-2).

## Inference

Config is discovered from `~/.config/opencode/opencode.json`, not hardcoded. The
server finds the provider whose `models` contains `deepseek-v4.1-flash-1017`,
reads its `baseURL`, and resolves `{file:…}` credentials. Override with
`OBOT_LITELLM_BASE`, `OBOT_LITELLM_KEY`, `OBOT_MODEL`.

| `OBOT_PROVIDER` | Path | Status |
|---|---|---|
| `litellm` (default) | `POST {base}/chat/completions` with the local model | VERIFIED |
| `acp` | `opencode acp` over stdio, reusing `spikes/outer-loop/src/acp-runner.ts` | VERIFIED when pointed at the local model |

Plain `opencode acp` with the harness's default model fails with
`provider.quota` ("Insufficient balance", OpenCode Models credits). `AcpProvider`
therefore sets `OPENCODE_MODEL=gx10-litellm/deepseek-v4.1-flash-1017` so both
providers use local inference. Neither provider sends a greeting; connecting
opens a session, it does not prompt.

## The `/v1` subset implemented

The typed contract has 130 operations; this vertical implements the critical ambient
core plus the client-facing controls. Response shapes follow `contract/*.ts`.

| Group | Operations |
|---|---|
| system | health, metrics, me |
| workspaces | list/create/get/patch, coordinator chat/history |
| identity | agents, pause/resume/archive, roles |
| work | tasks and controls, inputs, runs, sessions, transcripts |
| ambient | schedules, checks, event triggers, firings, webhooks, generic intake |
| people | feed, Attention and answers |
| authority | grants, actions, runtime probes, sources |
| stream | durable resumable SSE for all server event types |

Deliberate simplifications are documented in [`../docs/AMBIENT-CORE.md`](../docs/AMBIENT-CORE.md):
workspace creation accepts `{name, kind}` and fills the rest; bearer auth is optional;
templates, policies, skills, knowledge, consolidation, views, exports, budgets, tokens,
outbound deliveries, and the remaining contract operations are not in this vertical.

## Session API (`/ahp`)

`GET /ahp` upgrades to a WebSocket and speaks AHP 1.1.0 JSON-RPC 2.0 using
`@microsoft/agent-host-protocol` types. Snapshots are ledger projections; the only
accepted write is `dispatchAction` with `chat/turnStarted`, which goes through the
durable `ChatService` claim.

| Piece | Status |
|---|---|
| `initialize` with version negotiation (`1.1.0` against released baselines) | implemented |
| `ping`, `subscribe`, `unsubscribe`, `reconnect` (durable replay), `listSessions` | implemented |
| `ahp-root://` agents + host metadata | implemented |
| `ahp-session:/<workspace>` session state and chat catalog | implemented |
| `ahp-chat:/<workspace>` completed turns, `activeTurn`, and turn stream | implemented |
| `dispatchAction` for `chat/turnStarted` (`in_ahp_<hash(turnId)>`, durable turn id) | implemented |
| `chat/turnStarted`, `chat/responsePart` (full markdown), `chat/turnComplete`, `chat/error` | implemented |
| Idempotent re-dispatch of a completed `turnId`; invalid actions get `rejectionReason` | implemented |
| `session/chatUpdated`, `session/activityChanged` live projections | implemented |
| `createSession`, `createChat`, `completions`, `fetchTurns`, `dispose*`, resources, terminals | next slice (`-32601` or rejected) |
| `ahp-automations://`, `ahp-automation-run:/<id>` | later, feature-flagged |
| OAuth/OIDC | later; optional bearer seam only |

`serverSeq` is the durable AHP action sequence (`ahp_actions`), projected from
ledger events. Each action gets its own seq, so reconnect replay cannot skip the
second action from one ledger event; SSE keeps the ledger event seq. Failures end
in `chat/error` and are ephemeral. `ahp-session` maps to a workspace, not to a
task's ACP session; task sessions and transcripts stay on `/v1` for now.

## Studio console (`app/studio`)

`app/studio` is the OpenBot-like React console: workspace roster, Chat, Feed,
Needs you, Tasks, Schedules, Agents and Settings. It uses the Management REST API
for resources and the official AHP client for session/chat. Chat is AHP-first:
the composer dispatches `chat/turnStarted`; the server owns every response action;
there is no REST chat fallback and no fabricated stream.

```sh
cd app/studio
bun install
bun run build
bun run serve        # http://127.0.0.1:5174
bun run e2e          # real backend + AHP proxy + happy-dom, 32 checks
```

Studio lands on Home (bots, subscriptions, recent results, needs-you, next runs),
not a chat box. Room is a shared conversation: `@handle` routes to a bot, replies
may pull in teammates, and `chat.autoJoin` agents pick up agent-to-agent threads.
Bots owns identity, handles, capacity/spawn and explicit event subscriptions.

`serve.ts` proxies `/v1` and `/ahp` to `OBOT_API` (default
`http://127.0.0.1:8787`), so the browser only talks to the Studio origin. For a
side browser or LAN client, bind `OBOT_HOST=0.0.0.0` and
`OBOT_STUDIO_HOST=0.0.0.0`, then open `http://<host-ip>:5174/`. See
[`../docs/FRONTEND.md`](../docs/FRONTEND.md) for the page map, verification and gaps.

## Verification

`bun run e2e` starts four child processes — the LiteLLM backend, the web server, a
second backend running the ACP provider, and a CLI client — then checks 34 predicates
against the real artifact: real model replies from both providers, empty history on
connect, SSE live delivery and `Last-Event-ID` replay, idempotency, and the actual
shipped `web/app.js` driven through a minimal DOM (zero `/chat` POSTs on load, one on
submit, real reply rendered). It prints `VERIFIED` or `NOT VERIFIED`, writes its verdict
to `app/test/last-run.log`, and exits non-zero on failure.

`bun test` covers domain rules, migrations and SQLite invariants, supervisor recovery,
ambient triggers and overlap, direct ACP and CLI shell-out resume, authority, the API,
the AHP slice, and the shipped UI. `bun .cursor/skills/verify-obot/scripts/prove.ts` runs
a deterministic ambient proof without external inference.

The four `contract/` gates (`typecheck`, `check`, `gen -- --check`, `lint`) stay green
after the intentional `RuntimeChoice.cli` and webhook-secret additions. Pixel-level
visual appearance is **INCONCLUSIVE** — no headless browser is installed in this
environment; the UI is verified structurally and behaviorally only.

## What this is not

The core vertical is not the full 80-requirement product. Templates, policies, skills,
knowledge, consolidation, views, exports, budgets, tokens, signed outbound webhooks,
channel deliveries, remote runners, `createSession`/`createChat`/`completions`/
`fetchTurns`, and feature-flagged AHP automation channels remain in `docs/PLAYBOOK.md`.
Authority has one argv executor; GitHub/Slack/Linear/email executors are not
implemented. See [`../docs/AMBIENT-CORE.md`](../docs/AMBIENT-CORE.md) for the exact
coverage and gaps.
