import { logRows, logSelect, type ActivityRow } from "./activity";
import { isChildKey, requireManager } from "./access";
import type { CallerUser, Ctx } from "./context";
import { isUniqueViolation } from "./d1";
import { FemtoError, authRequired, invalid } from "./errors";
import { newId } from "./ids";
import { checkUserName, cliArg } from "./key-format";
import { OWNER_ID, checkedRoles, inManagerReach, rolesJson, topRole, type RoleTable, type UserRole } from "./roles";

/**
 * A user: `roles` is the role table (a role per collection plus "*"), `canInvite` whether they may invite people (a delegate),
 * `invitedBy` the delegate's user id when a delegate created them (null otherwise; only an admin's independence clears it).
 */
export interface UserInfo {
  id: string; name: string; roles: RoleTable; canInvite: boolean; invitedBy: string | null; createdAt: string; removedAt: string | null;
}

/** A users row; `roles` is the stored text, which the guarded writes compare (`AND roles = ?`). */
interface UserRow { id: string; name: string; roles: string; can_invite: number; invited_by: string | null; created_at: string; removed_at: string | null }

const toInfo = (r: UserRow): UserInfo => ({
  id: r.id, name: r.name, roles: JSON.parse(r.roles) as RoleTable, canInvite: r.can_invite === 1, invitedBy: r.invited_by,
  createdAt: r.created_at, removedAt: r.removed_at,
});

/** A user name as stored (trimmed), or `validation_failed`. */
export function checkedName(name: unknown): string {
  const checked = checkUserName(name);
  if (!checked.ok) throw invalid([{ path: "name", message: checked.message }], "Invalid user", "Choose a name of 1 to 100 characters on one line that does not start with \"u_\" or \"-\".");
  return checked.name;
}

/** SQL true when the users row `a` holds a submitter table. */
export const submitterSql = (a: string): string => `EXISTS (SELECT 1 FROM json_each(${a}.roles) WHERE value = 'submitter')`;

/** SQL true when the users row `a` is staff somewhere: an admin, manager, editor or contributor entry. */
export const staffSql = (a: string): string =>
  `EXISTS (SELECT 1 FROM json_each(${a}.roles) WHERE value IN ('admin', 'manager', 'editor', 'contributor'))`;

const nameTaken = (name: string) =>
  new FemtoError("conflict", `The name "${name}" is already used by another user`, {
    hint: "Names are unique in any case (Hana and hana are one name). Choose a different name.",
  });

export const userNotFound = (ref: string) =>
  new FemtoError("not_found", `User "${ref}" not found`, { hint: "Run users list to see the users." });

/** A conditional write changed nothing, yet the user is still as the checks need: it changed meanwhile (keys create too). */
export const changedMeanwhile = (user: { name: string }) =>
  new FemtoError("conflict", `User "${user.name}" changed while this ran`, { hint: "Try again." });

const removedUser = (user: { name: string }) =>
  new FemtoError("not_found", `User "${user.name}" was removed`, {
    hint: `To restore them, run users add ${cliArg(user.name)} --roles <table>.`,
  });

/** An admin on a child key reaches only what a manager reaches, on every channel; an admin's own (root) key reaches everyone. */
const cappedAdmin = (ctx: Ctx) => ctx.role === "admin" && isChildKey(ctx);

const childHint =
  "Use your own key, not an app's: an admin's own key reaches admins, readers and submitters too (femtocms users and femtocms keys in a terminal, the HTTP API, or MCP with the key in a header). An app connected through an MCP sign-in page holds a child key.";

/**
 * The SQL condition (to append to a WHERE, with its binds) that keeps a write to users in the caller's reach (alias `alias`,
 * default `users`). Empty for an admin's root key. A manager (and an admin on a child key) reaches the manager reach: not the
 * owner, and `{ "*": "manager" }` or reader, contributor, editor and visitor entries with at least one contributor or editor
 * (inManagerReach). Anyone else reaches nobody.
 */
