# Chat with the coordinator

A user types in the web composer, submits one message, sees the coordinator's reply, and can read the same owner/coordinator exchange in conversation history and the ambient feed.

## Sub-features

- `chat-submit` enables a non-empty composer and sends exactly one message.
- `chat-render` shows the submitted owner turn and the coordinator's returned markdown reply.
- `chat-history` durably records the owner turn before inference and stores both turns.
- `chat-feed` projects the coordinator turn into the ambient feed.
- `chat-error` displays a coordinator unavailable message instead of inventing a response when inference fails.

## How to get to it (user POV)

- Type in `#input` and press Enter without Shift.
- Type in `#input` and submit the `#composer` form using its send control.
- Use Shift+Enter for a newline rather than submission.

## Driving it with Bun and the minimal-DOM harness

Preconditions:

- Backend and web pass the doctor check against an empty run-owned database.
- The inference mode is recorded; use the deterministic stand-in without credentials or the real endpoint only after its availability is established.

- **Submit the composer.** Run `bun .cursor/skills/verify-obot/scripts/prove.ts`. It enters `Reply with exactly <token>` in `#input`, fires the actual input listener, and submits `#composer`. Require `ui.postsAfterSubmit=1` and a rendered `<token>` in `#thread`.
- **Read durable results.** Require the `history records owner and coordinator`, `history contains exact coordinator token`, and `feed projects coordinator turn` checks in `proof.json`. These are independent `GET` reads after the submission, not values inserted by the harness.
- **Observe the action and response.** Retain `ui.threadText`, `ui.detail`, `history`, `feed`, and `actions` from `proof.json` alongside the process logs.
- **Real-model path.** Run the full `app/test/e2e.ts` recipe from `../SKILL.md` when claiming actual inference. It additionally checks coordinator identity, non-echo behavior, markdown cards, LiteLLM, and ACP responses.

## Gotchas

- A 200 health response does not prove inference works. A `503 runner_unavailable` is a failed chat proof, not a model-quality skip.
- The deterministic stand-in returns exact tokens and proves the real application path only through the existing LiteLLM HTTP boundary. It says nothing about real provider credentials or model answer quality.
- Wait for the rendered token, not a fixed delay. The server returns the reply only after inference and ledger append.
- The current error branch is represented in `app/web/app.js`, but the deterministic proof does not force it. To claim `chat-error`, launch a run-owned backend whose inference endpoint deliberately fails, submit once, then verify both the visible error and the already-durable owner history entry. Keep the failed provider evidence.
