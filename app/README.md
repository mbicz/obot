# obot — product slice 1

The first runnable product code in this repo. Before this, `obot` was requirements +
a typed contract + four spikes, with **no product code**. This slice implements the
smallest real vertical path: a human types a message in a web UI, a **separate
backend process** records it in a ledger, asks a **local inference model** for a
reply, and pushes the reply back over a client-agnostic `/v1` API and a resumable
event stream.

## Run it

```sh
cd app

# terminal 1 — the brain (separate process)
bun run server                       # http://127.0.0.1:8787

# terminal 2 — the web client (separate process)
bun run web                          # http://127.0.0.1:5173/?api=http://127.0.0.1:8787

# terminal 3 — a third client on the same API
bun run cli -- --text "What is the ledger?"

# one command that proves the whole thing
bun run e2e
bun run typecheck
```

Open `http://127.0.0.1:5173/?api=http://127.0.0.1:8787`. Nothing is sent until you
type; connecting never manufactures a "hi".

## Architecture

```
  web SPA (port 5173) ─┐
  CLI client          ─┼─ HTTP /v1 + SSE ─> backend (port 8787)
  future mobile/Slack ─┘                     │
                                            ├─ Ledger (bun:sqlite, append-only)
                                            ├─ InferenceProvider port
                                            │    ├─ litellm  (default)
                                            │    └─ acp      (opencode acp)
                                            └─ projections: chat / feed / stream
```

The backend is a **separate process** from every client. The contract between them
is HTTP + SSE only, so a mobile app, a Slack DM mirror, or an AG-UI/AHP surface
attaches without changing the server (DECISIONS #18, API-5, HUM-8).

The **append-only ledger is the truth** (DECISIONS #24). Chat history, the ambient
feed, and stream events are projections of the same `seq`; the SSE `id` is that
`seq`, so `Last-Event-ID` resumes without gaps (API-5). An owner input is durable
*before* inference starts (DECISIONS #20: zero lost inputs). `POST .../chat` is
idempotent on the client-supplied `InputId` (API-2).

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

The typed contract has 130 operations; this slice implements the eight on the
critical path. Response shapes match `contract/*.ts`.

| Operation | Purpose |
|---|---|
| `GET /v1/health` | provider/model/status for client chrome |
| `GET /v1/workspaces` | list workspaces |
| `POST /v1/workspaces` | create workspace + coordinator agent (IDN-3) |
| `GET /v1/workspaces/{ws}` | workspace |
| `GET /v1/workspaces/{ws}/chat` | conversation history (HUM-3) |
| `POST /v1/workspaces/{ws}/chat` | send a message, get the reply (HUM-3) |
| `GET /v1/feed` | ambient feed (HUM-1) |
| `GET /v1/stream` | resumable SSE: `entry.appended`, `feed.item` (HUM-8, API-5) |

Deliberate simplifications, documented rather than hidden: workspace creation
accepts `{name, kind}` and the server fills `router`/`repos`/`maxConcurrentRuns`;
bearer auth is off unless `OBOT_TOKEN` is set; the feed currently contains
coordinator turns only; there is no token-level streaming (the contract's chat
operation returns one `ChatMessage`). Everything else in `contract/` is untouched.

## Verification

`bun run e2e` starts four child processes — the LiteLLM backend, the web server,
a second backend running the ACP provider, and a CLI client — then checks 34
predicates against the real artifact: real model replies from both providers,
empty history on connect, SSE live delivery and `Last-Event-ID` replay,
idempotency, and the actual shipped `web/app.js` driven through a minimal DOM
(zero `/chat` POSTs on load, one on submit, real reply rendered). It prints
`VERIFIED` or `NOT VERIFIED`, writes its verdict to `app/test/last-run.log`, and
exits non-zero on failure.

The four `contract/` gates (`typecheck`, `check`, `gen -- --check`, `lint`) stay
green; the contract was not modified. Pixel-level visual appearance is
**INCONCLUSIVE** — no headless browser is installed in this environment; the UI
is verified structurally and behaviorally only.

## What this is not

Not the ambient/proactive outer loop. Schedules, triggers, CEL routing, the
supervisor, leases, recovery, curated memory, and the 5-day D1–D9 predicate remain
in `docs/PLAYBOOK.md` §A/§B. This slice is the front door that lets a human exercise
the real data path while that work lands.
