import { createPublicKey, verify as verifySignature, type KeyObject } from "node:crypto";
import type { OidcSettings } from "./config.ts";

/**
 * OIDC token verification for a hosted deployment.
 *
 * The client obtains an ID token from the configured provider and posts it to
 * `POST /v1/auth/oidc`. This module answers one question: did the provider we
 * trust issue this token for this deployment, right now? It checks the
 * signature against the provider's JWKS, the exact issuer, the audience, and
 * the time window. Nothing here calls a model, and the JWKS loader is
 * injectable so the behaviour is deterministic in tests.
 */

export interface Jwk {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
}

export interface Jwks {
  keys: Jwk[];
}

export interface Claims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nbf?: number;
  azp?: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  nonce?: string;
}

export type VerifyResult =
  | { ok: true; claims: Claims }
  | { ok: false; reason: string };

/** Signature algorithms a hosted provider may use. `none` and HMAC are refused. */
const ALGORITHMS: Record<string, { digest: string; family: "rsa" | "ec" }> = {
  RS256: { digest: "RSA-SHA256", family: "rsa" },
  RS384: { digest: "RSA-SHA384", family: "rsa" },
  RS512: { digest: "RSA-SHA512", family: "rsa" },
  ES256: { digest: "SHA256", family: "ec" },
  ES384: { digest: "SHA384", family: "ec" },
};

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_SKEW_SEC = 60;

interface KeyCache {
  at: number;
  keys: Jwk[];
}

function fail(reason: string): VerifyResult {
  return { ok: false, reason };
}

function segment(input: string): Buffer | undefined {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return undefined;
  try {
    return Buffer.from(input, "base64url");
  } catch {
    return undefined;
  }
}

function jsonObject(buffer: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(buffer.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseJwks(raw: unknown): Jwks {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as Jwks).keys)) throw new Error("JWKS has no keys");
  const keys = (raw as Jwks).keys.filter((key): key is Jwk =>
    Boolean(key) && typeof key === "object" && typeof (key as Jwk).kty === "string");
  if (!keys.length) throw new Error("JWKS has no keys");
  return { keys };
}

async function getJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  return response.json();
}

export interface OidcOptions {
  /** Milliseconds from now, for deterministic time. */
  now?: () => number;
  /** Replaces discovery plus the JWKS fetch. */
  loadJwks?: () => Promise<Jwks>;
  fetch?: typeof fetch;
  ttlMs?: number;
  skewSec?: number;
}

export class OidcVerifier {
  readonly #settings: OidcSettings;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  readonly #ttlMs: number;
  readonly #skewMs: number;
  readonly #load: () => Promise<Jwks>;
  #cache?: KeyCache;

  constructor(settings: OidcSettings, options: OidcOptions = {}) {
    this.#settings = settings;
    this.#now = options.now ?? Date.now;
    this.#fetch = options.fetch ?? fetch;
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#skewMs = (options.skewSec ?? DEFAULT_SKEW_SEC) * 1000;
    this.#load = options.loadJwks ?? (() => this.#loadRemote());
  }

  get issuer(): string {
    return this.#settings.issuer;
  }

