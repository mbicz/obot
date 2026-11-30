import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

/**
 * The completion scoreboard must not lie. This test parses the rubric table and
 * recomputes the score from the rows, so a gate marked done in prose but left
 * open in the table (or a section total that no longer adds up) fails CI.
 */
const doc = readFileSync(new URL("../../docs/COMPLETION.md", import.meta.url), "utf8");

interface Gate { id: number; status: "✅" | "◐" | "☐"; section: string }

function gates(): Gate[] {
  const rows: Gate[] = [];
  let section = "";
  for (const line of doc.split("\n")) {
    const header = /^## ([A-J])\. .+?\(([\d.]+) \/ 10\)/.exec(line);
    if (header) {
      section = header[1]!;
      continue;
    }
    const row = /^\|\s*(\d+)\s*\|[^|]*\|\s*(✅|◐|☐)\s*\|/.exec(line);
    if (row && section) rows.push({ id: Number(row[1]), status: row[2] as Gate["status"], section });
  }
  return rows;
}

const value = (status: Gate["status"]): number => status === "✅" ? 1 : status === "◐" ? 0.5 : 0;

test("the rubric has one gate per point, 1 to 100", () => {
  const all = gates();
  assert.equal(all.length, 100, `found ${all.length} rows`);
  const ids = all.map((gate) => gate.id).sort((a, b) => a - b);
  assert.deepEqual(ids, Array.from({ length: 100 }, (_unused, index) => index + 1));
});

test("the stated score equals the rows", () => {
  const total = gates().reduce((sum, gate) => sum + value(gate.status), 0);
  const stated = /\*\*Score on [^:]+: ([\d.]+) \/ 100\.\*\*/.exec(doc);
  assert.ok(stated, "the doc states a score");
  assert.equal(Number(stated![1]), total, `table says ${total}`);
});

test("each section total equals its rows", () => {
  const sections = new Map<string, number>();
  for (const gate of gates()) {
    sections.set(gate.section, (sections.get(gate.section) ?? 0) + value(gate.status));
  }
  for (const [section, total] of sections) {
    const header = new RegExp(`^## ${section}\\. .+?\\(([\\d.]+) / 10\\)`, "m").exec(doc);
    assert.ok(header, `section ${section} has a header`);
    assert.equal(Number(header![1]), total, `section ${section}: header says ${header![1]}, rows say ${total}`);
  }
});
