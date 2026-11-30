# Deployment modes

obot has one server and any number of clients. The server owns the ledger; a
client (desktop, browser Studio, native app) connects over the network. The
following modes are supported or planned. Add the one you use to the deployment
record so the exposure is explicit.

| Mode | Server bind | Client | Exposure |
|---|---|---|---|
| Same machine | `127.0.0.1:8787` | desktop or local Studio | none |
| LAN | `0.0.0.0:8787` + `OBOT_TOKEN` | another machine on the LAN | LAN only; firewall the port |
| Remote host | `127.0.0.1:8787` behind a reverse proxy | `https://obot.example.com` | public DNS + TLS |
| Zero-trust overlay | overlay address (Tailscale, WireGuard) | any member device | overlay only |
| Relay | `bun app/relay.ts` (or the `relay` Compose service) | native app | ciphertext only |
| Desktop → remote | server elsewhere | `OBOT_REMOTE_API` + token | as above |

## Relay

A host behind NAT can keep an outbound WebSocket to a relay, and a paired device
connects to the same room. The relay is in `app/relay.ts` and forwards opaque
frames; it never parses, stores or logs a payload.

```sh
OBOT_RELAY_HOST=0.0.0.0 OBOT_RELAY_PORT=8788 bun run --cwd app relay
```

- The room id is the capability: `r_<48 hex>`, created by the host. A second
  connection in the same role is refused (409); a frame that arrives before both
  peers exist is dropped, not buffered.
- Frames are capped at 1 MiB (`maxFrameBytes` for an embedder). An oversized
  frame closes the sender with 1009.
- `GET /health` returns only `{"status":"ok","service":"obot-relay"}`. There is
  no room listing, no metrics endpoint and no database.
- Transport security is the sealed frame: AES-256-GCM with the sequence number
  as associated data. The relay can move or drop a frame, and cannot read,
  reorder, replay or edit one.
- Put the relay behind TLS (`wss://`) when it is reachable from the internet.
  The relay does not terminate TLS for you.

## Server

```sh
OBOT_HOST=0.0.0.0 \
OBOT_PORT=8787 \
OBOT_TOKEN="$(openssl rand -base64 32)" \
OBOT_AUTH=required \
OBOT_PUBLIC_URL=https://obot.example.com \
bun run --cwd app server
```

- `OBOT_HOST` defaults to `127.0.0.1`. Binding a non-loopback address without
  `OBOT_TOKEN` is refused unless `OBOT_ALLOW_INSECURE=1` is set explicitly.
- `OBOT_TOKEN` makes every request require a bearer token, except `/v1/health`,
  `/v1/me`, the public `/.well-known/obot.json` discovery record and the
  one-time `/v1/pairings/accept`.
- `OBOT_PUBLIC_URL` is advertised in pairing QR links. Set it to the DNS name or
  overlay address the client will use; the default is loopback.
- `OBOT_VAULT_KEY` is a 32-byte base64 key for sealed credentials. Without it,
  obot creates `vault.key` (0600) beside the database on first boot. Back up the
  key with the database; a copied database without the key cannot decrypt stored
  secrets. Keep the key out of the database directory in production, for example
  via a secret manager or a separate volume.
- `OBOT_PRICE_INPUT` and `OBOT_PRICE_OUTPUT` are USD per million tokens used to
  price each reply for budgets (defaults `3` and `15`). Set them to your
  provider's prices, or to `0` for a self-hosted model. Budgets are set per
  workspace with `PATCH /v1/workspaces/{id}` or in Settings → Usage; spend
  resets on the first day of each UTC month.
- Outbound webhooks are registered with `POST /v1/webhooks` (or Settings →
  Outbound webhooks). The response carries the signing secret once; receivers
  verify `webhook-signature` as `v1,<base64 HMAC-SHA256(secret, "<id>.<timestamp>.<body>")>`.
  Deliveries retry with backoff and stay visible at `GET /v1/outbox`.
- The server identity private key is kept in the OS keychain by default
  (`security` on macOS, `secret-tool` on Linux) and in `identity.key` (0600)
  beside `OBOT_DB` when no keychain exists. `OBOT_KEYCHAIN=macos|secret-service|file`
  forces one. Back up that key with the database: without it every paired
  device must pair again.
- Every write honours `Idempotency-Key` (72 hours). Retry a failed request with
  the same key instead of inventing a new one, and the effect stays single.
- TLS belongs at a reverse proxy (Caddy, nginx, Tailscale Serve) or an overlay.
  obot speaks plain HTTP and expects the proxy to terminate TLS.

## Clients

### Desktop against a remote server

```sh
OBOT_REMOTE_API=https://obot.example.com \
OBOT_REMOTE_TOKEN=... \
open obot.app
```

The desktop still starts its local Studio shell and proxies `/v1` and `/ahp` to
the remote API. The token is passed to the Studio as a query token; save it in
Settings → **Servers** to keep it across launches.

### Browser Studio against a remote server

- `?api=https://obot.example.com&ahp=wss://obot.example.com/ahp&token=…`, or
- Settings → **Servers** → add a profile, **Use**, reload.

The Studio stores server profiles in `localStorage`. A profile is a base URL and
an optional token; no third party is involved.

## Security rules

- Never bind `0.0.0.0` without a token and a firewall.
- Prefer an overlay or a TLS proxy over a raw port-forward.
- Pairing codes are one-time, expire in 10 minutes and are stored hashed. The
  open accept route is rate limited to 10 attempts per minute per address.
- A native client derives an X25519 key at pairing and seals frames with
  AES-256-GCM. A relay or discovery service sees only ciphertext and metadata.
- `/.well-known/obot.json` carries the endpoint, public key and fingerprint. It
  never carries a workspace, owner, device or token.
- A paired device may open `/sealed?device=<id>&token=<device token>`. Frames are
  `{seq, nonce, box}`; the sequence is authenticated, so replay, gaps and edits
  close the socket (`1008`). The relay cannot read the payload.
- Revoke a device from Settings → Devices; its token stops resolving and its
  sealed key can no longer be derived immediately.

## Verification

The app e2e starts a second server with `OBOT_AUTH=required`, checks that health
stays open, unauthenticated management requests get `401`, the owner token gets
`200`, pairing accept works without a bearer token, and a non-loopback bind
without a token exits non-zero. The Studio e2e saves a server profile and
activates it.
