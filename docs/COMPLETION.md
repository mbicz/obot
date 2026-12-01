# Completion rubric

What “100%” means for obot v1.0, and the gate for every percentage point. One
point = one gate. A gate passes only when the stated command or artifact exists
and is green. `✅` = pass, `◐` = partial, `☐` = fail. Score = ✅ × 1 + ◐ × 0.5.

Every user-visible gate carries a recorded proof. The codes name the flow in
[`PROOFS.md`](PROOFS.md): **P1** room-remembers · **P2** ambient-wake · **P3**
durable-work · **P4** team-and-wakes · **P5** schedules · **P6**
security-and-devices. The artifacts are real browser sessions in
[`docs/proofs/`](proofs/), captured against a real server by
`bun run --cwd app/studio proofs`. [`../app/test/proof.test.ts`](../app/test/proof.test.ts)
fails when a proof is missing, edited or older than the screen's source. Gates
without a proof cite the deterministic test that covers them.

This page is the scoreboard. Update it in the same commit that closes a gate.

**Definition of done.** A single owner can install obot on their own machine or
host, pair a phone with a QR code, run a team of ambient agents against their
own model, see every wake and every memory, recover from a crash, and expose the
same state over REST, AHP and MCP — with deterministic gates for all of it and
no third party able to read the workspace.

**Score on 2026-11-30: 95.5 / 100.** The core ledger, ambient loop, memory and
Studio are strong. The missing half is native transport, auth depth, release
engineering and a few contract operations.

---

## A. Ledger and domain core (10.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 1 | `domain.ts` imports no I/O and no adapter | ✅ | `head app/server/domain.ts`; type-only contract import | — |
| 2 | Every state change appends a ledger entry/event | ✅ | `ledger.ts`; event outbox; e2e `entry.appended` | — |
| 3 | Migrations apply from empty and from v1..N | ✅ | `schema.ts`; `core.test.ts` migration test | — |
| 4 | Every write accepts `Idempotency-Key` | ✅ | Generic wrapper around every POST/PUT/PATCH/DELETE: same key + same body replays the stored response with `idempotency-replayed: true`, same key + different body is 409 `idempotency_mismatch`; keys kept 72h per the contract; migration 23; unit and app e2e | — |
| 5 | Every contract list returns `Page<T>` | ✅ | `contract/api.ts`; handlers return `{data,cursor}` | — |
| 6 | Every route returns a stable typed error code | ✅ | `contract/errors.ts`; `apiError()` | — |
| 7 | A workspace id cannot read another workspace | ✅ | Central guard after auth: a token scoped to workspaces must name one in the path, query or body (or reach it through the resource id); anything else is 403, including the shared streams. 10 adversarial app e2e checks: query, path, room, task id, unscoped list, write, rename, stream, untouched target, owner still reads all | — |
| 8 | Export/import round-trips with a checksum | ✅ | e2e export/import; `workspace export and import` | P6 |
| 9 | A killed run is recovered after restart | ✅ | `supervisor.ts` recovery ladder; core tests | — |
| 10 | Clock is injectable for every timed rule | ✅ | `app/server/clock.ts` (`Clock`, `systemClock`, `manualClock`); the ledger, pairing codes, idempotency retention, budget period, cron slots, run leases/watchdog, rate-limit windows and the webhook replay window all read it. 8 tests drive 2026 with a manual clock: token expiry, QR expiry, 72h keys, month rollover, a due cron slot, lease + watchdog, limiter window, replay window. The composition root wires the one ledger clock into the budget, ambient loop and limiter | — |

