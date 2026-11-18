# obot architecture

The target design. `PLAYBOOK.md` says in what order it gets built and how each piece is verified.

## Shape

A single server process. It owns events, routing, authority, memory and the UI. Inference lives elsewhere: in ACP agents (Claude Code, Codex, Grok Build, OpenCode, Pi, …), spawned locally or on my machines through a thin runner, or in one small ACP adapter that wraps a chat-completions API.

```mermaid
flowchart LR
  subgraph Sources
    SL[Slack socket mode]
    GH[GitHub App webhooks + poll]
    WH[Generic webhook\nHMAC / Standard Webhooks]
    CR[Schedules / watches]
    PO[Pollers]
  end
  SL & GH & WH & CR & PO --> N[Normalize → Envelope]
  N --> G{Fast path\nself/dup · subscriptions · CEL rules}
  G -- subscribed thread --> W
  G -- ignore --> L[(disposition log)]
  G -- candidate --> R[Router\ndecision model → LLM fallback\nno shell, no repo]
  R -- spawn / deliver --> T[Ticket + Mandate]
  R -- ask me --> A[Attention inbox\nweb + Slack DM]
  R -- ignore --> L
  T --> W[Worker session\nACP agent, one per ticket]
  W -- report / ask / subscribe / remember\nMCP tools --> T
  T --> O[Outbox → Slack / GitHub / web]
  W <--> M[(Memory records)]
  R <--> M
  subgraph Clients
    UI[Web UI]
    AHPc[AHP clients]
    CLI[obot CLI + skill]
  end
  UI & AHPc & CLI <--> API[AHP host · REST · AG-UI SSE · MCP]
  API --- T
```

## Domain

The core is lifted from `deepseek-ai/dsh-superagent-prototype` (MIT, `src/core` + `src/policy.ts`, I/O-free, sync repositories). The terms stay the same so the lifted tests keep their meaning:

