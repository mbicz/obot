# S2: the outer loop

**Hypothesis.** A small supervisor over a SQLite store can keep many ACP inner loops going. It should run scheduled ambient bots whose memory lives outside the session (passed in by reference), let a coder bot orchestrate child loops, and recover sessions that get killed, including after the supervisor itself restarts.

**Pieces**

- `src/acp-runner.ts`: the `SessionBroker` port's local implementation. It spawns an ACP agent over stdio with `@agentclientprotocol/sdk` 2.x: initialize (`loadSession` capability), new/load session, prompt, cancel, exit, and a liveness callback per `session/update`.
- `src/supervisor.ts`: bots, loops, memory, inbox and events in SQLite; `tick()` reconcile; cron schedules (`runOnce`); reference packets; the recovery ladder.
- `test/fake-agent.ts`: a deterministic ACP agent. It can hang, crash, support `loadSession` or not, and persist a request on receipt or only on completion.

**Result: VERIFIED**

| Test | Shows |
|---|---|
| scheduled ambient bot keeps memory outside the session | 2nd run is a fresh session (`HISTORY:0`) carrying `[m1]` from run 1; same slot never fires twice; missed slots → one catch-up |
| killed session resumes by session/load and gets the missed steer | `opened: fresh, resume`, same session id, `HISTORY:1`, steer redelivered, no process held when idle |
| a lost request is re-sent on resume | agent persisted nothing (`HISTORY:0`), the resume prompt re-sends `TASK: …`, `inflight` cleared after |
| no loadSession → rebuild | new session id; prompt has `[m1]`, the last report and the queued message |
| crash loop → failed | 2 × recovering, then failed at attempt 3 |
| new supervisor recovers loops the old one left running | `running` row → resume |
| coder spawns child loops and sees them by reference | workers done; the coder's next packet has `[L3],[L2]` |

`bun test`: 7 pass, 0 fail, across 5 reruns. `tsc --noEmit` clean.

**Real agent** (`smoke-omp.ts`, `omp acp`): start a coding loop, SIGKILL the agent mid-turn, steer while it's down, recover.

| Kill point | Before `inflight` re-send | After |
|---|---|---|
| right after first update (`KILL_DELAY_MS=0`) | same session id resumed, but the request was lost → `codeword=UNKNOWN` (NOT VERIFIED) | `codeword=ZEBRA-17` (VERIFIED) |
| mid tool call (`KILL_DELAY_MS=8000`) | `codeword=ZEBRA-17` (VERIFIED) | — |

**Not covered.** MCP tools instead of text directives, the remote runner, the stale-activity watchdog, real GitHub/Slack intake, and concurrent-loop limits.

Run: `bun install && bun test`, then `bun smoke-omp.ts [agent command…]` (default `omp acp`).
