import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Agent, SkillId } from "../../contract/index.ts";
import { hash } from "./ledger.ts";

/**
 * Disk-backed skills. A skill is a directory with a `SKILL.md` and any scripts
 * or data it needs. The server never imports a skill's domain code: it lists the
 * bundle, injects the instructions into an agent's prompt, and leaves execution
 * to the agent's runtime.
 */
export interface SkillBundle {
  id: SkillId;
  name: string;
  description: string;
  /** Contents of SKILL.md. */
  instructions: string;
  /** Relative paths of every file in the bundle. */
  files: string[];
  sha256: string;
  root: string;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

export class SkillStore {
  constructor(private readonly root: string) {}

  list(): SkillBundle[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => this.get(entry.name))
      .filter((bundle): bundle is SkillBundle => Boolean(bundle));
  }

  get(id: string): SkillBundle | undefined {
    const dir = join(this.root, id);
    const skillFile = join(dir, "SKILL.md");
    if (!existsSync(skillFile) || !statSync(dir).isDirectory()) return undefined;
    const instructions = readFileSync(skillFile, "utf8");
    const files = walk(dir).map((file) => relative(dir, file));
    const sha256 = hash(files.map((file) => readFileSync(join(dir, file), "utf8")).join("\n"));
    const heading = /^#\s+(.+)$/m.exec(instructions)?.[1]?.trim();
    return {
      id: id as SkillId,
      name: heading ?? id,
      description: heading ?? id,
      instructions,
      files,
      sha256,
      root: dir,
    };
  }

  /**
   * Prompt section for an agent's attached skills. Empty when the agent has no
   * resolvable skill, so a missing directory never fabricates capability.
   */
  inject(agent: Agent): string {
    const bundles = agent.skills.map((id) => this.get(id)).filter((bundle): bundle is SkillBundle => Boolean(bundle));
    if (bundles.length === 0) return "";
    return bundles.map((bundle) => [
      `Skill: ${bundle.name} (${bundle.id})`,
      `Bundle directory: ${bundle.root}`,
      `Files: ${bundle.files.join(", ")}`,
      "Read SKILL.md before acting. Run the skill's scripts from the bundle directory; never claim a result you did not observe.",
      "",
      bundle.instructions.slice(0, 6_000),
    ].join("\n")).join("\n\n");
  }
}
