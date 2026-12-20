import { logRows, logSelect, type ActivityRow } from "./activity";
import { isChildKey, requireManager, type CallerUser, type Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { COLLECTION_NAME_RE, newId } from "./ids";
import { checkUserName, cliArg } from "./key-format";
import { MANAGER_ROLES, OWNER_ID, SCOPED_ROLES, USER_ROLES, canManageRole, type UserRole } from "./roles";

/** `collections`: the collections a user is limited to (editor, contributor, reader, submitter), or null for the whole site. */
export interface UserInfo { id: string; name: string; role: UserRole; collections: string[] | null; createdAt: string; removedAt: string | null }

interface UserRow { id: string; name: string; role: UserRole; collections: string | null; created_at: string; removed_at: string | null }

const toInfo = (r: UserRow): UserInfo => ({
  id: r.id, name: r.name, role: r.role, collections: r.collections === null ? null : (JSON.parse(r.collections) as string[]),
  createdAt: r.created_at, removedAt: r.removed_at,
});

/** A scope as stored: JSON, or null for none. */
const scopeJson = (collections: string[] | null): string | null => (collections === null ? null : JSON.stringify(collections));

/** The most collections a user can be limited to. */
const SCOPE_MAX = 100;

/** A user name as stored (trimmed), or `validation_failed`. */
export function checkedName(name: unknown): string {
  const checked = checkUserName(name);
  if (!checked.ok) throw invalid([{ path: "name", message: checked.message }], "Invalid user", "Choose a name of 1 to 100 characters on one line that does not start with \"u_\" or \"-\".");
  return checked.name;
}

/** One of the six roles, or `validation_failed`. */
export function checkedRole(role: unknown): UserRole {
  if (!USER_ROLES.includes(role as UserRole)) {
    throw invalid([{ path: "role", message: `role must be one of ${USER_ROLES.join(", ")}`, expected: USER_ROLES.join(" | "), received: role }], "Invalid user");
  }
  return role as UserRole;
}

/**
 * A scope as stored: `null` clears it (the whole site); otherwise a non-empty list of up to 100 collection names, without
 * repeats (in the order given). `validation_failed` on `collections` for anything else. Callers skip it when nothing is given.
 */
export function checkedCollections(input: unknown): string[] | null {
  if (input === null) return null;
  const fail = (message: string): never => {
    throw invalid(
      [{ path: "collections", message, expected: `null (the whole site) or a list of 1 to ${SCOPE_MAX} collection names`, received: input }],
      "Invalid user", "Name the collections the user may work in, such as [\"news\", \"events\"], or give null for the whole site.",
    );
  };
  if (!Array.isArray(input)) return fail("collections must be a list of collection names, or null");
  if (input.length === 0 || input.length > SCOPE_MAX) return fail(`collections must hold 1 to ${SCOPE_MAX} names`);
  for (const name of input) {
    if (typeof name !== "string" || !COLLECTION_NAME_RE.test(name)) return fail(`"${String(name)}" is not a collection name`);
  }
  return [...new Set(input as string[])];
}

/** A submitter has a scope; a manager or admin has none (they work on the whole site). `validation_failed` otherwise. */
export function assertScopeFitsRole(role: UserRole, collections: string[] | null): void {
  if (role === "submitter" && collections === null) {
    throw invalid(
      [{ path: "collections", message: "a submitter needs the collections it may write to", expected: "a list of 1 to 100 collection names", received: null }],
      "Invalid user", "A submitter writes drafts only into the collections you name: give collections.",
    );
  }
  if (collections !== null && !SCOPED_ROLES.includes(role)) {
    throw invalid(
      [{ path: "collections", message: `a${role === "admin" ? "n" : ""} ${role} cannot be limited to collections`, expected: "null", received: collections }],
      "Invalid user", "managers and admins work on the whole site; give collections: null with the role",
    );
  }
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

/** An admin on a child key reaches only what a manager reaches, on every channel; an admin's own (root) key reaches everyone. */
const cappedAdmin = (ctx: Ctx) => ctx.role === "admin" && isChildKey(ctx);

const childHint =
  "Use your own key, not an app's: an admin's own key reaches admins, readers and submitters too (femtocms users and femtocms keys in a terminal, the HTTP API, or MCP with the key in a header). An app connected through an MCP sign-in page holds a child key.";

/**
 * The SQL condition (to append to a WHERE) that keeps a manager's write to users in reach: managers, editors and
 * contributors other than the owner. Empty for an admin's root key (an admin on a child key gets it too). `alias` qualifies the users table's columns.
 */
export function inReachSql(ctx: Ctx, alias?: string): string {
  if (ctx.role === "admin" && !cappedAdmin(ctx)) return "";
  const a = alias ? `${alias}.` : "";
  return ` AND ${a}role IN (${MANAGER_ROLES.map((r) => `'${r}'`).join(",")}) AND ${a}id != '${OWNER_ID}'`;
}

/**
 * A manager acts only on managers, editors and contributors, never on an admin, the owner, a reader or a submitter; an admin on a
 * child key too (with its own text). No-op for an admin's root key. The other texts speak to a manager: call it only after requireManager.
 */
export function assertInReach(ctx: Ctx, target: { id: string; role: UserRole }): void {
  if (cappedAdmin(ctx)) {
    if (target.id !== OWNER_ID && MANAGER_ROLES.includes(target.role)) return;
    throw new FemtoError("forbidden", "A child key reaches only managers, editors and contributors", { hint: childHint });
  }
  if (ctx.role === "admin") return;
  if (target.id === OWNER_ID || target.role === "admin") {
    throw new FemtoError("forbidden", "A manager cannot change an admin", {
      hint: "Only an admin can change an admin. Ask the site's administrator.",
    });
  }
  if (target.role === "submitter") {
    throw new FemtoError("forbidden", "A manager cannot change a submitter", {
      hint: "A submitter is the key of a public form that the site's administrator sets up. Ask the site's administrator.",
    });
  }
  if (!canManageRole(ctx.role, target.role)) {
    throw new FemtoError("forbidden", "A manager cannot change a reader", {
      hint: "A reader is a service account (such as a website's server) that the site's administrator sets up. Ask the site's administrator.",
    });
  }
}

/** A manager gives only the roles manager, editor and contributor; an admin on a child key too. No-op for an admin's root key. */
export function assertGrantable(ctx: Ctx, role: UserRole): void {
  if (cappedAdmin(ctx)) {
    if (MANAGER_ROLES.includes(role)) return;
    throw new FemtoError("forbidden", "A child key gives only the roles manager, editor and contributor", { hint: childHint });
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
 * stay revoked. The name of an active user is a conflict. A manager neither gives nor reaches an admin, a reader or a
 * submitter. `collections` limits the user to those collections (editor, contributor, reader, submitter; a submitter
 * needs them, a manager or admin has none). Restoring: a scope given replaces the stored one; none given keeps it when
 * the role may have one and clears it for a manager or admin.
 */
export async function addUser(ctx: Ctx, input: { name: unknown; role: unknown; collections?: unknown }): Promise<{ user: UserInfo; restored: boolean }> {
  requireManager(ctx);
  const name = checkedName(input?.name);
  const role = checkedRole(input?.role);
  const given = input?.collections === undefined ? undefined : checkedCollections(input.collections);
  assertGrantable(ctx, role);
  const existing = await ctx.db.prepare("SELECT * FROM users WHERE name = ?").bind(name).first<UserRow>();
  if (existing) assertInReach(ctx, existing);
  const activeConflict = (u: { name: string }) =>
    new FemtoError("conflict", `User "${u.name}" already exists`, {
      hint: `To change their role, run users set-role ${cliArg(u.name)} <role>. Names are unique in any case.`,
    });

  if (existing && existing.removed_at === null) throw activeConflict(existing);
  const collections = given !== undefined ? given : existing && SCOPED_ROLES.includes(role) ? toInfo(existing).collections : null;
  assertScopeFitsRole(role, collections);
  const scoped = collections === null ? {} : { collections };
  if (existing) {
    const [res] = await ctx.db.batch([
      ctx.db
        .prepare(`UPDATE users SET removed_at = NULL, role = ?, collections = ? WHERE id = ? AND removed_at IS NOT NULL${inReachSql(ctx)}`)
        .bind(role, scopeJson(collections), existing.id),
      ...logRows(ctx, [{ action: "user.add", targetType: "user", targetId: existing.id, label: existing.name, detail: { role, restored: true, ...scoped } }], {
        when: "changes() = 1",
      }),
    ]);
    if (res!.meta.changes === 0) {
      // Revived by a concurrent call, or its role changed out of a manager's reach meanwhile.
      const now = await findUser(ctx, existing.id);
      if (now && now.removedAt !== null) assertInReach(ctx, now);
      throw activeConflict(existing);
    }
    return { user: toInfo({ ...existing, role, collections: scopeJson(collections), removed_at: null }), restored: true };
  }

  const row: UserRow = { id: newId("u"), name, role, collections: scopeJson(collections), created_at: ctx.now().toISOString(), removed_at: null };
  try {
    await ctx.db.batch([
      ctx.db.prepare("INSERT INTO users (id, name, role, created_at, collections) VALUES (?, ?, ?, ?, ?)").bind(row.id, row.name, row.role, row.created_at, row.collections),
      ...logRows(ctx, [{ action: "user.add", targetType: "user", targetId: row.id, label: row.name, detail: { role, ...scoped } }]),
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
  new FemtoError("conflict", `User "${user.name}" has active keys, so the role cannot change to or from submitter`, {
    hint: "Revoke its keys first (keys revoke), then change the role.",
  });

/**
 * Rename, change the role and / or the scope of an active user (`collections: null` clears the scope). The owner's role
 * cannot change; renaming it is fine. A manager neither gives nor reaches an admin, a reader or a submitter, renaming
 * included. The role and the scope must fit (a submitter has a scope, a manager or admin none). A role changes to or from
 * submitter only while the user has no active key: a submitter's key is public and carries limits, so no key may silently
 * become one or stop being one. The write repeats these guards in its WHERE, so a concurrent change cannot slip past them.
 */
export async function updateUser(ctx: Ctx, ref: string, input: { name?: unknown; role?: unknown; collections?: unknown }): Promise<UserInfo> {
  requireManager(ctx);
  const name = input?.name === undefined ? undefined : checkedName(input.name);
  const role = input?.role === undefined ? undefined : checkedRole(input.role);
  const given = input?.collections === undefined ? undefined : checkedCollections(input.collections);
  if (name === undefined && role === undefined && given === undefined) {
    throw new FemtoError("bad_request", "Nothing to change", { hint: "Pass name, role, collections or any of them." });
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
  const next = { ...user, name: name ?? user.name, role: role ?? user.role, collections: given !== undefined ? given : user.collections };
  assertScopeFitsRole(next.role, next.collections);
  const submitterChange = (user.role === "submitter") !== (next.role === "submitter");
  if (submitterChange && (await activeKeyCount(ctx, user.id)) > 0) throw keysFirst(user);
  // Only what differs is logged, and nothing when nothing does.
  const detail: Record<string, unknown> = {};
  if (next.name !== user.name) detail.name = { from: user.name, to: next.name };
  if (next.role !== user.role) detail.role = { from: user.role, to: next.role };
  if (scopeJson(next.collections) !== scopeJson(user.collections)) detail.collections = { from: user.collections, to: next.collections };
  const logged: ActivityRow[] = Object.keys(detail).length > 0 ? [{ action: "user.update", targetType: "user", targetId: user.id, label: next.name, detail }] : [];
  // The guards the checks above relied on, repeated: the role is still the one read, no key appeared for a change to or from
  // submitter, and a scope not given still fits the new role.
  const guards =
    " AND role = ?" +
    (submitterChange ? " AND NOT EXISTS (SELECT 1 FROM keys WHERE user_id = users.id AND revoked_at IS NULL)" : "") +
    (given === undefined && next.role === "submitter" ? " AND collections IS NOT NULL" : "") +
    (given === undefined && !SCOPED_ROLES.includes(next.role) ? " AND collections IS NULL" : "");
  let changes: number;
  try {
    const [res] = await ctx.db.batch([
      ctx.db
        .prepare(`UPDATE users SET name = ?, role = ?${given !== undefined ? ", collections = ?" : ""} WHERE id = ?${guards}${inReachSql(ctx)}`)
        .bind(next.name, next.role, ...(given !== undefined ? [scopeJson(given)] : []), user.id, user.role),
      ...logRows(ctx, logged, { when: "changes() = 1" }),
    ]);
    changes = res!.meta.changes;
  } catch (e) {
    if (isUniqueViolation(e)) throw nameTaken(next.name);
    throw e;
  }
  if (changes === 0) {
    // Its role changed (out of a manager's reach, maybe back) or a key appeared meanwhile.
    const now = (await findUser(ctx, user.id))!;
    if (now.removedAt !== null) throw removedUser(now);
    assertInReach(ctx, now);
    if (submitterChange && (await activeKeyCount(ctx, user.id)) > 0) throw keysFirst(user);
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
