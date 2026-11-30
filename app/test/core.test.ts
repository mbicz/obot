import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeModel, loadConfig, type Config } from "../server/config.ts";
import type { ServerEvent } from "../../contract/index.ts";
import type { InferenceProvider } from "../server/providers.ts";
import { CliProvider, LocalProvider, makeProviders, contentForTurn, extractImages, type Turn } from "../server/providers.ts";
import { readAttachment, resolveAttachmentUrls, saveAttachment } from "../server/attachments.ts";
import { Ledger, cronNext, newId } from "../server/ledger.ts";
import { manualClock } from "../server/clock.ts";
import { Supervisor, defaultChoices } from "../server/supervisor.ts";
import { CliRuntime, DirectAcpRuntime, FakeRuntime, RuntimeRegistry, discoverRunners } from "../server/runtime.ts";
import { AuthorityBroker } from "../server/authority.ts";
import { AmbientLoop } from "../server/ambient.ts";
import { ChatService, TurnCancelled, classifyInterrupt } from "../server/chat-service.ts";
import { MemoryService, inferClaims, inferMemory, parseScheduleIntent } from "../server/memory.ts";
import { SkillStore } from "../server/skills.ts";
import { ChatStreamHub } from "../server/stream.ts";
import { ChannelRouter } from "../server/channels.ts";
import { contextEnvelope, genericItems, loadPlugins, type SourcePlugin } from "../server/plugin.ts";
import { PairingError, PairingService, deriveClientKey, open, proofFor, seal } from "../server/pairing.ts";
import { SealedChannel, parseSealedRequest, parseWireFrame } from "../server/sealed.ts";
import { DISCOVERY_KEYS, discoveryRecord } from "../server/discovery.ts";
import { QueryError, runReadOnly, validateReadOnly } from "../server/query.ts";
import { SecretVault } from "../server/vault.ts";
import { VERSION } from "../server/version.ts";
import { BudgetService, budgetState, estimateTokens, periodOf, priceReply } from "../server/budget.ts";
import { Outbox, fingerprintSecret, signDelivery, verifyDelivery, verifyStandardWebhook } from "../server/outbox.ts";
import { FileKeychain, MacKeychain, SecretServiceKeychain, openKeychain, type Keychain } from "../server/keychain.ts";
import { RateLimiter } from "../server/ratelimit.ts";
import { CommandPoller } from "../server/poll.ts";
import { parseContextItems } from "../../plugins/command.ts";
import githubPlugin from "../../plugins/github.ts";
import { EngagementService } from "../server/engagement.ts";
import { seedDemo } from "../server/demo.ts";
import { evalCel, parseDisposition, toDisposition, validateCel, validateTrigger } from "../server/domain.ts";
import type { Envelope, Source, Trigger } from "../../contract/index.ts";
import { runUiHarness } from "./ui.ts";

const APP_DIR = join(import.meta.dir, "..");
const FAKE_ACP = join(import.meta.dir, "..", "..", "spikes/outer-loop/test/fake-agent.ts");
const CLI_FIXTURE = join(import.meta.dir, "fixtures/cli-agent.ts");
const DETACHED_FIXTURE = join(import.meta.dir, "fixtures/detached-agent.ts");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function config(dir: string, patch: Partial<Config> = {}): Config {
  return {
    port: 0,
    host: "127.0.0.1",
    dbPath: join(dir, "obot.db"),
    provider: "litellm",
    smallProvider: "litellm",
    litellm: { base: "http://127.0.0.1:1", model: "test-model", key: "test-key" },
    local: { base: "http://127.0.0.1:8080", model: "local", key: "" },
    acpModel: "test-model",
    runtimeDefault: "fake",
    cliPreset: "opencode",
    supervisorTickMs: 20,
    watchdogMs: 60_000,
    leaseMs: 60_000,
    maxConcurrentRuns: 2,
    dreamMs: 0,
    pluginsDir: join(APP_DIR, "..", "plugins"),
    pollCommand: [],
    pollIntervalMs: 300_000,
    engage: "off",
    engageDelayMs: 60_000,
    authRequired: false,
    allowInsecure: false,
    workspaceRoot: dir,
    skillsRoot: join(dir, ".obot/skills"),
    skillsCache: join(dir, ".obot/skills-cache"),
    cliAllow: ["bun"],
    envAllow: ["PATH", "HOME", "LANG", "TERM", "USER"],
    ...patch,
  };
}

const provider: InferenceProvider = {
  id: "litellm",
  label: "stub",
  reply: async () => ({ text: '{"choice":{"kind":"ignore","reason":"stub"}}', ms: 0 }),
  close: async () => {},
};

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "obot-core-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitRun(dir: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=obot", "-c", "user.email=obot@example.com", ...args], {
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

function gitCommit(dir: string, files: Record<string, string>, message = "commit"): string {
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  gitRun(dir, ["add", "-A"]);
  gitRun(dir, ["commit", "-m", message]);
  return gitRun(dir, ["rev-parse", "HEAD"]);
}

function gitRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  gitRun(dir, ["init", "-b", "main"]);
  return gitCommit(dir, files, "init");
}

function ledgerFor(dir: string, patch: Partial<Config> = {}): Ledger {
  const cfg = config(dir, patch);
  const ledger = new Ledger(cfg, cfg.dbPath);
  cleanups.push(() => ledger.close());
  return ledger;
}

describe("domain", () => {
  test("parses exactly one typed disposition and rejects missing ones", () => {
    const parsed = parseDisposition('Work done.\n```json\n{"disposition":{"kind":"done","summary":"shipped","result":"PR #1"}}\n```');
    expect(parsed?.disposition.kind).toBe("done");
    expect(parsed?.disposition.result).toBe("PR #1");
    expect(parseDisposition("no json here")).toBeUndefined();
    expect(parseDisposition('{"disposition":{"kind":"bogus"}}')).toBeUndefined();
  });

  test("maps dispositions to task states", () => {
    expect(toDisposition({ kind: "done", summary: "x" }).kind).toBe("done");
    expect(toDisposition({ kind: "failed", error: "x", retryable: true }).kind).toBe("failed");
    expect(toDisposition({ kind: "blocked", question: "q" }, "att_1")).toEqual({ kind: "blocked", attention: "att_1" });
  });

  test("CEL subset evaluates envelope predicates and rejects bad syntax", () => {
    const env = { e: { kind: "push", text: "deploy staging", actor: { id: "alice" }, addressed: ["agt_1"] } };
    expect(evalCel("e.kind == 'push' && e.text.contains('deploy')", env)).toBe(true);
    expect(evalCel("e.actor.id == 'bob' || e.text.startsWith('deploy')", env)).toBe(true);
    expect(evalCel("'agt_1' in e.addressed", env)).toBe(true);
    expect(validateCel("e.kind ==").length).toBeGreaterThan(0);
  });

  test("validates a schedule trigger at save time", () => {
    const trigger: Trigger = {
      id: "trg_x" as never, workspace: "ws_x" as never, kind: "schedule", enabled: true,
      cron: "* * * * *", tz: "UTC", misfire: "runOnce", overlap: "skip",
      action: { kind: "task", agent: "agt_x" as never, role: "role_worker" as never, goal: "g" },
    };
    expect(validateTrigger(trigger)).toEqual([]);
    expect(validateTrigger({ ...trigger, cron: "bad" }).length).toBeGreaterThan(0);
    expect(validateTrigger({ ...trigger, tz: "Not/AZone" }).length).toBeGreaterThan(0);
  });

  test("cron next-fire is evaluated in the trigger timezone", () => {
    const next = cronNext("0 9 * * *", new Date("2026-01-15T13:00:00.000Z"), "America/New_York");
    expect(next?.toISOString()).toBe("2026-01-15T14:00:00.000Z");
  });
});

describe("budgets", () => {
  const price = { inputPerMTok: 3, outputPerMTok: 15 };

  test("a reply is priced from provider usage, else from text", () => {
    // Provider usage wins; a reply without usage is priced from characters/4.
    expect(priceReply("abcd".repeat(250), { text: "x".repeat(400), ms: 1, usage: { prompt_tokens: 1_000, completion_tokens: 1_000 } }, price))
      .toBeCloseTo(0.018, 6);
    expect(estimateTokens("12345678")).toBe(2);
    expect(priceReply("12345678", { text: "12345678", ms: 1 }, price)).toBeCloseTo((2 + 2) / 1_000_000 * 9, 9);
    expect(periodOf(new Date("2026-11-29T10:00:00Z"))).toBe("2026-11");
  });

  test("budget state warns, then blocks or notifies at the limit", () => {
    const budget = { monthly: { amount: 10, currency: "USD" }, warnAt: 80, onExhausted: "pause" as const };
    expect(budgetState(0, budget)).toMatchObject({ state: "ok", allow: true, useSmall: false });
    expect(budgetState(8.5, budget)).toMatchObject({ state: "warn", allow: true, useSmall: true });
    expect(budgetState(10, budget)).toMatchObject({ state: "exhausted", allow: false });
    expect(budgetState(10, { ...budget, onExhausted: "notify" })).toMatchObject({ state: "exhausted", allow: true });
    expect(budgetState(99, undefined)).toMatchObject({ state: "ok", allow: true, useSmall: false });
    expect(budgetState(99, { ...budget, monthly: { amount: 0, currency: "USD" } }))
      .toMatchObject({ state: "ok", allow: true });
  });

  test("an exhausted budget refuses new chat turns", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const spent: string[] = [];
    const counting: InferenceProvider = {
      ...provider,
      reply: async (turns) => {
        spent.push(turns.at(-1)?.text ?? "");
        return { text: "pong ".repeat(200), ms: 0 };
      },
    };
    const budget = new BudgetService(ledger, { price: { inputPerMTok: 100, outputPerMTok: 100 } });
    const memory = new MemoryService(ledger);
    const chat = new ChatService(ledger, counting, memory, undefined, undefined, undefined, budget);
    const ws = ledger.createWorkspace("Budget", "app");
    ledger.setWorkspaceBudget(ws.id, {
      monthly: { amount: 0.0001, currency: "USD" }, warnAt: 50, onExhausted: "pause",
    });
    const lobby = ledger.ensureLobby(ws.id);

    // One turn fits under the limit and is charged; the next one is refused
    // before the provider is touched.
    await chat.submit({ id: "in_budget_1", workspace: ws.id, room: lobby.id, text: "first", via: "api" });
    expect(spent).toHaveLength(1);
    expect(budget.status(ws.id)).toMatchObject({ state: "exhausted", allow: false });
    await expect(chat.submit({
      id: "in_budget_2", workspace: ws.id, room: lobby.id, text: "second", via: "api",
    })).rejects.toThrow(/budget/i);
    expect(spent).toHaveLength(1);

    // Notify mode keeps answering but records the overrun as an attention item.
    ledger.setWorkspaceBudget(ws.id, {
      monthly: { amount: 0.0001, currency: "USD" }, warnAt: 50, onExhausted: "notify",
    });
    const reply = await chat.submit({
      id: "in_budget_3", workspace: ws.id, room: lobby.id, text: "third", via: "api",
    });
    expect(reply.text).toContain("pong");
    // The notify crossing is durable and written once, not per turn.
    const notices = ledger.listEntries({ workspace: ws.id, kinds: ["attention"] });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.digest).toContain("budget");
  });

  test("crossing the warn threshold routes the reply to the small provider", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const calls: string[] = [];
    const brain: InferenceProvider = { ...provider, reply: async () => { calls.push("brain"); return { text: "brain reply", ms: 0 }; } };
    const small: InferenceProvider = { ...provider, reply: async () => { calls.push("small"); return { text: "small reply", ms: 0 }; } };
    const budget = new BudgetService(ledger, { price: { inputPerMTok: 1_000, outputPerMTok: 1_000 } });
    const chat = new ChatService(ledger, brain, new MemoryService(ledger), undefined, undefined, undefined, budget, small);
    const ws = ledger.createWorkspace("Warn", "app");
    ledger.setWorkspaceBudget(ws.id, { monthly: { amount: 1, currency: "USD" }, warnAt: 1, onExhausted: "pause" });
    const lobby = ledger.ensureLobby(ws.id);

    await chat.submit({ id: "in_warn_1", workspace: ws.id, room: lobby.id, text: "hello", via: "api" });
    expect(calls).toEqual(["brain"]);
    expect(budget.status(ws.id).state).toBe("warn");
    // The warn threshold is checked before every turn, so the next reply is
    // answered by the cheap model without changing the conversation.
    await chat.submit({ id: "in_warn_2", workspace: ws.id, room: lobby.id, text: "again", via: "api" });
    expect(calls).toEqual(["brain", "small"]);
  });
});

describe("room presence and membership", () => {
  test("presence shows a member only while their reply is live", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    let release: (() => void) | undefined;
    let open = false;
    const gated: InferenceProvider = {
      ...provider,
      reply: async () => {
        // The first call parks until the assertion has seen the speaker; later
        // calls (an auto-join reply) return immediately.
        if (!open) await new Promise<void>((resolve) => { release = resolve; });
        return { text: "slow answer", ms: 1 };
      },
    };
    const chat = new ChatService(ledger, gated);
    const ws = ledger.createWorkspace("Presence", "app");
    const coder = ledger.createAgent({ workspace: ws.id, name: "Coder", soul: "Ship code." });
    const room = ledger.createRoom({ workspace: ws.id, name: "Build", members: [ws.coordinator, coder.id] });

    const idle = chat.presence(room.id)!;
    expect(idle).toMatchObject({ room: room.id, workspace: ws.id, speaking: [], working: [] });

    const turn = chat.submit({ id: "in_presence", workspace: ws.id, room: room.id, text: "@coder ship it", via: "api" });
    // The provider is gated, so the speaker is observable mid-turn.
    for (let attempt = 0; attempt < 50 && chat.presence(room.id)!.speaking.length === 0; attempt += 1) {
      await Bun.sleep(5);
    }
    expect(chat.presence(room.id)!.speaking).toEqual([coder.id]);
    open = true;
    release?.();
    await turn;
    expect(chat.presence(room.id)!.speaking).toEqual([]);
    expect(chat.presence("room_missing" as never)).toBeUndefined();
  });

  test("a removed member stops speaking and a non-member mention is ignored", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    let speakers: string[] = [];
    const named: InferenceProvider = {
      ...provider,
      reply: async (turns) => {
        const system = turns.find((turn) => turn.role === "system")?.text ?? "";
        speakers.push(/Reply as ([^.]+)\./.exec(system)?.[1] ?? "unknown");
        return { text: "ack", ms: 1 };
      },
    };
    const chat = new ChatService(ledger, named);
    const ws = ledger.createWorkspace("Membership", "app");
    const coder = ledger.createAgent({ workspace: ws.id, name: "Coder", soul: "Ship code." });
    // The coder leads, so an auto-join does not add the coordinator on the first turn.
    const room = ledger.createRoom({ workspace: ws.id, name: "Build", members: [ws.coordinator, coder.id], lead: coder.id });

    await chat.submit({ id: "in_member_1", workspace: ws.id, room: room.id, text: "@coder take this", via: "api" });
    expect(speakers).toEqual(["Coder"]);

    // Leave: the whole-list patch drops the coder. A mention must not revive them.
    const afterLeave = ledger.updateRoom(room.id, { members: [ws.coordinator] })!;
    expect(afterLeave.members).toEqual([ws.coordinator]);
    expect(afterLeave.lead).toBe(ws.coordinator);
    speakers = [];
    await chat.submit({ id: "in_member_2", workspace: ws.id, room: room.id, text: "@coder still there?", via: "api" });
    expect(speakers).toEqual(["Coordinator"]);

    // An agent from another workspace cannot join, so it can never speak here.
    const other = ledger.createWorkspace("Elsewhere", "app");
    const foreign = ledger.createAgent({ workspace: other.id, name: "Intruder", soul: "Nope." });
    const joined = ledger.updateRoom(room.id, { members: [ws.coordinator, foreign.id] })!;
    expect(joined.members).toEqual([ws.coordinator]);
  });
});

describe("identity key storage", () => {
  /** An in-memory keychain that records what the server asked it to hold. */
  class MemoryKeychain implements Keychain {
    readonly kind = "file" as const;
    readonly items = new Map<string, string>();
    get(account: string) { return this.items.get(account); }
    set(account: string, secret: string) { this.items.set(account, secret); }
    remove(account: string) { this.items.delete(account); }
  }

  test("the identity private key leaves the database and survives a restart", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const keychain = new MemoryKeychain();
    const service = new PairingService(ledger, { publicUrl: "http://100.64.0.2:8787", keychain });

    const stored = ledger.db.query("SELECT public_key, private_key FROM server_identity WHERE id = 1")
      .get() as { public_key: string; private_key: string };
    // Only the public half stays in the ledger file.
    expect(stored.private_key).toBe("");
    expect(stored.public_key.length).toBeGreaterThan(20);
    const secret = JSON.parse(keychain.items.get("server-identity")!) as { x: string; d: string };
    expect(secret.d.length).toBeGreaterThan(20);
    expect(secret.x).toBe(stored.public_key);
    // The private scalar is nowhere in the database file.
    expect(JSON.stringify(ledger.db.query("SELECT * FROM server_identity").all())).not.toContain(secret.d);

    // A restart with the same keychain recovers the same identity and pairs.
    const second = new PairingService(ledger, { publicUrl: "http://100.64.0.2:8787", keychain });
    expect(second.fingerprint).toBe(service.fingerprint);
    const offer = second.offer({ name: "Phone" });
    const client = generateKeyPairSync("x25519");
    const clientPublic = (client.publicKey.export({ format: "jwk" } as never) as { x: string }).x;
    const accepted = second.accept({ code: offer.code, publicKey: clientPublic, name: "Phone" });
    expect(accepted.serverPublicKey).toBe(service.publicKey);

    // An empty keychain next to a database that expects one is a lost identity.
    // Rotating silently would invalidate every paired device, so boot refuses.
    const empty = new MemoryKeychain();
    expect(() => new PairingService(ledger, { publicUrl: "http://100.64.0.2:8787", keychain: empty }))
      .toThrow(/identity key is missing/);
  });

  test("a legacy plaintext key is moved into the keychain on first boot", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    // First boot without a keychain: the legacy layout.
    const legacy = new PairingService(ledger, { publicUrl: "http://localhost:8787" });
    const row = ledger.db.query("SELECT private_key FROM server_identity WHERE id = 1").get() as { private_key: string };
    expect(row.private_key.length).toBeGreaterThan(20);

    const keychain = new MemoryKeychain();
    const migrated = new PairingService(ledger, { publicUrl: "http://localhost:8787", keychain });
    expect(migrated.fingerprint).toBe(legacy.fingerprint);
    const after = ledger.db.query("SELECT private_key FROM server_identity WHERE id = 1").get() as { private_key: string };
    expect(after.private_key).toBe("");
    expect(keychain.items.get("server-identity")).toContain(row.private_key);
  });

  test("the file fallback is 0600 and round-trips", () => {
    const dir = tmp();
    const path = join(dir, "identity.key");
    const store = new FileKeychain(path);
    expect(store.get("server-identity")).toBeUndefined();
    store.set("server-identity", JSON.stringify({ x: "pub", d: "priv" }));
    expect(store.get("server-identity")).toBe(JSON.stringify({ x: "pub", d: "priv" }));
    const mode = statSync(path).mode & 0o777;
    expect(mode).toBe(0o600);
    store.remove("server-identity");
    expect(store.get("server-identity")).toBeUndefined();
    expect(existsSync(path)).toBe(false);
  });

  test("the platform wrappers use the right commands and fail safe", () => {
    const calls: Array<{ command: string; args: string[]; input?: string }> = [];
    const run = (command: string, args: string[], input?: string) => {
      calls.push({ command, args, ...(input === undefined ? {} : { input }) });
      return { status: args[0] === "find-generic-password" || args[0] === "lookup" ? 0 : 0, stdout: "secret-value\n" };
    };
    const mac = new MacKeychain("obot", run);
    expect(mac.get("server-identity")).toBe("secret-value");
    mac.set("server-identity", "new-secret");
    mac.remove("server-identity");
    expect(calls[0]).toEqual({
      command: "security",
      args: ["find-generic-password", "-s", "obot", "-a", "server-identity", "-w"],
    });
    expect(calls[1]!.args).toContain("add-generic-password");
    expect(calls[1]!.args).toContain("-U");
    expect(calls[2]!.args[0]).toBe("delete-generic-password");

    const linux = new SecretServiceKeychain("obot", run);
    linux.set("server-identity", "new-secret");
    expect(calls.at(-1)).toMatchObject({ command: "secret-tool", input: "new-secret" });
    expect(calls.at(-1)!.args.slice(0, 3)).toEqual(["store", "--label", "obot obot"]);

    // A missing item and a failing command both read as "no secret".
    const missing = new MacKeychain("obot", () => ({ status: 44, stdout: "" }));
    expect(missing.get("server-identity")).toBeUndefined();

    // Selection: explicit wins, then the platform tool, then the file.
    const file = (platform: NodeJS.Platform, which: string | null, env: Record<string, string> = {}) =>
      openKeychain({ service: "obot", file: join(tmp(), "k"), platform, which: () => which, env }).kind;
    expect(file("darwin", "/usr/bin/security")).toBe("macos");
    expect(file("linux", "/usr/bin/secret-tool")).toBe("secret-service");
    expect(file("linux", null)).toBe("file");
    expect(file("darwin", "/usr/bin/security", { OBOT_KEYCHAIN: "file" })).toBe("file");
  });
});

