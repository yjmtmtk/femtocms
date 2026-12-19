// Who may open a file (0.28.0), as one SQL condition and no reads. A public file (collection NULL) opens for anyone. A file
// private to a collection opens for a key that reads that collection: any key but a submitter's, with the collection live
// and, for a scoped key, in its scope. No entry, upload or Markdown mention opens anything. A preview opens the named ids
// private to the collection it previews, whoever asks. Anyone else gets the answer of a missing file.
import type { Ctx } from "./context";
import type { MediaRow } from "./media";
import { scopeOf } from "./scope";

export interface OpenSql { sql: string; binds: unknown[] }

function aliasOf(alias: string | undefined): string {
  const a = alias ?? "m";
  if (!/^[a-z_][a-z0-9_]*$/i.test(a)) throw new Error(`Unsafe table alias: ${JSON.stringify(a)}`);
  return a;
}

/** The media rows (alias `alias`, default `m`) the caller may open. Never reads the database. */
export function mediaOpenSql(ctx: Ctx, opts: { alias?: string; preview?: { collection: string; ids: string[] } } = {}): OpenSql {
  const a = aliasOf(opts.alias);
  const parts = [`${a}.collection IS NULL`];
  const binds: unknown[] = [];
  if (ctx.role !== "public" && ctx.role !== "submitter") {
    const scope = scopeOf(ctx);
    parts.push(`${a}.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL${scope === null ? "" : " AND name IN (SELECT value FROM json_each(?))"})`);
    if (scope !== null) binds.push(JSON.stringify(scope));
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
