# Native app plan: pairing, transport and discovery

Goal: an iPhone/Android app talks to an obot server the owner runs, without a
hosted account and without a third party ever seeing workspace data. Pairing is
an encrypted handshake started by a QR code. After pairing, traffic is sealed
end-to-end. Discovery, if used, sees only a rendezvous record.

This document is a plan plus the first implemented slice: the pairing handshake
and sealed-frame primitives in `app/server/pairing.ts`, the QR payload, and the
device list/revocation API.

## Topologies

| Path | How it connects | What a third party sees |
|---|---|---|
| Same LAN | mDNS/known host + port | nothing beyond LAN metadata |
| Remote host | DNS + TLS reverse proxy, or port-forward | TLS metadata only |
| Zero-trust overlay | Tailscale/WireGuard address | overlay metadata only |
| Relay | server dials out; app connects to relay | ciphertext + sizes/timing |
| DHT / torrent-style discovery | rendezvous record only | public key, endpoint, expiry; no data |

Start with LAN/direct and a TLS remote host. Add an overlay next. A relay and DHT
discovery are optional, and only after the sealed transport is proven.

## Pairing (implemented)

1. The owner opens **Settings → Devices → Pair a device**. The server creates a
   one-time code (10-minute TTL, stored hashed) and returns:
   `obot://pair?v=1&u=<endpoint>&c=<code>&k=<server X25519 public key>&f=<fingerprint>`.
   The Studio can show this URI; the native app renders it as a QR code.
2. The app generates an X25519 key pair and posts `{ code, publicKey, name }` to
   `POST /v1/pairings/accept`. That route is open by design: the one-time code is
   the credential. It is single-use and expires.
3. Both sides compute
   `HKDF-SHA256(X25519(shared), salt=SHA256(code), info="obot-pair-v1")`.
   The server returns its public key, an HMAC proof over the handshake and a
   device token. The app verifies the proof and the fingerprint from the QR.
4. The server stores the device's public key, a hash of the derived key and a
   hash of the token. The token is a normal bearer credential until the sealed
   transport lands. Revoking the device stops it immediately.
5. The app stores the derived key and device token in Keychain/Keystore. The QR
   code is never stored.

Properties:

- The QR carries no bearer token and no workspace id.
- A wrong, expired or reused code fails.
- The proof authenticates the server; the fingerprint from the QR authenticates
  the key the app is talking to.
- The derived key is 256 bits; frames are AES-256-GCM with a random 12-byte
  nonce and an auth tag.

## Sealed transport

The next slice is a transport that carries sealed frames over WebSocket (or HTTP
for one-shot calls). A frame is `{ nonce, box }`; the plaintext is a small
envelope:

```json
{ "seq": 7, "method": "GET", "path": "/v1/feed", "body": { } }
```

- Replay protection: a monotonically increasing `seq` per direction, plus a
  timestamp window. A repeated or old frame is dropped.
- Streaming: each SSE/AHP event becomes one sealed frame with the same `seq`
  stream; the relay cannot read topics or text.
- Session resumption: the app keeps the last acknowledged `seq`; reconnect
  resumes without re-pairing.
- The server maps a sealed request to the same `route()` function and seals the
  response. Streaming and AHP need dedicated framed channels, not a generic proxy.
- The device token authenticates the channel before the first sealed frame; it
  never travels inside the plaintext.

A relay sees: connection metadata, frame sizes, timing and the device token (if
the channel authenticates at the relay). It never sees paths, text, memory or
task data.

## Discovery record

If a relay/DHT is used, its record is only:

```json
{
  "device": "dev_…",
  "publicKey": "<server X25519>",
  "endpoint": "<relay or direct address>",
  "expiresAt": "…",
  "signature": "<server signature over the above>"
}
```

No workspace, no token, no chat, no notes. Post-pairing traffic is sealed, so the
discovery service has nothing to read even if it stores the record.

## Threat model

| Threat | Mitigation |
|---|---|
| Someone photographs the QR | Code is single-use, expires in 10 minutes, shown only to the owner |
| MITM at accept | Server proof + QR fingerprint; the app aborts on mismatch |
| Relay reads traffic | AES-256-GCM sealed frames; relay sees ciphertext |
| Replay of frames | `seq` + timestamp window; auth tag |
| Lost device | Revoke in Settings; token and key hash stop resolving |
| Server key theft | Key is in the ledger; protect the host disk; rotate by re-pairing |
| Discovery scrape | Record has only public key/endpoint; no data |

## Native app

Recommended: two thin native clients over one protocol spec.

| Concern | iOS | Android |
|---|---|---|
| UI | SwiftUI | Kotlin + Jetpack Compose |
| Crypto | CryptoKit (`Curve25519`, `AES.GCM`) | Tink or JCA (`X25519`, `AES/GCM`) |
| QR | AVFoundation | ML Kit / CameraX |
| Secure storage | Keychain | Keystore |
| Background | BGTaskScheduler | WorkManager |
| Push | APNs (wake only) | FCM (wake only) |
| Transport | URLSessionWebSocketTask | OkHttp WebSocket |

React Native is an option for speed, but X25519/AES-GCM, QR scanning, secure
storage and background sync still need native modules, so the shared win is
mostly UI. A shared protocol module (TypeScript or a small C/Rust core) can be
used by both.

Push notifications are wake signals only: "a task needs you", never message
content. The app fetches and decrypts on demand.

## Phases

| Phase | Scope | Acceptance |
|---|---|---|
| P0 | Pairing + QR + device list/revoke (done) | Deterministic crypto tests; wrong/expired/reused codes fail; Studio shows the URI and devices |
| P1 | Sealed HTTP/WebSocket transport over LAN/direct | App and server exchange sealed requests; tampered/replayed frames rejected; relay sees no plaintext |
| P2 | Remote host over TLS or overlay | Same app connects through DNS/overlay; token + sealed channel; no port-forward required |
| P3 | Relay + discovery record | ✅ relay (`app/relay.ts`, 6 tests) forwards ciphertext, refuses a duplicate role, drops unpaired frames and forgets rooms on restart; ✅ discovery record contains only public key/endpoint |
| P4 | Native clients | iOS and Android pair by QR, keep a session, wake on push, revoke cleanly |

## Tests that must exist before a native client ships

- X25519/HKDF/AES-GCM vectors and a cross-language vector file.
- Pairing: wrong code, expired, reused, bad key, fingerprint mismatch.
- Frame: tamper, replay, out-of-order, reconnect/resume.
- Discovery: assert the record contains no workspace id, token, text or note id.
- Revocation: a revoked device's token and key fail on the next frame.

The server-side pairing tests already run in the compile gate. The sealed
transport and discovery tests belong in the same gate before any app binary is
released.
