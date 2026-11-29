import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Symmetric vault for secrets at rest. The key is 32 bytes from
 * `OBOT_VAULT_KEY` (base64) or a 0600 keyfile created on first use. Every value
 * is AES-256-GCM sealed with a random nonce and the record id as additional
 * authenticated data, so a ciphertext moved to another record fails to open.
 */
export class SecretVault {
  readonly #key: Buffer;

  constructor(input: { key?: string; keyFile: string }) {
    this.#key = input.key ? decodeKey(input.key, "OBOT_VAULT_KEY") : loadOrCreateKey(input.keyFile);
  }

  seal(id: string, plaintext: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(`credential:${id}`));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ["v1", nonce.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(":");
  }

  open(id: string, sealed: string): string {
    const parts = sealed.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") throw new Error("unsupported sealed secret");
    const nonce = Buffer.from(parts[1]!, "base64url");
    const tag = Buffer.from(parts[2]!, "base64url");
    const ciphertext = Buffer.from(parts[3]!, "base64url");
    if (nonce.length !== 12 || tag.length !== 16) throw new Error("malformed sealed secret");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, nonce);
    decipher.setAAD(Buffer.from(`credential:${id}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  }

  /** Stable, non-reversible reference shown to clients instead of the secret. */
  static fingerprint(secret: string): string {
    return `sha256:${createHash("sha256").update(secret).digest("hex").slice(0, 32)}`;
  }
}

function decodeKey(value: string, label: string): Buffer {
  const key = Buffer.from(value.trim(), "base64");
  if (key.length !== 32) throw new Error(`${label} must be 32 bytes, base64 encoded`);
  return key;
}

function loadOrCreateKey(path: string): Buffer {
  if (existsSync(path)) {
    const key = decodeKey(readFileSync(path, "utf8"), "vault keyfile");
    chmodSync(path, 0o600);
    return key;
  }
  const key = randomBytes(32);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${key.toString("base64")}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return key;
}