export function reachSql(ctx: Ctx, alias = "users"): { sql: string; binds: unknown[] } {
  if (ctx.role === "admin" && !cappedAdmin(ctx)) return { sql: "", binds: [] };
  if (ctx.role !== "admin" && ctx.role !== "manager") return { sql: " AND 0", binds: [] };
  const a = `${alias}.`;
  return {
    sql: ` AND ${a}id != '${OWNER_ID}'` +
      ` AND NOT EXISTS (SELECT 1 FROM json_each(${a}roles) WHERE value NOT IN ('manager', 'editor', 'contributor', 'reader', 'visitor'))` +
      ` AND EXISTS (SELECT 1 FROM json_each(${a}roles) WHERE value IN ('manager', 'editor', 'contributor'))`,
    binds: [],
  };
}

/**
 * A manager acts only within the manager reach (inManagerReach), never on an admin, the owner, a submitter or a table of
 * readers only; an admin on a child key too (with its own text). No-op for an admin's root key. The other texts speak to a
 * manager: call it only after requireManager.
 */
export function assertInReach(ctx: Ctx, target: { id: string; name: string; roles: RoleTable; invitedBy: string | null }): void {
  if (cappedAdmin(ctx)) {
    if (inManagerReach(target)) return;
    throw new FemtoError("forbidden", "A child key reaches only managers, editors and contributors", { hint: childHint });
  }
  if (ctx.role === "admin") return;
  const top = topRole(target.roles);
  if (target.id === OWNER_ID || top === "admin") {
    throw new FemtoError("forbidden", "A manager cannot change an admin", {
      hint: "Only an admin can change an admin. Ask the site's administrator.",
    });
  }
  if (top === "submitter") {
    throw new FemtoError("forbidden", "A manager cannot change a submitter", {
      hint: "A submitter is the key of a public form that the site's administrator sets up. Ask the site's administrator.",
    });
  }
  if (!inManagerReach(target)) {
    throw new FemtoError("forbidden", "A manager cannot change a reader", {
      hint: "A reader is a service account (such as a website's server) that the site's administrator sets up. Ask the site's administrator.",
    });
  }
}

/** A manager gives only tables within the manager reach; an admin on a child key too. No-op for an admin's root key. */
export function assertGrantable(ctx: Ctx, table: RoleTable): void {
  const reachable = inManagerReach({ id: "", roles: table });
  if (cappedAdmin(ctx)) {
    if (reachable) return;
    throw new FemtoError("forbidden", "A child key gives only the roles manager, editor and contributor", { hint: childHint });
  }
  if (ctx.role === "admin" || reachable) return;
  const top = topRole(table);
  const role = top === "admin" || top === "submitter" ? top : "reader";
  throw new FemtoError("forbidden", `A manager cannot give the ${role} role`, {
    hint: "A manager gives the manager role, or tables with at least one contributor or editor entry and otherwise reader or visitor entries. Ask the site's administrator for anything else.",
  });
}

/** The caller itself, with the strongest role of its table (`role`). Any key may ask; without one it is `unauthorized`. */
export function getMe(ctx: Ctx): Pick<CallerUser, "id" | "name" | "roles" | "canInvite"> & { role: UserRole } {
  if (!ctx.user) throw authRequired();
  return { id: ctx.user.id, name: ctx.user.name, roles: ctx.user.roles, canInvite: ctx.user.canInvite, role: ctx.user.role };
}

/** Internal: a users row by id first, then by name in any case. Removed users are found too. */
async function findUserRow(ctx: Ctx, ref: string): Promise<UserRow | null> {
  return ctx.db.prepare("SELECT * FROM users WHERE id = ?1 OR name = ?1 ORDER BY id = ?1 DESC LIMIT 1").bind(ref).first<UserRow>();
}

/** Internal: no role check. A user by id first, then by name in any case. Removed users are found too. */
export async function findUser(ctx: Ctx, ref: string): Promise<UserInfo | null> {
  const row = await findUserRow(ctx, ref);
  return row ? toInfo(row) : null;
}

