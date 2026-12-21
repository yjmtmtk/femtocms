// Who may open a file (0.37.0), as one SQL condition and no reads. A public file (collection NULL) opens for anyone. A file
// private to a live collection opens, for a key whose role there is reader or above (never a submitter's), when that role
// is editor or above, when the caller uploaded it, or when a live entry of that collection the caller reads holds it (its
// data mentions the id anywhere: a field, a list item, a Markdown link). Trashed entries and revisions hold nothing. `held`
// opens named ids private to one collection, whoever asks: a preview's, and the files of an entry already shown to the
// caller. Anyone else gets the answer of a missing file.
import type { Ctx } from "./context";
import type { MediaRow } from "./media";
import { collectionsSql, foundBy } from "./role-table";

export const NO_COLLECTION = (name: string) => `There is no collection "${name}"`;
export const PUBLIC_COLLECTION = (name: string) => `Collection "${name}" is public, so it cannot own private files`;
/** The hints of an upload that names its collection badly: a missing one or a wrong shape, and a public one. */
export const UPLOAD_HINT = "Send private=<collection>, the collection the file belongs to (such as private=applications). Without private the file is public.";
export const PUBLIC_UPLOAD_HINT = "Upload into a collection with public: false, or make this one private first (collections update).";

/** Why `name` cannot own private files (NO_COLLECTION for a missing or trashed one, PUBLIC_COLLECTION), or null. Scope is the caller's own check. */
export async function privateTargetProblem(ctx: Ctx, name: string): Promise<string | null> {
  const row = await ctx.db.prepare("SELECT public FROM collections WHERE name = ? AND deleted_at IS NULL").bind(name).first<{ public: number }>();
  const c = foundBy(ctx, name, row ? { public: row.public === 1 } : null); // a hidden one is missing, as an unknown name
  if (!c) return NO_COLLECTION(name);
  return c.public ? PUBLIC_COLLECTION(name) : null;
}

export interface OpenSql { sql: string; binds: unknown[] }

function aliasOf(alias: string | undefined): string {
  const a = alias ?? "m";
  if (!/^[a-z_][a-z0-9_]*$/i.test(a)) throw new Error(`Unsafe table alias: ${JSON.stringify(a)}`);
  return a;
}

/** `collections IN (...)` for live collections whose names meet every condition in `sets` (each from collectionsSql). */
function liveCollections(a: string, sets: { sql: string; binds: unknown[] }[]): OpenSql | null {
  if (sets.some((x) => x.sql === "0")) return null;
  const terms = sets.filter((x) => x.sql !== "1");
  return {
    sql: `${a}.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL${terms.map((x) => ` AND ${x.sql}`).join("")})`,
    binds: terms.flatMap((x) => x.binds),
  };
}

/** The complement of a collectionsSql condition, in the same shape. */
const notIn = (x: { sql: string; binds: unknown[] }) =>
  x.sql === "1" ? { sql: "0", binds: [] } : x.sql === "0" ? { sql: "1", binds: [] } : { sql: `NOT (${x.sql})`, binds: x.binds };

/** A live entry of the file's own collection that holds it (mentions its id) and meets `readable`. */
const heldBy = (a: string, readable: string) =>
  `EXISTS (SELECT 1 FROM entries e JOIN collections c ON c.id = e.collection_id WHERE c.name = ${a}.collection ` +
  `AND e.deleted_at IS NULL AND instr(e.data, ${a}.id) > 0 AND ${readable})`;

/**
 * The media rows (alias `alias`, default `m`) the caller may open. Never reads the database. The bands come from the
 * effective table: editor or above opens every file of the collection; a contributor its uploads and the files of published
 * entries and of its own drafts; a reader its uploads and the files of live published entries. `min: "editor"` (prune)
 * keeps only the editor band, so a downward entry (`payroll: reader`) keeps those files out of what it moves. `held`: ids
 * private to `held.collection` that open whoever asks.
 */
export function mediaOpenSql(
  ctx: Ctx, opts: { alias?: string; held?: { collection: string; ids: string[] }; min?: "reader" | "editor" } = {},
): OpenSql {
  const a = aliasOf(opts.alias);
  const parts = [`${a}.collection IS NULL`];
  const binds: unknown[] = [];
  const push = (term: OpenSql) => { parts.push(term.sql); binds.push(...term.binds); };
  if (ctx.role !== "public" && ctx.role !== "submitter") {
    const editor = collectionsSql(ctx, "editor", "name");
    const all = liveCollections(a, [editor]);
    if (all) push(all);
    if (opts.min !== "editor") {
      const contributor = collectionsSql(ctx, "contributor", "name");
      const me = ctx.user?.id ?? null;
      const own = liveCollections(a, [contributor, notIn(editor)]);
      if (own) {
        push({
          sql: `(${own.sql} AND (${a}.created_by = ? OR ${heldBy(a, "(e.status = 'published' OR e.created_by = ?)")}))`,
          binds: [...own.binds, me, me],
        });
      }
      const read = liveCollections(a, [collectionsSql(ctx, "reader", "name"), notIn(contributor)]);
      if (read) {
        const now = ctx.now().toISOString();
        const live = "e.status = 'published' AND e.published_at <= ? AND (e.unpublish_at IS NULL OR e.unpublish_at > ?)";
        push({ sql: `(${read.sql} AND (${a}.created_by = ? OR ${heldBy(a, live)}))`, binds: [...read.binds, me, now, now] });
      }
    }
  }
  if (opts.held) {
    parts.push(`(${a}.collection = ? AND ${a}.id IN (SELECT value FROM json_each(?)))`);
    binds.push(opts.held.collection, JSON.stringify(opts.held.ids));
  }
  return { sql: `(${parts.join(" OR ")})`, binds };
}

/** Public files and files private to `collection`: what an entry of `collection` may hold. */
export function mediaOfCollectionSql(collection: string, alias?: string): OpenSql {
  const a = aliasOf(alias);
  return { sql: `(${a}.collection IS NULL OR ${a}.collection = ?)`, binds: [collection] };
}

/** The media row `id` (live, or with `trashed` in the trash) when it exists and the caller may open it; else null. */
export async function findOpenMedia(ctx: Ctx, id: string, opts: { trashed?: boolean } = {}): Promise<MediaRow | null> {
  const open = mediaOpenSql(ctx);
  const trash = opts.trashed === true ? "IS NOT NULL" : "IS NULL";
  return ctx.db.prepare(`SELECT m.* FROM media m WHERE m.id = ? AND m.deleted_at ${trash} AND ${open.sql}`)
    .bind(id, ...open.binds).first<MediaRow>();
}

/** The ids among `ids` that exist (live or trashed) and that the caller may not open. One query; none for no ids. */
export async function hiddenMedia(ctx: Ctx, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const open = mediaOpenSql(ctx);
  const { results } = await ctx.db
    .prepare(`SELECT m.id FROM media m WHERE m.id IN (SELECT value FROM json_each(?)) AND NOT ${open.sql}`)
    .bind(JSON.stringify(ids), ...open.binds).all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}
