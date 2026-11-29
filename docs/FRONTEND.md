# Studio console

`app/studio` is an OpenBot-like web console for the obot backend. It is a port of
the *shape* — sidebar, workspace roster, feed, needs-you lane, tasks, schedules,
agents and settings — not a port of OpenBot's 431-operation API or generated
client. The backend stays the two-API surface described in
[`API-BOUNDARIES.md`](API-BOUNDARIES.md).

## Stack

- React 19 + Vite + TypeScript, no UI framework or component runtime.
- Management API: typed `fetch` wrappers over `/v1` (`src/api.ts`).
- Session API: the official `@microsoft/agent-host-protocol` client and
  `WebSocketTransport` (`src/ahp.ts`), so AHP framing, subscriptions and the
  chat reducer are not hand-rolled.
- Bun serves the built `dist/` from `app/studio/serve.ts`; Vite is the dev server.

## Pages

The console is **room-first** and quiet. Four destinations carry the product;
everything occasional lives behind one **More** disclosure. The room is a single
column with a room selector, a collapsed roster and one composer.

1. **Room** — explicit rooms and DMs, a room selector, and a composer with
   **Send**, **Steer** and **Stop**. The roster is a collapsed **People**
   disclosure. Mentions are implied by the composer placeholder, not a row of
   chips. Memory, schedules and watches are inferred from ordinary language, not
   exposed as command buttons.
2. **Memory** — one filterable list (All / Pinned / Learned) with provenance and
   version. The graph and the last dream cycle are closed disclosures.
3. **Work** — tasks, loops and the typed results that need attention.
4. **Settings** — endpoints, health, workspace admin, demo seeding and owner
   bearer tokens.

Behind **More**:

5. **Bots** — one roster and one profile: About, Working on, Wakes on (including
   time), Message, Customize. Skills, tools, hierarchy, IDs and lifecycle are
   collapsed under **Advanced**.
6. **Activity** — typed agent results (`said`, `asked`, `done`, `failed`) with
   cards and the owner questions that block them.
7. **Needs you** — owner decisions.
8. **Schedules** — time-based wakes and checks.

A fresh install with no workspace lands on **Welcome**, not an empty shell. It
offers a seeded demo workspace (team, rooms, a task, a schedule and memories) or
an empty start.

Everything machine-shaped is progressive disclosure. A first-time user can talk
to a bot without seeing a manifest, an ID, a subscription or an AHP frame.

## Rooms and DMs are explicit

There is no implicit membership. Every workspace starts with one **Lobby** room
whose only member is the coordinator; a bot joins a room only when added.

- A **project room** has a name, a lead and an explicit member list. The lead
  answers when no one is mentioned; a mention only reaches members.
- A **DM** is a room with exactly one bot. `Message <bot>` on the profile reuses
  the existing DM or creates one.
- The room switcher creates a project room and picks its members. **Members**
  edits the selected room. Deleting a room keeps its messages in the ledger.

The Management API is room-scoped: `GET/POST /v1/rooms`,
`GET/PATCH/DELETE /v1/rooms/{id}`, `GET/POST /v1/rooms/{id}/chat` and
`POST /v1/rooms/{id}/chat:interrupt`. The legacy
`/v1/workspaces/{ws}/chat` maps to the Lobby. AHP exposes each room as a chat
resource; the Lobby keeps `ahp-chat:/<workspace>` for compatibility, other rooms
use `ahp-chat:/<workspace>/<room>`.

## Material

The visual language follows the **Grok / OpenBot** reference: a near-black canvas
(`#0a0a0c`), one compact sidebar, hairline borders instead of shadows, white
primary actions, a mint signal for live state, and mono micro-labels. The shell
keeps the ambient-first information architecture; it drops the neumorphic Haptic
material.