  async verify(token: string): Promise<VerifyResult> {
    const parts = token.split(".");
    if (parts.length !== 3) return fail("malformed");
    const headerBytes = segment(parts[0]!);
    const payloadBytes = segment(parts[1]!);
    const signature = segment(parts[2]!);
    if (!headerBytes || !payloadBytes || !signature) return fail("malformed");
    const header = jsonObject(headerBytes);
    const claims = jsonObject(payloadBytes);
    if (!header || !claims) return fail("malformed");

    const alg = typeof header.alg === "string" ? header.alg : "";
    const spec = ALGORITHMS[alg];
    if (!spec) return fail("unsupported_alg");
    const kid = typeof header.kid === "string" ? header.kid : undefined;

    let keys: Jwk[];
    try {
      keys = (await this.#keys(false)).keys;
    } catch {
      return fail("jwks_unavailable");
    }
    let jwk = this.#pick(keys, kid, alg);
    if (!jwk && kid) {
      // A provider rotates keys without warning; one refresh on an unknown kid
      // is the documented path, a second miss is a rejected token.
      try {
        keys = (await this.#keys(true)).keys;
        jwk = this.#pick(keys, kid, alg);
      } catch {
        return fail("jwks_unavailable");
      }
    }
    if (!jwk) return fail("unknown_kid");
    if (jwk.alg && jwk.alg !== alg) return fail("alg_mismatch");
    if (jwk.use && jwk.use !== "sig") return fail("not_a_signing_key");
    const key = this.#publicKey(jwk);
    if (!key) return fail("bad_jwk");

    const signed = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    let valid = false;
    try {
      valid = spec.family === "ec"
        ? verifySignature(spec.digest, signed, { key, dsaEncoding: "ieee-p1363" }, signature)
        : verifySignature(spec.digest, signed, key, signature);
    } catch {
      valid = false;
    }
    if (!valid) return fail("bad_signature");

    const now = this.#now();
    if (claims.iss !== this.#settings.issuer) return fail("issuer_mismatch");
    const audiences = Array.isArray(claims.aud) ? claims.aud : typeof claims.aud === "string" ? [claims.aud] : [];
    if (!audiences.includes(this.#settings.clientId)) return fail("audience_mismatch");
    if (audiences.length > 1 && typeof claims.azp === "string" && claims.azp !== this.#settings.clientId) {
      return fail("authorized_party_mismatch");
    }
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return fail("expiry_missing");
    if (now >= claims.exp * 1000) return fail("expired");
    if (typeof claims.nbf === "number" && Number.isFinite(claims.nbf) && claims.nbf * 1000 > now + this.#skewMs) {
      return fail("not_yet_valid");
    }
    if (typeof claims.iat === "number" && Number.isFinite(claims.iat) && claims.iat * 1000 > now + this.#skewMs) {
      return fail("issued_in_future");
    }
    if (typeof claims.sub !== "string" || !claims.sub.trim()) return fail("subject_missing");
    if (typeof claims.email !== "string" || !claims.email.trim()) return fail("email_missing");
    if (claims.email_verified === false) return fail("email_unverified");
    const domains = this.#settings.domains;
    if (domains?.length) {
      const domain = claims.email.split("@")[1]?.toLowerCase();
      if (!domain || !domains.includes(domain)) return fail("domain_not_allowed");
    }
    return { ok: true, claims: claims as unknown as Claims };
  }

  #pick(keys: Jwk[], kid: string | undefined, alg: string): Jwk | undefined {
    const usable = keys.filter((key) => !key.use || key.use === "sig");
    const matching = kid ? usable.filter((key) => key.kid === kid) : usable;
    // No kid is allowed only when the set has exactly one usable key, so an
    // attacker cannot choose a key by omission.
    const candidates = kid ? matching : matching.length === 1 ? matching : [];
    return candidates.find((key) => !key.alg || key.alg === alg) ?? candidates[0];
  }

  #publicKey(jwk: Jwk): KeyObject | undefined {
    try {
      return createPublicKey({ key: jwk as unknown as JsonWebKey, format: "jwk" });
    } catch {
      return undefined;
    }
  }

  async #keys(force: boolean): Promise<Jwks> {
    const now = this.#now();
    if (!force && this.#cache && now - this.#cache.at < this.#ttlMs) return { keys: this.#cache.keys };
    try {
      const loaded = await this.#load();
      this.#cache = { at: now, keys: loaded.keys };
      return loaded;
    } catch (error) {
      if (this.#cache) return { keys: this.#cache.keys };
      throw error;
    }
  }

  async #loadRemote(): Promise<Jwks> {
    if (this.#settings.jwks) return parseJwks(JSON.parse(this.#settings.jwks));
    let url = this.#settings.jwksUrl;
    if (!url) {
      const discovery = await getJson(`${this.#settings.issuer}/.well-known/openid-configuration`, this.#fetch) as { jwks_uri?: unknown };
      if (typeof discovery.jwks_uri !== "string") throw new Error("discovery document has no jwks_uri");
      url = discovery.jwks_uri;
    }
    return parseJwks(await getJson(url, this.#fetch));
  }
}
