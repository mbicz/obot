# obot

Ambient agents. Each has its own intent, skills, cheap memory and written authority. They consume events (Slack, GitHub, schedules, webhooks with CEL rules), route through a light decision-model router, and hand work to coding agents run by [Paseo](https://paseo.sh) daemons. I talk to the agents in one conversation and feed. Sessions stay hidden as Paseo background agents until I open one from a card, on desktop, web or phone.

Status: **design + spikes**. No product code yet.

- [`docs/PLAYBOOK.md`](docs/PLAYBOOK.md): definition of done, rigor, phased plan with gates
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): target design
- [`docs/RESEARCH.md`](docs/RESEARCH.md): prior art, licenses, client landscape
- [`docs/DECISIONS.md`](docs/DECISIONS.md): decision trail
- [`spikes/event-core`](spikes/event-core): S0, CEL fast path + subscription routing (`bun test`)
- [`spikes/paseo-hands`](spikes/paseo-hands): S1, Paseo as workers + hidden sessions (needs a running Paseo daemon)
