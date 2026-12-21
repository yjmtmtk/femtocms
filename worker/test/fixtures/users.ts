import { env } from "cloudflare:test";
import { createCtx, type CallerKey, type Ctx } from "../../src/core/context";
import { createKey } from "../../src/core/keys";
import { effectiveTable, legacyTable, rolesJson, topRole, type RoleTable, type UserRole } from "../../src/core/roles";

export const ORIGIN = "https://cms.test";

/** What a seeded user holds besides its roles: `collections` turns a role into a table of those collections. */
export interface SeedOpts { collections?: string[]; canInvite?: boolean; invitedBy?: string }

/** Inserts an active user row, so presenters can show its name: a role (with collections) or a role table. */
export async function seedUser(id: string, name: string, who: UserRole | RoleTable, opts?: SeedOpts): Promise<void> {
  await env.DB.prepare("INSERT INTO users (id, name, roles, can_invite, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, name, rolesJson(tableOf(who, opts?.collections)), opts?.canInvite ? 1 : 0, opts?.invitedBy ?? null, "2026-12-01T00:00:00.000Z").run();
}

/** A role table: a role with its collections (none: every collection) as before 0.36.0, or a table as it is. */
export function tableOf(who: UserRole | RoleTable, collections?: readonly string[] | null): RoleTable {
  return typeof who === "string" ? legacyTable(who, collections ?? null) : who;
}

/**
 * A context for this user (the row is not inserted; call seedUser for that): a role (with collections) or a role table. Built
 * as authentication builds it: `restricted` are the restricted collections, live or trashed (none by default), `keyRoles` the calling
 * key's own table (none by default); the context's table is the effective one (effectiveTable), the given one its stored table.
 */
export function userCtx(
  who: UserRole | RoleTable, id: string, name: string, collections?: readonly string[] | null,
  opts?: { canInvite?: boolean; restricted?: string[]; keyRoles?: RoleTable },
): Ctx {
  const storedRoles = tableOf(who, collections);
  const restricted = opts?.restricted ?? [];
  const keyRoles = opts?.keyRoles ?? null;
  const { roles, hidden } = effectiveTable(storedRoles, keyRoles, restricted);
  return createCtx(env, ORIGIN, topRole(roles), { id, name, roles, storedRoles, keyRoles, hidden, restricted, canInvite: opts?.canInvite });
}

/** Inserts an active user (id `u_<name>` unless given) and returns a new key of it. */
export async function userKey(who: UserRole | RoleTable, name: string, id = `u_${name}`, opts?: SeedOpts): Promise<string> {
  await seedUser(id, name, who, opts);
  return (await createKey(userCtx("admin", "u_owner", "owner"), id)).key;
}

/** The calling key of a context: a key of its own, without limits. */
export const testKey = (id: string, connection: string): CallerKey => ({ id, connection, rootId: id, limits: null, where: null });

/** The calling key of a context: a child key of `rootId` (an app key or an own child key), without limits. */
export const childKey = (id: string, rootId: string, connection = "App"): CallerKey => ({ id, connection, rootId, limits: null, where: null });
