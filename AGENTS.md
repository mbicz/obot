# obot agent rules

## Verification (hard)

Every bug, failed test, tool dead end, or logical dead end adds a deterministic,
CPU-verifiable test before the fix. The test exercises real behavior, runs
without inference, network access, or a model, and runs on every compile via
`bun run check` (typecheck plus tests) in CI. Business logic outside the core
(skills, adapters, engagement, protocol edges) gets a test in the same pass.

When a tool, test, or reasoning path dead-ends: stop retrying, write the failing
test first, run it, then change code. No fix without a failing test.

## Compile gate

- `bun run --cwd app check` = typecheck + tests.
- `bun run --cwd app/studio check` = typecheck + build.
- CI runs both on every push.
- New non-core logic lands with a test in the same commit.

## poteto-mode

Always operate in poteto-mode. Read
`~/.config/opencode/skills/pstack/skills/poteto-mode/SKILL.md` and apply its
non-negotiables and principles. Name the principles that shaped decisions.
