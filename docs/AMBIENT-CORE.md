# Ambient core

This document describes the first complete vertical of the ambient agent framework in
`app/`. It is implementation documentation, not a plan. Every claim maps to a file and a
test or command in the verification section.

## What changed for the user

The web client is now an ambient workspace, not only a chat box:

- **Feed** shows typed results: `said`, `asked`, `done`, `failed`, with cards.
- **Needs you** lists open Attention items. An answer becomes an owner-trust input and
  wakes the task.
- **Tasks** lists durable tasks with state, priority, agent, controls (pause, resume,
  cancel, follow, rollover), and a drilldown into runs, session, and transcript.
- **Chat** is still a direct coordinator conversation. Connecting never sends a greeting.
- **Schedules** creates and fires cron triggers.
- **Agents** shows the coordinator and execution worker, pauses/resumes agents, and lists roles.
- **Settings** shows health, probes every runtime adapter, and manages owner
  bearer tokens and demo seeding.
- **Memory** shows notes, version history, citations and the dream cycle. Memory
  is also inferred from ordinary language in the room.
- **Activity** shows typed agent results with cards and the owner questions that
  block them.
- **First run** offers a one-click demo workspace with a team, rooms, a task, a
  schedule and seeded memories.
- **Data** exports a workspace as a checksummed JSON snapshot and restores it into
  a fresh workspace; agents export and import as portable `obot-agent/1` files.

## Architecture

```
app/web (SPA) ─┐  management: HTTP /v1 + SSE
CLI client    ─┼─────────────────────────────> app/server/index.ts (composition root)
other clients ─┘  session:    AHP 1.1 /ahp (WS)      │
                                                      ├─ Ledger (SQLite, migrations v1..v5)
                                                      ├─ ChatService (durable command claims)
                                                      ├─ Supervisor (leases, runs, recovery, watchdog)
                                                      ├─ AmbientLoop (schedules, triggers, intake, routing)
                                                      ├─ ContextCompiler (deterministic briefs)
                                                      ├─ AuthorityBroker (grants, actions, Attention)
                                                      ├─ Ahp (read-only session projection)
                                                      └─ RuntimeRegistry
                                                           ├─ DirectAcpRuntime   (opencode acp / any ACP agent)
                                                           ├─ CliRuntime         (argv-only shell-out + resume)
                                                           ├─ CompletionRuntime  (LiteLLM chat completion)
                                                           └─ FakeRuntime        (deterministic tests/proof)
```

Two wire APIs share one ledger. REST `/v1` is the management API. AHP at `/ahp`
is the session/sync API for clients that need shared session state; ACP stays
downstream between obot and a runtime. See `docs/API-BOUNDARIES.md`.

The domain has no I/O. `ledger.ts` owns durable state and transactions; services depend on
the Ledger and small ports; every adapter is replaceable.

### Ports and adapters

| Port | Adapter | File |
|---|---|---|
| `InferenceProvider` | `LitellmProvider`, `AcpProvider` | `app/server/providers.ts` |
| `RuntimeAdapter` | `DirectAcpRuntime`, `CliRuntime`, `CompletionRuntime`, `FakeRuntime` | `app/server/runtime.ts` |
| `ActionExecutor` | `LocalCommandExecutor` | `app/server/authority.ts` |
| SQLite | `Ledger` | `app/server/ledger.ts` |
| SSE | resumable `events` outbox | `app/server/index.ts` |

`RuntimeRegistry` applies ordered runtime preference and falls back to the next choice on
open failure (`EXE-3`).

## Durable ledger

`app/server/schema.ts` applies versioned migrations. Migrations are recorded in
`schema_migrations`; a second `Ledger` on the same database runs none. The durable tables are:

`workspaces`, `agents`, `roles`, `tasks`, `runs`, `sessions`, `inputs`, `commands`,
`triggers`, `firings`, `attention`, `notes`, `grants`, `actions`, `sources`,
`event_dispositions`, `entries`, `events`, `feed_items`, `transcripts`, `ahp_turns`.

Invariants enforced in SQLite or transactions:

- **One live run per task.** Partial unique index `runs_one_live_per_task` plus a pre-check
  in `createRun`.
