// Who may open a private file (0.28.0): the one rule every path asks. A public file opens for anyone. A private one opens
// for unscoped staff (contributor, editor, manager, admin without a scope); never for visitors or submitters; for scoped
// staff and readers when they uploaded it, or when a live entry they read holds its id in an image or file field
// (Markdown mentions, revisions and trashed entries never count). Anyone else gets the answer of a missing file.
import { listCollections } from "./collections";
import type { Ctx } from "./context";
import { FIELD_NAME_RE } from "./ids";
import type { MediaRow } from "./media";
import { isStaff } from "./roles";
import { roleIn, scopeOf } from "./scope";
import type { FieldDef } from "./types";

/** `all`: opens every file; `none`: only public files; `check`: public files, its own uploads and what its entries hold. */
export type MediaReach = "all" | "check" | "none";

export function mediaReach(ctx: Ctx): MediaReach {
  if (isStaff(ctx.role)) return scopeOf(ctx) === null ? "all" : "check";
  return ctx.role === "public" || ctx.role === "submitter" ? "none" : "check";
}

/** A field name for a JSON path literal in SQL: it matches FIELD_NAME_RE (letters, digits, underscore), else it throws. */
function safeName(name: string): string {
  if (!FIELD_NAME_RE.test(name)) throw new Error(`Unsafe field name in a database path: ${JSON.stringify(name)}`);
  return name;
}

/** The tests of the image and file fields of `fields` against `id`, over the JSON object `json`. */
function fieldTests(fields: FieldDef[], json: string, id: string): string[] {
  return fields.filter((f) => f.type === "image" || f.type === "file").map((f) => {
    const path = `'$.${safeName(f.name)}'`;
    return f.multiple === true
      ? `EXISTS (SELECT 1 FROM json_each(${json}, ${path}) j WHERE j.value = ${id})`
      : `json_extract(${json}, ${path}) = ${id}`;
  });
}

/**
 * A boolean SQL expression over an entry `e`: one of its image or file field values (top level, `multiple`, or inside one
 * `list` level) is `id` (an SQL expression, such as `m.id`). Null when `fields` hold no image or file field.
 */
export function mediaFieldSql(fields: FieldDef[], id: string): string | null {
  const tests = fieldTests(fields, "e.data", id);
  for (const f of fields) {
    if (f.type !== "list" || !f.fields) continue;
    const inner = fieldTests(f.fields, "i.value", id);
    if (inner.length === 0) continue;
    const where = inner.length === 1 ? inner[0] : `(${inner.join(" OR ")})`;
    tests.push(`EXISTS (SELECT 1 FROM json_each(e.data, '$.${safeName(f.name)}') i WHERE ${where})`);
  }
  return tests.length === 0 ? null : tests.join(" OR ");
}

export interface OpenSql { sql: string; binds: unknown[] }

/**
 * A boolean SQL expression (never NULL) that holds for the media rows (`alias`, default `m`) the caller may open; `binds`
 * fill its placeholders in order. `grant`: ids that open too, whoever asks (the media of a previewed entry). `write`
 * changes only a submitter's answer: the media it may put into an entry are its own private uploads that no entry
 * (live or trashed) holds yet, and no others.
 */
export async function mediaOpenSql(ctx: Ctx, opts: { write?: boolean; grant?: string[]; alias?: string } = {}): Promise<OpenSql> {
  const a = opts.alias ?? "m";
  if (!/^[a-z_][a-z0-9_]*$/i.test(a)) throw new Error(`Unsafe table alias: ${JSON.stringify(a)}`);
  const me = ctx.user?.id ?? null;
  // The caller uploaded it. `IS` with a non-null value is false, not NULL, for an item nobody uploaded, so a `NOT (...)`
  // of the whole expression stays exact; a caller without a user owns nothing.
  const o: OpenSql = me === null ? { sql: "0", binds: [] } : { sql: `${a}.created_by IS ?`, binds: [me] };
  let open: OpenSql;
  const reach = mediaReach(ctx);
  if (reach === "all") {
    open = { sql: "1", binds: [] };
  } else if (reach === "none") {
    open = opts.write === true && ctx.role === "submitter"
      ? {
        sql: `(${a}.collection IS NOT NULL AND ${o.sql} AND NOT EXISTS (SELECT 1 FROM entries e WHERE instr(e.data, ${a}.id) > 0))`,
        binds: o.binds,
      }
      : { sql: `(${a}.collection IS NULL)`, binds: [] };
  } else {
    const binds: unknown[] = [...o.binds];
    let sql = `${a}.collection IS NULL OR ${o.sql}`;
    const held: string[] = [];
    const ids: string[] = [];
    for (const c of await listCollections(ctx)) {
      if (roleIn(ctx, c.name) === "public") continue;
      const test = mediaFieldSql(c.fields, `${a}.id`);
      if (test === null) continue;
      held.push(`(e.collection_id = ? AND (${test}))`);
      ids.push(c.id);
    }
    if (held.length > 0) {
      // Readers read published entries in their window only; staff any live one.
      let window = "";
      if (!isStaff(ctx.role)) {
        const now = ctx.now().toISOString();
        window = " AND e.status = 'published' AND e.published_at <= ? AND (e.unpublish_at IS NULL OR e.unpublish_at > ?)";
        binds.push(now, now);
      }
      sql += ` OR EXISTS (SELECT 1 FROM entries e WHERE e.deleted_at IS NULL AND instr(e.data, ${a}.id) > 0${window} AND (${held.join(" OR ")}))`;
      binds.push(...ids);
    }
    open = { sql: `(${sql})`, binds };
  }
  if (opts.grant) {
    open = { sql: `(${open.sql} OR ${a}.id IN (SELECT value FROM json_each(?)))`, binds: [...open.binds, JSON.stringify(opts.grant)] };
  }
  return open;
}

/** The media row `id` (live, or with `trashed` in the trash) when it exists and the caller may open it; else null. */
export async function findOpenMedia(ctx: Ctx, id: string, opts: { trashed?: boolean } = {}): Promise<MediaRow | null> {
  const open = await mediaOpenSql(ctx);
  const trash = opts.trashed === true ? "IS NOT NULL" : "IS NULL";
  return ctx.db.prepare(`SELECT m.* FROM media m WHERE m.id = ? AND m.deleted_at ${trash} AND ${open.sql}`)
    .bind(id, ...open.binds).first<MediaRow>();
}

/** The ids among `ids` that exist (live or trashed) and that the caller may not open. No query for reach `all`. */
export async function hiddenMedia(ctx: Ctx, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0 || mediaReach(ctx) === "all") return new Set();
  const open = await mediaOpenSql(ctx);
  const { results } = await ctx.db
    .prepare(`SELECT m.id FROM media m WHERE m.id IN (SELECT value FROM json_each(?)) AND NOT ${open.sql}`)
    .bind(JSON.stringify(ids), ...open.binds).all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}