describe("idempotent writes", () => {
  test("the same key replays the same response and a different body conflicts", () => {
    const ledger = ledgerFor(tmp());
    const principal = "tok_1";
    const key = "key-abc";
    expect(ledger.idempotentRecord(principal, key)).toBeUndefined();

    ledger.rememberIdempotent(principal, key, "hash-a", 201, JSON.stringify({ id: "ent_1" }));
    expect(ledger.idempotentRecord(principal, key)).toEqual({
      fingerprint: "hash-a", status: 201, body: JSON.stringify({ id: "ent_1" }),
    });
    // The same key under another principal is a different request.
    expect(ledger.idempotentRecord("tok_2", key)).toBeUndefined();
    // A second write with the same key keeps the first response.
    ledger.rememberIdempotent(principal, key, "hash-b", 500, "{}");
    expect(ledger.idempotentRecord(principal, key)?.fingerprint).toBe("hash-a");
  });

  test("keys outside the 72 hour window are dropped so the table cannot grow forever", () => {
    const ledger = ledgerFor(tmp());
    const old = "2026-11-01T00:00:00.000Z";
    ledger.rememberIdempotent("tok_1", "stale", "h", 200, "{}", old);
    expect(ledger.idempotentRecord("tok_1", "stale")).toBeDefined();
    ledger.rememberIdempotent("tok_1", "fresh", "h", 200, "{}", "2026-11-29T00:00:00.000Z");
    expect(ledger.idempotentRecord("tok_1", "stale")).toBeUndefined();
    expect(ledger.idempotentRecord("tok_1", "fresh")).toBeDefined();
  });
});

describe("outbox", () => {
  const event = (seq: number): ServerEvent => ({
    type: "task.updated", seq: seq as ServerEvent["seq"], task: { id: "tsk_1" } as never,
  });

  test("a registered webhook receives every matching event, signed", async () => {
    const ledger = ledgerFor(tmp());
    const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const outbox = new Outbox(ledger, {
      send: async (url, init) => { seen.push({ url, headers: init.headers, body: init.body }); return { ok: true, status: 204 }; },
      now: () => 1_700_000_000_000,
    });
    const { webhook, secret } = outbox.register({ url: "https://example.test/hook", events: ["task.updated"] });
    expect(webhook.secretFingerprint).toBe(fingerprintSecret(secret));
    expect(ledger.listWebhooks().data.map((hook) => hook.secretFingerprint)).toEqual([webhook.secretFingerprint]);
    // The secret is returned once and never listed again.
    expect(JSON.stringify(ledger.listWebhooks())).not.toContain(secret);

    outbox.ingest([event(7), { type: "health.changed", seq: 8 as never, health: { status: "ok" } } as never]);
    expect(ledger.listDeliveries().data).toHaveLength(1);
    expect(await outbox.drain()).toBe(1);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://example.test/hook");
    expect(seen[0]!.headers["webhook-id"]).toMatch(/^dlv/);
    expect(seen[0]!.headers["webhook-event"]).toBe("task.updated");
    expect(verifyDelivery(
      secret,
      seen[0]!.headers["webhook-id"]!,
      seen[0]!.headers["webhook-timestamp"]!,
      seen[0]!.body,
      seen[0]!.headers["webhook-signature"]!,
    )).toBe(true);
    // A tampered body or a different secret must not verify.
    expect(verifyDelivery(secret, "dlv_x", "1", seen[0]!.body, seen[0]!.headers["webhook-signature"]!)).toBe(false);
    expect(verifyDelivery("other", "dlv_x", "1", "{}", signDelivery("other", "dlv_y", "1", "{}"))).toBe(false);
    expect(ledger.listDeliveries().data[0]!.state).toBe("delivered");
  });

  test("a failing receiver retries with backoff and can be retried by the owner", async () => {
    const ledger = ledgerFor(tmp());
    let status = 500;
    let clock = 1_700_000_000_000;
    const outbox = new Outbox(ledger, {
      send: async () => ({ ok: status < 400, status }),
      now: () => clock,
      retryDelaysMs: [1_000, 60_000],
    });
    outbox.register({ url: "http://127.0.0.1:9/hook", events: ["task.updated"] });
    outbox.ingest([event(1)]);

    expect(await outbox.drain()).toBe(1);
    const failed = ledger.listDeliveries().data[0]!;
    expect(failed).toMatchObject({ state: "pending", attempts: 1 });
    expect(failed.ref).toContain("500");
    // Still inside the backoff window: nothing is due.
    expect(await outbox.drain()).toBe(0);
    expect(ledger.listWebhooks().data[0]!.state).toBe("active");

    clock += 2_000;
    expect(await outbox.drain()).toBe(1);
    expect(ledger.listDeliveries().data[0]!.attempts).toBe(2);
    // Two failures mark the webhook failing without pausing other deliveries.
    expect(ledger.listWebhooks().data[0]!.state).toBe("failing");

    status = 200;
    expect((await outbox.retry(failed.id))?.state).toBe("delivered");
  });

  test("the retry budget runs out and the delivery is terminal", async () => {
    const ledger = ledgerFor(tmp());
    let clock = 1_700_000_000_000;
    const outbox = new Outbox(ledger, {
      send: async () => ({ ok: false, status: 503 }),
      now: () => clock,
      retryDelaysMs: [1_000],
    });
    outbox.register({ url: "http://127.0.0.1:9/hook", events: ["task.updated"] });
    outbox.ingest([event(2)]);
    await outbox.drain();
    clock += 5_000;
    await outbox.drain();
    const delivery = ledger.listDeliveries().data[0]!;
    expect(delivery).toMatchObject({ state: "failed", attempts: 2 });
    expect(ledger.listDeliveries({ state: "failed" }).data).toHaveLength(1);
    expect(ledger.dueDeliveries()).toHaveLength(0);
  });

  test("notification preferences round-trip and default to no channels", () => {
    const ledger = ledgerFor(tmp());
    expect(ledger.notificationPrefs()).toEqual({ channels: [] });
    ledger.setPrefs("notifications", {
      channels: [{ plugin: "slack", target: "D1", minUrgency: "action" }],
      quietHours: { tz: "UTC", windows: ["MON-FRI 08:00-19:00"] },
    });
    expect(ledger.notificationPrefs().channels[0]).toMatchObject({ plugin: "slack", target: "D1" });
    expect(ledger.notificationPrefs().quietHours?.windows).toEqual(["MON-FRI 08:00-19:00"]);
  });
});

describe("release", () => {
  test("the server version is semver and matches every package", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    for (const packageFile of ["package.json", "studio/package.json", "desktop/package.json"]) {
      const pkg = JSON.parse(readFileSync(join(APP_DIR, packageFile), "utf8")) as { version: string };
      expect({ packageFile, version: pkg.version }).toEqual({ packageFile, version: VERSION });
    }
  });
});

describe("ledger contract", () => {
  test("migrations are versioned, idempotent and expose the durable tables", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    expect(ledger.migrations).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]);
    const second = new Ledger(config(dir), config(dir).dbPath);
    expect(second.migrations).toEqual([]);
    second.close();
    const tables = ledger.db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);
    for (const name of ["agents", "roles", "tasks", "runs", "sessions", "inputs", "commands", "triggers", "firings", "attention", "notes", "grants", "actions", "events", "feed_items", "transcripts", "ahp_turns", "ahp_actions", "agent_surfaces", "rooms", "note_versions", "consolidations", "tokens", "exports", "channel_links", "credentials", "spend", "webhooks", "deliveries", "prefs", "idempotency", "run_reports", "replies", "views", "knowledge", "templates", "policies", "policy_observations", "config_revisions", "users", "orgs", "org_members", "org_workspaces", "invitations", "login_sessions"]) {
      expect(names).toContain(name);
    }
  });

  test("the audit list filters by sequence, kind and trust", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Audit", "app");
    const first = ledger.appendLedgerEntry({
      workspace: ws.id, kind: "observation", actor: "owner", text: "one", scope: { kind: "workspace" },
    });
    const second = ledger.appendLedgerEntry({
      workspace: ws.id, kind: "decision", actor: "owner", text: "two", scope: { kind: "workspace" },
    });
    const third = ledger.appendLedgerEntry({
      workspace: ws.id, kind: "observation", actor: "agent:agt_x", text: "three", scope: { kind: "workspace" },
    });

    expect(ledger.listEntries({ workspace: ws.id }).map((entry) => entry.seq)).toEqual([first.seq, second.seq, third.seq]);
    expect(ledger.listEntries({ workspace: ws.id, after: first.seq }).map((entry) => entry.id)).toEqual([second.id, third.id]);
    expect(ledger.listEntries({ workspace: ws.id, kinds: ["observation"] }).map((entry) => entry.id)).toEqual([first.id, third.id]);
    expect(ledger.listEntries({ workspace: ws.id, trust: "observed" }).map((entry) => entry.id)).toEqual([first.id, third.id]);
    expect(ledger.listEntries({ workspace: ws.id, trust: "owner" }).map((entry) => entry.id)).toEqual([second.id]);
    expect(ledger.listEntries({ workspace: ws.id, limit: 1 })).toHaveLength(1);
    // Another workspace never leaks into the page.
    const other = ledger.createWorkspace("Other", "app");
    expect(ledger.listEntries({ workspace: other.id })).toHaveLength(0);
  });

  test("owner tokens are hashed, resolvable and revocable", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const { token, secret } = ledger.createToken({
      name: "owner", kind: "owner", scopes: ["admin"], workspaces: "*",
    });
    expect(secret.startsWith("obot_")).toBe(true);
    expect(ledger.tokenBySecret(secret)?.id).toBe(token.id);
    expect(ledger.tokenBySecret("wrong")).toBeUndefined();
    expect(ledger.revokeToken(token.id)).toBe(true);
    expect(ledger.tokenBySecret(secret)).toBeUndefined();
    expect(ledger.listTokens().data[0]?.id).toBe(token.id);
  });

  test("at most one live run per task and stale fences are rejected", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Contract", "app");
    const role = ledger.defaultRole();
    const worker = ledger.workerFor(ws.id);
    expect(worker).not.toBe(ws.coordinator);
    expect(ledger.workerFor(ws.id)).toBe(worker);
    const task = ledger.createTask({ workspace: ws.id, agent: worker, role: role.id, goal: "g" });
    const session = ledger.createSession({
      ref: "ses_test" as never, task: task.id, runner: "local", acpSessionId: "acp-1",
      runtime: { kind: "fake" } as never,
      capabilities: { load: true, resume: true, fork: false, usage: false, compaction: false },
      cursor: 0, origin: { kind: "new" },
    });
    const run = ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "start", holder: "t", leaseMs: 1000 });
    expect(() => ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "input", holder: "t", leaseMs: 1000 })).toThrow(/already has live run/);
    expect(ledger.touchRun(run.id, run.lease.fence, undefined, 5_000)).toBe(true);
    expect(Date.parse(ledger.getRun(run.id)!.lease.expiresAt)).toBeGreaterThan(Date.now() + 3_000);
    expect(() => ledger.endRun(run.id, run.lease.fence + 1, { kind: "done", summary: "x" })).toThrow("fence_stale");
    ledger.endRun(run.id, run.lease.fence, { kind: "done", summary: "x" });
    expect(ledger.getTask(task.id)?.state).toBe("done");
    expect(ledger.getRun(run.id)?.disposition?.kind).toBe("done");
  });

  test("entries are readable by id, scoped to a task and redactable", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Entries", "app");
    const role = ledger.defaultRole();
    const worker = ledger.workerFor(ws.id);
    const task = ledger.createTask({ workspace: ws.id, agent: worker, role: role.id, goal: "g" });
    const entry = ledger.appendLedgerEntry({
      workspace: ws.id, kind: "observation", actor: "owner", text: "CI is green",
      scope: { kind: "task", task: task.id },
    });
    expect(ledger.entryById(entry.id)?.digest).toBe("CI is green");
    expect(ledger.taskEntries(task.id).map((item) => item.id)).toContain(entry.id);
    const redacted = ledger.redactEntry(entry.id, "owner request")!;
    expect(redacted.digest).toBe("[redacted]");
    expect(ledger.entryById(entry.id)?.digest).toBe("[redacted]");
    expect(ledger.entryById("ent_999999")).toBeUndefined();

    const subscribed = ledger.addTaskSubscription(task.id, "thr_test" as never)!;
    expect(subscribed.subscriptions).toContain("thr_test");
    const unsubscribed = ledger.removeTaskSubscription(task.id, "thr_test" as never)!;
    expect(unsubscribed.subscriptions).not.toContain("thr_test");
  });

  test("usage aggregates runs by agent and task over a period", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Usage", "app");
    const role = ledger.defaultRole();
    const worker = ledger.workerFor(ws.id);
    const task = ledger.createTask({ workspace: ws.id, agent: worker, role: role.id, goal: "g" });
    const session = ledger.createSession({
      ref: "ses_usage" as never, task: task.id, runner: "local", acpSessionId: "acp-u",
      runtime: { kind: "fake" } as never,
      capabilities: { load: true, resume: true, fork: false, usage: false, compaction: false },
      cursor: 0, origin: { kind: "new" },
    });
    const run = ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "start", holder: "t", leaseMs: 1000 });
    ledger.endRun(run.id, run.lease.fence, { kind: "done", summary: "x" });
    const usage = ledger.usage({ workspace: ws.id });
    expect(usage.router.decisions).toBe(1);
    expect(usage.byAgent[0]?.agent).toBe(worker);
    expect(usage.byTask[0]?.task).toBe(task.id);
    expect(usage.total.currency).toBe("USD");
    expect(ledger.usage({ workspace: ws.id, from: "2999-01-01T00:00:00.000Z" }).router.decisions).toBe(0);
  });

  test("ending a run with queued input requeues the task for the next run", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Queued input", "app");
    const role = ledger.defaultRole();
    const worker = ledger.workerFor(ws.id);
    const task = ledger.createTask({ workspace: ws.id, agent: worker, role: role.id, goal: "g" });
    const session = ledger.createSession({
      ref: "ses_queued" as never, task: task.id, runner: "local", acpSessionId: "acp-q",
      runtime: { kind: "fake" } as never,
      capabilities: { load: true, resume: true, fork: false, usage: false, compaction: false },
      cursor: 0, origin: { kind: "new" },
    });
    const run = ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "schedule", holder: "t", leaseMs: 1000 });
    ledger.addInput({ task: task.id, text: "next queued turn", source: { trust: "system", kind: "system" } });
    ledger.endRun(run.id, run.lease.fence, { kind: "done", summary: "first turn" });
    expect(ledger.getTask(task.id)?.state).toBe("queued");
    expect(ledger.listInputs(task.id).data[0]?.state).toBe("queued");
  });

  test("a queued input can be reordered and cancelled, a claimed one cannot", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Inputs", "app");
    const role = ledger.defaultRole();
    const worker = ledger.workerFor(ws.id);
    const task = ledger.createTask({ workspace: ws.id, agent: worker, role: role.id, goal: "g" });
    const a = ledger.addInput({ task: task.id, text: "a" });
    const b = ledger.addInput({ task: task.id, text: "b" });
    const c = ledger.addInput({ task: task.id, text: "c" });
    expect([a.position, b.position, c.position]).toEqual([1, 2, 3]);

    const moved = ledger.updateInput(c.id, { position: 1 });
    expect(moved?.position).toBe(1);
    expect(ledger.listInputs(task.id).data.map((input) => input.text)).toEqual(["c", "a", "b"]);

    expect(ledger.updateInput(a.id, { state: "cancelled" })?.state).toBe("cancelled");
    expect(ledger.listInputs(task.id).data.map((input) => input.text)).toEqual(["c", "a", "b"]);

    const session = ledger.createSession({
      ref: "ses_input_order" as never, task: task.id, runner: "local", acpSessionId: "acp-i",
      runtime: { kind: "fake" } as never,
      capabilities: { load: true, resume: true, fork: false, usage: false, compaction: false },
      cursor: 0, origin: { kind: "new" },
    });
    const run = ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "input", holder: "t", leaseMs: 1000 });
    const claimed = ledger.claimInputs(task.id, run.id);
    expect(claimed[0]?.id).toBe(c.id);
    expect(ledger.updateInput(c.id, { state: "cancelled" })).toBeUndefined();
    expect(ledger.updateInput("in_missing" as never, { position: 1 })).toBeUndefined();
  });

  test("recovery attempts reset after a successful run", () => {    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Attempts", "app");
    const role = ledger.defaultRole();
    const worker = ledger.workerFor(ws.id);
    const task = ledger.createTask({ workspace: ws.id, agent: worker, role: role.id, goal: "g" });
    const session = ledger.createSession({
      ref: "ses_attempts" as never, task: task.id, runner: "local", acpSessionId: "acp-at",
      runtime: { kind: "fake" } as never,
      capabilities: { load: true, resume: true, fork: false, usage: false, compaction: false },
      cursor: 0, origin: { kind: "new" },
    });
    const failed = ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "start", holder: "t", leaseMs: 1000, attempt: 1 });
    ledger.endRun(failed.id, failed.lease.fence, { kind: "failed", error: "transient", retryable: true });
    expect(ledger.nextAttempt(task.id)).toBe(2);
    const done = ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "recovery", holder: "t", leaseMs: 1000, attempt: 2 });
    ledger.endRun(done.id, done.lease.fence, { kind: "done", summary: "recovered" });
    expect(ledger.nextAttempt(task.id)).toBe(1);
  });

  test("generic command claims conflict on a different body and survive retries", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const claimed = ledger.claimCommand("ws_1/in_1", "ws_1" as never, "chat", "hash-a");
    expect(claimed.state).toBe("claimed");
    expect(() => ledger.claimCommand("ws_1/in_1", "ws_1" as never, "chat", "hash-b")).toThrow();
    const again = ledger.claimCommand("ws_1/in_1", "ws_1" as never, "chat", "hash-a");
    expect(again.state).toBe("claimed");
  });

  test("firing slots dedupe and attention answers become durable", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Firings", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({ workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "g" });
    const trigger: Trigger = {
      id: "trg_slot" as never, workspace: ws.id, kind: "schedule", enabled: true,
      cron: "* * * * *", tz: "UTC", misfire: "runOnce", overlap: "skip",
      action: { kind: "task", agent: ws.coordinator, role: role.id, goal: "g" },
    };
    ledger.putTrigger(trigger);
    const slot = "2026-01-01T00:00:00.000Z";
    expect(ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "started" }).inserted).toBe(true);
    expect(ledger.recordFiring({ trigger: trigger.id, scheduledFor: slot, outcome: "started" }).inserted).toBe(false);
    const attention = ledger.createAttention({ workspace: ws.id, task: task.id, kind: "question", question: "q", options: ["a", "b"] });
    const answered = ledger.answerAttention(attention.id, "a", "a");
    expect(answered?.state).toBe("answered");
    expect(answered?.answer?.option).toBe("a");
  });
});