- **Fencing.** Each run gets a monotonically increasing fence. `endRun`, `touchRun`, and
  `setRunState` reject a stale fence.
- **Exactly one disposition.** `endRun` is the only transition to `ended`; it stores one
  typed `Disposition` and maps it to one task state in `domain.ts`.
- **At most once per scheduled slot.** `firings` has `UNIQUE(trigger, scheduled_for)`.
- **Generic command idempotency.** `commands` stores a claim before side effects, then a
  completion record in the same transaction as the effect.
- **Durable event sequence.** `events` is the outbox. SSE ids are its `seq`.
- **Feed projection.** `feed_items` is separate from raw `entries`, so task results and
  Attention cards do not pollute chat history.

### Chat idempotency

`ChatService.submit` coalesces concurrent same-id attempts onto one in-flight turn.
`#perform` writes a durable claim before the owner entry, appends the owner entry at most
once by id, calls inference, then commits the reply and completion record atomically. A
provider failure leaves the claim and owner entry in place, so a retry calls inference again
and completes. Reusing an id with different text is a 409 conflict. This fixed both formal
findings: retry after one transient failure returns 200, and concurrent same-id requests both
return 200 with one inference call.

## Runs, recovery, watchdog

`app/server/supervisor.ts`:

1. Recovers runs whose lease expired.
2. Marks runs stuck when session activity is older than `stuckAfter`.
3. Starts queued/waiting tasks with queued or uncertain inputs, within workspace concurrency.
4. Opens or resumes a session, then creates the leased run.
5. Compiles a brief and delta, prompts, and parses exactly one disposition.
6. A missing disposition gets one corrective wake. A second miss creates Attention and ends
   the run `blocked`.
7. `blocked` and `failed` dispositions create Attention. Completion contracts that cannot be
   verified from observations become `in_review` plus an owner approval.
8. A turn failure marks claimed inputs `uncertain`, ends the run `failed` with
   `retryable: true`, and leaves the task queued. After `maxAttempts` the run ends
   `retryable: false`, the task is `failed`, and a failure Attention is created.
9. Uncertain inputs are re-delivered once in a recovery note. An input already re-delivered is
   cancelled, never replayed blindly.

Session activity is the liveness signal: every adapter calls `onActivity`, which renews the
lease and updates `last_activity_at`. The watchdog reads that timestamp.

## Inference paths

### Direct ACP

`DirectAcpRuntime` reuses `spikes/outer-loop/src/acp-runner.ts`. It spawns an argv command,
initializes ACP, creates `session/new`, prompts, and can `session/load` an existing locator.
The locator is persisted in `sessions.acp_session_id`; the process map is only a cache.

### CLI shell-out

`CliRuntime` never uses a shell. A role supplies an argv template. Prompt delivery is `stdin`,
an appended `{prompt}` argument, or a temp file substituted as `{prompt_file}`. `{session}` is
substituted from the persisted locator for resume. The session locator is parsed from
stdout/stderr with a regex and persisted. The supervisor writes it back to the session row
after the first turn, so a later run on the same task resumes the shell-out session even
across a backend restart. Timeout kills the child. stdout, stderr, exit code, timeout and
prompt are recorded as transcript rows.

Executables must be in `OBOT_CLI_ALLOW`. `cwd` must be under `OBOT_WORKSPACE_ROOT`. The child
environment contains only `OBOT_ENV_ALLOW` variables plus the role's declared env.

Documented presets (`CLI_PRESETS` in `app/server/runtime.ts`):

| Preset | Prompt | Resume | Locator pattern |
|---|---|---|---|
| `opencode` | `opencode run --model <model> --format json {prompt}` | `--session {session}` | `"sessionID":"..."` |
| `codex` | `codex exec --json --model <model> -` via stdin | `codex exec resume {session} --json -` | `"session_id":"..."` |
| `claude` | `claude -p --output-format json` via stdin | `--resume {session}` | `"session_id":"..."` |

The `opencode` preset was exercised against the real local model, including resume. The
supervisor-level locator persistence is covered by the CLI fixture test. `codex` and `claude`
are documented but not exercised on this host; treat them as INCONCLUSIVE until their current
JSON/session syntax is confirmed.

