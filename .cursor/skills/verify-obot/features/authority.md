# Broker an action through authority

Side effects go through written authority. A grant or explicit mandate can allow a class; a
missing grant or a tainted egress class becomes Attention. An action with no configured
executor is recorded `unknown`, never as a fake success, and is idempotent by key.

## Sub-features

- `grant-allow` lets a scoped grant allow a class and target.
- `policy-attention` sends an ungranted or tainted egress class to Attention.
- `action-idempotent` returns the same action for a repeated `idempotencyKey`.
- `action-unknown` records `unknown` and creates Attention when no executor exists.
- `action-done` records a real executor result (`done` or `failed`).
- `owner-approve` executes a pending-approval action once.

## How to get to it (user POV)

- An agent asks for a side effect through the `act` broker. The owner sees a permission or
  action-unknown item in **Needs you**.
- The owner approves or rejects. Approval executes through the configured executor; rejection
  leaves the action pending or denied.
- The owner grants a capability with `POST /v1/grants` and can revoke it.

## Driving it with `app/test/core.test.ts`

The `authority broker` test creates a workspace, task, session and live run, grants `read`,
and asserts:

- `authorize(read)` is `allow`; `authorize(push)` is `attention`.
- `broker.act` with no executor stores `unknown` and an Attention id.
- Repeating the same `idempotencyKey` returns the same action id.
- A broker with a real executor stores `done` with the executor's ref.

The API path is exercised by `POST /v1/actions` and `GET /v1/actions/{id}`. A stale fence
returns 409 `conflict`.

## Gotchas

- Do not claim a fake success. Without `OBOT_ACTION_COMMAND`, a write action is `unknown` plus
  Attention by design.
- A run must be live and the fence must match; an ended run returns 409.
- `idempotencyKey` is unique in SQLite. Reusing it with a different payload returns the first
  action, which is the intended at-most-once behavior.
- Tainted runs lose egress auto-allow unless the matching grant has `allowTainted`.
- The minimal executor runs one argv command and reads action JSON from stdin. GitHub, Slack,
  Linear and email executors are not implemented.
