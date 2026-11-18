# S0: event-core fast path

**Hypothesis.** CEL rules over a normalized envelope, plus subscriptions that match correlation keys, give obot a fast path with no model call. The driving case is a Slack comment that links a PR reaching that PR's worker without an @mention.

**Unit.** `src/slack.ts` normalizes Socket Mode `events_api` frames. `src/pipeline.ts` applies, in order: self/duplicate drop → subscription pass-through (people only) → first-match CEL rule (`ignore | explicit | candidate`) → `decide` for the router.

**Result: VERIFIED** (`bun test`: 9 pass, 0 fail).

| Case | Disposition |
|---|---|
| own bot message | dropped/self |
| redelivered frame | dropped/duplicate |
| chatter in ignored channel | filtered by rule |
| Slack comment linking subscribed PR | delivered to `sess-pr42` via `github:mbicz/obot:pr:42` |
| unsubscribed @mention | decide/explicit |
| unaddressed "Plan B milestone" talk | decide/inferred (proactive path) |
| CI bot post linking subscribed PR | decide/inferred, not passed through as a person |
| invalid CEL | rejected at load |
| RE2 `(?i)` regex | rejected at load |

**Finding.** The first run failed 2 tests with `Invalid regular expression: (?i)…` at evaluation time, even though `Environment.check()` had accepted the rule. cel-js `matches()` uses JS RegExp, not RE2. `compileRules` now compiles every `.matches("…")` literal at load and points to `lowerAscii()` (DECISIONS #7).

**Not covered.** The router itself, durable storage, and the GitHub/webhook sources. Those are P1/P2.

Run it with `bun install && bun test`.
