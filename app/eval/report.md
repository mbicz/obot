# Agent behaviour eval

Models: deepseek-v4.1-flash-1017
Date: 2026-11-22T01:55:51.414Z

| model | subscription-intake | mention-routing | coordinator-default | spawn-on-request | configure-from-room | child-agent |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1017 | pass · 5ms | pass · 5310ms | pass · 3336ms | pass · 6681ms | pass · 17741ms | pass · 6831ms |

Preflight failures mean the model could not be reached (for example, the inference host is reserved by another lane); they are infrastructure findings, not model behaviour.

## Detail

### deepseek-v4.1-flash-1017 · subscription-intake — PASS

- PASS event delivered: delivered
- PASS subscribed agent owns the task: agt_c417be28129d491483b8
- PASS goal template expanded: Fix repo#42: login is broken


### deepseek-v4.1-flash-1017 · mention-routing — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS two speakers: 2 parts
- PASS mentioned bot spoke: coder part
- PASS coordinator auto-joined: coordinator part

Reply: No — I haven't been given a task yet, so there's nothing I've completed; tell me what you'd like built and I'll start.
@coder has nothing in flight; give me the task and I'll hand it to him.

### deepseek-v4.1-flash-1017 · coordinator-default — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS one coordinator reply: 1 parts
- PASS reply is not empty: I don't have a recorded purpose for this workspace beyond it being a coordination room where I lead and can spawn or con

Reply: I don't have a recorded purpose for this workspace beyond it being a coordination room where I lead and can spawn or configure agents on your instruction.

### deepseek-v4.1-flash-1017 · spawn-on-request — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS spawned a sibling: agt_e74e3f15b3fb4ad8865f @coder-2
- PASS sibling spoke: part check
- PASS control block stripped: transcript

Reply: Spawning a second coder and handing it the hello task.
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

### deepseek-v4.1-flash-1017 · child-agent — PASS

- PASS turn completes once: 1 completions
- PASS no chat/error:
- PASS child created: agt_10afb189be3b440eb609
- PASS child points at the sibling: agt_47aefbb4e44645849fb9

Reply: @coder will spawn Reviewer under itself with that soul.
Created child Reviewer under @coder.
```obot-action
{"action":"create-child","parent":"coder","name":"Reviewer","soul":"Review the change. Report one disposition."}
```

Reviewer is spawned under me with that soul.
