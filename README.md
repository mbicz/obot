# obot

[![CI](https://github.com/mbicz/obot/actions/workflows/ci.yml/badge.svg)](https://github.com/mbicz/obot/actions/workflows/ci.yml)

**A room where a team of ambient agents remembers the work.**

obot turns events, schedules and mentions into durable tasks, runs them on ACP
agents you control, and keeps memory outside every session. You talk to a team in
rooms. The ledger is the truth.

## Quick start

### Desktop app (from source)

Run the Electron shell directly against the source tree:

```sh
(cd contract && bun install)
(cd app && bun install)
(cd app/studio && bun install && bun run build)
(cd app/desktop && bun install)
cd app/desktop
bun run start
```

If you launch from outside the repository, point it at the source root:

```sh
OBOT_ROOT="$(git -C /path/to/obot rev-parse --show-toplevel)" bun run start
```

Build a local distributable bundle (the repo does **not** contain built binaries):

```sh
cd app/desktop
bun install
bun run bundle
open release/obot.app
```

`bun run bundle` builds the Studio, compiles the server and Studio into standalone
Bun binaries, assembles `app/desktop/release/obot.app`, and creates
`app/desktop/release/obot.dmg`. Both paths are gitignored. The app starts its own
local server and opens the Studio in a native window. Data lives in the Electron
user data directory unless `OBOT_DB` is set.

### Docker

```sh
docker compose up
```

- API: `http://localhost:8787`
- Studio: `http://localhost:5174`
- Landing page: `http://localhost:5175`

### From source

```sh
(cd contract && bun install)
(cd app && bun install)
(cd app/studio && bun install && bun run build)
OBOT_PORT=8787 bun run --cwd app server
OBOT_STUDIO_PORT=5174 bun run --cwd app/studio serve
bun site/serve.ts
```

On a fresh database the Studio opens a **Welcome** screen that seeds a demo
workspace or starts empty.

## What it does

- **Memory is a graph, inferred.** “remember”, “always”, “never”, “from now on”,
  preferences and frustration become pinned, cited notes. Ordinary language also
  adds edges such as `me/has/campervan`; `person` is just one projection over the
  same nodes, not a schema. There are no memory buttons in the room.
- **Dreaming is background.** A periodic cycle consolidates notes, cites ledger
  entries, and never drops what the owner pinned. Skills are git-versioned
  bundles the agent injects into later sessions.
- **Motivation is decoupled.** Graph claims inferred at message time can carry
  a durable follow-up (`OBOT_ENGAGE`): the *what to ask* is decided when the
  memory forms, and a check trigger wakes it later.
- **Rooms and DMs are explicit.** A bot joins a room only when added; the lead
  answers unless someone is mentioned.
- **Ambient wakes.** GitHub, Slack, Linear, Gmail polling, webhooks, CloudEvents,
  MCP and cron normalize into one envelope; subscriptions decide who wakes
  before a model call.
- **Periodic work from the prompt.** “every 5 minutes check the deploy” becomes a
  durable cron trigger and a task, not a chat reminder.
- **Durable work.** Tasks survive restarts. Runs are leased and fenced. Every run
  ends with one typed disposition; loops stop at a budget and ask the owner.
- **Evidence, not claims.** A completion contract is verified by an owner answer
  or a task-scoped observation.
- **Open by construction.** Management REST `/v1`, AHP `/ahp`, MCP, CloudEvents,
  ACP downstream. SQLite on your machine. Bring any ACP runtime — or a CLI
  harness, or a local model for routing.

## The five-minute demo

See [`docs/DEMO.md`](docs/DEMO.md): seed a team, say “always use staging”, watch a
GitHub PR wake an engineer, answer the launch gate, and export the workspace with
a checksum.

## Architecture

```
sources ──> ambient loop ──> durable tasks / runs ──> ACP runtime
                 │
                 ▼
           SQLite ledger
                 │
        ┌────────┴────────┐
        ▼                 ▼
   REST /v1           AHP /ahp
        │                 │
        └────── Studio ───┘
```

The domain has no I/O. `app/server/ledger.ts` owns durable state and
transactions; services depend on the Ledger and small ports; every adapter is
replaceable. See [`docs/AMBIENT-CORE.md`](docs/AMBIENT-CORE.md).

## Gates

```sh
bun run --cwd app check          # typecheck + tests on every compile
bun run --cwd app e2e
bun run --cwd app/studio check   # typecheck + build
bun run --cwd app/studio e2e
bun run --cwd app/studio proofs    # recorded UX proof (see docs/CONSTITUTION.md)
cd contract && bun run check && bun run gen -- --check
```

Current results: **219 app tests / 7,861 assertions**, **219 app e2e checks**, **181
Studio e2e checks**, contract clean at **83 requirements · 163 operations · 17
agent tools · 296 tagged elements**. UX proof: **6 flows · 3 videos · 24
screenshots**, hash-bound to the Studio source (`docs/proofs/`). DeepSeek eval: **6/6** scenarios; the
matrix spans **4 models × 7 scenarios** (`app/eval/matrix.ts`). Overall
completion: **95.5 / 100** on [`docs/COMPLETION.md`](docs/COMPLETION.md).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OBOT_PORT` / `OBOT_HOST` | `8787` / `127.0.0.1` | API listen address |
| `OBOT_DB` | `~/.local/share/obot/obot.db` | SQLite ledger |
| `OBOT_TOKEN` | unset | Bearer token; also accepted as a query token |
| `OBOT_AUTH` | unset | Set to `required` to reject unauthenticated requests |
| `OBOT_PROVIDER` | `litellm` | Brain provider: `litellm`, `acp`, `cli` or `local` |
| `OBOT_SMALL_PROVIDER` | brain provider | Small role (router + dreaming): same four kinds |
| `OBOT_SMALL_MODEL` | brain model | Model override for the small role |
| `OBOT_MODEL` | `deepseek-v4.1-flash-1017` | LiteLLM model |
| `OBOT_LOCAL_BASE` / `OBOT_LOCAL_MODEL` | `http://127.0.0.1:8080` / `local` | Local OpenAI-compatible runtime |
| `OBOT_CLI` | `opencode` | CLI harness: `opencode`, `codex` or `claude` |
| `OBOT_RUNTIME` | `completion` | Task runtime: `fake`, `completion`, `acp`, `cli` |
| `OBOT_DREAM_MS` | `300000` | Background dream interval; `0` disables it |
| `OBOT_SKILLS_ROOT` | `<workspaceRoot>/.obot/skills` | Directory, local git repository, or git URL (`#ref` allowed) of skill bundles |
| `OBOT_SKILLS_CACHE` | `<workspaceRoot>/.obot/skills-cache` | Clone directory for git skills roots |
| `OBOT_PLUGINS_DIR` | `plugins/` | Directory of source plugin modules (`.ts`/`.js`) |
| `OBOT_POLL_CMD` | — | Default JSON command for poll plugins |
| `OBOT_POLL_MS` | `300000` | Default poll interval |
| `OBOT_MAIL_CMD` / `OBOT_MAIL_POLL_MS` | — | Legacy aliases for the two above |
| `OBOT_TOKEN` | — | Bearer token required on every management request |
| `OBOT_AUTH` | — | Set `required` to require a token |
| `OBOT_PUBLIC_URL` | `http://127.0.0.1:<port>` | Endpoint advertised in pairing QR links |
| `OBOT_ALLOW_INSECURE` | — | Set `1` to allow a non-loopback bind without a token |
| `OBOT_REMOTE_API` / `OBOT_REMOTE_TOKEN` | — | Desktop: run against a server on another host |
| `OBOT_ENGAGE` | `suggest` | Proactive follow-up: `off`, `suggest` or `act` |
| `OBOT_ENGAGE_DELAY_MS` | `120000` | Delay before a proactive follow-up wakes |
| `OBOT_MEM0_URL` | unset | Optional mem0-compatible semantic index |

### Any inference, anywhere

The brain and the small role (routing and dreaming) are separate. Run both on
ACP, both on a CLI harness, or split them — a large ACP brain with a local
1–4B model doing routing:

```sh
# llama.cpp serving an OpenAI-compatible endpoint
llama-server -m qwen2.5-1.5b-instruct-q4_k_m.gguf --port 8080

OBOT_PROVIDER=acp \
OBOT_SMALL_PROVIDER=local \
OBOT_LOCAL_BASE=http://127.0.0.1:8080 \
OBOT_LOCAL_MODEL=qwen2.5-1.5b-instruct \
bun run --cwd app server
```

Harnesses without ACP work through `OBOT_PROVIDER=cli` (`claude -p`, `codex
exec`, `opencode run`). The transport is OpenAI-compatible, so Ollama, LM Studio
and vLLM drop in unchanged. No model weights are committed to this repo.

Owner tokens are minted in **Settings → Security** and shown once. Webhook
ingress at `/v1/hooks/{trigger}/{secret}` authenticates with its path secret.

## Docs

| | |
|---|---|
| [`docs/PITCH.md`](docs/PITCH.md) | one-liner, problem, product, moat and status |
| [`docs/DEMO.md`](docs/DEMO.md) | the five-minute demo script |
| [`docs/CAMPING-DEMO.md`](docs/CAMPING-DEMO.md) | memory, proactive follow-up and skill creation |
| [`docs/PLUGINS.md`](docs/PLUGINS.md) | source plugins: the generic poll, push and channel interface |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) | local, LAN, remote host, overlay and relay modes |
| [`docs/NATIVE-APP.md`](docs/NATIVE-APP.md) | pairing, sealed transport, discovery and the native app plan |
| [`docs/PARITY.md`](docs/PARITY.md) | Grok Bot feature map and OpenBot API parity |
| [`docs/CONSTITUTION.md`](docs/CONSTITUTION.md) | the rule that a gate closes only with a recorded proof |
| [`docs/PROOFS.md`](docs/PROOFS.md) | the proof index: six flows, videos and screenshots |
| [`docs/COMPLETION.md`](docs/COMPLETION.md) | the 100-gate definition of done and current score |
| [`docs/COMPARISON.md`](docs/COMPARISON.md) | obot against Open WebUI, OpenAI dots, Grok and Claude Code |
| [`CHANGELOG.md`](CHANGELOG.md) | release history |
| [`SECURITY.md`](SECURITY.md) | reporting, assumptions and hardening |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | gates, rules and style |
| [`docs/VOICE-EXPERIMENTS.md`](docs/VOICE-EXPERIMENTS.md) | full-duplex voice, barge-in and the experiment queue |
| [`docs/SLACK.md`](docs/SLACK.md) | the Slack plugin: linked DMs as room turns |
| [`docs/MAP.md`](docs/MAP.md) | code inventory, implemented/partial/absent boundaries, comparison |
| [`docs/AMBIENT-CORE.md`](docs/AMBIENT-CORE.md) | ports/adapters, invariants, configuration, verification |
| [`docs/API-BOUNDARIES.md`](docs/API-BOUNDARIES.md) | the two wire APIs, standards map, one-way doors |
| [`docs/FRONTEND.md`](docs/FRONTEND.md) | the Studio console and its verification |
| [`docs/REQUIREMENTS.md`](docs/REQUIREMENTS.md) | 83 requirements distilled from the prior art |
| [`contract/`](contract) | typed API contract, OpenAPI, MCP schemas |
| [`docs/API-REFERENCE.md`](docs/API-REFERENCE.md) | generated reference |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | decision trail |

## License

[MIT](LICENSE).