### Completion

`CompletionRuntime` wraps `InferenceProvider` behind the same runtime port. It is stateless,
so a resume rebuilds the prompt from the brief. The coordinator chat path uses
`LitellmProvider` directly.

## Context compiler

`app/server/context.ts` compiles a deterministic brief in volatility order: soul, role,
notes, task, checkpoint, attention, inputs, recent run dispositions. The id is
`brf_` + SHA-256 of the text, so the same durable state produces the same bytes and id.
Sections are byte-budgeted; overflow is omitted and its source IDs are recorded as `spilled`.
The `open(id)` recall tool is not part of this vertical. A delta carries the run's pending
inputs; recent dispositions are in the brief. Recovery notes are separate from the brief.

## Ambient loop

`app/server/ambient.ts`:

- **Schedules.** 5-field cron evaluated in the trigger's IANA timezone, with `skip`/`runOnce`
  misfire and `skip`/`coalesce`/`queue` overlap. Overlap applies to both input actions and
  task actions with a live prior firing. Restricted day-of-month and day-of-week follow
  standard cron OR semantics. The firing slot is deduped by the unique index.
  `disableAfter` stops automatic fires; manual fires do not count.
- **Checks.** Agent-scheduled `check` triggers add a system input and wake the task.
- **Event triggers.** CEL is validated at save and evaluated over `{e: envelope}`. The
  supported subset covers paths, literals, comparison, `&&`/`||`/`!`, `in`, arrays, and
  `contains`/`startsWith`/`endsWith`/`matches`/`size`/`lowerAscii`/`upperAscii`.
- **Intake.** `POST /v1/events` dedupes by envelope id, drops self and not-allowed actors,
  applies source allowlists, and records one `EventDisposition` per envelope. It accepts
  a plain envelope, a structured CloudEvent (`specversion`, `type`, `source`, `id`,
  `subject`, `data`) or a binary CloudEvent (`ce-*` headers). `POST /mcp` exposes the
  same intake as `emit_event` (`initialize`, `tools/list`, `tools/call`), with
  `list_sources` and `get_agent` alongside it. A source with
  `config.requireSignature`, or any request carrying `webhook-signature`, is verified
  with Standard Webhooks (HMAC-SHA256 over `id.timestamp.body`, five-minute window)
  before intake sees the payload.
- **Routing.** Explicit triggers and addressed agents start work deterministically. Only
  candidate triggers fall back to the local chat model, which returns a typed
  `spawn`/`deliver`/`ask`/`ignore` choice. The fallback is `ignore`.
- **Webhooks.** `POST /v1/hooks/{trigger}/{secret}` verifies the rotatable secret and fires
  the trigger's action.

## Authority

`app/server/authority.ts` implements real but minimal authority:

- Role policy (`role.may`) and task mandate strength decide.
- Scoped grants match class and target pattern; tainted runs lose egress auto-allow unless a
  grant allows it.
- A pending action is idempotent by `idempotencyKey`.
- If no executor is configured, the action is recorded `unknown` and creates Attention. It is
  never recorded as a fake success.
- `LocalCommandExecutor` runs an argv command with the action JSON on stdin and records the
  real exit/stdout. `OBOT_ACTION_COMMAND` supplies the argv (NUL-separated).
- Owner approval of a pending action executes it once.

## API

Two wire APIs share the ledger. REST `/v1` is the management API; AHP at `/ahp`
is the session/sync API. The boundary and standards map are in
`docs/API-BOUNDARIES.md`.

### Management API (`/v1`)

The shipped routes are in `app/server/index.ts`. The main groups:

- `GET /v1/health`, `/v1/metrics`, `/v1/usage`, `/v1/me`
- `GET/POST /v1/tokens`, `DELETE /v1/tokens/{id}`
- `POST /v1/bootstrap` (create a workspace with an optional demo seed)
- `GET/POST /v1/workspaces`, `GET/PATCH /v1/workspaces/{ws}`
- `GET/POST /v1/workspaces/{ws}/chat`
- `GET/POST /v1/agents`, `GET/PATCH /v1/agents/{id}`, `:pause`, `:resume`, `:archive`
- `GET /v1/roles`, `GET/PUT /v1/roles/{id}`
- `GET/POST /v1/tasks`, `GET/PATCH /v1/tasks/{id}`, `:cancel`, `:pause`, `:resume`,
  `:follow`, `:rollover`
