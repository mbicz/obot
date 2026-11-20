# Follow and resume live events

Clients receive live ledger/feed events over SSE, can use the event ID as a ledger sequence, and resume after `Last-Event-ID` without replaying earlier entries or losing the feed item.

## Sub-features

- `stream-open` returns `text/event-stream` and a connected comment.
- `stream-live` delivers the coordinator's `feed.item` after chat submission.
- `stream-replay` serves both `entry.appended` and `feed.item` from sequence zero.
- `stream-resume` honors `Last-Event-ID` and skips earlier events.
- `stream-task` carries `task.updated`, `run.updated`, `attention.updated` and `input.updated`
  projections for ambient work.

## How to get to it (user POV)

- Keep obot open while the coordinator answers; the live indicator and feed update through its `EventSource`.
- Reconnect an HTTP/SSE client with the last sequence it processed.
- Call `GET /v1/stream?after=0` for a complete replay or supply `Last-Event-ID: <seq>` to resume.

## Driving it with the full HTTP/SSE gate

Preconditions:

- Use a run-owned empty database and real inference so the chat creates the live feed event being asserted.
- Open the stream before submitting chat; listening afterward is replay proof, not live-delivery proof.

- **Run the stream journey.** Run the full-gate command from `idempotent-input.md` or `../SKILL.md`. Require `SSE stream opens as text/event-stream`, `SSE connected`, and `SSE delivered feed.item live`.
- **Verify sequence identity.** Require `SSE id is a ledger seq` with a numeric ID greater than zero.
- **Verify replay and resume.** Require both replay checks. The resumed stream with `Last-Event-ID: 1` must contain `feed.item` and omit `entry.appended`.
- **Retain proof.** Save `app/test/last-run.log` and the terminal transcript containing the nonce and sequence detail. Stop only harness-created children.

## Gotchas

- The deterministic UI helper uses a fake `EventSource` and does not cover network SSE behavior.
- A connected comment alone proves only that the stream opened, not that events arrived live.
- Resume assertions are specific to this empty run's sequence layout. Do not hardcode them against a populated developer ledger.
- Aborting an SSE reader is normal cleanup; do not report its abort exception as a product failure when the expected events were already captured.
