# Walkthroughs

End-to-end journeys that use only contract operations (`METHOD /v1/…`) and agent tools (`tool:name`). `bun contract/check.ts` verifies two things: every reference here exists, and every requirement that cites a walkthrough is exercised by an operation or tool tagged with it. Bodies are abbreviated; the shapes are in `contract/`.

## W1 · Ambient agent on a schedule, memory by reference

**Goal:** a "scout" agent checks the repo every weekday morning, says something only when it has something to say, and decides for itself when to look again.

1. `POST /v1/workspaces` `{kind:"project", name:"obot", repos:["mbicz/obot"], maxConcurrentRuns:6, router:{…}}`. The workspace's coordinator agent is created with it.
2. `PUT /v1/credentials/{id}` stores the scout's own GitHub token (kind `github-token`, `agent: agt_scout`). No other agent can use it (AUT-6).
3. `PUT /v1/roles/{id}` defines role `scout`:
   - recipe: notes(workspace, person) + observations(pr, ci) + entries(observation, decision);
   - session `continuity:"fresh-per-run"`;
   - tools `say`, `schedule_check`, `propose_memory`, `report`;
   - `may:{read:"inferred"}`.
4. `POST /v1/agents` `{name:"scout", soul:"Watches the repo; quiet unless something changed that matters.", roles:[role_scout], identities:[{system:"github", handle:"obot-scout", credential:"cred_scout"}]}`.
5. `PUT /v1/triggers/{id}` `{kind:"schedule", cron:"30 8 * * MON-FRI", tz:"Europe/Warsaw", misfire:"runOnce", overlap:"skip", action:{kind:"task", agent:"agt_scout", role:"role_scout", goal:"Morning repo check"}}`.
6. At 08:30 the firing creates a task. The run starts a **fresh session** from a brief that carries pinned notes `[conventions/testing v3]` and yesterday's observations by id, not by transcript.
7. The agent finds a flaky test, calls `tool:say` `{text:"test_limits flaked 3× since Friday on main", cards:[{kind:"ci",…}]}`, then `tool:report` `{disposition:{kind:"done", summary:"flake reported"}}`.
8. It also calls `tool:schedule_check` `{at:"…T14:00", reason:"see if the flake fix landed", wakeOn:["github:mbicz/obot:pr:57"]}`. It decides its own next wake (TRG-4).
9. The owner sees the item in `GET /v1/feed`, rendered from typed cards (HUM-1, HUM-7). On the 14:00 check nothing has changed, so `tool:report` `{disposition:{kind:"quiet", reason:"no change"}}` and nothing reaches the feed.

## W2 · Coder orchestrates feature delivery across coding sessions

**Goal:** one orchestrator task drives several isolated coding tasks to merged PRs.

1. `PUT /v1/roles/{id}` defines two roles:
   - `orchestrator`: recipe children + attention + checkpoint; tools `spawn_task`, `get_tasks`, `send_input`, `report`; `executes:false`.
   - `coder`: recipe notes + checkpoint + observations(branch, pr, ci) + entries; runtime prefer omp → opencode; `may:{push:"explicit", open_pr:"explicit", merge:"attention"}`.
2. `POST /v1/tasks` `{agent:"agt_obot", role:"role_orchestrator", goal:"Ship rate limiting (plan B)", contracts:[{kind:"owner-ack"}], input:"Plan B: per API key, 100/min"}`.
3. The orchestrator plans and calls `tool:spawn_task` three times. Each child has its own `worktree:{repo:"mbicz/obot", branch:"rl-store", base:"main"}`, `scope:"rl-store only"`, and role `coder` (WRK-5).
4. It calls `tool:report` `{disposition:{kind:"delegated", children:[…], resumeWhen:"all-done"}}`. The run ends and no process is held.
5. Each coder session works in its own worktree. Side effects go through `tool:act` `{class:"push", target:"github:mbicz/obot#rl-store", idempotencyKey:"…"}` and `tool:act` `{class:"open_pr", …}`. obot pushes with the agent's own credential; the agent never sees it (AUT-3).
6. Each coder task carries `contracts:[{kind:"ci-green"}]` (set in `POST /v1/tasks` by spawn). The coder's `tool:report` `{disposition:{kind:"done"}}` is refused with `contractFailures:["ci-green: test_limits failing"]` until CI passes (WRK-6).
7. When all children are done, the orchestrator wakes with child cards in its brief, reads details with `tool:get_tasks`, and reports `in_review` to the owner.
8. Drill-down when needed: `GET /v1/tasks/{id}` (runs, children, session), then `GET /v1/runs/{id}/transcript` for tool calls and diffs (EXE-7).

