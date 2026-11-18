/**
 * Reads the contract with the TypeScript compiler API and returns every documented element
 * with its `@req`, `@scope` and `@limit` tags. Shared by check.ts and gen.ts.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export interface Element {
  /** `ControlApi` / `AgentTools` member, or a type name, or `Type.field`. */
  kind: "operation" | "tool" | "type" | "field";
  name: string;
  owner?: string;
  summary: string;
  reqs: string[];
  scope?: string;
  limit?: string;
  file: string;
}

const SKIP = new Set(["check.ts", "gen.ts", "model.ts"]);

export function contractFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !SKIP.has(f))
    .map((f) => join(dir, f));
}

function tagText(tag: ts.JSDocTag): string {
  return (ts.getTextOfJSDocComment(tag.comment) ?? "").trim();
}

function docOf(node: ts.Node): { summary: string; tags: ts.JSDocTag[] } {
  const docs = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc);
  const summary = docs.map((d) => ts.getTextOfJSDocComment(d.comment) ?? "").join(" ").replace(/\s+/g, " ").trim();
  return { summary, tags: docs.flatMap((d) => [...(d.tags ?? [])]) };
}

function memberName(m: ts.TypeElement): string | undefined {
  if (!m.name) return undefined;
  if (ts.isStringLiteral(m.name) || ts.isIdentifier(m.name)) return m.name.text;
  return undefined;
}

export function loadModel(dir: string): { elements: Element[]; program: ts.Program } {
  const files = contractFiles(dir);
  const options: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext };
  const host = ts.createCompilerHost(options, true);
  // TS ≥ 5.3 skips JSDoc it doesn't need for type errors unless told otherwise.
  host.jsDocParsingMode = ts.JSDocParsingMode.ParseAll;
  const program = ts.createProgram(files, options, host);
  const elements: Element[] = [];
  for (const sf of program.getSourceFiles()) {
    if (!files.includes(sf.fileName)) continue;
    const file = sf.fileName.split("/").pop()!;
    const visit = (node: ts.Node) => {
      if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name) {
        const owner = node.name.text;
        const d = docOf(node);
        elements.push({ kind: "type", name: owner, summary: d.summary, reqs: reqsOf(d.tags), file });
        const members = ts.isInterfaceDeclaration(node) ? node.members : ts.isTypeLiteralNode(node.type) ? node.type.members : undefined;
        for (const m of members ?? []) {
          const name = memberName(m);
          if (!name) continue;
          const md = docOf(m);
          const kind = owner === "ControlApi" ? "operation" : owner === "AgentTools" ? "tool" : "field";
          elements.push({
            kind,
            name,
            owner,
            summary: md.summary,
            reqs: reqsOf(md.tags),
            scope: md.tags.find((t) => t.tagName.text === "scope") ? tagText(md.tags.find((t) => t.tagName.text === "scope")!) : undefined,
            limit: md.tags.find((t) => t.tagName.text === "limit") ? tagText(md.tags.find((t) => t.tagName.text === "limit")!) : undefined,
            file,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { elements, program };
}

function reqsOf(tags: ts.JSDocTag[]): string[] {
  return tags.filter((t) => t.tagName.text === "req").flatMap((t) => tagText(t).split(/\s+/).filter(Boolean));
}

/** Requirement ids and their "Verified by" walkthroughs from docs/REQUIREMENTS.md. */
export function requirements(markdown: string): Map<string, { text: string; verifiedBy: string[] }> {
  const out = new Map<string, { text: string; verifiedBy: string[] }>();
  for (const line of markdown.split("\n")) {
    const m = /^\| ([A-Z]{3}-\d+) \| (.+?) \| .+? \| (.+?) \|\s*$/.exec(line);
    if (!m) continue;
    out.set(m[1]!, { text: m[2]!, verifiedBy: [...m[3]!.matchAll(/\bW(\d+)\b/g)].map((x) => `W${x[1]}`) });
  }
  return out;
}

/** Operations and tools a walkthrough references: `GET /v1/...` and `tool:name` in backticks. */
export function walkthroughs(markdown: string): Map<string, { ops: string[]; tools: string[] }> {
  const out = new Map<string, { ops: string[]; tools: string[] }>();
  let current: string | null = null;
  for (const line of markdown.split("\n")) {
    const h = /^## (W\d+)\b/.exec(line);
    if (h) {
      current = h[1]!;
      out.set(current, { ops: [], tools: [] });
      continue;
    }
    if (!current) continue;
    const w = out.get(current)!;
    for (const m of line.matchAll(/`((?:GET|POST|PUT|PATCH|DELETE) \/v1\/[^`]+)`/g)) w.ops.push(m[1]!);
    for (const m of line.matchAll(/`tool:([a-z_]+)`/g)) w.tools.push(m[1]!);
  }
  return out;
}
