import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The source fingerprint a recorded proof is bound to.
 *
 * A screenshot proves what the pixels showed on the day it was captured. It
 * stops being proof the moment the screen's source moves. Hashing every file
 * that can change what the Studio renders lets a test refuse a stale proof
 * instead of asking a reader to notice one.
 */
const UI_ROOTS = ["app/studio/src"];

/** Files outside the UI tree that change what a proof seed shows. */
const EXTRA = ["app/studio/proofs.ts", "app/server/demo.ts"];

function files(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) found.push(...files(path));
    else if (/\.(ts|tsx|css)$/.test(entry)) found.push(path);
  }
  return found;
}

export function screenSourceHash(root: string): string {
  const paths = [
    ...UI_ROOTS.flatMap((dir) => files(join(root, dir))),
    ...EXTRA.map((path) => join(root, path)),
  ]
    .map((path) => relative(root, path))
    .sort();
  const digest = createHash("sha256");
  for (const path of paths) {
    digest.update(path);
    digest.update("\0");
    digest.update(createHash("sha256").update(readFileSync(join(root, path))).digest("hex"));
    digest.update("\n");
  }
  return `sha256:${digest.digest("hex")}`;
}
