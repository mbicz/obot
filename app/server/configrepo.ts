import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ConfigRevision, Policy, Role, Template } from "../../contract/index.ts";
import type { Config } from "./config.ts";
import { Ledger, newId } from "./ledger.ts";
import { validateCel } from "./domain.ts";

/**
 * Config as code: a directory or git revision of declarative roles, templates
 * and policies. A sync validates every file before it activates anything, so a
 * bad revision leaves the previous one active. Nothing here loads integration
 * code; a config file is data the ledger already knows how to store.
 */
export interface ConfigSyncResult extends ConfigRevision {
  /** Files the revision would change, for the dry run. */
  changes?: string[];
}

function git(root: string, args: string[]): string | undefined {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 15_000 });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function digest(root: string, files: string[]): string {
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(join(root, file)));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 40);
}

const ID = /^[A-Za-z0-9_-]+$/;

export class ConfigRepo {
  constructor(
    private readonly ledger: Ledger,
    private readonly cfg: Config,
    private readonly root = cfg.configRoot ?? join(cfg.workspaceRoot, ".obot/config"),
  ) {}

  /** The origin URL when the root is a git clone, else the directory itself. */
  get repo(): string {
    if (!existsSync(join(this.root, ".git"))) return this.root;
    return git(this.root, ["remote", "get-url", "origin"]) ?? this.root;
  }