## W3 · Events: a Slack comment steers a PR without a mention; tagging and chat

**Goal:** proactive routing that respects authority.

1. `POST /v1/sources` `{plugin:"slack", credential:"cred_slack", config:{channel:"C_ENG"}, allow:["U_MICHAL","U_ALICE"], bots:["B_CI"]}` (RTE-1, AUT-8).
2. `PUT /v1/triggers/{id}` creates three event triggers:
   - `e.where == "C_ENG" && size(e.addressed) > 0`, mode `explicit` (TRG-3: a mention, DM or GitHub label naming an agent);
   - `e.where == "C_ENG" && e.threads.exists(t, t.startsWith("github:"))`, mode `candidate`;
   - `e.where == "C_RANDOM"`, mode `ignore`.
3. `PATCH /v1/workspaces/{ws}` sets router decision provider `litellm-decisions` (Clef), escalation model, thresholds and `batch:{maxEvents:8, maxWait:"PT2S"}` (RTE-5, RTE-6).
4. Alice writes "…/pull/42 should not touch auth" with no mention. The envelope's threads include `github:mbicz/obot:pr:42`. The PR's coder task is subscribed (`POST /v1/tasks/{id}/subscriptions`, or `tool:subscribe`), so the message is delivered as an input with no model call (RTE-2).
5. `GET /v1/events` shows the disposition `{kind:"delivered", tasks:[…], via:["github:mbicz/obot:pr:42"]}` (RTE-4). The CI bot's post on the same thread shows `decided`, because bots never pass through.
6. Bob (not allowlisted) says "ship it". The disposition is `dropped: not-allowed` for originating work; it is still recorded as context.
7. A new unaddressed message about plan scope goes to the router as a candidate, batched with others. The decision model returns `{kind:"spawn", strength:"inferred"}` with its distribution; the decision stage is shown in `GET /v1/events` (RTE-3). The task's mandate is `inferred`, so `tool:act` `{class:"push"}` is refused with `mandate_insufficient` and the coder asks instead (AUT-1).
8. The coder replies in the Slack thread through `tool:reply` `{purpose:"result"}`. The outbox applies `maxWords:100` and ack-once (HUM-4).
9. The owner talks to the coordinator: `POST /v1/workspaces/{ws}/chat` `{id:"in_…", text:"what's blocking PR 42?"}`. The coordinator answers from its brief without executing anything (IDN-3, HUM-3).

## W4 · Steering, queues and several clients

1. Web and phone clients both open `GET /v1/stream`. The phone drops off and reconnects with `Last-Event-ID: 4812`, then receives every event after seq 4812 with no gap (HUM-8, API-5).
2. The owner sends `POST /v1/tasks/{id}/inputs` `{id:"in_7f…", text:"also cover burst limits", delivery:"followup"}`. A network retry with the same id returns the same Input (API-2).
3. A second input is sent with `delivery:"steer"` and reaches the running turn. A third, `interrupt`, cancels the turn and starts a new one with the message.
4. `GET /v1/tasks/{id}/inputs` lists the queue. `PATCH /v1/inputs/{id}` `{position:0}` reorders; `{state:"cancelled"}` drops one (WRK-9).
5. `POST /v1/tasks/{id}:follow` `{follow:true}` lowers the task's feed threshold. `POST /v1/tasks/{id}:pause` and `POST /v1/tasks/{id}:resume` hold and release it (HUM-5).

## W5 · Kills, recovery, watchdog, unknown outcomes

