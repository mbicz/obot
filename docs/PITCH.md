# obot — the room where agents remember the work

## One line

obot is a self-hosted control plane for a team of ambient agents: one durable
ledger, memory inferred from ordinary language, wakes on events and schedules,
and tasks that survive every session.

## The problem

Coding agents are capable for one session and forget everything after it. The
owner becomes the scheduler and the memory: re-explain the deploy target, paste
the same context, chase the same approval. Existing agent products either hide
state in a proprietary service or reduce memory to a context-window trick.

## The product

- **A room, not a dashboard.** Project rooms and DMs with a live roster. A bot
  joins only when added; the lead answers unless someone is mentioned.
- **Memory is inferred.** “remember”, “always”, “never”, “from now on”,
  preferences and frustration become pinned, cited notes. No memory buttons.
- **Dreaming is background.** A periodic cycle consolidates notes, cites ledger
  entries, and never drops what the owner pinned.
- **Ambient wakes.** GitHub, Slack, Linear, webhooks, CloudEvents, MCP and cron
  normalize into one envelope; subscriptions decide who wakes before a model
  call.
- **Durable work.** Tasks survive restarts. Runs are leased and fenced. Every run
  ends with one typed disposition; loops stop at a budget and ask the owner.
- **Evidence, not claims.** A completion contract is verified by an owner answer
  or a task-scoped observation.
- **Open by construction.** Management REST `/v1`, AHP `/ahp`, MCP, CloudEvents,
  ACP downstream. SQLite on your machine. Bring any ACP runtime.

## Why now

ACP and MCP made agents portable; the missing layer is durable state and trust.
The model is no longer the bottleneck — the context window is. A ledger with
provenance, citations and a background dream cycle turns a stateless model into a
teammate that keeps its word.

## Why this is not a wrapper

The ledger is the truth, not a vector store. Memory has versions, citations,
pinned owner facts and a digest precondition. Authority is written and every side
effect is brokered. The UI is a projection; the protocol boundary is open. A
competitor can copy a prompt; copying the durable semantics takes the same work.

## Demo

[`DEMO.md`](DEMO.md) is a five-minute script: seed a team, say “always use
staging”, watch a GitHub PR wake an engineer, answer the launch gate, export the
workspace with a checksum.

## Status

- 106 of 144 `/v1` operations wired, plus `/mcp` and `/ahp`.
- 120 app tests / 7,346 assertions, 119 app e2e checks, 152 Studio e2e checks.
- DeepSeek eval: 6/6 model-behaviour scenarios.
- One process, one SQLite file, Docker Compose, owner bearer tokens, MIT.
- Memory, rooms, ambient intake, durable tasks, approvals and export/import are
  implemented; templates, policies, skills, budgets and outbound webhook delivery
  are next.

## Ask

Design partners with a real team of agents and a real approval problem. We will
run the room with you, keep the ledger on your machine, and measure whether the
team stops re-explaining itself.
