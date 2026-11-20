# Run an ambient task through Feed, Needs you and Tasks

A task created from the shipped UI runs on the configured runtime, ends with a typed
disposition, and reaches `done` only after the owner answers its Needs-you question. The
feed and task drilldown are projections of durable runs and transcripts.

## Sub-features

- `task-create` creates a durable task through the UI task form (`#taskGoal`, `#taskForm`).
- `task-run` starts a leased run, compiles a brief, and prompts the runtime.
- `attention-open` turns a `blocked` disposition into one open Attention item with options.
- `attention-answer` sends the owner's answer as an owner-trust input and wakes the task.
- `task-done` ends the second run with a `done` disposition and clears open Attention.
- `feed-done` projects a typed `done` feed item with a markdown card.
- `transcript` exposes prompt, output, disposition and session rows.
- `task-controls` pause, resume, cancel, follow and rollover through the public API.

## How to get to it (user POV)

- Open the web client, select **Tasks**, type a goal, and press **Create task**.
- When the agent is blocked, the item appears under **Needs you**. Pick an option or type an
  answer and press **Answer**.
- The task row moves to `done`; **Feed** shows the typed result; **Open** drills into runs,
  session and transcript.
- **Schedules** creates cron triggers; **Fire now** starts a task immediately.
- **Agents** pauses or resumes an agent; **Settings** probes runtimes and shows health.

## Driving it with `prove.ts`

The deterministic proof runs `bun .cursor/skills/verify-obot/scripts/prove.ts` from the
repository root. It launches the real backend with `OBOT_RUNTIME=fake` and a deterministic
inference stand-in, then:

1. Loads the real `app/web/app.js` and requires zero chat POSTs on load.
2. Submits one chat message and requires the coordinator token in `#thread`.
3. Fills `#taskGoal` with `ASK: <nonce> target?`, fires the real `#taskForm` submit handler.
4. Waits for the task to appear in `#tasksList` and the question in `#attentionList`.
5. Clicks the real `staging` option button and waits for **Nothing needs you**.
6. Independently reads `/v1/tasks`, `/v1/tasks/{id}/runs`, `/v1/attention` and the run
   transcript, requiring state `done`, dispositions `blocked` then `done`, zero open
   Attention, a `disposition` transcript row, and a typed `done` feed item.

A pass requires `UI drives task to done through Needs-you`, `runs end with typed
dispositions`, `Needs-you answer clears open attention`, `transcript records prompt and
disposition`, and `feed projects a typed done item`.

## Gotchas

- The deterministic proof uses `FakeRuntime`. It does not prove real ACP/CLI behavior; the
  `app/test/e2e.ts` full gate covers real inference and the ACP provider, and
  `app/test/core.test.ts` covers real ACP and CLI fixtures.
- A rendered task row alone is not durable state. Read `/v1/tasks/{id}` and its runs after the
  UI action.
- The UI refreshes immediately after an answer and again after 400 ms. Do not treat a single
  pre-run refresh as proof that the task stayed blocked.
- Attention answers are owner-trust inputs. Do not inject an answer through a test-only setter.
- `FakeRuntime` returns `blocked` for a prompt containing `ASK` until an owner input is in the
  brief. Use the exact `ASK:` prefix when driving this journey.
- The full gate writes `app/test/last-run.log`; preserve it and do not run two full gates
  concurrently.
