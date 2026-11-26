# Email intake without OAuth2 in obot

obot does not implement Google OAuth. An email source names a command that owns
its own auth and prints JSON. obot polls that command on an interval, turns new
messages into the shared envelope, and lets subscriptions decide who wakes.

This keeps refresh tokens, device codes and consent screens out of the ledger.
The command can be a CLI such as `gog`, a small IMAP script, or any program that
prints message JSON.

## Source shape

```json
{
  "kind": "gmail",
  "config": {
    "mailbox": "inbox",
    "command": ["gog", "inbox", "--json", "--limit", "{limit}", "--since", "{cursor}"],
    "pollMs": 300000
  }
}
```

- `{cursor}` is the last message timestamp obot delivered, or an empty string on
  the first poll.
- `{limit}` defaults to 50.
- `{mailbox}` is the configured mailbox.
- `pollMs` is the interval for this source; `OBOT_MAIL_POLL_MS` is the fallback.
- The cursor and the last error are stored on `config`, so a restart resumes
  without replaying old mail.

## Command output

An array, or `{ "messages": [...] }` / `{ "items": [...] }`:

```json
[
  {
    "id": "18f...",
    "from": "ada@example.com",
    "subject": "Launch date",
    "text": "Can we move the launch to Friday?",
    "at": "2026-11-25T09:12:00Z",
    "threadId": "18f...",
    "url": "https://mail.google.com/..."
  }
]
```

`from` may also be `{ "email": "..." }`; `text` may be `text`, `snippet` or
`body`; `at` may be `at`, `date` or `internalDate`.

## Create the source

```sh
curl -X POST http://127.0.0.1:8787/v1/sources \
  -H 'content-type: application/json' \
  -d '{
    "workspace": "ws_...",
    "kind": "gmail",
    "config": {
      "mailbox": "inbox",
      "command": ["gog", "inbox", "--json", "--limit", "{limit}", "--since", "{cursor}"],
      "pollMs": 300000
    }
  }'
```

Or use **Settings → Connections → Gmail**. The command field is the program that
prints JSON.

## Subscribe an agent

Add an event subscription to the agent that should see mail:

```sh
curl -X PUT "http://127.0.0.1:8787/v1/agents/$AGENT/manifest" \
  -H 'content-type: application/json' \
  -d '{
    "subscriptions": [{
      "id": "sub_email",
      "when": "e.source == \"'$SOURCE'\"",
      "mode": "candidate",
      "handler": "self",
      "goal": "Read this email and decide whether it needs a reply or a task."
    }]
  }'
```

`candidate` lets the router decide; `explicit` starts the task every time;
`observe` records context without starting work.

## Device auth and `gog`

If `gog` supports a device-code or loopback login, run its login once outside
obot. obot never sees the token: it only runs the command. If `gog` is not
installed, point `command` at any IMAP client that prints the same JSON, or use
an app password in the command's own config.

## Timer semantics

- One poll per active `gmail`/`email-imap` source per interval.
- A non-zero exit stores `lastError` on the source and skips that poll.
- Messages at or before the cursor are skipped.
- Duplicate message ids are dropped by the ambient loop's envelope idempotency
  key (`email:<id>`), so a retry is safe.
- The poller runs on the supervisor tick; it is not a second scheduler.

## What the agent gets

Each message becomes an `Envelope` with:

- `id`: `email:<message id>`
- `kind`: `message`
- `where`: `email:<mailbox>`
- `actor`: the sender address
- `threads`: `email:<thread id>` (or the message id)
- `text`: subject plus body, capped at 8 KB

Subscriptions and memory see the same text as any other ambient event, so the
agent can bridge it to an existing task, a person note, or a follow-up.

## Calendar, Drive and Notion

The same poller handles `calendar`, `drive` and `notion` sources. Any `{name}`
placeholder reads that source's config, so a connector can ask for `{calendar}`,
`{drive}`, `{database}` or `{query}` without a server change.

```json
{
  "kind": "calendar",
  "config": {
    "calendar": "primary",
    "command": ["gcal", "list", "--json", "--calendar", "{calendar}", "--after", "{cursor}"],
    "pollMs": 300000
  }
}
```

Items may use `title`, `description`, `start`, `organizer`, `htmlLink`,
`calendarId` (Calendar), `name`, `author`, `updatedAt`, `parentId` (Drive) or
`title`, `summary`, `pageId` (Notion). The envelope keeps the source label in
`where`, e.g. `calendar:primary` or `notion:database-id`, and a stable
`threads[0]` so a subscription can follow one calendar or database.

`OBOT_POLL_CMD` is the generic fallback command; `OBOT_MAIL_CMD` still works.
