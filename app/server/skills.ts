import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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

export interface SkillCommit {
  commit: string;
  at: string;
  subject: string;
}

export interface SkillCommitFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  /** Previous path for a rename. */
  from?: string;
}

export interface SkillCommitView extends SkillCommit {
  author: string;
  /** Whether the commit is reachable from HEAD. */
  current: boolean;
  /** Bundle ids the commit touches. */
  skills: string[];
  files: SkillCommitFile[];
  /** Unified diff, capped at 64 KiB. */
  diff: string;
  truncated: boolean;
}

/** The diff cap. A commit view is for inspection, not an archive. */
const MAX_DIFF = 64 * 1024;
const COMMIT = /^[0-9a-f]{6,40}$/i;
const SKILL_ID = /^skill_[a-z0-9][a-z0-9_-]{0,55}$/;

function status(code: string): SkillCommitFile["status"] | undefined {
  switch (code[0]) {
    case "A": return "added";
    case "M":
    case "T": return "modified";
    case "D": return "deleted";
    case "R":
    case "C": return "renamed";
    default: return undefined;
  }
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

  /**
   * Author a bundle into the skills root. A git root commits the new bundle so
   * the change is inspectable in history; a plain directory just writes SKILL.md.
   */
  write(input: { id?: unknown; name?: unknown; description?: unknown; instructions?: unknown }): { bundle: SkillBundle; commit?: string } {
    const raw = typeof input.id === "string" ? input.id.trim() : "";
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const instructions = typeof input.instructions === "string" ? input.instructions.trim() : "";
    const id = raw.startsWith("skill_") ? raw : `skill_${raw}`;
    if (!/^skill_[a-z0-9][a-z0-9_-]{0,55}$/.test(id)) throw new Error("id must be a lowercase slug like reserve-california");
    if (!name) throw new Error("name is required");
    if (!instructions) throw new Error("instructions are required");
    const dir = join(this.root, id);
    mkdirSync(dir, { recursive: true });
    const text = instructions.startsWith("# ") ? instructions : `# ${name}\n\n${instructions}`;
    writeFileSync(join(dir, "SKILL.md"), `${text}\n`);
    if (this.source.git) {
      const added = git(["add", "--", id], this.root);
      if (added.code !== 0) throw new Error(`git add failed: ${added.err || added.out}`);
      const committed = git(
        ["-c", "user.name=obot", "-c", "user.email=obot@localhost", "commit", "-m", `skill: ${id}`],
        this.root,
      );
      if (committed.code !== 0 && !/nothing to commit|no changes added/i.test(committed.out + committed.err)) {
        throw new Error(`git commit failed: ${committed.err || committed.out}`);
      }
      this.source.git.commit = head(this.root);
    }
    const bundle = this.get(id);
    if (!bundle) throw new Error("skill was not written");
    return { bundle, ...(this.source.git?.commit ? { commit: this.source.git.commit } : {}) };
  }

  /** Recent commits of a git-backed skills root, newest first. */
  history(limit = 10): SkillCommit[] {
    return this.logs(limit);
  }

  /** Commits that touched one bundle, newest first. */
  commitsFor(id: string, limit = 10): SkillCommit[] {
    if (!this.source.git || !SKILL_ID.test(id)) return [];
    return this.logs(limit, id);
  }

  /**
   * One commit in full: who, when, which files changed and a capped diff. The
   * ref must be a hex prefix; anything else could be read as a git option or a
   * path, so it is refused before git runs. An unknown commit is undefined.
   */
  commitView(ref: string): SkillCommitView | undefined {
    if (!this.source.git || !COMMIT.test(ref)) return undefined;
    const resolved = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], this.root);
    if (resolved.code !== 0 || !/^[0-9a-f]{40}$/i.test(resolved.out)) return undefined;
    const commit = resolved.out;
    const meta = git(["show", "-s", "--format=%H%x09%cI%x09%an%x09%s", commit], this.root);
    if (meta.code !== 0) return undefined;
    const [hash, at, author, ...rest] = meta.out.split("\t");
    if (!hash || !at) return undefined;

    const files: SkillCommitFile[] = [];
    const changed = git(["diff-tree", "--no-commit-id", "--name-status", "-r", "-M", commit], this.root);
    for (const line of changed.code === 0 ? changed.out.split("\n") : []) {
      const [code, first, second] = line.split("\t");
      const kind = code ? status(code) : undefined;
      if (!kind || !first) continue;
      const path = kind === "renamed" && second ? second : first;
      files.push({ path, status: kind, ...(kind === "renamed" ? { from: first } : {}) });
    }

    const shown = git(["show", "--format=", "--no-color", "--no-ext-diff", "-U3", commit], this.root);
    const full = shown.code === 0 ? shown.out : "";
    const truncated = full.length > MAX_DIFF;
    const skills = [...new Set(files.map((file) => file.path.split("/")[0]!).filter((top) => SKILL_ID.test(top)))].sort();
    return {
      commit,
      at,
      subject: rest.join("\t"),
      author: author ?? "",
      current: git(["merge-base", "--is-ancestor", commit, "HEAD"], this.root).code === 0,
      skills,
      files,
      diff: truncated ? full.slice(0, MAX_DIFF) : full,
      truncated,
    };
  }

  /** Shared log reader; `path` narrows to one bundle. */
  private logs(limit: number, path?: string): SkillCommit[] {
    if (!this.source.git) return [];
    const result = git(
      ["log", `-n${Math.max(1, Math.min(limit, 50))}`, "--format=%H%x09%cI%x09%s", ...(path ? ["--", path] : [])],
      this.root,
    );
    if (result.code !== 0) return [];
    return result.out.split("\n").filter(Boolean).flatMap((line) => {
      const [commit, at, subject] = line.split("\t");
      return commit && at ? [{ commit, at, subject: subject ?? "" }] : [];
    });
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
