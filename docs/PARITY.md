# Grok Bot and OpenBot parity

Measured 2026-11-25. Grok Bot is a cloud-computer teammate product. OpenBot is a
self-hostable bot platform with an organization-scoped API. obot's bet is
different: one durable ledger, inferred memory, and ambient work on the owner's
machine. This page maps what we have, what we can port, and what is a different
product.

## Grok Bot feature map

| Grok Bot capability | obot today | Gap / next |
|---|---|---|
| Chat-first teammate on desktop and mobile | Desktop (Electron) + Studio room; REST/AHP | Mobile client; push notifications |
| Always-on cloud computer (browser, terminal, apps) | Local ACP/CLI/completion runtimes; leased runs | Cloud runner + browser automation; this is a separate compute product |
| Persistent memory, preferences, "what do you remember?" | Ledger notes, graph, dream cycle, citations, recall | Memory import from another assistant; conflict resolution UI; retrieval eval |
| Skills learned from one demonstration | Skill bundles on disk or git; injected into prompts | Record-a-task and auto-author a bundle; skill editor and commit view |
| Routines and triggers | Cron schedules, checks, CEL event triggers, webhooks; "every 5 minutes do X" from the prompt | App-event connectors beyond GitHub/Slack/Linear |
| Multi-bot teams, handoffs, group chat | Rooms, agents, spawn/handoff control blocks, per-room queues | Slack/Teams multiplayer; shared team bots |
| Connectors: Gmail, Calendar, Drive, Notion, Granola, Teams | GitHub, Slack, Linear; Gmail via a command poller | Calendar/Drive/Notion/Teams adapters |
| Meeting participation (Meet/Zoom/Teams) | — | Not planned in the ledger core |
| Voice calls and voice notes | — | Not planned |
| Approvals and question cards | Attention + approval cards; loop budget asks the owner | Multi-question cards; auto-review rules |
| Proactive initiative | Engagement tasks + check triggers | Project monitoring; deadline detection |
| Pages, docs, decks, video, shopping | Markdown cards; A2UI surfaces | Page builder, media generation |
| Shared connectors and team learning review | — | Team RBAC and learning approval |
| Enterprise RBAC, SSO, audit, network policy | Optional bearer; token ops partial | Organization model, roles, SSO, audit log |
| MCP servers, plugins, marketplace | MCP JSON-RPC server; ACP downstream | Plugin marketplace and per-team allowlists |
| Pinned library | — | Pinned files/pages/links |

**What we can port next, in order**

1. **Chat streaming** (AHP token deltas) and **Activity causality** — the two
   visible trust gaps in the current room.
2. **Task truth** — completion contracts, brief, children and diffs in the
   inspector.
3. **Skill authoring** — record a manual run, propose a bundle, show the git
   commit, refresh from the repo.
4. **Connectors** — Calendar, Drive, Notion and a Slack/Teams channel with link
   codes, on the same envelope and subscription model.
5. **Proactive monitoring** — let a routine watch a source and open a task when
   its condition changes, not only on a cron slot.

**What we should not port**

A cloud desktop, meetings, voice, video and shopping are a different compute and
media product. obot should stay the durable control plane and let ACP/CLI/MCP
runtimes supply execution.

## OpenBot API parity

OpenBot's API is organization-scoped and centered on Bots, Chats, Channels and
AG-UI endpoints. obot's `/v1` is workspace-scoped and centered on the ledger.
The table compares domains, not route counts.