1. A runner machine reboots mid-turn. `GET /v1/runs` shows the run `ended` with `attempt:1`, its claimed input marked `uncertain`, and a new run with `reason:"recovery"`. That run resumes the session via `session/load`, or rebuilds from the checkpoint, and re-delivers the uncertain input **once** inside a recovery note (EXE-4).
2. The old process comes back and calls `tool:report`. It is rejected with `fence_stale`; `GET /v1/runs/{id}` shows the lease fence moved on (WRK-4).
3. A run ends without calling `tool:report`. obot sends one corrective wake (`reason:"corrective"`); if that also ends without a disposition, an Attention of kind `failure` opens (WRK-3).
4. A `tool:act` `{class:"post"}` times out after the Slack API accepted it. The Action becomes `unknown` and an Attention `action-unknown` opens. The owner checks Slack and calls `POST /v1/actions/{id}:resolve` `{resolution:"mark-done", ref:"1731…"}`. obot never auto-retried (AUT-4). The full trail is in `GET /v1/actions` (AUT-7).
5. A session keeps its process alive but sends no `session/update` for `stuckAfter`. The run goes `stuck`, `GET /v1/health` counts it under `stuckRuns`, and the run is cancelled and recovered (EXE-5, OPS-2).
6. `PATCH /v1/runners/{id}` `{maxConcurrentSessions:4}` caps load; extra runs wait `queued` (EXE-6). `GET /v1/metrics` exports run latency and recovery counts; traces cross into agents via `_meta.traceparent` (OPS-5).

## W6 · Proactivity under control: policies, speculation, intents, taint

1. `PUT /v1/policies/{id}` `{text:"When someone reports a bug in #eng, silently try to reproduce it; report only with a confirmed repro", action:{agent:"agt_obot", role:"role_coder", visibility:"silent"}}` starts in `observe` (TRG-6, TRG-7).
2. Over three days, `GET /v1/policies/{id}/observations` lists would-act decisions. The owner labels them with `POST /v1/policies/{id}/observations/{entry}:label`; stats show 19/20 agreed. `POST /v1/policies/{id}:setMode` `{mode:"auto"}` is an explicit owner act.
3. In auto, a bug report starts a silent task through `tool:spawn_task` `{visibility:"silent"}`. It produces no feed items until `done` with a result (WRK-10).
4. The coordinator records an owner wish with `tool:create_intent` `{keywords:["release freeze"], remind:"Freeze until 2026-12-01; ask before merging", fireBudget:3}`. A later match posts a reminder with no model call (TRG-5).
5. The repro task read an untrusted issue body, so it is `tainted`. Its `tool:act` `{class:"post"}` is refused with `tainted`, because the grant from `POST /v1/grants` has `allowTainted:false`. It asks instead (AUT-5).

## W7 · Machines and ingress: remote runner, webhook trigger, polling source

1. `POST /v1/tokens` `{kind:"runner", scopes:["runner"]}`. The secret is shown once (API-4).
2. `POST /v1/runners` `{kind:"remote", name:"gx10"}`. The runner dials `wss://…/v1/runner` (`hello` → `welcome`). Its runtimes appear after `POST /v1/runners/{id}:probe` (EXE-2).
3. `PUT /v1/triggers/{id}` `{kind:"webhook", verify:["standard-webhooks"], action:{kind:"task", …}}` returns the URL once. CI calls `POST /v1/hooks/{trigger}/{secret}`; a duplicate delivery id is deduplicated. A leaked URL is replaced with `POST /v1/triggers/{id}:rotateSecret` (TRG-8).
4. `POST /v1/sources` `{plugin:"command", config:{command:["my-mail","--json"], pollMs:300000}, allow:["michal@…"]}`. The cursor persists across restarts (TRG-9, RTE-1).
5. GitHub delivers to `POST /v1/sources/{id}/ingest`, verified by the source's signature scheme.

## W8 · A playbook with an approval gate and a permission request

1. `PUT /v1/templates/{id}` defines "release": steps `changelog` (coder) → `approve` (approval: "Publish 1.4.0?") → `tag-and-publish` (coder, `contract:[{kind:"ci-green"}]`) (WRK-7, WRK-8).
2. `POST /v1/templates/{id}:instantiate` creates a parent task and gated children.
3. The approval step opens an Attention of kind `approval`, visible in `GET /v1/attention` (HUM-2). `POST /v1/attention/{id}:answer` `{inputId:"in_…", option:"publish"}` unblocks the next step.
4. During publishing, the agent's runtime raises an ACP permission request for `npm publish`. A grant from `POST /v1/grants` `{class:"deploy", target:"npm:obot", scope:{kind:"task", task:"…"}}` answers it automatically (EXE-8, AUT-2). Without the grant, it would become an Attention of kind `permission`.