describe("timed rules follow the injected clock", () => {
  /** A ledger on a manual clock, so a year passes in a millisecond. */
  function clocked(): { ledger: Ledger; clock: ReturnType<typeof manualClock> } {
    const dir = tmp();
    const cfg = config(dir);
    const clock = manualClock("2026-03-01T00:00:00.000Z");
    const ledger = new Ledger(cfg, cfg.dbPath, clock);
    cleanups.push(() => ledger.close());
    return { ledger, clock };
  }

  test("a token expires on the injected clock, not the wall clock", () => {
    const { ledger, clock } = clocked();
    ledger.createWorkspace("Clock", "app");
    const { token, secret } = ledger.createToken({
      name: "short-lived", kind: "owner", scopes: ["read"], workspaces: "*",
      expiresAt: "2026-03-01T00:05:00.000Z",
    });
    expect(ledger.tokenBySecret(secret)?.id).toBe(token.id);
    // Still valid at the second before expiry, gone one millisecond after.
    clock.advance(5 * 60_000 - 1);
    expect(ledger.tokenBySecret(secret)?.id).toBe(token.id);
    clock.advance(1);
    expect(ledger.tokenBySecret(secret)).toBeUndefined();
  });

  test("a pairing code expires on the injected clock", () => {
    const { ledger, clock } = clocked();
    const service = new PairingService(ledger, { publicUrl: "http://localhost:8787", clock });
    const fresh = service.offer({ ttlMs: 60_000 });
    const client = generateKeyPairSync("x25519");
    const clientPublic = (client.publicKey.export({ format: "jwk" }) as { x: string }).x;
    // The QR the owner sees is still usable now.
    expect(service.accept({ code: fresh.code, publicKey: clientPublic, name: "Phone" }).device.name).toBe("Phone");

    const stale = service.offer({ ttlMs: 60_000 });
    clock.advance(60_001);
    expect(() => service.accept({ code: stale.code, publicKey: clientPublic, name: "Late" }))
      .toThrow(PairingError);
  });

  test("idempotency keys are kept for the contract's 72 hours", () => {
    const { ledger, clock } = clocked();
    const remember = (key: string) => ledger.rememberIdempotent("tok_a", key, "fp", 200, "{}");
    remember("k1");
    expect(ledger.idempotentRecord("tok_a", "k1")).toBeDefined();

    clock.advance(71 * 60 * 60 * 1000);
    remember("k2");
    expect(ledger.idempotentRecord("tok_a", "k1")).toBeDefined();

    clock.advance(2 * 60 * 60 * 1000); // 73 hours after k1, 2 after k2
    remember("k3");
    expect(ledger.idempotentRecord("tok_a", "k1")).toBeUndefined();
    expect(ledger.idempotentRecord("tok_a", "k2")).toBeDefined();
  });

  test("the budget period rolls over on the injected clock", () => {
    const { ledger, clock } = clocked();
    const ws = ledger.createWorkspace("Budget", "app");
    ledger.setWorkspaceBudget(ws.id, {
      monthly: { amount: 10, currency: "USD" }, onExhausted: "pause", warnAt: 80,
    });
    const budget = new BudgetService(ledger, { clock: () => new Date(clock.ms()) });
    expect(budget.status(ws.id).state).toBe("ok");
    ledger.addSpend(ws.id, periodOf(new Date(clock.ms())), 11);
    expect(budget.status(ws.id).state).toBe("exhausted");
    expect(budget.status(ws.id).allow).toBe(false);

    clock.set("2026-04-01T00:00:00.000Z");
    const april = budget.status(ws.id);
    expect(april.spent).toBe(0);
    expect(april.state).toBe("ok");
    expect(april.allow).toBe(true);
  });

  test("a cron slot is scheduled and becomes due on the injected clock", () => {
    const { ledger, clock } = clocked();
    const ws = ledger.createWorkspace("Cron", "app");
    const role = ledger.defaultRole();
    ledger.putTrigger({
      id: "trg_clock" as never, workspace: ws.id, kind: "schedule", enabled: true,
      cron: "0 9 * * *", tz: "UTC", misfire: "runOnce", overlap: "skip",
      action: { kind: "task", agent: ws.coordinator, role: role.id, goal: "g" },
    });
    expect(ledger.getTriggerNext("trg_clock" as never)).toBe("2026-03-01T09:00:00.000Z");
    expect(ledger.dueTriggers()).toHaveLength(0);
    clock.set("2026-03-01T09:00:00.000Z");
    expect(ledger.dueTriggers().map((trigger) => trigger.id)).toEqual(["trg_clock"]);
  });

  test("a run lease and the watchdog use the injected clock", () => {
    const { ledger, clock } = clocked();
    const ws = ledger.createWorkspace("Lease", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({ workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "g" });
    const run = ledger.createRun({
      task: task.id, sessionRef: "ses_clock", reason: "start", holder: "test", leaseMs: 60_000,
    });
    expect(run.lease.expiresAt).toBe("2026-03-01T00:01:00.000Z");
    expect(ledger.stuckRuns(30_000)).toHaveLength(0);
    clock.advance(60_001);
    expect(ledger.stuckRuns(30_000).map((stuck) => stuck.id)).toEqual([run.id]);
    // A heartbeat on the same clock pushes the lease and the watchdog out again.
    expect(ledger.touchRun(run.id, run.lease.fence, undefined, 60_000)).toBe(true);
    expect(ledger.stuckRuns(30_000)).toHaveLength(0);
  });

  test("the webhook replay window follows the injected clock", () => {
    const { clock } = clocked();
    const key = "clock-secret";
    const credential = `whsec_${Buffer.from(key).toString("base64")}`;
    const body = JSON.stringify({ hello: "clock" });
    const timestamp = String(Math.floor(clock.ms() / 1000));
    const headers = new Headers({
      "webhook-id": "msg_clock",
      "webhook-timestamp": timestamp,
      "webhook-signature": signDelivery(key, "msg_clock", timestamp, body),
    });
    expect(verifyStandardWebhook(credential, headers, body, clock.ms()).ok).toBe(true);
    // Five minutes is the edge; a second past it is stale.
    expect(verifyStandardWebhook(credential, headers, body, clock.ms() + 300_000).ok).toBe(true);
    expect(verifyStandardWebhook(credential, headers, body, clock.ms() + 300_001))
      .toMatchObject({ ok: false, reason: "stale webhook timestamp" });
    // A different secret never verifies.
    expect(verifyStandardWebhook(`whsec_${Buffer.from("other").toString("base64")}`, headers, body, clock.ms()).ok).toBe(false);
  });

  test("the rate limiter window follows the injected clock", () => {
    const { clock } = clocked();
    const limiter = new RateLimiter(1, 60_000);
    expect(limiter.allow("1.2.3.4", clock.ms())).toBe(true);
    expect(limiter.allow("1.2.3.4", clock.ms())).toBe(false);
    clock.advance(60_000);
    expect(limiter.allow("1.2.3.4", clock.ms())).toBe(true);
  });
});

describe("supervisor and fake runtime", () => {
  test("blocked disposition creates Attention and an owner answer completes the task", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Supervisor", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({ workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "ASK: pick a target" });
    await supervisor.startTask(task);
    await supervisor.drain();
    expect(ledger.getTask(task.id)?.state).toBe("blocked");
    const attention = ledger.listAttention({ workspace: ws.id, state: "open" }).data[0]!;
    expect(attention.kind).toBe("question");

    ledger.answerAttention(attention.id, "staging", "staging");
    ledger.addInput({ task: task.id, text: "staging", source: { trust: "owner", kind: "ui" } });
    ledger.updateTask(task.id, { state: "queued" });
    await supervisor.startTask(ledger.getTask(task.id)!, "input");
    await supervisor.drain();

    expect(ledger.getTask(task.id)?.state).toBe("done");
    expect(ledger.listRuns(task.id).map((r) => r.disposition?.kind)).toEqual(["done", "blocked"]);
    expect(ledger.feed(ws.id).data.some((item) => item.kind === "done")).toBe(true);
  });

  test("a loop task runs bounded rounds and asks the owner when the budget ends", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Loop", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({
      workspace: ws.id,
      agent: ws.coordinator,
      role: role.id,
      goal: "loop until green",
      env: { "obot.loop.until": "the checks are green", "obot.loop.max": "2", "obot.loop.round": "0" },
    });
    await supervisor.startTask(task);
    await supervisor.drain();
    for (let i = 0; i < 6 && ledger.getTask(task.id)?.state === "queued"; i++) {
      await supervisor.tick();
      await supervisor.drain();
    }
    expect(ledger.getTask(task.id)?.state).toBe("in_review");
    expect(ledger.listRuns(task.id)).toHaveLength(3);
    const attention = ledger.listAttention({ workspace: ws.id, state: "open" }).data.find((item) => item.task === task.id);
    expect(attention?.question).toContain("Loop budget exhausted");
  });

  test("a satisfied loop without a contract asks the owner instead of closing", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const fake = new FakeRuntime(() => '{"disposition":{"kind":"done","summary":"green","result":"checks green","satisfied":true}}');
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider, fake), cfg);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Loop satisfied", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({
      workspace: ws.id,
      agent: ws.coordinator,
      role: role.id,
      goal: "loop until green",
      env: { "obot.loop.until": "the checks are green", "obot.loop.max": "2", "obot.loop.round": "0" },
    });
    await supervisor.startTask(task);
    await supervisor.drain();

    expect(ledger.getTask(task.id)?.state).toBe("in_review");
    const attention = ledger.listAttention({ workspace: ws.id, state: "open" }).data.find((item) => item.task === task.id);
    expect(attention?.question).toContain("reports the loop satisfied");
  });

  test("a completion contract is verified only by a durable observation", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const fake = new FakeRuntime(() => '{"disposition":{"kind":"done","summary":"shipped","result":"checks green"}}');
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider, fake), cfg);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Evidence", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({
      workspace: ws.id,
      agent: ws.coordinator,
      role: role.id,
      goal: "ship the change",
      contracts: [{ kind: "ci-green" }],
    });
    await supervisor.startTask(task);
    await supervisor.drain();
    expect(ledger.getTask(task.id)?.state).toBe("in_review");
    expect(ledger.listAttention({ workspace: ws.id, state: "open" }).data.some((a) => a.task === task.id)).toBe(true);

    ledger.appendLedgerEntry({
      workspace: ws.id,
      kind: "observation",
      actor: "owner",
      text: "ci-green passed on the branch",
      scope: { kind: "task", task: task.id },
    });
    ledger.updateTask(task.id, { state: "queued" });
    await supervisor.startTask(task, "input");
    await supervisor.drain();
    expect(ledger.getTask(task.id)?.state).toBe("done");
  });

  test("recovery fails a crashing task after maxAttempts and creates Attention", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Recovery", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({ workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "CRASH now" });
    await supervisor.startTask(task);
    await supervisor.drain();
    for (let i = 0; i < 6 && ledger.getTask(task.id)?.state === "queued"; i++) {
      await supervisor.tick();
      await supervisor.drain();
    }
    expect(ledger.getTask(task.id)?.state).toBe("failed");
    expect(ledger.listRuns(task.id)).toHaveLength(3);
    expect(ledger.listAttention({ workspace: ws.id, state: "open" }).data.some((a) => a.kind === "failure")).toBe(true);
  });

  test("an uncertain input is redelivered once, then cancelled rather than replayed blindly", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Recovery input", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({ workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "recover input" });
    const input = ledger.addInput({ task: task.id, text: "CRASH now", source: { trust: "owner", kind: "ui" } });

    await supervisor.startTask(task);
    await supervisor.drain();
    for (let i = 0; i < 8 && ledger.getTask(task.id)?.state !== "done"; i++) {
      await supervisor.tick();
      await supervisor.drain();
    }

    expect(ledger.getTask(task.id)?.state).toBe("done");
    expect(ledger.getInput(input.id)?.redelivered).toBe(true);
    expect(ledger.getInput(input.id)?.state).toBe("cancelled");
    expect(ledger.listRuns(task.id).map((r) => r.disposition?.kind)).toEqual(["done", "failed", "failed"]);
  });

  test("watchdog detects a run whose session activity stopped", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Watchdog", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({ workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "g" });
    const session = ledger.createSession({
      ref: "ses_w" as never, task: task.id, runner: "local", acpSessionId: "acp-w",
      runtime: { kind: "fake" } as never,
      capabilities: { load: true, resume: true, fork: false, usage: false, compaction: false },
      cursor: 0, origin: { kind: "new" },
    });
    ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "start", holder: "t", leaseMs: 60_000 });
    expect(ledger.stuckRuns(1_000, Date.now() + 120_000)).toHaveLength(1);
  });
});

describe("CLI shell-out runtime", () => {
  test("persists a session locator and resumes in a later shell-out", async () => {
    const dir = tmp();
    const cfg = config(dir, { runtimeDefault: "cli", cliAllow: ["bun"] });
    const runtime = new CliRuntime(cfg);
    const spec = {
      kind: "cli" as const, runner: "local" as const,
      command: ["bun", CLI_FIXTURE, "--prompt", "{prompt}"],
      prompt: "arg" as const,
      resume: ["bun", CLI_FIXTURE, "--session", "{session}", "--prompt", "{prompt}"],
      sessionPattern: '"session_id"\\s*:\\s*"([^"]+)"',
      timeoutMs: 10_000,
    };
    const ctx = { cwd: dir, env: { FIXTURE_STATE: join(dir, "cli") }, task: "task_t" as never, run: "run_t" as never };

    const handle = await runtime.open(spec, ctx);
    const first = await runtime.prompt(spec, handle, "first prompt", ctx);
    const parsed = JSON.parse(first.text) as { session_id: string; history: number };
    expect(handle.locator).toBe(parsed.session_id);
    expect(parsed.history).toBe(1);

    const resumed = await runtime.resume(spec, handle.locator, ctx);
    const second = await runtime.prompt(spec, resumed, "second prompt", ctx);
    expect(JSON.parse(second.text).history).toBe(2);
    expect(second.transcript.some((e) => e.kind === "exit")).toBe(true);
  });

  test("supervisor persists the locator and resumes the same shell-out session", async () => {
    const dir = tmp();
    const cfg = config(dir, { runtimeDefault: "cli", cliAllow: ["bun"] });
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    cleanups.push(() => supervisor.close());

    const spec = {
      kind: "cli" as const, runner: "local" as const,
      command: ["bun", CLI_FIXTURE, "--prompt", "{prompt}"],
      prompt: "arg" as const,
      resume: ["bun", CLI_FIXTURE, "--session", "{session}", "--prompt", "{prompt}"],
      sessionPattern: '"session_id"\\s*:\\s*"([^"]+)"',
      timeoutMs: 10_000,
    };
    const base = ledger.defaultRole();
    const role = ledger.putRole({
      ...base,
      id: "role_cli_resume" as never,
      name: "CLI resume worker",
      runtime: { prefer: [spec], fallbackAfterErrors: 2 },
      session: { ...base.session, continuity: "resume" },
    });
    const stateDir = join(dir, "cli-resume");
    const ws = ledger.createWorkspace("CLI resume", "app");
    const task = ledger.createTask({
      workspace: ws.id, agent: ws.coordinator, role: role.id,
      goal: "WAIT: first turn only", env: { FIXTURE_STATE: stateDir },
    });

    await supervisor.startTask(task);
    await supervisor.drain();
    expect(ledger.getTask(task.id)?.state).toBe("waiting");
    const first = ledger.listSessions(task.id).at(-1)!;
    expect(first.acpSessionId).toMatch(/^cli-/);

    ledger.addInput({ task: task.id, text: "continue", source: { trust: "owner", kind: "ui" } });
    ledger.updateTask(task.id, { state: "queued" });
    await supervisor.startTask(ledger.getTask(task.id)!, "input");
    await supervisor.drain();

    expect(ledger.getTask(task.id)?.state).toBe("done");
    const sessions = ledger.listSessions(task.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.acpSessionId).toBe(first.acpSessionId);
    const history = JSON.parse(readFileSync(join(stateDir, `${first.acpSessionId}.json`), "utf8")) as string[];
    expect(history).toHaveLength(2);
  });

  test("rejects executables outside the allowlist", async () => {
    const dir = tmp();
    const runtime = new CliRuntime(config(dir, { cliAllow: [] }));
    const spec = { kind: "cli" as const, runner: "local" as const, command: ["bun", CLI_FIXTURE, "--prompt", "{prompt}"], prompt: "arg" as const };
    const ctx = { cwd: dir, env: {}, task: "task_t" as never, run: "run_t" as never };
    const handle = await runtime.open(spec, ctx);
    await expect(runtime.prompt(spec, handle, "x", ctx)).rejects.toThrow(/cli_not_allowed/);
  });

  test("rejects a sibling path that only shares the workspace-root prefix", async () => {
    const dir = tmp();
    const root = join(dir, "root");
    const sibling = join(dir, "root-sibling");
    const runtime = new CliRuntime(config(dir, { cliAllow: ["bun"], workspaceRoot: root }));
    const spec = { kind: "cli" as const, runner: "local" as const, command: ["bun", CLI_FIXTURE, "--prompt", "{prompt}"], prompt: "arg" as const };
    const ctx = { cwd: sibling, env: {}, task: "task_t" as never, run: "run_t" as never };
    const handle = await runtime.open(spec, ctx);
    await expect(runtime.prompt(spec, handle, "x", ctx)).rejects.toThrow(/cli_cwd_outside_root/);
  });

  test("kills a timed-out child and reports the exit", async () => {
    const dir = tmp();
    const runtime = new CliRuntime(config(dir, { cliAllow: ["bun"] }));
    const spec = {
      kind: "cli" as const, runner: "local" as const,
      command: ["bun", CLI_FIXTURE, "--prompt", "{prompt}"],
      prompt: "arg" as const, timeoutMs: 200,
    };
    const ctx = { cwd: dir, env: { FIXTURE_STATE: join(dir, "cli") }, task: "task_t" as never, run: "run_t" as never };
    const handle = await runtime.open(spec, ctx);
    await expect(runtime.prompt(spec, handle, "SLEEP", ctx)).rejects.toThrow(/cli_exit_/);
    expect(handle.transcript.some((e) => e.kind === "timeout")).toBe(true);
  });
});

