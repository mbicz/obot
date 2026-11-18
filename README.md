# obot

Always-on ambient agents. Each has its own intent, skills, cheap memory and written authority. They consume events (Slack, GitHub, schedules, webhooks with CEL rules), route through a light decision-model router, and run work in ACP agent sessions. A thin web UI sits on top, served over AHP and AG-UI.

Status: **design + spike**. No product code yet.

- [`docs/PLAYBOOK.md`](docs/PLAYBOOK.md): definition of done, rigor, phased plan with gates
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): target design
- [`docs/RESEARCH.md`](docs/RESEARCH.md): prior art, licenses, open questions answered
- [`docs/DECISIONS.md`](docs/DECISIONS.md): decision trail
- [`spikes/event-core`](spikes/event-core): S0, CEL fast path + subscription routing (`bun test`)