## W9 · Budgets, hours, notifications, pausing

1. `PATCH /v1/agents/{id}` sets `activeHours:{tz:"Europe/Warsaw", windows:["MON-FRI 08:00-19:00"]}` and `budget:{monthly:{amount:150,currency:"USD"}, warnAt:0.8, onExhausted:"pause"}` (TRG-10, OPS-1).
2. `PUT /v1/notifications` `{channels:[{kind:"slack-dm", target:"U_MICHAL", minUrgency:"action"}], digest:{cron:"0 18 * * MON-FRI", tz:"Europe/Warsaw"}}` (HUM-6).
3. `GET /v1/usage` shows cost by agent and task, plus router p95. At 80 % a `budget.threshold` event fires; at 100 % new runs stop and an Attention of kind `budget` opens.
4. `POST /v1/agents/{id}:pause` before a holiday holds all of the agent's triggers. `POST /v1/agents/{id}:resume` restarts them, and its memory is untouched (IDN-4, HUM-5).

## W10 · Memory, knowledge and administration

1. A coder calls `tool:propose_memory` `{path:"decisions/store", text:"SQLite in WAL mode", cites:["ent_812"], why:"owner decided"}`. It appears in `GET /v1/proposals`.
2. A consolidation runs nightly or via `POST /v1/consolidations`. `GET /v1/consolidations/{id}` shows the staged diff and any violations: an untrusted-only citation is refused. `POST /v1/consolidations/{id}:adopt` writes new versions, visible in `GET /v1/notes` and `GET /v1/notes/{id}/versions` (CTX-2, CTX-3).
3. The owner edits a person note with `PUT /v1/notes/{id}` `{scope:{kind:"person", person:"michal"}, text:"prefers terse PR descriptions", ifSha256:"…"}`. Every agent reads it (shared user facts).
4. `POST /v1/recall` `{query:"why not IP limiting"}` finds the decision entry from weeks ago. `POST /v1/query` runs read-only SQL over tasks and actions (CTX-7).
5. A pasted token is spotted in an entry. `POST /v1/entries/{id}:redact` tombstones it and keeps the hash (CTX-9).
6. `PUT /v1/skills/{id}` publishes `code-review` v4 from git; `POST /v1/skills/{id}:archive` retires v3 without deleting it (CTX-10). `POST /v1/knowledge` attaches `docs/` read-only (CTX-11).
7. `GET /v1/agents/{id}:export` produces an agent file. `POST /v1/agents:import` recreates the agent in a personal workspace (IDN-5).
8. `POST /v1/workspaces` creates an `app` workspace, and `PUT /v1/workspaces/{ws}/views/{id}` adds a "Releases" board read through `GET /v1/workspaces/{ws}/views/{id}/items` (IDN-6).
9. A soul edit lands in the config repo. `POST /v1/config:sync` validates it and activates it; a bad CEL rule would keep the previous revision (OPS-3).
10. `POST /v1/exports` `{kind:"workspace", include:["ledger","notes","config","skills"]}` produces a backup, and `POST /v1/imports` restores it (OPS-4).

## W11 · Hosted sign-in, an organization and an invitation

1. `GET /v1/auth/config` returns the issuer and client id when the hosted deployment configured one; a sign-in screen uses it to redirect to the identity provider (IAM-1).
2. `POST /v1/auth/oidc` `{idToken:"…"}` verifies issuer, audience, signature and expiry, creates the user, and returns a session secret. `GET /v1/me` then names the user and organization (IAM-1, API-4).
3. The first session owns the organization. `PATCH /v1/orgs/{id}` `{workspaces:["ws_…"]}` shares a workspace; a member of the organization sees exactly those workspaces (IAM-2).
4. `POST /v1/orgs/{id}:invite` `{email:"mate@…", role:"member"}` returns a single-use link. The invitee signs in with that email and `POST /v1/invitations:accept` `{token:"…"}` joins. A different email is refused and the token cannot be used twice (IAM-3).
5. `PATCH /v1/orgs/{id}/members/{user}` `{role:"viewer"}` removes the write scope at the next request; `DELETE /v1/orgs/{id}/members/{user}` removes the member. The last owner cannot be demoted or leave (IAM-2).
6. `DELETE /v1/auth/session` revokes the calling session (IAM-1).
