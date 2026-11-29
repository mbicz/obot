/**
 * Bundle budget gate. Runs after `vite build`; fails when one chunk or the
 * whole client grows past the budget, so the split stays real.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const publicDir = join(import.meta.dir, "dist");
const dir = join(publicDir, "assets");
const chunks = readdirSync(dir)
  .filter((name) => name.endsWith(".js"))
  .map((name) => ({ name, size: statSync(join(dir, name)).size }))
  .sort((a, b) => b.size - a.size);

const total = chunks.reduce((sum, chunk) => sum + chunk.size, 0);
const max = chunks[0]?.size ?? 0;
const budget = { chunk: 300_000, total: 500_000 };

let failures = 0;
function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} — ${detail}`);
  if (!ok) failures++;
}

check("the client is split into more than one chunk", chunks.length >= 2, `${chunks.length} chunks`);
check("no chunk exceeds the budget", max <= budget.chunk, `max=${max} budget=${budget.chunk}`);
check("the whole client stays under budget", total <= budget.total, `total=${total} budget=${budget.total}`);
check("vendor chunks are separated", chunks.some((c) => c.name.startsWith("react")), chunks.map((c) => c.name).join(" "));

// Vite copies `public/` as-is, so the install target must survive the build.
for (const name of ["manifest.webmanifest", "sw.js", "icon.svg"]) {
  check(`the built shell ships ${name}`, existsSync(join(publicDir, name)), name);
}

if (failures > 0) process.exit(1);
