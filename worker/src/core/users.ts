import { requireRole, type CallerUser, type Ctx } from "./context";
import { FemtoError } from "./errors";
import { newId } from "./ids";
import { checkUserName } from "./key-format";
import { OWNER_ID, USER_ROLES, type UserRole } from "./roles";

export interface UserInfo { id: string; name: string; role: UserRole; createdAt: string; removedAt: string | null }

interface UserRow { id: string; name: string; role: UserRole; created_at: string; removed_at: string | null }

const toInfo = (r: UserRow): UserInfo => ({ id: r.id, name: r.name, role: r.role, createdAt: r.created_at, removedAt: r.removed_at });

const invalid = (path: string, message: string, extra?: { expected?: string; received?: unknown }) =>
  new FemtoError("validation_failed", "Invalid user", { issues: [{ path, message, ...extra }] });

function checkedName(name: unknown): string {
  const checked = checkUserName(name);
  if (!checked.ok) throw invalid("name", checked.message);
  return checked.name;
}

function checkedRole(role: unknown): UserRole {
  if (!USER_ROLES.includes(role as UserRole)) {
    throw invalid("role", `role must be one of ${USER_ROLES.join(", ")}`, { expected: USER_ROLES.join(" | "), received: role });
  }
  return role as UserRole;
}

const isUniqueViolation = (e: unknown) =>
  e instanceof Error && /UNIQUE constraint failed/i.test(`${e.message} ${String((e as { cause?: unknown }).cause ?? "")}`);

const nameTaken = (name: string) =>
  new FemtoError("conflict", `The name "${name}" is already used by another user`, {
    hint: "Names are unique in any case (Hana and hana are one name). Choose a different name.",
  });

/**
 * A user name as one shell argument in a suggested command: bare when it holds only letters, digits and `_.@%+=:,/-`,
 * else in double quotes (with `"`, backslash, `$` and backticks escaped), so the command still works for any name.
 */
export function cliArg(name: string): string {
  if (/^[\p{L}\p{N}_.@%+=:,/-]+$/u.test(name)) return name;
  return `"${name.replace(/["\\$`]/g, "\\$&")}"`;
}

/** Whether `ref` has the shape of a user id (`u_owner` or `newId("u")`), so it must not be echoed as a name. */
export const looksLikeUserId = (ref: string): boolean => ref === OWNER_ID || /^u_[0-9a-z]{12}$/.test(ref);

export const userNotFound = (ref: string) =>
  new FemtoError("not_found", `User "${ref}" not found`, { hint: "Run users list to see the users." });

/** The caller itself. Any key may ask; without one it is `unauthorized`. */
export function getMe(ctx: Ctx): CallerUser {
  if (!ctx.user) {
    throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
  }
  return { id: ctx.user.id, name: ctx.user.name, role: ctx.user.role };
}

/** Internal: no role check. A user by id first, then by name in any case. Removed users are found too. */
export async function findUser(ctx: Ctx, ref: string): Promise<UserInfo | null> {
  const row = await ctx.db
    .prepare("SELECT * FROM users WHERE id = ?1 OR name = ?1 ORDER BY id = ?1 DESC LIMIT 1")
    .bind(ref).first<UserRow>();
  return row ? toInfo(row) : null;
}

async function requireUser(ctx: Ctx, ref: string): Promise<UserInfo> {
  const user = await findUser(ctx, ref);
  if (!user) throw userNotFound(ref);
  return user;
}

