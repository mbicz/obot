# Contributing

## Before you change code

Read [`docs/AMBIENT-CORE.md`](docs/AMBIENT-CORE.md) and
[`docs/DECISIONS.md`](docs/DECISIONS.md). The domain has no I/O; the ledger owns
durable state; adapters are replaceable. Keep integrations behind the generic
plugin interface in `app/server/plugin.ts` — no integration-specific types in
core.

## The gates

Every change must pass:

```sh
bun run --cwd app check          # typecheck + unit tests
bun run --cwd app e2e            # deterministic end-to-end (no model, no network)
bun run --cwd app/studio check   # typecheck + QR check + build + bundle budget
bun run --cwd app/studio e2e
cd contract && bun run check && bun run gen -- --check
```

CI runs the `check` targets on every push. The e2e suites need no external
service; the app e2e uses a local inference stub.

## Rules

- Every bug or dead end gets a failing test first. The test must be
  deterministic and CPU-verifiable; no inference, network or model.
- New non-core logic lands with a test in the same commit.
- The ledger is append-only. Do not mutate history; write an entry.
- Write the user-facing reason and the invariant in the code comment, not the
  implementation diary.
- Update [`docs/COMPLETION.md`](docs/COMPLETION.md) when a gate moves, and add an
  ADR in [`docs/DECISIONS.md`](docs/DECISIONS.md) for an irreversible choice.

## Style

- TypeScript, two-space indent, double quotes, semicolons.
- Prefer small pure functions and explicit types at module boundaries.
- Comments explain *why* a constraint exists, not what the next line does.

## Commits

One logical change per commit. Include the test that proves it. Mention the
gate or requirement id in the message when there is one.
