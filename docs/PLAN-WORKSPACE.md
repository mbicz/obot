# Workspace manifest plan

## Goal

A workspace is the product, not a chat page. One **primary agent** owns the
conversation with the owner and can configure the workspace from that
conversation. A set of **siblings** do the work; a sibling can own **children**.
Each bot declares the skills and plugins injected into its sessions and the event
sources it listens to. An event can be handled by the orchestrator or directly by
a sub-agent. Events enter through standard protocols (MCP push, webhooks,
CloudEvents), not only a private REST call.

## Status (2026-11-21)

- **Phase 0 — eval baseline.** Landed. `app/eval/report.md` records DeepSeek V4.1
  Flash passing all four scenarios; GLM 5.3 Flash and Qwen 3.8 Flash Next are
  unavailable because the inference host is reserved by the DeepSeek lane.
- **Phase 1 — manifest model and API.** Landed. Migration v8; `Agent.parent`,
  `skills`, `plugins`; `AgentSubscription.handler`; `GET/PUT
  /v1/agents/{id}/manifest`; `POST /v1/agents/{id}:child`; orchestrator-handled
  subscriptions create a coordinator task.
- **Phase 3 — workspace UX.** Landed in part. Home renders the primary/sibling/
  child tree; Bots edits the manifest (parent, skills, plugins) and creates
  children. The Work/Config tab consolidation is still open.
- **Phase 2 — event protocol API.** Next: MCP `/mcp`, CloudEvents, webhook
  signatures.
- **Phase 4 — eval extension.** Next: `configure-from-room` and `child-agent`
  scenarios.

## Current behaviour

- `Agent` has a soul, subscriptions, and room config, but no parent, skills,
  plugins, or source bindings (`contract/config.ts`).
- Intake always starts the subscribed agent (`app/server/ambient.ts`); there is no
  orchestrator-handled path.
- `POST /v1/events` is the only push surface; there is no MCP server.
- Studio has Home, Room, Bots, Needs you, Tasks, Schedules and Settings, with no
  workspace tree and no manifest editor.
- Eval baseline (`app/eval/report.md`): DeepSeek V4.1 Flash passes subscription
  intake, mention routing, coordinator default and spawn-on-request. GLM 5.3 Flash
  and Qwen 3.8 Flash Next are unavailable because the inference host is reserved
  by the DeepSeek lane; that is an infrastructure finding, not a model result.

## Target data shape

```ts
Agent {
  parent?: AgentId          // null = primary or sibling; set = child
  skills: SkillId[]         // injected skill bundles
  plugins: PluginRef[]      // MCP servers / tools injected into sessions
  subscriptions: AgentSubscription[] // each carries handler: "self" | "orchestrator"
}
```

`AgentManifest` is the protocol object:

```ts
{
  agent: AgentId
  parent?: AgentId
  skills: SkillId[]
  plugins: PluginRef[]
  eventSources: Array<{ source: SourceId; handler: "self" | "orchestrator" }>
}
```

The workspace coordinator is the primary agent. Siblings are agents with no
parent that are not the coordinator. Children are agents whose `parent` is set.
The tree is derived, never stored twice.

## Phases

### Phase 1 — Manifest model and API (landed)

- Contract: `PluginId`, `PluginRef`, `Agent.parent`, `Agent.skills`,
  `Agent.plugins`, `AgentSubscription.handler`, `AgentManifest`.
- Migration v8: `parent`, `skills`, `plugins` on `agents`.
- Ledger: read/write the manifest; create a child with a parent; validate that a
  child cannot parent itself, cross workspaces, or form a cycle.
- API: `GET/PUT /v1/agents/{id}/manifest`, `POST /v1/agents/{id}:child`.
- Ambient: `handler: "self"` keeps today's direct run; `handler: "orchestrator"`
  creates a coordinator task for the event. The coordinator run can report a
  disposition; it cannot yet spawn work from a disposition (documented gap).
- Verify: 34 app tests pass, including manifest round-trip, hierarchy/cycle
  rejection, and both handlers; app e2e 34 checks and studio e2e 29 checks pass.

### Phase 2 — Event protocol API

- MCP server at `/mcp` (JSON-RPC) with `emit_event`, `list_sources`, `get_agent`.
  The event tool validates a CloudEvents-shaped payload and calls the same
  `AmbientLoop.intake` path as `POST /v1/events`.
- CloudEvents 1.0 ingestion at `POST /v1/events` (`ce-specversion`, `ce-type`,
  `ce-source`, `ce-id`, `ce-subject`, `data`).
- Standard-webhooks signature verification for source webhooks.
- Verify: an MCP client test pushes an event and observes a subscribed task; a
  CloudEvents POST does the same; a bad signature is rejected.

### Phase 3 — Workspace UX (landed in part)

- Replace the busy Home/Room/Bots split with one **Workspace** view:
  - primary agent header with a direct composer;
  - a tree of siblings and their children, each with status, subscriptions and
    injected capabilities;
  - a manifest editor for the selected bot (skills, plugins, sources, handler);
  - Needs you and recent results in a narrow side column.
- Work (tasks/feed/needs-you) and Config (skills, sources, schedules, settings)
  are secondary tabs, not top-level destinations.
- Landed: the tree, manifest editor (parent/skills/plugins), child creation and
  primary-agent turn. The Work/Config tab consolidation remains open.
- Verify: Studio e2e renders the tree, edits a manifest, creates a child, and
  sends a primary-agent turn; screenshots at 1280×900 and 720×900 were inspected.

### Phase 4 — Eval extension

- Add a `configure-from-room` scenario: the owner asks the primary agent to add a
  subscription or attach a skill; assert the manifest changed.
- Add a `child-agent` scenario: a sibling creates a child; assert the tree.
- Re-run `bun run --cwd app eval` and record the model matrix.

## Constraints

- The ledger stays truth; the manifest is durable configuration, not a prompt.
- A subscription never authorizes; source allowlists still decide.
- No OpenBot API or generated client. Studio borrows the visual language only.
- OAuth remains a later seam; the optional bearer check stays.
- Every phase ends with its own check; a failure that also happens on trunk is
  recorded against trunk, not hidden.

## Baseline command

```sh
bun run --cwd app eval
```

Outputs `app/eval/report.md` and `app/eval/report.json`.