- `GET/POST /v1/tasks/{id}/inputs`, `GET /v1/tasks/{id}/runs`
- `GET /v1/runs/{id}`, `GET /v1/runs/{id}/transcript`
- `GET /v1/sessions/{ref}`, `GET /v1/sessions/{ref}/transcript`
- `GET /v1/triggers`, `PUT/DELETE /v1/triggers/{id}`, `:fire`, `:rotateSecret`,
  `GET /v1/triggers/{id}/firings`, `POST /v1/triggers:test`
- `POST /v1/hooks/{trigger}/{secret}`
- `POST/GET /v1/events`
- `GET /v1/attention`, `POST /v1/attention/{id}:answer`
- `GET/POST /v1/grants`, `DELETE /v1/grants/{id}`
- `POST /v1/actions`, `GET /v1/actions/{id}`
- `GET /v1/runners`, `POST /v1/runners/{id}:probe`
- `GET/POST /v1/sources`, `POST /v1/sources/{id}/ingest` (accepts native
  GitHub, Slack and Linear payloads as well as the normalized envelope)
- `GET /v1/feed`, `GET /v1/stream` (SSE, `Last-Event-ID`/`after`)
- `POST /v1/exports`, `GET /v1/exports/{id}` (+ `/download`), `POST /v1/imports`
- `GET /v1/agents/{id}:export`, `POST /v1/agents:import`

### Session API (AHP)

`app/server/ahp.ts` serves AHP 1.1.0 at `GET /ahp` after a WebSocket upgrade.
JSON-RPC 2.0 methods: `initialize` (version negotiation, initial subscriptions),
`ping`, `subscribe`, `unsubscribe`, `reconnect` (replay from
`lastSeenServerSeq`), `listSessions`, and the `dispatchAction` notification for
`chat/turnStarted`.

Channels are projections of durable state:

- `ahp-root://` — agents from the ledger and host metadata.
- `ahp-session:/<workspace>` — workspace session: title, status, activity,
  every room chat and `defaultChat`.
- `ahp-chat:/<workspace>` — the Lobby (legacy URI): completed owner turns (one
  markdown part per agent reply), an `activeTurn` while a round is running, and
  live turn actions. Other rooms use `ahp-chat:/<workspace>/<room>`.

`serverSeq` is the durable AHP action sequence (`ahp_actions`), projected from
ledger events; reconnect replays from that action outbox. SSE keeps the ledger
event seq. Live actions are:

- `chat/turnStarted` from the owner entry event, with `origin` for an AHP
  `dispatchAction`.
- `chat/responsePart` for each agent reply, named by its speaker
  (`part_<agentId>_<entryId>`), then `chat/turnComplete` on `chat.round`.
- `chat/error` with an error part when inference or commit fails; never a fake
  `chat/turnComplete`.

Room routing is deterministic first: `@handle` in the owner message selects the
agents, and with no mention the coordinator answers. A reply that mentions a
teammate gives that agent the next turn; agents with `chat.autoJoin` pick up an
agent-to-agent thread without being named. A round is bounded to six turns, so an
auto-joining coordinator cannot loop forever. Capacity is a spawn threshold: an
agent with `chat.spawnOnCapacity` clones itself, and the coordinator may emit one
typed `obot-action` control block that the host strips and executes through the
ledger.

Agent event subscriptions are configuration on the agent row
(`Agent.subscriptions`), not prompt text. Intake evaluates enabled subscriptions
before event triggers or the decision router; `start` runs a task, `queue` leaves a
durable queued task, and `observe` records the event as context without work.
`goal` expands `${text}`, `${kind}` and `${where}`. Source allowlists still decide
who may originate work. A subscription's `handler` chooses the actor: `self` runs
the subscribed agent; `orchestrator` creates a coordinator task that names the
subscribed agent. The coordinator run can report a disposition but cannot yet
spawn work from it.

