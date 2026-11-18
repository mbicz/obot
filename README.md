# obot

The outer loop for ambient agents over ACP. **The ledger is the truth; an agent's context window is a disposable cache compiled from it.** Agents (who) play Roles (how) on Tasks (what). Each Task runs as leased Runs in replaceable Sessions on any ACP runtime: omp, opencode, Claude Code, Codex, or Paseo as a broker. Context reaches a session as a deterministic, role-specific Brief plus per-turn deltas. When a window fills, obot takes a verified checkpoint and rolls over to a fresh session, on the same or another runtime, instead of letting the agent compact opaquely. Memory is curated Notes that cite the ledger; only consolidation or the owner writes them.

Status: **contract + spikes**. No product code yet.

- [`contract/obot.ts`](contract/obot.ts): typed API contract (REST, events, agent MCP tools, runner port)
- [`docs/API.md`](docs/API.md): ontology and context operations
- [`docs/REVIEW.md`](docs/REVIEW.md): critical review of the previous design
- [`docs/BACKTEST.md`](docs/BACKTEST.md): scenarios and comparison with other systems
- [`docs/PLAYBOOK.md`](docs/PLAYBOOK.md): definition of done, phases, gates
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/RESEARCH.md`](docs/RESEARCH.md) · [`docs/DECISIONS.md`](docs/DECISIONS.md)
- [`spikes/context-engine`](spikes/context-engine): S3, ledger + compiler + rollover (`bun test`; `bun smoke-real.ts`)
- [`spikes/outer-loop`](spikes/outer-loop): S2, supervisor + ACP runner + recovery
- [`spikes/event-core`](spikes/event-core): S0, CEL fast path
- [`spikes/paseo-hands`](spikes/paseo-hands): S1, Paseo as an optional runner
