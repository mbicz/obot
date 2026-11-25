import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Agent, SkillId } from "../../contract/index.ts";
import { hash } from "./ledger.ts";

/**
 * Disk-backed skills. A skill is a directory with a `SKILL.md` and any scripts
 * or data it needs. The server never imports a skill's domain code: it lists the
 * bundle, injects the instructions into an agent's prompt, and leaves execution
 * to the agent's runtime.
 *
 * A skills root can be a plain directory, a local git repository, or a remote
 * git URL (optionally `#ref`). A repository is cloned into a cache directory so
 * the owner can keep skill history and rules in git without teaching the server
 * about any domain.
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

export interface GitInfo {
  /** Remote URL when the source was cloned; absent for a local repository. */
  url?: string;
  /** Branch, tag or commit requested after `#`. */
  ref?: string;
  /** Commit the bundles were read from. */
  commit?: string;
}

export interface SkillSource {
  /** Directory containing skill bundles. */
  root: string;
  /** Present when the root is a git repository. */
  git?: GitInfo;
}

const REMOTE = /^(?:git@|ssh:\/\/|git:\/\/|https?:\/\/|file:\/\/)/i;

function git(args: string[], cwd?: string): { code: number; out: string; err: string } {
  const proc = Bun.spawnSync(["git", ...(cwd ? ["-C", cwd] : []), ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode ?? 1, out: proc.stdout.toString().trim(), err: proc.stderr.toString().trim() };
}

function head(dir: string): string | undefined {
  const result = git(["rev-parse", "HEAD"], dir);
  return result.code === 0 ? result.out : undefined;
}

function splitRef(spec: string): { url: string; ref?: string } {
  const at = spec.lastIndexOf("#");
  if (at > 0 && REMOTE.test(spec)) {
    const ref = spec.slice(at + 1).trim();
    return { url: spec.slice(0, at), ref: ref || undefined };
  }
  return { url: spec };
}

function fetchAndReset(dir: string, ref?: string): void {
  const fetched = git(["fetch", "--prune", "origin"], dir);
  if (fetched.code !== 0) throw new Error(`git fetch failed in ${dir}: ${fetched.err || fetched.out}`);
  const target = ref ? `origin/${ref}` : "@{upstream}";
  const reset = git(["reset", "--hard", target], dir);
  if (reset.code !== 0) throw new Error(`git reset failed in ${dir}: ${reset.err || reset.out}`);
}

/** Resolve a skills-root spec into a directory, cloning a git URL when needed. */
export function resolveSkillSource(spec: string, cacheRoot: string): SkillSource {
  const remote = REMOTE.test(spec) || spec.endsWith(".git");
  if (!remote) {
    return existsSync(join(spec, ".git"))
      ? { root: spec, git: { commit: head(spec) } }
      : { root: spec };
  }

  const { url, ref } = splitRef(spec);
  const dir = join(cacheRoot, hash(`${url}#${ref ?? ""}`).slice(0, 16));
  if (existsSync(join(dir, ".git"))) {
    fetchAndReset(dir, ref);
  } else {
    mkdirSync(cacheRoot, { recursive: true });
    const args = ["clone", ...(ref ? ["--branch", ref, "--single-branch"] : []), url, dir];
    const clone = git(args);
    if (clone.code !== 0) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`git clone failed for ${url}: ${clone.err || clone.out}`);
    }
  }
  return { root: dir, git: { url, ref, commit: head(dir) } };
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

export class SkillStore {
  readonly source: SkillSource;

  constructor(spec: string | SkillSource, cacheRoot = join(tmpdir(), "obot-skills")) {
    this.source = typeof spec === "string" ? resolveSkillSource(spec, cacheRoot) : spec;
  }

  get root(): string {
    return this.source.root;
  }

  /** Refresh a git source in place and update the recorded commit. */
  refresh(): void {
    if (!this.source.git) return;
    if (this.source.git.url) fetchAndReset(this.source.root, this.source.git.ref);
    this.source.git.commit = head(this.source.root);
  }

  list(): SkillBundle[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== ".git")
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
