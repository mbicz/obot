/**
 * Public discovery record.
 *
 * This is everything a LAN scan, mDNS bridge or relay may learn before pairing:
 * the protocol version, the endpoint, the server's X25519 public key and its
 * fingerprint. It deliberately carries no workspace, owner, device, prompt,
 * room or token data. A relay or discovery service can point a client at the
 * server without learning anything about what the workspace contains.
 */
export interface DiscoveryRecord {
  v: 1;
  name: "obot";
  endpoint: string;
  publicKey: string;
  fingerprint: string;
  pairing: "qr";
  transports: string[];
}

export function discoveryRecord(input: {
  publicUrl: string;
  publicKey: string;
  fingerprint: string;
}): DiscoveryRecord {
  return {
    v: 1,
    name: "obot",
    endpoint: input.publicUrl.replace(/\/+$/, ""),
    publicKey: input.publicKey,
    fingerprint: input.fingerprint,
    pairing: "qr",
    transports: ["http", "ahp", "sealed"],
  };
}

/** The only keys a discovery record may expose. Used by the gate test. */
export const DISCOVERY_KEYS = [
  "v", "name", "endpoint", "publicKey", "fingerprint", "pairing", "transports",
] as const;