  #gitCommit(ref?: string): { commit: string; files: string[]; read: (file: string) => string } | undefined {
    if (!existsSync(join(this.root, ".git"))) return undefined;
    const commit = git(this.root, ["rev-parse", ref ?? "HEAD"]);
    if (!commit) return undefined;
    const listing = git(this.root, ["ls-tree", "-r", "--name-only", commit]) ?? "";
    const files = listing.split("\n").filter((file) =>
      /^(roles|templates|policies)\/[^/]+\.json$/.test(file));
    return {
      commit,
      files,
      read: (file) => git(this.root, ["show", `${commit}:${file}`]) ?? "",
    };
  }

  #dir(): { commit: string; files: string[]; read: (file: string) => string } {
    const files: string[] = [];
    for (const folder of ["roles", "templates", "policies"]) {
      const dir = join(this.root, folder);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir)) {
        if (name.endsWith(".json")) files.push(relative(this.root, join(dir, name)));
      }
    }
    return {
      commit: files.length ? digest(this.root, files) : "empty",
      files,
      read: (file) => readFileSync(join(this.root, file), "utf8"),
    };
  }

  /**
   * Pull (when the root is a git clone), validate every file and, unless this
   * is a dry run, activate the revision. A validation error is a recorded
   * failed revision; the previous active revision is untouched.
   */
  sync(input: { ref?: string; dryRun?: boolean } = {}): ConfigSyncResult {
    if (existsSync(join(this.root, ".git")) && git(this.root, ["remote"])) {
      git(this.root, ["fetch", "--all", "--prune"]);
    }
    const source = this.#gitCommit(input.ref) ?? this.#dir();
    const errors: Array<{ file: string; path: string; message: string }> = [];
    const roles: Role[] = [];
    const templates: Template[] = [];
    const policies: Policy[] = [];

    for (const file of source.files) {
      const name = file.split("/")[1]!.replace(/\.json$/, "");
      const path = file.split("/")[0]!;
      if (!ID.test(name)) {
        errors.push({ file, path: "/id", message: "the file name must be a plain id" });
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(source.read(file));
      } catch (error) {
        errors.push({ file, path: "/", message: `invalid JSON: ${String(error).slice(0, 120)}` });
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        errors.push({ file, path: "/", message: "a config file must be a JSON object" });
        continue;
      }
      const body = parsed as Record<string, unknown>;
      if (path === "roles") {
        if (typeof body.name !== "string" || !body.name.trim()) {
          errors.push({ file, path: "/name", message: "name is required" });
          continue;
        }
        const instructions = typeof body.instructions === "string"
          ? body.instructions
          : body.instructions && typeof body.instructions === "object" && typeof (body.instructions as { text?: unknown }).text === "string"
            ? String((body.instructions as { text: string }).text)
            : undefined;
        if (!instructions?.trim()) {
          errors.push({ file, path: "/instructions", message: "instructions are required" });
          continue;
        }
        roles.push({
          ...(body as unknown as Role),
          id: (name.startsWith("role_") ? name : `role_${name}`) as Role["id"],
          name: body.name,
          instructions: { text: instructions, version: 1, sha256: "" },
          runtime: (body.runtime as Role["runtime"]) ?? { prefer: [], fallbackAfterErrors: 2 },
          context: (body.context as Role["context"]) ?? { version: 1, budgetBytes: 16_384, inherit: "compile", sections: [] },
          session: (body.session as Role["session"]) ?? { keepWarmSeconds: 0, rollover: { atContextFraction: 0.8, onAgentCompaction: "record" }, continuity: "fresh-per-run", correctiveWakes: 1, maxAttempts: 3, stuckAfter: "PT5M" },
          skills: (body.skills as Role["skills"]) ?? [],
          knowledge: (body.knowledge as Role["knowledge"]) ?? [],
          tools: (body.tools as Role["tools"]) ?? [],
          may: (body.may as Role["may"]) ?? {},
          dispositions: (body.dispositions as Role["dispositions"]) ?? ["done", "quiet", "waiting", "blocked", "in_review", "delegated", "handoff", "failed"],
          executes: Boolean(body.executes),
        });
      } else if (path === "templates") {
        if (typeof body.name !== "string" || !body.name.trim()) {
          errors.push({ file, path: "/name", message: "name is required" });
          continue;
        }
        if (!Array.isArray(body.steps) || body.steps.length === 0) {
          errors.push({ file, path: "/steps", message: "at least one step is required" });
          continue;
        }
        const steps = body.steps as Template["steps"];
        const ids = new Set<string>();
        for (const [index, step] of steps.entries()) {
          if (!step || typeof step.id !== "string" || !step.id.trim()) {
            errors.push({ file, path: `/steps/${index}/id`, message: "step id is required" });
            continue;
          }
          if (ids.has(step.id)) errors.push({ file, path: `/steps/${index}/id`, message: `duplicate step ${step.id}` });
          ids.add(step.id);
        }
        for (const [index, step] of steps.entries()) {
          for (const after of step.after ?? []) {
            if (!ids.has(after)) errors.push({ file, path: `/steps/${index}/after`, message: `unknown step ${after}` });
            if (after === step.id) errors.push({ file, path: `/steps/${index}/after`, message: "a step cannot follow itself" });
          }
        }
        templates.push({ id: (name.startsWith("tpl_") ? name : `tpl_${name}`) as Template["id"], name: body.name, steps });
      } else {
        if (typeof body.workspace !== "string" || !body.workspace) {
          errors.push({ file, path: "/workspace", message: "workspace is required" });
          continue;
        }
        if (typeof body.text !== "string" || !body.text.trim()) {
          errors.push({ file, path: "/text", message: "text is required" });
          continue;
        }
        const action = body.action;
        if (!action || typeof action !== "object" || Array.isArray(action)) {
          errors.push({ file, path: "/action", message: "action is required" });
          continue;
        }
        const when = body.when;
        if (typeof when === "string") {
          for (const message of validateCel(when)) errors.push({ file, path: "/when", message });
        }
        policies.push({
          id: (name.startsWith("pol_") ? name : `pol_${name}`) as Policy["id"],
          workspace: body.workspace as Policy["workspace"],
          text: body.text,
          mode: body.mode === "auto" || body.mode === "off" || body.mode === "observe" ? body.mode : "observe",
          action: action as Policy["action"],
          stats: { wouldAct: 0, labeled: 0, agreed: 0 },
          version: 1,
        });
      }
    }

    const base = {
      id: newId("rev") as ConfigRevision["id"],
      repo: this.repo,
      commit: source.commit,
      errors,
      changes: [...roles.map((role) => `roles/${role.id}`), ...templates.map((tpl) => `templates/${tpl.id}`), ...policies.map((policy) => `policies/${policy.id}`)],
    };
    if (errors.length) {
      return input.dryRun
        ? { ...base, state: "failed" }
        : this.ledger.recordConfigRevision({ ...base, state: "failed" }) as ConfigSyncResult;
    }
    if (input.dryRun) return { ...base, state: "active" };

    for (const role of roles) this.ledger.putRole(role);
    for (const template of templates) this.ledger.putTemplate(template);
    for (const policy of policies) this.ledger.putPolicy(policy);
    this.ledger.supersedeConfigRevisions();
    return this.ledger.recordConfigRevision({
      repo: base.repo,
      commit: base.commit,
      state: "active",
      errors: [],
      activatedAt: this.ledger.clock.now(),
    }) as ConfigSyncResult;
  }
}
