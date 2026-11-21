# Agent behaviour eval

Models: deepseek-v4.1-flash-1017, glm5.3-flash, qwen3.8-flash-next
Date: 2026-11-21T06:41:11.378Z

| model | subscription-intake | mention-routing | coordinator-default | spawn-on-request | preflight |
|---|---|---|---|---|---|
| deepseek-v4.1-flash-1017 | pass · 9ms | pass · 3953ms | pass · 3036ms | pass · 5925ms | — |
| glm5.3-flash | — | — | — | — | unavailable |
| qwen3.8-flash-next | — | — | — | — | unavailable |

Preflight failures mean the model could not be reached (for example, the inference host is reserved by another lane); they are infrastructure findings, not model behaviour.

## Detail

### deepseek-v4.1-flash-1017 · subscription-intake — PASS

- PASS event delivered: delivered
- PASS subscribed agent owns the task: agt_717da2ce08fc426e87c3
- PASS goal template expanded: Fix repo#42: login is broken


### deepseek-v4.1-flash-1017 · mention-routing — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error: 
- PASS two speakers: 2 parts
- PASS mentioned bot spoke: coder part
- PASS coordinator auto-joined: coordinator part

Reply: I haven't been given a task yet, so there's nothing for me to have finished.
@coder has no assigned task, so nothing is finished yet — tell me what you want built and I'll hand it over.

### deepseek-v4.1-flash-1017 · coordinator-default — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error: 
- PASS one coordinator reply: 1 parts
- PASS reply is not empty: I don't have a description of this workspace's purpose in front of me — I only see that it hosts a coordinator, a worker

Reply: I don't have a description of this workspace's purpose in front of me — I only see that it hosts a coordinator, a worker, and a coder agent, so tell me what it's meant to do and I'll confirm.

### deepseek-v4.1-flash-1017 · spawn-on-request — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error: 
- PASS spawned a sibling: agt_16c02f7c01824388a974 @coder-2
- PASS sibling spoke: part check
- PASS control block stripped: transcript

Reply: Spawning a second coder now; I'll ask it to introduce itself in one sentence once it's up.
Spawned @coder-2 (Coder 2).
Hello — I'm @coder-2, ready to pick up coding work alongside @coder.
Noted — @coder-2 is up and introduced. I'm at capacity, so route new coding tasks to @coder-2; I'll pick up anything already in flight on my side.

### glm5.3-flash · preflight — FAIL

- FAIL model available: {"error":{"message":"litellm.ServiceUnavailableError: ServiceUnavailableError: OpenAIException - glm5.3-flash is waiting for capacity on the inference host (automatic switching is disabled; an operator must stop the acti


### qwen3.8-flash-next · preflight — FAIL

- FAIL model available: {"error":{"message":"litellm.ServiceUnavailableError: ServiceUnavailableError: OpenAIException - qwen3.8-flash-next is waiting for capacity on the inference host (automatic switching is disabled; an operator must stop th

