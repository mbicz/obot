---
name: verify-chat-idempotency
description: Formally verify obot chat InputId retry and concurrent-request ordering with bounded TLA+ models and real-process witnesses. Use when changing app/server/index.ts chat handling, app/server/ledger.ts entry/idempotency storage, inference failure handling, or verification/chat-idempotency.
---

# Verify chat idempotency

## Run

From the repository root, run exactly:

```sh
verification/chat-idempotency/verify.sh
```

The script needs `java`, `curl`, `shasum`, and `bun`. It downloads TLC only into `verification/chat-idempotency/.tools/`; it installs nothing globally. TLC is pinned to distribution **v1.8.0**, jar revision **bc1b506**, SHA-256 **fdffef247f563ef6edbfd44958d2a82db79e7564e07cb673262d896353fa6713**. Validation used Java 21.0.13 and Bun 1.4.2. TLC logs and counterexamples are in `verification/chat-idempotency/.work/`.

**Reviewed product state:** HEAD `b03743df2f956e574a602f477aefefbfe59ba8cf` plus the intentional working-tree change to `app/server/chat-service.ts`, `app/server/ledger.ts`, `app/server/index.ts` and this model. No commit was made during this run. The code and model were reviewed together and the full command was run at this state.

The expected result is now **VERIFIED (exit 0)**. The durable claim/coalescing change fixes the two former findings: a retry after one transient provider failure returns 200, and two concurrent same-ID first attempts both return 200 with one inference call and one owner/agent pair. The baseline safety property, direct real-code owner-uniqueness probe, and negative proof also pass. Do not weaken a property or annotate an expected failure to obtain this result.

`witness.ts` exits 0 only when every desired real-code property holds: duplicate owner insertion is rejected, retry after one transient failure succeeds with exactly one owner/agent pair, and concurrent same-ID requests both return the same reply with exactly one ledger pair. It exits 1 for an unmet product property and 2 for a harness/setup error. `verify.sh` propagates all three outcomes as appropriate, so a TLC pass combined with a real-code property failure cannot print `VERIFIED`.

## Why this question uses TLA+

This is an event-ordering question, not a pure-function input question. The risky interleavings are (1) a durable owner append, an asynchronous inference failure, then a retry and (2) two overlapping requests passing the idempotency read before either completion record exists. TLA+ exhaustively explores those small interleavings and supplies traces. Deterministic local HTTP witnesses then execute the real `app/server/index.ts` and `app/server/ledger.ts`, so the findings are not based on a hand model alone.

For broader statechart-oriented design work, use pstack `/statechart`. Its commands are intentionally not copied here.

## Properties and user harm

1. **`TypeOK` and `LedgerAtMostOnce` (safety):** within the model's bounds, one `InputId` creates at most one owner entry and one agent reply. Duplicate turns can repeat user-visible work and corrupt the conversation. The real baseline passes because `entries.id` is unique and the idempotency key is unique.
2. **`EventuallyAllSucceed` in `retry.cfg` (liveness):** after at most one transient provider failure, a client that makes a second same-id attempt eventually receives the recorded reply. The durable claim survives the failure, so the retry reuses the claim and owner entry, calls inference again, and completes. This now passes.
3. **`EventuallyAllSucceed` in `concurrent.cfg` (liveness):** with successful inference, two concurrent first attempts using the same ID both eventually return the one recorded reply. The second attempt coalesces onto the live claim instead of inserting another owner row or failing. This now passes.

Fairness means each enabled client attempt is eventually scheduled and each still-awaiting successful provider response eventually runs. A provider failure is allowed to win first; this is why the retry property matters.

## Negative proof and actual findings

The command runs `broken-no-owner-unique.cfg`, a scratch model variant selected by `UniqueOwner = FALSE` and `AllowClaimLoss = TRUE`. `AllowClaimLoss` models a restart that loses the in-memory coalescing cache while the durable owner row remains; the retry then attempts an owner append and the database guard must reject it. This is a conservative abstraction for the negative proof only; baseline configs set `AllowClaimLoss = FALSE`. TLC must reject `LedgerAtMostOnce` with a two-owner trace. If this broken variant passes, verification fails. The shipped baseline remains `UniqueOwner = TRUE` and `AllowClaimLoss = FALSE`.

Every run also executes a direct real-code guard: `witness.ts` instantiates the actual `Ledger`, appends one owner row, and requires a second append with the same entry ID to throw `UNIQUE constraint failed: entries.id` while leaving exactly one stored row. A missing guard or a second stored row fails the whole command; this check is not model-based or logging-only.

For real-code negative validation, the exact line `id TEXT NOT NULL UNIQUE,` in `app/server/ledger.ts` was temporarily changed to `id TEXT NOT NULL`, with no other product edit. The full command then reported:

```text
PRODUCT FINDING real-code Ledger.append owner uniqueness: second same-id append was not rejected by entries.id uniqueness (error=""); stored owner count=2, expected 1
REAL-CODE RESULT: NOT VERIFIED — at least one desired user-facing property failed
```

The original unique-constraint line was restored exactly and the full command was rerun to VERIFIED. Product code is never permanently edited by this skill.

At the reviewed state the real-process witnesses reproduce the fixed behavior:

- **Retry:** first request 503 after the stub's one transient inference failure; same-id retry 200 with the recorded reply; two inference calls; history contains one owner and one coordinator reply.
- **Concurrent:** two simultaneous same-id requests both return 200 with the same reply id; one inference call; history contains one owner and one coordinator reply.

The former 503→500 and 200/500 traces are no longer expected behavior; they are the regression this model and the witnesses now guard against.

## Product bug, model error, or tool error

- A TLC property trace **and** the corresponding real-process witness show the same behavior: treat it as a **product finding**. Do not narrow the model or property to make it disappear.
- TLC reports a violation but the real behavior cannot be reproduced: treat it as a **possible model error**. Re-read the mapped functions, especially which synchronous JavaScript segments have no `await`, the provider failure boundary, and SQLite uniqueness. Fix only a demonstrated model mismatch; keep the user-facing property intact and rerun the negative proof.
- TLC passes but the real witness fails: the model is too abstract or out of sync. Strengthen fidelity and investigate the product behavior.
- A parse error, configuration error, checksum mismatch, missing command, unexpected TLC exit, or a negative variant that is not rejected is a **tool/verification failure**, not evidence about the product. Inspect `.work/<case>/tlc.log`.
- If the product is fixed, a formerly failing liveness case should genuinely pass and its real-code property assertion should print `PASS`. `VERIFIED` requires every baseline TLC check, every direct real-code assertion, and negative proof to pass. A failure in any one makes the result `NOT VERIFIED`; update the documented sync/finding notes after a genuine fix.

## Bounds, assumptions, and gaps

The verification is exhaustive only for these finite models:

- Safety: two clients, at most two attempts each, at most one provider failure; 27 distinct baseline states.
- Retry: one client, one workspace, one `InputId`, identical text, at most two attempts, and at most one provider failure; six distinct states.
- Concurrency: two clients making one attempt each with no provider failure; nine distinct states.
- One backend JavaScript event loop. The segment from the command claim through owner `append` is atomic because it contains no `await`; provider completion is asynchronous. The claim is durable in `commands`; the in-memory coalescing map is only a cache. `commands.key` and `entries.id` remain unique in every baseline variant.
- Provider responses are eventually scheduled under the fairness stated above. No claim is made for endless outages or a client that never retries.

Not covered: different IDs or request texts, same IDs across workspaces, idempotency TTL/expiry, response-content equality, SSE publication, auth, multi-process deployments, database failures other than modeled uniqueness rejection, process crashes between every storage operation, retries after a completed request disappears from storage, or inference semantics. The direct `Ledger.append` probe executes the uniqueness guard independently of these finite models. The HTTP witnesses add executable assertions for the two named single-process traces, not exhaustive coverage of these gaps.

## Code/model coverage to keep in sync

| Product location | Guard represented in the model |
|---|---|
| `app/server/index.ts`, `chat` handler | Validates the InputId and maps `IdempotencyMismatch` to 409 and inference failure to 503. |
| `app/server/chat-service.ts`, `submit` | Coalesces concurrent same-key attempts onto one promise; a different text for the same live key is a conflict. |
| `app/server/chat-service.ts`, `#perform` | Claims before side effects, appends the owner entry at most once, calls inference, and commits the reply + completion atomically. A provider failure leaves the claim. |
| `app/server/ledger.ts`, `commands` table | `key` uniqueness and `state` claim/completed transition. |
| `app/server/ledger.ts`, `entries.id` UNIQUE | Owner/reply uniqueness; directly probed with two real same-ID appends on every run. |
| `app/server/ledger.ts`, `completeChat` | Appends the reply once and updates the claim in one transaction; a lost claim fails loudly. |
| `app/server/providers.ts`, `LitellmProvider.reply` | Failed HTTP/completion rejects the provider promise; no completion record is written. |
| `app/test/e2e.ts` | Sequential success/mismatch, SSE, and real-provider paths. |

The model is `verification/chat-idempotency/ChatIdempotency.tla`; the bounds are in sibling `.cfg` files; `witness.ts` asserts desired properties on real code and returns a failing exit status when any is unmet. `verify.sh` is the only supported entry point.

## Intentional behavior changes

The reviewed change replaces the old "owner append then idempotency record after inference" protocol with:

1. A durable command claim before any side effect.
2. Owner entry appended at most once by input id.
3. In-process coalescing of concurrent same-key attempts.
4. Reply and completion record committed in one transaction.

This intentionally changes the model actions (`Request` coalesces when a claim exists; `ProviderSucceeds` returns the recorded reply to a second coalesced client), the negative variant (`AllowClaimLoss` plus `UniqueOwner = FALSE`), the bounds, and the real-code witnesses. The properties `TypeOK`, `LedgerAtMostOnce`, and `EventuallyAllSucceed` are unchanged and are not weakened.

When the protocol contract intentionally changes again, update the requirement/product text, mapped code, TLA+ actions, bounds, direct real-code assertions, HTTP witnesses, negative variant, and this document together. Add a negative case for every new guard. Never delete or weaken an established property merely to obtain a pass. After confirming the new state and rerunning the full command, update the reviewed-state note.

For future maintenance, use **`/maintain-formal-verification-skill`**.
