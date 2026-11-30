import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../server/config.ts";
import { manualClock, type ManualClock } from "../server/clock.ts";
import { Ledger } from "../server/ledger.ts";
import { canGrant, isRole, outranks, roleScopes } from "../server/access.ts";

/**
 * Hosted identity is a data model first: a user exists only after a verified
 * login, an organization owns workspaces, a membership decides the scopes, and
 * an invitation is single-use and expiring. These checks run on the real
 * ledger with a manual clock, so no test waits for time to pass.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
});

function fixture(): { ledger: Ledger; clock: ManualClock } {
  const dir = mkdtempSync(join(tmpdir(), "obot-orgs-"));
  const cfg = {
    port: 0,
    host: "127.0.0.1",
    dbPath: join(dir, "obot.db"),
    workspaceRoot: join(dir, "ws"),
    configRoot: join(dir, "config"),
    skillsRoot: join(dir, "skills"),
    skillsCache: join(dir, "skills-cache"),
    pluginsDir: join(dir, "plugins"),
    pollCommand: [],
    pollIntervalMs: 300_000,
    envAllow: [],
    runtimeDefault: "fake",
    provider: "litellm",
    litellm: { base: "http://127.0.0.1:1", model: "test", key: "test" },
    local: { base: "http://127.0.0.1:8080", model: "local", key: "" },
    acpModel: "test",
  } as unknown as Config;
  const clock = manualClock("2026-11-30T10:00:00.000Z");
  const ledger = new Ledger(cfg, cfg.dbPath, clock);
  ledger.defaultRole();
  cleanups.push(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ledger, clock };
}

function user(ledger: Ledger, email: string, subject = email): { id: ReturnType<Ledger["upsertUser"]>["id"] } {
  return ledger.upsertUser({ issuer: "https://idp.example", subject, email, name: email.split("@")[0]! });
}

describe("role policy", () => {
  test("each role maps to exactly the scopes it should", () => {
    expect(roleScopes("viewer")).toEqual(["read"]);
    expect(roleScopes("member")).toEqual(["read", "write"]);
    expect(roleScopes("admin")).toEqual(["read", "write", "admin"]);
    expect(roleScopes("owner")).toEqual(["read", "write", "admin", "secrets"]);
    expect(roleScopes(undefined)).toEqual(["read"]);
  });

  test("a role can only manage lower roles, and only an owner grants ownership", () => {
    expect(outranks("owner", "admin")).toBe(true);
    expect(outranks("admin", "member")).toBe(true);
    expect(outranks("admin", "admin")).toBe(false);
    expect(outranks("member", "viewer")).toBe(true);
    expect(canGrant("owner", "owner")).toBe(true);
    expect(canGrant("admin", "admin")).toBe(false);
    expect(canGrant("admin", "member")).toBe(true);
    expect(canGrant("member", "viewer")).toBe(false);
    expect(isRole("owner")).toBe(true);
    expect(isRole("superuser")).toBe(false);
  });
});

describe("users and organizations", () => {
  test("a user is upserted by issuer and subject, never duplicated", () => {
    const { ledger } = fixture();
    const first = ledger.upsertUser({ issuer: "https://idp.example", subject: "u1", email: "old@example.com", name: "Old" });
    const again = ledger.upsertUser({ issuer: "https://idp.example", subject: "u1", email: "new@example.com", name: "New" });
    expect(again.id).toBe(first.id);
    expect(again.email).toBe("new@example.com");
    expect(again.name).toBe("New");
    // The same subject from a different issuer is a different person.
    const other = ledger.upsertUser({ issuer: "https://other.example", subject: "u1", email: "new@example.com", name: "New" });
    expect(other.id).not.toBe(first.id);
  });

  test("an organization keeps its owner and its workspace list", () => {
    const { ledger } = fixture();
    const owner = user(ledger, "owner@example.com");
    const org = ledger.createOrg("Acme", owner.id);
    expect(ledger.orgRole(org.id, owner.id)).toBe("owner");
    expect(ledger.countOrgOwners(org.id)).toBe(1);
    const first = ledger.createWorkspace("First", "app");
    const second = ledger.createWorkspace("Second", "project");
    ledger.setOrgWorkspaces(org.id, [first.id, second.id, first.id]);
    expect([...ledger.getOrg(org.id)!.workspaces].sort()).toEqual([first.id, second.id].sort());
    expect(ledger.orgWorkspaceOwner(first.id)).toBe(org.id);
    ledger.setOrgWorkspaces(org.id, [second.id]);
    expect(ledger.getOrg(org.id)?.workspaces).toEqual([second.id]);
    expect(ledger.orgWorkspaceOwner(first.id)).toBeUndefined();
    expect(ledger.orgsFor(owner.id).data.map((o) => o.id)).toEqual([org.id]);
  });
});

describe("invitations", () => {
  test("an invitation is single-use, expiring and revocable", () => {
    const { ledger, clock } = fixture();
    const owner = user(ledger, "owner@example.com");
    const mate = user(ledger, "mate@example.com");
    const org = ledger.createOrg("Acme", owner.id);

    const { invitation, secret } = ledger.createInvitation({ org: org.id, email: "mate@example.com", role: "member", ttlMs: 3_600_000 });
    expect(ledger.invitationBySecret(secret)?.id).toBe(invitation.id);
    expect(ledger.invitationBySecret(secret)?.role).toBe("member");
    expect(ledger.invitationBySecret("invite_wrong")).toBeUndefined();

    const member = ledger.acceptInvitation(invitation.id, mate.id, invitation.role);
    expect(member.role).toBe("member");
    expect(ledger.orgRole(org.id, mate.id)).toBe("member");
    expect(ledger.invitation(invitation.id)?.acceptedAt).toBe(clock.now());
    expect(() => ledger.acceptInvitation(invitation.id, mate.id, "member")).toThrow("invitation_already_accepted");

    const second = ledger.createInvitation({ org: org.id, email: "late@example.com", role: "viewer", ttlMs: 1_000 });
    expect(ledger.revokeInvitation(org.id, second.invitation.id)).toBe(true);
    expect(ledger.invitationBySecret(second.secret)).toBeUndefined();
    expect(ledger.revokeInvitation(org.id, second.invitation.id)).toBe(false);

    const third = ledger.createInvitation({ org: org.id, email: "later@example.com", role: "viewer", ttlMs: 1_000 });
    clock.advance(2_000);
    expect(ledger.invitationBySecret(third.secret)!.expiresAt <= clock.now()).toBe(true);
  });
});

describe("login sessions", () => {
  test("a session resolves to its current role and the organization's workspaces", () => {
    const { ledger } = fixture();
    const owner = user(ledger, "owner@example.com");
    const mate = user(ledger, "mate@example.com");
    const org = ledger.createOrg("Acme", owner.id);
    ledger.addOrgMember(org.id, mate.id, "member");
    const workspace = ledger.createWorkspace("Room", "app");
    ledger.addOrgWorkspace(org.id, workspace.id);

    const created = ledger.createLogin({ user: mate.id, org: org.id, ttlMs: 60_000 });
    const login = ledger.sessionBySecret(created.secret)!;
    expect(login.user.id).toBe(mate.id);
    expect(login.role).toBe("member");
    expect(login.workspaces).toEqual([workspace.id]);

    // A role change applies on the next request, without a new login.
    ledger.setOrgRole(org.id, mate.id, "admin");
    expect(ledger.sessionBySecret(created.secret)!.role).toBe("admin");
    // Removal ends the session immediately.
    ledger.removeOrgMember(org.id, mate.id);
    expect(ledger.sessionBySecret(created.secret)).toBeUndefined();
  });

  test("sessions expire on the clock and can be revoked", () => {
    const { ledger, clock } = fixture();
    const person = user(ledger, "person@example.com");
    const org = ledger.createOrg("Acme", person.id);
    const created = ledger.createLogin({ user: person.id, org: org.id, ttlMs: 1_000 });
    expect(ledger.sessionBySecret(created.secret)?.session.id).toBe(created.session.id);
    clock.advance(1_000);
    expect(ledger.sessionBySecret(created.secret)).toBeUndefined();

    const live = ledger.createLogin({ user: person.id, org: org.id, ttlMs: 60_000 });
    expect(ledger.revokeSession(live.session.id)).toBe(true);
    expect(ledger.sessionBySecret(live.secret)).toBeUndefined();
    expect(ledger.revokeSession(live.session.id)).toBe(false);
  });

  test("a session secret is not a token secret", () => {
    const { ledger } = fixture();
    const person = user(ledger, "person@example.com");
    const created = ledger.createLogin({ user: person.id, ttlMs: 60_000 });
    expect(ledger.tokenBySecret(created.secret)).toBeUndefined();
    expect(created.secret.startsWith("obot_sess_")).toBe(true);
  });
});