`AgentManifest` (`GET/PUT /v1/agents/{id}/manifest`) is the protocol object for a
bot: `parent`, injected `skills`, `plugins` (MCP servers or runtime tools), and the
subscription list. A parent must be in the same workspace and cannot form a cycle;
`POST /v1/agents/{id}:child` creates a child under a sibling. The workspace
coordinator is the primary agent, siblings have no parent, and children point at
the sibling that owns them. The tree is derived from `parent`, never stored twice.
- `session/chatUpdated` and `session/activityChanged` for session projections.

A client `turnId` maps to `in_ahp_<hash(turnId)>` and is stored in `ahp_turns`,
so snapshots and replay return the same id. Re-dispatching a completed turn id
creates no second turn. Each projected action gets its own `serverSeq`, so a
disconnect between `chat/responsePart` and `chat/turnComplete` cannot skip the
completion. Failures are ephemeral and not replayed. `createSession`, `createChat`, `completions`,
`dispose*`, resources, terminals, automations and OAuth remain later slices.

## Memory and dreaming

Memory is a projection over the ledger, not a static prompt prefix.

- `app/server/memory.ts` owns notes, the dream cycle, retrieval and owner
  commands. `app/server/mem0.ts` is an optional semantic index; the ledger is
  still the source of truth.
- Ordinary owner language is inferred into memory: `remember`, `don't forget`,
  `keep in mind`, `from now on`, `always`, `never`, preferences and frustration.
  A pure `remember …` message is answered deterministically; mixed messages go
  to the model with the new fact injected.
- `forget` retires the matching note. Background dreaming runs every
  `OBOT_DREAM_MS` (default 5 minutes) and after enough new entries; every upsert
  cites ledger entries, and omitted notes carry forward. Pinned owner notes are
  never dropped.
- Consolidation adoption is conditional on the live notes digest. A changed
  digest marks the consolidation `stale` instead of overwriting newer notes.
- `MemoryService.inject` retrieves notes and recent entries per turn and sends
  them as a separate system message after the stable prefix. The reply stores the
  trace on `ChatMessage.memory`.
- Migration v12 adds `entries.memory`, `note_versions` and `consolidations`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OBOT_PORT` / `OBOT_HOST` | `8787` / `127.0.0.1` | API listen address |
| `OBOT_DB` | `~/.local/share/obot/obot.db` | SQLite ledger |
| `OBOT_TOKEN` | unset | Bearer token; query token also accepted for SSE |
| `OBOT_AUTH` | unset | Set to `required` to reject requests without a token |
| `OBOT_DREAM_MS` | `300000` | Background dream interval; `0` disables it |
| `OBOT_SKILLS_ROOT` | `<workspaceRoot>/.obot/skills` | Skill bundles: directory, local git repo, or git URL (`#ref` allowed) |
| `OBOT_SKILLS_CACHE` | `<workspaceRoot>/.obot/skills-cache` | Clone directory for git skills roots |
| `OBOT_ENGAGE` | `suggest` | Proactive follow-up after new graph claims: `off`, `suggest`, `act` |
| `OBOT_ENGAGE_DELAY_MS` | `120000` | Delay before the follow-up check wakes |
| `OBOT_MEM0_URL` | unset | Optional mem0-compatible semantic index |
| `OBOT_PROVIDER` | `litellm` | Brain provider: `litellm`, `acp`, `cli` or `local` |
| `OBOT_SMALL_PROVIDER` | brain provider | Small role (router + dreaming): same four kinds |
| `OBOT_SMALL_MODEL` | brain model | Model override for the small role |
| `OBOT_MODEL` | `deepseek-v4.1-flash-1017` | LiteLLM model |
| `OBOT_LITELLM_BASE` / `OBOT_LITELLM_KEY` | discovered | LiteLLM endpoint and credential |
| `OBOT_LOCAL_BASE` | `http://127.0.0.1:8080` | Local OpenAI-compatible runtime (llama.cpp, Ollama, LM Studio) |
| `OBOT_LOCAL_MODEL` | `local` | Model name sent to the local runtime |
| `OBOT_CLI` | `opencode` | CLI harness preset: `opencode`, `codex` or `claude` |
| `OBOT_ACP_MODEL` | `<provider>/<model>` | Model for ACP/CLI runtimes |
| `OBOT_RUNTIME` | `completion` | Task runtime: `fake`, `completion`, `acp`, `cli` |
| `OBOT_SUPERVISOR_MS` | `1000` | Supervisor + ambient tick |
| `OBOT_WATCHDOG_MS` | `300000` | No-activity stuck threshold |
| `OBOT_LEASE_MS` | `60000` | Run lease |
| `OBOT_MAX_CONCURRENT` | `2` | Workspace concurrency |
| `OBOT_WORKSPACE_ROOT` | `process.cwd()` | CLI cwd boundary |
| `OBOT_CLI_ALLOW` | `opencode,codex,claude,bun,node` | CLI executable allowlist |
| `OBOT_ENV_ALLOW` | `PATH,HOME,LANG,TERM,USER` | Child env allowlist |
| `OBOT_ACTION_COMMAND` | unset | NUL-separated argv for the action executor |

