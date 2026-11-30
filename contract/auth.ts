import type { Instant, OrgId, UserId, InvitationId, WorkspaceId } from "./primitives";
import type { Token } from "./ops";

/** What a member may do in an organization. Ownership is never implicit. */
export type OrgRole = "owner" | "admin" | "member" | "viewer";

/**
 * A person the configured identity provider vouched for. A user exists only
 * after a verified OIDC login; the local single-owner deployment has none.
 * @req IAM-1
 */
export interface User {
  id: UserId;
  /** Exact issuer string from the verified token. */
  issuer: string;
  subject: string;
  email: string;
  name: string;
  createdAt: Instant;
  lastSeenAt: Instant;
}

/**
 * A group of people sharing workspaces. The server owner token reaches every
 * organization; a session reaches only the one it signed in for.
 * @req IAM-2
 */
export interface Org {
  id: OrgId;
  name: string;
  /** Workspaces every member can reach, within the member's role. */
  workspaces: WorkspaceId[];
  createdAt: Instant;
}

/** A membership and the role that decides its scopes. @req IAM-2 */
export interface OrgMember {
  org: OrgId;
  user: User;
  role: OrgRole;
  createdAt: Instant;
}

/**
 * A single-use invitation addressed to one email. The secret is shown once;
 * the ledger keeps only its hash.
 * @req IAM-3
 */
export interface Invitation {
  id: InvitationId;
  org: OrgId;
  email: string;
  role: OrgRole;
  createdAt: Instant;
  expiresAt: Instant;
  acceptedAt?: Instant;
}

/** What a hosted client needs before it redirects to the identity provider. */
export interface AuthConfig {
  /** True when a bearer token works without an identity provider. */
  local: boolean;
  oidc: { issuer: string; clientId: string; domains?: string[] } | null;
}

/** The result of exchanging a verified identity token for a session. @req IAM-1 */
export interface AuthSession {
  token: Token;
  /** Shown once; present it as `Authorization: Bearer`. */
  secret: string;
  user: User;
  org?: Org;
  role?: OrgRole;
}