describe("provider roles", () => {
  test("a local OpenAI-compatible runtime serves the small role without a key", async () => {
    const requests: Array<{ model?: string; auth?: string }> = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as { model?: string };
        requests.push({ model: body.model, auth: req.headers.get("authorization") ?? undefined });
        return Response.json({ choices: [{ message: { content: "local answer" } }] });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "obot-provider-"));
    const cfg = config(dir, {
      provider: "local",
      smallProvider: "local",
      local: { base: `http://127.0.0.1:${server.port}`, model: "qwen2.5-1.5b", key: "" },
    });
    const providers = makeProviders(cfg);
    expect(providers.brain).toBeInstanceOf(LocalProvider);
    expect(providers.small).toBe(providers.brain);
    const reply = await providers.small.reply([{ role: "user", text: "route this" }]);
    expect(reply.text).toBe("local answer");
    expect(requests[0]?.model).toBe("qwen2.5-1.5b");
    expect(requests[0]?.auth).toBeUndefined();
    await providers.brain.close();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a distinct small model on the same gateway gets its own instance", () => {
    const dir = mkdtempSync(join(tmpdir(), "obot-provider-"));
    const cfg = config(dir, { smallModel: "tiny-model" });
    const providers = makeProviders(cfg);
    expect(providers.small).not.toBe(providers.brain);
    expect(providers.small.label).toContain("tiny-model");
    rmSync(dir, { recursive: true, force: true });
  });

  test("an ACP brain is reused for the small role instead of spawning twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "obot-provider-"));
    const cfg = config(dir, { provider: "acp", smallProvider: "acp" });
    const providers = makeProviders(cfg);
    expect(providers.small).toBe(providers.brain);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("direct ACP runtime", () => {
  test("opens, prompts, resumes by session/load, and continues the same session", async () => {
    const dir = tmp();
    const runtime = new DirectAcpRuntime();
    const spec = {
      kind: "acp" as const, runner: "local" as const,
      command: ["bun", FAKE_ACP],
      env: { FAKE_STATE: join(dir, "agent"), FAKE_LOAD: "1" },
    };
    const ctx = { cwd: dir, env: {}, task: "task_a" as never, run: "run_a" as never };
    const handle = await runtime.open(spec, ctx);
    const first = await runtime.prompt(spec, handle, "DO:done", ctx);
    expect(first.text).toContain("REPORT done");

    const resumed = await runtime.resume(spec, handle.locator, ctx);
    const second = await runtime.prompt(spec, resumed, "continue", ctx);
    expect(second.text).toContain("HISTORY:1");
    await runtime.close(resumed);
  });
});

describe("chat attachments", () => {
  test("stored images round-trip, resolve to data URLs and reject junk", () => {
    const dir = tmp();
    const store = join(dir, "attachments");
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    const stored = saveAttachment(store, { dataUrl: png, name: "shot.png" });
    expect(stored.url).toBe(`/v1/attachments/${stored.id}`);
    expect(stored.mime).toBe("image/png");
    expect(stored.bytes).toBeGreaterThan(0);

    const read = readAttachment(store, stored.id);
    expect(read?.mime).toBe("image/png");
    expect(read?.bytes.toString("base64")).toBe("iVBORw0KGgoAAAANSUhEUg==");
    expect(resolveAttachmentUrls(store, [stored.url])).toEqual([png]);
    expect(resolveAttachmentUrls(store, ["/v1/attachments/att_00000000000000000000000000000000"])).toEqual([]);

    expect(() => saveAttachment(store, { dataUrl: "data:text/plain;base64,aGk=" })).toThrow();
    expect(() => saveAttachment(store, { dataUrl: "not a data url" })).toThrow();
    expect(readAttachment(store, "../../etc/passwd")).toBeUndefined();
  });

  test("an owner message with an image reaches the model as content parts", async () => {
    const dir = tmp();
    const store = join(dir, "attachments");
    const stored = saveAttachment(store, { dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" });
    const seen: Turn[][] = [];
    const capture: InferenceProvider = {
      id: "litellm",
      label: "capture",
      reply: async (turns) => {
        seen.push(turns);
        return { text: "I see the image.", ms: 0 };
      },
      close: async () => {},
    };
    const ledger = ledgerFor(dir);
    const chat = new ChatService(ledger, capture, undefined, undefined, undefined,
      (urls) => resolveAttachmentUrls(store, urls));
    const ws = ledger.createWorkspace("Images", "app");
    const lobby = ledger.ensureLobby(ws.id);

    const reply = await chat.submit({
      id: "in_image", workspace: ws.id, room: lobby.id,
      text: `what is this?\n\n![shot.png](${stored.url})`, via: "api",
    });
    expect(reply.text).toBe("I see the image.");
    const owner = seen[0]!.find((turn) => turn.role === "user");
    expect(owner?.images).toEqual(["data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="]);
    const parts = contentForTurn(owner!);
    expect(Array.isArray(parts)).toBe(true);
    expect((parts as Array<{ type: string }>).map((part) => part.type)).toEqual(["text", "image_url"]);

    // A follow-up does not resend the older image; the markdown reference stays.
    await chat.submit({ id: "in_image2", workspace: ws.id, room: lobby.id, text: "and now?", via: "api" });
    const followup = seen[1]!.find((turn) => turn.role === "user" && turn.text === "and now?");
    expect(followup?.images).toBeUndefined();

    // A plain text turn stays a string, so providers without vision keep working.
    expect(contentForTurn({ role: "user", text: "hello" })).toBe("hello");
    expect(extractImages("![a](https://example.com/a.png) and ![b](https://example.com/a.png)"))
      .toEqual(["https://example.com/a.png"]);
  });
});

describe("memory and dreaming", () => {
  test("owner remember and forget are durable commands", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger, { provider });
    const chat = new ChatService(ledger, provider, memory);
    const ws = ledger.createWorkspace("Memory commands", "app");
    const lobby = ledger.ensureLobby(ws.id);

    const remembered = await chat.submit({
      id: "in_remember", workspace: ws.id, room: lobby.id,
      text: "remember that the deploy target is staging", via: "api",
    });
    expect(remembered.text).toContain("Remembered");
    const notes = ledger.listNotes({ workspace: ws.id }).data;
    expect(notes).toHaveLength(1);
    expect(notes[0]!.pinned).toBe(true);
    expect(notes[0]!.text).toContain("staging");
    expect(notes[0]!.writtenBy.kind).toBe("owner");

    const forgotten = await chat.submit({
      id: "in_forget", workspace: ws.id, room: lobby.id,
      text: "forget the deploy target", via: "api",
    });
    expect(forgotten.text).toContain("Forgotten");
    expect(ledger.listNotes({ workspace: ws.id }).data).toHaveLength(0);
    expect(ledger.listNotes({ workspace: ws.id, status: "retired" }).data).toHaveLength(1);
  });

  test("a periodic instruction in the prompt creates a durable schedule", async () => {
    expect(parseScheduleIntent("every 5 minutes do x")).toEqual({ cron: "*/5 * * * *", tz: "UTC", goal: "x" });
    expect(parseScheduleIntent("every 2 hours in America/Los_Angeles run the backup"))
      .toEqual({ cron: "0 */2 * * *", tz: "America/Los_Angeles", goal: "run the backup" });
    expect(parseScheduleIntent("daily at 09:30 send the digest"))
      .toEqual({ cron: "30 9 * * *", tz: "UTC", goal: "send the digest" });
    expect(parseScheduleIntent("every weekday at 8:15 review the queue")?.cron).toBe("15 8 * * 1-5");
    expect(parseScheduleIntent("every day I go to the gym")).toBeUndefined();
    expect(parseScheduleIntent("what is the weather?")).toBeUndefined();

    const dir = tmp();
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const chat = new ChatService(ledger, provider, memory);
    const ws = ledger.createWorkspace("Schedules", "app");
    const lobby = ledger.ensureLobby(ws.id);
    const reply = await chat.submit({
      id: "in_schedule", workspace: ws.id, room: lobby.id,
      text: "every 5 minutes check the deploy", via: "api",
    });
    expect(reply.text).toContain("Scheduled");
    expect(reply.text).toContain("Every 5 minutes");
    const schedule = ledger.listTriggers({ workspace: ws.id }).data
      .find((trigger) => trigger.kind === "schedule") as Extract<Trigger, { kind: "schedule" }> | undefined;
    expect(schedule?.cron).toBe("*/5 * * * *");
    expect(schedule?.action.kind).toBe("task");
    if (schedule?.action.kind === "task") {
      expect(schedule.action.goal).toBe("check the deploy");
      expect(schedule.action.agent).toBe(ws.coordinator);
    }
  });

  test("chat forwards streamed deltas for a live room", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const streaming: InferenceProvider = {
      id: "litellm",
      label: "stream",
      reply: async (_turns, options) => {
        options?.onDelta?.("Hel");
        options?.onDelta?.("lo");
        return { text: "Hello", ms: 1 };
      },
      close: async () => {},
    };
    const chat = new ChatService(ledger, streaming);
    const deltas: Array<{ room: string; delta: string; speaker?: string }> = [];
    chat.onDelta = (room, delta, speaker) => deltas.push({ room, delta, speaker });
    const ws = ledger.createWorkspace("Stream", "app");
    const lobby = ledger.ensureLobby(ws.id);

    const reply = await chat.submit({
      id: "in_stream", workspace: ws.id, room: lobby.id, text: "hi", via: "api",
    });
    expect(reply.text).toBe("Hello");
    expect(deltas.map((entry) => entry.delta)).toEqual(["Hel", "lo"]);
    expect(deltas.every((entry) => entry.room === lobby.id)).toBe(true);
    expect(deltas.every((entry) => entry.speaker === ws.coordinator)).toBe(true);
  });

  test("streamed deltas name each speaker in a multi-agent round", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    let call = 0;
    const streaming: InferenceProvider = {
      id: "litellm",
      label: "stream",
      reply: async (_turns, options) => {
        call += 1;
        if (call === 1) {
          options?.onDelta?.("Handing ");
          options?.onDelta?.("off");
          return { text: "Handing off to @coder.", ms: 1 };
        }
        options?.onDelta?.("Done");
        return { text: "Done.", ms: 1 };
      },
      close: async () => {},
    };
    const chat = new ChatService(ledger, streaming);
    const deltas: Array<{ delta: string; speaker?: string }> = [];
    chat.onDelta = (_room, delta, speaker) => deltas.push({ delta, speaker });
    const ws = ledger.createWorkspace("Multi", "app");
    const coder = ledger.createAgent({ workspace: ws.id, name: "Coder", soul: "Ship code." });
    const room = ledger.createRoom({
      workspace: ws.id, name: "Build", members: [ws.coordinator, coder.id],
    });

    await chat.submit({ id: "in_multi", workspace: ws.id, room: room.id, text: "delegate this", via: "api" });
    expect(deltas.map((entry) => entry.delta)).toEqual(["Handing ", "off", "Done"]);
    expect(deltas[0]?.speaker).toBe(ws.coordinator);
    expect(deltas[1]?.speaker).toBe(ws.coordinator);
    expect(deltas[2]?.speaker).toBe(coder.id);
  });

  test("the stream hub fans out deltas with their speaker", () => {
    const hub = new ChatStreamHub();
    const seen: unknown[] = [];
    const off = hub.subscribe("room_x" as never, (event) => seen.push(event));
    hub.publish("room_x" as never, "hi", "agt_1" as never);
    hub.publish("room_x" as never, "", "agt_1" as never);
    hub.publish("room_y" as never, "other", "agt_1" as never);
    off();
    hub.publish("room_x" as never, "later");
    expect(seen).toEqual([{ delta: "hi", speaker: "agt_1" }]);
  });

  test("a channel plugin needs a claimed link before reaching a room", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const replying: InferenceProvider = {
      id: "litellm",
      label: "reply",
      reply: async () => ({ text: "Hi from the room.", ms: 1 }),
      close: async () => {},
    };
    const chat = new ChatService(ledger, replying);
    const registry = await loadPlugins(join(APP_DIR, "..", "plugins"));
    const channels = new ChannelRouter(ledger, chat, registry);
    const ws = ledger.createWorkspace("Channels", "app");
    const source = ledger.createSource({
      workspace: ws.id, plugin: "slack", credential: "slack-test", config: { channel: "D1" },
    });
    const event = (ts: string) => ({
      type: "event_callback",
      event: { type: "message", user: "U9", text: "hello", channel: "D1", ts },
    });

    const unlinked = await channels.ingest(source as Source, event("1.1"));
    expect(unlinked).toEqual({ status: "link_required", plugin: "slack" });
    expect(ledger.rooms(ws.id).some((room) => room.kind === "dm")).toBe(false);

    const issued = ledger.issueChannelLink({ workspace: ws.id, plugin: "slack" });
    expect(issued.code.startsWith("obot-")).toBe(true);
    expect(ledger.channelLinkFor("slack", "U9")).toBeUndefined();
    expect(ledger.claimChannelLink("obot-missing", "U9")).toBeUndefined();
    expect(ledger.claimChannelLink(issued.code, "U9")?.handle).toBe("U9");
    // A code is single-use.
    expect(ledger.claimChannelLink(issued.code, "U2")).toBeUndefined();
    // An expired code cannot be claimed.
    const stale = ledger.issueChannelLink({ workspace: ws.id, plugin: "slack", ttlMs: -1 });
    expect(ledger.claimChannelLink(stale.code, "U2")).toBeUndefined();

    const replied = await channels.ingest(source as Source, event("1.1"));
    expect(replied?.status).toBe("replied");
    const room = ledger.rooms(ws.id).find((entry) => entry.kind === "dm")!;
    const messages = ledger.chat(ws.id, 0, 50, room.id).data;
    expect(messages.map((message) => message.from)).toEqual(["owner", ws.coordinator]);
    expect(messages[0]?.via).toBe("channel:slack");
    expect(messages[1]?.text).toBe("Hi from the room.");

    // The channel retries the same message id; the turn coalesces.
    const retry = await channels.ingest(source as Source, event("1.1"));
    expect(retry?.status).toBe("replied");
    expect(ledger.chat(ws.id, 0, 50, room.id).data.length).toBe(2);

    // Bot messages and empty text never reach an agent.
    expect((await channels.ingest(source as Source, { type: "event_callback", event: { type: "message", bot_id: "B1", user: "U1", text: "bot", ts: "2" } }))?.status).toBe("ignored");
    expect((await channels.ingest(source as Source, { type: "event_callback", event: { type: "message", user: "U9", text: "   ", ts: "3" } }))?.status).toBe("ignored");

    expect(ledger.revokeChannelLink(issued.code)).toBe(true);
    expect(ledger.channelLinkFor("slack", "U9")).toBeUndefined();
  });

  test("a plugin directory extends the core without changing it", async () => {
    const dir = tmp();
    const pluginDir = join(dir, "plugins");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "custom.ts"), `export default {
      id: "custom",
      name: "Custom",
      mode: "push",
      ingest: ({ body }) => [{ id: String(body.id), text: String(body.text), where: "room" }],
      sample: () => ({ id: "c1", text: "custom sample" }),
    };`);
    const registry = await loadPlugins(pluginDir);
    expect(registry.list().map((plugin) => plugin.id)).toEqual(["custom"]);
    const plugin = registry.get("custom") as SourcePlugin;
    const items = plugin.ingest!({ body: { id: "c1", text: "hello from a plugin" }, config: {} });
    expect(items).toEqual([{ id: "c1", text: "hello from a plugin", where: "room" }]);

    const source = {
      id: "src_custom", workspace: "ws_x", plugin: "custom", credential: "none",
      config: {}, allow: [], bots: [], state: "active",
    } as unknown as Source;
    const envelope = contextEnvelope(source, items![0]!);
    expect(envelope.id).toBe("custom:c1");
    expect(envelope.where).toBe("custom:room");
    expect(envelope.actor.id).toBe("custom");
    expect(registry.get("missing")).toBeUndefined();

    // The built-in plugins are just modules in a directory.
    const builtins = await loadPlugins(join(APP_DIR, "..", "plugins"));
    expect(builtins.list().map((entry) => entry.id).sort()).toEqual(["command", "github", "gmail", "slack", "webhook"]);
    expect(builtins.list().find((entry) => entry.id === "slack")?.channel).toBe(true);
    expect(genericItems({ text: "plain body" })[0]?.text).toBe("plain body");
  });

  test("the github plugin emits evidence only for a passed check or a merged PR", () => {
    const repository = { full_name: "acme/obot" };
    const green = githubPlugin.ingest!({
      body: {
        repository,
        check_run: { id: 1, name: "test", conclusion: "success", head_sha: "abc", check_suite: { head_branch: "feat/x" } },
      },
      config: {},
    }) ?? [];
    expect(green).toHaveLength(1);
    expect(green[0]!.observation).toEqual({
      contract: "ci-green", ref: "feat/x", text: "ci-green passed: test on feat/x",
    });

    const red = githubPlugin.ingest!({
      body: { repository, check_run: { id: 2, name: "test", conclusion: "failure", check_suite: { head_branch: "feat/x" } } },
      config: {},
    }) ?? [];
    expect(red).toHaveLength(1);
    expect(red[0]!.observation).toBeUndefined();

    const approved = githubPlugin.ingest!({
      body: {
        repository, action: "submitted",
        pull_request: { number: 7, head: { ref: "feat/x" } },
        review: { id: 3, state: "approved" },
      },
      config: {},
    }) ?? [];
    expect(approved[0]!.observation?.contract).toBe("pr-approved");
    expect(approved[0]!.observation?.ref).toBe("feat/x");

    const merged = githubPlugin.ingest!({
      body: {
        repository, action: "closed",
        pull_request: { number: 7, merged: true, base: { ref: "main" }, head: { ref: "feat/x" } },
      },
      config: {},
    }) ?? [];
    expect(merged[0]!.observation?.contract).toBe("pr-merged");

    // An unrelated event is context without evidence.
    expect(githubPlugin.ingest!({ body: { repository, zen: "hi" }, config: {} })).toEqual([]);
  });

  test("completion evidence attaches only to the task with that contract and branch", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Evidence", "app");
    const role = ledger.defaultRole();
    const worktree = (branch: string) => ({ repo: "acme/obot", branch, base: "main", runner: "local" as const });
    const matching = ledger.createTask({
      workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "ship it",
      contracts: [{ kind: "ci-green" }], worktree: worktree("feat/x"),
    });
    ledger.createTask({
      workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "another branch",
      contracts: [{ kind: "ci-green" }], worktree: worktree("feat/y"),
    });
    ledger.createTask({
      workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "another contract",
      contracts: [{ kind: "pr-merged" }], worktree: worktree("feat/x"),
    });

    const written = ledger.recordObservation({
      workspace: ws.id, contract: "ci-green", ref: "feat/x", text: "ci-green passed: test", source: "github",
    });
    expect(written).toHaveLength(1);
    expect(written[0]!.scope).toEqual({ kind: "task", task: matching.id });
    expect(ledger.observationsFor(matching.id).some((entry) =>
      (entry.body as { text?: string }).text === "ci-green passed: test")).toBe(true);

    // Without a ref, only the contract kind narrows it; both ci-green tasks match.
    const broad = ledger.recordObservation({
      workspace: ws.id, contract: "ci-green", text: "ci-green passed somewhere", source: "github",
    });
    expect(broad).toHaveLength(2);

    // A finished task is not revived by late evidence.
    ledger.updateTask(matching.id, { state: "done" });
    expect(ledger.recordObservation({
      workspace: ws.id, contract: "ci-green", ref: "feat/x", text: "late", source: "github",
    })).toHaveLength(0);
  });

  test("a dream cycle keeps pinned owner notes and adopts cited observations", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger, { provider });
    const ws = ledger.createWorkspace("Dream", "app");
    const note = memory.remember(ws.id, "The owner prefers short replies.");
    ledger.appendLedgerEntry({
      workspace: ws.id, kind: "observation", actor: "owner", text: "ci-green passed on main",
      scope: { kind: "workspace" },
    });

    const consolidation = await memory.dream(ws.id, "manual", { autoAdopt: true });
    expect(consolidation.state).toBe("adopted");
    const notes = ledger.listNotes({ workspace: ws.id }).data;
    expect(notes.some((entry) => entry.id === note.id && entry.pinned)).toBe(true);
    expect(notes.some((entry) => entry.text.includes("ci-green"))).toBe(true);
    memory.remember(ws.id, "The owner prefers short replies.");
    expect(ledger.noteVersions(note.id).length).toBeGreaterThanOrEqual(2);
  });

  test("a model memory with a fabricated citation is staged as a violation", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    // A model that invents a citation. The dream cycle must surface the
    // violation to the owner and never adopt the memory.
    const hallucinating: InferenceProvider = {
      ...provider,
      reply: async () => ({
        text: JSON.stringify({ memories: [{ path: "owner/facts", text: "The owner works at Initech.", cites: ["ent_missing"] }] }),
        ms: 0,
      }),
    };
    const memory = new MemoryService(ledger, { provider: hallucinating });
    const ws = ledger.createWorkspace("Hallucination", "app");
    ledger.appendLedgerEntry({
      workspace: ws.id, kind: "observation", actor: "owner", text: "hello",
      scope: { kind: "workspace" },
    });

    const staged = await memory.dream(ws.id, "manual", { autoAdopt: true });
    expect(staged.state).toBe("staged");
    expect(staged.violations.some((violation) => violation.includes("no durable citation"))).toBe(true);
    expect(ledger.listNotes({ workspace: ws.id }).data.some((note) => note.text.includes("Initech"))).toBe(false);
  });

  test("a staged memory proposal can be adopted or rejected", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const ws = ledger.createWorkspace("Proposals", "app");
    ledger.appendLedgerEntry({
      workspace: ws.id, kind: "observation", actor: "owner", text: "deploy is green",
      scope: { kind: "workspace" },
    });

    const staged = await memory.dream(ws.id, "manual", { autoAdopt: false });
    expect(staged.state).toBe("staged");
    expect(staged.upserts.length).toBeGreaterThan(0);
    expect(ledger.listNotes({ workspace: ws.id }).data).toHaveLength(0);

    const adopted = memory.adopt(staged.id);
    expect(adopted?.consolidation.state).toBe("adopted");
    expect(ledger.listNotes({ workspace: ws.id }).data.some((note) => note.text.includes("deploy"))).toBe(true);

    ledger.appendLedgerEntry({
      workspace: ws.id, kind: "observation", actor: "owner", text: "cache is warm",
      scope: { kind: "workspace" },
    });
    const rejected = await memory.dream(ws.id, "manual", { autoAdopt: false });
    expect(memory.reject(rejected.id, "not useful")?.state).toBe("rejected");
    expect(ledger.listNotes({ workspace: ws.id }).data.some((note) => note.text.includes("cache"))).toBe(false);

    // A proposal whose base notes changed is stale, not silently applied.
    ledger.appendLedgerEntry({
      workspace: ws.id, kind: "observation", actor: "owner", text: "queue is empty",
      scope: { kind: "workspace" },
    });
    const stale = await memory.dream(ws.id, "manual", { autoAdopt: false });
    memory.remember(ws.id, "A newer owner note changed the digest.");
    expect(memory.adopt(stale.id)?.consolidation.state).toBe("stale");
  });

  test("a dream window advances only over the entries it read", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const ws = ledger.createWorkspace("Window", "app");
    const seqs: number[] = [];
    for (let i = 0; i < 205; i++) {
      seqs.push(ledger.appendLedgerEntry({
        workspace: ws.id, kind: "chat.owner", actor: "owner", text: `owner note ${i}`,
      }).seq);
    }
    const first = await memory.dream(ws.id);
    expect(first.window.toSeq).toBe(seqs[199]!);
    const second = await memory.dream(ws.id);
    expect(second.window.fromSeq).toBe(seqs[199]!);
    expect(second.window.toSeq).toBe(seqs[204]!);
  });

  test("injection retrieves a remembered fact and is attached to the reply", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger, { provider });
    const chat = new ChatService(ledger, provider, memory);
    const ws = ledger.createWorkspace("Injection", "app");
    const lobby = ledger.ensureLobby(ws.id);
    const note = memory.remember(ws.id, "The deploy target is staging.");

    const injection = await memory.inject(ws.id, "What is the deploy target?");
    expect(injection.text).toContain("staging");
    expect(injection.memory.notes).toContain(note.id);

    const reply = await chat.submit({
      id: "in_inject", workspace: ws.id, room: lobby.id,
      text: "What is the deploy target?", via: "api",
    });
    expect(reply.memory?.notes).toContain(note.id);
    expect(reply.memory?.bytes).toBeGreaterThan(0);
  });

  test("ordinary language infers a durable memory without a command prefix", async () => {
    expect(inferMemory("always use staging for the demo deploy")?.reason).toBe("preference");
    expect(inferMemory("I already told you the deploy target is staging")?.reason).toBe("frustration");
    expect(inferMemory("what is the deploy target?")).toBeUndefined();
    // Softened, natural phrasings must also infer.
    expect(inferMemory("Can you remember that we deploy to staging?")?.text).toContain("we deploy to staging");
    expect(inferMemory("We should always use staging for demos")?.text).toBe("Always use staging for demos");
    expect(inferMemory("I always want short updates")?.text).toBe("Always want short updates");
    expect(inferMemory("Please never push to main")?.text).toBe("Never push to main");
    expect(inferMemory("I don't remember where the config lives")).toBeUndefined();

    const dir = tmp();
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger, { provider });
    const chat = new ChatService(ledger, provider, memory);
    const ws = ledger.createWorkspace("Inferred memory", "app");
    const lobby = ledger.ensureLobby(ws.id);

    await chat.submit({
      id: "in_always", workspace: ws.id, room: lobby.id,
      text: "always use staging for the demo deploy", via: "api",
    });
    const notes = ledger.listNotes({ workspace: ws.id }).data;
    expect(notes.some((note) => note.text.toLowerCase().includes("staging") && note.pinned)).toBe(true);
  });

  test("recall returns notes and ledger entries with scores", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const ws = ledger.createWorkspace("Recall", "app");
    memory.remember(ws.id, "The release checklist is in docs/release.md.");
    ledger.appendLedgerEntry({ workspace: ws.id, kind: "observation", actor: "owner", text: "release 1.4 shipped" });

    const hits = memory.recall(ws.id, "release checklist");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.kind === "note" || hits[0]!.kind === "observation").toBe(true);
    expect(hits[0]!.score).toBeGreaterThan(0);
  });
});

