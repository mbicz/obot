# obot

The outer loop for ambient agents. obot owns the bots: their identity, schedules, memory, routing and the bot list. It keeps many ACP inner loops going underneath them. Scheduled ambient bots get their memory by reference rather than through session history. A coder bot spawns and watches coding loops. Killed sessions come back by `session/load`, or are rebuilt from memory. Any ACP agent is a runner (omp, Claude Code, Codex, …), and Paseo can act as one broker among others. A thin web UI shows a feed and the bots first; sessions only on demand.

Status: **design + spikes**. No product code yet.

- [`docs/PLAYBOOK.md`](docs/PLAYBOOK.md): definition of done, rigor, phased plan with gates
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): target design
- [`docs/RESEARCH.md`](docs/RESEARCH.md): prior art, licenses, client landscape
- [`docs/DECISIONS.md`](docs/DECISIONS.md): decision trail
- [`spikes/outer-loop`](spikes/outer-loop): S2, supervisor + ACP runner + recovery (`bun test`; `bun smoke-omp.ts`)
- [`spikes/event-core`](spikes/event-core): S0, CEL fast path + subscription routing (`bun test`)
- [`spikes/paseo-hands`](spikes/paseo-hands): S1, Paseo as an optional broker (needs a running Paseo daemon)
