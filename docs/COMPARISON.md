# How obot stacks up

Checked **2026-11-30** against each product's public documentation. A cell is
`✅` only when their docs show it, `◐` when it exists but differs in scope,
`—` when their public docs do not describe it, and `?` when we could not
verify it. No vendor's marketing page is treated as proof, by the same rule
this repo applies to itself ([`CONSTITUTION.md`](CONSTITUTION.md)).

The short version: **obot is narrower and deeper.** It loses on breadth, media,
voice and enterprise identity, and wins on the durable middle of delegated
work: a ledger that remembers, wakes only when a subscription says so, runs
that are leased and fenced, and every finished run ending in one typed
disposition with a recording to watch.

## The matrix

| | obot | Open WebUI | OpenAI dots | Grok (Bot / Build) | Claude Code |
|---|---|---|---|---|---|
| **Shape** | project rooms with a bot team | chat platform for any model | one always-on personal agent | chat, proactive bots, coding agents | terminal/IDE coding agent |
| **Multi-bot conversation** | ✅ rooms, DM asks, lead routing, `@handle` | ✅ channels, `@model` tags | ◐ one dot, background sub-work | ✅ bots work together in Slack/Teams | ◐ subagents inside one task |
| **Memory** | ✅ inferred from ordinary language, pinned, cited, versioned | ✅ cross-chat memory | ✅ starts from ChatGPT memory, learns | ✅ saves preferences to memory | ◐ `CLAUDE.md`, session context |
| **Proactive / ambient** | ✅ subscriptions, cron, task checks, push/poll plugins | ◐ scheduled prompts ("automations") | ✅ always-on, proactive research, own cloud computer | ✅ bots notice work and offer to take it | — |
| **Durable tasks** | ✅ ledger-backed, leased, fenced, survives restart | ◐ task lists inside a chat | ✅ tasks continue between conversations | ✅ cloud agents and automations | ◐ todos in a session |
| **Typed disposition per run** | ✅ one of a fixed set, stored | — | ◐ reports back in prose | ◐ hands work back for approval | ◐ final message |
| **Owner approval gate** | ✅ completion contract waits for the owner | ◐ tool approval prompts | ✅ action review and approvals | ✅ hands work back for approval | ✅ permission prompts |
| **Provenance** | ✅ every state change is an entry; memories cite entries | ◐ citations for web/RAG | ◐ Activity view | ◐ activity in chat | ◐ transcript |
| **Self-hosted, one process** | ✅ one Bun process, one SQLite file, MIT | ✅ Docker/K8s, Python, Redis for scale | — cloud only | — cloud only | ◐ runs locally, model remote |
| **Model choice** | ✅ LiteLLM/local/small-model routing | ✅ any OpenAI-compatible, Ollama | — OpenAI models | ◐ Grok models, third-party in Build | ◐ Anthropic models |
| **Auth for orgs** | ✅ OIDC sessions, orgs, roles, invitations | ✅ OIDC/LDAP/SCIM, RBAC, MFA | ✅ enterprise workspace controls | ✅ enterprise controls | ◐ per-user login |
| **Extensibility** | ✅ plugins, MCP client + server, ACP runtime | ✅ Python tools, MCP, OpenAPI, skills | ✅ ~4,000 app plugins | ✅ connectors, API | ✅ MCP, hooks, skills |
| **Native mobile** | ◐ plan + pairing/relay shipped, client blocked on signing | ◐ responsive web/PWA | ✅ iOS/Android via ChatGPT | ✅ iOS/Android | ◐ desktop/CLI |
| **Ops footprint** | ✅ one binary, one file, no Redis | ◐ Python + Postgres/Redis for scale | — hosted | — hosted | ✅ local |
| **Recorded proof of UX** | ✅ 6 flows, 3 videos, 24 screenshots, hash-bound | — | — | — | — |

## Where each one is genuinely better

### Open WebUI

The widest self-hosted chat platform in the space. Multi-model side-by-side,
13 vector stores, hybrid RAG with reranking, eight extraction engines, voice and
video calls, image and video generation, Python tools, MCP and OpenAPI servers,
notes, channels with `@model` tags, scheduled prompts, RBAC with OIDC/LDAP/SCIM
and MFA, and horizontal scaling with Redis. If the job is "give a company one
private ChatGPT with its documents", Open WebUI is the answer and obot is not.

obot's difference is what happens *after* the chat: a task is a durable row, a
run is leased and fenced, an event wakes a named subscriber before a model call,
and a finished run carries one disposition rather than a paragraph. Open WebUI's
task lists and automations live inside conversations; they are not a work
ledger.

### OpenAI dots

