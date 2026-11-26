# Slack: linked DMs become room turns

Slack is a channel, not a second agent system. A Slack DM reaches a bot only
after the Slack user claims a one-time link code. The message then runs through
the same `ChatService` round as the web room, and the reply lands in that bot's
DM and is returned to the caller.

## Flow

1. **Connect the Slack source.** Settings → Connections → Slack creates a source
   with an ingest URL: `POST /v1/sources/{id}/ingest`.
2. **Generate a link code.** Settings → Slack → *Generate link code* calls
   `POST /v1/channels/link` with `{ workspace, system: "slack" }`. The code looks
   like `obot-1a2b3c4d` and expires after 15 minutes.
3. **Claim it.** `POST /v1/channels/link:claim` with `{ code, handle }`, where
   `handle` is the Slack user id (`U…`). A code is single-use. Settings has the
   same form for manual linking.
4. **Send the event.** Slack's `message` event goes to the ingest URL. The server
   reads `body.event` and:

   - ignores bot messages and empty text;
   - returns `{ status: "link_required" }` for an unlinked user;
   - otherwise submits the text as a `slack-dm` turn in the bot's DM and returns
     `{ status: "replied", workspace, room, agent, reply }`.

Slack retries an event with the same `ts`. The input id is derived from channel
and `ts`, so a retry coalesces onto the first turn instead of doubling it.

## Outbound

Posting the reply back to Slack needs `chat.postMessage` with the bot token. obot
does not store Slack tokens; the reply is returned in the HTTP response so a
bridge command (or a Slack app's own function) can post it. The same exchange is
already visible in Studio, so a bridge can be added without changing the ledger.

## API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/channels/link` | issue a one-time code for a workspace |
| `POST` | `/v1/channels/link:claim` | bind the code to a Slack user id |
| `GET` | `/v1/channels?workspace=` | list links, claimed or open |
| `DELETE` | `/v1/channels/{code}` | revoke a link |

## Tests

`app/test/core.test.ts` covers issue, single-use claim, expiry, revocation, the
unlinked rejection, a real room round, and idempotent retry. The Studio e2e
issues a code in Settings, claims it, and sends a Slack event through a real
source ingest.