| OpenBot domain | obot equivalent | Status |
|---|---|---|
| Auth: email sign-in, session, tokens | Owner bearer tokens; optional auth | Partial: no email sign-in, no sessions, token management incomplete |
| Organizations, members, invitations, roles, settings | Workspaces + agents; no org membership | Absent |
| Audit logs | Ledger entries + event outbox | Partial: no org audit view |
| Model providers, models, prices, OAuth | `OBOT_PROVIDER` config; LiteLLM/ACP/CLI/local | Partial: no provider management API or per-model pricing |
| Bots (v2): name, role, visibility, AG-UI endpoint, harness, skills | Agents, roles, manifests, skills, ACP/CLI runtimes | Partial: no AG-UI endpoint bots, no public/private visibility |
| Chats, streams, results | Rooms, chat, AHP; REST history | Partial: no token streaming, no AG-UI result stream |
| Requests and delegations | Attention, tasks, child tasks | Partial: no delegation cancel surface |
| Channels: Slack, Lark, Telegram, custom; link codes; signed webhooks | Sources: GitHub, Slack socket, Linear, Gmail poller, generic webhook | Partial: no Teams/Lark/Telegram, no account-link codes |
| Apps, connections, App Index | MCP tools; A2UI surfaces | Absent |
| Billing and credits | Usage aggregation | Absent |
| Platform admin | — | Absent |

**Parity work that pays for itself**

1. **Token and auth hardening** — finish `/v1/tokens`, add session/email sign-in
   only if a hosted deployment needs it. Local self-host can stay bearer-only.
2. **Channel protocol** — implement one signed channel adapter with a link code
   (Slack first), reusing `Source`, `Envelope` and subscriptions. This closes the
   biggest OpenBot gap without a new runtime.
3. **AG-UI bot endpoint** — a bot whose `endpoint` is an AG-UI server. This maps
   cleanly onto our runtime registry and makes external agents first-class.
4. **Model provider management** — read/write providers, models and prices behind
   `/v1`, with config as the source of truth.
5. **Organization layer** — only when selling to teams: members, roles, audit,
   per-workspace tokens. Do not fake multi-tenant before it is needed.

**Not worth porting now**

Billing, App Index and platform administration are marketplace concerns. They
add surface without proving the ledger's value.

## Immediate implementation queue

| Priority | Item | Status |
|---|---|---|
| P0 | Ask sessions: a fresh DM with one agent, ChatGPT-style title | done (`new-ask`, `chat-service` DM routing) |
| P0 | Live token deltas for a room, attributed per speaker | done (`ChatStreamHub`, `/v1/rooms/{id}/stream`, `Chat.tsx`) |
| P0 | Task inspector: contracts, brief, children | done (`Tasks.tsx`, `/v1/tasks/{id}/brief`) |
| P0 | Activity shows the wake cause: source, subscription, trigger, decision | done (`cause.ts`, `Feed.tsx`) |
| P1 | Image input: composer attachment, provider content parts, chat rendering | done (`/v1/attachments`, `providers.ts`, `Chat.tsx`) |
| P1 | Skill authoring + git commit view + refresh button | done (`/v1/skills`, `Skills.tsx`) |
| P1 | Generic source plugins: poll, push and channel; no integration kinds in core | done (`plugin.ts`, `plugins/`, `channels.ts`) |
| P1 | Slack example channel plugin with generic link codes | done (`plugins/slack.ts`, `/v1/channels`) |
| P1 | Remote hosting: LAN/DNS/overlay, saved server profiles, token guard | done (`docs/DEPLOYMENT.md`, `/v1/pairings`) |
| P1 | Native pairing: QR + X25519/AES-GCM handshake, device revocation | done (`pairing.ts`); sealed transport next |
| P1 | Voice experiments: realtime barge-in, local stack | queued in `docs/VOICE-EXPERIMENTS.md` |
| P2 | AG-UI endpoint bots | next (`runtime.ts`) |
| P2 | Organization, roles, audit | next (ledger + `/v1`) |
| P3 | Cloud runner, meetings, pages, video, billing | separate products |

## Sources

- Grok Bot product, docs and changelog: `x.ai/bot`, `docs.x.ai/grok-bot`,
  `x.ai/changelog/bot`.
- OpenBot API reference and OpenAPI: `docs.openbot.build/api`,
  `openbot.ai/api/docs`, `github.com/CopilotKit/OpenBot`.
