# Changelog

All notable changes are recorded here. The format follows Keep a Changelog and
the project aims at semantic versioning once 1.0 is tagged.

## [Unreleased]

### Added

- A constitution: a visible gate closes only with a recorded browser proof, and
  `app/test/proof.test.ts` refuses a missing, edited or stale artifact. The
  recorder (`bun run --cwd app/studio proofs`) drives the built Studio against a
  real server and writes six flows, three videos and 24 screenshots to
  `docs/proofs/`, hash-bound to the screen's source.
- `docs/COMPARISON.md`: a dated, source-linked comparison with Open WebUI,
  OpenAI dots, Grok Bot/Build and Claude Code, including where obot loses.

- Hosted sign-in: `POST /v1/auth/oidc` verifies an OIDC identity token against
  the provider's JWKS and returns an expiring session; `GET /v1/auth/config`
  feeds a sign-in screen and `DELETE /v1/auth/session` revokes.
- Organizations, roles and invitations: members hold owner/admin/member/viewer,
  the role decides the session's scopes, workspaces are shared by the
  organization, and a single-use invitation joins a matching email.
- Every operation's documented scope is now enforced from
  `contract/generated/scopes.json`; read-only tokens and viewer sessions can no
  longer write.

- `POST /v1/skills:record` records a finished run into a skill bundle: the
  transcript becomes the steps and the disposition the result, written through
  the normal skills root with commit history and archival.
- Deterministic user stories: five journeys (room conversation, signed event →
  task, scheduled fire → disposition, template gate, saved view + policy) run
  against a real server with no model or network.
- An eval matrix (`app/eval/matrix.ts`) with 4 models × 7 scenarios, each
  anchored to a story or test; parity is enforced by `matrix.test.ts`.

- Saved views (`GET`/`PUT /v1/workspaces/{ws}/views`, filtered `…/items`),
  knowledge attachments, task templates with DAG validation and gated
  instantiation, prose policies (observations, labels, mode), and
  `GET /v1/proposals`.
- Config as code: `OBOT_CONFIG_ROOT` holds declarative roles, templates and
  policies; `POST /v1/config:sync` validates a directory or git ref and keeps
  the last active revision on failure; `GET /v1/config` and
  `/v1/config/revisions` report it.

- Run-scoped agent credentials: a `runner` token is bound to one `(run, fence)`,
  minted by the supervisor, passed to the agent as `OBOT_MCP_TOKEN`, and refused
  with `fence_stale` once the run ends or the fence moves.
- `/mcp` serves the 17 generated agent-tool schemas to a run token: `report`,
  `checkpoint`, `propose_memory`, `recall`, `open`, `spawn_task`, `get_tasks`,
  `send_input`, `subscribe`, `unsubscribe`, `handback`, `schedule_check`,
  `create_intent`, `ask`, `say`, `reply`, `act`.
- `report` stores one durable disposition per run and the supervisor applies it
  before parsing text. `reply` queues a durable channel delivery.

### Fixed

- Global-path detection treats `:verb` suffixes as sub-paths, so
  `/v1/orgs/{id}:invite` and `/v1/skills:record` are reachable by a
  workspace-scoped token.

### Fixed

- Cron schedules accept weekday and month names (`MON-FRI`, `JAN`); they
  previously parsed to no next fire time.
- Template instantiations record every step as a task and release dependents
  when a step or gate is done; a gate is a waiting step, not a question to the
  coordinator.

## [0.10.0] - 2026-11-29

### Added

- Generic source plugins: poll, push and channel behind one interface; core has
  no integration kind. Examples live in `plugins/`.
- Remote hosting: `OBOT_HOST`, `OBOT_TOKEN`, `OBOT_AUTH`, `OBOT_PUBLIC_URL`; a
  non-loopback bind without a token is refused. Saved server profiles in the
  Studio and `OBOT_REMOTE_API` for the desktop shell.
- Device pairing: one-time QR code, X25519 + HKDF-SHA256 + AES-256-GCM key
  agreement, server proof, fingerprint, paired-device list and revocation.
- The pairing link renders as a scannable QR in Settings; QR encoding is checked
  by an independent decoder.
- `PATCH /v1/inputs/{id}` reorders or cancels a queued input.
- `POST /v1/runs/{id}:cancel` cancels a run by id.
- Rate limiting on the open pairing accept route (10 attempts per minute per
  address).
- Deterministic app e2e: a local OpenAI-compatible stub replaces the external
  model, so the suite runs offline.
- Fuzz/property tests for disposition, context, schedule, interrupt and sealed
  frame parsers.
- Studio bundle is split (react / ahp / qr / app) with a size budget gate.
- Sealed device transport: `/sealed` WebSocket, monotonic sequence as GCM
  associated data, fail-closed replay/gap/tamper handling.
- Public discovery record at `/.well-known/obot.json` with no workspace data.
- Installable Studio PWA: manifest, icon and a service worker that never caches
  `/v1`, `/ahp` or `/sealed`.
- The app test script is scoped to `app/test`, so studio tests run only in the
  studio job.
- `POST /v1/query`: one read-only SELECT over allowlisted ledger tables, with a
  row cap and `query_only` enforcement.
