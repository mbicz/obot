import type { OrgRole, TokenScope } from "../../contract/index.ts";

/**
 * Organization roles are the only place a hosted session gets scopes. The
 * mapping is deliberately small: a viewer reads, a member reads and writes, an
 * admin also changes the organization, and an owner alone sees secrets.
 */
export const ROLE_RANK: Record<OrgRole, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export const ROLE_SCOPES: Record<OrgRole, TokenScope[]> = {
  viewer: ["read"],
  member: ["read", "write"],
  admin: ["read", "write", "admin"],
  owner: ["read", "write", "admin", "secrets"],
};

export function roleScopes(role: OrgRole | undefined): TokenScope[] {
  // A signed-in user with no organization can still read and join or create one.
  return role ? [...ROLE_SCOPES[role]] : ["read"];
}

export function isRole(value: unknown): value is OrgRole {
  return value === "owner" || value === "admin" || value === "member" || value === "viewer";
}

/** True when `actor` may change or remove someone holding `target`. */
export function outranks(actor: OrgRole, target: OrgRole): boolean {
  return ROLE_RANK[actor] > ROLE_RANK[target];
}

/**
 * Who may grant a role: an owner may grant any role, everyone else only a role
 * strictly below their own. An admin therefore cannot mint another admin.
 */
export function canGrant(actor: OrgRole, role: OrgRole): boolean {
  if (actor === "owner") return true;
  return ROLE_RANK[actor] >= ROLE_RANK.admin && ROLE_RANK[actor] > ROLE_RANK[role];
}
