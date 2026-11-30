import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
} from "node:crypto";
import type { Database } from "bun:sqlite";
import { systemClock, type Clock } from "./clock.ts";
import type { Keychain } from "./keychain.ts";
import type { Ledger } from "./ledger.ts";

/**
 * Device pairing for a native app (or a second host) without a shared secret in
 * the URL. The QR carries a one-time code, the server's X25519 public key and
 * its fingerprint. The app sends its own public key; both sides derive the same
 * AES-256-GCM key, so discovery and relay services only ever see ciphertext.
 *
 * This module is transport-neutral. The HTTP accept route proves the handshake;
 * a native client can then use the derived key for sealed frames over any
 * transport (direct, tunnel or relay).
 */
export interface PairingOffer {
  id: string;
  code: string;
  expiresAt: string;
  /** `obot://pair?...` URI to render as a QR code. */
  qr: string;
  publicKey: string;
  fingerprint: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  publicKey: string;
  fingerprint: string;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
}

export interface PairingAccepted {
  device: PairedDevice;
  serverPublicKey: string;
  /** HMAC over the handshake, keyed by the derived key. */
  proof: string;
  /** Bearer credential for the normal API until the sealed transport lands. */
  token: string;
}

export interface SealedFrame {
  nonce: string;
  box: string;
}

const INFO = "obot-pair-v1";
const DEFAULT_TTL_MS = 10 * 60_000;
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const DEVICE_ID = /^dev_[a-f0-9]{20}$/;

export class PairingError extends Error {
  constructor(readonly code: "bad_code" | "expired" | "used" | "bad_key" | "not_found", message: string) {
    super(message);
    this.name = "PairingError";
  }
}

function b64url(value: Buffer): string {
  return value.toString("base64url");
}

function codeHash(code: string): Buffer {
  return createHash("sha256").update(`obot-pair-code:${code}`).digest();
}

function fingerprint(publicKey: string): string {
  const hex = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16).toUpperCase();
  return hex.match(/.{4}/g)?.join("-") ?? hex;
}

function rawPublic(key: ReturnType<typeof createPublicKey>): string {
  const jwk = key.export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new PairingError("bad_key", "not an X25519 public key");
  return jwk.x;
}

function deriveKey(shared: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, salt, Buffer.from(INFO), 32));
}

/** Client-side helper: derive the same key the server computed at accept. */
export function deriveClientKey(input: {
  privateKey: ReturnType<typeof createPrivateKey>;
  serverPublicKey: string;
  code: string;
}): Buffer {
  const server = createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: input.serverPublicKey },
    format: "jwk",
  });
  return deriveKey(diffieHellman({ privateKey: input.privateKey, publicKey: server }), codeHash(input.code));
}

export function proofFor(key: Buffer, code: string): string {
  return b64url(createHmac("sha256", key).update(`server:${codeHash(code).toString("hex")}`).digest());
}

/** AES-256-GCM. The relay sees only nonce and box. */
export function seal(key: Buffer, plaintext: string | Buffer, aad?: string): SealedFrame {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const box = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final(), cipher.getAuthTag()]);
  return { nonce: b64url(nonce), box: b64url(box) };
}

export function open(key: Buffer, frame: SealedFrame, aad?: string): Buffer | undefined {
  try {
    const nonce = Buffer.from(frame.nonce, "base64url");
    const box = Buffer.from(frame.box, "base64url");
    if (nonce.length !== 12 || box.length < 16) return undefined;
    const cipher = createDecipheriv("aes-256-gcm", key, nonce);
    if (aad) cipher.setAAD(Buffer.from(aad));
    cipher.setAuthTag(box.subarray(box.length - 16));
    return Buffer.concat([cipher.update(box.subarray(0, box.length - 16)), cipher.final()]);
  } catch {
    return undefined;
  }
}

interface DeviceRow {
  id: string; name: string; public_key: string; key_hash: string; key_salt?: string | null; token_hash: string;
  created_at: string; last_seen_at: string | null; revoked_at: string | null;
}

function toDevice(row: DeviceRow): PairedDevice {
  return {
    id: row.id,
    name: row.name,
    publicKey: row.public_key,
    fingerprint: fingerprint(row.public_key),
    createdAt: row.created_at,
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
  };
}

export class PairingService {
  readonly #db: Database;
  readonly #private: ReturnType<typeof createPrivateKey>;
  readonly #public: string;
  readonly #clock: Clock;

