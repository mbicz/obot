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

- The server identity private key is plaintext in SQLite. OS-keychain wrapping
  is planned; rotate by re-pairing after moving the database.
- A paired device token is a full owner bearer token until the sealed transport
  lands. Revoke devices you no longer use.
- There is no multi-tenant isolation, SSO, audit export or credential vault.
- Discovery and relay are design-only; no third-party service is contacted.

## Hardening checklist

1. Bind `127.0.0.1` and use an overlay, or put a TLS proxy in front.
2. Set `OBOT_TOKEN` and `OBOT_AUTH=required`.
3. Set `OBOT_PUBLIC_URL` to the address clients use.
4. Keep the database and `OBOT_TOKEN` out of backups you do not control.
5. Revoke paired devices from Settings → Devices when a device is lost.

See [`DEPLOYMENT.md`](DEPLOYMENT.md) and [`NATIVE-APP.md`](NATIVE-APP.md) for the
threat model and the pairing protocol.
