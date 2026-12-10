// Pure module: the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.

/** The four fixed roles a user can have (spec §4.2). */
export type UserRole = "admin" | "editor" | "contributor" | "reader";
export const USER_ROLES: readonly UserRole[] = ["admin", "editor", "contributor", "reader"];

/** A caller's role: a user's role, or "public" without a key. */
export type Role = UserRole | "public";

/** The owner: always an admin, never removed, and its last active key cannot be revoked. */
export const OWNER_ID = "u_owner";

/** Contributor, editor or admin: the roles that write content and may use `/mcp`. */
export function isStaff(role: Role): boolean {
  return role === "admin" || role === "editor" || role === "contributor";
}

/** Drafts, review requests, revisions, the trash and authorship are visible to staff only. */
export function canSeeDrafts(role: Role): boolean {
  return isStaff(role);
}

/** Editor or admin: publish, unpublish, and change or trash what is published. */
export function canPublish(role: Role): boolean {
  return role === "admin" || role === "editor";
}
