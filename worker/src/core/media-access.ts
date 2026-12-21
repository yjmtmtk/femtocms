// Who may open a file (0.37.0), as one SQL condition and no reads. A public file (collection NULL) opens for anyone. A file
// private to a live collection opens, for a key whose role there is reader or above (never a submitter's), when that role
// is editor or above, when the caller uploaded it, or when a live entry of that collection the caller reads holds it (its
// data mentions the id anywhere: a field, a list item, a Markdown link). Trashed entries and revisions hold nothing. `held`
// opens named ids private to one collection, whoever asks: a preview's, and the files of an entry already shown to the
// caller. Anyone else gets the answer of a missing file.
import type { Ctx } from "./context";
import { invalid, type Issue } from "./errors";
import type { MediaRow } from "./media";
import { collectionsSql, foundBy, roleIn } from "./role-table";
import { canPublish } from "./roles";
import type { Collection, FieldDef } from "./types";
import { validateData } from "./validate";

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

/** The one answer for a media id an entry may not hold or the writer may not add: it never tells which of these it is. */
export const MEDIA_NOT_FOUND = "media not found (missing, in the trash, private to another collection, or a file you may not open)";

/**
 * Every place text holds the media id format (m_ and 12 of [0-9a-z]), overlaps included: a zero-width match, so a longer
 * token cannot swallow the start of a real id. Ids are compared whole, so another id that shares the first characters is
 * never taken for this one; text that only contains an id (xm_…) counts, which can keep a file but never prunes one in
 * use. The one scan of prune, usage and the check of what a write adds.
 */
export const MEDIA_ID_IN_TEXT = /(?=(m_[0-9a-z]{12}))/g;

/** The media ids `text` mentions anywhere (MEDIA_ID_IN_TEXT). */
const idsIn = (text: string): Set<string> => new Set([...text.matchAll(MEDIA_ID_IN_TEXT)].map((m) => m[1]!));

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

/** The longest piece of an entry that the held list quotes and splits at once (characters); longer entries go in pieces. */
export const HELD_SPLIT_MAX = 200_000;
/** Where each piece starts: 13 characters before the last one ends, so an id (14 characters) lies whole in one piece. */
const HELD_STEP = HELD_SPLIT_MAX - 13;
/** Enough pieces for the longest value D1 stores (2,000,000 bytes, so at most as many characters). */
const HELD_PIECES = JSON.stringify(Array.from({ length: Math.ceil(2_000_000 / HELD_STEP) + 1 }, (_, i) => i));
/**
 * heldBy for many rows at once (`many`): the ids of the files private to a collection where the caller is a contributor or
 * a reader (not an editor) that a live entry there it reads holds, as one subquery that SQLite runs once per statement (it
 * names no outer row), not once per media row. Only the collections that hold a file the caller did not upload are read.
 * Each such entry is read once and split at every "m_" (its text, quoted as a JSON string, becomes a JSON array whose items
 * after the first start with "m_"), and the first 14 characters of each item are looked up as a media id. An id never
 * holds another "m_", so every place the text holds an id starts an item, as MEDIA_ID_IN_TEXT finds it. An entry longer
 * than HELD_SPLIT_MAX is split the same way in pieces of HELD_SPLIT_MAX characters that overlap by 13 (an id cut by a
 * piece's end lies whole in the next piece), so no quoted copy nears D1's 2 MB value limit, into the array of the ids of
 * its collection's files it holds. Rows: the files of the band, the collections and those entries once, and one per "m_"
 * in them (D1 counts each item of json_each as a row read), instead of the collection's entries for every media row a
 * page passes over.
 */
