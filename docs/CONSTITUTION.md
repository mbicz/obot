# Constitution

This file is binding on everyone who closes work in this repository, human or
agent. It exists because "it works on my machine" and "the test passes" are not
answers to *what did the owner see*. The owner should never have to chase a UX
claim through a chat log.

The rule in one sentence: **a gate is closed only when a stranger can watch it
happen, from a committed artifact, without the author in the room.**

## Article 1 — Proof precedes the claim

No feature, gate, page or flow is called done until its recording exists. The
artifact is the deliverable; the code is how the artifact was produced. A pull
request that says "done" without a proof artifact is not reviewable.

A bug found while recording is not "fixed" by a new recording. It gets a
failing deterministic test first, then the fix, then a new recording
([`AGENTS.md`](../AGENTS.md)).

## Article 2 — The recording is of the product, not of a mock

A proof drives the **built** Studio in a real browser against a real server
with a real ledger. HTTP, the workspace guard, the demo seed and the UI state
machines are all live. The model may be stubbed, because the proof is about the
product's wiring and the screen, not the model's prose. A stub is always named
in the caption and in `docs/proofs/manifest.json`.

A happy-dom render, a component snapshot, a screenshot of a design file or a
hand-written transcript is not a proof and cannot be attached as one.

## Article 3 — Every artifact is bound to the source that produced it

Each proof records a `screenHash`: a digest of every file that can change what
the Studio renders, plus the recorder and the demo seed. The test fails when
that hash no longer matches the working tree. A proof older than the screen it
describes is a failed gate, not a stale nicety.

## Article 4 — One command reproduces the recording

```sh
bun run --cwd app/studio proofs
```

The recorder builds the Studio, boots the server on a temporary database with a
deterministic provider, drives six flows, and writes `docs/proofs/` plus
[`PROOFS.md`](PROOFS.md). It is safe to rerun. It fails on the first missing
word on screen, so a recording cannot outlive the behaviour it shows.

Anyone reviewing a gate runs that command when they doubt the artifact. The
reviewer never has to ask how it was made.

## Article 5 — A proof asserts, it does not just record

Every captured step names the words that must be on screen. If the reply, the
pinned memory, the accepted event, the settled approval or the pairing code is
not visible, the recorder exits non-zero and leaves no manifest. Silence is not
evidence.

## Article 6 — Visual gates need visuals; backend gates need tests

A gate whose behaviour is visible on screen carries a proof code in
[`COMPLETION.md`](COMPLETION.md) and appears in a flow. A backend gate cites a
deterministic, offline test and does not pretend to be a UX claim. The split is
declared in [`../app/test/proof.test.ts`](../app/test/proof.test.ts); adding a
visible gate without a flow fails CI.

## Article 7 — A waiver is public and never green

A gate blocked on something this repository cannot supply (Apple or Google
signing credentials, a physical device) is `☐`, names the blocker, and stays
out of the score. There are no private waivers and no "done, pending demo".

## Article 8 — Comparisons cite the other system's docs

Claims about a competitor are dated, linked, and limited to what their public
documentation says. A feature we have not verified is marked unknown. Marketing
copy is not evidence, here or there. See [`COMPARISON.md`](COMPARISON.md).

## Article 9 — The rule is encoded, not remembered

If a lesson can be a check, it becomes a check. This constitution is enforced
by:

| Article | Mechanism | File |
|---|---|---|
| 1, 3, 5, 6, 7 | manifest, screenshots, hashes, required gates | `app/test/proof.test.ts` |
| 2, 4, 5 | browser recorder, assertions, manifest writer | `app/studio/proofs.ts` |
| 1, 7 | score recomputed from the rows | `app/test/completion.test.ts` |
| 1 | failing test before a fix | `AGENTS.md` |
| 8 | dated, linked comparison table | `docs/COMPARISON.md` |

Amending this document means amending one of those mechanisms in the same
commit. Prose alone does not change the rule.

## Adding a proof

1. Add the flow to `app/studio/proofs.ts`: a `code`, a title, the gate numbers,
   and at least two assertions per screenshot.
2. Run `bun run --cwd app/studio proofs`; watch the run fail if the screen does
   not say what the flow claims.
3. Put the code in the gate's `Proof` cell in [`COMPLETION.md`](COMPLETION.md).
4. Commit the artifacts, the manifest and the code together.

The scoreboard, the manifest and the artifacts are one unit. Splitting them is
how a proof becomes a rumour.