describe("skills, generic profile memory and engagement", () => {
  test("a disk skill is listed and injected into an agent prompt", () => {
    const dir = tmp();
    const skillsRoot = join(dir, "skills");
    mkdirSync(join(skillsRoot, "skill_demo"), { recursive: true });
    writeFileSync(join(skillsRoot, "skill_demo", "SKILL.md"), "# Demo skill\n\nRun demo.ts.\n");
    writeFileSync(join(skillsRoot, "skill_demo", "demo.ts"), "console.log('ok');\n");
    const store = new SkillStore(skillsRoot);
    expect(store.source.git).toBeUndefined();
    const bundle = store.get("skill_demo");
    expect(bundle?.name).toBe("Demo skill");
    expect(bundle?.files).toContain("demo.ts");

    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Skills", "app");
    const agent = ledger.createAgent({ workspace: ws.id, name: "Skilled", soul: "Use skills.", skills: ["skill_demo" as never] });
    const injected = store.inject(agent);
    expect(injected).toContain("Demo skill");
    expect(injected).toContain("Run demo.ts");
    expect(store.list().length).toBe(1);
  });

  test("a git skills root is cloned and reports its commit", () => {
    const dir = tmp();
    const repo = join(dir, "repo");
    const commit = gitRepo(repo, {
      "skill_demo/SKILL.md": "# Demo skill\n\nRun run.ts.\n",
      "skill_demo/run.ts": "console.log('v1');\n",
    });
    const cache = join(dir, "cache");
    const store = new SkillStore(`file://${repo}`, cache);
    expect(store.source.git?.url).toBe(`file://${repo}`);
    expect(store.source.git?.commit).toBe(commit);
    expect(store.root.startsWith(cache)).toBe(true);
    expect(store.list().map((bundle) => bundle.id)).toEqual(["skill_demo"]);
    expect(store.get("skill_demo")?.files).toContain("run.ts");
  });

  test("refreshing a git skills root picks up a new commit", () => {
    const dir = tmp();
    const repo = join(dir, "repo");
    gitRepo(repo, { "skill_demo/SKILL.md": "# Demo skill\n\nRun run.ts.\n" });
    const store = new SkillStore(`file://${repo}`, join(dir, "cache"));
    const first = store.source.git!.commit;

    const next = gitCommit(repo, { "skill_demo/SKILL.md": "# Demo skill v2\n\nRun run.ts.\n" }, "v2");
    store.refresh();

    expect(store.source.git!.commit).toBe(next);
    expect(store.source.git!.commit).not.toBe(first);
    expect(store.get("skill_demo")?.instructions).toContain("v2");
  });

  test("a local git skills root is detected without cloning", () => {
    const dir = tmp();
    const repo = join(dir, "repo");
    const commit = gitRepo(repo, { "skill_demo/SKILL.md": "# Local skill\n" });
    const store = new SkillStore(repo, join(dir, "cache"));
    expect(store.root).toBe(repo);
    expect(store.source.git?.commit).toBe(commit);
    expect(store.source.git?.url).toBeUndefined();
    expect(store.list().map((bundle) => bundle.id)).toEqual(["skill_demo"]);
  });

  test("authoring a skill writes SKILL.md and commits it in a git root", () => {
    const dir = tmp();
    const repo = join(dir, "repo");
    gitRepo(repo, { "skill_demo/SKILL.md": "# Demo skill\n" });
    const store = new SkillStore(repo, join(dir, "cache"));

    const written = store.write({
      id: "reserve-california",
      name: "Reserve California",
      instructions: "Search by radius and rig length before suggesting a campsite.",
    });
    expect(written.bundle.id).toBe("skill_reserve-california");
    expect(written.bundle.name).toBe("Reserve California");
    expect(written.bundle.instructions).toContain("# Reserve California");
    expect(written.bundle.instructions).toContain("rig length");
    expect(written.commit).toBe(store.source.git?.commit);
    expect(store.list().map((bundle) => bundle.id)).toContain("skill_reserve-california");

    const history = store.history();
    expect(history[0]?.commit).toBe(written.commit!);
    expect(history[0]?.subject).toBe("skill: skill_reserve-california");

    // Authoring is a slug, not arbitrary text; a plain directory skips the commit.
    expect(() => store.write({ id: "../escape", name: "x", instructions: "y" })).toThrow();
    expect(() => store.write({ id: "ok", name: "", instructions: "y" })).toThrow();
    const plain = new SkillStore(join(dir, "plain"));
    const local = plain.write({ id: "local", name: "Local", instructions: "Just a file." });
    expect(local.bundle.id).toBe("skill_local");
    expect(local.commit).toBeUndefined();
    expect(plain.history()).toEqual([]);
    expect(readFileSync(join(dir, "plain", "skill_local", "SKILL.md"), "utf8")).toContain("# Local");
  });

  test("a skill's commits show the changed files and the diff", () => {
    const dir = tmp();
    const repo = join(dir, "repo");
    gitRepo(repo, {
      "skill_demo/SKILL.md": "# Demo skill\n\nRun demo.ts.\n",
      "skill_demo/old.txt": "retire me\n",
    });
    const store = new SkillStore(repo, join(dir, "cache"));
    const written = store.write({
      id: "reserve-california",
      name: "Reserve California",
      instructions: "Search by radius and rig length.",
    });
    const later = gitCommit(repo, {
      "skill_demo/SKILL.md": "# Demo skill\n\nRun demo.ts and demo2.ts.\n",
      "skill_demo/demo2.ts": "console.log('v2');\n",
    }, "demo: v2");

    // Per-skill history: only the commits that touched this bundle.
    const demo = store.commitsFor("skill_demo");
    expect(demo.map((entry) => entry.commit)).toEqual([later, store.history().at(-1)!.commit]);
    const own = store.commitsFor("skill_reserve-california");
    expect(own).toHaveLength(1);
    expect(own[0]!.commit).toBe(written.commit!);
    expect(store.commitsFor("skill_missing")).toEqual([]);

    // A commit view names every file, its status, and carries a readable diff.
    const view = store.commitView(later)!;
    expect(view.commit).toBe(later);
    expect(view.subject).toBe("demo: v2");
    expect(view.current).toBe(true);
    expect(view.skills).toContain("skill_demo");
    expect(view.files).toEqual([
      expect.objectContaining({ path: "skill_demo/SKILL.md", status: "modified" }),
      expect.objectContaining({ path: "skill_demo/demo2.ts", status: "added" }),
    ]);
    expect(view.diff).toContain("+console.log('v2');");
    expect(view.diff).toContain("-Run demo.ts.");
    expect(view.truncated).toBe(false);

    // A short prefix resolves to the full commit, and the authored commit shows an add.
    const short = store.commitView(later.slice(0, 7))!;
    expect(short.commit).toBe(later);
    const authored = store.commitView(written.commit!)!;
    expect(authored.files).toEqual([
      expect.objectContaining({ path: "skill_reserve-california/SKILL.md", status: "added" }),
    ]);
    expect(authored.skills).toEqual(["skill_reserve-california"]);

    const removed = gitCommit(repo, { "skill_demo/old.txt": "" }, "demo: remove old");
    gitRun(repo, ["rm", "--quiet", "skill_demo/old.txt"]);
    gitRun(repo, ["commit", "-m", "demo: drop old"]);
    const dropped = store.commitView(gitRun(repo, ["rev-parse", "HEAD"]))!;
    expect(dropped.files).toEqual([
      expect.objectContaining({ path: "skill_demo/old.txt", status: "deleted" }),
    ]);
    expect(removed).not.toBe(dropped.commit);
  });

  test("a commit view refuses an injected or unknown ref and caps a huge diff", () => {
    const dir = tmp();
    const repo = join(dir, "repo");
    gitRepo(repo, { "skill_demo/SKILL.md": "# Demo\n" });
    const store = new SkillStore(repo, join(dir, "cache"));

    // Nothing that could be read as a git option or another path gets through.
    for (const bad of ["--help", "HEAD", "main", "../../etc/passwd", "abc", "0".repeat(40)]) {
      expect(store.commitView(bad)).toBeUndefined();
    }
    expect(store.commitsFor("../escape")).toEqual([]);
    const plain = new SkillStore(join(dir, "plain"));
    expect(plain.commitView("a".repeat(40))).toBeUndefined();

    // A diff larger than the cap is truncated and says so.
    const huge = gitCommit(repo, { "skill_demo/big.txt": "x".repeat(200_000) }, "demo: huge");
    const view = store.commitView(huge)!;
    expect(view.truncated).toBe(true);
    expect(view.diff.length).toBeLessThanOrEqual(64 * 1024);
    expect(view.files[0]).toMatchObject({ path: "skill_demo/big.txt", status: "added" });
  });

  test("the skill script searches by radius and rig length", () => {
    const script = join(APP_DIR, "..", "skills", "skill_reserve_california", "search.ts");
    const run = Bun.spawnSync(["bun", script, "--zip", "94901", "--radius", "200", "--length", "21"]);
    expect(run.exitCode).toBe(0);
    const out = JSON.parse(run.stdout.toString()) as {
      city: string;
      campsites: Array<{ name: string; distanceMi: number; maxRvFt: number }>;
    };
    expect(out.city).toBe("San Rafael, CA");
    expect(out.campsites.length).toBeGreaterThan(0);
    expect(out.campsites.every((camp) => camp.distanceMi <= 200 && camp.maxRvFt >= 21)).toBe(true);
    expect(out.campsites.some((camp) => camp.name === "China Camp State Park")).toBe(true);
  });

  test("generic graph claims are inferred without domain knowledge", () => {
    const claims = inferClaims('I have a campervan (21") near 94901');
    expect(claims.some((claim) => claim.path === "me/has/campervan-21" && /campervan \(21"\)/.test(claim.text))).toBe(true);
    expect(claims.some((claim) => claim.path === "me/near/94901")).toBe(true);
    expect(claims.every((claim) => claim.scope.kind === "workspace")).toBe(true);
    expect(inferClaims("what is the weather?")).toEqual([]);
    expect(inferClaims("I work at Acme").map((claim) => claim.path)).toEqual(["me/works_at/acme"]);
  });

  test("the memory graph is generic and person is one projection", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const ws = ledger.createWorkspace("Graph", "app");
    const input = ledger.appendLedgerEntry({
      workspace: ws.id, kind: "chat.owner", actor: "owner", text: "seed",
    });
    memory.rememberFact(ws.id, "me/has/campervan", "Owner has a campervan.", { kind: "workspace" }, input.id);
    memory.rememberFact(ws.id, "person/friend", "A friend.", { kind: "person", person: "owner" }, input.id);
    memory.rememberFact(ws.id, "project/obot/stack", "Obot uses bun.", { kind: "workspace" }, input.id);

    const all = memory.graph(ws.id);
    expect(all.roots).toEqual(["me", "person", "project"]);
    expect(all.edges.some((edge) =>
      edge.from === "me" && edge.relation === "has" && edge.to === "me/has")).toBe(true);
    expect(all.nodes.some((node) => node.id === "me/has/campervan" && node.notes.length === 1)).toBe(true);

    const person = memory.graph(ws.id, "person");
    expect(person.root).toBe("person");
    expect(person.nodes.map((node) => node.id)).toEqual(["person", "person/friend"]);
    expect(person.edges.map((edge) => edge.to)).toEqual(["person/friend"]);

    const project = memory.graph(ws.id, "project");
    expect(project.edges.map((edge) => edge.to)).toEqual(["project/obot", "project/obot/stack"]);
  });

  test("a new graph claim schedules one generic follow-up", () => {
    const dir = tmp();
    const cfg = config(dir, { engage: "suggest", engageDelayMs: 60_000 });
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const engagement = new EngagementService(ledger, cfg);
    const ws = ledger.createWorkspace("Follow", "app");
    const input = ledger.appendLedgerEntry({
      workspace: ws.id, kind: "chat.owner", actor: "owner", text: 'I have a campervan (21") near 94901',
    });
    const facts = memory.observeClaims(ws.id, 'I have a campervan (21") near 94901', input.id);
    expect(facts.length).toBe(2);
    engagement.afterFacts(ws.id, facts);
    const checks = ledger.listTriggers({ workspace: ws.id }).data.filter((trigger) => trigger.kind === "check");
    expect(checks.length).toBe(1);
    const check = checks[0] as Extract<Trigger, { kind: "check" }>;
    expect(check.reason).toContain("campervan");
    expect(Date.parse(check.at)).toBeGreaterThan(Date.now() + 30_000);
  });

  test("engagement off stores facts but schedules nothing", () => {
    const dir = tmp();
    const cfg = config(dir, { engage: "off" });
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const engagement = new EngagementService(ledger, cfg);
    const ws = ledger.createWorkspace("Quiet", "app");
    const facts = memory.observeClaims(ws.id, "I have a campervan 21 ft near 94901");
    expect(facts.length).toBe(2);
    engagement.afterFacts(ws.id, facts);
    expect(ledger.listTriggers({ workspace: ws.id }).data.some((trigger) => trigger.kind === "check")).toBe(false);
  });
});

describe("plugins and command polling", () => {
  test("the generic command plugin maps items and the core labels the envelope", () => {
    const items = parseContextItems(JSON.stringify({
      items: [{
        id: "m1", text: "I found a site", from: { email: "ada@example.com" },
        at: "2026-01-01T00:00:00Z", thread: "t1", where: "inbox",
      }],
    }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "m1", text: "I found a site", actor: "ada@example.com", where: "inbox", threads: ["t1"],
    });
    const source = {
      id: "src_mail", workspace: "ws_x", plugin: "command", credential: "none",
      config: {}, allow: [], bots: [], state: "active",
    } as unknown as Source;
    const envelope = contextEnvelope(source, items[0]!);
    expect(envelope.id).toBe("command:m1");
    expect(envelope.kind).toBe("message");
    expect(envelope.where).toBe("command:inbox");
    expect(envelope.actor.id).toBe("ada@example.com");
    expect(envelope.threads).toEqual(["command:t1"]);
    expect(envelope.text).toContain("I found a site");
    expect(parseContextItems("not json")).toEqual([]);
    expect(parseContextItems(JSON.stringify([{ text: "no id" }]))).toEqual([]);
  });

  test("polls a command on an interval, delivers new context and advances the cursor", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Poll", "app");
    const script = join(dir, "poll.ts");
    writeFileSync(script, `console.log(JSON.stringify([{
      id: "m1", text: "Hi", at: "2026-01-01T00:00:00Z", thread: "t1", where: "inbox"
    }]));`);
    const source = ledger.createSource({
      workspace: ws.id,
      plugin: "command",
      credential: "command-managed",
      config: { command: ["bun", script], pollMs: 60_000, mailbox: "inbox" },
    });

    const registry = await loadPlugins(join(APP_DIR, "..", "plugins"));
    const delivered: Envelope[] = [];
    const poller = new CommandPoller(ledger, registry, {
      everyMs: 60_000,
      deliver: async (envelope) => { delivered.push(envelope); },
    });

    expect(await poller.tick(Date.parse("2026-01-01T00:00:00Z"))).toBe(1);
    expect(delivered[0]!.id).toBe("command:m1");
    expect(delivered[0]!.where).toBe("command:inbox");
    expect(delivered[0]!.text).toContain("Hi");
    expect(Date.parse(String(ledger.getSource(source.id)?.config.cursor))).toBe(Date.parse("2026-01-01T00:00:00Z"));

    // The interval skips a tick that arrives too soon.
    expect(await poller.tick(Date.parse("2026-01-01T00:00:10Z"))).toBe(0);
    // After the interval, the cursor suppresses the same item.
    expect(await poller.tick(Date.parse("2026-01-01T00:02:00Z"))).toBe(0);
    expect(delivered).toHaveLength(1);
  });

  test("placeholders read any source config key, not a hardcoded domain", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Placeholders", "app");
    const script = join(dir, "scope.ts");
    writeFileSync(script, `const [scope, cursor] = process.argv.slice(2);
console.log(JSON.stringify([{
  id: "e1", text: "Scope " + scope, at: "2026-02-01T09:00:00Z", where: scope
}]));`);
    const source = ledger.createSource({
      workspace: ws.id,
      plugin: "command",
      credential: "command-managed",
      config: { command: ["bun", script, "{scope}", "{cursor}"], pollMs: 60_000, scope: "primary" },
    });

    const registry = await loadPlugins(join(APP_DIR, "..", "plugins"));
    const delivered: Envelope[] = [];
    const poller = new CommandPoller(ledger, registry, {
      everyMs: 60_000,
      deliver: async (envelope) => { delivered.push(envelope); },
    });

    expect(await poller.tick(Date.parse("2026-02-01T00:00:00Z"))).toBe(1);
    expect(delivered[0]!.id).toBe("command:e1");
    expect(delivered[0]!.where).toBe("command:primary");
    expect(delivered[0]!.text).toBe("Scope primary");
    expect(Date.parse(String(ledger.getSource(source.id)?.config.cursor))).toBe(Date.parse("2026-02-01T09:00:00Z"));

    // The cursor suppresses the same item on the next poll.
    expect(await poller.tick(Date.parse("2026-02-01T01:00:00Z"))).toBe(0);
    expect(delivered).toHaveLength(1);
  });
});

