import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Where the server keeps its identity private key.
 *
 * The key never belongs in the SQLite file: a database backup, a copied file or
 * a support bundle should not let anyone impersonate this server and decrypt the
 * sealed transport. The OS keychain is the default; a 0600 file beside the
 * database is the fallback for hosts without one, and `OBOT_KEYCHAIN=file`
 * forces it. Nothing here is async, so boot stays deterministic.
 */
export interface Keychain {
  readonly kind: "macos" | "secret-service" | "file";
  get(account: string): string | undefined;
  set(account: string, secret: string): void;
  remove(account: string): void;
}

export type CommandRunner = (
  command: string,
  args: string[],
  input?: string,
) => { status: number; stdout: string };

const runCommand: CommandRunner = (command, args, input) => {
  const result = spawnSync(command, args, { input, encoding: "utf8" });
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
};

/** macOS `security`, the login keychain every Mac already has unlocked. */
export class MacKeychain implements Keychain {
  readonly kind = "macos" as const;

  constructor(
    private readonly service: string,
    private readonly run: CommandRunner = runCommand,
  ) {}

  get(account: string): string | undefined {
    const result = this.run("security", ["find-generic-password", "-s", this.service, "-a", account, "-w"]);
    if (result.status !== 0) return undefined;
    const secret = result.stdout.replace(/\n$/, "");
    return secret || undefined;
  }

  set(account: string, secret: string): void {
    // -U updates an existing item instead of failing on a duplicate.
    const result = this.run("security", [
      "add-generic-password", "-s", this.service, "-a", account, "-w", secret, "-U",
    ]);
    if (result.status !== 0) throw new Error(`keychain write failed (${result.status})`);
  }

  remove(account: string): void {
    this.run("security", ["delete-generic-password", "-s", this.service, "-a", account]);
  }
}

/** Linux `secret-tool` over the freedesktop secret service; the secret goes on stdin. */
export class SecretServiceKeychain implements Keychain {
  readonly kind = "secret-service" as const;

  constructor(
    private readonly service: string,
    private readonly run: CommandRunner = runCommand,
  ) {}

  get(account: string): string | undefined {
    const result = this.run("secret-tool", ["lookup", "service", this.service, "account", account]);
    if (result.status !== 0) return undefined;
    const secret = result.stdout.replace(/\n$/, "");
    return secret || undefined;
  }

  set(account: string, secret: string): void {
    const result = this.run(
      "secret-tool",
      ["store", "--label", `obot ${this.service}`, "service", this.service, "account", account],
      secret,
    );
    if (result.status !== 0) throw new Error(`secret service write failed (${result.status})`);
  }

  remove(account: string): void {
    this.run("secret-tool", ["clear", "service", this.service, "account", account]);
  }
}

/**
 * A 0600 JSON file beside the database. It is a fallback, not a preference:
 * it protects against a careless backup, not against root or a full disk copy.
 */
export class FileKeychain implements Keychain {
  readonly kind = "file" as const;

  constructor(private readonly path: string) {}

  #read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
    } catch {
      return {};
    }
  }

  #write(next: Record<string, string>): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.path);
  }

  get(account: string): string | undefined {
    return this.#read()[account];
  }

  set(account: string, secret: string): void {
    this.#write({ ...this.#read(), [account]: secret });
  }

  remove(account: string): void {
    const current = this.#read();
    if (!(account in current)) return;
    delete current[account];
    if (Object.keys(current).length === 0) {
      rmSync(this.path, { force: true });
      return;
    }
    this.#write(current);
  }
}

export interface OpenKeychainOptions {
  service: string;
  /** Used by the file fallback; put it beside the database, never inside it. */
  file: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  run?: CommandRunner;
  which?: (command: string) => string | null;
}

/**
 * Pick the best available store: an explicit `OBOT_KEYCHAIN` wins, otherwise the
 * platform keychain when the tool exists, otherwise the 0600 file.
 */
export function openKeychain(options: OpenKeychainOptions): Keychain {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const which = options.which ?? ((command: string) => Bun.which(command));
  const requested = env.OBOT_KEYCHAIN?.trim();
  const run = options.run ?? runCommand;

  if (requested === "file") return new FileKeychain(options.file);
  if (requested === "macos") return new MacKeychain(options.service, run);
  if (requested === "secret-service") return new SecretServiceKeychain(options.service, run);

  if (platform === "darwin" && which("security")) return new MacKeychain(options.service, run);
  if (platform === "linux" && which("secret-tool")) return new SecretServiceKeychain(options.service, run);
  return new FileKeychain(options.file);
}
