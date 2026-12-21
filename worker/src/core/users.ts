import { logRows, logSelect, type ActivityRow } from "./activity";
import { isChildKey, isDelegate, requirePeopleCaller } from "./access";
import type { CallerUser, Ctx } from "./context";
import { isUniqueViolation } from "./d1";
import { FemtoError, assertOptionalBoolean, authRequired, invalid } from "./errors";
import { newId } from "./ids";
import { checkUserName, cliArg } from "./key-format";
import { restrictedNames } from "./role-table";
import {
  OWNER_ID, canInviteProblem, canManagePeople, checkedRoles, expandTable, inManagerReach, rolesJson, topRole, widerKeys, type Role,
  type RoleTable, type UserRole, type Wider,
} from "./roles";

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
 * What a delegate's write repeats in its WHERE: the delegate is still active, still holds canInvite, and still has the table
 * the request authenticated with (the stored text: rolesJson of the stored table read, never the effective one), so a
 * delegate narrowed, demoted or removed meanwhile writes nothing. Binds: delegateBinds.
 */
const DELEGATE_SQL = "EXISTS (SELECT 1 FROM users d WHERE d.id = ? AND d.can_invite = 1 AND d.removed_at IS NULL AND d.roles = ?)";
const delegateBinds = (ctx: Ctx): unknown[] => [ctx.user!.id, rolesJson(ctx.user!.storedRoles)];

/** Whether a delegate caller changed since the request authenticated (DELEGATE_SQL no longer holds): one read, only after a guarded write changed nothing. */
export async function delegateChanged(ctx: Ctx): Promise<boolean> {
  if (!isDelegate(ctx)) return false;
  const row = await ctx.db.prepare(`SELECT ${DELEGATE_SQL} AS ok`).bind(...delegateBinds(ctx)).first<{ ok: number }>();
  return row?.ok !== 1;
}

/**
 * The SQL condition (to append to a WHERE, with its binds) that keeps a write to users in the caller's reach (alias `alias`,
 * default `users`). Empty for an admin's root key. A manager (and an admin on a child key) reaches the manager reach: not the
 * owner, and `{ "*": "manager" }` or reader, contributor, editor and visitor entries with at least one contributor or editor
 * (inManagerReach). A delegate reaches the users they invited, while still as they authenticated (DELEGATE_SQL). Anyone else
 * reaches nobody.
 */
export function reachSql(ctx: Ctx, alias = "users"): { sql: string; binds: unknown[] } {
  if (ctx.role === "admin" && !cappedAdmin(ctx)) return { sql: "", binds: [] };
  if (isDelegate(ctx)) return { sql: ` AND ${alias}.invited_by = ? AND ${DELEGATE_SQL}`, binds: [ctx.user!.id, ...delegateBinds(ctx)] };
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
 * A delegate acting on a user they did not invite (or one an admin made independent since). `null`: the caller named a key
 * by its id, not the user, so the refusal does not name whose key it is.
 */
export const notTheirs = (target: { name: string } | null) =>
  new FemtoError("forbidden", "You manage only the users you invited", {
    hint: target ? `Ask a manager or admin to change "${target.name}".` : "Ask a manager or admin to revoke this key.",
  });

/**
 * A manager acts only within the manager reach (inManagerReach), never on an admin, the owner, a submitter or a table of
 * readers only; an admin on a child key too (with its own text). A delegate acts only on the users they invited. No-op for an
 * admin's root key. Call it only after requirePeopleCaller (or requireManager).
 */
export function assertInReach(
  ctx: Ctx, target: { id: string; name: string; roles: RoleTable; invitedBy: string | null }, opts: { byKey?: boolean } = {},
): void {
  if (cappedAdmin(ctx)) {
    if (inManagerReach(target)) return;
    throw new FemtoError("forbidden", "A child key reaches only managers, editors and contributors", { hint: childHint });
  }
  if (ctx.role === "admin") return;
  if (!canManagePeople(ctx.role)) {
    if (isDelegate(ctx) && target.invitedBy === ctx.user!.id) return;
    throw notTheirs(opts.byKey ? null : target);
  }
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
      hint: "A table of readers only (a person who reads, such as an auditor, or a service such as a website's server) is invited and looked after only by an admin. Ask the site's administrator.",
    });
  }
}