describe("workspace export and import", () => {
  test("an export restores a workspace with remapped ids and its history", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const seed = seedDemo(ledger, memory, "Export Co");
    const { snapshot, sha256 } = ledger.exportWorkspace(seed.workspace.id);
    expect(sha256).toHaveLength(64);
    expect((snapshot.agents as unknown[]).length).toBeGreaterThanOrEqual(3);
    const job = ledger.createExport(seed.workspace.id, { kind: "workspace", workspace: seed.workspace.id, include: ["ledger", "notes", "config"] });
    expect(job.state).toBe("ready");
    expect(ledger.exportPayload(job.id)).toContain("obot-export/1");

    const restored = ledger.importWorkspace(snapshot, "Restored Co");
    expect(restored.id).not.toBe(seed.workspace.id);
    expect(restored.name).toBe("Restored Co");
    expect(ledger.listAgents(restored.id).data.map((agent) => agent.name)).toEqual(expect.arrayContaining(["Ava", "Milo", "Nia"]));
    expect(ledger.rooms(restored.id).length).toBeGreaterThanOrEqual(2);
    expect(ledger.listNotes({ workspace: restored.id }).data.length).toBe(3);
    expect(ledger.listTasks({ workspace: restored.id }).data.length).toBeGreaterThanOrEqual(2);
    expect(ledger.entriesForWorkspace(restored.id).length).toBeGreaterThan(0);
    expect(ledger.listTriggers({ workspace: restored.id }).data.some((trigger) => trigger.kind === "schedule")).toBe(true);

    const nia = seed.agents.find((agent) => agent.name === "Nia")!;
    const file = ledger.exportAgent(nia.id)!;
    expect(file.format).toBe("obot-agent/1");
    expect(file.agent.name).toBe("Nia");
    const imported = ledger.importAgent(restored.id, file);
    expect(imported.name).toBe("Nia");
    expect(ledger.getAgent(imported.id)?.soul.text).toContain("engineer");
  });
});

describe("rate limiter", () => {
  test("a fixed window allows max attempts, then resets", () => {
    const limiter = new RateLimiter(2, 1_000);
    expect(limiter.allow("a", 0)).toBe(true);
    expect(limiter.allow("a", 10)).toBe(true);
    expect(limiter.allow("a", 20)).toBe(false);
    expect(limiter.retryAfter("a", 20)).toBe(1);
    expect(limiter.allow("a", 1_000)).toBe(true);
    expect(limiter.allow("b", 20)).toBe(true);
    expect(limiter.retryAfter("missing", 20)).toBe(0);
  });
});

describe("device pairing", () => {
  test("a QR offer derives one key on both sides and seals frames", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const service = new PairingService(ledger, { publicUrl: "http://100.64.0.2:8787" });
    const offer = service.offer({ name: "Phone" });
    expect(offer.qr.startsWith("obot://pair?")).toBe(true);
    const parsed = new URL(offer.qr);
    expect(parsed.searchParams.get("v")).toBe("1");
    expect(parsed.searchParams.get("u")).toBe("http://100.64.0.2:8787");
    expect(parsed.searchParams.get("c")).toBe(offer.code);
    expect(parsed.searchParams.get("k")).toBe(offer.publicKey);
    expect(parsed.searchParams.get("f")).toBe(offer.fingerprint);
    // The discovery payload carries no token or workspace.
    expect(offer.qr.includes("token")).toBe(false);
    expect(offer.qr.includes("ws_")).toBe(false);

    const client = generateKeyPairSync("x25519");
    const clientPublic = (client.publicKey.export({ format: "jwk" }) as { x: string }).x;
    const accepted = service.accept({ code: offer.code, publicKey: clientPublic, name: "Pixel" });
    expect(accepted.device.name).toBe("Pixel");
    expect(accepted.serverPublicKey).toBe(offer.publicKey);
    expect(service.fingerprint).toBe(offer.fingerprint);
    expect(accepted.device.fingerprint).toHaveLength(19);

    const clientKey = deriveClientKey({
      privateKey: client.privateKey,
      serverPublicKey: accepted.serverPublicKey,
      code: offer.code,
    });
    // The server proved it derived the same key.
    expect(accepted.proof).toBe(proofFor(clientKey, offer.code));

    const frame = seal(clientKey, JSON.stringify({ method: "GET", path: "/v1/health" }));
    expect(open(clientKey, frame)?.toString()).toContain("/v1/health");
    // Tampering breaks the auth tag.
    expect(open(clientKey, { nonce: frame.nonce, box: `${frame.box.slice(0, -4)}AAAA` })).toBeUndefined();
    // Another device's key cannot open it.
    const other = generateKeyPairSync("x25519");
    const otherKey = deriveClientKey({
      privateKey: other.privateKey,
      serverPublicKey: accepted.serverPublicKey,
      code: offer.code,
    });
    expect(open(otherKey, frame)).toBeUndefined();

    // The server identity survives a restart.
    const second = new PairingService(ledger, { publicUrl: "http://100.64.0.2:8787" });
    expect(second.fingerprint).toBe(offer.fingerprint);

    expect(service.devices()).toHaveLength(1);
    expect(service.deviceForToken(accepted.token)?.id).toBe(accepted.device.id);
    expect(service.revoke(accepted.device.id)).toBe(true);
    expect(service.deviceForToken(accepted.token)).toBeUndefined();
    expect(service.revoke("dev_00000000000000000000")).toBe(false);
  });

  test("codes are single-use, expire and reject bad keys", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const service = new PairingService(ledger, { publicUrl: "http://localhost:8787" });
    const client = generateKeyPairSync("x25519");
    const clientPublic = (client.publicKey.export({ format: "jwk" }) as { x: string }).x;

    expect(() => service.accept({ code: "badcode1", publicKey: clientPublic })).toThrow(PairingError);
    expect(() => service.accept({ code: service.offer().code, publicKey: "not-a-key" })).toThrow(PairingError);

    const expired = service.offer({ ttlMs: -1 });
    expect(() => service.accept({ code: expired.code, publicKey: clientPublic })).toThrow(PairingError);

    const once = service.offer({ name: "Tablet" });
    expect(service.accept({ code: once.code, publicKey: clientPublic }).device.name).toBe("Tablet");
    expect(() => service.accept({ code: once.code, publicKey: clientPublic })).toThrow(PairingError);
    expect(service.devices()).toHaveLength(1);
  });
});

describe("sealed device transport", () => {
  test("sequence numbers reject replay, gaps and direction swaps", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const service = new PairingService(ledger, { publicUrl: "http://100.64.0.2:8787" });
    const offer = service.offer();
    const client = generateKeyPairSync("x25519");
    const clientPublic = (client.publicKey.export({ format: "jwk" }) as { x: string }).x;
    const accepted = service.accept({ code: offer.code, publicKey: clientPublic });
    const clientKey = deriveClientKey({
      privateKey: client.privateKey,
      serverPublicKey: accepted.serverPublicKey,
      code: offer.code,
    });

    // The server re-derives the same key without storing it.
    const serverKey = service.deriveDeviceKey(accepted.device.id);
    expect(serverKey?.equals(clientKey)).toBe(true);

    const device = new SealedChannel(clientKey, accepted.device.id, "device");
    const server = new SealedChannel(serverKey!, accepted.device.id);

    const first = device.seal(JSON.stringify({ method: "health" }));
    expect(first.seq).toBe(1);
    expect(server.open(first)).toContain("health");
    // The same frame cannot be replayed.
    expect(server.open(first)).toBeUndefined();

    const second = device.seal("two");
    expect(server.open(second)).toBe("two");

    // A frame from the other direction has a different AAD.
    const serverFrame = server.seal("down");
    expect(server.open(serverFrame)).toBeUndefined();
    expect(device.open(serverFrame)).toBe("down");

    // A rewritten sequence no longer matches the tag.
    const third = device.seal("three");
    expect(server.open({ ...third, seq: third.seq + 1 })).toBeUndefined();
    expect(server.open(third)).toBe("three");
    expect(server.open({ ...third, box: `${third.box.slice(0, -4)}AAAA` })).toBeUndefined();

    expect(parseWireFrame({ seq: 1, nonce: "n", box: "b" })).toEqual({ seq: 1, nonce: "n", box: "b" });
    expect(parseWireFrame({ seq: "1" })).toBeUndefined();
    expect(parseSealedRequest({ id: 7, method: "ping" })).toEqual({ id: 7, method: "ping" });
    expect(parseSealedRequest({ method: 3 })).toBeUndefined();

    // Revoking the device also removes its ability to derive the key.
    expect(service.revoke(accepted.device.id)).toBe(true);
    expect(service.deriveDeviceKey(accepted.device.id)).toBeUndefined();
  });
});

describe("discovery record", () => {
  test("the public record exposes no workspace, owner or token data", () => {
    const record = discoveryRecord({
      publicUrl: "https://obot.example.com/",
      publicKey: "public-key",
      fingerprint: "ABCD-EFGH",
    });
    expect(Object.keys(record).sort()).toEqual([...DISCOVERY_KEYS].sort());
    expect(record.endpoint).toBe("https://obot.example.com");
    const wire = JSON.stringify(record);
    expect(wire).not.toContain("ws_");
    expect(wire).not.toContain("token");
    expect(wire).not.toContain("workspace");
    expect(wire).not.toContain("owner");
  });
});

describe("read-only ledger query", () => {
  test("SELECT runs, unsafe statements fail and rows are capped", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const workspace = ledger.createWorkspace("Query WS", "app");
    const result = runReadOnly(ledger.db,
      `SELECT id, name FROM workspaces WHERE id = '${workspace.id}'`);
    expect(result.columns).toEqual(["id", "name"]);
    expect(result.rows).toEqual([[workspace.id, "Query WS"]]);
    expect(result.truncated).toBe(false);

    for (const sql of [
      "DELETE FROM workspaces",
      "SELECT 1; DROP TABLE workspaces",
      "PRAGMA table_info(workspaces)",
      "SELECT * FROM sqlite_master",
      "SELECT load_extension('x')",
      "SELECT * FROM workspaces -- comment",
      "SELECT * FROM workspaces /* comment */",
    ]) {
      expect(() => validateReadOnly(sql)).toThrow(QueryError);
    }
    expect(() => validateReadOnly("UPDATE workspaces SET name = 'x'")).toThrow(QueryError);

    // A missing column is a bad query, not a crash.
    expect(() => runReadOnly(ledger.db, "SELECT missing FROM workspaces")).toThrow(QueryError);
    // The connection is writable again after the gate closes.
    expect(ledger.db.query("PRAGMA query_only").get()).toEqual({ query_only: 0 });
  });

  test("only allowlisted tables are reachable", () => {
    expect(() => validateReadOnly("SELECT * FROM users")).toThrow(QueryError);
    expect(() => validateReadOnly("SELECT * FROM workspaces JOIN secrets ON 1")).toThrow(QueryError);
    expect(() => validateReadOnly("SELECT * FROM workspaces")).not.toThrow();
  });
});

describe("demo seed", () => {
  test("a seeded workspace has a team, rooms, tasks and memories", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const memory = new MemoryService(ledger);
    const seed = seedDemo(ledger, memory, "Demo Co");
    expect(seed.workspace.name).toBe("Demo Co");
    expect(seed.agents.map((agent) => agent.name)).toEqual(expect.arrayContaining(["Ava", "Milo", "Nia"]));
    expect(seed.rooms.some((room) => room.name === "Launch")).toBe(true);
    expect(seed.rooms.some((room) => room.kind === "dm")).toBe(true);
    expect(seed.tasks.length).toBeGreaterThanOrEqual(2);
    expect(seed.notes.length).toBe(3);
    expect(seed.notes.every((note) => note.cites.length > 0)).toBe(true);
    expect(ledger.listAttention({ workspace: seed.workspace.id, state: "open" }).data.length).toBeGreaterThan(0);
    expect(ledger.listTriggers({ workspace: seed.workspace.id }).data.some((trigger) => trigger.kind === "schedule")).toBe(true);
  });
});

describe("credential vault", () => {
  test("a secret is sealed with AAD and the keyfile is private", () => {
    const dir = tmp();
    const keyFile = join(dir, "vault.key");
    const vault = new SecretVault({ keyFile });
    const sealed = vault.seal("cred_a", "s3cret-value");
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(sealed.includes("s3cret")).toBe(false);
    expect(vault.open("cred_a", sealed)).toBe("s3cret-value");
    // The record id is authenticated, so moving the ciphertext fails.
    expect(() => vault.open("cred_b", sealed)).toThrow();
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    // A restart with the same keyfile opens the previous value.
    expect(new SecretVault({ keyFile }).open("cred_a", sealed)).toBe("s3cret-value");
  });

  test("the ledger stores credentials sealed and returns metadata only", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const credential = ledger.putCredential({ name: "Hook", kind: "webhook", secret: "whsec-top-secret" });
    expect(credential.id).toMatch(/^cred_/);
    expect(credential.fingerprint).toMatch(/^sha256:[a-f0-9]{32}$/);
    expect(credential.rotatedAt).toBeUndefined();
    expect(ledger.listCredentials().data).toEqual([credential]);
    expect(ledger.credentialSecret(credential.id)).toBe("whsec-top-secret");
    expect(ledger.resolveCredential(credential.id)).toBe("whsec-top-secret");
    expect(ledger.resolveCredential("legacy-plain-secret")).toBe("legacy-plain-secret");
    expect(ledger.resolveCredential("cred_missing")).toBeUndefined();

    // Neither the database nor the API surface contains the plaintext.
    const raw = readFileSync(join(dir, "obot.db")).toString("latin1");
    expect(raw.includes("whsec-top-secret")).toBe(false);
    expect(JSON.stringify(ledger.listCredentials())).not.toContain("whsec-top-secret");

    const rotated = ledger.putCredential({
      id: credential.id, name: "Hook", kind: "webhook", secret: "whsec-rotated",
    });
    expect(rotated.fingerprint).not.toBe(credential.fingerprint);
    expect(rotated.rotatedAt).toBeDefined();
    expect(ledger.credentialSecret(credential.id)).toBe("whsec-rotated");

    // A source reference blocks deletion until the source is gone.
    const ws = ledger.createWorkspace("Vault", "app");
    const source = ledger.createSource({
      workspace: ws.id, plugin: "webhook", credential: credential.id,
    });
    expect(ledger.deleteCredential(credential.id)).toEqual({ removed: false, inUse: source.id });
    expect(ledger.deleteSource(source.id)).toBe(true);
    expect(ledger.deleteCredential(credential.id)).toEqual({ removed: true });
    expect(ledger.deleteCredential(credential.id)).toEqual({ removed: false });
  });
});

