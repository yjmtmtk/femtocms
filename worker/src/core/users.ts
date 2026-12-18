import { logRows, logSelect, type ActivityRow } from "./activity";
import { requireManager, type CallerUser, type Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { newId } from "./ids";
import { checkUserName, cliArg } from "./key-format";
import { MANAGER_ROLES, OWNER_ID, USER_ROLES, canManageRole, type UserRole } from "./roles";

export interface UserInfo { id: string; name: string; role: UserRole; createdAt: string; removedAt: string | null }

interface UserRow { id: string; name: string; role: UserRole; created_at: string; removed_at: string | null }

const toInfo = (r: UserRow): UserInfo => ({ id: r.id, name: r.name, role: r.role, createdAt: r.created_at, removedAt: r.removed_at });

/** A user name as stored (trimmed), or `validation_failed`. */
export function checkedName(name: unknown): string {
  const checked = checkUserName(name);
  if (!checked.ok) throw invalid([{ path: "name", message: checked.message }], "Invalid user", "Choose a name of 1 to 100 characters on one line that does not start with \"u_\" or \"-\".");
  return checked.name;
}

/** One of the five roles, or `validation_failed`. */
export function checkedRole(role: unknown): UserRole {
  if (!USER_ROLES.includes(role as UserRole)) {
    throw invalid([{ path: "role", message: `role must be one of ${USER_ROLES.join(", ")}`, expected: USER_ROLES.join(" | "), received: role }], "Invalid user");
  }
  return role as UserRole;
}

const isUniqueViolation = (e: unknown) =>
  e instanceof Error && /UNIQUE constraint failed/i.test(`${e.message} ${String((e as { cause?: unknown }).cause ?? "")}`);

const nameTaken = (name: string) =>
  new FemtoError("conflict", `The name "${name}" is already used by another user`, {
    hint: "Names are unique in any case (Hana and hana are one name). Choose a different name.",
  });

export const userNotFound = (ref: string) =>
  new FemtoError("not_found", `User "${ref}" not found`, { hint: "Run users list to see the users." });

/** A manager's conditional write changed nothing, yet the user is in reach again: its role moved out and back meanwhile. */
const changedMeanwhile = (user: { name: string }) =>
  new FemtoError("conflict", `User "${user.name}" changed while this ran`, { hint: "Try again." });

const removedUser = (user: { name: string }) =>
  new FemtoError("not_found", `User "${user.name}" was removed`, {
    hint: `To restore them, run users add ${cliArg(user.name)} --role <role>.`,
  });

/** An admin over MCP (ctx.viaMcp) reaches only what a manager reaches; the CLI and the HTTP API reach everyone. */
const limitedAdmin = (ctx: Ctx) => ctx.role === "admin" && ctx.viaMcp === true;

const mcpHint = "Admins and readers are managed with the CLI (femtocms users, femtocms keys) or the HTTP API.";

/**
 * The SQL condition (to append to a WHERE) that keeps a manager's write to users in reach: managers, editors and
 * contributors other than the owner. Empty for an admin, except over MCP. `alias` qualifies the users table's columns.
 */
export function inReachSql(ctx: Ctx, alias?: string): string {
  if (ctx.role === "admin" && !limitedAdmin(ctx)) return "";
  const a = alias ? `${alias}.` : "";
  return ` AND ${a}role IN (${MANAGER_ROLES.map((r) => `'${r}'`).join(",")}) AND ${a}id != '${OWNER_ID}'`;
}

/**
 * A manager acts only on managers, editors and contributors, never on an admin, the owner or a reader; over MCP an admin
 * too (with its own text). No-op for an admin elsewhere. The other texts speak to a manager: call it only after requireManager.
 */
export function assertInReach(ctx: Ctx, target: { id: string; role: UserRole }): void {
  if (limitedAdmin(ctx)) {
    if (target.id !== OWNER_ID && MANAGER_ROLES.includes(target.role)) return;
    throw new FemtoError("forbidden", "Over MCP, people tools change only managers, editors and contributors", { hint: mcpHint });
  }
  if (ctx.role === "admin") return;
  if (target.id === OWNER_ID || target.role === "admin") {
    throw new FemtoError("forbidden", "A manager cannot change an admin", {
      hint: "Only an admin can change an admin. Ask the site's administrator.",
    });
  }
  if (!canManageRole(ctx.role, target.role)) {
    throw new FemtoError("forbidden", "A manager cannot change a reader", {
      hint: "A reader is a service account (such as a website's server) that the site's administrator sets up. Ask the site's administrator.",
    });
  }
}

/** A manager gives only the roles manager, editor and contributor; over MCP an admin too. No-op for an admin elsewhere. */
export function assertGrantable(ctx: Ctx, role: UserRole): void {
  if (limitedAdmin(ctx)) {
    if (MANAGER_ROLES.includes(role)) return;
    throw new FemtoError("forbidden", "Over MCP, people tools give only the roles manager, editor and contributor", { hint: mcpHint });
  }
  if (ctx.role === "admin" || canManageRole(ctx.role, role)) return;
  throw new FemtoError("forbidden", `A manager cannot give the ${role} role`, {
    hint: "A manager can give the roles manager, editor and contributor. Ask the site's administrator for anything else.",
  });
}

/** The caller itself. Any key may ask; without one it is `unauthorized`. */
export function getMe(ctx: Ctx): Omit<CallerUser, "collections"> {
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

/** Newest first, removed users included. Managers see everyone too. */
export async function listUsers(ctx: Ctx): Promise<UserInfo[]> {
  requireManager(ctx);
  const { results } = await ctx.db.prepare("SELECT * FROM users ORDER BY created_at DESC, rowid DESC").all<UserRow>();
  return results.map(toInfo);
}

/**
 * A new name creates the user. The name of a removed user revives it with the given role (`restored: true`); its old keys
 * stay revoked. The name of an active user is a conflict. A manager neither gives nor reaches an admin or a reader.
 */
export async function addUser(ctx: Ctx, input: { name: unknown; role: unknown }): Promise<{ user: UserInfo; restored: boolean }> {
  requireManager(ctx);
  const name = checkedName(input?.name);
  const role = checkedRole(input?.role);
  assertGrantable(ctx, role);
  const existing = await ctx.db.prepare("SELECT * FROM users WHERE name = ?").bind(name).first<UserRow>();
  if (existing) assertInReach(ctx, existing);
  const activeConflict = (u: { name: string }) =>
    new FemtoError("conflict", `User "${u.name}" already exists`, {
      hint: `To change their role, run users set-role ${cliArg(u.name)} <role>. Names are unique in any case.`,
    });

  if (existing && existing.removed_at === null) throw activeConflict(existing);
  if (existing) {
    const [res] = await ctx.db.batch([
      ctx.db
        .prepare(`UPDATE users SET removed_at = NULL, role = ? WHERE id = ? AND removed_at IS NOT NULL${inReachSql(ctx)}`)
        .bind(role, existing.id),
      ...logRows(ctx, [{ action: "user.add", targetType: "user", targetId: existing.id, label: existing.name, detail: { role, restored: true } }], {
        when: "changes() = 1",
      }),
    ]);
    if (res!.meta.changes === 0) {
      // Revived by a concurrent call, or its role changed out of a manager's reach meanwhile.
      const now = await findUser(ctx, existing.id);
      if (now && now.removedAt !== null) assertInReach(ctx, now);
      throw activeConflict(existing);
    }
    return { user: toInfo({ ...existing, role, removed_at: null }), restored: true };
  }

  const row: UserRow = { id: newId("u"), name, role, created_at: ctx.now().toISOString(), removed_at: null };
  try {
    await ctx.db.batch([
      ctx.db.prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)").bind(row.id, row.name, row.role, row.created_at),
      ...logRows(ctx, [{ action: "user.add", targetType: "user", targetId: row.id, label: row.name, detail: { role } }]),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) throw activeConflict(row); // added by a concurrent call
    throw e;
  }
  return { user: toInfo(row), restored: false };
}

/**
 * Rename and / or change the role of an active user. The owner's role cannot change; renaming it is fine. A manager
 * neither gives nor reaches an admin or a reader, renaming included.
 */
export async function updateUser(ctx: Ctx, ref: string, input: { name?: unknown; role?: unknown }): Promise<UserInfo> {
  requireManager(ctx);
  const name = input?.name === undefined ? undefined : checkedName(input.name);
  const role = input?.role === undefined ? undefined : checkedRole(input.role);
  if (name === undefined && role === undefined) {
    throw new FemtoError("bad_request", "Nothing to change", { hint: "Pass name, role or both." });
  }
  if (role !== undefined) assertGrantable(ctx, role);
  const user = await requireUser(ctx, ref);
  assertInReach(ctx, user);
  if (user.removedAt !== null) throw removedUser(user);
  if (user.id === OWNER_ID && role !== undefined && role !== "admin") {
    throw new FemtoError("conflict", "The owner's role cannot change", {
      hint: "The owner is always an admin. Add another user for a different role.",
    });
  }
  const next = { ...user, name: name ?? user.name, role: role ?? user.role };
  // Only what differs is logged, and nothing when nothing does.
  const detail: Record<string, unknown> = {};
  if (next.name !== user.name) detail.name = { from: user.name, to: next.name };
  if (next.role !== user.role) detail.role = { from: user.role, to: next.role };
  const logged: ActivityRow[] = Object.keys(detail).length > 0 ? [{ action: "user.update", targetType: "user", targetId: user.id, label: next.name, detail }] : [];
  let changes: number;
  try {
    const [res] = await ctx.db.batch([
      ctx.db.prepare(`UPDATE users SET name = ?, role = ? WHERE id = ?${inReachSql(ctx)}`).bind(next.name, next.role, user.id),
      ...logRows(ctx, logged, { when: "changes() = 1" }),
    ]);
    changes = res!.meta.changes;
  } catch (e) {
    if (isUniqueViolation(e)) throw nameTaken(next.name);
    throw e;
  }
  if (changes === 0) {
    // Its role changed out of a manager's reach meanwhile (and maybe back).
    const now = (await findUser(ctx, user.id))!;
    if (now.removedAt !== null) throw removedUser(now);
    assertInReach(ctx, now);
    throw changedMeanwhile(now);
  }
  return next;
}

/**
 * Sets removed_at and revokes every key of the user in one batch. Records and history keep the user. Idempotent.
 * A manager removes only managers, editors and contributors (themselves included).
 */
export async function removeUser(ctx: Ctx, ref: string): Promise<UserInfo> {
  requireManager(ctx);
  const user = await requireUser(ctx, ref);
  assertInReach(ctx, user);
  if (user.id === OWNER_ID) {
    throw new FemtoError("conflict", "The owner cannot be removed", {
      hint: `The owner always remains. To rotate its key, run keys create ${cliArg(user.name)} --replace.`,
    });
  }
  if (user.removedAt !== null) return user;
  const now = ctx.now().toISOString();
  const reach = inReachSql(ctx);
  const [res] = await ctx.db.batch([
    ctx.db.prepare(`UPDATE users SET removed_at = ? WHERE id = ? AND removed_at IS NULL${reach}`).bind(now, user.id),
    // Right after the write it guards, counting the keys before the next statement revokes them (which guards by state).
    ...logSelect(
      ctx,
      "SELECT 'user.remove', 'user', id, NULL, name, json_object('keys', (SELECT COUNT(*) FROM keys WHERE user_id = users.id AND revoked_at IS NULL)) " +
        "FROM users WHERE id = ? AND changes() = 1",
      [user.id],
    ),
    ctx.db
      .prepare(`UPDATE keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM users WHERE id = ?${reach})`)
      .bind(now, user.id, user.id),
  ]);
  const after = (await findUser(ctx, user.id))!;
  // Unchanged and still active: its role changed out of a manager's reach meanwhile (and maybe back).
  if (res!.meta.changes === 0 && after.removedAt === null) {
    assertInReach(ctx, after);
    throw changedMeanwhile(after);
  }
  return after;
}
