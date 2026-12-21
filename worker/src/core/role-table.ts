// The one hub that answers "the caller's role in this collection" (0.36.0). A user has one role table (roles.ts): a role per
// collection plus "*" for every other collection. In a collection no entry gives a role (or an entry of `visitor`), the user
// reads what a visitor reads and every write is refused. A context without a user (internal: cron, preview, render) has its own
// role in every collection. Every read-visibility check asks readRoleIn, every write asks assertRoleIn before its role check,
// and every SQL filter by collection comes from collectionsAtLeast. A user's table here is the effective one (0.37.0): expanded
// at authentication so a "*" of reader, contributor or editor reaches no restricted collection the table does not name, and met
// with the calling key's own table.
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { cliArg } from "./key-format";
import type { Viewer } from "./query";
import { canPublish, describeRoles, expandTable, publicMediaRoleOf, roleOf, roleRank, type Role } from "./roles";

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

/** The caller as the reader of `collection`, for the list filters (visibleWhere). */
export function viewerIn(ctx: Ctx, collection: string): Viewer {
  return { role: readRoleIn(ctx, collection), userId: ctx.user?.id ?? null };
}

/**
 * A user's write where the table gives no role is `forbidden`, before anything is said about the collection (the name as sent).
 * The hint names the cause: the key's own table when the user's own (expanded) table reaches the collection; else the
 * restriction when only it keeps the user's "*" out; else the caller's roles.
 */
export function assertRoleIn(ctx: Ctx, collection: string): void {
  if (!ctx.user || roleIn(ctx, collection) !== "public") return;
  const u = ctx.user, c = collection;
  const keyCaused = u.keyRoles !== null && roleOf(expandTable(u.storedRoles, u.restricted).table, c) !== "public";
  throw new FemtoError("forbidden", `This key has no role in "${c}"`, {
    hint: keyCaused
      ? `This key's own table (${describeRoles(u.keyRoles!)}) gives no role in "${c}", though your roles do: use another key, or make a child key whose roles name "${c}".`
      : u.implicit.includes(c)
        ? `"${c}" is restricted: "*" does not reach it. Ask a manager or admin to name it in your roles (users update ${cliArg(u.name)} --roles ...,${c}=<role>).`
        : `Your roles: ${describeRoles(u.roles)}. Ask a manager or admin to give you a role in "${c}".`,
  });
}

/** The live restricted collections, names sorted: a fresh read, for tables that are not the caller's (the caller's was expanded at authentication). */
export async function restrictedNames(ctx: Ctx): Promise<string[]> {
  const { results } = await ctx.db
    .prepare("SELECT name FROM collections WHERE restricted = 1 AND deleted_at IS NULL ORDER BY name").all<{ name: string }>();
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