function heldOnce(ctx: Ctx, me: string | null, now: string): OpenSql | null {
  const reader = collectionsSql(ctx, "reader", "m3.collection");
  const editor = collectionsSql(ctx, "editor", "m3.collection");
  if (reader.sql === "0" || editor.sql === "1") return null;
  const band = [reader, notIn(editor)].filter((x) => x.sql !== "1");
  const contributor = collectionsSql(ctx, "contributor", "c.name");
  const live = "e.status = 'published' AND e.published_at <= ? AND (e.unpublish_at IS NULL OR e.unpublish_at > ?)";
  const readable = contributor.sql === "0"
    ? { sql: live, binds: [now, now] }
    : contributor.sql === "1"
      ? { sql: "(e.status = 'published' OR e.created_by = ?)", binds: [me] }
      : { sql: `CASE WHEN ${contributor.sql} THEN (e.status = 'published' OR e.created_by = ?) ELSE ${live} END`, binds: [...contributor.binds, me, now, now] };
  const split = (data: string) => `'[' || replace(json_quote(${data}), 'm_', '","m_') || ']'`;
  // An entry past HELD_SPLIT_MAX: the ids of its collection's files it holds, found piece by piece (each piece read only
  // when the ones before it did not reach the entry's end), as one JSON array.
  const pieces =
    `(SELECT json_group_array(DISTINCT m4.id) FROM json_each('${HELD_PIECES}') p CROSS JOIN json_each(${split(`substr(e.data, p.value * ${HELD_STEP} + 1, ${HELD_SPLIT_MAX})`)}) j4 ` +
    `CROSS JOIN media m4 WHERE p.value * ${HELD_STEP} + 13 < length(e.data) AND substr(j4.value, 1, 2) = 'm_' ` +
    "AND m4.id = substr(j4.value, 1, 14) AND m4.collection = c.name)";
  return {
    // CROSS JOIN keeps this order (collections, their entries, the items, the media id lookup): no other order reads each
    // entry once.
    sql: `(SELECT m2.id FROM collections c CROSS JOIN entries e ` +
      `CROSS JOIN json_each(CASE WHEN length(e.data) <= ${HELD_SPLIT_MAX} THEN ${split("e.data")} ELSE ${pieces} END) j CROSS JOIN media m2 ` +
      "WHERE m2.id = substr(j.value, 1, 14) AND c.deleted_at IS NULL AND c.name IN (SELECT m3.collection FROM media m3 WHERE m3.collection IS NOT NULL" +
      `${band.map((x) => ` AND ${x.sql}`).join("")} AND NOT ${uploadedBy("m3")}) ` +
      `AND e.collection_id = c.id AND e.deleted_at IS NULL AND ${readable.sql} AND instr(e.data, 'm_') > 0 ` +
      "AND substr(j.value, 1, 2) = 'm_' AND m2.collection = c.name)",
    binds: [...band.flatMap((x) => x.binds), me, ...readable.binds],
  };
}

/**
 * The file was uploaded by the bound user: false, never NULL, for a file of no uploader (a user-less upload, an import, a
 * row from before 0.11.0) or a caller without a user, so the whole condition stays true or false and `NOT` of it holds.
 */
const uploadedBy = (a: string) => `IFNULL(${a}.created_by = ?, 0)`;

/**
 * The media rows (alias `alias`, default `m`) the caller may open: a condition that is always true or false (never NULL),
 * so `NOT` of it is the files the caller may not open. Never reads the database. The bands come from the
 * effective table: editor or above opens every file of the collection; a contributor its uploads and the files of published
 * entries and of its own drafts; a reader its uploads and the files of live published entries. `min: "editor"` (prune)
 * keeps only the editor band, so a downward entry (`payroll: reader`) keeps those files out of what it moves. `held`: ids
 * private to `held.collection` that open whoever asks.
 */
