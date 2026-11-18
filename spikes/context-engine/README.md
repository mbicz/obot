# S3: context engine (backtest of the v0 contract)

**Hypothesis.** "Forever context" works if the ledger is the truth and the ACP window is a cache. That means: compile role-specific briefs deterministically, send only deltas per turn, and replace the agent's own compaction with an external, verified checkpoint + rollover. Then a task survives full windows, runtime switches and restarts without corrupted context, and each role's view costs only its brief.

**Pieces** (shapes from `contract/obot.ts`)

- `src/store.ts`: append-only ledger (entries with trust/scope/refs/sha256) and versioned notes.
- `src/compiler.ts`: `compile()` (fixed section order, trust rendering, narrative casting, priority fit + spill) and `delta()` (cursor-based).
- `src/consolidate.ts`: staged note adoption (citations, grounding trust, no recalled support, digest precondition, carry-forward).
- `src/checkpoint.ts`: checkpoint request/parse (stand-in for the MCP tool) and `verify()` against observations.
- `src/engine.ts`: `TaskEngine`, one task across sessions. Usage-threshold and agent-compaction rollover, runtime switch. Uses the S2 ACP runner.

**Result: VERIFIED**

- `bun test`: 10/10 (B1–B10 in `docs/BACKTEST.md`), 3 green reruns. `tsc --noEmit` clean.
- `bun smoke-real.ts`: `omp acp` → checkpoint → `opencode acp` fresh session from a 2,109-byte brief, which answered codeword, decision, dead end and CI state correctly. Run twice, both VERIFIED.

**Not covered.** MCP tools (text stand-in), persistence of session cursors, consolidation driven by a real model, fork-based role inheritance (ACP `session/fork` is still unstable), and the supervisor scenarios (B11–B14 → P1).

Run: `bun install && bun test`, then `bun smoke-real.ts` (env `FROM` / `TO` override the runtimes).
