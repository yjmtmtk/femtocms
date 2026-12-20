import { env } from "cloudflare:test";
import { createCtx, type CallerKey, type Ctx } from "../../src/core/context";
import { createKey } from "../../src/core/keys";
import { legacyTable, topRole, type RoleTable, type UserRole } from "../../src/core/roles";

export const ORIGIN = "https://cms.test";

/** Inserts an active user row, so presenters can show its name. */
export async function seedUser(id: string, name: string, role: UserRole, opts?: { collections?: string[] }): Promise<void> {
  await env.DB.prepare("INSERT INTO users (id, name, role, created_at, collections) VALUES (?, ?, ?, ?, ?)")
    .bind(id, name, role, "2026-12-01T00:00:00.000Z", opts?.collections ? JSON.stringify(opts.collections) : null).run();
}

/** A role table: a role with its collections (none: every collection) as before 0.36.0, or a table as it is. */
export function tableOf(who: UserRole | RoleTable, collections?: readonly string[] | null): RoleTable {
  return typeof who === "string" ? legacyTable(who, collections ?? null) : who;
}

/** A context for this user (the row is not inserted; call seedUser for that): a role (with collections) or a role table. */
export function userCtx(
  who: UserRole | RoleTable, id: string, name: string, collections?: readonly string[] | null, opts?: { canInvite?: boolean },
): Ctx {
  const roles = tableOf(who, collections);
  return createCtx(env, ORIGIN, topRole(roles), { id, name, roles, canInvite: opts?.canInvite });
}

/** Inserts an active user (id `u_<name>` unless given) and returns a new key of it. */
export async function userKey(role: UserRole, name: string, id = `u_${name}`, opts?: { collections?: string[] }): Promise<string> {
  await seedUser(id, name, role, opts);
  return (await createKey(userCtx("admin", "u_owner", "owner"), id)).key;
}

/** The calling key of a context: a key of its own, without limits. */
export const testKey = (id: string, connection: string): CallerKey => ({ id, connection, rootId: id, limits: null, where: null });

/** The calling key of a context: a child key of `rootId` (an app key or an own child key), without limits. */
export const childKey = (id: string, rootId: string, connection = "App"): CallerKey => ({ id, connection, rootId, limits: null, where: null });