Agent-rendered UI uses **A2UI 1.0**. A surface is a stream of `createSurface`,
`updateComponents`, `updateDataModel` and `deleteSurface` messages; components
are an adjacency list rooted at `root`; values bind with `{"@path": "/..."}` or
`{"@call": "..."}`. The Studio renders the Basic Catalog (`Text`, `Card`, `Row`,
`Column`, `List`, `Divider`, `Button`, `TextField`, `CheckBox`, `ChoicePicker`,
`Image`, `Icon`, `Tabs`, `Modal`, `Slider`, `DateTimeInput`) in
`app/studio/src/A2ui.tsx`. An agent emits a fenced ```a2ui block; the fence is
stripped from the prose and the surface renders below it. A `Button` action
returns to the room as an addressed turn. The renderer accepts the Basic
Catalog's `child` + `{ event: { name } }` shape and the common model shorthand
(`label`, `action.name`), so a surface button is not an empty dead end.

The default bot profile is plain React, not A2UI: it is the stable, accessible
layer that always exists. A user can ask a bot to design its own profile in the
room; the reply carries an A2UI surface and a **Pin to profile** action writes
that surface to `PUT /v1/agents/{id}/surface`. The Team page renders the pinned
surface instead of the default profile and offers **Customize** and **Reset**
(`DELETE /v1/agents/{id}/surface`). This is the post-deployment generation path:
the hierarchy is fixed, the leaf components are replaceable.

A2UI was chosen over Open-JSON-UI: A2UI has streaming updates, a data model and
actions; Open-JSON-UI is a static tree with no update or action semantics, so it
would force a full rebuild on every ambient change and a private action channel.

| Page | API | What it proves |
|---|---|---|
| Room | AHP `ahp-chat:/<workspace>`, `/v1/agents`, `/v1/triggers` | room-first transcript, roster rail with presence and plain-language wakes, Send/Steer/Stop, `dispatchAction` → server-owned turn lifecycle; REST is history/reconnect and the LAN-safe interrupt path |
| Bots | `/v1/agents`, `/v1/agents/{id}/manifest`, `/v1/agents/{id}/surface`, `/v1/roles`, `/v1/sources` | roster and profile; Talk, Customize, pinned A2UI profile, Wakes on (generic channel labels), and a collapsed Advanced section for identity, hierarchy, injected skills/plugins, `@handles`, auto-join/capacity/spawn, wake rules, create/pause/resume/archive/spawn/child |
| Needs you | `GET /v1/attention`, `POST /v1/attention/{id}:answer` | owner answers become durable inputs |
| Tasks | `/v1/tasks`, controls, runs, transcripts | durable tasks, bounded autonomy loops, leased runs |
| Activity | `/v1/feed`, `/v1/attention` | typed results and owner questions |
| Schedules | `/v1/triggers` | cron, CEL events, task checks, webhook entry points |
| Settings | `/v1/health`, `/v1/metrics`, `/v1/usage`, `/v1/workspaces`, `/v1/tokens`, `/v1/sources` | endpoint, health, usage, workspace admin, owner tokens shown once, source connections with ingest URLs and a native test event |
| Welcome | `POST /v1/bootstrap` | one-click demo seed or empty workspace |

## Memory and dreaming

Memory is part of the conversation, not a separate prompt prefix and not a row of
buttons.

- **Inference**: ordinary language becomes a durable memory. Triggers include
  `remember`, `don't forget`, `keep in mind`, `from now on`, `always`, `never`,
  preferences (`I prefer`, `we decided`, `the rule is`) and frustration (`I
  already told you`, `you keep forgetting`, `I said`). A pure `remember …`
  message is answered deterministically; mixed messages still go to the model
  with the new fact injected.
- **Background dreaming**: the server runs a dream cycle every `OBOT_DREAM_MS`
  (default 5 minutes) and after enough new ledger entries. It stages a
  consolidation over entries since the last cycle; each upsert cites ledger
  entries; omitted notes carry forward. The cycle auto-adopts when there are no
  violations.
- **Never forget**: pinned owner notes are never dropped by a dream cycle. The
  only path that forgets a pinned fact is an explicit `forget …` message or the
  Forget action on the Memory page.
- **Injection** is per turn. `MemoryService.inject` retrieves notes and recent
  entries by lexical score plus pinned/recency boosts, and sends them as a
  separate system message after the stable prefix. The reply stores the trace
  (`ChatMessage.memory`), and the transcript shows a “N memories” badge.
- **Recall** is `POST /v1/recall`; the Memory page uses it for search.
- An optional **mem0-compatible semantic index** can be configured with
  `OBOT_MEM0_URL`. The ledger remains the source of truth; if the index is
  unavailable, lexical retrieval is used.

## Event subscriptions are bot configuration

A bot's `subscriptions` live on the agent row (`PATCH /v1/agents/{id}`), not in a
prompt or a harness convention. They are edited in the profile's collapsed
**Advanced** section: CEL over the normalized envelope `e`, a mode (`start`,
`queue`, `observe`), a handler (`self` or `orchestrator`), an optional source, and
a goal template (`${text}`, `${kind}`, `${where}`). Intake evaluates enabled
subscriptions before triggers or the decision router, so the same event always
wakes the same agents without a model call.

The same section edits the **manifest**: `parent` (none, or a sibling), injected
skills and MCP/tool plugins, and child creation. The room rail and the Bots
roster render the lead bot, its siblings and their children; a child is indented
under the sibling that owns it. A cycle or a cross-workspace parent is rejected
at the API boundary.

## What wakes a bot

A bot's **Wakes on** section lists its event rules in plain language: channel
(MCP stream, Kafka topic, Webhook/CloudEvents, GitHub, Slack, Linear, or any
event), whether it starts, queues or only observes work, and who handles it (the
bot or the coordinator). The channel is a label and a CEL template; the `when`
expression remains authoritative and editable underneath. Time-based wakes are
schedules, not subscriptions, and live in Schedules.

