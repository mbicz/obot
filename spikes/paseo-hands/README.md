# S1: Paseo as an optional downstream broker

**Hypothesis.** A Paseo daemon can implement obot's `SessionBroker` port: spawn a worker, deliver steering into it, find it by label, and keep it out of sight. If so, Paseo can host agent processes and offer its own session view without obot depending on Paseo for identity, memory or UI (DECISIONS #17).

**Result: VERIFIED** against the local daemon (0.15.0, `@getpaseo/client` 0.16.1, provider `codex/gpt-6.1-sol`).

| Script | Checks | Observed |
|---|---|---|
| `s1.ts` | spawn a labeled worker with a soul `systemPrompt`; deliver a follow-up event with `activeTurnBehavior: "steer"`; find it by `obot.ticket` label; archive | `spawn: idle "ACK-SPAWN"`, `deliver: idle "ACK-DELIVER"`, label visible: true |
| `s1b-background.ts` | `background: true` hides a worker from the default list but keeps it addressable | `byDefault: false, withBackground: true, byId: true` |

**Finding.** With `S1_PROVIDER=opencode`, the first model the daemon listed (`opencode/pulse-alpha-free`) failed with "Model unavailable". The worker then sat in `error`, which the label lookup still found. P3 must treat `status: "error"` after spawn as a failed Assignment and fall back to the agent's `fallback` provider.

**Not covered.** MCP tool injection (`config.mcpServers`), worktrees, permission requests, and reattaching after obot restarts. Those are P3.

Run with the Paseo daemon up: `bun install && bun s1.ts && bun s1b-background.ts`. Each script archives what it creates.
