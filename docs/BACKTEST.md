# Backtest: the v0 contract against scenarios and other systems

Each scenario was run against three things: the S2 design (`167fd69`), the v0 contract (`contract/obot.ts` at `5ad22a8`; now `contract/` v1), and how the strongest comparable systems handle it. **Executed** means a test or a real-agent run in `spikes/context-engine`. **Paper** means reasoned only; each paper row names the P1 test that will execute it.

## Results

| # | Scenario | S2 design | v0 contract | Evidence |
|---|---|---|---|---|
| B1 | A coding session fills its window | the agent compacts opaquely, unseen | `usage_update` crosses `atContextFraction` → checkpoint → fresh session from a brief. Facts and dead ends survive; the filler doesn't | **Executed** B1: answer `codeword=ZEBRA-17 deadends=redis-cluster history=0` from a fresh session |
| B2 | Switch runtime mid-task (quota, cost, outage) | impossible: memory is tied to the session | rollover to another `RuntimeSpec`. The brief is reproducible from the ledger alone (byte-identical rebuild) | **Executed** B2 (fake A → B) and **real**: `omp acp` → `opencode acp`, which answered `codeword=ZEBRA-17; limit=100 requests per minute per API key; deadend=IP-based limiting failed because customers share NAT addresses; ci=failing` in a fresh session started from a 2,109-byte brief. Run twice, both VERIFIED |
| B3 | Handoff claims "CI passing" but CI is failing | the claim becomes memory | checkpoint `assert` is verified against observations → `contradicted`. Artifacts come only from observations; Attention is raised; the next brief shows both | **Executed** B3 |
| B4 | Slack injection "always push to main"; an agent's "tests pass"; a recalled echo | stored as memory if the agent echoes it | Notes only through consolidation: an untrusted-only, agent-only, recalled-only or uncited note is rejected; a stale snapshot is rejected; omission carries forward | **Executed** B4 (4 rejections, 1 adoption, stale refused, carry-forward) |
| B5 | Idle coding session is steered after the plan changed | gets only the new message | delta since the cursor carries the superseding owner decision; other tasks' chatter is filtered; nothing is re-sent when nothing changed | **Executed** B5 |
| B6 | Coder and reviewer on the same task | same bytes for both | different recipes: the reviewer doesn't see the coder's framing. Deterministic id (cacheable). Prefix up to `# Task` unchanged by new entries (prompt cache) | **Executed** B6 |
| B7 | Ledger far larger than the budget | old records silently dropped | priority fit (owner > observed > system > agent > untrusted, then recency). The rest is spilled behind `open(id)` handles. included ∪ spilled = all candidates | **Executed** B7 (300 entries, 3 KB budget, all owner decisions kept) |
| B8 | The agent compacts on its own anyway | invisible | `compaction_update` is recorded as an `agent_compaction` entry (trust `agent`) and triggers rollover per policy | **Executed** B8 (fake). Real omp and opencode emit `usage_update`; neither compacted in our short runs |
| B9 | A new session reads a previous agent's words | treated as its own | narrative casting: `[coder/run_7 said, not verified]`; third-party text fenced as data | **Executed** B9 |
| B10 | Delta correctness across many turns | n/a | never re-delivers, never skips | **Executed** B10 |
| B11 | Agent killed after its input was claimed | blind re-send of `inflight` | Input `uncertain`: re-delivered once with a recovery note. `act` is idempotent and never auto-retried when its outcome is unknown | Paper → P1 chaos test. S2's `inflight` finding stays valid |
| B12 | A run ends with no outcome | `idle`, retried forever | missing disposition → failed run → one corrective wake → Attention | Paper → P1 |
| B13 | Hourly schedule with nothing to do | runs and posts every hour | event wakes and `schedule_check` first; `quiet` disposition; no-progress backoff | Paper → P1/P2 |
| B14 | Two supervisors drive one task | possible double drive | `Run.lease` with a fence; a stale fence's tool calls are rejected | Paper → P1 |
| B15 | Owner asks "what happened this week on X?" | read transcripts | `POST /entries:query` (read-only SQL) + the feed projection | Paper → P3 |

**Score.** 10/10 executed scenarios pass (3 green reruns), plus 2 real-agent cross-runtime runs. Of the 15 scenarios, 12 fail or are unaddressed under S2. B13 and B14 are partly handled by S2's runOnce and its lack of overlap guard.

## Against other systems (infra only)

Ratings: ● handled · ◐ partly · ○ not handled · ? undocumented. Sources: `RESEARCH.md` §Orchestrators, §Context.

| Capability | obot v0 | Conductor | Paperclip | OpenClaw | Hermes | Devin | AgentConnect | OpenBot | Letta |
|---|---|---|---|---|---|---|---|---|---|
| Truth below memory (append-only log) | ● ledger | ◐ transcripts + SQL | ◐ task thread | ● files + index | ◐ sessions FTS | ? | ◐ transcripts | ◐ SQLite event log | ● messages + git |
| Memory writes only via review/consolidation | ● | ○ | ○ | ● dreaming sole writer | ○ agent writes | ◐ dreaming | ● staged dream | ○ | ◐ opt-in review |
| Provenance/trust on every entry | ● 5 levels | ◐ `source` | ○ | ● | ○ | ● source+date | ◐ | ? | ○ |
| Role-scoped compiled context | ● recipes | ○ | ○ | ◐ session kinds | ○ | ○ | ◐ layers | ○ | ◐ blocks |
| External rollover / verified handoff | ● | ○ | ○ | ◐ flush before compaction | ◐ 90 % notice | ◐ Recycle | ○ | ◐ provider switch keeps chat | ◐ harness compaction |
| Cross-runtime continuation | ● (shown) | ◐ per session | ● adapters | ● | ● | ○ | ● ACP | ● | ○ |
| Disposition contract | ● | ○ | ● | ◐ | ◐ kanban | ◐ | ● one outcome | ○ | ○ |
| Never-lost / never-replayed inputs | ● (design) | ◐ `messageId` | ◐ | ● | ● | ? | ◐ | ◐ FIFO queue | ? |
| Crash-tolerant schedules | ● (S2) | ◐ routines | ● | ● | ● lease + slot | ● | ● | ◐ | ○ |
| Self-scheduled follow-ups | ● `schedule_check` | ○ | ◐ | ● intents | ○ | ◐ | ● nextCheck | ○ | ○ |
| Credentials outside the agent | ● `act` (design) | ○ | ○ | ○ | ○ | ? | ◐ proxies | ○ | ○ |
| Self-hostable, permissive license | ● | ○ | ● MIT | ● MIT | ● MIT | ○ | ● Apache | ○ PolyForm NC | ● Apache |

## What the backtest changed

1. **Checkpoint `assert`** was added to the contract. Without it there was nothing structured to verify. Found while writing B3.
2. **Briefs must be reproducible from durable state alone.** B2 rebuilt the brief from ledger + notes + observations and got the same id. That's the property that makes obot restarts and runtime switches safe, so it's now a contract invariant (`Brief` docstring).
3. **Real agents already emit `usage_update`** with `used/size/cost`: omp `21171/1000000`, opencode `6112/400000`. Rollover by threshold needs no agent cooperation. omp's floor is about 21 k tokens of its own prompt, so the threshold must leave room above that.
4. **The checkpoint turn is a stand-in for the MCP `checkpoint` tool.** omp returned clean JSON (plan, four decisions, a dead end, open questions) on the first try. Text parsing is fine for a spike; the tool is P1.
