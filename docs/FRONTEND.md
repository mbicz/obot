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

| Page | API | What it proves |
|---|---|---|
| Chat | AHP `ahp-chat:/<workspace>` | `dispatchAction` → server-owned `chat/turnStarted` → `chat/responsePart` → `chat/turnComplete`; REST is only history/reconnect |
| Feed | `GET /v1/feed` | ambient projection with typed cards |
| Needs you | `GET /v1/attention`, `POST /v1/attention/{id}:answer` | owner answers become durable inputs |
| Tasks | `/v1/tasks`, controls, runs, transcripts | durable tasks and leased runs |
| Schedules | `/v1/triggers` | cron, CEL events, task checks, webhook entry points |
| Agents | `/v1/agents`, `/v1/roles` | agent creation, pause/resume/archive, roles |
| Settings | `/v1/health`, `/v1/metrics`, `/v1/workspaces` | endpoint, health, workspace admin |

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
stub LiteLLM and `OBOT_RUNTIME=fake`, creates a workspace, and checks 21
predicates:

- the built index and JS asset are served, with the same-origin flag injected;
- `/v1` and `/ahp` are proxied through the Studio origin;
- the official AHP client negotiates 1.1.0, receives root/session/chat snapshots,
  dispatches a turn, and observes the echoed turn, markdown reply and completion;
- the same durable turn is in the AHP chat snapshot;
- the shipped React app is rendered through `happy-dom`, shows AHP connected,
  sends a chat turn through the composer, and renders the reply;
- the UI creates an agent, a schedule trigger and a durable task through the
  Management API, and shows the API/AHP endpoints in Settings.

The harness is structural and behavioral, not pixel-level: no headless browser is
installed in this environment.

## Gaps / next hillclimb

- No OAuth/OIDC; the existing optional bearer seam is reused.
- `ahp-session` maps to a workspace; task transcripts still use `/v1`.
- AHP automation channels (`ahp-automations://`) are not exposed yet.
- No A2A delegation or AG-UI projection.
- No OpenBot code was copied; only its layout and product ideas are borrowed.