- Memory proposals: staged consolidation adopt/reject/stale path is covered by
  a deterministic test.
- `GET /v1/entries` returns the ledger in sequence order with kind and trust
  filters; the Studio has an Audit page over it. The unused Home page is gone.

- AHP `chat/delta` token streaming: live clients build the reply from deltas;
  a reconnect replays the full durable part without duplicating it.
- Skill commits are inspectable: `GET /v1/skills/commits/{commit}` returns the
  author, changed files with status, whether the commit is on HEAD and a diff
  capped at 64 KiB; `GET /v1/skills/{id}/commits` narrows the log to one bundle.
  The studio opens a commit's files and diff in place, and an expanded bundle
  lists only its own commits. Refs are validated as hex before git runs.
- Steering keeps what was already said: a mid-turn correction aborts the
  stream, stores the partial reply as a durable entry, and tells the corrected
  turn to continue from it.
- Gmail poll connector: `plugins/gmail.ts` + `app/clients/gmail.ts` read a
  mailbox through the Gmail API with `GMAIL_ACCESS_TOKEN`, map messages to
  generic items and advance the source cursor; a missing or rejected token is a
  recorded poll error, not an empty inbox.
- Relay mode: `bun run --cwd app relay` (or the Compose `relay` service)
  forwards sealed WebSocket frames between a host and one paired device. It
  parses and stores nothing, refuses a duplicate role, drops unpaired frames
  and forgets rooms on restart.
- Studio e2e now exercises every page, including the welcome screen on a
  server with no workspace (creating the first one through the UI) and the
  Needs you page opening the task that asked; the welcome screen is a `main`
  landmark and part of the accessibility audit. 170 checks.
- One injectable clock for every timed rule: token and pairing-code expiry,
  idempotency retention, the monthly budget period, cron slots, run leases and
  the watchdog, rate-limit windows and the webhook replay window. A manual
  clock drives a year of rules in a unit test, with no sleeps.
- Server identity key in the OS keychain (macOS `security`, Linux
  `secret-tool`) with a 0600 file fallback; the ledger keeps only the public
  half, a legacy plaintext key is migrated on boot, and a lost key stops boot
  instead of silently invalidating paired devices.
- Load and latency budget: `bun run --cwd app bench` boots the real server on
  the deterministic stub and fails over budget on append latency/throughput,
  feed and recall reads, and a 20-turn chat burst. Runs as its own CI job.
- The completion scoreboard is checked: `app/test/completion.test.ts` recomputes
  the score and every section total from the rubric rows.
- Workspace-scoped tokens: a token limited to workspaces must name one on every
  request and cannot reach another by path, query or body; unfiltered lists
  and the shared streams are refused.
- Idempotent writes: any POST/PUT/PATCH/DELETE with an `Idempotency-Key`
  runs once; a retry replays the stored response, and reusing the key for a
  different body is `409 idempotency_mismatch`. Keys are kept 72 hours.
- Page states: every list and panel shows a loading placeholder until its
  first response, never the empty copy while a request is in flight, and an
  error line it retries away once the server returns. The task inspector now
  retries a failed detail load.
- Room presence: `GET /v1/rooms/{id}/presence` reports the members speaking or
  working right now, derived from live turns and runs; joins and leaves stay a
  membership patch, mentions only reach members, and the Studio roster shows a
  speaking chip.
- Outbound webhooks: registered endpoints receive every subscribed server
  event as a signed POST (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`), queued before delivery, retried with backoff and
  retryable by hand. Notification channels are owner preferences.
- Workspace budgets: a monthly limit with a warn threshold, priced from tokens;
  at the limit a turn is refused with 402 and a queued run is not started, or
  notify mode keeps working and writes one notice; above the threshold replies
  use the small model. Meter and editor in Settings → Usage.
- A memory proposal whose citation is not a real ledger entry is staged with
  a visible violation and cannot be auto-adopted; the owner rejects it from the
  Memory page.
- The Studio passes an accessibility audit on every page and open form:
  every control has a name or label, one nav item carries `aria-current`, and
  the text tokens meet WCAG AA on every surface. A pure contrast test guards
  the palette.
- Credentials live in an AES-256-GCM vault: `/v1/credentials` stores metadata
  and ciphertext, requires the `secrets` scope, and refuses to delete a
  credential that a source still references. The key comes from
  `OBOT_VAULT_KEY` or a 0600 keyfile beside the database.
- An explicit bearer token is always resolved, even when auth is optional, so
  an unknown token can no longer fall back to the local owner.
- Completion evidence: a plugin can attach `observation` to a context item;
  `ledger.recordObservation` writes task observations for matching contracts
  and branches. The `github` plugin maps green checks, approvals and merges,
  and a failed check carries no evidence.

### Fixed

- A reply that begins with an unrelated `{` could loop forever in disposition
  extraction because a runtime returned `0` for a negative `lastIndexOf` index.
- Empty plaintext sealed frames were rejected on open.

## [0.1.0] — unreleased

First coherent slice: durable ledger, ambient intake, tasks and runs, memory and
dreaming, skills, rooms and AHP, Studio, desktop bundle, Docker and the landing
page.