/** How a refusal names a role: no role in a collection reads as visitor, the table's word for it. */
const shownRole = (role: Role): string => (role === "public" ? "visitor" : role);

/** The keys where a table is wider than the caller's, as a refusal names them: `payroll (reader; you are visitor)`. */
export const widerList = (wider: readonly Wider[]): string =>
  wider.map((w) => `${w.key} (${shownRole(w.invitee)}; you are ${shownRole(w.delegate)})`).join(", ");

/**
 * A manager gives only tables within the manager reach; an admin on a child key too. A delegate gives only reader,
 * contributor, editor and visitor entries with at least one contributor or editor, never wider than their own table
 * (widerKeys of the given table expanded over the restricted collections, against the delegate's effective table). No-op for
 * an admin's root key.
 */
export function assertGrantable(ctx: Ctx, table: RoleTable): void {
  if (isDelegate(ctx)) {
    const values = Object.values(table);
    if (!values.every((v) => v === "reader" || v === "contributor" || v === "editor" || v === "visitor")
      || !values.some((v) => v === "contributor" || v === "editor")) {
      throw new FemtoError("forbidden", "You can give only reader, contributor and editor, with at least one contributor or editor", {
        hint: "Ask a manager or admin for anything else.",
      });
    }
    const wider = widerKeys(expandTable(table, ctx.user!.restricted), ctx.user!.roles);
    if (wider.length === 0) return;
    throw new FemtoError("forbidden", "A user you invite gets no more than you have", {
      hint: `Wider than yours in: ${widerList(wider)}. Give a lower role there, or ask a manager or admin.`,
    });
  }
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

/**
 * A delegate never invites again a user who is now wider than they are (the delegate was narrowed after inviting them): the
 * invitation would hand out more than the delegate has (both tables expanded, as assertGrantable compares). No-op for anyone else.
 */
export function assertReinvitable(ctx: Ctx, user: { name: string; roles: RoleTable }): void {
  if (!isDelegate(ctx) || widerKeys(expandTable(user.roles, ctx.user!.restricted), ctx.user!.roles).length === 0) return;
  throw new FemtoError("forbidden", `"${user.name}" now has more than you have, so you cannot invite them again`, {
    hint: "Narrow their roles first (users update), or ask a manager or admin.",
  });
}

/**
 * `invitedBy` as given: absent, or null to make an invitee independent (true), which only an admin's root key does; any other
 * value is `validation_failed`.
 */
function checkedIndependence(ctx: Ctx, value: unknown): boolean {
  if (value === undefined) return false;
  if (value !== null) {
    throw invalid([{ path: "invitedBy", message: "invitedBy can only be cleared (null)", received: value }], "Invalid user",
      "A user's invitedBy is set only when a delegate invites them.");
  }
  if (cappedAdmin(ctx)) {
    throw new FemtoError("forbidden", "A child key cannot make an invitee independent", {
      hint: "Use your own admin key, not an app's: femtocms users update <name> --independent in a terminal, the HTTP API, or MCP with the key in a header.",
    });
  }
  if (ctx.role !== "admin") throw new FemtoError("forbidden", "Only an admin makes an invitee independent", { hint: "Ask an admin." });
  return true;
}

/** `canInvite` as given: absent or a boolean; only a manager or admin gives or takes it. */
function checkedCanInvite(ctx: Ctx, value: unknown): boolean | undefined {
  assertOptionalBoolean(value, "canInvite");
  if (value !== undefined && isDelegate(ctx)) throw new FemtoError("forbidden", "Only a manager or admin gives the invite permission");
  return value;
}

/** A user who will hold canInvite must be one who works somewhere: not a manager, an admin, a submitter or a table of readers only. */
function assertCanInviteKind(next: { roles: RoleTable; canInvite: boolean }): void {
  const problem = next.canInvite ? canInviteProblem(next.roles) : null;
  if (problem === null) return;
  throw invalid([{ path: "canInvite", message: problem }], "Invalid user",
    "Give canInvite to a user who works as a contributor or editor in some collection, or pass canInvite: false with the change (--no-can-invite).");
}

/** Delegation goes one level: a user a delegate invited never holds canInvite (until an admin makes them independent). */
async function assertNotInvitee(ctx: Ctx, next: { name: string; canInvite: boolean; invitedBy: string | null }): Promise<void> {
  if (!next.canInvite || next.invitedBy === null) return;
  const delegate = (await userNames(ctx, [next.invitedBy])).get(next.invitedBy) ?? next.invitedBy;
  throw new FemtoError("forbidden", `"${next.name}" was invited by ${delegate}, so they cannot invite others`, {
    hint: `Delegation goes one level only. An admin can make them independent first: femtocms users update ${cliArg(next.name)} --independent.`,
  });
}

/**
 * The caller itself: `roles` is the user's stored table, `keyRoles` the calling key's own table (only when it has one), and
 * `role` the strongest role of the effective table. Any key may ask; without one it is `unauthorized`.
 */
export function getMe(ctx: Ctx): Pick<CallerUser, "id" | "name" | "canInvite"> & { roles: RoleTable; keyRoles?: RoleTable; role: UserRole } {
  if (!ctx.user) throw authRequired();
  const { id, name, storedRoles, keyRoles, canInvite, role } = ctx.user;
  return { id, name, roles: storedRoles, ...(keyRoles !== null && { keyRoles }), canInvite, role };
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

/** Newest first, removed users included. Managers see everyone too; a delegate sees only the users they invited. */
export async function listUsers(ctx: Ctx): Promise<UserInfo[]> {
  requirePeopleCaller(ctx);
  const stmt = isDelegate(ctx)
    ? ctx.db.prepare("SELECT * FROM users WHERE invited_by = ? ORDER BY created_at DESC, rowid DESC").bind(ctx.user!.id)
    : ctx.db.prepare("SELECT * FROM users ORDER BY created_at DESC, rowid DESC");
  const { results } = await stmt.all<UserRow>();
  return results.map(toInfo);
}

/**
 * A new name creates the user with the given table and canInvite (default false). The name of a removed user revives it with
 * the given table and canInvite (`restored: true`; invitedBy stays); its old keys stay revoked. The name of an active user is a
 * conflict. A manager gives and reaches only tables within the manager reach (assertGrantable, assertInReach); a delegate
 * gives only tables within their own and restores only the users they invited, and a user a delegate adds is invited by them.
 * A delegate's write repeats that the delegate is unchanged (reachSql, DELEGATE_SQL).
 */
export async function addUser(
  ctx: Ctx, input: { name: unknown; roles: unknown; canInvite?: unknown },
): Promise<{ user: UserInfo; restored: boolean }> {
  requirePeopleCaller(ctx);
  const name = checkedName(input?.name);
  const roles = checkedRoles(input?.roles);
  const canInvite = checkedCanInvite(ctx, input?.canInvite) === true;
  const stored = rolesJson(roles);
  assertGrantable(ctx, roles);
  assertCanInviteKind({ roles, canInvite });
  const existing = await ctx.db.prepare("SELECT * FROM users WHERE name = ?").bind(name).first<UserRow>();
  if (existing) assertInReach(ctx, toInfo(existing));
  const activeConflict = (u: { name: string }) =>
    new FemtoError("conflict", `User "${u.name}" already exists`, {
      hint: `To change their roles, run users update ${cliArg(u.name)} --roles <table>. Names are unique in any case.`,
    });

  if (existing && existing.removed_at === null) throw activeConflict(existing);
  const added = { roles, ...(canInvite && { canInvite: true }) };
  if (existing) {
    await assertNotInvitee(ctx, { name: existing.name, canInvite, invitedBy: existing.invited_by });
    const reach = reachSql(ctx);
    const [res] = await ctx.db.batch([
      ctx.db
        .prepare(`UPDATE users SET removed_at = NULL, roles = ?, can_invite = ? WHERE id = ? AND removed_at IS NOT NULL${reach.sql}`)
        .bind(stored, canInvite ? 1 : 0, existing.id, ...reach.binds),
      ...logRows(ctx, [{ action: "user.add", targetType: "user", targetId: existing.id, label: existing.name, detail: { ...added, restored: true } }], {
        when: "changes() = 1",
      }),
    ]);
    if (res!.meta.changes === 0) {
      // A delegate changed meanwhile, or it was revived by a concurrent call, or its table changed out of a manager's reach.
      if (await delegateChanged(ctx)) throw changedMeanwhile(ctx.user!);
      const now = await findUser(ctx, existing.id);
      if (now && now.removedAt !== null) assertInReach(ctx, now);
      throw activeConflict(existing);
    }
    return { user: toInfo({ ...existing, roles: stored, can_invite: canInvite ? 1 : 0, removed_at: null }), restored: true };
  }

  const delegate = isDelegate(ctx);
  const row: UserRow = {
    id: newId("u"), name, roles: stored, can_invite: canInvite ? 1 : 0, invited_by: delegate ? ctx.user!.id : null,
    created_at: ctx.now().toISOString(), removed_at: null,
  };
  let inserted: number;
  try {
    const [res] = await ctx.db.batch([
      ctx.db
        .prepare(`INSERT INTO users (id, name, roles, can_invite, invited_by, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${delegate ? DELEGATE_SQL : "1"}`)
        .bind(row.id, row.name, row.roles, row.can_invite, row.invited_by, row.created_at, ...(delegate ? delegateBinds(ctx) : [])),
      ...logRows(ctx, [{ action: "user.add", targetType: "user", targetId: row.id, label: row.name, detail: added }], { when: "changes() = 1" }),
    ]);
    inserted = res!.meta.changes;
  } catch (e) {
    if (isUniqueViolation(e)) throw activeConflict(row); // added by a concurrent call
    throw e;
  }
  if (inserted === 0) throw changedMeanwhile(ctx.user!); // only a delegate's insert is guarded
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
 * Rename, replace the role table (`roles` replaces the whole table, never merges) and / or give or take canInvite of an active
 * user. The owner's table stays `{"*":"admin"}`; renaming it is fine. A manager gives and reaches only tables within the
 * manager reach, renaming included; a delegate only their invitees, within their own table, and never canInvite. canInvite
 * fits only a user who works somewhere and was not invited by a delegate, judged on the result (so a change to a manager table
 * must clear it in the same request). `invitedBy: null` makes an invitee independent (an admin's root key only; nothing
 * happens on a user without invitedBy). A table change names the user's active invitees now wider than them (`widerInvitees`,
 * sorted, present only when not empty) in the answer and the log, and changes none of them. A table changes to or from a submitter table only while the user has no active key: a submitter's key is
 * public and carries limits, so no key may silently become one or stop being one (a submitter's collections may change with
 * keys). The write repeats these guards in its WHERE (the table is still the text read), so a concurrent change cannot slip
 * past them.
 */
export async function updateUser(
  ctx: Ctx, ref: string, input: { name?: unknown; roles?: unknown; canInvite?: unknown; invitedBy?: unknown },
): Promise<{ user: UserInfo; widerInvitees?: string[] }> {
  requirePeopleCaller(ctx);
  const name = input?.name === undefined ? undefined : checkedName(input.name);
  const roles = input?.roles === undefined ? undefined : checkedRoles(input.roles);
  const canInvite = checkedCanInvite(ctx, input?.canInvite);
  const independent = checkedIndependence(ctx, input?.invitedBy);
  if (name === undefined && roles === undefined && canInvite === undefined && !independent) {
    throw new FemtoError("bad_request", "Nothing to change", { hint: "Pass at least one of name, roles, canInvite and invitedBy." });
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
  const next: UserInfo = {
    ...user, name: name ?? user.name, roles: roles ?? user.roles, canInvite: canInvite ?? user.canInvite,
    invitedBy: independent ? null : user.invitedBy,
  };
  assertCanInviteKind(next);
  await assertNotInvitee(ctx, next);
  const nextRoles = rolesJson(next.roles);
  const submitterChange = isSubmitter(user.roles) !== isSubmitter(next.roles);
  if (submitterChange && (await activeKeyCount(ctx, user.id)) > 0) throw keysFirst(user);
  // Only what differs is logged, and nothing when nothing does.
  const detail: Record<string, unknown> = {};
  if (next.name !== user.name) detail.name = { from: user.name, to: next.name };
  if (nextRoles !== rolesJson(user.roles)) detail.roles = { from: user.roles, to: next.roles };
  if (next.canInvite !== user.canInvite) detail.canInvite = { from: user.canInvite, to: next.canInvite };
  if (next.invitedBy !== user.invitedBy) detail.invitedBy = { from: user.invitedBy, to: null };
  // A new table: the active invitees it no longer covers (one read, only on a table change; the restricted names too, only when
  // there are invitees), both tables expanded over the restricted collections. None of them changes.
  let widerInvitees: string[] = [];
  if (nextRoles !== row.roles) {
    const { results } = await ctx.db
      .prepare("SELECT name, roles FROM users WHERE invited_by = ? AND removed_at IS NULL").bind(user.id).all<{ name: string; roles: string }>();
    if (results.length > 0) {
      const r = await restrictedNames(ctx);
      const bound = expandTable(next.roles, r);
      widerInvitees = results.filter((i) => widerKeys(expandTable(JSON.parse(i.roles) as RoleTable, r), bound).length > 0)
        .map((i) => i.name).sort();
    }
    if (widerInvitees.length) detail.widerInvitees = widerInvitees;
  }
  const logged: ActivityRow[] = Object.keys(detail).length > 0 ? [{ action: "user.update", targetType: "user", targetId: user.id, label: next.name, detail }] : [];
  // The guards the checks above relied on, repeated: the table, canInvite and invitedBy are still the ones read, and no key
  // appeared for a change to or from submitter.
  const guards = " AND roles = ? AND can_invite = ? AND invited_by IS ?" + (submitterChange ? " AND NOT EXISTS (SELECT 1 FROM keys WHERE user_id = users.id AND revoked_at IS NULL)" : "");
  const reach = reachSql(ctx);
  let changes: number;
  try {
    const [res] = await ctx.db.batch([
      ctx.db
        .prepare(`UPDATE users SET name = ?, roles = ?, can_invite = ?, invited_by = ? WHERE id = ?${guards}${reach.sql}`)
        .bind(next.name, nextRoles, next.canInvite ? 1 : 0, next.invitedBy, user.id, row.roles, row.can_invite, row.invited_by, ...reach.binds),
      ...logRows(ctx, logged, { when: "changes() = 1" }),
    ]);
    changes = res!.meta.changes;
  } catch (e) {
    if (isUniqueViolation(e)) throw nameTaken(next.name);
    throw e;
  }
  if (changes === 0) {
    // A delegate changed, or its table, canInvite or invitedBy changed (out of reach, maybe back), or a key appeared meanwhile.
    if (await delegateChanged(ctx)) throw changedMeanwhile(ctx.user!);
    const now = (await findUser(ctx, user.id))!;
    if (now.removedAt !== null) throw removedUser(now);
    assertInReach(ctx, now);
    if (submitterChange && (await activeKeyCount(ctx, user.id)) > 0) throw keysFirst(user);
    throw changedMeanwhile(now);
  }
  return { user: next, ...(widerInvitees.length > 0 && { widerInvitees }) };
}

/**
 * Sets removed_at and revokes every key of the user in one batch. Records and history keep the user. Idempotent.
 * A manager removes only users within the manager reach (themselves included); a delegate only the users they invited.
 */
export async function removeUser(ctx: Ctx, ref: string): Promise<UserInfo> {
  requirePeopleCaller(ctx);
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
    if (await delegateChanged(ctx)) throw changedMeanwhile(ctx.user!);
    assertInReach(ctx, after);
    throw changedMeanwhile(after);
  }
  return after;
}