## B. Ambient intake and connectors (10.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 11 | One `Envelope` shape for every source | ✅ | `contract/intake.ts`; `ambient.ts` | P2 |
| 12 | Plugins are generic; core has no integration kind | ✅ | `plugin.ts`; ADR 90; CI grep | — |
| 13 | Poll plugin keeps a cursor and dedupes | ✅ | `poll.ts`; `CommandPoller` tests | — |
| 14 | Push plugin verifies signatures | ✅ | Standard Webhooks; e2e bad-signature check | — |
| 15 | Channel plugin uses link codes and a reply path | ✅ | `channels.ts`; Slack plugin; studio e2e | — |
| 16 | Slack link → DM → room turn works end to end | ✅ | `plugins/slack.ts`; `docs/SLACK.md`; core test | — |
| 17 | GitHub webhook and poll normalize to envelopes | ✅ | `sources.ts`; webhook e2e | P2 |
| 18 | Linear webhook normalizes to envelopes | ✅ | `sources.ts`; e2e event tests | — |
| 19 | Gmail/IMAP poll connector is packaged | ✅ | `plugins/gmail.ts` + `app/clients/gmail.ts`: a poll source with `query`, `pollMs`, `limit`; the CLI lists and fetches Gmail metadata with `GMAIL_ACCESS_TOKEN` (`gmail.readonly`), builds `after:<epoch>` from the cursor, and exits non-zero on a missing/rejected token so the poller records `lastError`. 6 tests against a loopback Gmail stub: item mapping, cursor query, missing token, 401, plugin declaration and odd messages | — |
| 20 | Calendar/Drive/Notion adapters or explicit non-goal | ✅ | Explicit non-goal, documented in `docs/DECISIONS.md` (ADR 111): a connector is a `SourcePlugin`, shipped from `OBOT_PLUGINS_DIR`, never core | — |

## C. Tasks, runs and autonomy (10.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 21 | Durable task lifecycle with one typed disposition | ✅ | `supervisor.ts`; `contract/work.ts` | P3 |
| 22 | Leases and fences prevent duplicate runs | ✅ | `ledger.ts`; core fence tests | — |
| 23 | Bounded loop stops at budget and asks the owner | ✅ | `obot.loop.*`; attention card; e2e | P3 |
| 24 | Completion contract verified by owner or observation | ✅ | `CompletionContract`; e2e launch gate | P3 |
| 25 | CI/PR events auto-verify a task | ✅ | Generic `observation` on `ContextItem`/`Envelope`; `ledger.recordObservation`; `plugins/github.ts`; unit and e2e | P2 |
| 26 | Retry, backoff and stuck-run recovery | ✅ | `supervisor.ts`; watchdog tests | — |
| 27 | Task pause/resume/cancel/follow/rollover | ✅ | `index.ts` task verbs; e2e | P3 |
| 28 | Input queue steer/followup/interrupt/collect + reorder/cancel | ✅ | `PATCH /v1/inputs/{id}`; ledger test | — |
| 29 | Run transcript and cancel by run id | ✅ | `POST /v1/runs/{id}:cancel`; e2e | — |
| 30 | Child tasks and delegation | ✅ | `create-child`; `TERMINAL_CHILD_STATES` | — |

## D. Memory and skills (10.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 31 | Notes carry versions and citations | ✅ | `ledger.ts`; memory tests | — |
| 32 | Ordinary language infers durable memory | ✅ | `memory.ts`; inference tests | P1 |
| 33 | Dream cycle has a digest precondition | ✅ | `memory.ts`; dream tests | — |
| 34 | Pinned owner notes are never dropped | ✅ | dream test; `pinned` | P1 |
| 35 | Read-only memory query over the ledger | ✅ | `query.ts`; `/v1/query`; SELECT-only, table allowlist, row cap; tests | — |
| 36 | Memory proposals adopt/reject | ✅ | Staged consolidation → adopt / reject / stale; `core.test.ts`; Memory UI | — |
| 37 | Conflict resolution UI | ✅ | Dream card lists violations and offers adopt/reject; an invented citation stages instead of vanishing; studio e2e rejects it | — |
| 38 | Skill bundles from disk or git, versioned | ✅ | `skills.ts`; `Skills.tsx`; e2e | — |
| 39 | Record a demonstration into a skill bundle | ✅ | `POST /v1/skills:record` turns a finished run into an ordinary skill bundle: the transcript is the steps (capped, de-duplicated, clipped), the disposition is the result, and the bundle is written to the skills root with a derived slug. `app/test/skills-record.test.ts` covers slugs, composition, the cap and the refusal; 5 app e2e checks record a real run and list it | — |
| 40 | Skill refresh and commit view | ✅ | `refresh` re-fetches a cloned root, records the new commit and reports a failure instead of pretending; `commitView` resolves a hex prefix, refuses anything else before git runs, and returns author, time, changed files with status, whether it is on HEAD, the touched bundles and a unified diff capped at 64 KiB; `commitsFor` narrows the log to one bundle. `GET /v1/skills/commits/{commit}`, `GET /v1/skills/{id}/commits`. Studio rows open the file list and diff in place, and an expanded bundle lists its own commits. Unit tests use a real repo; Studio e2e uses a real git skills root and opens a real diff | — |

