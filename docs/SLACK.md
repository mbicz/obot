# Slack plugin: linked DMs become room turns

Slack is an example **channel plugin**, not a core kind. The core has no Slack
code; `plugins/slack.ts` only recognizes a Slack message and returns the sender,
text and message id. Everything else — the link gate, the DM room, the durable
turn — is generic.

## Flow

1. **Connect the Slack source.** Settings → Connections → pick `slack`, set
   `channel`, connect. The ingest URL is `POST /v1/sources/{id}/ingest`.
2. **Generate a link code.** Settings → Channels → *Generate link code* calls
   `POST /v1/channels/link` with `{ workspace, plugin: "slack" }`. The code looks
   like `obot-1a2b3c4d` and expires after 15 minutes.
3. **Claim it.** `POST /v1/channels/link:claim` with `{ code, handle }`, where
   `handle` is the Slack user id (`U…`). A code is single-use.
4. **Send the event.** Slack's `message` event goes to the ingest URL. The plugin
   returns `{ handle, text, messageId }`; the core:

   - ignores bot messages and empty text (the plugin returns `ignored`);
   - returns `{ status: "link_required", plugin: "slack" }` for an unlinked user;
   - otherwise submits the text as a `channel:slack` turn in the bot's DM and
     returns `{ status: "replied", workspace, room, agent, reply }`.

Slack retries an event with the same `ts`; the plugin includes `channel_ts` as
`messageId`, so the core derives one input id and the retry coalesces.

## Outbound

Posting the reply back to Slack needs `chat.postMessage` with the bot token. obot
does not store Slack tokens; the reply is returned in the HTTP response so a
bridge command (or a Slack app's own function) can post it. The same exchange is
already visible in Studio, so a bridge can be added without changing the ledger.

## Tests

`app/test/core.test.ts` loads the plugin from `plugins/`, covers the unlinked
rejection, single-use/expired/revoked codes, a real room round and an idempotent
retry. The Studio e2e issues a code in Settings, claims it and sends a Slack
event through a real source ingest.