export function mediaOpenSql(
  ctx: Ctx, opts: { alias?: string; held?: { collection: string; ids: string[] }; min?: "reader" | "editor"; many?: boolean } = {},
): OpenSql {
  const a = aliasOf(opts.alias);
  const parts = [`${a}.collection IS NULL`];
  const binds: unknown[] = [];
  const push = (term: OpenSql) => { parts.push(term.sql); binds.push(...term.binds); };
  // Before the bands: SQLite tries the terms in order, so a file an entry shown holds opens without heldBy's scan.
  if (opts.held) {
    push({ sql: `(${a}.collection = ? AND ${a}.id IN (SELECT value FROM json_each(?)))`, binds: [opts.held.collection, JSON.stringify(opts.held.ids)] });
  }
  if (ctx.role !== "public" && ctx.role !== "submitter") {
    const editor = collectionsSql(ctx, "editor", "name");
    const all = liveCollections(a, [editor]);
    if (all) push(all);
    if (opts.min !== "editor") {
      const contributor = collectionsSql(ctx, "contributor", "name");
      const me = ctx.user?.id ?? null;
      const now = ctx.now().toISOString();
      const live = "e.status = 'published' AND e.published_at <= ? AND (e.unpublish_at IS NULL OR e.unpublish_at > ?)";
      const once = opts.many ? heldOnce(ctx, me, now) : null;
      // `many`: one held list for both bands (heldOnce), else a scan of the file's collection per row (heldBy).
      const held = (readable: string, readableBinds: unknown[]): OpenSql =>
        once ? { sql: `${a}.id IN ${once.sql}`, binds: once.binds } : { sql: heldBy(a, readable), binds: readableBinds };
      const own = liveCollections(a, [contributor, notIn(editor)]);
      if (own) {
        const h = held("(e.status = 'published' OR e.created_by = ?)", [me]);
        push({ sql: `(${own.sql} AND (${uploadedBy(a)} OR ${h.sql}))`, binds: [...own.binds, me, ...h.binds] });
      }
      const read = liveCollections(a, [collectionsSql(ctx, "reader", "name"), notIn(contributor)]);
      if (read) {
        const h = held(live, [now, now]);
        push({ sql: `(${read.sql} AND (${uploadedBy(a)} OR ${h.sql}))`, binds: [...read.binds, me, ...h.binds] });
      }
    }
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

/**
 * The ids among `ids` that exist (live or trashed) and that the caller may not open. One query; none for no ids.
 * `collection`: only files private to it. `adding`: the caller's own uploads count as openable too, so a submitter may
 * add the files it uploaded.
 */
export async function hiddenMedia(ctx: Ctx, ids: string[], opts: { collection?: string; adding?: boolean } = {}): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const open = mediaOpenSql(ctx);
  const me = opts.adding ? ctx.user?.id ?? null : null;
  const scope = opts.collection !== undefined ? [opts.collection] : [];
  const { results } = await ctx.db
    .prepare(
      `SELECT m.id FROM media m WHERE m.id IN (SELECT value FROM json_each(?))${scope.length ? " AND m.collection = ?" : ""} ` +
        `AND NOT (${open.sql}${me !== null ? ` OR ${uploadedBy("m")}` : ""})`,
    )
    .bind(JSON.stringify(ids), ...scope, ...open.binds, ...(me !== null ? [me] : [])).all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

/** Every `default` of `fields` and of their list sub-fields. */
const defaultsOf = (fields: FieldDef[]): unknown[] =>
  fields.flatMap((f) => [...(f.default !== undefined ? [f.default] : []), ...defaultsOf(f.fields ?? [])]);

/** One entry's data before a write (null for a create) and after it. */
export interface AddedData { before: Record<string, unknown> | null; after: Record<string, unknown> }

/**
 * A write may add a file private to `c` only if the writer may open it (or uploaded it). The ids an item adds are those its
 * data after the write mentions anywhere (MEDIA_ID_IN_TEXT) that its data before did not and that no field default names
 * (an admin chose those). Nothing to check reads nothing: no added id, a public collection (it owns no private file), or
 * an editor or above in `c` (every file of `c` opens); else one query for all items. The issues of each item, as a
 * missing file's (MEDIA_NOT_FOUND): an id in an image or file field at the path refIssues gives a missing id there
 * (`data.files[1]`), an id in text (a Markdown link) at its top-level field.
 */
export async function addedMediaIssues(ctx: Ctx, c: Collection, items: AddedData[]): Promise<Issue[][]> {
  const none = items.map((): Issue[] => []);
  if (c.public || canPublish(roleIn(ctx, c.name))) return none;
  const exempt = idsIn(JSON.stringify(defaultsOf(c.fields)));
  const added = items.map((it) => {
    const before = it.before ? idsIn(JSON.stringify(it.before)) : new Set<string>();
    return [...idsIn(JSON.stringify(it.after))].filter((id) => !before.has(id) && !exempt.has(id));
  });
  const ids = [...new Set(added.flat())];
  if (ids.length === 0) return none;
  const hidden = await hiddenMedia(ctx, ids, { collection: c.name, adding: true });
  if (hidden.size === 0) return none;
  return items.map((it, i) => {
    const shut = added[i]!.filter((id) => hidden.has(id));
    if (shut.length === 0) return [];
    // Where the fields hold each id (the data is valid: this only finds the paths).
    const refs = validateData(c.fields, it.after, { enforceRequired: false, ignoreUnknown: true, applyDefaults: false }).refs.paths.media;
    const issue = (path: string, id: string): Issue =>
      ({ path, message: MEDIA_NOT_FOUND, expected: "a public media id, or one private to this collection", received: id });
    return shut.flatMap((id) => {
      const at = refs[id] ?? [];
      const inField = (field: string) => at.some((p) => p === `data.${field}` || p.startsWith(`data.${field}[`) || p.startsWith(`data.${field}.`));
      const text = Object.entries(it.after)
        .filter(([field, value]) => !inField(field) && JSON.stringify(value).includes(id)).map(([field]) => `data.${field}`);
      return [...at, ...text].map((path) => issue(path, id));
    });
  });
}

/** addedMediaIssues for writes that fail as one: every issue under its item's `path` prefix ("" for a single write), thrown as `validation_failed`. */
export async function assertAddableMedia(ctx: Ctx, c: Collection, items: (AddedData & { path: string })[]): Promise<void> {
  const issues = (await addedMediaIssues(ctx, c, items)).flatMap((list, i) => list.map((x) => ({ ...x, path: `${items[i]!.path}${x.path}` })));
  if (issues.length) throw invalid(issues);
}
