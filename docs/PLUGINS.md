# Source plugins

The core has no GitHub, Slack, Gmail, Calendar, Drive or Notion code. A source
names a plugin; the plugin turns its own input into generic `ContextItem`s; the
core maps those items to envelopes and feeds the same ambient loop, tasks and
memory as any other context.

That boundary is deliberate. The core owns durability, idempotency, the cursor,
the link gate and the room turn. A plugin owns auth, payload shapes, polling
commands and identity.

## Interface

`app/server/plugin.ts` defines the only contract:

```ts
interface ContextItem {
  id: string;          // idempotency key inside the plugin
  text: string;        // the context; never interpreted by the core
  kind?: string;       // free label, e.g. "message", "event", "page"
  where?: string;      // plugin-local scope
  actor?: string;
  isBot?: boolean;
  at?: string;         // ISO; also the poll cursor
  url?: string;
  threads?: string[];  // plugin-local thread keys
  data?: Record<string, unknown>; // ignored by the core
  observation?: {      // optional completion evidence, written as a task observation
    contract: "ci-green" | "pr-approved" | "pr-merged";
    ref?: string;      // task branch or obot.branch / obot.pr value
    text?: string;
  };
}

interface SourcePlugin {
  id: string;
  name: string;
  mode: "poll" | "push" | "channel";
  config?: Array<{ key: string; label?: string; placeholder?: string; required?: boolean; secret?: boolean; type?: "string" | "number" | "argv" }>;
  command?: string[];   // default argv for poll mode
  poll?(input: { stdout: string; config: Record<string, unknown>; cursor?: string }): ContextItem[];
  ingest?(input: { body: Record<string, unknown>; config: Record<string, unknown> }): ContextItem[] | undefined;
  channel?(input: { body: Record<string, unknown>; config: Record<string, unknown> }): { handle: string; text: string; messageId?: string } | { ignored: string };
  sample?(config: Record<string, unknown>): Record<string, unknown>;
  validate?(config: Record<string, unknown>): string[] | void;
}
```

## Loading

A plugin is a `.ts` or `.js` module in `OBOT_PLUGINS_DIR` (default `plugins/`).
It exports the object as default or as `plugin`. The server scans the directory
at boot and registers every module. Duplicate or malformed ids fail loudly.

The repository ships five connectors, none of them imported by the core:

| Plugin | Mode | What it does |
|---|---|---|
| `command` | poll | Runs a command that prints a JSON array of context items. |
| `webhook` | push | Accepts `{ text, ... }` or `{ items: [...] }`, including `observation`. |
| `github` | push | Turns a passed check into `ci-green`, an approval into `pr-approved`, and a merge into `pr-merged`; a failed run carries no evidence. |
| `slack` | channel | Recognizes a Slack message and returns sender, text and message id. |
| `gmail` | poll | Runs `clients/gmail.ts` against the Gmail REST API with `GMAIL_ACCESS_TOKEN` (`gmail.readonly`) and returns mail items. |

An `observation` is the only way an adapter verifies a completion contract. The
core matches it to every open task in the workspace whose `contracts` include
the kind and whose `worktree.branch` (or `obot.branch` / `obot.pr` env) equals
`ref`; with no `ref`, every matching open task gets the observation. A failed
check is context, not evidence, and never satisfies a contract.

## Gmail

`plugins/gmail.ts` + `app/clients/gmail.ts` poll a mailbox without storing the
provider token in the ledger:

```sh
export GMAIL_ACCESS_TOKEN=...        # scope gmail.readonly
# then create a source with plugin "gmail" and config { query, pollMs, limit }
```

The CLI asks for `maxResults` and a `q` built from the source `query` plus
`after:<epoch>` when a cursor exists, fetches metadata for each id, and prints
the generic item array. Subject and snippet become `text`, `From` becomes
`actor`, `internalDate` becomes `at` (the cursor), and the thread id becomes a
thread key. A missing token or a rejected request exits non-zero with a clear
message, which the poller records as `lastError` instead of reporting an empty
poll. Set `GMAIL_API_BASE` only for a proxy or the loopback stub in tests.

## Poll

The core runs `source.config.command` on `source.config.pollMs` and passes stdout
to `plugin.poll`. Any `{name}` placeholder reads the source config; the core only
supplies `{cursor}` and `{limit}` defaults. The plugin returns items; the core
maps each item to an envelope and advances the cursor to the newest `at`.

A command can be a CLI that owns its own OAuth/device flow, a small script, or
any program that prints JSON. obot never stores the provider token.

The `command` plugin expects the generic item shape:

```json
[
  {
    "id": "m1",
    "text": "Deploy finished",
    "kind": "message",
    "where": "inbox",
    "actor": "ada@example.com",
    "at": "2026-01-01T00:00:00Z",
    "threads": ["t1"],
    "url": "https://example.com/m1"
  }
]
```

A domain-specific payload belongs in a domain plugin, not in this parser.

## Push

`POST /v1/sources/{id}/ingest` hands the body to `plugin.ingest`. If the plugin
has no `ingest`, the core accepts a generic `{ text, kind, where, ... }` body.
Multiple items in one body are delivered in order.

## Channel

A channel plugin identifies a sender and text. The core checks the source
allowlist, then looks up a claimed link code for `(plugin, handle)`. Without a
link the response is `{ status: "link_required" }` and no agent runs. With a
link the text becomes a `channel:<plugin>` turn in that bot's DM; the reply is
returned to the bridge and also lands in the room Studio shows. `messageId`
makes a channel retry idempotent.

Link codes are generic: `POST /v1/channels/link` takes a workspace and plugin id,
`POST /v1/channels/link:claim` binds the code to a handle.

## API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/plugins` | list loaded plugins, their mode and config hints |
| `GET` | `/v1/sources?workspace=` | list sources (`plugin`, config, state) |
| `POST` | `/v1/sources` | create a source: `{ workspace, plugin, config }` |
| `POST` | `/v1/sources/{id}/ingest` | push input through the source's plugin |
| `GET` | `/v1/channels?workspace=` | list link codes |
| `POST` | `/v1/channels/link` | issue a code for a channel plugin |
| `POST` | `/v1/channels/link:claim` | bind the code to a handle |

## Tests

`app/test/core.test.ts` loads a plugin from a temporary directory, proves that a
plugin extends the core without a code change, covers poll cursors and generic
placeholders, and runs a channel plugin through the link gate and a real room
turn. The Studio e2e lists plugins, renders a plugin's config fields, creates a
source, sends a sample, claims a link and polls a local command into the ambient
loop.
