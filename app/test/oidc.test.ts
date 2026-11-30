import { describe, expect, test } from "bun:test";
import { createSign, generateKeyPairSync, sign as signBytes } from "node:crypto";
import type { OidcSettings } from "../server/config.ts";
import { OidcVerifier, type Jwk } from "../server/oidc.ts";

/**
 * Token verification is the whole security boundary of hosted sign-in, so it
 * is tested against real signatures: keys are generated, tokens are signed,
 * and every rejected token names the exact claim that failed.
 */

const ISSUER = "https://idp.example";
const CLIENT = "obot-hosted";
const NOW_MS = 1_500_000_000_000;
const NOW_SEC = NOW_MS / 1000;

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaPublic = rsa.publicKey.export({ format: "jwk" }) as Record<string, string>;
const rsaJwk: Jwk = { ...(rsaPublic as unknown as Jwk), kid: "rsa-1", alg: "RS256", use: "sig" };
const rsaJwks = { keys: [rsaJwk] };

const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const ecPublic = ec.publicKey.export({ format: "jwk" }) as Record<string, string>;
const ecJwk: Jwk = { ...(ecPublic as unknown as Jwk), kid: "ec-1", alg: "ES256", use: "sig" };

const baseClaims = (): Record<string, unknown> => ({
  iss: ISSUER,
  aud: CLIENT,
  sub: "user-42",
  email: "michal@example.com",
  email_verified: true,
  name: "Michal",
  iat: NOW_SEC - 60,
  exp: NOW_SEC + 3600,
});

function rsaToken(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", typ: "JWT", kid: "rsa-1" }): string {
  const head = Buffer.from(JSON.stringify(header)).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = createSign("RSA-SHA256").update(`${head}.${body}`).sign(rsa.privateKey).toString("base64url");
  return `${head}.${body}.${signature}`;
}

