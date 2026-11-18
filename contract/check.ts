/**
 * Traceability gate. Fails (exit 1) unless:
 *  1. every requirement in docs/REQUIREMENTS.md is tagged on ≥ 1 contract element;
 *  2. every `@req` tag names a real requirement;
 *  3. every operation and agent tool has a summary and ≥ 1 `@req`; every operation has
 *     `@scope` and `@limit`;
 *  4. every operation/tool a walkthrough references exists in the contract;
 *  5. every requirement verified by walkthroughs is exercised there: some referenced
 *     operation or tool carries that requirement's tag;
 *  6. every walkthrough a requirement cites exists.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadModel, requirements, walkthroughs } from "./model";

const root = join(import.meta.dir, "..");
const { elements } = loadModel(import.meta.dir);
const reqs = requirements(readFileSync(join(root, "docs/REQUIREMENTS.md"), "utf8"));
const walks = walkthroughs(readFileSync(join(root, "docs/WALKTHROUGHS.md"), "utf8"));
const problems: string[] = [];

const ops = new Map(elements.filter((e) => e.kind === "operation").map((e) => [e.name, e]));
const tools = new Map(elements.filter((e) => e.kind === "tool").map((e) => [e.name, e]));

// 1, 2
const tagged = new Map<string, string[]>();
for (const e of elements) for (const r of e.reqs) tagged.set(r, [...(tagged.get(r) ?? []), `${e.owner ? `${e.owner}.` : ""}${e.name}`]);
for (const id of reqs.keys()) if (!tagged.has(id)) problems.push(`requirement ${id} has no contract element tagged @req ${id}`);
for (const [id, where] of tagged) if (!reqs.has(id)) problems.push(`@req ${id} (on ${where.join(", ")}) is not in REQUIREMENTS.md`);

// 3
for (const e of [...ops.values(), ...tools.values()]) {
  if (!e.summary) problems.push(`${e.kind} "${e.name}" has no summary`);
  if (e.reqs.length === 0) problems.push(`${e.kind} "${e.name}" has no @req`);
  if (e.kind === "operation" && !e.scope) problems.push(`operation "${e.name}" has no @scope`);
  if (e.kind === "operation" && !e.limit) problems.push(`operation "${e.name}" has no @limit`);
  if (e.kind === "operation" && !/^(GET|POST|PUT|PATCH|DELETE) \/v1\//.test(e.name)) problems.push(`operation key "${e.name}" is not "METHOD /v1/…"`);
}

// 4
for (const [w, refs] of walks) {
  for (const o of refs.ops) if (!ops.has(o)) problems.push(`${w} references unknown operation \`${o}\``);
  for (const t of refs.tools) if (!tools.has(t)) problems.push(`${w} references unknown tool \`tool:${t}\``);
}

// 5, 6
for (const [id, r] of reqs) {
  if (r.verifiedBy.length === 0) continue;
  const missing = r.verifiedBy.filter((w) => !walks.has(w));
  if (missing.length) {
    problems.push(`${id} cites missing walkthrough(s) ${missing.join(", ")}`);
    continue;
  }
  const exercised = r.verifiedBy.some((w) => {
    const refs = walks.get(w)!;
    return refs.ops.some((o) => ops.get(o)?.reqs.includes(id)) || refs.tools.some((t) => tools.get(t)?.reqs.includes(id));
  });
  if (!exercised) problems.push(`${id} is verified by ${r.verifiedBy.join("/")} but none of their operations/tools is tagged @req ${id}`);
}

const summary = `${reqs.size} requirements · ${ops.size} operations · ${tools.size} agent tools · ${walks.size} walkthroughs · ${elements.filter((e) => e.reqs.length).length} tagged elements`;
if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join("\n"));
  console.error(`\nFAILED: ${problems.length} problem(s). ${summary}`);
  process.exit(1);
}
console.log(`OK: ${summary}`);
