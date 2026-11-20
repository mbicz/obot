# Replay an input safely

Retrying a chat request with the same InputId and identical text returns the original coordinator reply without adding messages; reusing that ID with different text is rejected as a conflict.

## Sub-features

- `retry-same` returns the original reply ID for an identical duplicate request.
- `retry-durable` adds no owner or coordinator rows on an identical replay.
- `retry-conflict` rejects the same InputId with changed text using HTTP 409 and `idempotency_mismatch`.

## How to get to it (user POV)

- A web/API client retries a timed-out or interrupted submit with its original `in_…` InputId.
- An API caller intentionally posts the same payload twice to confirm safe retry behavior.

## Driving it with the full HTTP gate

Preconditions:

- Real inference is available; otherwise the initial chat cannot create the reply needed for replay proof.
- Use the full-gate scratch database and checked ports from `../SKILL.md`, never a developer database.

- **Create then replay.** Run `cd app && OBOT_E2E_TMP="$PWD/../.artifacts/verify-obot/real-inference/scratch" OBOT_E2E_API_PORT=18791 OBOT_E2E_WEB_PORT=15191 OBOT_E2E_ACP_PORT=18792 bun run e2e`. The harness posts `in_e2e_<nonce>` twice with identical text and compares the returned reply IDs.
- **Check stored count.** Require `idempotent replay returns the same reply` and `idempotent replay adds no messages`, with history count exactly two.
- **Check conflict behavior.** Require `same id with different text is rejected` with status 409 and code `idempotency_mismatch`. Preserve `app/test/last-run.log` and the transcript.

## Gotchas

- The deterministic `prove.ts` journey does not cover retries; do not cite it as idempotency evidence.
- A matching reply body without a matching reply ID does not prove idempotency.
- Repeating the web form with a newly generated UUID creates a new input and is not a retry.
- When inference fails before the coordinator reply is stored, that failure path needs separate recovery verification and must not be reported as this feature passing.
- The formal `verify-chat-idempotency` skill now passes: a provider failure followed by an identical retry returns 200, and two concurrent identical first submissions both return 200 with one inference call. Run `verification/chat-idempotency/verify.sh`; it exits 0 only when the TLA+ safety/retry/concurrent properties, the negative proof, and the real-process witnesses all pass. A red result is a regression, not expected baseline behavior.
