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

The console is **bots-first**: it lands on **Home**, which reads as a small team
of people, not a workspace dashboard. Each bot has an avatar, a presence dot, a
handle, a role and a direct Talk action. The room is still there, but it is one
shared place you enter from a person or from the nav; it is not the default
surface.

The hierarchy is deliberate:

1. **Home** — the lead bot and the team roster, what needs you, what just
   happened.
2. **Profile** — one bot's page: About, what they are working on, their team,
   Talk, and Customize.
3. **Advanced** — collapsed by default: skills, tools, wake rules, hierarchy,
   IDs and lifecycle actions.

Everything machine-shaped is progressive disclosure. A first-time user can talk
to a bot without seeing a manifest, an ID, a subscription or an AHP frame.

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
| Home | `/v1/agents`, `/v1/feed`, `/v1/attention`, `/v1/tasks` | people-first roster: the lead, siblings and children with presence and Talk, needs-you cards, recent activity |
| Room | AHP `ahp-chat:/<workspace>` | `dispatchAction` → server-owned `chat/turnStarted` → one or more `chat/responsePart` → `chat/turnComplete`; REST is only history/reconnect |
| Team | `/v1/agents`, `/v1/agents/{id}/manifest`, `/v1/agents/{id}/surface`, `/v1/roles`, `/v1/sources` | bot roster and profile; Talk, Customize, pinned A2UI profile, and a collapsed Advanced section for identity, hierarchy, injected skills/plugins, `@handles`, auto-join/capacity/spawn, wake rules, create/pause/resume/archive/spawn/child |
| Needs you | `GET /v1/attention`, `POST /v1/attention/{id}:answer` | owner answers become durable inputs |
| Tasks | `/v1/tasks`, controls, runs, transcripts | durable tasks and leased runs |
| Schedules | `/v1/triggers` | cron, CEL events, task checks, webhook entry points |
| Settings | `/v1/health`, `/v1/metrics`, `/v1/workspaces` | endpoint, health, workspace admin |

## Event subscriptions are bot configuration

A bot's `subscriptions` live on the agent row (`PATCH /v1/agents/{id}`), not in a
prompt or a harness convention. They are edited in the profile's collapsed
**Advanced** section: CEL over the normalized envelope `e`, a mode (`start`,
`queue`, `observe`), a handler (`self` or `orchestrator`), an optional source, and
a goal template (`${text}`, `${kind}`, `${where}`). Intake evaluates enabled
subscriptions before triggers or the decision router, so the same event always
wakes the same agents without a model call.

The same section edits the **manifest**: `parent` (none, or a sibling), injected
skills and MCP/tool plugins, and child creation. The Home roster renders the lead
bot, its siblings and their children; a child is indented under the sibling that
owns it. A cycle or a cross-workspace parent is rejected at the API boundary.

## The room routes by mention

One composer talks to every agent. `@handle` sends the turn to those agents; with
no mention the coordinator answers. A reply that mentions a teammate gives that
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

The composer sends only `chat/turnStarted`. The host owns every response action.
The client never POSTs `/v1/workspaces/{ws}/chat` to fake a turn, and never emits
its own `chat/responsePart`/`chat/turnComplete`. If AHP is disconnected or the host
does not support `dispatchAction`, the composer says so instead of fabricating a
stream. REST chat history is used only to render prior turns before the AHP chat
snapshot arrives.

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
defaults, and `bun run dev` runs Vite for development. Binding `0.0.0.0` exposes
the console to the LAN; there is no OAuth yet, so keep it on a trusted network.

## Verification

`bun run --cwd app/studio e2e` builds the console, starts the real backend with a
stub LiteLLM and `OBOT_RUNTIME=fake`, creates a workspace, and checks 36
predicates:

- the built index and JS asset are served, with the same-origin flag injected;
- `/v1` and `/ahp` are proxied through the Studio origin;
- the official AHP client negotiates 1.1.0, receives root/session/chat snapshots,
  dispatches a turn, and observes the echoed turn, markdown reply and completion;
- a `@coder` room turn produces two parts (the mentioned bot and the auto-joining
  coordinator), each with a speaker-bearing part id, and exactly one completion;
- the same durable turns are in the AHP chat snapshot;
- the shipped React app lands on Home, shows live presence, and renders the
  people roster (lead, siblings, children) with handles and Talk actions;
- the Room composer sends a turn and renders the prose plus the A2UI reply
  surface without the raw fence;
- a generated surface can be pinned to the speaker's profile, the Team page
  renders it, and Reset restores the default profile;
- the UI creates a bot, saves an explicit event subscription, saves injected
  skills in the manifest, creates a child under its parent, and creates a
  schedule trigger and a durable task through the Management API;
- Settings shows the API/AHP endpoints.

The harness is structural and behavioral, not pixel-level: no headless browser is
installed in this environment.

## Gaps / next hillclimb

- No OAuth/OIDC; the existing optional bearer seam is reused.
- `ahp-session` maps to a workspace; task transcripts still use `/v1`.
- AHP automation channels (`ahp-automations://`) are not exposed yet.
- No A2A delegation or AG-UI projection; A2UI rides in markdown parts.
- The pinned profile surface is a single surface per bot; nested or multiple
  surfaces and per-view overrides are still open.
- The extended eval (`configure-from-room`, `child-agent`) is wired but the
  model matrix has not been re-run.
- No OpenBot code was copied; only its layout and product ideas are borrowed.
