import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { classifyInterrupt } from "../server/chat-service.ts";
import { parseDisposition } from "../server/domain.ts";
import { parseScheduleIntent } from "../server/memory.ts";
import { open, seal } from "../server/pairing.ts";
import { parseContextItems } from "../../plugins/command.ts";

/** Seeded PRNG so a failure is reproducible from the seed in the message. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = "{}[]\":,0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ \n\t-_.!?\\/";
function text(rand: () => number, max = 160): string {
  const length = Math.floor(rand() * max);
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHABET[Math.floor(rand() * ALPHABET.length)];
  return out;
}

describe("parser fuzz", () => {
  test("a reply that starts with an unrelated brace terminates", () => {
    // Regression: Bun's lastIndexOf("{", -1) returns 0, so the scan must end
    // explicitly at index 0.
    expect(parseDisposition('{"disposition":{"kind":""vd{"}}')).toBeUndefined();
    expect(parseDisposition("{}")).toBeUndefined();
    expect(parseDisposition("{")).toBeUndefined();
  });

  test("empty plaintext seals and opens", () => {
    const key = randomBytes(32);
    const frame = seal(key, "");
    expect(open(key, frame)?.toString("utf8")).toBe("");
  });

  test("parseDisposition never throws and only returns known kinds", () => {
    const rand = mulberry32(0x0b07);
    const kinds = new Set(["done", "progress", "blocked", "needs-owner", "needs-review", "failed", "cancelled", "satisfied", "handoff", "spawn", "ask", "wait", "noop"]);
    for (let i = 0; i < 2_000; i++) {
      const input = i % 3 === 0
        ? `{"disposition":{"kind":"${text(rand, 12)}"}}`
        : text(rand);
      const parsed = parseDisposition(input);
      if (parsed) expect(kinds.has(parsed.disposition.kind)).toBe(true);
    }
  });

  test("parseContextItems always returns an array", () => {
    const rand = mulberry32(0xc0de);
    for (let i = 0; i < 2_000; i++) {
      const parsed = parseContextItems(text(rand, 300));
      expect(Array.isArray(parsed)).toBe(true);
    }
  });

  test("classifyInterrupt never throws", () => {
    const rand = mulberry32(0x1eaf);
    for (let i = 0; i < 2_000; i++) {
      const intent = classifyInterrupt(text(rand));
      expect(["stop", "steer", "queue"]).toContain(intent);
    }
  });

  test("parseScheduleIntent never throws", () => {
    const rand = mulberry32(0x5eed);
    for (let i = 0; i < 2_000; i++) {
      expect(() => parseScheduleIntent(text(rand))).not.toThrow();
    }
  });

  test("seal/open round-trips and rejects tampering", () => {
    const rand = mulberry32(0xaead);
    for (let i = 0; i < 200; i++) {
      const key = randomBytes(32);
      const plain = text(rand, 400);
      const frame = seal(key, plain);
      expect(open(key, frame)?.toString("utf8")).toBe(plain);
      const flipped = `${frame.box[0] === "A" ? "B" : "A"}${frame.box.slice(1)}`;
      expect(open(key, { nonce: frame.nonce, box: flipped })).toBeUndefined();
      expect(open(randomBytes(32), frame)).toBeUndefined();
    }
  });
});
