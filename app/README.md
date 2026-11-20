# obot — ambient core

The first complete vertical of the ambient agent framework. A human talks to a
coordinator, but the primary surface is an ambient workspace: durable tasks run as
leased runs in replaceable sessions, results and questions reach a typed feed, and
only what needs the owner reaches **Needs you**. The backend is a separate process;
the web client, CLI and any HTTP/SSE client attach to the same `/v1` API.

See [`../docs/AMBIENT-CORE.md`](../docs/AMBIENT-CORE.md) for architecture, configuration,
CLI presets, verification evidence and remaining gaps.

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
bun test

# deterministic ambient proof (no external inference)
cd ..
bun .cursor/skills/verify-obot/scripts/prove.ts
```

Open `http://127.0.0.1:5173/?api=http://127.0.0.1:8787`. Nothing is sent until you
type; connecting never manufactures a "hi".

## Architecture

```
  web SPA (port 5173) ─┐
  CLI client          ─┼─ HTTP /v1 + SSE ─> backend (port 8787)
  future mobile/Slack ─┘                     │
                                            ├─ Ledger (bun:sqlite, versioned migrations)
                                            ├─ ChatService (durable claims, coalescing)
                                            ├─ Supervisor (leases, recovery, watchdog)
                                            ├─ AmbientLoop (schedules, triggers, intake)
                                            ├─ ContextCompiler (deterministic briefs)
                                            ├─ AuthorityBroker (grants, actions, Attention)
                                            ├─ RuntimeRegistry
                                            │    ├─ acp         (direct ACP process)
                                            │    ├─ cli         (argv-only shell-out + resume)
                                            │    ├─ completion  (LiteLLM chat completion)
                                            │    └─ fake        (deterministic tests)
                                            └─ projections: chat / feed / tasks / stream
```

The backend is a **separate process** from every client. The contract between them
is HTTP + SSE only, so a mobile app, a Slack DM mirror, or an AG-UI/AHP surface
attaches without changing the server (DECISIONS #18, API-5, HUM-8).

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
and the shipped UI. `bun .cursor/skills/verify-obot/scripts/prove.ts` runs a deterministic
ambient proof without external inference.

The four `contract/` gates (`typecheck`, `check`, `gen -- --check`, `lint`) stay green
after the intentional `RuntimeChoice.cli` and webhook-secret additions. Pixel-level
visual appearance is **INCONCLUSIVE** — no headless browser is installed in this
environment; the UI is verified structurally and behaviorally only.

## What this is not

The core vertical is not the full 80-requirement product. Templates, policies, skills,
knowledge, consolidation, views, exports, budgets, tokens, signed outbound webhooks,
channel deliveries, remote runners, and the 5-day D1–D9 predicate remain in
`docs/PLAYBOOK.md`. Authority has one argv executor; GitHub/Slack/Linear/email
executors are not implemented. See [`../docs/AMBIENT-CORE.md`](../docs/AMBIENT-CORE.md)
for the exact coverage and gaps.