The generic interface is the normalized `Envelope` and one intake path: every
channel becomes an envelope with a source, actor, text, threads and addressed
agents, then `AmbientLoop.intake` applies allowlists, subscriptions, triggers and
the router. Adding a channel does not add a second policy surface.

**Time** is the first concrete channel. The profile's **Wakes on** section lists
the bot's schedule triggers in plain language (cadence, timezone, next fire,
goal) and has an inline **Add a time wake** form. The cadence is a preset —
weekday at 9, daily at 9, hourly, Monday at 9 — with a **Custom…** option that
reveals raw cron. Presets keep the profile from becoming a cron editor; the same
trigger appears in Schedules. The form creates a `ScheduleTrigger` whose action is
a task for that bot.

## Interrupt and steer

While a turn is generating, the composer offers **Stop** and turns **Send** into
**Steer**.

- **Stop** aborts the live provider request. The owner entry stays durable, the
  command is marked `cancelled`, and AHP receives `chat/turnCancelled`. A
  cancelled turn is not a provider failure and does not create a fake reply.
- **Steer** aborts the live request, persists any partial reply, then starts a
  corrected turn. AHP clients dispatch `chat/turnCancelled` followed by
  `chat/turnStarted` with `_meta.steered: true`; the host adds a correction
  instruction and the partial text to the prompt, so the new turn continues
  instead of starting over.
- The LAN-safe REST path uses `POST /v1/workspaces/{ws}/chat:interrupt` and
  `delivery: "steer"` on the normal chat POST. Both call the same `ChatService`
  interrupt.
- An unlabelled mid-turn message is classified deterministically: stop words
  cancel, corrective words steer, everything else queues after the live turn.

The interrupt is real at the provider boundary: the in-flight `fetch` is aborted
with an `AbortSignal`, so the model call stops instead of finishing in the
background. The LiteLLM provider streams internally and the host keeps the
partial, so a steer continues from what was already written. AHP does not yet
emit token deltas; the partial appears when the cancelled turn is committed.

## Autonomous loops

A task can carry a bounded loop: `obot.loop.until`, `obot.loop.max` and
`obot.loop.round` in `task.env`. The agent ends a round with a `done` disposition
and `"satisfied": true|false`. If it is not satisfied and the budget remains, the
supervisor appends a follow-up input, increments the round and re-queues the same
durable task. If the budget is exhausted, the task moves to `in_review` with one
owner Attention ("Loop budget exhausted"). The loop survives process restarts
because it lives on the task, not in a process.

## The room routes by mention

One composer talks to the current room. `@handle` sends the turn to those
members; with no mention the room lead answers. A reply that mentions a teammate gives that
agent the next turn, and an agent with `chat.autoJoin` picks up an
agent-to-agent thread without being named. A round is bounded (six turns), and
`chat.round` closes the AHP turn after every reply is committed.

The composer prefers AHP. On a plain-HTTP LAN origin `crypto.subtle` and
`crypto.randomUUID` are unavailable, so the client sends over the Management API
instead; both transports call the same `ChatService.submit` round. If an AHP
dispatch is not acknowledged, the retry posts the host's derived input id so it
coalesces with the claim rather than creating a second owner turn. A stuck active
turn does not disable the composer: the next send queues over HTTP.

A turn can carry several markdown parts, each named by its speaker
(`part_<agentId>_<entryId>`), so the console renders a multi-agent exchange from
the standard AHP state instead of a private stream. Capacity is a spawn threshold:
an agent with `chat.spawnOnCapacity` clones itself when a routed turn exceeds its
`chat.capacity`. The coordinator may also emit one typed control block
(` ```obot-action {"kind":"spawn","agent":"handle"} ``` `); the host strips it from
the transcript and performs the spawn through the ledger.

## Chat is AHP-first

The composer clears immediately when a turn is sent, including the REST path
whose POST returns only after the model answers. If the send fails, the text is
restored unless the owner has already typed something else.

The composer sends `chat/turnStarted` and, while a turn is live, may send
`chat/turnCancelled`. The host owns every response action. The client never POSTs
`/v1/workspaces/{ws}/chat` to fake a turn, and never emits its own
`chat/responsePart`/`chat/turnComplete`. If AHP is disconnected or the host does
not support `dispatchAction`, the composer says so instead of fabricating a
stream. REST chat history is used only to render prior turns before the AHP chat
snapshot arrives.

## Desktop

`app/desktop` is an Electron shell. It starts `app/server/index.ts` and
`app/studio/serve.ts`, waits for health, and loads the Studio in a native window.
Run it with:

