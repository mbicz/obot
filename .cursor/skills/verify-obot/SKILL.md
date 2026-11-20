---
name: verify-obot
description: Verify obot's web SPA, HTTP/SSE API, and CLI through real user paths. Use after changes under app/ or contract/ that affect workspace startup, coordinator chat, idempotency, live events, or client behavior.
---

# Verify obot

Read `features/README.md` before choosing a journey. The primary surface is the dependency-free web SPA in `app/web`; the same backend serves the CLI in `app/clients/cli.ts` and direct HTTP/SSE clients. The shipped minimal-DOM harness executes the real `app/web/app.js`, not a copy of its behavior.

## Launch

From the repository root, run:

```sh
bun .cursor/skills/verify-obot/scripts/prove.ts
```

This one command creates an empty SQLite database, starts a deterministic OpenAI-compatible inference stand-in, launches the real backend (`bun app/server/index.ts`) and separate web process (`bun app/web/serve.ts`) on ephemeral loopback ports, and waits until they are usable. It supplies `OBOT_LITELLM_BASE`, `OBOT_LITELLM_KEY`, and `OBOT_MODEL=verification-model`, so verification neither discovers credentials nor writes outside its run directory. No migrations or seed data are required: the UI creates its initial workspace through `POST /v1/workspaces`.

The stand-in replaces only the external inference service behind the existing `LitellmProvider` production boundary. It answers the harness's exact-token prompts deterministically. Real model availability, credentials, latency, and answer quality remain unverified by this mode.

For the full real-inference gate, use the repository's own harness after confirming its configured inference endpoint is usable:

```sh
cd app
OBOT_E2E_TMP="$PWD/../.artifacts/verify-obot/real-inference/scratch" \
OBOT_E2E_API_PORT=18791 OBOT_E2E_WEB_PORT=15191 OBOT_E2E_ACP_PORT=18792 \
bun run e2e
```

Override those ports if occupied. Do not run the full gate concurrently with another full-gate run: both write `app/test/last-run.log`. Before using it on a shared machine, confirm ports `18791`, `15191`, and `18792` are not listeners. Never point verification at a developer's existing backend or database.

## Doctor

`prove.ts` performs one read-only readiness check before any UI action. It requires all of the following:

- `GET /v1/health` returns `status=ok`.
- The store component's detail is exactly the run's disposable database path.
- The runner reports `provider=litellm model=verification-model`.
- The separate web process serves the real page containing `id="composer"`.

The unique database path is the ownership proof: a healthy response from someone else's port is not worth driving. If launch or a later step looks wrong, inspect `proof.json`, `api.stdout.log`, `api.stderr.log`, `web.stdout.log`, and `web.stderr.log` in the printed run directory. Do not retry against a fixed development port.

For a manually launched verification backend, the equivalent read-only probe is:

```sh
curl -fsS http://127.0.0.1:8787/v1/health
```

Compare its `components` store path and runner model with the process you launched before sending anything.

## Drive

The deterministic proof drives the `coordinator-chat` and `ambient-tasks` features:

1. `runUiHarness` loads the actual `app/web/app.js` with its published element IDs (`composer`, `input`, `send`, `thread`, `feed`, `taskForm`, `taskGoal`, `tasksList`, `attentionList`) against the live backend. The backend runs with `OBOT_RUNTIME=fake`; the inference stand-in is separate.
2. It observes zero chat POSTs during initialization.
3. It enters an exact-token request through `#input`, fires the real input handler, and submits `#composer` with `preventDefault`, exactly as the browser form does.
4. It requires exactly one chat POST and waits for the coordinator's token to render in `#thread`.
5. It fills `#taskGoal` with `ASK: <nonce> target?`, fires the real `#taskForm` submit handler, waits for the task and its Needs-you question, clicks the real option button, and requires **Nothing needs you**.
6. It independently reads workspace history, the ambient feed, `/v1/tasks/{id}`, its runs, `/v1/attention` and the run transcript over HTTP. It requires a `done` task, dispositions `blocked` then `done`, zero open Attention, a `disposition` transcript row, and a typed `done` feed item.

The full gate additionally covers API workspace creation, idempotent replay and mismatch rejection, live SSE delivery, `Last-Event-ID` resume, the CLI, and the ACP provider. Its `app/test/ui.ts` handles are stable IDs, not DOM position. Prefer those IDs when extending the harness. For API-only additions, use the literal routes in `app/server/index.ts`; do not add test-only setters.

## Evidence

Every `prove.ts` run prints and retains a unique directory under `.artifacts/verify-obot/<timestamp>-<pid>/` containing:

- `proof.json`: verdict, actions, doctor result, POST counts, rendered thread, independently fetched history/feed state, ambient task/runs/Attention/transcript state, inference-boundary disclosure, and cleanup status.
- Backend and web stdout/stderr logs.

A passing proof must exercise the real load → input → submit → render path and verify durable state through a second read. Keep failure evidence too. Screenshots and pixel-level appearance are outside the current harness's evidence; do not claim them. The deterministic stand-in is explicitly recorded, so a pass never implies that real inference worked.

The full gate writes `app/test/last-run.log` with `VERIFIED` or `NOT VERIFIED` and individual checks. Preserve that file as real-inference evidence when it runs. A `503 runner_unavailable` means the product UI path has not passed end to end, even if earlier health/UI checks passed.

## Cleanup

`prove.ts` kills only the backend and web subprocesses it spawned, stops its in-process inference stand-in, waits for process exit, and removes only the run's scratch database directory. Cleanup runs after success and failure; proof and process logs survive outside that scratch directory. The helper never kills by process name and never touches `~/.local/share/obot/obot.db`.

The full gate's own `finally` block stops the four subprocesses it started. Its SQLite files remain under `OBOT_E2E_TMP`; after confirming the verdict has been saved, remove only that disposable scratch directory:

```sh
rm -rf .artifacts/verify-obot/real-inference/scratch
```

Do not remove proof directories or `app/test/last-run.log` during cleanup.

## Helpers

- `scripts/prove.ts` is the executable deterministic launcher, doctor, UI driver, evidence recorder, and cleanup helper. Invoke it directly with `bun .cursor/skills/verify-obot/scripts/prove.ts` from the repository root.
- `app/test/e2e.ts` is the existing real-inference, multi-client gate. Invoke it with `bun run e2e` from `app/` as shown above.
- `app/test/ui.ts` exports `runUiHarness(api, nonce, timeoutMs)`; it is imported by both drivers and is the only supported way to exercise the shipped SPA without a browser dependency.
