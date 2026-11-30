# Security policy

## Reporting

Email the maintainer privately rather than opening a public issue. Include the
version, the deployment mode (loopback, LAN, remote, overlay) and a minimal
reproduction. Expect an acknowledgement within a few days.

## Supported versions

The `main` branch is supported. Tagged releases are supported until the next
minor tag.

## What obot assumes

- One owner. Workspaces are a product boundary, not a tenancy boundary. Do not
  expose one server to untrusted users.
- The host disk is trusted. The ledger and the server identity key are stored
  in SQLite; protect the file with OS permissions and full-disk encryption.
- A non-loopback bind is a deliberate exposure. It requires `OBOT_TOKEN` unless
  `OBOT_ALLOW_INSECURE=1` is set.
- TLS terminates at a reverse proxy or an overlay. obot speaks plain HTTP.
- Pairing codes are one-time and expire. The accept route is rate limited, but
  it is still an open endpoint by design.

## Known limits

- The server identity private key lives in the OS keychain (`security` on
  macOS, `secret-tool` on Linux), or in a 0600 `identity.key` file beside the
  database when neither exists. The ledger stores only the public half. If the
  keychain entry is lost, boot stops rather than rotating silently; delete the
  database and re-pair to start a new identity. `OBOT_KEYCHAIN=file` forces the
  file store.
- A paired device token is still a full owner bearer token on the normal API;
  the sealed WebSocket is an additional transport, not yet the only one. Revoke
  devices you no longer use.
- Relay mode (`app/relay.ts`) forwards sealed frames between a host and one
  paired device. It parses no payload, stores no frame and writes no log body;
  its snapshot exposes room ids, roles and counters only. A room accepts one peer
  per role, drops frames that arrive before both peers exist instead of buffering
  them, and closes an oversized frame. Run it with TLS (`wss://`) when exposed.
- Tokens can be scoped to workspaces (`workspaces: ["ws_…"]`). A scoped token
  must name its workspace on every request — in the path, the query or the
  body, or through a resource id — and is refused (403) otherwise, including on
  the shared event and session streams, which need the owner token. There is
  one owner per server: scoping limits a token, it does not create tenants.
- There is no multi-tenant isolation, SSO, OAuth or audit export. Credentials in
  `/v1/credentials` are sealed with AES-256-GCM and the key is kept in
  `OBOT_VAULT_KEY` or a 0600 keyfile outside the database; source secrets are
  still readable by the server process that resolves them.
- `/.well-known/obot.json` is public by design: it carries the endpoint, public
  key and fingerprint only. Relay and torrent-style discovery are design-only;
  no third-party service is contacted.

## Telemetry

obot sends no telemetry. There is no analytics SDK, crash reporter, usage ping
or update check. The only outbound traffic is what you configure: the model
provider, source plugins you enable, outbound webhooks you register, and the
LLM endpoints named in `OBOT_LITELLM_BASE` / `OBOT_OPENAI_BASE`. A webhook
receives the full published event for the types it subscribes to, so treat the
endpoint as trusted to hold workspace data; delivery bodies are signed, never
encrypted. Server logs stay on the host.

Any future telemetry must be opt-in, documented here, and must not carry
prompts, memories, workspace names or credentials. Until then, the absence of
telemetry is the setting.

## Hardening checklist

1. Bind `127.0.0.1` and use an overlay, or put a TLS proxy in front.
2. Set `OBOT_TOKEN` and `OBOT_AUTH=required`.
3. Set `OBOT_PUBLIC_URL` to the address clients use.
4. Keep the database and `OBOT_TOKEN` out of backups you do not control.
5. Revoke paired devices from Settings → Devices when a device is lost.

See [`DEPLOYMENT.md`](DEPLOYMENT.md) and [`NATIVE-APP.md`](NATIVE-APP.md) for the
threat model and the pairing protocol.
