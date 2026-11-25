# The camping demo: a skill, not server code

The server knows nothing about camping. It lists skill bundles, injects a
skill's `SKILL.md` into an agent's prompt, and stores generic profile memory.
The Reserve California catalog, parser and search live in the skill:

```
skills/skill_reserve_california/
  SKILL.md
  search.ts
  campgrounds.json
```

## Run

The agent must run the skill's script, so use a harness provider, not a pure
completion provider.

Server:

```sh
OBOT_SKILLS_ROOT=skills \
OBOT_PROVIDER=cli \
OBOT_CLI=opencode \
OBOT_WORKSPACE_ROOT=. \
bun run --cwd app server
```

Desktop app (the packaged bundle ships `skills/` next to the server binary):

```sh
OBOT_PROVIDER=cli OBOT_CLI=opencode open app/desktop/release/obot.app
```

Attach the skill to the coordinator once:

```sh
WS=$(curl -s http://127.0.0.1:8787/v1/workspaces | sed -n 's/.*"id":"\(ws_[^"]*\)".*/\1/p' | head -1)
COORDINATOR=$(curl -s "http://127.0.0.1:8787/v1/agents?workspace=$WS" | sed -n 's/.*"id":"\(agt_coord_[^"]*\)".*/\1/p' | head -1)
curl -X PUT "http://127.0.0.1:8787/v1/agents/$COORDINATOR/manifest" \
  -H 'content-type: application/json' \
  -d '{"skills":["skill_reserve_california"]}'
```

The manifest call preserves the existing subscriptions, plugins and handlers.

## 1. Ask

> I'm searching for camping 200 mi near 94901. I have a campervan (21")

The server adds two generic graph edges at message time:

- `me/has/campervan-21` — Owner has a campervan (21").
- `me/near/94901` — Owner is near 94901.

The path is `<entity>/<relation>/<object>`; the server does not know what a
vehicle, a home or a person is. `person` is just one projection over the same
graph (`GET /v1/memory/graph?root=person`), alongside `me`, `project` and any
other root the notes use.

It does not know what to do with the edges. If `OBOT_ENGAGE` is `suggest`
(default), it creates one generic follow-up task and a check trigger due at
`OBOT_ENGAGE_DELAY_MS`. The agent decides the question later.

## 2. The agent runs the skill

The coordinator's prompt contains the skill's `SKILL.md`. The agent runs:

```sh
bun skills/skill_reserve_california/search.ts --zip 94901 --radius 200 --length 21
```

The script prints JSON with campsites within 200 miles that fit a 21-ft rig.
The agent turns that into the reply. The server never imports `search.ts` or
`campgrounds.json`.

## 3. Memory and motivation are separate

The facts are durable notes with citations. The follow-up is a durable task plus
a `check` trigger. The *what to ask* is fixed when the memory forms; the trigger
only wakes it later. `OBOT_ENGAGE=off` stores facts without a follow-up;
`OBOT_ENGAGE=act` wakes immediately.

## 4. Skills can be created

A skill is just a directory with `SKILL.md`. An agent with write access can
create one during a run:

```sh
mkdir -p skills/skill_reserve_california
# write SKILL.md, search.ts, campgrounds.json
```

`GET /v1/skills` lists it immediately. Attach it to an agent and the next run
injects it. The server's only role is discovery and injection.

## 5. Keep skills in git

`OBOT_SKILLS_ROOT` also accepts a local git repository or a remote URL, with an
optional `#ref`:

```sh
OBOT_SKILLS_ROOT=git@github.com:acme/obot-skills.git#main \
OBOT_SKILLS_CACHE=.obot/skills-cache \
bun run --cwd app server
```

A URL is cloned into `OBOT_SKILLS_CACHE`; a local path that contains `.git` is
read in place, never modified. `GET /v1/skills` returns the commit the bundles
were read from, and `GET /v1/skills?refresh=1` fetches and hard-resets the clone
before listing. The cache is disposable: delete it and the next start reclones.

History, review and rules stay in the owner's repository. Git hooks run when the
owner commits there; cloning never runs them.

## What is real and what is demo

- The ledger, notes, citations, check trigger, task and consolidation are real.
- The skill bundle is a local demo catalog. Availability is not live; the
  script says so.
- The server has no camping constants, parsers or search code.
