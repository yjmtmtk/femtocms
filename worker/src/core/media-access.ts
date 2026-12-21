// Who may open a file (0.28.0), as one SQL condition and no reads. A public file (collection NULL) opens for anyone. A file
// private to a collection opens for a key that reads that collection: any key but a submitter's, with the collection live
// and the key's role there reader or above (its role table). No entry, upload or Markdown mention opens anything. A preview opens the named ids
// private to the collection it previews, whoever asks. Anyone else gets the answer of a missing file.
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

/**
 * The media rows (alias `alias`, default `m`) the caller may open. Never reads the database. `min` (default reader) is the
 * role the caller needs in a file's collection: prune asks for editor, so a downward entry (`payroll: reader`) keeps those
 * files out of what it moves.
 */
export function mediaOpenSql(
  ctx: Ctx, opts: { alias?: string; preview?: { collection: string; ids: string[] }; min?: "reader" | "editor" } = {},
): OpenSql {
  const a = aliasOf(opts.alias);
  const parts = [`${a}.collection IS NULL`];
  const binds: unknown[] = [];
  if (ctx.role !== "public" && ctx.role !== "submitter") {
    const set = collectionsSql(ctx, opts.min ?? "reader", "name");
    if (set.sql !== "0") {
      parts.push(`${a}.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL${set.sql === "1" ? "" : ` AND ${set.sql}`})`);
      binds.push(...set.binds);
    }
  }
  if (opts.preview) {
    parts.push(`(${a}.collection = ? AND ${a}.id IN (SELECT value FROM json_each(?)))`);
    binds.push(opts.preview.collection, JSON.stringify(opts.preview.ids));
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
