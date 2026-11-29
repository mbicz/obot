/**
 * Deterministic QR check. Encodes a realistic pairing URI, verifies the matrix
 * structure, rasterizes it and decodes it with an independent decoder. No
 * network, no model, no browser.
 */
import jsQR from "jsqr";
import { qrMatrix, qrSvg } from "./src/qr.ts";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) {
    failures++;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function finder(matrix: { size: number; dark(row: number, col: number): boolean }, top: number, left: number): boolean {
  // A finder pattern is a 7x7 ring: dark border, light ring, 3x3 dark core.
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const edge = r === 0 || r === 6 || c === 0 || c === 6;
      const core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
      const want = edge || core;
      if (matrix.dark(top + r, left + c) !== want) return false;
    }
  }
  return true;
}

/** Rasterize with a quiet zone, then decode with jsQR. */
function roundTrip(payload: string): string | undefined {
  const matrix = qrMatrix(payload);
  const scale = 4;
  const quiet = 4;
  const side = (matrix.size + quiet * 2) * scale;
  const rgba = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let row = 0; row < matrix.size; row++) {
    for (let col = 0; col < matrix.size; col++) {
      if (!matrix.dark(row, col)) continue;
      for (let y = 0; y < scale; y++) {
        for (let x = 0; x < scale; x++) {
          const px = ((row + quiet) * scale + y) * side + (col + quiet) * scale + x;
          rgba[px * 4] = 0;
          rgba[px * 4 + 1] = 0;
          rgba[px * 4 + 2] = 0;
        }
      }
    }
  }
  return jsQR(rgba, side, side)?.data;
}

const key = "a".repeat(43);
const payloads = [
  `obot://pair?v=1&u=http%3A%2F%2F127.0.0.1%3A8787&c=abcd2345&k=${key}&f=ABCD-1234-EF56-7890`,
  `obot://pair?v=1&u=https%3A%2F%2Fobot.example.com&c=xyz98765&k=${key}&f=FFFF-0000-1111-2222`,
  "short",
  `obot://pair?v=1&u=${"https%3A%2F%2Fvery-long-hostname.example.com".repeat(3)}&c=abcd2345&k=${key}&f=AAAA-BBBB-CCCC-DDDD`,
];

for (const payload of payloads) {
  const matrix = qrMatrix(payload);
  const label = payload.slice(0, 36);
  check(`matrix has a legal size — ${label}`, matrix.size >= 21 && (matrix.size - 21) % 4 === 0, `size=${matrix.size}`);
  check(`three finder patterns — ${label}`,
    finder(matrix, 0, 0) && finder(matrix, 0, matrix.size - 7) && finder(matrix, matrix.size - 7, 0));
  const svg = qrSvg(payload);
  check(`svg is self-contained — ${label}`, svg.startsWith("<svg") && !svg.includes("<image") && !svg.includes("href=") && svg.length > 200);
  const decoded = roundTrip(payload);
  check(`round-trip decodes — ${label}`, decoded === payload, decoded ? `got ${decoded.slice(0, 40)}` : "no decode");
}

if (failures > 0) {
  console.error(`\n${failures} QR check(s) failed`);
  process.exit(1);
}
console.log("\nQR checks passed");
