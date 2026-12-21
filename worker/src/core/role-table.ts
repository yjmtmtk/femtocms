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
import { canPublish, describeRoles, publicMediaRoleOf, roleOf, roleRank, type Role } from "./roles";

/** The caller's role in `collection`: its table's entry, else `"*"`; "public" for no entry or `visitor`. Without a user, `ctx.role`. */
export function roleIn(ctx: Ctx, collection: string): Role {
  return ctx.user ? roleOf(ctx.user.roles, collection) : ctx.role;
}

/** The role the caller reads `collection` with: roleIn, with a submitter reading as "public" (a form's key reads nothing more than a visitor). */
export function readRoleIn(ctx: Ctx, collection: string): Role {
  const role = roleIn(ctx, collection);
  return role === "submitter" ? "public" : role;
}

/**
 * A user's write where the table gives no role is `forbidden`, before anything is said about the collection (the name as sent).
 * Where only the restriction keeps the user's "*" out, the hint says so and names the change that lets them in.
 */
export function assertRoleIn(ctx: Ctx, collection: string): void {
  if (!ctx.user || roleIn(ctx, collection) !== "public") return;
  throw new FemtoError("forbidden", `This key has no role in "${collection}"`, {
    hint: ctx.user.implicit.includes(collection)
      ? `"${collection}" is restricted: "*" does not reach it. Ask a manager or admin to name it in your roles (users update ${cliArg(ctx.user.name)} --roles ...,${collection}=<role>).`
      : `Your roles: ${describeRoles(ctx.user.roles)}. Ask a manager or admin to give you a role in "${collection}".`,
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
