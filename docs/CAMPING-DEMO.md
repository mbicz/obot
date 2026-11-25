# The camping demo: memory, motivation and a skill

This is a two-minute demo that proves three claims at once:

1. The agent infers durable profile facts from ordinary language, with citations.
2. It forms the intention to follow up at memory time, not when the follow-up fires.
3. A dream cycle turns a repeated manual operation into a skill.

## Run

```sh
OBOT_PROVIDER=litellm \
OBOT_ENGAGE=suggest \
OBOT_ENGAGE_DELAY_MS=120000 \
bun run --cwd app server
```

`OBOT_ENGAGE` is the engagement level:

| Value | Behaviour |
|---|---|
| `off` | Store facts, never schedule a follow-up. |
| `suggest` | Store facts and schedule a durable check that asks later (default). |
| `act` | Store facts and wake the follow-up immediately. |

`OBOT_ENGAGE_DELAY_MS` is how long the agent waits before it brings the topic up
again. Use `120000` for a demo, `86400000` for a real day.

## 1. Ask

In the Lobby:

> I'm searching for camping 200 mi near 94901. I have a campervan (21")

The agent answers from the Reserve California demo catalog: campsites within
200 miles of San Rafael that accept a 21-foot rig, with distance, hookups and a
link. It also says what it saved.

## 2. Watch the memory form

Open **Memory**. Three facts appear immediately, each citing the owner message:

- `person/vehicle` — Owns a 21-ft campervan.
- `person/home` — Lives near ZIP 94901 (San Rafael, CA).
- `person/leisure` — Looks for camping within 200 mi of home.

The citation chip is the ledger entry that produced the fact. This is inferred
at message time, not when a later question is asked.

## 3. Show the decoupled intention

Open **Schedules & triggers**. A `check` trigger is already there:

> New profile: 21-ft campervan near San Rafael, CA; ask about leisure ideas.

It points at a durable task with the goal of asking whether the owner wants
campsite or hiking ideas, and it has a due time set when the memory was written.
The owner did not ask for this. When the due time arrives, the ambient loop adds
the check to the task and wakes the coordinator; the question lands in **Needs
you** (or the task timeline). Nothing about the question is computed at fire
time — the *what* was inferred when the memory formed.

## 4. Dream turns the manual search into a skill

Open **Memory** and press **Dream now**. The dream cycle sees the observation
`manual campsite search: ZIP 94901, 200 mi, 21-ft campervan` and stages a skill:

> Skill: campsite search. When the owner asks for campsites near home, use the
> Reserve California adapter with the saved home ZIP and vehicle length, filter
> by radius and max RV length, and cite the profile notes. Prefer parks with
> hookups for a campervan.

Adopt it. The note is pinned, path `skill/campsite-search`, and cites the manual
search observation. The next search can follow the instruction instead of being
manual.

## What is real and what is demo

- The ledger, notes, citations, check trigger, task, attention and consolidation
  are real durable rows.
- The Reserve California catalog is a local demo adapter: distances and rig
  limits are representative, availability is not live. The reply says so.
- The skill is a pinned memory note with instructions, not a packaged
  `SKILL.md` bundle. That is the smallest honest step; packaging skills is a
  later slice.