describe("ambient loop", () => {
  test("a schedule slot fires once and an explicit event trigger starts one task", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    const ambient = new AmbientLoop(ledger, supervisor, provider);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Ambient", "app");
    const role = ledger.defaultRole();
    const schedule: Trigger = {
      id: "trg_once" as never, workspace: ws.id, kind: "schedule", enabled: true,
      cron: "* * * * *", tz: "UTC", misfire: "runOnce", overlap: "skip",
      action: { kind: "task", agent: ws.coordinator, role: role.id, goal: "Scheduled goal" },
    };
    ledger.putTrigger(schedule);
    ledger.advanceTrigger(schedule.id, new Date(Date.now() - 1_000).toISOString());
    await ambient.tick();
    await supervisor.drain();
    const afterFirst = ledger.listTasks({ workspace: ws.id }).data.filter((t) => t.goal === "Scheduled goal");
    expect(afterFirst).toHaveLength(1);
    await ambient.tick();
    expect(ledger.listFirings(schedule.id).data).toHaveLength(1);

    const event: Trigger = {
      id: "trg_event" as never, workspace: ws.id, kind: "event", enabled: true,
      when: "e.kind == 'push' && e.text.contains('deploy')", mode: "explicit", priority: 1,
      action: { kind: "task", agent: ws.coordinator, role: role.id, goal: "Handle push" },
    };
    ledger.putTrigger(event);
    const envelope = {
      id: "env_once", source: "src_hook" as never, kind: "push", where: "repo",
      actor: { id: "alice", isBot: false, isSelf: false }, addressed: [] as never[],
      text: "deploy staging", ts: 1, threads: [] as never[],
    };
    const disposition = await ambient.intake(envelope, ws.id);
    expect(disposition.outcome.kind).toBe("started");
    await supervisor.drain();
    expect(ledger.listTasks({ workspace: ws.id }).data.some((t) => t.goal === "Handle push")).toBe(true);
    const duplicate = await ambient.intake(envelope, ws.id);
    expect(duplicate.outcome).toEqual({ kind: "dropped", reason: "duplicate" });
  });

  test("an event with structured evidence writes a task observation before routing", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    const ambient = new AmbientLoop(ledger, supervisor, provider);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Evidence", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({
      workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "ship it",
      contracts: [{ kind: "ci-green" }],
      worktree: { repo: "acme/obot", branch: "feat/x", base: "main", runner: "local" },
    });

    const disposition = await ambient.intake({
      id: "env_evidence", source: "src_github" as never, kind: "ci", where: "acme/obot",
      actor: { id: "github", isBot: true, isSelf: false }, addressed: [], text: "CI passed",
      ts: 1, threads: [], observation: { contract: "ci-green", ref: "feat/x", text: "ci-green passed: test" },
    }, ws.id);
    expect(disposition.outcome.kind).toBe("filtered");
    expect(ledger.observationsFor(task.id).some((entry) =>
      entry.by.source === "acme/obot" && (entry.body as { text?: string }).text === "ci-green passed: test")).toBe(true);
  });

  test("an event wake records its cause on the task and the feed", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    const ambient = new AmbientLoop(ledger, supervisor, provider);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Cause", "app");
    const role = ledger.defaultRole();
    const event: Trigger = {
      id: "trg_cause" as never, workspace: ws.id, kind: "event", enabled: true,
      when: "e.kind == 'push'", mode: "explicit", priority: 1,
      action: { kind: "task", agent: ws.coordinator, role: role.id, goal: "Cause goal" },
    };
    ledger.putTrigger(event);
    const envelope = {
      id: "env_cause", source: "src_hook" as never, kind: "push", where: "repo",
      actor: { id: "alice", isBot: false, isSelf: false }, addressed: [] as never[],
      text: "deploy", ts: 1, threads: [] as never[],
    };
    await ambient.intake(envelope, ws.id);
    await supervisor.drain();

    const task = ledger.listTasks({ workspace: ws.id }).data.find((entry) => entry.goal === "Cause goal");
    expect(task?.env?.["obot.cause"]).toContain("trg_cause");
    const feed = ledger.feed(ws.id).data;
    expect(feed.some((item) => item.cards.some((card) =>
      card.kind === "table" && card.columns.includes("why") && card.rows.some((row) => row[0] === "trigger")))).toBe(true);
  });

  test("a due task schedule with a live prior task respects skip overlap", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    const ambient = new AmbientLoop(ledger, supervisor, provider);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Overlap", "app");
    const role = ledger.defaultRole();
    const live = ledger.createTask({ workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "Live scheduled work" });
    const session = ledger.createSession({
      ref: "ses_overlap" as never, task: live.id, runner: "local", acpSessionId: "acp-overlap",
      runtime: { kind: "fake" } as never,
      capabilities: { load: true, resume: true, fork: false, usage: false, compaction: false },
      cursor: 0, origin: { kind: "new" },
    });
    ledger.createRun({ task: live.id, sessionRef: session.ref, reason: "schedule", holder: "test", leaseMs: 60_000 });

    const trigger: Trigger = {
      id: "trg_overlap" as never, workspace: ws.id, kind: "schedule", enabled: true,
      cron: "* * * * *", tz: "UTC", misfire: "runOnce", overlap: "skip",
      action: { kind: "task", agent: ws.coordinator, role: role.id, goal: "New scheduled work" },
    };
    ledger.putTrigger(trigger);
    ledger.recordFiring({ trigger: trigger.id, scheduledFor: "2026-01-01T00:00:00.000Z", outcome: "started", task: live.id });
    ledger.advanceTrigger(trigger.id, new Date(Date.now() - 1_000).toISOString());

    await ambient.tick();
    expect(ledger.listTasks({ workspace: ws.id }).data.filter((t) => t.goal === "New scheduled work")).toHaveLength(0);
    expect(ledger.listFirings(trigger.id).data.some((f) => f.outcome === "skipped-overlap")).toBe(true);
  });
});

describe("authority broker", () => {
  test("grants allow, unknown classes ask the owner, and actions are idempotent", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Authority", "app");
    const role = ledger.defaultRole();
    const task = ledger.createTask({ workspace: ws.id, agent: ws.coordinator, role: role.id, goal: "g" });
    const session = ledger.createSession({
      ref: "ses_auth" as never, task: task.id, runner: "local", acpSessionId: "acp-auth",
      runtime: { kind: "fake" } as never,
      capabilities: { load: true, resume: true, fork: false, usage: false, compaction: false },
      cursor: 0, origin: { kind: "new" },
    });
    const run = ledger.createRun({ task: task.id, sessionRef: session.ref, reason: "start", holder: "t", leaseMs: 60_000 });
    ledger.createGrant({ agent: ws.coordinator, class: "read", target: "*", scope: { kind: "perpetual" }, grantedBy: "ent_owner" as never });

    const broker = new AuthorityBroker(ledger, cfg);
    expect(broker.authorize({ run: run.id, fence: run.lease.fence, task: task.id, agent: ws.coordinator, class: "read", target: "repo" }).decision).toBe("allow");
    expect(broker.authorize({ run: run.id, fence: run.lease.fence, task: task.id, agent: ws.coordinator, class: "push", target: "repo" }).decision).toBe("attention");

    const request = {
      idempotencyKey: "idem-1", run: run.id, fence: run.lease.fence, task: task.id,
      agent: ws.coordinator, class: "read" as const, target: "repo", payload: {},
    };
    const first = await broker.act(request);
    expect(first.state).toBe("unknown");
    expect(first.attention).toBeTruthy();
    const second = await broker.act(request);
    expect(second.id).toBe(first.id);

    const executor = new AuthorityBroker(ledger, cfg, { execute: async () => ({ ref: "real-output" }) });
    const executed = await executor.act({ ...request, idempotencyKey: "idem-2" });
    expect(executed.state).toBe("done");
    expect(executed.result?.ref).toBe("real-output");
  });
});

describe("API and shipped UI", () => {
  test("task, attention and feed survive through the public API and the real web client", async () => {
    const dir = tmp();
    const inference = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
        const body = await req.json() as { messages?: Array<{ content?: string }> };
        const token = /Reply with exactly ([A-Za-z0-9-]+)/.exec(body.messages?.at(-1)?.content ?? "")?.[1];
        return Response.json({ choices: [{ message: { content: token ?? "stub reply" } }] });
      },
    });
    cleanups.push(() => inference.stop(true));
    const inferenceBase = `${inference.url.toString().replace(/\/$/, "")}/v1`;
    const port = reservePort();
    const api = `http://127.0.0.1:${port}`;
    const proc = Bun.spawn(["bun", "server/index.ts"], {
      cwd: APP_DIR,
      env: {
        ...process.env,
        OBOT_PORT: String(port),
        OBOT_DB: join(dir, "api.db"),
        OBOT_CONFIG: "none",
        OBOT_RUNTIME: "fake",
        OBOT_LITELLM_BASE: inferenceBase,
        OBOT_LITELLM_KEY: "test-key",
        OBOT_MODEL: "test-model",
        OBOT_SUPERVISOR_MS: "100",
        OBOT_KEYCHAIN: "file",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanups.push(async () => {
      proc.kill("SIGTERM");
      await proc.exited;
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const health = await fetch(`${api}/v1/health`);
        if (health.ok) break;
      } catch {
        // not listening yet
      }
      await Bun.sleep(100);
    }

    const created = await fetch(`${api}/v1/workspaces`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "API", kind: "app" }),
    });
    const workspace = await created.json() as { id: string; coordinator: string };
    expect(created.status).toBe(201);

    const taskResponse = await fetch(`${api}/v1/tasks`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: workspace.id, role: "role_worker", goal: "ASK: pick one" }),
    });
    const task = await taskResponse.json() as { id: string; agent: string };
    expect(taskResponse.status).toBe(201);
    expect(task.agent).not.toBe(workspace.coordinator);

    let attention: { id: string } | undefined;
    const waitAttention = Date.now() + 10_000;
    while (Date.now() < waitAttention && !attention) {
      const page = await (await fetch(`${api}/v1/attention?workspace=${workspace.id}&state=open`)).json() as { data: Array<{ id: string }> };
      attention = page.data[0];
      if (!attention) await Bun.sleep(100);
    }
    expect(attention).toBeTruthy();

    const answered = await fetch(`${api}/v1/attention/${attention!.id}:answer`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "staging", option: "staging" }),
    });
    expect(answered.status).toBe(200);

    let state = "";
    const waitDone = Date.now() + 10_000;
    while (Date.now() < waitDone && state !== "done") {
      const detail = await (await fetch(`${api}/v1/tasks/${task.id}`)).json() as { state: string };
      state = detail.state;
      if (state !== "done") await Bun.sleep(100);
    }
    expect(state).toBe("done");

    const feed = await (await fetch(`${api}/v1/feed?workspace=${workspace.id}`)).json() as { data: Array<{ kind: string }> };
    expect(feed.data.some((item) => item.kind === "done")).toBe(true);
    const stream = await fetch(`${api}/v1/stream?after=0`);
    expect(stream.headers.get("content-type") ?? "").toContain("text/event-stream");
    await stream.body?.cancel();

    const nonce = `UI-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const ui = await runUiHarness(api, nonce, 15_000, true);
    expect(ui.ok).toBe(true);
    expect(ui.postsOnLoad).toBe(0);
    expect(ui.ambientOk).toBe(true);
  }, 30_000);
});

describe("agent subscriptions and the shared room", () => {
  test("an agent subscription is durable configuration and wakes the agent before routing", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    const ambient = new AmbientLoop(ledger, supervisor, provider);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Subs", "app");
    const coder = ledger.createAgent({
      workspace: ws.id,
      name: "Coder",
      soul: "You fix issues.",
      subscriptions: [{
        id: "sub_issue" as never, when: "e.kind == 'issue'", mode: "start", handler: "self",
        goal: "Fix ${where}", enabled: true,
      }],
      chat: { handles: ["coder"] },
    });
    expect(ledger.getAgent(coder.id)?.subscriptions).toEqual([{
      id: "sub_issue", when: "e.kind == 'issue'", mode: "start", handler: "self", goal: "Fix ${where}", enabled: true,
    }]);

    const disposition = await ambient.intake({
      id: "env_issue", source: "src_hook" as never, kind: "issue", where: "repo#42",
      actor: { id: "alice", isBot: false, isSelf: false }, addressed: [] as never[],
      text: "login is broken", ts: 1, threads: [] as never[],
    }, ws.id);
    expect(disposition.outcome.kind).toBe("delivered");
    await supervisor.drain();
    expect(ledger.listTasks({ workspace: ws.id }).data.some((task) =>
      task.agent === coder.id && task.goal === "Fix repo#42",
    )).toBe(true);
  });

  test("@mention routes to that agent, and auto-join lets the coordinator pick up the thread", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Room", "app");
    const coder = ledger.createAgent({
      workspace: ws.id, name: "Coder", soul: "You write code.", chat: { handles: ["coder"] },
    });
    const lobby = ledger.ensureLobby(ws.id);
    ledger.updateRoom(lobby.id, { members: [...lobby.members, coder.id] });
    const provider = {
      id: "litellm" as const,
      label: "room-stub",
      reply: async (turns: Array<{ role: string; text: string }>) => {
        const system = turns[0]!.text;
        if (system.includes("Reply as Coder")) {
          return { text: "Yes, done. The other issues remain.", ms: 1 };
        }
        return { text: "Want me to queue those issues?", ms: 1 };
      },
      close: async () => {},
    };
    const chat = new ChatService(ledger, provider);
    const reply = await chat.submit({ id: "in_room1", workspace: ws.id, room: lobby.id, text: "@coder are you done?", via: "api" });

    const history = ledger.chat(ws.id).data;
    expect(history.map((message) => message.from)).toEqual(["owner", coder.id, ws.coordinator]);
    expect(reply.text).toBe("Want me to queue those issues?");
  });

  test("a live turn can be interrupted and steered without a second reply", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Interrupt", "app");
    let release: (() => void) | undefined;
    let signal: AbortSignal | undefined;
    let systemText = "";
    let slow = true;
    const started = new Promise<void>((resolve) => { release = resolve; });
    const provider = {
      id: "litellm" as const,
      label: "interrupt-stub",
      reply: async (turns: Array<{ role: string; text: string }>, options?: { signal?: AbortSignal }) => {
        systemText = turns[0]!.text;
        signal = options?.signal;
        if (slow && turns.some((turn) => turn.text.includes("long thing"))) {
          slow = false;
          release?.();
          await new Promise((_, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return { text: "short answer", ms: 1 };
      },
      close: async () => {},
    };
    const chat = new ChatService(ledger, provider);
    const pending = chat.submit({ id: "in_cancel", workspace: ws.id, room: ledger.ensureLobby(ws.id).id, text: "do the long thing", via: "api" });
    await started;
    expect(signal?.aborted).toBe(false);
    const stopped = await chat.interrupt({ workspace: ws.id, room: ledger.ensureLobby(ws.id).id });
    expect(stopped.status).toBe("stopped");
    await expect(pending).rejects.toBeInstanceOf(TurnCancelled);
    expect(ledger.commandGet(`${ws.id}/${ledger.ensureLobby(ws.id).id}/in_cancel`)?.state).toBe("cancelled");
    expect(ledger.chat(ws.id).data.filter((message) => message.from !== "owner")).toHaveLength(0);

    const steered = await chat.submit({ id: "in_steer", workspace: ws.id, room: ledger.ensureLobby(ws.id).id, text: "instead make it short", via: "api", delivery: "steer" });
    expect(steered.text).toBe("short answer");
    expect(systemText).toContain("The owner interrupted");
    expect(ledger.commandGet(`${ws.id}/${ledger.ensureLobby(ws.id).id}/in_steer`)?.state).toBe("completed");
  });

  test("a steer keeps the streamed partial and hands it to the correction", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Partial", "app");
    const room = ledger.ensureLobby(ws.id).id;
    let calls = 0;
    let correctionPrompt = "";
    let releasePartial: (() => void) | undefined;
    const streamed = new Promise<void>((resolve) => { releasePartial = resolve; });
    const provider = {
      id: "litellm" as const,
      label: "partial-stub",
      reply: async (turns: Array<{ role: string; text: string }>, options?: { signal?: AbortSignal; onDelta?: (delta: string) => void }) => {
        calls += 1;
        if (calls === 1) {
          options?.onDelta?.("Half an answer about the deploy");
          releasePartial?.();
          await new Promise((_, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        correctionPrompt = turns[0]!.text;
        return { text: "corrected answer", ms: 1 };
      },
      close: async () => {},
    };
    const chat = new ChatService(ledger, provider);
    const pending = chat.submit({ id: "in_partial", workspace: ws.id, room, text: "do the long deploy", via: "api" });
    await streamed;

    // The correction aborts the live turn, keeps what was already said, and
    // asks the model to continue from it instead of starting over.
    const steered = await chat.submit({
      id: "in_correction", workspace: ws.id, room, text: "instead keep it to one line", via: "api", delivery: "steer",
    });
    await expect(pending).rejects.toBeInstanceOf(TurnCancelled);
    expect(steered.text).toBe("corrected answer");
    expect(correctionPrompt).toContain("The owner interrupted");
    expect(correctionPrompt).toContain("Half an answer about the deploy");
    const agentMessages = ledger.chat(ws.id).data.filter((message) => message.from !== "owner");
    expect(agentMessages.map((message) => message.text)).toContain("Half an answer about the deploy");
    // The aborted command is cancelled, and the correction is its own completed turn.
    expect(ledger.commandGet(`${ws.id}/${room}/in_partial`)?.state).toBe("cancelled");
    expect(ledger.commandGet(`${ws.id}/${room}/in_correction`)?.state).toBe("completed");
  });

  test("mid-turn intent is classified deterministically", () => {
    expect(classifyInterrupt("stop")).toBe("stop");
    expect(classifyInterrupt("wait, actually focus on the tests")).toBe("steer");
    expect(classifyInterrupt("also add docs")).toBe("queue");
  });

  test("the coordinator spawns a sibling from a typed control block", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Spawn", "app");
    const coder = ledger.createAgent({
      workspace: ws.id, name: "Coder", soul: "You write code.", chat: { handles: ["coder"] },
    });
    const lobby = ledger.ensureLobby(ws.id);
    ledger.updateRoom(lobby.id, { members: [...lobby.members, coder.id] });
    const provider = {
      id: "litellm" as const,
      label: "spawn-stub",
      reply: async (turns: Array<{ role: string; text: string }>) => {
        const system = turns[0]!.text;
        if (system.includes("Reply as Coder 2")) return { text: "Coder 2 here, working on it.", ms: 1 };
        if (turns.some((turn) => turn.text.includes("spawn another coder"))) {
          return {
            text: 'On it.\n```obot-action\n{"kind":"spawn","agent":"coder"}\n```',
            ms: 1,
          };
        }
        return { text: "At capacity, spawning.", ms: 1 };
      },
      close: async () => {},
    };
    const chat = new ChatService(ledger, provider);
    await chat.submit({ id: "in_room2", workspace: ws.id, room: lobby.id, text: "@coordinator do it now and spawn another coder", via: "api" });

    const siblings = ledger.listAgents(ws.id).data.filter((agent) => agent.name === "Coder 2");
    expect(siblings).toHaveLength(1);
    expect(siblings[0]!.chat.handles).toContain("coder-2");
    const history = ledger.chat(ws.id).data;
    expect(history.some((message) => message.text === "Coder 2 here, working on it.")).toBe(true);
    expect(history.some((message) => message.text.includes("Spawned @coder-2"))).toBe(true);
    expect(history.some((message) => message.text.includes("obot-action"))).toBe(false);
    expect(siblings[0]!.soul.text).toBe(coder.soul.text);
  });  test("the manifest persists hierarchy, injected capabilities and handlers", () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Manifest", "app");
    const lead = ledger.createAgent({ workspace: ws.id, name: "Lead", soul: "Own the project." });
    const child = ledger.createChild(lead.id, { name: "Child", soul: "Do the subtask." })!;
    expect(child.parent).toBe(lead.id);
    expect(ledger.childrenOf(lead.id).map((agent) => agent.id)).toEqual([child.id]);

    const manifest = ledger.putManifest(lead.id, {
      skills: ["skill_review" as never],
      plugins: [{
        id: "plg_github" as never, name: "github", kind: "mcp",
        command: ["npx", "-y", "@modelcontextprotocol/server-github"], enabled: true,
      }],
      subscriptions: [{
        id: "sub_push" as never, when: "e.kind == 'push'", mode: "start",
        handler: "orchestrator", goal: "Route ${where}", enabled: true,
      }],
    })!;
    expect(manifest.skills).toEqual(["skill_review"]);
    expect(manifest.plugins[0]?.kind).toBe("mcp");
    expect(manifest.subscriptions[0]?.handler).toBe("orchestrator");
    expect(ledger.manifest(child.id)?.parent).toBe(lead.id);

    expect(() => ledger.updateAgent(lead.id, { parent: child.id })).toThrow(/cycle/);
    expect(ledger.getAgent(child.id)?.parent).toBe(lead.id);
  });

  test("an orchestrator-handled subscription creates a coordinator task", async () => {
    const dir = tmp();
    const cfg = config(dir);
    const ledger = ledgerFor(dir);
    const supervisor = new Supervisor(ledger, new RuntimeRegistry(cfg, provider), cfg);
    const ambient = new AmbientLoop(ledger, supervisor, provider);
    cleanups.push(() => supervisor.close());

    const ws = ledger.createWorkspace("Orchestrate", "app");
    const coder = ledger.createAgent({
      workspace: ws.id,
      name: "Coder",
      soul: "Fix issues.",
      subscriptions: [{
        id: "sub_issue" as never, when: "e.kind == 'issue'", mode: "queue",
        handler: "orchestrator", goal: "Fix ${where}", enabled: true,
      }],
      chat: { handles: ["coder"] },
    });
    const disposition = await ambient.intake({
      id: "env_orchestrate", source: "src_hook" as never, kind: "issue", where: "repo#7",
      actor: { id: "alice", isBot: false, isSelf: false }, addressed: [] as never[],
      text: "flaky test", ts: 1, threads: [] as never[],
    }, ws.id);
    expect(disposition.outcome.kind).toBe("delivered");
    const task = ledger.listTasks({ workspace: ws.id }).data.find((entry) => entry.goal.startsWith("Route for @coder"));
    expect(task?.agent).toBe(ws.coordinator);
    expect(task?.role).toBe("role_coordinator");
    expect(task?.goal).toContain("Fix repo#7");
    expect(task?.state).toBe("queued");
    expect(coder.subscriptions[0]?.handler).toBe("orchestrator");
  });

  test("the coordinator configures a bot manifest from the room", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir);
    const ws = ledger.createWorkspace("Configure", "app");
    const coder = ledger.createAgent({
      workspace: ws.id, name: "Coder", soul: "Write code.", chat: { handles: ["coder"] },
    });
    const control = {
      kind: "configure",
      agent: "coder",
      skills: ["skill_review"],
      subscriptions: [{
        id: "sub_push", when: "e.kind == 'push'", mode: "start", handler: "self",
        goal: "Handle ${text}", enabled: true,
      }],
    };
    const provider = {
      id: "litellm" as const,
      label: "configure-stub",
      reply: async (turns: Array<{ role: string; text: string }>) => {
        const system = turns[0]!.text;
        if (system.includes("Reply as Coder")) return { text: "Configured.", ms: 1 };
        return { text: `Done.\n\`\`\`obot-action\n${JSON.stringify(control)}\n\`\`\``, ms: 1 };
      },
      close: async () => {},
    };
    const chat = new ChatService(ledger, provider);
    await chat.submit({ id: "in_configure", workspace: ws.id, room: ledger.ensureLobby(ws.id).id, text: "add a push subscription to the coder", via: "api" });

    const manifest = ledger.manifest(coder.id)!;
    expect(manifest.skills).toEqual(["skill_review"]);
    expect(manifest.subscriptions[0]?.when).toBe("e.kind == 'push'");
    expect(manifest.subscriptions[0]?.goal).toBe("Handle ${text}");
    const history = ledger.chat(ws.id).data;
    expect(history.some((message) => message.text.includes("obot-action"))).toBe(false);
    expect(history.some((message) => message.text.includes("Configured @coder"))).toBe(true);
  });
});

