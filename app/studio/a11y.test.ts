import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";

/**
 * Deterministic contrast gate for the Studio theme. It reads the token values
 * from the shipped stylesheet and checks WCAG AA for normal text on every
 * surface a token is used on. No browser or rendering is involved.
 */
const css = readFileSync(new URL("./src/styles.css", import.meta.url), "utf8");

function token(name: string): string {
  const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css);
  assert.ok(match, `missing color token --${name}`);
  return match[1]!;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const surfaces = ["bg", "surface", "surface-hi"];
for (const foreground of ["text", "muted", "faint"]) {
  for (const background of surfaces) {
    const ratio = contrast(token(foreground), token(background));
    assert.ok(
      ratio >= 4.5,
      `--${foreground} on --${background} is ${ratio.toFixed(2)}:1, below WCAG AA 4.5:1`,
    );
  }
}

assert.ok(css.includes(":focus-visible"), "theme needs a visible keyboard focus ring");
assert.ok(css.includes("@media (prefers-reduced-motion: reduce)"), "theme needs a reduced-motion branch");

console.log(`PASS text tokens meet WCAG AA on ${surfaces.length} surfaces`);
