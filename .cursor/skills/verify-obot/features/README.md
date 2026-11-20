# obot verification map

This directory is the maintained source for verifying obot's user-facing behavior. Read the feature file before driving that behavior. The primary proof command is the deterministic web/API recipe in `../SKILL.md`; the repository's full real-inference gate covers the remaining API and client paths.

## Baseline preconditions

- Run commands from the repository root unless a feature explicitly changes to `app/`.
- Use only a run-owned empty database and loopback ports selected or checked for the verification run.
- Require the doctor result to identify the run's database and intended model before driving.
- Do not point the harness at an existing developer backend or `~/.local/share/obot/obot.db`.
- Keep the external-inference mode attached to every verdict: deterministic stand-in and real inference are separate claims.

## Driving conventions

- Execute the shipped `app/web/app.js` through `app/test/ui.ts`; do not reproduce UI behavior in a separate mock application.
- Use the real element IDs `composer`, `input`, `send`, `thread`, and `feed`.
- Read history and feed over the public HTTP API after a UI mutation. A rendered reply alone is insufficient.
- Use exact-token prompts so model text does not make assertions fuzzy.
- Preserve `proof.json` and process logs after success and failure; remove only scratch databases and processes created by the run.
- Report each entry point actually driven. Do not transfer a pass from the CLI to the web UI or from the inference stand-in to a real provider.

## Feature entry contract

Each feature file describes the behavior from the user's point of view, all known entry points, the exact harness route, and proof-destroying traps. Its four H2 sections remain `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`.

## Features

- [Start in a workspace](./workspace-start.md) covers first web load, automatic workspace creation, health display, and the absence of a synthetic greeting.
- [Chat with the coordinator](./coordinator-chat.md) covers composer submission, pending/rendered turns, durable history, the feed, and the inference-boundary distinction.
- [Replay an input safely](./idempotent-input.md) covers duplicate InputIds and conflicting retry bodies through the public API.
- [Follow and resume live events](./live-events.md) covers live SSE delivery, ledger sequence IDs, and `Last-Event-ID` resume.
- [Attach the CLI client](./cli-client.md) covers the independent terminal client attaching to the same workspace and backend.
- [Run an ambient task](./ambient-tasks.md) covers the shipped task form, Needs-you answer, task state, feed projection and transcript drilldown.
- [Broker an action through authority](./authority.md) covers grants, Attention for ungranted or unknown actions, and idempotent actions.
