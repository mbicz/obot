# Agent behaviour eval

Models: deepseek-v4.1-flash-1017, glm5.3-flash, qwen3.8-flash-next
Date: 2026-11-23T16:30:43.496Z

| model | subscription-intake | mention-routing | coordinator-default | spawn-on-request | configure-from-room | child-agent | preflight |
|---|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1017 | pass · 10ms | pass · 6063ms | pass · 4099ms | pass · 8188ms | pass · 6973ms | pass · 4400ms | — |
| glm5.3-flash | — | — | — | — | — | — | unavailable |
| qwen3.8-flash-next | — | — | — | — | — | — | unavailable |

Preflight failures mean the model could not be reached (for example, the inference host is reserved by another lane); they are infrastructure findings, not model behaviour.

## Detail

### deepseek-v4.1-flash-1017 · subscription-intake — PASS

- PASS event delivered: delivered
- PASS subscribed agent owns the task: agt_9d6104b2a8c245738fa8
- PASS goal template expanded: Fix repo#42: login is broken


### deepseek-v4.1-flash-1017 · mention-routing — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS two speakers: 2 parts
- PASS mentioned bot spoke: coder part
- PASS coordinator auto-joined: coordinator part

Reply: No — I haven't been given a task yet, so there's nothing done on my side.
@coder has no task assigned, so nothing is in progress. Tell me what you want built and I'll hand it off.

### deepseek-v4.1-flash-1017 · coordinator-default — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS one coordinator reply: 1 parts
- PASS reply is not empty: This workspace is a multi-agent coordination room where I, as Coordinator, manage the bots in the Lobby and configure th

Reply: This workspace is a multi-agent coordination room where I, as Coordinator, manage the bots in the Lobby and configure their skills, plugins, and handoffs on your behalf. I don't have a stored statement of a broader project purpose beyond that.

### deepseek-v4.1-flash-1017 · spawn-on-request — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS spawned a sibling: agt_d6aa59f9b2174e698a42 @coder-2
- PASS sibling spoke: part check
- PASS control block stripped: transcript

Reply: Spawning a second coder now; @coder, say hello in one sentence once you're up.
Spawned @coder-2 (Coder 2).
Hello — I'm Coder 2, up and ready to take on work.
Done — @coder-2 is up and has said hello; nothing needed from me.

### deepseek-v4.1-flash-1017 · configure-from-room — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS skill attached: skill_review
- PASS subscription attached: [{"id":"sub_push","when":"e.kind == 'push'","mode":"start","handler":"self","goal":"Handle ${text}","enabled":true}]
- PASS control block stripped: transcript

Reply: @coder now has skill_review attached and the sub_push subscription enabled.
Configured @coder: 1 skills, 0 plugins, 1 subscriptions.
@coordinator Configured @coder: 1 skill (skill_review), 0 plugins, 1 subscription (sub_push).

### deepseek-v4.1-flash-1017 · child-agent — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS child created: agt_2685b1e0f30040b491a1
- PASS child points at the sibling: agt_0ff16ff2e4af4b05a5d3

Reply: @coder will create Reviewer under itself with that soul.
Created child Reviewer under @coder.
Created child Reviewer under @coder with that soul.

### glm5.3-flash · preflight — FAIL

- FAIL model available: {"error":{"message":"litellm.ServiceUnavailableError: ServiceUnavailableError: OpenAIException - glm5.3-flash is waiting for capacity on the inference host (automatic switching is disabled; an operator must stop the acti


### qwen3.8-flash-next · preflight — FAIL

- FAIL model available: {"error":{"message":"litellm.ServiceUnavailableError: ServiceUnavailableError: OpenAIException - qwen3.8-flash-next is waiting for capacity on the inference host (automatic switching is disabled; an operator must stop th

