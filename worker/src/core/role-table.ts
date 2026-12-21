// The one hub that answers "the caller's role in this collection" (0.36.0). A user has one role table (roles.ts): a role per
// collection plus "*" for every other collection. In a collection no entry gives a role (or an entry of `visitor`), the user
// reads what a visitor reads and every write is refused. A context without a user (internal: cron, preview, render) has its own
// role in every collection. Every read-visibility check asks readRoleIn, every write asks assertRoleIn before its role check,
// and every SQL filter by collection comes from collectionsAtLeast. A user's table here is the effective one (0.37.0): expanded
// at authentication so a "*" of reader, contributor or editor reaches no restricted collection the table does not name, and met
// with the calling key's own table. A restricted collection that neither table names stays hidden from the caller: its name
// answers as an unknown one, and no "Your roles" line names it.
import type { CallerUser, Ctx } from "./context";
import { FemtoError } from "./errors";
import type { Viewer } from "./query";
import type { Status } from "./types";
import { canPublish, describeRoles, expandTable, publicMediaRoleOf, roleOf, roleRank, type Role, type RoleTable } from "./roles";

/** The caller's role in `collection`: its table's entry, else `"*"`; "public" for no entry or `visitor`. Without a user, `ctx.role`. */
export function roleIn(ctx: Ctx, collection: string): Role {
  return ctx.user ? roleOf(ctx.user.roles, collection) : ctx.role;
}

/** The role the caller reads `collection` with: roleIn, with a submitter reading as "public" (a form's key reads nothing more than a visitor). */
export function readRoleIn(ctx: Ctx, collection: string): Role {
  const role = roleIn(ctx, collection);
  return role === "submitter" ? "public" : role;
}

/** Whose drafts the caller reads in `collection`: an editor or above (or an internal context of that role) all, a contributor its own, anyone else none. */
export function seesDraftsOf(ctx: Ctx, collection: string): "all" | "own" | "none" {
  const role = readRoleIn(ctx, collection);
  return canPublish(role) ? "all" : role === "contributor" ? "own" : "none";
}

/**
 * Whether a caller that sees the drafts `drafts` says reads an entry with these facts (the drafts rule of canRead and of
 * holderReadable). The same contributor rule (published, or created by the caller) is also written in SQL, four times:
 * visibleWhere (query.ts), mediaOpenSql's heldBy (media-access.ts), listTrash (trash.ts) and the activity band
 * (activity.ts). A change to the rule changes all five.
 */
export function readsDraftOf(drafts: "all" | "own" | "none", userId: string | undefined, row: { status: Status; createdBy: string | null }): boolean {
  return drafts === "all" || (drafts === "own" && (row.status === "published" || (row.createdBy !== null && row.createdBy === userId)));
}

/**
 * Whether the caller may be told of an entry in `collection` (live or trashed): an editor or above any, a contributor a
 * published one or its own draft, anyone else (a reader, a submitter) none. What a conflict or a refusal may name.
 */
export function holderReadable(ctx: Ctx, collection: string): (holder: { status: Status; createdBy: string | null }) => boolean {
  const drafts = seesDraftsOf(ctx, collection);
  return (holder) => readsDraftOf(drafts, ctx.user?.id, holder);
}

/** The caller as the reader of `collection`, for the list filters (visibleWhere). */
export function viewerIn(ctx: Ctx, collection: string): Viewer {
  return { role: readRoleIn(ctx, collection), userId: ctx.user?.id ?? null };
}

/** The caller's effective table without its hidden names: what a "Your roles" line describes. */
export function shownRoles(user: CallerUser): RoleTable {
  return Object.fromEntries(Object.entries(user.roles).filter(([k]) => !user.hidden.includes(k)));
}

/**
 * Whether `collection` answers the caller as an unknown name: it is hidden from the caller (CallerUser.hidden) and the
 * collection is known to be non-public or not live (a public collection's existence is public). `known` is the collection as
 * the caller's site read it (null: none live); without it the request's memo answers (settleHidden reads a hidden name into
 * it). A hidden name not known yet is not unknown: its write is refused as any collection without a role is.
 */
export function readsAsUnknown(ctx: Ctx, collection: string, known?: { public: boolean } | null): boolean {
  if (!ctx.user?.hidden.includes(collection)) return false;
  const c = known !== undefined ? known : ctx.memo?.byName.get(collection);
  return c === null || (c !== undefined && !c.public);
}

/**
 * The collection a lookup found for the caller (null: none): a hidden non-public one is none, as for an unknown name. Every
 * lookup a write or a staff read goes through passes its result here, so a hidden name runs the unknown name's flow.
 */
