# obot

[![CI](https://github.com/mbicz/obot/actions/workflows/ci.yml/badge.svg)](https://github.com/mbicz/obot/actions/workflows/ci.yml)

A self-hosted control plane for a team of ambient, proactive agents. Events, schedules and mentions become durable **tasks**, which run as ACP coding-agent sessions on your machines. Context lives forever outside any session, every side effect goes through written authority, and only what needs you reaches an ambient feed.

**The ledger is the truth; an agent's context window is a disposable cache compiled from it.** Agents (who) play Roles (how) on Tasks (what), which execute as leased Runs in replaceable Sessions on any ACP runtime: omp, opencode, Claude Code, Codex, or Paseo as a broker.

Status: **contract v1 + spikes + a runnable ambient core vertical + an AHP session API + a room-first Studio console**. The `app/` slice has durable tasks, runs and sessions, a supervisor, a deterministic context compiler, ACP/CLI/completion inference paths, authority, explicit agent event subscriptions, workspace manifests (primary/sibling/child hierarchy, injected skills/plugins, event handlers), schedules/triggers/intake, standard event ingestion (MCP `/mcp`, CloudEvents at `/v1/events`, Standard Webhooks signatures), explicit project rooms and DMs, a Management REST API, an AHP 1.1 session API, A2UI surfaces, a dream-cycle memory with per-turn injection and an optional mem0 index, and a Room/Bots/Memory/Activity/Needs-you/Tasks/Schedules/Settings UI with one-click demo onboarding, source connections, usage, owner bearer tokens, and checksummed workspace/agent export-import. `site/` is a landing page; `Dockerfile` and `docker-compose.yml` run the API, Studio and site together. `app/desktop` is a thin Electron shell over the same server and Studio. See [`docs/MAP.md`](docs/MAP.md), [`docs/AMBIENT-CORE.md`](docs/AMBIENT-CORE.md), [`docs/API-BOUNDARIES.md`](docs/API-BOUNDARIES.md) and [`docs/FRONTEND.md`](docs/FRONTEND.md).

The two wire APIs share one ledger: **Management** `/v1` (REST/OpenAPI) creates and controls workspaces, agents, schedules, triggers and tasks; **Session** `/ahp` (AHP 1.1 over WebSocket) synchronizes root, session and chat state. ACP stays downstream between obot and a runtime.

| Start here | |
|---|---|
| [`docs/PITCH.md`](docs/PITCH.md) | the one-liner, problem, product, moat and status |
| [`docs/DEMO.md`](docs/DEMO.md) | the five-minute YC demo script |
| [`docs/MAP.md`](docs/MAP.md) | code inventory, implemented/partial/absent boundaries, user-story and technology comparison, next paths |
| [`docs/AMBIENT-CORE.md`](docs/AMBIENT-CORE.md) | the implemented core vertical: ports/adapters, durable invariants, inference paths, configuration, running, verification, gaps |
| [`docs/API-BOUNDARIES.md`](docs/API-BOUNDARIES.md) | the two wire APIs, standards map, AHP channel projection, OpenBot borrowings, one-way doors |
| [`docs/FRONTEND.md`](docs/FRONTEND.md) | the Studio console: pages, AHP-first chat, run commands and end-to-end verification |
| [`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md) | what we're building: 80 requirements distilled from Muse, Grok Bot, DeepSeek dsh, OpenBot, dots, Conductor, Paperclip, OpenClaw, Hermes, Devin, AgentConnect … |
| [`contract/`](contract) | typed API contract v1: Control API, agent MCP tools, runner wire protocol, events |
| [`docs/API-REFERENCE.md`](docs/API-REFERENCE.md) | generated reference (144 operations, 17 tools, 15 events, 180 schemas) |
| [`docs/WALKTHROUGHS.md`](docs/WALKTHROUGHS.md) | ten end-to-end journeys through the API |
| [`docs/API.md`](docs/API.md) | ontology and context operations |
| [`docs/REVIEW.md`](docs/REVIEW.md) · [`docs/BACKTEST.md`](docs/BACKTEST.md) | critique of the earlier design; scenario backtest |
| [`docs/PLAYBOOK.md`](docs/PLAYBOOK.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/RESEARCH.md`](docs/RESEARCH.md) · [`docs/DECISIONS.md`](docs/DECISIONS.md) | plan, design, prior art, decision trail |

Gates (run in `contract/` after `bun install`):

```sh
bun run typecheck      # tsc over the contract
bun run check          # traceability: requirements ↔ contract ↔ walkthroughs
bun run gen -- --check # OpenAPI 3.1, MCP schemas and reference are up to date
bun run lint           # Redocly lint of generated/openapi.json
```

Studio console (React, AHP-first chat, A2UI surfaces):

```sh
cd app/studio
bun install
bun run build
bun run serve        # http://127.0.0.1:5174
bun run e2e          # real backend + AHP proxy + happy-dom, 60 checks
```

Landing page and container:

```sh
bun site/serve.ts    # http://127.0.0.1:5175
docker compose up    # API 8787, Studio 5174, site 5175
```

Set `OBOT_AUTH=required` and mint an owner token in Settings to lock the API down.

Desktop:

```sh
cd app/desktop
bun install
bun run start        # Electron window over the local server and Studio
```

Memory: ordinary language is enough. “remember”, “always”, “never”, “from now
on”, preferences and frustration become durable notes; the dream cycle runs in
the background and never drops pinned owner notes. Notes are versioned and cited.
Set `OBOT_MEM0_URL` to add an optional mem0-compatible semantic index and
`OBOT_DREAM_MS` to change the background interval.

Spikes: [`context-engine`](spikes/context-engine) (S3, ledger + briefs + rollover) · [`outer-loop`](spikes/outer-loop) (S2, supervisor + recovery) · [`event-core`](spikes/event-core) (S0, CEL fast path) · [`paseo-hands`](spikes/paseo-hands) (S1, Paseo as runner).

License: [MIT](LICENSE).