function ecToken(claims: Record<string, unknown>): string {
  const head = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "ec-1" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = signBytes("sha256", Buffer.from(`${head}.${body}`), {
    key: ec.privateKey, dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${head}.${body}.${signature}`;
}

function settings(overrides: Partial<OidcSettings> = {}): OidcSettings {
  return { issuer: ISSUER, clientId: CLIENT, jwks: JSON.stringify(rsaJwks), sessionHours: 720, ...overrides };
}

const verifier = (overrides: Partial<OidcSettings> = {}) => new OidcVerifier(settings(overrides), { now: () => NOW_MS });

describe("OIDC verification", () => {
  test("a correctly signed token is accepted and returns its claims", async () => {
    const result = await verifier().verify(rsaToken(baseClaims()));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.claims.sub).toBe("user-42");
      expect(result.claims.email).toBe("michal@example.com");
    }
  });

  test("ES256 tokens verify too", async () => {
    const result = await new OidcVerifier(
      settings({ jwks: JSON.stringify({ keys: [ecJwk] }) }),
      { now: () => NOW_MS },
    ).verify(ecToken(baseClaims()));
    expect(result.ok).toBe(true);
  });

  test("a token without a kid resolves when the set has one key, and is refused when it is ambiguous", async () => {
    const single = await verifier().verify(rsaToken(baseClaims(), { alg: "RS256", typ: "JWT" }));
    expect(single.ok).toBe(true);
    const two = await new OidcVerifier(
      settings({ jwks: JSON.stringify({ keys: [rsaJwk, { ...rsaJwk, kid: "rsa-2" }] }) }),
      { now: () => NOW_MS },
    ).verify(rsaToken(baseClaims(), { alg: "RS256", typ: "JWT" }));
    expect(two.ok).toBe(false);
  });

  test("issuer, audience and authorized party must match exactly", async () => {
    const wrongIssuer = await verifier().verify(rsaToken({ ...baseClaims(), iss: "https://evil.example" }));
    expect(wrongIssuer).toEqual({ ok: false, reason: "issuer_mismatch" });
    const wrongAudience = await verifier().verify(rsaToken({ ...baseClaims(), aud: "another-app" }));
    expect(wrongAudience).toEqual({ ok: false, reason: "audience_mismatch" });
    const wrongParty = await verifier().verify(rsaToken({ ...baseClaims(), aud: [CLIENT, "other"], azp: "other" }));
    expect(wrongParty).toEqual({ ok: false, reason: "authorized_party_mismatch" });
    const goodParty = await verifier().verify(rsaToken({ ...baseClaims(), aud: [CLIENT, "other"], azp: CLIENT }));
    expect(goodParty.ok).toBe(true);
  });

  test("expiry, not-before and issued-at are enforced", async () => {
    const expired = await verifier().verify(rsaToken({ ...baseClaims(), exp: NOW_SEC }));
    expect(expired).toEqual({ ok: false, reason: "expired" });
    const early = await verifier().verify(rsaToken({ ...baseClaims(), nbf: NOW_SEC + 3600 }));
    expect(early).toEqual({ ok: false, reason: "not_yet_valid" });
    const future = await verifier().verify(rsaToken({ ...baseClaims(), iat: NOW_SEC + 3600 }));
    expect(future).toEqual({ ok: false, reason: "issued_in_future" });
    const missing = await verifier().verify(rsaToken({ ...baseClaims(), exp: undefined }));
    expect(missing).toEqual({ ok: false, reason: "expiry_missing" });
  });

  test("a token with no usable identity is refused", async () => {
    expect(await verifier().verify(rsaToken({ ...baseClaims(), sub: "" }))).toEqual({ ok: false, reason: "subject_missing" });
    expect(await verifier().verify(rsaToken({ ...baseClaims(), email: undefined }))).toEqual({ ok: false, reason: "email_missing" });
    expect(await verifier().verify(rsaToken({ ...baseClaims(), email_verified: false }))).toEqual({ ok: false, reason: "email_unverified" });
  });

  test("a domain allowlist is enforced on the email claim", async () => {
    expect(await verifier({ domains: ["example.com"] }).verify(rsaToken(baseClaims()))).toMatchObject({ ok: true });
    expect(await verifier({ domains: ["other.com"] }).verify(rsaToken(baseClaims()))).toEqual({ ok: false, reason: "domain_not_allowed" });
  });

  test("algorithm confusion and tampering are refused", async () => {
    const claims = baseClaims();
    const unsigned = `${Buffer.from(JSON.stringify({ alg: "none", kid: "rsa-1" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`;
    expect(await verifier().verify(unsigned)).toEqual({ ok: false, reason: "malformed" });
    const hmac = rsaToken(claims, { alg: "HS256", kid: "rsa-1" });
    expect(await verifier().verify(hmac)).toEqual({ ok: false, reason: "unsupported_alg" });
    const [head, , signature] = rsaToken(claims).split(".");
    const tampered = `${head}.${Buffer.from(JSON.stringify({ ...claims, sub: "attacker" })).toString("base64url")}.${signature}`;
    expect(await verifier().verify(tampered)).toEqual({ ok: false, reason: "bad_signature" });
    expect(await verifier().verify("not-a-jwt")).toEqual({ ok: false, reason: "malformed" });
  });

  test("a rotated key is fetched once on an unknown kid, then refused", async () => {
    let loads = 0;
    const rotated: Jwk = { ...rsaJwk, kid: "rsa-2" };
    const rotating = new OidcVerifier(settings(), {
      now: () => NOW_MS,
      loadJwks: async () => {
        loads++;
        return { keys: [loads === 1 ? rsaJwk : rotated] };
      },
    });
    const old = await rotating.verify(rsaToken(baseClaims()));
    expect(old.ok).toBe(true);
    // Cached set has no rsa-2, so one refresh runs and finds it.
    const fresh = await rotating.verify(rsaToken(baseClaims(), { alg: "RS256", kid: "rsa-2" }));
    expect(fresh.ok).toBe(true);
    const missing = await rotating.verify(rsaToken(baseClaims(), { alg: "RS256", kid: "rsa-9" }));
    expect(missing).toEqual({ ok: false, reason: "unknown_kid" });
  });

  test("an unavailable or malformed key set fails closed", async () => {
    const down = new OidcVerifier(settings({ jwks: undefined }), {
      now: () => NOW_MS,
      loadJwks: async () => {
        throw new Error("offline");
      },
    });
    expect(await down.verify(rsaToken(baseClaims()))).toEqual({ ok: false, reason: "jwks_unavailable" });
    const broken = new OidcVerifier(settings({ jwks: "{not json" }), { now: () => NOW_MS });
    expect(await broken.verify(rsaToken(baseClaims()))).toEqual({ ok: false, reason: "jwks_unavailable" });
    const wrongKey = await verifier({ jwks: JSON.stringify({ keys: [{ kty: "oct", k: "AAAA", kid: "rsa-1", alg: "RS256" }] }) }).verify(rsaToken(baseClaims()));
    expect(wrongKey).toEqual({ ok: false, reason: "bad_jwk" });
  });
});