describe("external provider config", () => {
  test("loads custom CLI presets, ACP command, and allowlists from user config with env precedence", () => {
    const dir = tmp();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      provider: "acp",
      smallProvider: "local",
      runtimeDefault: "cli",
      cliPreset: "custom-harness",
      acpCommand: ["wrapper", "acp", "--quiet"],
      acpModel: "vendor/model-x",
      acpEnv: { WRAPPER_MODE: "1" },
      cliAllow: ["wrapper", "bun"],
      envAllow: ["PATH", "HOME", "TMPDIR"],
      local: { base: "http://127.0.0.1:9090/v1/", model: "small-local", key: "{env:LOCAL_SECRET}" },
      cliPresets: {
        "custom-harness": {
          command: ["wrapper", "run", "--model", "{model}", "{prompt}"],
          resume: ["wrapper", "run", "--resume", "{session}", "{prompt}"],
          prompt: "arg",
          sessionPattern: "\"session_id\"\\s*:\\s*\"([^\"]+)\"",
          timeoutMs: 240_000,
          env: { HARNESS_FLAG: "yes" },
        },
      },
    }));

    const loaded = loadConfig({ configPath: cfgPath, env: { LOCAL_SECRET: "tok-123" } });
    expect(loaded.provider).toBe("acp");
    expect(loaded.smallProvider).toBe("local");
    expect(loaded.runtimeDefault).toBe("cli");
    expect(loaded.cliPreset).toBe("custom-harness");
    expect(loaded.acpCommand).toEqual(["wrapper", "acp", "--quiet"]);
    expect(loaded.acpModel).toBe("vendor/model-x");
    expect(loaded.acpEnv).toEqual({ WRAPPER_MODE: "1" });
    expect(loaded.cliAllow).toEqual(["wrapper", "bun"]);
    expect(loaded.envAllow).toEqual(["PATH", "HOME", "TMPDIR"]);
    expect(loaded.local).toEqual({ base: "http://127.0.0.1:9090/v1", model: "small-local", key: "tok-123" });
    expect(loaded.cliPresets?.["custom-harness"]?.env).toEqual({ HARNESS_FLAG: "yes" });
    expect(activeModel(loaded)).toBe("vendor/model-x");

    // Skills default to the workspace's .obot/skills directory and can be
    // pointed elsewhere by config or environment.
    expect(loaded.skillsRoot).toBe(join(loaded.workspaceRoot, ".obot/skills"));
    expect(loaded.skillsCache).toBe(join(loaded.workspaceRoot, ".obot/skills-cache"));
    const skillDir = join(dir, "skills");
    const skillsCfgPath = join(dir, "skills-config.json");
    writeFileSync(skillsCfgPath, JSON.stringify({
      provider: "local", runtimeDefault: "fake", workspaceRoot: dir, skillsRoot: skillDir,
    }));
    expect(loadConfig({ configPath: skillsCfgPath, env: {} }).skillsRoot).toBe(skillDir);
    const envSkills = loadConfig({
      configPath: skillsCfgPath,
      env: { OBOT_SKILLS_ROOT: join(dir, "env-skills"), OBOT_SKILLS_CACHE: join(dir, "env-cache") },
    });
    expect(envSkills.skillsRoot).toBe(join(dir, "env-skills"));
    expect(envSkills.skillsCache).toBe(join(dir, "env-cache"));

    // Environment overrides beat config file values.
    const overridden = loadConfig({
      configPath: cfgPath,
      env: {
        OBOT_PROVIDER: "cli",
        OBOT_ACP_COMMAND: '["alt-bin","acp"]',
        OBOT_CLI_ALLOW: "alt-bin,bun",
      },
    });
    expect(overridden.provider).toBe("cli");
    expect(overridden.acpCommand).toEqual(["alt-bin", "acp"]);
    expect(overridden.cliAllow).toEqual(["alt-bin", "bun"]);
    expect(activeModel(overridden)).toBe("custom-harness");

    // Explicit missing config fails fast; "none" skips loading.
    expect(() => loadConfig({ configPath: join(dir, "missing.json"), env: {} })).toThrow("OBOT_CONFIG not found");
    const isolated = loadConfig({ configPath: "none", env: { OBOT_PROVIDER: "local", OBOT_RUNTIME: "fake" } });
    expect(isolated.provider).toBe("local");
    expect(activeModel(isolated)).toBe("local");
  });

  test("Ledger default worker role uses the same custom CLI preset and ACP command as Supervisor", () => {
    const dir = tmp();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      provider: "cli",
      runtimeDefault: "cli",
      cliPreset: "my-cli",
      acpModel: "org/model-a",
      cliAllow: ["bun"],
      cliPresets: {
        "my-cli": {
          command: ["bun", CLI_FIXTURE, "--model", "{model}"],
          resume: ["bun", CLI_FIXTURE, "--session", "{session}"],
          prompt: "stdin",
          sessionPattern: "\"session_id\"\\s*:\\s*\"([^\"]+)\"",
          env: { FIXTURE_STATE: join(dir, "state") },
        },
      },
    }));
    const cfg = loadConfig({ configPath: cfgPath, env: { OBOT_DB: join(dir, "obot.db"), OBOT_WORKSPACE_ROOT: dir } });
    const ledger = new Ledger(cfg, cfg.dbPath);
    cleanups.push(() => ledger.close());

    const role = ledger.defaultRole();
    expect(role.runtime.prefer).toEqual(defaultChoices(cfg) as never);
    const first = role.runtime.prefer[0];
    expect(first?.kind).toBe("cli");
    if (first?.kind === "cli") {
      expect(first.command).toEqual(["bun", CLI_FIXTURE, "--model", "org/model-a"]);
      expect(first.resume).toEqual(["bun", CLI_FIXTURE, "--session", "{session}"]);
      expect(first.env).toEqual({ FIXTURE_STATE: join(dir, "state") });
    }
  });

  test("CliProvider executes a custom user-defined CLI preset end to end", async () => {
    const dir = tmp();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      provider: "cli",
      runtimeDefault: "cli",
      cliPreset: "fixture-cli",
      cliPresets: {
        "fixture-cli": {
          command: ["bun", CLI_FIXTURE],
          prompt: "stdin",
          env: { FIXTURE_STATE: join(dir, "provider-state") },
        },
      },
    }));
    const cfg = loadConfig({ configPath: cfgPath, env: { OBOT_WORKSPACE_ROOT: dir } });
    const cliProvider = new CliProvider(cfg);
    const reply = await cliProvider.reply([{ role: "user", text: "PING-CUSTOM" }]);
    expect(reply.text).toContain("PING-CUSTOM");
  });

  test("detached runtime persists locator in SQLite and reconciles cleanly across restart + expired lease", async () => {
    const dir = tmp();
    const stateDir = join(dir, "remote-jobs");
    const dbPath = join(dir, "detached.db");
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      provider: "local",
      runtimeDefault: "detached",
      detachedPreset: "remote-job",
      cliAllow: ["bun"],
      envAllow: ["PATH", "HOME", "LANG", "TERM", "USER"],
      detachedPresets: {
        "remote-job": {
          command: ["bun", DETACHED_FIXTURE],
          model: "remote-model-1",
          pollMs: 1_000,
          env: { DETACHED_STATE: stateDir },
        },
      },
    }));

    const cfg1 = loadConfig({ configPath: cfgPath, env: { OBOT_DB: dbPath, OBOT_WORKSPACE_ROOT: dir } });
    const ledger1 = new Ledger(cfg1, dbPath);
    const sup1 = new Supervisor(ledger1, new RuntimeRegistry(cfg1, provider), cfg1, { leaseMs: 10_000, watchdogMs: 15_000 });
    const ws = ledger1.createWorkspace("Remote", "app");
    const worker = ledger1.workerFor(ws.id);
    ledger1.defaultRole();
    const task = ledger1.createTask({ workspace: ws.id, agent: worker, role: "role_worker", goal: "Ship PR remotely" });

    // Submit starts the remote job and persists its locator immediately; no in-memory promise holds it.
    await sup1.tick(Date.now());
    const run1 = ledger1.liveRun(task.id);
    expect(run1).toBeDefined();
    expect(run1!.state).toBe("working");
    const ses1 = ledger1.getSession(run1!.session)!;
    expect(ses1.acpSessionId).toMatch(/^job-/);
    expect(ses1.runner).toContain(ses1.acpSessionId);

    // Simulate laptop shutdown: close supervisor and DB completely.
    await sup1.close();
    ledger1.close();

    // Two hours later (long past lease_expires_at and watchdogMs), reopen DB with a fresh Supervisor.
    const twoHoursLater = Date.now() + 2 * 60 * 60_000;
    const ledger2 = new Ledger(cfg1, dbPath);
    cleanups.push(() => ledger2.close());
    const sup2 = new Supervisor(ledger2, new RuntimeRegistry(cfg1, provider), cfg1, { leaseMs: 10_000, watchdogMs: 15_000 });
    cleanups.push(() => sup2.close());

    // While remote job is still running, tick() refreshes lease and does NOT spawn a duplicate run.
    await sup2.tick(twoHoursLater);
    expect(ledger2.listRuns(task.id).length).toBe(1);
    expect(ledger2.liveRun(task.id)?.id).toBe(run1!.id);
    expect(ledger2.getTask(task.id)?.state).toBe("running");

    // Remote job finishes while laptop is awake (or even while laptop was off).
    const jobFile = join(stateDir, `${ses1.acpSessionId}.json`);
    const job = JSON.parse(readFileSync(jobFile, "utf8")) as Record<string, unknown>;
    job.state = "completed";
    job.detail = "PR opened";
    job.text = "https://example.internal/pr/42";
    writeFileSync(jobFile, JSON.stringify(job));

    await sup2.tick(twoHoursLater + 2_000);
    expect(ledger2.liveRun(task.id)).toBeUndefined();
    expect(ledger2.getTask(task.id)?.state).toBe("done");
    const ended = ledger2.listRuns(task.id)[0]!;
    expect(ended.disposition).toEqual({ kind: "done", summary: "PR opened", result: "https://example.internal/pr/42" });
  });

  test("delegated parent task wakes from SQLite once all child tasks finish", async () => {
    const dir = tmp();
    const ledger = ledgerFor(dir, { runtimeDefault: "fake" });
    const ws = ledger.createWorkspace("ParentLoop", "app");
    const worker = ledger.workerFor(ws.id);
    ledger.defaultRole();

    const childA = ledger.createTask({ workspace: ws.id, agent: worker, role: "role_worker", goal: "Child A" });
    const childB = ledger.createTask({ workspace: ws.id, agent: worker, role: "role_worker", goal: "Child B" });
    const parent = ledger.createTask({ workspace: ws.id, agent: worker, role: "role_worker", goal: "Coordinate children" });

    let parentTurns = 0;
    const fake = new FakeRuntime((text) => {
      if (text.includes("Coordinate children")) {
        parentTurns += 1;
        if (parentTurns === 1) {
          return JSON.stringify({
            disposition: { kind: "delegated", children: [childA.id, childB.id], resumeWhen: "all-done" },
          });
        }
        expect(text).toContain("Delegated child tasks reached all-done");
        expect(text).toContain(childA.id);
        expect(text).toContain(childB.id);
        return JSON.stringify({ disposition: { kind: "done", summary: "Parent synthesized children", result: "all-good" } });
      }
      return JSON.stringify({ disposition: { kind: "done", summary: "child done", result: "ok" } });
    });

    const sup = new Supervisor(ledger, new RuntimeRegistry(config(dir), provider, fake), config(dir));
    cleanups.push(() => sup.close());

    // Run parent first -> enters waiting with delegated disposition.
    await sup.startTask(parent);
    await sup.drain();
    expect(ledger.getTask(parent.id)?.state).toBe("waiting");

    // Reconcile before children finish -> parent stays waiting.
    sup.reconcileDelegated();
    expect(ledger.listInputs(parent.id).data.length).toBe(0);

    // Run children to completion, then tick -> parent wakes and finishes.
    await sup.startTask(childA);
    await sup.startTask(childB);
    await sup.drain();
    expect(ledger.getTask(childA.id)?.state).toBe("done");
    expect(ledger.getTask(childB.id)?.state).toBe("done");

    await sup.tick();
    await sup.drain();
    expect(parentTurns).toBe(2);
    expect(ledger.getTask(parent.id)?.state).toBe("done");
  });

  test("persists provider sessions and discovered remote runners in SQLite", async () => {
    const dir = tmp();
    const discoverScript = join(dir, "discover.ts");
    writeFileSync(discoverScript, `
      console.log(JSON.stringify([
        { id: "rnr_pod_1", name: "pod-1", kind: "remote", endpoint: "https://pods.example/pod-1", state: "online", maxConcurrentSessions: 2, runtimes: [] },
        { id: "rnr_pod_2", name: "pod-2", kind: "remote", endpoint: "https://pods.example/pod-2", state: "offline", maxConcurrentSessions: 1, runtimes: [] },
      ]));
    `);
    const cfg = config(dir, { runnerDiscoverCommand: ["bun", discoverScript], cliAllow: ["bun"] });
    const ledger = new Ledger(cfg, cfg.dbPath);
    cleanups.push(() => ledger.close());

    ledger.setProviderSession({ key: "brain:acp", provider: "acp", runner: "remote-pod", externalId: "ses_ext_1", endpoint: "https://pods.example/pod-1" });
    expect(ledger.getProviderSession("brain:acp")?.externalId).toBe("ses_ext_1");

    const discovered = await discoverRunners(cfg);
    expect(discovered.length).toBe(2);
    for (const r of discovered) ledger.upsertRunner(r);
    expect(ledger.listRunners().map((r) => r.id).sort()).toEqual(["rnr_pod_1", "rnr_pod_2"]);
  });
});

function reservePort(): number {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = socket.port!;
  socket.stop(true);
  return port;
}