## Running

```sh
cd app
bun install        # AHP wire types (@microsoft/agent-host-protocol)
bun run typecheck
bun test

# API
OBOT_DB=/tmp/obot.db OBOT_RUNTIME=fake bun run server
# Studio
bun run --cwd app/studio build
OBOT_STUDIO_PORT=5174 bun run --cwd app/studio serve
# open http://127.0.0.1:5174

# Landing page
OBOT_SITE_PORT=5175 bun run site/serve.ts

# Or all three in one container
docker compose up
```

`OBOT_RUNTIME=fake` is deterministic and requires no agent process. Use `acp`, `cli`, or
`completion` for real work.

## Verification

Run from the repository root unless noted.

```sh
cd contract
bun run typecheck
bun run check
bun run gen -- --check
bun run lint

cd app
bun run typecheck
bun test

bun .cursor/skills/verify-obot/scripts/prove.ts
verification/chat-idempotency/verify.sh
```

Measured results on 2026-11-20:

- `bun run --cwd app typecheck`: pass.
- `bun test` in `app`: 57 tests pass, 332 assertions. Covers domain, timezone-aware cron,
  SQLite contract, coordinator/worker separation, queued-input requeueing, recovery-attempt
  reset, fake-runtime supervisor and recovery including uncertain-input
  redelivery/cancellation, schedule/event-trigger intake, task-schedule overlap, CLI
  shell-out resume/timeout/allowlist/cwd boundary including supervisor locator persistence,
  direct ACP open/resume, authority, API, the shipped UI, and the AHP slice (version
  negotiation, ping, root/session/chat snapshots, `listSessions`, live action, reconnect
  replay, unsupported-version error, `dispatchAction` turn stream, active turn snapshot,
  idempotent re-dispatch, rejection envelope, and `chat/error` on failure), plus agent
  subscriptions (durable config, intake precedence, `${text}`/`${where}` expansion),
  the room (`@mention` routing, coordinator auto-join, typed spawn and configure control
  blocks), the manifest (hierarchy/cycle rejection, skills/plugins round-trip, orchestrator
  handler creating a coordinator task), and the A2UI renderer (fence parsing, surface
  updates, bindings, surface serialization round-trip).
- `prove.ts`: VERIFIED, 19 checks. Drives the real `app/web/app.js` through chat, then creates
  a task through the task form, answers its Needs-you question, and requires the task to reach
  `done`; independent HTTP reads confirm durable state, two typed run dispositions, cleared
  Attention, transcript, and a typed feed item.
- `verification/chat-idempotency/verify.sh`: VERIFIED, exit 0. TLC safety/retry/concurrent
  pass; the negative variant still violates `LedgerAtMostOnce`; real-process witnesses pass.
- `app` full gate with real inference: VERIFIED, 64 checks, including SSE live delivery
  and resume, CLI client, the ACP provider, MCP `initialize`/`tools/list`/`emit_event`,
  an unsigned source event rejected, a bad signature rejected, and signed structured and
  binary CloudEvents accepted.
