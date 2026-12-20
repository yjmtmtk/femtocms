// Pure module: the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.

/** The six fixed roles a user can have, highest first (spec §4.2; manager since schema 9, submitter since schema 12). */
export type UserRole = "admin" | "manager" | "editor" | "contributor" | "reader" | "submitter";
export const USER_ROLES: readonly UserRole[] = ["admin", "manager", "editor", "contributor", "reader", "submitter"];

/** The roles that can be limited to some collections (users.collections since schema 12): never an admin or a manager. */
export const SCOPED_ROLES: readonly UserRole[] = ["editor", "contributor", "reader", "submitter"];

/** The roles a manager may act on and give: a manager never reaches an admin or a reader. */
export const MANAGER_ROLES: readonly UserRole[] = ["manager", "editor", "contributor"];

/** A caller's role: a user's role, or "public" without a key. */
export type Role = UserRole | "public";

/** The owner: always an admin, never removed, and its last active key cannot be revoked. */
export const OWNER_ID = "u_owner";

/** Contributor, editor, manager or admin: the roles that write content and may use `/mcp`. Drafts, review requests, revisions, the trash and authorship are visible to staff only. */
export function isStaff(role: Role): boolean {
  return role === "admin" || role === "manager" || role === "editor" || role === "contributor";
}

/** Why a key of this role cannot use MCP (reader, submitter), or null when it can. The one text for the sign-in page and an invitation's exchange. */
export function mcpRefusal(role: Role): string | null {
  if (role === "reader") return "A read key cannot use MCP; use a contributor, editor, manager or admin key.";
  if (role === "submitter") return "A submitter key cannot use MCP; use a contributor, editor, manager or admin key.";
  return null;
}

/** Editor, manager or admin: publish, unpublish, and change or trash what is published. */
export function canPublish(role: Role): boolean {
  return role === "admin" || role === "manager" || role === "editor";
}

/** Manager or admin: list users, add, change and remove users, manage their keys, and empty the trash. */
export function canManagePeople(role: Role): boolean {
  return role === "admin" || role === "manager";
}

/** Whether `actor` may act on a user whose role is `target`, or give that role: an admin any role, a manager only MANAGER_ROLES. */
export function canManageRole(actor: Role, target: UserRole): boolean {
  return actor === "admin" || (actor === "manager" && MANAGER_ROLES.includes(target));
}