## E. Chat, rooms and streaming (10.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 41 | Idempotent owner input; no greeting on connect | ✅ | e2e `postsOnLoad=0`; chat-service | — |
| 42 | Per-speaker streaming deltas | ✅ | `stream.ts`; `/v1/rooms/{id}/stream`; e2e | — |
| 43 | AHP `chat/delta` token streaming | ✅ | `Ahp.delta`; first delta creates an empty part; replay keeps the full part | — |
| 44 | Mid-stream steering | ✅ | A message during a live turn is classified (stop / steer / queue). A steer aborts the stream, stores the streamed prefix as a durable agent entry, and the corrected turn's system prompt carries that prefix plus "continue from the partial instead of starting over" (ADR 116). A unit test streams a prefix, steers, and asserts the persisted prefix, the correction prompt and both command states; the Studio and AHP paths are covered by their e2e checks | — |
| 45 | Stop keeps the partial and resumes correctly | ✅ | `TurnCancelled`; core + studio e2e | — |
| 46 | Multi-speaker rounds and `@handle` routing | ✅ | chat-service; e2e `replies=2` | P4 |
| 47 | Room membership, presence, join/leave, ACL | ✅ | `GET /v1/rooms/{id}/presence` (derived from live turns and runs); `PATCH` replaces membership = join/leave with workspace validation; mentions only reach members, a removed member stops speaking, the lead is re-picked; roster chip in Studio; unit, app and Studio e2e | P4 |
| 48 | Image input parity across provider and UI | ✅ | attachments; provider content parts; studio e2e | — |
| 49 | Ask sessions: fresh DM with a title | ✅ | `new-ask`; chat-service DM routing | — |
| 50 | History, feed and SSE replay by seq | ✅ | e2e `after=` and `Last-Event-ID` | — |

## F. Studio and desktop (9.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 51 | Room-first, quiet UX with one composer | ✅ | Studio e2e 181 checks | P1 |
| 52 | Every page wired; no dead screens | ✅ | Unused `Home.tsx` removed; Activity is the feed; Audit added | P4, P5 |
| 53 | Settings covers servers, devices, plugins, tokens | ✅ | `Settings.tsx`; e2e | P6 |
| 54 | Pairing link rendered as a scannable QR | ✅ | `qr.ts`; `qr.test.ts`; studio e2e | P6 |
| 55 | Responsive web / PWA install target | ✅ | `public/manifest.webmanifest`, `sw.js`, icon; `pwa.test.ts`; e2e serves both | — |
| 56 | Bundle is split under a size budget | ✅ | `vite.config.ts` manual chunks; `bundle.test.ts` (max 219 kB) | — |
| 57 | Desktop bundle builds and launches | ✅ | `bundle.sh`; packaged plugin load verified | — |
| 58 | Signed builds and auto-update | ☐ | No signing or updater | — |
| 59 | Keyboard, labels and contrast pass | ✅ | Every page/form audited for names, labels, landmarks and one `aria-current`; WCAG AA token test; focus ring and reduced motion | — |
| 60 | Empty, loading and error states everywhere | ✅ | `usePolling` reports `loading`; every empty branch renders the shared placeholder until the first response; a failed detail load retries until it lands; `state.test.ts` renders the three states, and the Studio e2e observes loading on a cold boot, the empty copy only after settle, an error line on all 10 pages during a real backend outage, and recovery after restart | — |

## G. Remote hosting, pairing and native (8.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 61 | Non-loopback bind requires a token | ✅ | Bind guard; e2e exit 1 | — |
| 62 | Saved server profiles and activation | ✅ | `servers.ts`; studio e2e | — |
| 63 | LAN, DNS+TLS, overlay and relay documented | ✅ | `docs/DEPLOYMENT.md` | — |
| 64 | X25519/HKDF/AES-GCM pairing handshake | ✅ | `pairing.ts`; crypto tests | — |
| 65 | One-time code, expiry, fingerprint, revocation | ✅ | pairing tests; e2e revoke | P6 |
| 66 | Sealed WebSocket transport with seq/replay | ✅ | `sealed.ts`; `/sealed`; tests reject replay, gaps, tamper, wrong direction | — |
| 67 | Relay mode forwards ciphertext only | ✅ | `app/relay.ts` (Bun WebSocket relay, `bun run --cwd app relay`), Compose `relay` service. One peer per role, unguessable `r_<48 hex>` room id, 1 MiB frame cap, drop-not-buffer, no payload parsing/storage/logging. 6 tests push real sealed frames through a real relay and prove forwarding, byte equality, refusal, drop, 1009 and restart amnesia | — |
| 68 | Discovery record exposes no workspace data | ✅ | `discovery.ts`; `/.well-known/obot.json`; key-set test | — |
| 69 | iOS client pairs and chats | ☐ | Plan only | — |
| 70 | Android client pairs and chats | ☐ | Plan only | — |

