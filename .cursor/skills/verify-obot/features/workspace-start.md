# Start in a workspace

Opening obot connects the separate web client to the backend, shows backend/provider health, selects an existing workspace or creates the initial Personal workspace, and leaves the conversation empty until the user acts.

## Sub-features

- `start-health` displays backend status and configured provider/model identity.
- `start-existing` selects the first existing workspace without creating chat.
- `start-first` creates a Personal workspace only when none exists and assigns the coordinator.
- `start-quiet` performs zero chat POSTs on load and shows no synthetic greeting.

## How to get to it (user POV)

- Open the web URL with `?api=<backend-url>`, as documented in `app/README.md`.
- Open the same web URL against a backend that already has a workspace to select it rather than create another.

## Driving it with Bun and the minimal-DOM harness

Preconditions:

- Use an empty run-owned database for first-workspace proof. For existing-workspace proof, create that workspace through `POST /v1/workspaces` before loading the UI.
- The readiness doctor reports the expected run database and runner model.

- **Open obot.** Run `bun .cursor/skills/verify-obot/scripts/prove.ts`. The helper launches both processes, calls `ensureWorkspace()` while executing the real `app/web/app.js`, and records `doctor`, `ui.postsOnLoad`, and history in `proof.json`.
- **Prove quiet startup.** Require `ui.postsOnLoad=0`, the `UI sends no greeting on load` check, and a doctor whose web response contains the actual composer. The later chat history must contain exactly the two turns caused by the subsequent explicit submit, not a greeting.
- **Prove workspace and side effects.** Require the public `GET /v1/workspaces` read to return the workspace used by the UI. The deterministic run proves the initial empty-database branch. Use the full gate's workspace checks to additionally verify the returned `ws_…` ID and `agt_coordinator` assignment with real inference.

## Gotchas

- Health alone is not readiness: an empty database path or wrong model means the wrong instance is being probed.
- Workspace creation is allowed on first load; chat creation is not. Do not mistake `POST /v1/workspaces` for a synthetic greeting.
- The minimal DOM proves behavior and rendered text, not browser layout or pixels.
- The deterministic doctor expects `verification-model`; the full gate expects `deepseek-v4.1-flash-1017`. Do not copy one assertion into the other mode.