  constructor(
    private readonly ledger: Ledger,
    private readonly options: {
      publicUrl: string;
      ttlMs?: number;
      /** Where the identity private key lives. The database keeps only the public half. */
      keychain?: Keychain;
      /** Keychain account name; one server identity per service. */
      identityAccount?: string;
      /** Injectable time: pairing codes expire against this clock. */
      clock?: Clock;
    },
  ) {
    this.#db = ledger.db;
    this.#clock = options.clock ?? ledger.clock ?? systemClock;
    const row = this.#db.query("SELECT public_key, private_key FROM server_identity WHERE id = 1").get() as
      | { public_key: string; private_key: string } | null;
    const account = options.identityAccount ?? "server-identity";
    const keychain = options.keychain;

    // Without a keychain the key stays in the database, which the docs call a
    // limit. With one, a legacy plaintext key is moved out on first boot.
    let secret: { x: string; d: string } | undefined;
    if (keychain) {
      const stored = keychain.get(account);
      if (stored) {
        try {
          const parsed: unknown = JSON.parse(stored);
          if (parsed && typeof parsed === "object" && typeof (parsed as { d?: unknown }).d === "string") {
            const value = parsed as { x?: unknown; d: string };
            secret = { x: typeof value.x === "string" ? value.x : row?.public_key ?? "", d: value.d };
          }
        } catch {
          secret = undefined;
        }
      }
      if (!secret && row?.private_key) {
        secret = { x: row.public_key, d: row.private_key };
        keychain.set(account, JSON.stringify(secret));
        this.#db.query("UPDATE server_identity SET private_key = '' WHERE id = 1").run();
      }
      // The database says the key is in the keychain (`private_key` is empty)
      // but it is not there. Rotating silently would invalidate every paired
      // device without saying so, so boot stops instead.
      if (!secret && row && row.private_key === "") {
        throw new Error(
          `server identity key is missing from the ${keychain.kind} keychain (account "${account}"). ` +
          "Restore it, or delete the database to start a new identity and re-pair every device.",
        );
      }
    }

    if (secret && secret.x) {
      this.#public = secret.x;
      this.#private = createPrivateKey({ key: { kty: "OKP", crv: "X25519", x: secret.x, d: secret.d }, format: "jwk" });
      // The keychain is authoritative; the row is a cache for discovery, so keep
      // it pointing at the same key instead of letting the two drift apart.
      if (!row) {
        this.#db.query("INSERT INTO server_identity (id, public_key, private_key, created_at) VALUES (1, ?, '', ?)")
          .run(secret.x, this.#clock.now());
      } else if (row.private_key !== "" || row.public_key !== secret.x) {
        this.#db.query("UPDATE server_identity SET public_key = ?, private_key = '' WHERE id = 1").run(secret.x);
      }
      return;
    }
    if (row && !keychain) {
      this.#public = row.public_key;
      this.#private = createPrivateKey({ key: { kty: "OKP", crv: "X25519", x: row.public_key, d: row.private_key }, format: "jwk" });
      return;
    }

    const pair = generateKeyPairSync("x25519");
    const priv = pair.privateKey.export({ format: "jwk" }) as { x?: string; d?: string };
    const pub = pair.publicKey.export({ format: "jwk" }) as { x?: string };
    if (!priv.x || !priv.d || !pub.x) throw new Error("x25519 key generation failed");
    this.#public = pub.x;
    this.#private = pair.privateKey;
    keychain?.set(account, JSON.stringify({ x: priv.x, d: priv.d }));
    const stored = keychain ? "" : priv.d;
    this.#db.query(
      "INSERT INTO server_identity (id, public_key, private_key, created_at) VALUES (1, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET public_key = excluded.public_key, private_key = excluded.private_key",
    ).run(pub.x, stored, this.#clock.now());
  }

  get publicKey(): string {
    return this.#public;
  }

  get fingerprint(): string {
    return fingerprint(this.#public);
  }

  offer(input: { name?: string; ttlMs?: number } = {}): PairingOffer {
    const id = `pair_${randomBytes(10).toString("hex")}`;
    const code = Array.from(randomBytes(8), (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
    const now = new Date(this.#clock.ms());
    const expiresAt = new Date(now.getTime() + (input.ttlMs ?? this.options.ttlMs ?? DEFAULT_TTL_MS)).toISOString();
    this.#db.query(
      "INSERT INTO pairing_codes (id, code_hash, name, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, NULL)",
    ).run(id, codeHash(code).toString("hex"), input.name?.trim() || "New device", now.toISOString(), expiresAt);
    const params = new URLSearchParams({
      v: "1",
      u: this.options.publicUrl,
      c: code,
      k: this.#public,
      f: this.fingerprint,
    });
    return {
      id,
      code,
      expiresAt,
      qr: `obot://pair?${params.toString()}`,
      publicKey: this.#public,
      fingerprint: this.fingerprint,
    };
  }

  accept(input: { code: string; publicKey: string; name?: string }): PairingAccepted {
    if (!/^[a-z2-9]{8}$/.test(input.code)) throw new PairingError("bad_code", "pairing code is invalid");
    let clientKey: ReturnType<typeof createPublicKey>;
    try {
      clientKey = createPublicKey({
        key: { kty: "OKP", crv: "X25519", x: input.publicKey },
        format: "jwk",
      });
    } catch {
      throw new PairingError("bad_key", "publicKey must be an X25519 public key");
    }

    const hash = codeHash(input.code).toString("hex");
    const row = this.#db.query("SELECT * FROM pairing_codes WHERE code_hash = ?").get(hash) as
      | { id: string; name: string; created_at: string; expires_at: string; used_at: string | null } | null;
    if (!row) throw new PairingError("bad_code", "pairing code is invalid");
    if (row.used_at) throw new PairingError("used", "pairing code was already used");
    if (row.expires_at <= this.#clock.now()) throw new PairingError("expired", "pairing code expired");

    const used = this.#db.query(
      "UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?",
    ).run(this.#clock.now(), hash, this.#clock.now());
    if (used.changes !== 1) throw new PairingError("used", "pairing code was already used");

    const key = deriveKey(diffieHellman({ privateKey: this.#private, publicKey: clientKey }), codeHash(input.code));
    const deviceId = `dev_${randomBytes(10).toString("hex")}`;
    const token = `obot_dev_${randomBytes(24).toString("base64url")}`;
    const deviceRow: DeviceRow = {
      id: deviceId,
      name: (input.name ?? row.name).trim().slice(0, 80) || "Device",
      public_key: input.publicKey,
      key_hash: createHash("sha256").update(key).digest("hex"),
      key_salt: codeHash(input.code).toString("hex"),
      token_hash: createHash("sha256").update(token).digest("hex"),
      created_at: this.#clock.now(),
      last_seen_at: null,
      revoked_at: null,
    };
    this.#db.query(
      "INSERT INTO paired_devices (id, name, public_key, key_hash, key_salt, token_hash, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
    ).run(
      deviceRow.id, deviceRow.name, deviceRow.public_key, deviceRow.key_hash,
      deviceRow.key_salt!, deviceRow.token_hash, deviceRow.created_at,
    );

    return {
      device: toDevice(deviceRow),
      serverPublicKey: this.#public,
      proof: proofFor(key, input.code),
      token,
    };
  }

  devices(): PairedDevice[] {
    const rows = this.#db.query("SELECT * FROM paired_devices ORDER BY created_at DESC").all() as DeviceRow[];
    return rows.map(toDevice);
  }

  deviceForToken(token: string): PairedDevice | undefined {
    const hash = createHash("sha256").update(token).digest("hex");
    const row = this.#db.query(
      "SELECT * FROM paired_devices WHERE token_hash = ? AND revoked_at IS NULL",
    ).get(hash) as DeviceRow | null;
    return row ? toDevice(row) : undefined;
  }

  /**
   * Re-derive the device's AES key without storing it. The server keeps the
   * HKDF salt (a hash of the consumed code), never the code or the key itself.
   * Returns undefined for an unknown, revoked or pre-v19 device.
   */
  deriveDeviceKey(id: string): Buffer | undefined {
    if (!DEVICE_ID.test(id)) return undefined;
    const row = this.#db.query(
      "SELECT public_key, key_salt, revoked_at FROM paired_devices WHERE id = ?",
    ).get(id) as { public_key: string; key_salt: string | null; revoked_at: string | null } | null;
    if (!row || row.revoked_at || !row.key_salt) return undefined;
    try {
      const client = createPublicKey({
        key: { kty: "OKP", crv: "X25519", x: row.public_key },
        format: "jwk",
      });
      return deriveKey(
        diffieHellman({ privateKey: this.#private, publicKey: client }),
        Buffer.from(row.key_salt, "hex"),
      );
    } catch {
      return undefined;
    }
  }

  revoke(id: string): boolean {
    if (!DEVICE_ID.test(id)) return false;
    return this.#db.query(
      "UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    ).run(this.#clock.now(), id).changes === 1;
  }
}