## H. Auth, isolation and operations (9.5 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 71 | Token CRUD with scopes enforced | ✅ | `/v1/tokens`; `/v1/me`; every operation's documented scope is enforced from `contract/generated/scopes.json`, so a token with `read` cannot write and a session's role decides its scopes; credentials require `secrets` | — |
| 72 | OAuth/OIDC for a hosted deployment | ◐ | The server half is complete: with `OBOT_OIDC_ISSUER` and `OBOT_OIDC_CLIENT_ID`, `POST /v1/auth/oidc` verifies a real RS256/ES256 identity token against the provider's JWKS (exact issuer, audience and `azp`, expiry, `nbf`, `iat`, `email_verified`, optional domain allowlist; `none`, HMAC and algorithm swaps refused; a rotated `kid` fetched once) and mints a 30-day session (`DELETE /v1/auth/session` revokes) that carries the member's role and the organization's workspaces. Anonymous requests never fall back to the local owner. 10 unit tests sign real tokens offline; 31 app e2e checks run a hosted server with an inline JWKS. **The shipped Studio has no sign-in page**, so a human cannot sign in without a client; `GET /v1/auth/config` only describes the issuer. See `docs/COMPARISON.md` | — |
| 73 | Organizations, roles, invitations | ✅ | An organization owns a set of workspaces; members hold `owner`, `admin`, `member` or `viewer`, and the role decides the session's scopes at every request (viewer reads, member writes, admin manages, owner alone sees secrets and grants ownership). 14 operations cover organizations, members, promote/demote/remove/leave, invite, list, revoke and accept. An invitation is single-use, expiring, addressed to one email and hashed at rest; the last owner can be neither demoted nor removed. Unit tests on the real ledger and the hosted e2e run | — |
| 74 | Audit view over ledger entries | ✅ | `GET /v1/entries` filters + Studio Audit page; unit, app and Studio e2e | — |
| 75 | Rate limit on unauthenticated routes | ✅ | `ratelimit.ts`; pairing accept 10/min | — |
| 76 | Metrics and trace propagation | ✅ | `/v1/metrics`; ACP traceparent | — |
| 77 | Budget enforcement and cost-aware routing | ✅ | Workspace budget (`PATCH /v1/workspaces/{ws}`); spend per UTC month priced from tokens (`OBOT_PRICE_INPUT/OUTPUT`); over the limit a turn returns 402 and a queued run is not started, or `notify` keeps working and writes one notice; at `warnAt` replies route to the small model; meter in Settings; unit, app and studio e2e | P6 |
| 78 | Outbox, notifications and webhook management | ✅ | `/v1/webhooks` (one-time secret, fingerprint, remove), `/v1/outbox` + `:retry`, `/v1/notifications`; every published event queues a row before its signed POST, with backoff and a failing state; unit, app and studio e2e | — |
| 79 | Credentials store, encrypted at rest | ✅ | AES-256-GCM vault (`vault.ts`), migration 20, `/v1/credentials`; plaintext never in SQLite; unit and e2e | — |
| 80 | Server identity key in the OS keychain | ✅ | `app/server/keychain.ts`: macOS `security`, Linux `secret-tool`, 0600 file fallback, one entry per database digest; the ledger keeps only the public half and a legacy plaintext key is migrated on boot; a missing key stops boot instead of silently rotating; `OBOT_KEYCHAIN=file` for tests; unit and app e2e | — |