- `app/studio` gate: VERIFIED, 60 checks. It
  builds the console, starts the real backend with a stub LiteLLM, checks the served index,
  same-origin flag and `/v1` proxy, drives the official AHP client through the `/ahp` proxy
  (`dispatchAction` → `chat/responsePart` → `chat/turnComplete`), verifies a `@coder` room
  turn produces two speaker-named parts and one completion, and renders the shipped React
  app through `happy-dom` to land on the people-first Home and roster, send a room turn,
  render the A2UI reply surface without the raw fence, pin that surface to the bot profile,
  reset it to the default profile, create a bot, save an explicit event subscription, save
  injected skills in the manifest, create a child, and create a schedule and task through
  the Management API.
- Contract: typecheck, check (80 requirements / 143 operations, 180 schemas), generated-file check, and
  Redocly lint pass.

Real external checks:

- Real LiteLLM `gx10-litellm/deepseek-v4.1-flash-1017` returned the exact token in 505 ms.
- Real `opencode run --model gx10-litellm/deepseek-v4.1-flash-1017 --format json` returned
  the token and a session locator; a second `--session <locator>` run continued the same
  session and returned the second token.
- Real `opencode acp` through `DirectAcpRuntime` returned the token; `session/load` resumed
  the same ACP session and returned the second token.

## Remaining gaps

- The `codex` and `claude` CLI presets are documented but not exercised. Their current
  session JSON fields and resume syntax must be verified before production use.
- ACP `session/fork` is not implemented; role inheritance is compile-only.
- Templates, policies, skills, knowledge, views, budgets, metrics depth, outbound
  webhooks and channel deliveries are not part of this vertical. Owner tokens and
  workspace/agent export-import are implemented; runner tokens are typed but not
  minted by a runner handshake.
- Authority execution is one argv command per action class; GitHub/Slack/Linear/email
  executors are not implemented. Unknown outcomes correctly become Attention. Direct ACP
  inherits the spike's unattended permission handler (first allow option); raw ACP tool
  permissions are not yet routed through grants or Attention.
- Multi-process command claims are not coordinated across processes. The single-process
  event loop coalesces same-id chat attempts; the durable claim prevents duplicate owner
  entries across restarts.
- SSE live delivery is push-through-flush. A client that reconnects mid-transaction can
  resume by `Last-Event-ID`; there is no signed outbound webhook delivery yet.
- Each workspace gets a coordinator and an execution worker. The coordinator routes and
  never owns an executing task; API and ambient task creation remap an explicit coordinator
  target to the worker. Roles are global, so per-workspace role overrides are not implemented.
- The formal model is bounded to one workspace, one InputId and one backend event loop. It
  does not cover multi-process deployments, database failures other than uniqueness, or
  SSE delivery.
- **AHP writes are narrow.** `dispatchAction` accepts `chat/turnStarted` and
  `chat/turnCancelled` on a room chat channel. `createSession`, `createChat`,
  `completions`, `dispose*`, resource and terminal commands are absent and return
  `-32601`.
- **Rooms are explicit.** AHP sessions map to workspaces, not to a task's ACP
  session; task sessions and transcripts stay on `/v1` until their projection is
  specified. Every room is a chat resource; the Lobby keeps the legacy URI. A DM
  is a room with one bot. Room-level ACLs and typing/join/leave presence are not
  implemented.
- **Room capacity is a spawn threshold, not a hard queue.** A routed turn still runs on
  the agent when `spawnOnCapacity` is off. Owner entries are durable; queue order is in
  memory. Replies are full markdown parts, not token deltas. The typed `obot-action`
  block supports `spawn`, `handoff`, `configure` and `create-child`, and only the
  coordinator may use it.
- **AHP actions have their own sequence.** `ahp_actions` gives every projected action a
  unique `serverSeq`; `lastSeenServerSeq` replay cannot skip one action from a multi-action
  ledger event. A failure has no new ledger event; `chat/error` is ephemeral and not
  replayed.
- **Active turns are in memory.** A fresh connection after a backend restart mid-turn
  does not show `activeTurn` until the reply event or replay arrives. The owner entry is
  durable, but snapshots only list completed turns.
- AHP `listSessions` pagination uses an offset cursor over workspaces ordered by latest
  chat activity. Chat snapshots take the last 200 messages; `fetchTurns`/`turnsNextCursor`
  are not implemented.
- The automation channels are not implemented and will be feature-flagged. Auth is the
  optional bearer seam only; OAuth/OIDC is later.
