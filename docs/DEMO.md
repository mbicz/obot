# Five-minute demo

The story: **a room that remembers, wakes on its own, and keeps work durable.**
Everything below runs against the seeded `Acme Launch` workspace.

## 0. Start

```sh
mkdir -p .artifacts/demo
bun run --cwd app/studio build
OBOT_DB=.artifacts/demo/obot.db bun run --cwd app server
OBOT_STUDIO_PORT=5174 bun run --cwd app/studio serve
bun site/serve.ts
```

Open `http://localhost:5174`. On a fresh database the Welcome screen offers
**Create demo workspace**; it seeds a coordinator (Ava), an operator (Milo), an
engineer (Nia), a Launch room, a DM, three pinned memories, a weekday schedule,
a PR subscription, two tasks and one approval.

## 1. The room remembers (60 s)

In **Launch**, type:

> The launch is Friday and the deploy target is staging.

Then, without any command prefix:

> always use staging for the demo deploy

Ava answers and a **remembered** badge appears. Open **Memory**: the fact is a
pinned owner note, written by the owner, with a citation. Say:

> I already told you we deploy to staging

The reply uses the memory trace. This is the differentiator: the owner does not
manage memory; ordinary language is the interface.

## 2. Dreaming is background, not a chore (30 s)

Stay on **Memory**. The page shows the last dream cycle, its window, upserts and
violations. Wait for the next background cycle (`OBOT_DREAM_MS`, five minutes by
default) or press **Dream now**. Pinned owner notes survive the cycle; the
consolidation cites ledger entries and auto-adopts only when the live digest is
unchanged.

## 3. Ambient wake from a real tool (60 s)

Open **Settings → Connections**, choose **GitHub**, enter `acme/launch`, and
press **Connect**. Copy the ingest URL (it carries your token as a query parameter when auth is on). Press **Send test event**: a native
GitHub `pull_request` payload is normalized, routed, and Nia wakes on the PR
subscription. **Activity** shows the typed result.

The same path accepts Slack `event_callback` messages and Linear issue payloads.
No proprietary client; a webhook URL is the integration.

## 4. Durable work and a gate (60 s)

Open **Tasks**. Milo's launch checklist is `in_review`; the owner approval is in
**Needs you**. Answer it. The answer becomes an owner-trust input, the task
wakes, and the run ends with one typed disposition. The task survives a server
restart; the ledger is the truth.

## 5. Trust and portability (30 s)

Open **Settings → Data**, press **Export workspace**. The server returns a
checksummed JSON snapshot; paste the URL and checksum into the import row to
restore it as a new workspace. **Settings → Security** mints an owner bearer
token (shown once). Set `OBOT_AUTH=required` to reject unauthenticated requests.

## Close

- Management API `/v1`, session API `/ahp`, MCP `/mcp`, CloudEvents, ACP.
- One process, one SQLite file, no external control plane.
- Memory is inferred, dreaming is periodic, pinned facts never disappear.