```sh
cd app/desktop
bun install
bun run start
```

The shell uses `contextIsolation: true`, `nodeIntegration: false` and
`sandbox: true`; closing the window stops the child processes. Packaging is not
configured yet.

## Run

```sh
cd app/studio
bun install
bun run build
bun run serve                 # http://127.0.0.1:5174
```

`serve.ts` is same-origin by default: it proxies `/v1` and `/ahp` to
`OBOT_API` (default `http://127.0.0.1:8787`) and injects a same-origin flag, so
the browser only talks to the Studio origin. This matters behind an HTTPS tunnel
or when the browser is in another network namespace; plain `http://127.0.0.1:8787`
and `ws://127.0.0.1:8787/ahp` would otherwise be blocked or unreachable.

For a side browser or LAN client, bind both sides:

```sh
OBOT_HOST=0.0.0.0 OBOT_PORT=8787 bun run --cwd app server
OBOT_STUDIO_HOST=0.0.0.0 OBOT_STUDIO_PORT=5174 OBOT_API=http://127.0.0.1:8787 \
  bun run --cwd app/studio serve
```

Then open `http://<host-ip>:5174/`. `?api=` and `?ahp=` still override the
defaults, mints an owner bearer token, and `bun run dev` runs Vite for
development. Binding `0.0.0.0` exposes the console to the LAN; there is no OAuth
yet, so keep it on a trusted network or set `OBOT_AUTH=required` and use a minted
token.

## Verification

`bun run --cwd app/studio e2e` builds the console, starts the real backend with a
stub LiteLLM and `OBOT_RUNTIME=fake`, creates a workspace, and checks 155
predicates:

- the built index and JS asset are served, with the same-origin flag injected;
- the PWA manifest and offline shell worker are served, and the worker skips
  `/v1`, `/ahp` and `/sealed`;
- the Audit page renders raw ledger rows and filters by kind;
- AHP streams token deltas that concatenate to the reply, while replay yields
  the full durable part;
- `/v1` and `/ahp` are proxied through the Studio origin;
- the official AHP client negotiates 1.1.0, receives root/session/chat snapshots,
  dispatches a turn, and observes the echoed turn, markdown reply and completion;
- a `@coder` room turn produces two parts (the mentioned bot and the auto-joining
  coordinator), each with a speaker-bearing part id, and exactly one completion;
- the same durable turns are in the AHP chat snapshot;
- a slow turn is cancelled mid-generation with `chat/turnCancelled` and no
  completion; steering cancels it and starts a corrected turn;
- the shipped React app lands in the room, shows live presence, and renders the
  roster rail with handles and wakes;
- the Room composer clears on send, renders the prose plus the A2UI reply
  surface without the raw fence; Stop and Steer work over the LAN-safe path;
- “remember …” creates a pinned owner note; “always …” is inferred without a
  command prefix; the Memory page renders both, Dream now keeps them, and a
  later reply shows the memories used;
- a generated surface can be pinned to the speaker's profile, the Bots page
  renders it, and Reset restores the default profile;
- the UI creates an explicit project room and shows only its added bot; it opens
  a DM from a bot profile;
- the UI creates a bot, saves an explicit event subscription, adds a time wake,
  saves injected skills in the manifest, creates a child under its parent, and
  creates a schedule trigger and a durable task through the Management API;
- a loop task runs bounded rounds and asks the owner when its budget ends;
- Settings shows the API/AHP endpoints.

The harness is structural and behavioral, not pixel-level: no headless browser is
installed in this environment.

## Gaps / next hillclimb

- No OAuth/OIDC; the existing optional bearer seam is reused.
- `ahp-session` maps to a workspace; task transcripts still use `/v1`.
- AHP automation channels (`ahp-automations://`) are not exposed yet.
- No token stream in AHP: the provider streams internally, but deltas are not
  projected yet; the partial appears when the cancelled turn commits.
- No Kafka consumer or MCP server-push adapter yet; channels are labels and
  ingest paths over the same envelope.
- Loop satisfaction is hybrid: a declared contract is verified by an owner
  answer or a task-scoped observation. CI/PR observations are not produced
  automatically yet.
- Rooms are explicit, but there is no room-level ACL beyond workspace membership;
  a DM is a room, not a separate privacy boundary.
- No A2A delegation or AG-UI projection; A2UI rides in markdown parts.
- The pinned profile surface is a single surface per bot; nested or multiple
  surfaces and per-view overrides are still open.
- The extended eval (`configure-from-room`, `child-agent`) is wired but the
  model matrix has not been re-run.
- The Electron shell starts the existing Bun server and Studio; packaging,
  icons, signing and auto-update are not configured yet.
- The mem0 adapter is optional and not exercised by the default test suite.
- No OpenBot code was copied; only its layout and product ideas are borrowed.
