import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "bun:test";
import { screenSourceHash } from "../proof/hash.ts";

/**
 * A gate is not allowed to be ✅ on hearsay.
 *
 * `docs/CONSTITUTION.md` says every user-visible gate carries a recorded proof:
 * a real browser session against a real server, kept as a video or screenshots
 * and bound to the screen's source. This test recomputes the scoreboard's proof
 * column, checks every artifact still exists with the hash that was recorded,
 * and fails when the UI source moved after the recording. It does not run a
 * browser, so it stays fast and offline; regenerate with
 * `bun run --cwd app/studio proofs`.
 */

const ROOT = new URL("../../", import.meta.url).pathname.replace(/\/+$/, "");

/** Gates whose behaviour is visible on screen and must be shown, not described. */
const REQUIRED = [8, 11, 17, 21, 23, 24, 25, 27, 32, 34, 46, 47, 51, 52, 53, 54, 65, 77, 98];

interface Shot { file: string; caption: string; asserted: string[]; sha256: string; bytes: number }
interface Flow {
  id: string;
  code: string;
  title: string;
  gates: number[];
  video?: boolean;
  shots: Shot[];
  videoFile?: string;
  videoSha256?: string;
  videoBytes?: number;
}
interface Manifest {
  version: number;
  capturedAt: string;
  screenHash: string;
  command: string;
  harness: string;
  flows: Flow[];
}

const manifest: Manifest = JSON.parse(readFileSync(join(ROOT, "docs/proofs/manifest.json"), "utf8"));
const completion = readFileSync(join(ROOT, "docs/COMPLETION.md"), "utf8");

interface Row { id: number; status: string; proof: string }
function rows(): Row[] {
  const found: Row[] = [];
  for (const line of completion.split("\n")) {
    const row = /^\|\s*(\d+)\s*\|[^|]*\|\s*(✅|◐|☐)\s*\|[^|]*\|([^|]*)\|/.exec(line);
    if (row) found.push({ id: Number(row[1]), status: row[2]!, proof: row[3]!.trim() });
  }
  return found;
}

const byCode = new Map(manifest.flows.map((flow) => [flow.code, flow]));

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

test("the proof ledger has flows, codes and captures", () => {
  assert.equal(manifest.version, 1);
  assert.equal(manifest.command, "bun run --cwd app/studio proofs");
  assert.ok(existsSync(join(ROOT, "app/studio/proofs.ts")), "the recorder exists");
  assert.ok(manifest.flows.length >= 6, `found ${manifest.flows.length} flows`);
  const codes = manifest.flows.map((flow) => flow.code);
  assert.equal(new Set(codes).size, codes.length, "flow codes are unique");
  for (const flow of manifest.flows) {
    assert.match(flow.code, /^P[1-9]$/);
    assert.ok(flow.gates.length > 0, `${flow.id} names at least one gate`);
    assert.ok(flow.shots.length >= 2, `${flow.id} has ${flow.shots.length} screenshots`);
    assert.ok(flow.videoFile || flow.shots.length >= 3, `${flow.id} needs a video or three screenshots`);
  }
});

test("every screenshot and video is present with the recorded bytes", () => {
  for (const flow of manifest.flows) {
    for (const shot of flow.shots) {
      const path = join(ROOT, "docs/proofs", flow.id, shot.file);
      assert.ok(existsSync(path), `${flow.id}/${shot.file} is missing; run ${manifest.command}`);
      const bytes = statSync(path).size;
      assert.equal(bytes, shot.bytes, `${flow.id}/${shot.file} changed size`);
      assert.ok(bytes > 8_000, `${flow.id}/${shot.file} is ${bytes} bytes, too small to be a real screen`);
      assert.equal(sha256(path), shot.sha256, `${flow.id}/${shot.file} changed; re-record the proof`);
      assert.equal(readFileSync(path).subarray(0, 4).toString("hex"), "89504e47", `${flow.id}/${shot.file} is a PNG`);
      assert.ok(shot.caption.length >= 24, `${flow.id}/${shot.file} explains what is on screen`);
    }
    if (flow.videoFile) {
      const path = join(ROOT, "docs/proofs", flow.id, flow.videoFile);
      assert.ok(existsSync(path), `${flow.id}/${flow.videoFile} is missing; run ${manifest.command}`);
      assert.equal(statSync(path).size, flow.videoBytes, `${flow.id}/${flow.videoFile} changed size`);
      assert.ok(flow.videoBytes! > 50_000, `${flow.id}/${flow.videoFile} is too small to be an interaction`);
      assert.equal(sha256(path), flow.videoSha256, `${flow.id}/${flow.videoFile} changed; re-record the proof`);
      assert.equal(readFileSync(path).subarray(0, 4).toString("hex"), "1a45dfa3", `${flow.id}/${flow.videoFile} is WebM`);
    }
  }
});

test("every gate marked with a proof names a flow that shows it", () => {
  for (const row of rows()) {
    if (!row.proof || row.proof === "—") continue;
    for (const code of row.proof.split(",").map((value) => value.trim())) {
      const flow = byCode.get(code);
      assert.ok(flow, `gate ${row.id} cites ${code}, which is not in the manifest`);
      assert.ok(flow!.gates.includes(row.id), `${code} (${flow!.id}) does not claim gate ${row.id}`);
      assert.equal(row.status, "✅", `gate ${row.id} carries a proof but is not done`);
    }
  }
});

test("every user-visible gate carries a proof", () => {
  const proofed = new Map(rows().map((row) => [row.id, row.proof]));
  for (const id of REQUIRED) {
    const proof = proofed.get(id);
    assert.ok(proof && proof !== "—", `gate ${id} needs a recorded proof in docs/COMPLETION.md`);
  }
});

test("the recording matches the current screen source", () => {
  assert.equal(
    manifest.screenHash,
    screenSourceHash(ROOT),
    `the Studio changed since the proofs were captured; run ${manifest.command} and commit the new artifacts`,
  );
});
