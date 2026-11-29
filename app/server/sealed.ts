import { open, seal } from "./pairing.ts";

/**
 * Sealed device frames.
 *
 * A paired device and the server share an AES-256-GCM key derived during the
 * QR handshake. Every frame carries a monotonic sequence number in the clear
 * and uses it as associated data, so a relay can forward the bytes but cannot
 * reorder, replay, drop-in or edit them undetected. Plaintext never reaches the
 * transport.
 *
 * The sequence is per direction. A channel accepts exactly `recv + 1`; a gap,
 * repeat or rewind closes the socket instead of buffering.
 */
export interface WireFrame {
  seq: number;
  nonce: string;
  box: string;
}

export type SealedRequest = {
  id?: string | number;
  method: string;
  params?: unknown;
};

export type SealedReply = {
  id?: string | number;
  result?: unknown;
  error?: { code: string; message: string };
};

export type SealedRole = "server" | "device";

export class SealedChannel {
  #send = 0;
  #recv = 0;
  readonly #out: "s2c" | "c2s";
  readonly #in: "s2c" | "c2s";

  constructor(readonly key: Buffer, readonly deviceId: string, readonly role: SealedRole = "server") {
    this.#out = role === "server" ? "s2c" : "c2s";
    this.#in = role === "server" ? "c2s" : "s2c";
  }

  get sent(): number {
    return this.#send;
  }

  get received(): number {
    return this.#recv;
  }

  /** Encrypt one server-to-device frame. */
  seal(payload: string): WireFrame {
    const seq = ++this.#send;
    return { seq, ...seal(this.key, payload, this.#aad(this.#out, seq)) };
  }

  /**
   * Decrypt one device-to-server frame. Returns the plaintext only when the
   * sequence is exactly the next expected value and the tag verifies.
   */
  open(frame: unknown): string | undefined {
    if (!frame || typeof frame !== "object") return undefined;
    const { seq, nonce, box } = frame as Partial<WireFrame>;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq !== this.#recv + 1) return undefined;
    if (typeof nonce !== "string" || typeof box !== "string") return undefined;
    const plaintext = open(this.key, { nonce, box }, this.#aad(this.#in, seq));
    if (!plaintext) return undefined;
    this.#recv = seq;
    return plaintext.toString("utf8");
  }

  #aad(direction: "s2c" | "c2s", seq: number): string {
    return `obot-seal:v1:${this.deviceId}:${direction}:${seq}`;
  }
}

/** Parse a wire frame without accepting extra shapes. */
export function parseWireFrame(value: unknown): WireFrame | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { seq, nonce, box } = value as Record<string, unknown>;
  if (typeof seq !== "number" || typeof nonce !== "string" || typeof box !== "string") return undefined;
  return { seq, nonce, box };
}

/** Validate an RPC envelope carried inside a sealed frame. */
export function parseSealedRequest(value: unknown): SealedRequest | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { id, method, params } = value as Record<string, unknown>;
  if (typeof method !== "string" || !method) return undefined;
  if (id !== undefined && typeof id !== "string" && typeof id !== "number") return undefined;
  return { ...(id !== undefined ? { id } : {}), method, ...(params !== undefined ? { params } : {}) };
}
