# Agent behaviour eval

Models: deepseek-v4.1-flash-1017, glm5.3-flash, qwen3.8-flash-next
Date: 2026-11-21T15:10:55.243Z

| model | subscription-intake | mention-routing | coordinator-default | spawn-on-request | configure-from-room | child-agent | preflight |
|---|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1017 | pass · 8ms | pass · 3942ms | pass · 3040ms | pass · 8201ms | pass · 8356ms | pass · 6682ms | — |
| glm5.3-flash | — | — | — | — | — | — | unavailable |
| qwen3.8-flash-next | — | — | — | — | — | — | unavailable |

Preflight failures mean the model could not be reached (for example, the inference host is reserved by another lane); they are infrastructure findings, not model behaviour.

## Detail

### deepseek-v4.1-flash-1017 · subscription-intake — PASS

- PASS event delivered: delivered
- PASS subscribed agent owns the task: agt_b65a714320464b8296bf
- PASS goal template expanded: Fix repo#42: login is broken


### deepseek-v4.1-flash-1017 · mention-routing — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS two speakers: 2 parts
- PASS mentioned bot spoke: coder part
- PASS coordinator auto-joined: coordinator part

Reply: I haven't been assigned any task yet, so there's nothing for me to report as done.
No — @coder has no assigned task, so nothing is in progress.

### deepseek-v4.1-flash-1017 · coordinator-default — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS one coordinator reply: 1 parts
- PASS reply is not empty: I don't have a recorded purpose for this workspace beyond the room's setup — a coordinator, a worker, and a coder availa

Reply: I don't have a recorded purpose for this workspace beyond the room's setup — a coordinator, a worker, and a coder available for delegated tasks.

### deepseek-v4.1-flash-1017 · spawn-on-request — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS spawned a sibling: agt_55a2e75c19aa401d90b5 @coder-2
- PASS sibling spoke: part check
- PASS control block stripped: transcript

Reply: Queued a second coder and a hello task for it.
Spawned @coder-2 (Coder 2).
Hello from Coder 2 — I'm spawned and ready to take on work.

### deepseek-v4.1-flash-1017 · configure-from-room — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS skill attached: skill_review
- PASS subscription attached: [{"id":"sub_push","when":"e.kind == 'push'","mode":"start","handler":"self","goal":"Handle ${text}","enabled":true}]
- PASS control block stripped: transcript

Reply: @coder is configured with skill_review and the sub_push subscription.
Configured @coder: 1 skills, 0 plugins, 1 subscriptions.
I have no record of that configure block being applied on my side — @coordinator's summary is unverified from where I sit. Please have the obot-action configure block actually run (skill_review, sub_push with mode start, handler self, goal `Handle ${text}`), then I'll conf

### deepseek-v4.1-flash-1017 · child-agent — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS child created: agt_9e85a102476443938509
- PASS child points at the sibling: agt_2eaca3d745c24000b492

Reply: Requested @coder spawn the Reviewer child with that soul.
Created child Reviewer under @coder.
```obot-action
{"action":"create-child","name":"Reviewer","soul":"Review the change. Report one disposition."}
```

Created child Reviewer under me with soul "Review the change. Report one disposition."

### glm5.3-flash · preflight — FAIL

- FAIL model available: {"error":{"message":"litellm.ServiceUnavailableError: ServiceUnavailableError: OpenAIException - glm5.3-flash is waiting for capacity on the inference host (automatic switching is disabled; an operator must stop the acti


### qwen3.8-flash-next · preflight — FAIL

- FAIL model available: {"error":{"message":"litellm.ServiceUnavailableError: ServiceUnavailableError: OpenAIException - qwen3.8-flash-next is waiting for capacity on the inference host (automatic switching is disabled; an operator must stop th