The closest product to obot's ambient story, and the one to study. A dot has its
own cloud computer and browser, works between conversations, decides when to
wake, asks for approval before consequential actions, reports through an
Activity view, and is reachable from ChatGPT, Slack and Teams. It starts with
ChatGPT memory and learns preferences. That is a better always-on experience
than obot ships today, and it runs on frontier models we cannot match.

The trade is control. A dot is cloud-only, OpenAI-model-only, and its ledger is
theirs. obot runs on your machine, on your provider, keeps the ledger in SQLite,
and lets an event from your own GitHub or Slack instance decide who wakes. If
the buyer's constraint is "the work record never leaves our infrastructure",
dots cannot enter the room.

### Grok (Bot and Build)

Grok Bot is a proactive teammate that signs into your tools, works in Slack,
Teams and meetings, collaborates with other bots, and hands work back for
approval. Grok Build plans, writes and reviews code across repositories, with
cloud agents and automations. Voice and office-document editing are far beyond
anything here. The consumer surface is enormous and the model is frontier.

obot's edge is the same as against dots: self-hosted, provider-neutral, an open
protocol (MCP/ACP/AHP), and a ledger an operator can query and export. Grok's
proactivity is a product behaviour; obot's is a subscription row an admin can
inspect, pause and prove.

### Claude Code

The strongest coding harness, and the one obot should imitate on verification
discipline: hooks, subagents, explicit permissions, skills, MCP. It is
session-scoped by design: no room for a team, no cron, no event intake, no
durable task that outlives the terminal. obot uses an ACP runtime for coding
work, so a Claude-style agent can be the worker inside a durable task rather
than the product.

## Where obot actually wins

1. **The durable middle.** Most agent products are strong at starting work and
   weak at remembering what was promised. obot's ledger, leases, fences,
   watchdog, typed dispositions, budgets and completion contracts are the part
   that makes delegation safe to repeat.
2. **Memory with a paper trail.** Facts are inferred from ordinary language,
   pinned by the owner, cited to ledger entries, versioned, and never dropped by
   the dream cycle. Competitors have memory; fewer have provenance.
3. **Ambient routing before inference.** A GitHub, Slack, Linear, Gmail,
   webhook or cron event is normalized into one envelope and matched against
   subscriptions. A non-match does not call a model. That is a cost and
   predictability property, not only a feature.
4. **Self-hosted with a real org model.** OIDC sessions, organizations, roles,
   invitations and per-operation scopes, in one process with one SQLite file.
5. **Open boundaries.** Management REST, AHP session protocol, MCP in both
   directions, CloudEvents, ACP downstream. No proprietary client is required to
   use it.
6. **Recorded proof.** The thing this document is paired with: every visible
   gate has a browser recording bound to the source that produced it.

## Where obot loses, plainly

- **Breadth.** No RAG stack, no vector database lineup, no image/video/voice,
  no document editing, no web search with citations.
- **Enterprise identity.** No LDAP, SCIM, MFA or per-resource ACLs; OIDC, four
  roles and invitations are the floor, not the ceiling.
- **Scale.** One process is a feature for a team and a wall for a company.
  No horizontal replicas, no Redis coordination.
- **Mobile.** Pairing, sealed transport and a relay exist; the iOS and Android
  clients do not, because signing credentials are not in this repo.
- **Model quality.** obot is a control plane. It is exactly as good as the model
  you point it at, and it ships no model.
- **Polish.** Open WebUI and dots have had years of design and telemetry-driven
  iteration. obot's UI is quiet and consistent, not delightful.

## What to copy next

1. **A cloud computer per run** (dots, Open WebUI Terminal). obot has an ACP
   worker, not a persistent machine. This is the largest capability gap.
2. **Action review before irreversible tools** (dots, Grok Bot). obot has
   approval gates for tasks; it should gate individual tool calls by policy.
3. **A first-class sign-in screen.** Gate 72 ships the API; the Studio has no
   OIDC page. That is a real gap the proof discipline will keep visible.
4. **SCIM/LDAP and MFA** if a company with an IT department is the buyer.
5. **A public benchmark of delegated work**, not chat quality: how many tasks
   survive a restart, how many finish with a disposition, how often the owner is
   interrupted. obot's own stories and eval matrix are the seed.

## Sources

- Open WebUI features — <https://docs.openwebui.com/features/> (2026-11-30)
- OpenAI dots — <https://openai.com/index/introducing-dots/> (2026-09-29,
  updated 2026-11-03) and <https://learn.chatgpt.com/docs/dots>
- Grok product surface — <https://x.ai/grok> (2026-11-30)
- Dot (getdot.ai), a data-analytics agent with the same name —
  <https://www.getdot.ai/changelog/2026-10-01-fewer-credits> (2026-10-06)
- Claude Code — <https://docs.claude.com/en/docs/claude-code/overview>

Product claims change weekly. Re-check the links before repeating any row as
fact, and mark what you did not verify.