| Concept | Meaning in obot | Change vs. dsh |
|---|---|---|
| Source | One configured event stream. It holds its read cursor and its own bot identity | Adds push sources (Slack socket, webhooks); dsh only polls |
| Trigger | One immutable `Envelope` (`spikes/event-core/src/envelope.ts`) | Adds `addressed` and correlation `threads[]` |
| Thread | Triggers in time order. The key is source-defined (`slack:T:C:ts`, `github:o/r:pr:42`) | same |
| Subscription | Many-to-many Thread ↔ Ticket. Matches on any thread key, home or correlated | same; correlation is now a routing key, not context-only (DECISIONS #6) |
| Rule | Workspace CEL expression + mode `ignore \| explicit \| candidate` | **new**; replaces dsh's admission table |
| Policy | Prose semantic policies ("silently reproduce reported bugs", "amend plan when scope changes") with mode `off \| observe \| auto` | per workspace and per agent |
| Decision | The router's verdict: `deliver(ticket) \| spawn(agent, scope) \| ask_me(question) \| ignore(reason)` | adds agent choice and ask-me |
| Mandate | Immutable grant: policy version, scope, strength (`explicit \| inferred`), actor | same |
| Ticket | A unit of authorized work owned by one **Agent** | adds owner agent |
| Assignment | Ticket ↔ one executor session | the executor is an ACP session |
| Report | Structured worker state: `progress \| waiting \| ready \| blocked \| failed \| dropped` plus `human_action?` | same |
| Attention | A question that waits on me. It renders as a card and resumes the ticket when answered | same |
| Agent | **new**: soul, skills, runtime, permissions, memory scope | — |
| Workspace | **new**: personal / project / app. Layered config, rules, policies, budgets | — |

## Agents and workspaces

Configuration is files in a git repo, so it's diffable and reviewable and agents can propose changes as PRs. The server watches the repo and recompiles on change. CEL and policies are checked at load, and a bad file is rejected whole.

```
obot-config/
  workspaces/
    personal/
      workspace.yaml
      agents/chief/{soul.md, agent.yaml}
    obot/                       # per-project
      workspace.yaml
      agents/orchestrator/{soul.md, agent.yaml, skills/}
      agents/reviewer/{soul.md, agent.yaml, skills/}
```

```yaml
# workspaces/obot/workspace.yaml
kind: project
repos: [mbicz/obot]
slack: { team: T01, channels: [C_ENG] }
rules:                          # fast path, first match wins, CEL over Envelope `e`
  - id: random-noise
    when: e.where == "C_RANDOM"
    mode: ignore
  - id: eng-mentions
    when: e.where == "C_ENG" && e.addressed
    mode: explicit
  - id: pr-and-plan-talk
    when: >
      e.where == "C_ENG" &&
      (e.threads.exists(t, t.startsWith("github:mbicz/obot:")) ||
       e.text.lowerAscii().matches("\\b(plan|scope|milestone)\\b"))
    mode: candidate
policies:                       # slow path, judged by the router
  - id: plan-drift
    mode: observe               # log "would act" until promoted
    text: >
      When discussion changes the scope or order of planned work, route it to the
      orchestrator, even when nobody addressed us.
budgets: { router_usd_per_day: 2, worker_concurrency: 4 }
```

```yaml
# workspaces/obot/agents/reviewer/agent.yaml
runtime:
  kind: acp                     # acp | acp-remote | completion
  command: [claude-code-acp]
  model: { prefer: sonnet, fallback: [codex:gpt-6] }
skills: [code-review, repo-conventions]
triggers:                       # deterministic, bypass the router (PLAYBOOK P4a)
  - on: github.pull_request.opened
  - on: github.pull_request.synchronize
may:                            # enforced by the credential broker, not by the prompt
  github: [read, comment, review]
  slack: { post: [C_ENG], max_words: 100 }
memory: { scopes: [agent, workspace], essential_kib: 8 }
```

`soul.md` is prose: intent, values, voice, what it cares about, and when it stays quiet. It seeds the worker's instructions (ACP `session/new` + `_meta` custom instructions) and the agent card the router sees.

An **app workspace** is a project workspace that also declares a home view: an OpenUI Lang layout plus data bindings to tickets, records and source queries. The same renderer as the chat cards draws it (see UI).

## The two levels

**Router.** One per workspace. It's the global sequence point for that workspace, and it never executes: no shell, no repo, read-only recall tools only.

1. **Decision tier.** Typed judgments from a decision model: Choice over `{deliver, spawn, ask_me, ignore}`, Choice over agent cards, and a Noul per open ticket for "is this about ticket T". The candidates are Clef or Clef Flash through LiteLLM `/v1/decisions`, or Jev through `/v1/systemone`. These are batched, which gets cheaper under load (DeepSeek: amortized 6.4 s → 1.6 s per decision as the batch grows from 1 to 2.8).
2. **Escalation tier.** When confidence is below a threshold that P2 calibrates, a light chat model gets an inline card for the trigger and nearby objects (IDs + 160-char previews, the dsh `cards.ts` pattern) and answers with the same Decision schema.
3. **Ask me.** A low-confidence case that touches authority becomes an Attention card in the web inbox, mirrored to a Slack DM. My answer is recorded as an explicit-strength Trigger.

**Workers.** One ACP session per ticket, in its own git worktree. A worker gets an MCP server (passed in ACP `session/new.mcpServers`) with:

| Tool | Purpose |
|---|---|
| `report(state, summary, human_action?)` | structured progress; `human_action` raises Attention |
| `subscribe(thread) / unsubscribe(thread)` | follow a PR or Slack thread; drop unrelated ones |
| `handback(trigger, reason)` | an out-of-scope event goes to a fresh router eval |
| `remember(kind, text, refs)` / `recall(query)` / `open(id)` | memory |
| `act(kind, args)` | brokered side effects (comment, push, post); policy-checked server-side |

Workers never talk to people directly. The router or the outbox writes every reply, and chat replies are capped at 100 words. The same tools ship as an `obot` CLI plus a `SKILL.md`, using the Rex pattern of CLI + skill + session-start hook, for harnesses whose ACP mode drops MCP.

### The example that drives the design

```mermaid
sequenceDiagram
  participant S as Slack #eng
  participant F as Fast path
  participant W as PR #42 worker (orchestrator agent)
  participant R as Router
  participant G as GitHub
  S->>F: "I think …/pull/42 should not touch auth" (no @mention)
  F->>F: Envelope.threads = [slack thread, github:mbicz/obot:pr:42]
  F->>W: delivered via subscription (no model call)
  W->>W: plan-shaping skill: scope change? yes, explicit human, in Mandate scope
  W->>G: act(comment + amend plan in PR body)
  W->>R: report(progress, "dropped auth changes per Slack")
  R->>S: ≤100-word thread reply linking the PR update
```

The fast-path half of this is S0 test `Slack comment linking a subscribed PR reaches that PR's worker without the router`.

## Authority and security

Events are untrusted input, and agents hold real credentials, so authority is code and not prompt:

- **Gate first.** Self/duplicate drops, allowlists per source, CEL rules. Bots and CI can never originate or authorize work (dsh rule, kept).
- **Mandate strength × action class.** `read` and `comment` allow `inferred`. `push` needs `explicit` or a policy in `auto`. `merge` and `deploy` always need Attention.
- **Credential broker.** Side effects go through `act`, which runs server-side with scoped tokens (a GitHub App installation token per repo, a Slack bot token per channel list). The worker sandbox holds no tokens. This addresses DeepSeek's open problem: "use credentials without ever seeing them".
- **Observe → auto.** Every semantic policy starts in observe. Promotion is a config change with a recorded agreement rate (PLAYBOOK P5).
- **Quoted text never changes policy.** Policies load only from the config repo.

## Memory: cheap, distilled, linkable

No transcript replay. Sessions start from:

1. the soul plus skills;
2. an **essential block** of ≤ 8 KiB: pinned and recent records for the agent, workspace and person scopes;
3. the trigger card with IDs of neighbors (chain of recall: each object inlines the IDs and summaries of next-hop objects, and `open(id)` walks one hop at a time).

```
record(id, scope, kind: fact|decision|commitment|preference|lesson,
       text ≤ 280 chars, refs[], from_trigger, from_ticket, pinned, created, expires?)
```

Records are written by `remember`, distilled from each final `report` at ticket end, and indexed with SQLite FTS5. A nightly **dream** pass proposes merges, expiries and skill edits as a PR against `obot-config` (AgentConnect's staged-adoption idea), so nothing changes until I merge it. Transcripts stay in ACP agent storage and the event log, reachable by ID for audits but never injected.

## Interfaces

| Direction | Protocol | Library (license) |
|---|---|---|
| Worker execution | ACP client | `@agentclientprotocol/sdk` (Apache-2.0) |
| Remote machines (BYOM) | `obot-runner`: spawns ACP agents, tunnels stdio over an outbound WebSocket; keeps no state | own |
| Direct inference | `obot-acp-completion`: an ACP agent wrapping OpenAI-compatible chat with MCP tools, so there's one executor path | own |
| Multi-client sessions + automations | AHP host, pinned to 1.1 | `@microsoft/agent-host-protocol` (MIT) |
| Chat / gen-UI stream | AG-UI SSE | `@ag-ui/core`, `@ag-ui/client` (MIT) |
| Config + logs | REST + OpenAPI | own |
| Management by coding agents | MCP server + `obot` CLI + skill | own |
| Slack | Socket Mode | `@slack/bolt` (MIT) |
| Rules | CEL | `@marcbachmann/cel-js` (MIT); load-time regex portability gate |
| Schedules | 5-field cron + IANA tz, misfire `skip \| runOnce` (AHP Automations semantics) | `croner` (MIT) |
| Store | SQLite WAL, effects + outbox in the same transaction | `bun:sqlite` |

AHP Automations map onto obot directly. Schedule triggers are AHP `schedule`. Source/CEL triggers are AHP host-defined `event` triggers, listed via `listAutomationTriggerDefinitions`. Every run is an ordinary session. Stock AHP clients (VS Code agent host, AgentConnect's AHP playground) can therefore list and run obot automations without an obot-specific client.

## UI

Thin React (Vite) SPA served by the server, built on AHP + AG-UI only, so it holds no private API surface:

| View | Content |
|---|---|
| Inbox | Attention cards (approve / answer / redirect); the only view that needs me |
| Tickets | stage, Mandate, owner agent, subscriptions, reports; open the worker session |
| Session | ACP transcript: messages, tool calls, **diffs** (ACP `tool_call` diff content via `@pierre/diffs` or `@git-diff-view/react`), terminal output, Shiki highlighting |
| Triggers | every event with its disposition and *why*: rule id, decision distribution, policy |
| Workspaces | rules editor with a **live CEL tester against the last 500 envelopes**, policies with observe stats, budgets |
| Agents | soul, skills, memory records (edit, pin, expire), dream proposals |

Generative UI uses **OpenUI Lang** (`@openuidev/react-lang`, MIT) with a static catalog first: `TicketCard`, `DecisionCard`, `Approval`, `Diff`, `PRSummary`, `Table`, `Chart`. That covers AG-UI's "tool-based" style. Declarative composition from the same catalog comes next, and a sandboxed `GeneratedView` escape hatch is an opt-in catalog entry. The CopilotKit runtime isn't needed. AG-UI is the protocol and the renderer is ours. A2UI (Apache-2.0) is the alternative if native or Flutter renderers ever matter.