async function requireUserRow(ctx: Ctx, ref: string): Promise<UserRow> {
  const row = await findUserRow(ctx, ref);
  if (!row) throw userNotFound(ref);
  return row;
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

/** Newest first, removed users included. Managers see everyone too. */
export async function listUsers(ctx: Ctx): Promise<UserInfo[]> {
  requireManager(ctx);
  const { results } = await ctx.db.prepare("SELECT * FROM users ORDER BY created_at DESC, rowid DESC").all<UserRow>();
  return results.map(toInfo);
}

/**
 * A new name creates the user with the given table. The name of a removed user revives it with the given table
 * (`restored: true`); its old keys stay revoked. The name of an active user is a conflict. A manager gives and reaches only
 * tables within the manager reach (assertGrantable, assertInReach).
 */
export async function addUser(ctx: Ctx, input: { name: unknown; roles: unknown }): Promise<{ user: UserInfo; restored: boolean }> {
  requireManager(ctx);
  const name = checkedName(input?.name);
  const roles = checkedRoles(input?.roles);
  const stored = rolesJson(roles);
  assertGrantable(ctx, roles);
  const existing = await ctx.db.prepare("SELECT * FROM users WHERE name = ?").bind(name).first<UserRow>();
  if (existing) assertInReach(ctx, toInfo(existing));
  const activeConflict = (u: { name: string }) =>
    new FemtoError("conflict", `User "${u.name}" already exists`, {
      hint: `To change their roles, run users update ${cliArg(u.name)} --roles <table>. Names are unique in any case.`,
    });

  if (existing && existing.removed_at === null) throw activeConflict(existing);
  if (existing) {
    const reach = reachSql(ctx);
    const [res] = await ctx.db.batch([
      ctx.db
        .prepare(`UPDATE users SET removed_at = NULL, roles = ? WHERE id = ? AND removed_at IS NOT NULL${reach.sql}`)
        .bind(stored, existing.id, ...reach.binds),
      ...logRows(ctx, [{ action: "user.add", targetType: "user", targetId: existing.id, label: existing.name, detail: { roles, restored: true } }], {
        when: "changes() = 1",
      }),
    ]);
    if (res!.meta.changes === 0) {
      // Revived by a concurrent call, or its table changed out of a manager's reach meanwhile.
      const now = await findUser(ctx, existing.id);
      if (now && now.removedAt !== null) assertInReach(ctx, now);
      throw activeConflict(existing);
    }
    return { user: toInfo({ ...existing, roles: stored, removed_at: null }), restored: true };
  }

  const row: UserRow = {
    id: newId("u"), name, roles: stored, can_invite: 0, invited_by: null, created_at: ctx.now().toISOString(), removed_at: null,
  };
  try {
    await ctx.db.batch([
      ctx.db.prepare("INSERT INTO users (id, name, roles, created_at) VALUES (?, ?, ?, ?)").bind(row.id, row.name, row.roles, row.created_at),
      ...logRows(ctx, [{ action: "user.add", targetType: "user", targetId: row.id, label: row.name, detail: { roles } }]),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) throw activeConflict(row); // added by a concurrent call
    throw e;
  }
  return { user: toInfo(row), restored: false };
}

/** An active user's keys, revoked ones not counted. */
const activeKeyCount = async (ctx: Ctx, userId: string): Promise<number> =>
  (await ctx.db.prepare("SELECT COUNT(*) AS n FROM keys WHERE user_id = ? AND revoked_at IS NULL").bind(userId).first<{ n: number }>())?.n ?? 0;

const keysFirst = (user: { name: string }) =>
  new FemtoError("conflict", `User "${user.name}" has active keys, so the roles cannot change to or from submitter`, {
    hint: "Revoke its keys first (keys revoke), then change the roles.",
  });

const isSubmitter = (roles: RoleTable) => topRole(roles) === "submitter";

/**
 * Rename and / or replace the role table of an active user (`roles` replaces the whole table, never merges). The owner's
 * table stays `{"*":"admin"}`; renaming it is fine. A manager gives and reaches only tables within the manager reach,
 * renaming included. A table changes to or from a submitter table only while the user has no active key: a submitter's key is
 * public and carries limits, so no key may silently become one or stop being one (a submitter's collections may change with
 * keys). The write repeats these guards in its WHERE (the table is still the text read), so a concurrent change cannot slip
 * past them.
 */
export async function updateUser(
  ctx: Ctx, ref: string, input: { name?: unknown; roles?: unknown },
): Promise<{ user: UserInfo; widerInvitees?: string[] }> {
  requireManager(ctx);
  const name = input?.name === undefined ? undefined : checkedName(input.name);
  const roles = input?.roles === undefined ? undefined : checkedRoles(input.roles);
  if (name === undefined && roles === undefined) {
    throw new FemtoError("bad_request", "Nothing to change", { hint: "Pass name, roles or both." });
  }
  if (roles !== undefined) assertGrantable(ctx, roles);
  const row = await requireUserRow(ctx, ref);
  const user = toInfo(row);
  assertInReach(ctx, user);
  if (user.removedAt !== null) throw removedUser(user);
  if (user.id === OWNER_ID && roles !== undefined && rolesJson(roles) !== row.roles) {
    throw new FemtoError("conflict", "The owner's role cannot change", {
      hint: "The owner is always an admin. Add another user for a different role.",
    });
  }
  const next: UserInfo = { ...user, name: name ?? user.name, roles: roles ?? user.roles };
  const nextRoles = rolesJson(next.roles);
  const submitterChange = isSubmitter(user.roles) !== isSubmitter(next.roles);
  if (submitterChange && (await activeKeyCount(ctx, user.id)) > 0) throw keysFirst(user);
  // Only what differs is logged, and nothing when nothing does.
  const detail: Record<string, unknown> = {};
  if (next.name !== user.name) detail.name = { from: user.name, to: next.name };
  if (nextRoles !== rolesJson(user.roles)) detail.roles = { from: user.roles, to: next.roles };
  const logged: ActivityRow[] = Object.keys(detail).length > 0 ? [{ action: "user.update", targetType: "user", targetId: user.id, label: next.name, detail }] : [];
  // The guards the checks above relied on, repeated: the table is still the one read, and no key appeared for a change to or
  // from submitter.
  const guards = " AND roles = ?" + (submitterChange ? " AND NOT EXISTS (SELECT 1 FROM keys WHERE user_id = users.id AND revoked_at IS NULL)" : "");
  const reach = reachSql(ctx);
  let changes: number;
  try {
    const [res] = await ctx.db.batch([
      ctx.db
        .prepare(`UPDATE users SET name = ?, roles = ? WHERE id = ?${guards}${reach.sql}`)
        .bind(next.name, nextRoles, user.id, row.roles, ...reach.binds),
      ...logRows(ctx, logged, { when: "changes() = 1" }),
    ]);
    changes = res!.meta.changes;
  } catch (e) {
    if (isUniqueViolation(e)) throw nameTaken(next.name);
    throw e;
  }
  if (changes === 0) {
    // Its table changed (out of a manager's reach, maybe back) or a key appeared meanwhile.
    const now = (await findUser(ctx, user.id))!;
    if (now.removedAt !== null) throw removedUser(now);
    assertInReach(ctx, now);
    if (submitterChange && (await activeKeyCount(ctx, user.id)) > 0) throw keysFirst(user);
    throw changedMeanwhile(now);
  }
  return { user: next };
}

/**
 * Sets removed_at and revokes every key of the user in one batch. Records and history keep the user. Idempotent.
 * A manager removes only users within the manager reach (themselves included).
 */
export async function removeUser(ctx: Ctx, ref: string): Promise<UserInfo> {
  requireManager(ctx);
  const user = toInfo(await requireUserRow(ctx, ref));
  assertInReach(ctx, user);
  if (user.id === OWNER_ID) {
    throw new FemtoError("conflict", "The owner cannot be removed", {
      hint: `The owner always remains. To rotate its key, run keys create ${cliArg(user.name)} --replace.`,
    });
  }
  if (user.removedAt !== null) return user;
  const now = ctx.now().toISOString();
  const reach = reachSql(ctx);
  const [res] = await ctx.db.batch([
    ctx.db.prepare(`UPDATE users SET removed_at = ? WHERE id = ? AND removed_at IS NULL${reach.sql}`).bind(now, user.id, ...reach.binds),
    // Right after the write it guards, counting the keys before the next statement revokes them (which guards by state).
    ...logSelect(
      ctx,
      "SELECT 'user.remove', 'user', id, NULL, name, json_object('keys', (SELECT COUNT(*) FROM keys WHERE user_id = users.id AND revoked_at IS NULL)) " +
        "FROM users WHERE id = ? AND changes() = 1",
      [user.id],
    ),
    ctx.db
      .prepare(`UPDATE keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM users WHERE id = ?${reach.sql})`)
      .bind(now, user.id, user.id, ...reach.binds),
  ]);
  const after = (await findUser(ctx, user.id))!;
  // Unchanged and still active: its table changed out of a manager's reach meanwhile (and maybe back).
  if (res!.meta.changes === 0 && after.removedAt === null) {
    assertInReach(ctx, after);
    throw changedMeanwhile(after);
  }
  return after;
}