/** Internal: no role check. The current names of these user ids (one query); unknown ids are absent from the map. */
export async function userNames(ctx: Ctx, ids: Iterable<string | null>): Promise<Map<string, string>> {
  const wanted = [...new Set([...ids].filter((id): id is string => id !== null))];
  const map = new Map<string, string>();
  if (wanted.length === 0) return map;
  const { results } = await ctx.db
    .prepare("SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(wanted)).all<{ id: string; name: string }>();
  for (const r of results) map.set(r.id, r.name);
  return map;
}

/** The name to show for a stored user id: null when nobody's or unknown. */
export const nameOf = (names: Map<string, string>, id: string | null): string | null =>
  id === null ? null : (names.get(id) ?? null);

/** Newest first, removed users included. */
export async function listUsers(ctx: Ctx): Promise<UserInfo[]> {
  requireRole(ctx, "admin");
  const { results } = await ctx.db.prepare("SELECT * FROM users ORDER BY created_at DESC, rowid DESC").all<UserRow>();
  return results.map(toInfo);
}

/**
 * A new name creates the user. The name of a removed user revives it with the given role (`restored: true`); its old keys
 * stay revoked. The name of an active user is a conflict.
 */
export async function addUser(ctx: Ctx, input: { name: unknown; role: unknown }): Promise<{ user: UserInfo; restored: boolean }> {
  requireRole(ctx, "admin");
  const name = checkedName(input?.name);
  const role = checkedRole(input?.role);
  const existing = await ctx.db.prepare("SELECT * FROM users WHERE name = ?").bind(name).first<UserRow>();
  const activeConflict = (u: { name: string }) =>
    new FemtoError("conflict", `User "${u.name}" already exists`, {
      hint: `To change their role, run users set-role ${cliArg(u.name)} <role>. Names are unique in any case.`,
    });

  if (existing && existing.removed_at === null) throw activeConflict(existing);
  if (existing) {
    const res = await ctx.db
      .prepare("UPDATE users SET removed_at = NULL, role = ? WHERE id = ? AND removed_at IS NOT NULL")
      .bind(role, existing.id).run();
    if (res.meta.changes === 0) throw activeConflict(existing); // revived by a concurrent call
    return { user: toInfo({ ...existing, role, removed_at: null }), restored: true };
  }

  const row: UserRow = { id: newId("u"), name, role, created_at: ctx.now().toISOString(), removed_at: null };
  try {
    await ctx.db
      .prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)")
      .bind(row.id, row.name, row.role, row.created_at).run();
  } catch (e) {
    if (isUniqueViolation(e)) throw activeConflict(row); // added by a concurrent call
    throw e;
  }
  return { user: toInfo(row), restored: false };
}

/** Rename and / or change the role of an active user. The owner's role cannot change; renaming it is fine. */
export async function updateUser(ctx: Ctx, ref: string, input: { name?: unknown; role?: unknown }): Promise<UserInfo> {
  requireRole(ctx, "admin");
  const name = input?.name === undefined ? undefined : checkedName(input.name);
  const role = input?.role === undefined ? undefined : checkedRole(input.role);
  if (name === undefined && role === undefined) {
    throw new FemtoError("bad_request", "Nothing to change", { hint: "Pass name, role or both." });
  }
  const user = await requireUser(ctx, ref);
  if (user.removedAt !== null) {
    throw new FemtoError("not_found", `User "${user.name}" was removed`, {
      hint: `To restore them, run users add ${cliArg(user.name)} --role <role>.`,
    });
  }
  if (user.id === OWNER_ID && role !== undefined && role !== "admin") {
    throw new FemtoError("conflict", "The owner's role cannot change", {
      hint: "The owner is always an admin. Add another user for a different role.",
    });
  }
  const next = { ...user, name: name ?? user.name, role: role ?? user.role };
  try {
    await ctx.db.prepare("UPDATE users SET name = ?, role = ? WHERE id = ?").bind(next.name, next.role, user.id).run();
  } catch (e) {
    if (isUniqueViolation(e)) throw nameTaken(next.name);
    throw e;
  }
  return next;
}

/** Sets removed_at and revokes every key of the user in one batch. Records and history keep the user. Idempotent. */
export async function removeUser(ctx: Ctx, ref: string): Promise<UserInfo> {
  requireRole(ctx, "admin");
  const user = await requireUser(ctx, ref);
  if (user.id === OWNER_ID) {
    throw new FemtoError("conflict", "The owner cannot be removed", {
      hint: `The owner always remains. To rotate its key, run keys create ${cliArg(user.name)} --replace.`,
    });
  }
  if (user.removedAt !== null) return user;
  const now = ctx.now().toISOString();
  await ctx.db.batch([
    ctx.db.prepare("UPDATE users SET removed_at = ? WHERE id = ? AND removed_at IS NULL").bind(now, user.id),
    ctx.db.prepare("UPDATE keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, user.id),
  ]);
  return (await findUser(ctx, user.id))!;
}