## I. Contract and verification (10.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 81 | All 163 operations wired or deprecated | ✅ | Every operation in `contract/api.ts` has a handler. This gate added saved views (list, put, filtered items), knowledge attachments, task templates with DAG validation and gated instantiation, prose policies (put, list, observations, label, setMode), `GET /v1/proposals`, and a git- or directory-backed config repo whose sync validates every role/template/policy file before activation and keeps the last good revision on failure. 8 unit tests and 25 app e2e checks cover the new groups | — |
| 82 | All 17 agent tools wired | ✅ | `app/server/agent-tools.ts` serves the generated schemas at `/mcp` for a runner token; the supervisor mints a token bound to `(run, fence)` and exposes it as `OBOT_MCP_TOKEN` on the runner context; a superseded or ended run answers `fence_stale`; `report` decides the run even without a JSON disposition; 16 unit tests and 9 app e2e checks (17-tool list, owner tools unchanged, durable report, stale list and call) | — |
| 83 | OpenAPI generated and checked | ✅ | `bun run gen -- --check` | — |
| 84 | Walkthroughs pass | ✅ | `docs/WALKTHROUGHS.md`; check gate | — |
| 85 | Deterministic unit test per service | ✅ | 214 tests / 7,861 assertions | — |
| 86 | App e2e needs no model or network | ✅ | `inference-stub.ts`; 219 checks | — |
| 87 | Studio e2e covers every page | ✅ | 181 checks. Every page has a functional check (room, bots, memory, skills, activity, Needs you, work, schedules, audit, settings) and all ten shell pages are in the real-outage sweep; the welcome screen is now tested on a server with no workspace, including creating the first one, and is audited for names and labels | — |
| 88 | Eval matrix and deterministic user stories | ✅ | `app/eval/matrix.ts` declares 4 models × 7 scenarios; `app/test/matrix.test.ts` fails if a scenario loses its runner or points at a missing story/test, or if a capacity-blocked run is allowed to overwrite the last report. `app/stories.ts` names five user journeys and `app/test/stories.test.ts` runs each against a real server (stub or fake runtime, no model, no network): first conversation, signed event → task, scheduled fire → run → disposition, template → approval → released step, and saved view + policy. The stories found and closed two real bugs: cron names such as `MON-FRI` silently produced no next fire time, and template steps never released after their dependency or gate finished | — |
| 89 | Load and latency budget | ✅ | `app/bench.ts` boots the real server on the inference stub and fails CI over budget: append p50/p95/max, append throughput, feed p95, recall p95, chat burst wall and a chat-turn success count; `bench` CI job | — |
| 90 | Fuzz/property tests for parsers | ✅ | `app/test/fuzz.test.ts`; seeded, 8k iterations | — |

## J. Docs, release and product (9.0 / 10)

| # | Gate | Status | Evidence / next | Proof |
|---:|---|---|---|
| 91 | README quick start works from a clean clone | ✅ | Desktop, Docker, source paths | — |
| 92 | Deployment guide covers every mode | ✅ | `docs/DEPLOYMENT.md` | — |
| 93 | Native plan and threat model | ✅ | `docs/NATIVE-APP.md` | — |
| 94 | ADR for every irreversible choice | ✅ | `docs/DECISIONS.md` 1–123 | — |
| 95 | License, security policy, contributing | ✅ | MIT; `SECURITY.md`; `CONTRIBUTING.md` | — |
| 96 | Versioned release and changelog | ✅ | `0.10.0` in all packages and `version.ts`; `/v1/health` and `/` report it; `v0.10.0` tag | — |
| 97 | Telemetry is opt-in and documented | ✅ | `SECURITY.md` § Telemetry: none by design | — |
| 98 | Five-minute demo runs end to end | ✅ | `docs/DEMO.md`; demo seed tests; three recorded walks (P1, P2, P3) and 24 screenshots in `docs/proofs/` | P5 |
| 99 | Landing page and download path | ✅ | `site/`; Docker + desktop bundle | — |
| 100 | v1.0 tag with signed artifacts | ☐ | Depends on 58 and 96 | — |

---

## Hillclimb order

Close in this order; each step unlocks the next.

1. **66 → 70** — done: sealed transport (66), discovery record test (68),
   input/run cancel. Next: AHP deltas (43).
2. **70 → 75** — done: bundle split + PWA (56, 55); memory query and
   proposals (35, 36, 37). Next: contract ops (81, 82), identity key in the keychain (80), then the gates blocked on signing accounts and devices (58, 69, 70, 100).
3. **75 → 82** — auth depth (72, 73, 74, 79, 80), rate limits everywhere (75
   done for pairing), budget enforcement (77), outbox/notifications (78).
4. **82 → 90** — native clients (69, 70), relay (67), signed desktop (58),
   fuzz (90), load budget (89), full operation coverage (81, 82).
5. **90 → 100** — release engineering (96, 100), security/contributing (95),
   telemetry (97), accessibility (59), final polish and the v1.0 tag.

## Environment-gated

Gates 58, 69, 70 and 100 need an Apple/Google developer account, signing keys
and devices. They can be built and tested up to the signing boundary here; the
final artifacts need those accounts.