export function foundBy<C extends { public: boolean }>(ctx: Ctx, collection: string, c: C | null): C | null {
  return c && !c.public && ctx.user?.hidden.includes(collection) ? null : c;
}

/** The role a write in `collection` is judged by: roleIn, or for a name that reads as unknown, the role "*" gives every unknown name. */
export function writeRoleIn(ctx: Ctx, collection: string, known?: { public: boolean } | null): Role {
  return readsAsUnknown(ctx, collection, known) ? roleOf(ctx.user!.roles, "*") : roleIn(ctx, collection);
}

/**
 * A user's write where the table gives no role is `forbidden`, before anything is said about the collection (the name as sent).
 * The hint names the cause: the key's own table when the user's own (expanded) table reaches the collection; else the
 * caller's roles (shownRoles). A name that reads as unknown is judged by the role of "*" (writeRoleIn), as an unknown name
 * is: the checks that follow and the lookup (foundBy) answer as for one. Returns the role the write is judged by.
 */
export function assertRoleIn(ctx: Ctx, collection: string, known?: { public: boolean } | null): Role {
  const role = writeRoleIn(ctx, collection, known);
  if (!ctx.user || role !== "public") return role;
  const u = ctx.user, c = collection;
  const unknown = readsAsUnknown(ctx, c, known);
  const keyCaused = u.keyRoles !== null && roleOf(expandTable(u.storedRoles, u.restricted), unknown ? "*" : c) !== "public";
  throw new FemtoError("forbidden", `This key has no role in "${c}"`, {
    hint: keyCaused
      ? `This key's own table (${describeRoles(u.keyRoles!)}) gives no role in "${c}", though your roles do: use another key, or make a child key whose roles name "${c}".`
      : `Your roles: ${describeRoles(shownRoles(u))}. Ask a manager or admin to give you a role in "${c}".`,
  });
}

/**
 * The rows of every restricted collection, live or in the trash (the partial index collections_restricted): one predicate
 * for the authentication statement (keyStatement) and restrictedNames. A trashed one stays restricted, so the trash list,
 * its entries and the log stay closed to "*" while it is there, and it comes back hidden.
 */
export const RESTRICTED_FROM = "FROM collections WHERE restricted = 1";

/** The restricted collections (RESTRICTED_FROM), names sorted: a fresh read, for tables that are not the caller's (the caller's was expanded at authentication). */
export async function restrictedNames(ctx: Ctx): Promise<string[]> {
  const { results } = await ctx.db.prepare(`SELECT name ${RESTRICTED_FROM} ORDER BY name`).all<{ name: string }>();
  return results.map((r) => r.name);
}

/** The collections where the caller's role is at least `min`: every one but `except` (names sorted), or `only` those. */
export type CollectionSet = { all: true; except: string[] } | { all: false; only: string[] };

export function collectionsAtLeast(ctx: Ctx, min: "reader" | "contributor" | "editor"): CollectionSet {
  const floor = roleRank(min);
  if (!ctx.user) return roleRank(ctx.role) >= floor ? { all: true, except: [] } : { all: false, only: [] };
  const table = ctx.user.roles;
  const names = Object.keys(table).filter((k) => k !== "*").sort();
  const reaches = (name: string) => roleRank(roleOf(table, name)) >= floor;
  if (Object.hasOwn(table, "*") && reaches("*")) return { all: true, except: names.filter((n) => !reaches(n)) };
  return { all: false, only: names.filter(reaches) };
}

/** collectionsAtLeast as a SQL condition on `column` (a collection name): `1`, `0`, or an IN / NOT IN over one bound JSON list. */
export function collectionsSql(ctx: Ctx, min: "reader" | "contributor" | "editor", column: string): { sql: string; binds: unknown[] } {
  const set = collectionsAtLeast(ctx, min);
  if (set.all) {
    return set.except.length
      ? { sql: `${column} NOT IN (SELECT value FROM json_each(?))`, binds: [JSON.stringify(set.except)] }
      : { sql: "1", binds: [] };
  }
  return set.only.length ? { sql: `${column} IN (SELECT value FROM json_each(?))`, binds: [JSON.stringify(set.only)] } : { sql: "0", binds: [] };
}

/** The caller's rights on public media (files of no collection): editor, contributor or none (publicMediaRoleOf). Without a user, by `ctx.role`. */
export function publicMediaRole(ctx: Ctx): "editor" | "contributor" | null {
  if (ctx.user) return publicMediaRoleOf(ctx.user.roles);
  return canPublish(ctx.role) ? "editor" : null;
}
