import { assertCanTrash, assertStaff, canChangeMediaOf, limitedMediaWho } from "./access";
import { ENTRY_TITLE_SQL, logSelect, mediaLabelSql } from "./activity";
import { balanceAssertion, balanceRefusal, isBalanceFailure, ledgerOf, ledgerReadable, lineOf, restoreRefusal, type LineMove } from "./balance";
import {
  collectionChangedWhileSaving, definitionGuard, definitionGuardOf, forgetCollections, getCollectionRow, isDefinitionChanged,
} from "./collections";
import { requireManager, requireAdmin } from "./access";
import type { Ctx } from "./context";
import { changedWhileSaving } from "./entries";
import { entryNotFound, FemtoError, invalid } from "./errors";
import { MEDIA_ID_RE } from "./ids";
import { r2Key } from "./media";
import { hiddenMedia, mediaOpenSql } from "./media-access";
import { PRUNE_MIN_AGE_MS } from "./media-usage";
import { dropSessions } from "./media-upload";
import { entryTitle } from "./revisions";
import { canPublish } from "./roles";
import { assertInScope, inScope, scopeOf } from "./scope";
import { syncIndexes } from "./sync-indexes";
import type { FieldDef, Status } from "./types";
import { bumpPublicSeq } from "./webhook";

export interface TrashItem {
  type: "entry" | "media" | "collection";
  id: string;
  title: string;
  collection?: string;
  deletedAt: string;
}

const R2_DELETE_BATCH = 1000;

interface EntryTrashRow {
  id: string; slug: string | null; data: string; deleted_at: string | null; trashed_with: string | null;
  status: Status; created_by: string | null;
  collection_id: string; cname: string; ckind: string; cpublic: number; cfields: string; c_deleted: string | null;
}

const entryItem = (r: EntryTrashRow): TrashItem => ({
  type: "entry", id: r.id, collection: r.cname, deletedAt: r.deleted_at ?? "",
  title: entryTitle(JSON.parse(r.data) as Record<string, unknown>, r.slug, r.id),
});

const ENTRY_SELECT =
  "SELECT e.id, e.slug, e.data, e.deleted_at, e.trashed_with, e.status, e.created_by, e.collection_id, " +
  "c.name AS cname, c.kind AS ckind, c.public AS cpublic, c.fields AS cfields, c.deleted_at AS c_deleted " +
  "FROM entries e JOIN collections c ON c.id = e.collection_id";

/** One log row for entry `?` (bound) as it is now, only when the write right before it changed one row. */
const ENTRY_LOGGED = (action: "entry.trash" | "entry.restore") =>
  `SELECT '${action}', 'entry', e.id, c.name, ${ENTRY_TITLE_SQL}, NULL FROM entries e JOIN collections c ON c.id = e.collection_id ` +
  "WHERE e.id = ? AND changes() = 1";

/** A media item's log label (`FROM media`): its id when private, else its filename. */
const MEDIA_LABEL = mediaLabelSql("media");

/**
 * Log rows for the media of the JSON id list `?` that the move right before it trashed at `?` (this move's time; a
 * refused move changed nothing).
 */
export const mediaTrashLogged = (detail: string) =>
  `SELECT 'media.trash', 'media', id, collection, ${MEDIA_LABEL}, ${detail} FROM media ` +
  "WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at = ? AND changes() > 0";

const notInTrash = (id: string) =>
  new FemtoError("not_found", `"${id}" not found in the trash`, { hint: "Call list_trash to see what is in the trash." });

export async function trashEntry(ctx: Ctx, collection: string, idOrSlug: string): Promise<void> {
  assertInScope(ctx, collection);
  assertStaff(ctx);
  const c = await getCollectionRow(ctx, collection);
  const row = await ctx.db
    .prepare("SELECT id, status, created_by, data FROM entries WHERE collection_id = ? AND deleted_at IS NULL AND (id = ? OR slug = ?)")
    .bind(c.id, idOrSlug, idOrSlug).first<{ id: string; status: Status; created_by: string | null; data: string }>();
  if (!row) {
    throw entryNotFound(collection, idOrSlug);
  }
  assertCanTrash(ctx, { status: row.status, createdBy: row.created_by }, c.name);
  // Guarded on the status the check used and on the data the balance check reads (see saveRow in entries.ts): a write that
  // moved the line to another group or changed its amount meanwhile would leave the new group unchecked, so it must lose.
  // Trash moves no updated_at: public_seq tells the webhook.
  const l = ledgerOf(c.fields);
  const before = l && lineOf(l, JSON.parse(row.data) as Record<string, unknown>);
  const moves: LineMove[] = l ? [{ before, after: null }] : [];
  let results: D1Result[];
  try {
    // A ledger line leaving takes its amount out of its group: the batch ends with the balance assertion.
    results = await ctx.db.batch([
      ctx.db.prepare("UPDATE entries SET deleted_at = ? WHERE id = ? AND status = ? AND data = ? AND deleted_at IS NULL")
        .bind(ctx.now().toISOString(), row.id, row.status, row.data),
      ...logSelect(ctx, ENTRY_LOGGED("entry.trash"), [row.id]),
      bumpPublicSeq(ctx.db),
      ...(l && before ? [balanceAssertion(ctx.db, c.id, l, [before.group])] : []),
      definitionGuardOf(ctx.db, c),
    ]);
  } catch (e) {
    if (isDefinitionChanged(e)) throw collectionChangedWhileSaving(c.name);
    if (l && isBalanceFailure(e)) throw await balanceRefusal(ctx, c, l, moves, ledgerReadable(ctx, c));
    throw e;
  }
  if (results[0]!.meta.changes === 0) throw changedWhileSaving();
}

/**
 * The most ids one `media delete` takes. Each id adds one instr that runs on every live entry, so the check's time
 * grows with ids x entries. `media prune` is the way to clear unused files in bulk.
 */
export const MAX_MEDIA_DELETE = 100;
/** The most entries named for each media in use. */
const USES_SHOWN = 5;

function mediaIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_MEDIA_DELETE) {
    throw invalid([{
      path: "ids", message: `ids must be an array of 1 to ${MAX_MEDIA_DELETE} media ids`, expected: "string[]",
      received: Array.isArray(ids) ? `${ids.length} ids` : ids,
    }], undefined, `Send at most ${MAX_MEDIA_DELETE} ids per request; to clear unused files in bulk, use media prune (MCP prune_media).`);
  }
  const bad = ids.findIndex((id) => typeof id !== "string");
  if (bad >= 0) throw invalid([{ path: `ids[${bad}]`, message: "Each id must be a string", expected: "string", received: ids[bad] }]);
  return ids as string[];
}

/**
 * SQL that is true when the entry `e` mentions one of these media ids anywhere in its stored data: a field, a list
 * item, a Markdown link. Media ids have a fixed length (m_ and 12 characters), so one id is never part of another.
 * The ids are inlined, so each must match MEDIA_ID_RE (it throws otherwise). One instr per id keeps entries read once:
 * D1 bills every row a json_each visits, so json_each joined with entries read entries x ids rows. The ORs nest as a
 * balanced tree because workerd's SQLite refuses an expression deeper than 100, which a flat chain of 100 ids is.
 */
export function mentionsAnyMedia(ids: string[], column = "e.data"): string {
  const tree = (part: string[]): string => {
    if (part.length === 1) return `instr(${column}, '${part[0]}') > 0`;
    const half = Math.ceil(part.length / 2);
    return `(${tree(part.slice(0, half))} OR ${tree(part.slice(half))})`;
  };
  const bad = ids.find((id) => !MEDIA_ID_RE.test(id));
  if (bad !== undefined || ids.length === 0) throw new Error(`Not a list of media ids: ${JSON.stringify(bad ?? ids)}`);
  return ids.length === 1 ? `(${tree(ids)})` : tree(ids);
}

/**
 * The live entries of live collections that mention one of the ids. Revisions and trashed entries do not count, unlike
 * prune: the question is whether a page breaks.
 */
const inUseFrom = (ids: string[]) =>
  "FROM entries e JOIN collections c ON c.id = e.collection_id " +
  `WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL AND ${mentionsAnyMedia(ids)}`;

/** The hint of a media refusal: an editor with a scope is told to ask one without. */
const askEditor = (ctx: Ctx): string =>
  `Leave them, or ask an editor, manager or admin${ctx.role === "contributor" ? "" : " without a scope"} to do this.`;

/** Of these media ids, those that exist (live or trashed) and were not uploaded by the caller: no uploader is nobody's. */
async function notOwn(ctx: Ctx, ids: string[]): Promise<string[]> {
  const { results } = await ctx.db
    .prepare("SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND (created_by IS NULL OR created_by IS NOT ?)")
    .bind(JSON.stringify(ids), ctx.user?.id ?? null).all<{ id: string }>();
  const found = new Set(results.map((r) => r.id));
  return ids.filter((id) => found.has(id));
}

/**
 * Of these media ids, those the caller has no editor's rights on (canChangeMediaOf): every id for a contributor, none for
 * unscoped staff who publish (no read), and for a scoped editor the existing public files and files private outside its
 * scope. In the order given.
 */
async function limitedMedia(ctx: Ctx, ids: string[]): Promise<string[]> {
  if (!canPublish(ctx.role)) return ids;
  if (ids.length === 0 || canChangeMediaOf(ctx, null)) return [];
  const { results } = await ctx.db.prepare("SELECT id, collection FROM media WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ id: string; collection: string | null }>();
  const limited = new Set(results.filter((r) => !canChangeMediaOf(ctx, r.collection)).map((r) => r.id));
  return ids.filter((id) => limited.has(id));
}

/**
 * Moves media to the trash, all or nothing. Each item is judged on its own rights (canChangeMediaOf): with an editor's
 * rights any item moves, and with `force` one entries use too. Without them (a contributor; a scoped editor on public
 * media) only an item the caller uploaded that no entry uses moves (what no page shows), and never with `force`. Without
 * `force`, media an entry uses stays and the error names the entries; ids that are unknown, already in the trash or not
 * media ids are not_found.
 */
export async function trashMediaMany(ctx: Ctx, ids: unknown, opts: { force?: boolean } = {}): Promise<{ trashed: string[] }> {
  assertStaff(ctx);
  const given = mediaIds(ids);
  const force = opts.force === true;
  // A file the caller may not open is a missing id: it joins the not-found list, and notOwn never names it.
  const hidden = await hiddenMedia(ctx, [...new Set(given)].filter((id) => MEDIA_ID_RE.test(id)));
  const limited = await limitedMedia(ctx, [...new Set(given)].filter((id) => MEDIA_ID_RE.test(id) && !hidden.has(id)));
  if (limited.length) {
    if (force) throw new FemtoError("forbidden", `${limitedMediaWho(ctx)} cannot move media that entries use (force)`, { hint: askEditor(ctx) });
    const others = await notOwn(ctx, limited);
    if (others.length) {
      throw new FemtoError("forbidden", `${limitedMediaWho(ctx)} can move only media it uploaded (not ${others.join(", ")}); nothing was moved`, { hint: askEditor(ctx) });
    }
  }
  return moveMedia(ctx, given, force, new Set(limited), hidden);
}

/**
 * `media delete` as the API and MCP take it: `permanent` deletes the caller's own unused media for good, otherwise the
 * media goes to the trash. `permanent` with `force` is refused: what is deleted for good must be unused.
 */
export async function deleteMedia(
  ctx: Ctx, ids: unknown, opts: { force?: boolean; permanent?: boolean } = {},
): Promise<{ trashed: string[] } | { deleted: string[] }> {
  if (opts.permanent === true && opts.force === true) {
    throw invalid([{
      path: "permanent", message: "permanent cannot be combined with force: only media nothing uses is deleted for good",
      expected: "permanent or force, not both", received: true,
    }]);
  }
  return opts.permanent === true ? deleteMediaForGood(ctx, ids) : trashMediaMany(ctx, ids, { force: opts.force });
}

/**
 * SQL true when no entry (live or trashed, of any collection), no kept revision and no collection definition (a field's
 * default) mentions one of these ids.
 */
const mentionedNowhere = (ids: string[]) =>
  `NOT EXISTS (SELECT 1 FROM entries e WHERE ${mentionsAnyMedia(ids)}) ` +
  `AND NOT EXISTS (SELECT 1 FROM entry_revisions r WHERE ${mentionsAnyMedia(ids, "r.data")}) ` +
  `AND NOT EXISTS (SELECT 1 FROM collections c WHERE ${mentionsAnyMedia(ids, "c.fields")})`;

/**
 * Deletes media for good, skipping the trash: only the media's uploader may, for any role, and only while no entry
 * (live or in the trash), kept revision or field default mentions it, so nothing can need it back. All or nothing.
 *
 * Three steps, so a failure never leaves files that no row points at:
 * 1. One guarded UPDATE moves the items to the trash (their URLs answer 404 from then on). It is the only scan for
 *    mentions; why it refused is read afterwards, only when it did.
 * 2. The files in R2 are deleted (a trashed item gets no new version, so the keys read now are complete).
 * 3. A guarded batch deletes the rows and logs media.delete with no label (the file name is not kept). The files of
 *    the version rows it removes that step 2 did not know are deleted after it.
 * If step 2 or 3 fails, the items stay in the trash: deleting them for good again, or emptying the trash, finishes.
 */
export async function deleteMediaForGood(ctx: Ctx, ids: unknown): Promise<{ deleted: string[] }> {
  assertStaff(ctx);
  const given = mediaIds(ids);
  const unique = [...new Set(given)];
  const wellFormed = unique.filter((id) => MEDIA_ID_RE.test(id));
  const json = JSON.stringify(wellFormed);
  const { results: rows } = wellFormed.length
    ? await ctx.db.prepare("SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?))").bind(json).all<{ id: string }>()
    : { results: [] as { id: string }[] };
  // A file the caller may not open is a missing id, before the ownership check can tell the two apart.
  const hidden = await hiddenMedia(ctx, rows.map((r) => r.id));
  const found = new Set(rows.map((r) => r.id).filter((id) => !hidden.has(id)));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length) {
    throw new FemtoError("not_found", `Media not found: ${missing.join(", ")}`, { hint: "Call list_media or list_trash to see the media; nothing was deleted." });
  }
  const others = await notOwn(ctx, unique);
  if (others.length) {
    throw new FemtoError("forbidden", `Only the person who uploaded media can delete it for good (not yours: ${others.join(", ")}); nothing was deleted`, {
      hint: (await limitedMedia(ctx, others)).length === 0
        ? "To remove someone else's media, move it to the trash (delete without permanent); a manager or admin empties the trash."
        : "That media is not yours to remove: ask an editor, manager or admin to move it to the trash.",
    });
  }
  const me = ctx.user!.id;
  const own = (extra: string) =>
    `(SELECT COUNT(*) FROM media WHERE id IN (SELECT value FROM json_each(?)) AND created_by = ?${extra}) = ${unique.length}`;

  // 1. Into the trash, guarded: all of them the caller's, and mentioned nowhere.
  const trashed = await ctx.db
    .prepare(`UPDATE media SET deleted_at = COALESCE(deleted_at, ?), link_seq = link_seq + 1 WHERE id IN (SELECT value FROM json_each(?)) AND ${own("")} AND ${mentionedNowhere(unique)}`)
    .bind(ctx.now().toISOString(), json, json, me).run();
  if (trashed.meta.changes !== unique.length) {
    const uses = await mentionsOf(ctx, unique);
    if (!uses.size) throw changedWhileSaving();
    const used = unique.filter((id) => uses.has(id));
    throw new FemtoError("conflict",
      `${used.length} of ${unique.length} media ${used.length === 1 ? "is" : "are"} still mentioned by an entry, a trashed entry, a revision or a field default, so nothing was deleted`, {
        issues: used.flatMap((id) => uses.get(id)!.map((name) => ({ path: `ids[${given.indexOf(id)}]`, message: `mentioned by ${name}`, received: id }))),
        hint: "Remove them from those entries first, and ask an admin to change a field default that names them; a trashed entry goes when a manager or admin empties the trash, and a revision when its entry is deleted for good.",
      });
  }

  // 2. The files.
  const keys = await mediaObjectKeys(ctx, unique);
  const { results: sessions } = await ctx.db
    .prepare("SELECT id, r2_key, r2_upload_id FROM media_uploads WHERE media_id IN (SELECT value FROM json_each(?))")
    .bind(json).all<{ id: string; r2_key: string; r2_upload_id: string }>();
  await deleteObjects(ctx, keys);

  // 3. The rows, guarded: still the caller's and still in the trash.
  const guard = own(" AND deleted_at IS NOT NULL");
  const results = await ctx.db.batch([
    // The file's collection is read here, before the DELETE below in this batch.
    ...logSelect(ctx, `SELECT 'media.delete', 'media', j.value, (SELECT m.collection FROM media m WHERE m.id = j.value), NULL, NULL FROM json_each(?) j WHERE ${guard}`, [json, json, me]),
    ctx.db.prepare(`DELETE FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?)) AND ${guard} RETURNING r2_key`).bind(json, json, me),
    ctx.db.prepare(`DELETE FROM media WHERE id IN (SELECT value FROM json_each(?)) AND ${guard} RETURNING id`).bind(json, json, me),
  ]);
  if (results[results.length - 1]!.results.length !== unique.length) throw changedWhileSaving();
  const known = new Set(keys);
  const late = (results[results.length - 2]!.results as { r2_key: string }[]).map((r) => r.r2_key).filter((k) => !known.has(k));
  await deleteObjects(ctx, [...new Set(late)]);
  await dropSessions(ctx, sessions);
  return { deleted: unique };
}

/** Form uploads the sweep takes per run. */
export const SWEEP_BATCH = 20;

/**
 * SQL true for media a form uploaded and that is still private (alias `a`): `form_upload` is set at upload by a submitter
 * key (submitterUpload) and never changes, so the uploader's role today does not matter; `collection IS NOT NULL` drops a file
 * made public, which is ordinary media from then on. Prune never lists these and usage counts the unused ones
 * apart: sweepOrphanUploads owns them.
 */
export const FORM_UPLOAD_SQL = (a: string): string => `${a}.form_upload = 1 AND ${a}.collection IS NOT NULL`;

const SWEEP_CURSOR_KEY = "sweep_cursor";

/** The saved cursor, or null for none: a value that is not `{ "at": text, "id": text }` is no cursor (the walk starts from the oldest). */
function parseSweepCursor(value: string | undefined): { at: string; id: string } | null {
  if (value === undefined) return null;
  try {
    const v = JSON.parse(value) as { at?: unknown; id?: unknown } | null;
    return v !== null && typeof v === "object" && typeof v.at === "string" && typeof v.id === "string" ? { at: v.at, id: v.id } : null;
  } catch {
    return null;
  }
}

/**
 * Deletes for good the form uploads (live, uploaded through a form by a submitter key, and still private) older than PRUNE_MIN_AGE_MS that nothing mentions (an
 * entry live or in the trash, a kept revision, a field default). No role check: it is internal, run after a submitter
 * upload and on `media prune --apply`. Returns the ids deleted.
 *
 * A run examines SWEEP_BATCH candidates, oldest first, walking on from where the last run stopped: the settings row
 * `sweep_cursor` holds the (created_at, id) of the last candidate examined, used or not, so the many files that entries
 * use (they stay form uploads for good) never crowd out an orphan that came after them. When nothing is left after the
 * cursor the run starts again from the oldest (one wrap per run), so a file whose entry was deleted since is swept on
 * the next lap.
 *
 * The same three steps as deleteMediaForGood. One guarded UPDATE moves the unused candidates to the trash only while
 * nothing mentions any of them: if a use appeared since they were read, it changes fewer rows and the run stops,
 * deleting nothing and leaving the cursor where it was (the next run reads the same candidates again, now without the one
 * that was just used). On success the cursor moves in the same batch as the UPDATE. Then the objects, then the version
 * and media rows.
 */
export async function sweepOrphanUploads(ctx: Ctx): Promise<string[]> {
  const at = new Date(ctx.now().getTime() - PRUNE_MIN_AGE_MS).toISOString();
  const saved = await ctx.db.prepare("SELECT value FROM settings WHERE key = ?").bind(SWEEP_CURSOR_KEY).first<{ value: string }>();
  const cursor = parseSweepCursor(saved?.value);
  const candidates = (from: { at: string; id: string } | null) =>
    ctx.db
      .prepare(
        `SELECT m.id, m.created_at FROM media m WHERE m.deleted_at IS NULL AND ${FORM_UPLOAD_SQL("m")} AND m.created_at <= ?` +
          `${from ? " AND (m.created_at, m.id) > (?, ?)" : ""} ORDER BY m.created_at, m.id LIMIT ?`,
      )
      .bind(...(from ? [at, from.at, from.id] : [at]), SWEEP_BATCH).all<{ id: string; created_at: string }>();
  let { results } = await candidates(cursor);
  if (!results.length && cursor) results = (await candidates(null)).results; // the lap is done: start again
  const setCursor = (rest: string) =>
    ctx.db.prepare(`INSERT INTO settings (key, value) ${rest} ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
  if (!results.length) {
    if (saved) await ctx.db.prepare("DELETE FROM settings WHERE key = ?").bind(SWEEP_CURSOR_KEY).run();
    return [];
  }
  const last = results[results.length - 1]!;
  const next = JSON.stringify({ at: last.created_at, id: last.id });
  const uses = await mentionsOf(ctx, results.map((r) => r.id));
  const ids = results.map((r) => r.id).filter((id) => !uses.has(id));
  if (!ids.length) {
    await setCursor("VALUES (?, ?)").bind(SWEEP_CURSOR_KEY, next).run();
    return [];
  }
  const json = JSON.stringify(ids);
  const form = FORM_UPLOAD_SQL("media");
  const [moved] = await ctx.db.batch([
    ctx.db.prepare(
      `UPDATE media SET deleted_at = ?, link_seq = link_seq + 1 WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL AND ${form} AND created_at <= ? AND ${mentionedNowhere(ids)}`,
    ).bind(ctx.now().toISOString(), json, at),
    // Only when every one of them moved: changes() is the UPDATE's.
    setCursor("SELECT ?, ? WHERE changes() = ?").bind(SWEEP_CURSOR_KEY, next, ids.length),
  ]);
  if (moved!.meta.changes !== ids.length) return [];

  const keys = await mediaObjectKeys(ctx, ids);
  await deleteObjects(ctx, keys);
  const guard = `id IN (SELECT value FROM json_each(?)) AND deleted_at IS NOT NULL AND ${form}`;
  const [versions, rows] = await ctx.db.batch([
    ctx.db.prepare(`DELETE FROM media_versions WHERE media_id IN (SELECT id FROM media WHERE ${guard}) RETURNING r2_key`).bind(json),
    ctx.db.prepare(`DELETE FROM media WHERE ${guard} RETURNING id`).bind(json),
  ]);
  const known = new Set(keys);
  await deleteObjects(ctx, [...new Set((versions!.results as { r2_key: string }[]).map((r) => r.r2_key).filter((k) => !known.has(k)))]);
  return (rows!.results as { id: string }[]).map((r) => r.id);
}

/** What a scoped caller is told of uses in other collections: a count, with no collection name and no slug. */
function inOtherCollections(entries: number, defaults: number): string[] {
  const out: string[] = [];
  if (entries) out.push(entries === 1 ? "an entry in another collection" : `${entries} entries in other collections`);
  if (defaults) out.push(defaults === 1 ? "a field default in another collection" : `${defaults} field defaults in other collections`);
  return out;
}

/**
 * Every entry (live or trashed), revision and collection definition that mentions one of these ids, as names per id:
 * "collection/slug", "a revision of collection/slug", "collection name (field default)". For a scoped caller, uses in
 * collections outside its scope are counted, not named (see inOtherCollections).
 */
async function mentionsOf(ctx: Ctx, ids: string[]): Promise<Map<string, string[]>> {
  const [entries, revisions, collections] = await ctx.db.batch([
    ctx.db.prepare(
      "SELECT e.id, e.slug, c.name, e.data, e.deleted_at AS gone, c.deleted_at AS cgone FROM entries e JOIN collections c ON c.id = e.collection_id " +
        `WHERE ${mentionsAnyMedia(ids)} ORDER BY e.rowid`,
    ),
    ctx.db.prepare(
      "SELECT e.id, e.slug, c.name, r.data FROM entry_revisions r JOIN entries e ON e.id = r.entry_id JOIN collections c ON c.id = e.collection_id " +
        `WHERE ${mentionsAnyMedia(ids, "r.data")} ORDER BY r.rowid`,
    ),
    ctx.db.prepare(`SELECT c.id, NULL AS slug, c.name, c.fields AS data FROM collections c WHERE ${mentionsAnyMedia(ids, "c.fields")} ORDER BY c.rowid`),
  ]);
  type Row = { id: string; slug: string | null; name: string; data: string; gone?: string | null; cgone?: string | null };
  const uses = new Map<string, string[]>();
  // Uses in collections outside the caller's scope are counted (distinct entries, distinct field defaults), never named.
  const entriesElsewhere = new Map<string, Set<string>>();
  const defaultsElsewhere = new Map<string, Set<string>>();
  const add = (rowsOf: Row[], label: (r: Row) => string, elsewhere: Map<string, Set<string>>) => {
    for (const r of rowsOf) {
      for (const id of ids) {
        if (!r.data.includes(id)) continue;
        if (!inScope(ctx, r.name)) {
          elsewhere.set(id, (elsewhere.get(id) ?? new Set()).add(r.id));
          continue;
        }
        const names = uses.get(id) ?? [];
        const name = label(r);
        if (names.length < USES_SHOWN && !names.includes(name)) names.push(name);
        uses.set(id, names);
      }
    }
  };
  add(entries!.results as Row[], (r) => `${r.name}/${r.slug ?? r.id}${r.gone || r.cgone ? " (in the trash)" : ""}`, entriesElsewhere);
  add(revisions!.results as Row[], (r) => `a revision of ${r.name}/${r.slug ?? r.id}`, entriesElsewhere);
  add(collections!.results as Row[], (r) => `collection ${r.name} (field default)`, defaultsElsewhere);
  for (const id of new Set([...entriesElsewhere.keys(), ...defaultsElsewhere.keys()])) {
    uses.set(id, [...(uses.get(id) ?? []), ...inOtherCollections(entriesElsewhere.get(id)?.size ?? 0, defaultsElsewhere.get(id)?.size ?? 0)]);
  }
  return uses;
}

/**
 * The move is one guarded UPDATE: it changes rows only when every id is live and (without force) none is in use, so the
 * all-or-nothing rule holds in that one statement. Why it refused is read afterwards, only when it did.
 */
async function moveMedia(
  ctx: Ctx, given: string[], force: boolean, limited: Set<string> = new Set(), hidden: Set<string> = new Set(),
): Promise<{ trashed: string[] }> {
  const unique = [...new Set(given)];
  // An id that is not a media id cannot exist: it is not_found, and no SQL is built or bound from it.
  const wellFormed = unique.filter((id) => MEDIA_ID_RE.test(id));
  const json = JSON.stringify(wellFormed);
  const now = ctx.now().toISOString();
  const liveRead = ctx.db.prepare("SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL").bind(json);
  let live: { id: string }[];
  if (wellFormed.length < unique.length || hidden.size > 0) {
    live = wellFormed.length ? (await liveRead.all<{ id: string }>()).results.filter((r) => !hidden.has(r.id)) : [];
  } else {
    const [read, moved] = await ctx.db.batch([
      liveRead,
      ctx.db.prepare(
        "UPDATE media SET deleted_at = ?, link_seq = link_seq + 1 WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL " +
          "AND (SELECT COUNT(*) FROM media WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL) = ?" +
          (force ? "" : ` AND NOT EXISTS (SELECT 1 ${inUseFrom(unique)})`) + " RETURNING id",
      ).bind(now, json, json, unique.length),
      ...logSelect(ctx, mediaTrashLogged("NULL"), [json, now]),
    ]);
    if (moved.results.length === unique.length) return { trashed: unique };
    live = read.results as { id: string }[];
  }

  const found = new Set(live.map((r) => r.id));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length) {
    throw new FemtoError("not_found", `Media not found (or already in the trash): ${missing.join(", ")}`, {
      hint: "Call list_media to see the existing media; nothing was moved.",
    });
  }
  if (force) throw changedWhileSaving();
  // Every entry that mentions any id, in entry order; which ids each one mentions is found here, not in SQL.
  const { results: rows } = await ctx.db.prepare(`SELECT e.id, e.slug, c.name, e.data ${inUseFrom(unique)} ORDER BY e.rowid`)
    .all<{ id: string; slug: string | null; name: string; data: string }>();
  const uses = new Map<string, string[]>();
  const elsewhere = new Map<string, Set<string>>();
  for (const r of rows) {
    for (const id of unique) {
      if (!r.data.includes(id)) continue;
      if (!inScope(ctx, r.name)) {
        elsewhere.set(id, (elsewhere.get(id) ?? new Set()).add(r.id));
        continue;
      }
      const names = uses.get(id) ?? [];
      if (names.length < USES_SHOWN) names.push(`${r.name}/${r.slug ?? r.id}`);
      uses.set(id, names);
    }
  }
  for (const [id, entries] of elsewhere) uses.set(id, [...(uses.get(id) ?? []), ...inOtherCollections(entries.size, 0)]);
  if (uses.size) {
    const used = unique.filter((id) => uses.has(id));
    // An item the caller has only a contributor's rights on is refused; an editor may force the others.
    const contributor = used.some((id) => limited.has(id));
    throw new FemtoError(contributor ? "forbidden" : "conflict", `${used.length} of ${unique.length} media ${used.length === 1 ? "is" : "are"} used by entries, so nothing was moved to the trash`, {
      issues: used.flatMap((id) => uses.get(id)!.map((name) => ({ path: `ids[${given.indexOf(id)}]`, message: `used by ${name}`, received: id }))),
      hint: contributor
        ? "Remove them from these entries first, or ask an editor, manager or admin to move them."
        : "Remove them from these entries first, or delete with force: true (CLI --force) " +
          "to move them to the trash anyway; pages that show them break until they are restored.",
    });
  }
  throw changedWhileSaving();
}

/**
 * One log row for collection `?` (bound) when it is in the state `state`, with the number of its entries matching
 * `entries` (those that move with it). It runs before the collection's own batch writes; the batch is all or nothing.
 */
const collectionLogged = (action: "collection.trash" | "collection.restore", state: string, entries: string) =>
  `SELECT '${action}', 'collection', c.id, c.name, c.name, json_object('entries', ` +
  `(SELECT COUNT(*) FROM entries e WHERE e.collection_id = c.id AND ${entries})) FROM collections c WHERE c.id = ? AND c.${state}`;

export async function trashCollection(ctx: Ctx, name: string): Promise<void> {
  requireAdmin(ctx);
  const c = await getCollectionRow(ctx, name);
  const now = ctx.now().toISOString();
  // Entries already in the trash keep their own deleted_at and stay unmarked, so restoring the collection leaves them there.
  try {
    await ctx.db.batch([
      // Logged first, while its live entries are still the ones that move with it.
      ...logSelect(ctx, collectionLogged("collection.trash", "deleted_at IS NULL", "e.deleted_at IS NULL"), [c.id]),
      ctx.db.prepare("UPDATE collections SET deleted_at = ? WHERE id = ?").bind(now, c.id),
      // Its private files close with it (mediaOpenSql); the links signed before end here.
      ctx.db.prepare("UPDATE media SET link_seq = link_seq + 1 WHERE collection = ?").bind(c.name),
      ctx.db
        .prepare("UPDATE entries SET deleted_at = ?, trashed_with = ? WHERE collection_id = ? AND deleted_at IS NULL")
        .bind(now, c.id, c.id),
      bumpPublicSeq(ctx.db),
    ]);
  } finally {
    forgetCollections(ctx);
  }
}

async function trashedEntries(ctx: Ctx, where: string, ...binds: unknown[]): Promise<EntryTrashRow[]> {
  const { results } = await ctx.db.prepare(`${ENTRY_SELECT} WHERE e.deleted_at IS NOT NULL ${where}`)
    .bind(...binds).all<EntryTrashRow>();
  return results;
}

/** The trashed media the caller may open. */
async function trashedMedia(ctx: Ctx): Promise<TrashItem[]> {
  const open = mediaOpenSql(ctx);
  const { results } = await ctx.db
    .prepare(`SELECT m.id, m.filename, m.deleted_at FROM media m WHERE m.deleted_at IS NOT NULL AND ${open.sql}`)
    .bind(...open.binds).all<{ id: string; filename: string; deleted_at: string }>();
  return results.map((r) => ({ type: "media", id: r.id, title: r.filename, deletedAt: r.deleted_at }));
}

async function trashedCollections(ctx: Ctx): Promise<TrashItem[]> {
  const { results } = await ctx.db
    .prepare("SELECT id, name, deleted_at FROM collections WHERE deleted_at IS NOT NULL")
    .all<{ id: string; name: string; deleted_at: string }>();
  return results.map((r) => ({ type: "collection", id: r.id, title: r.name, deletedAt: r.deleted_at }));
}

/**
 * Newest first. Entries trashed together with their collection are part of that collection's item, not listed. A scoped
 * caller sees its scope's entries and the media, never collections.
 */
export async function listTrash(ctx: Ctx): Promise<TrashItem[]> {
  assertStaff(ctx);
  const scope = scopeOf(ctx);
  const [entries, media, collections] = await Promise.all([
    scope
      ? trashedEntries(ctx, "AND e.trashed_with IS NULL AND c.name IN (SELECT value FROM json_each(?))", JSON.stringify(scope))
      : trashedEntries(ctx, "AND e.trashed_with IS NULL"),
    trashedMedia(ctx),
    scope ? [] : trashedCollections(ctx),
  ]);
  return [...entries.map(entryItem), ...media, ...collections]
    .sort((a, b) => (a.deletedAt === b.deletedAt ? a.id.localeCompare(b.id) : a.deletedAt < b.deletedAt ? 1 : -1));
}

type Kind = TrashItem["type"];

function kindOf(id: string): Kind {
  if (id.startsWith("e_")) return "entry";
  if (id.startsWith("m_")) return "media";
  if (id.startsWith("c_")) return "collection";
  throw new FemtoError("bad_request", `Cannot tell what kind of item id "${id}" is`, {
    hint: "Pass an id that starts with e_ (entry), m_ (media) or c_ (collection).",
  });
}

/** The item with this id as it is now: `trashed` tells whether it is in the trash. null when it does not exist. */
async function findItem(
  ctx: Ctx, kind: Kind, id: string,
): Promise<{ item: TrashItem; trashed: boolean; entry?: EntryTrashRow; collection?: string | null } | null> {
  if (kind === "entry") {
    const r = await ctx.db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).bind(id).first<EntryTrashRow>();
    return r && { item: entryItem(r), trashed: r.deleted_at !== null, entry: r };
  }
  // A media file the caller may not open does not exist for it.
  const open = kind === "media" ? mediaOpenSql(ctx) : null;
  const sql = open
    ? `SELECT m.id, m.filename AS title, m.deleted_at, m.collection FROM media m WHERE m.id = ? AND ${open.sql}`
    : "SELECT id, name AS title, deleted_at, NULL AS collection FROM collections WHERE id = ?";
  const r = await ctx.db.prepare(sql).bind(id, ...(open?.binds ?? []))
    .first<{ id: string; title: string; deleted_at: string | null; collection: string | null }>();
  return r && { item: { type: kind, id: r.id, title: r.title, deletedAt: r.deleted_at ?? "" }, trashed: r.deleted_at !== null, collection: r.collection };
}

/**
 * Staff restore entries under the trash rule (judged on the stored status). With an editor's rights on a media item
 * (canChangeMediaOf) any item comes back; without them (a contributor; a scoped editor on public media) only media the
 * caller uploaded that no entry uses, checked again as it is restored, so it never puts an image back on a page.
 * Collections need an admin.
 */
export async function restoreFromTrash(ctx: Ctx, id: string): Promise<TrashItem> {
  assertStaff(ctx);
  const kind = kindOf(id);
  if (kind === "collection") requireAdmin(ctx);
  const found = await findItem(ctx, kind, id);
  // An entry outside the caller's scope is refused whether or not it is in the trash.
  if (found?.entry) assertInScope(ctx, found.entry.cname);
  if (!found?.trashed) throw notInTrash(id);

  if (kind === "entry") {
    const e = found.entry!;
    assertCanTrash(ctx, { status: e.status, createdBy: e.created_by }, e.cname);
    if (e.c_deleted) {
      throw new FemtoError("conflict", `Parent collection "${e.cname}" is in the trash`, {
        hint: `Restore collection ${e.cname} first (an admin restores collections).`,
      });
    }
    if (e.ckind === "single" && await ctx.db.prepare("SELECT 1 AS x FROM entries WHERE collection_id = ? AND deleted_at IS NULL").bind(e.collection_id).first()) {
      throw new FemtoError("conflict", `Single collection "${e.cname}" already has another entry`, {
        hint: "Move the current entry to the trash, then restore this one.",
      });
    }
    // A ledger line coming back puts its amount into its group: the batch ends with the balance assertion, and the guard
    // that the definition is still the one read here. A line the ledger cannot count (no group, not an integer) stays out.
    const fields = JSON.parse(e.cfields) as FieldDef[];
    const data = JSON.parse(e.data) as Record<string, unknown>;
    const refused = restoreRefusal(fields, data);
    if (refused) throw refused;
    const l = ledgerOf(fields);
    const after = l && lineOf(l, data);
    let results: D1Result[];
    try {
      results = await ctx.db.batch([
        ctx.db.prepare("UPDATE entries SET deleted_at = NULL, trashed_with = NULL WHERE id = ? AND status = ? AND deleted_at IS NOT NULL")
          .bind(id, e.status),
        ...logSelect(ctx, ENTRY_LOGGED("entry.restore"), [id]),
        bumpPublicSeq(ctx.db),
        ...(l && after ? [balanceAssertion(ctx.db, e.collection_id, l, [after.group])] : []),
        definitionGuard(ctx.db, e.collection_id, e.ckind, e.cfields),
      ]);
    } catch (err) {
      if (isDefinitionChanged(err)) throw collectionChangedWhileSaving(e.cname);
      if (l && after && isBalanceFailure(err)) {
        throw await balanceRefusal(ctx, { id: e.collection_id, name: e.cname }, l, [{ before: null, after }], ledgerReadable(ctx, { name: e.cname, public: e.cpublic === 1 }));
      }
      throw err;
    }
    if (results[0]!.meta.changes === 0) throw changedWhileSaving();
  } else if (kind === "media") {
    const contributor = !canChangeMediaOf(ctx, found.collection ?? null);
    if (contributor) {
      if ((await notOwn(ctx, [id])).length) {
        throw new FemtoError("forbidden", `${limitedMediaWho(ctx)} can restore only media it uploaded (not ${id})`, { hint: askEditor(ctx) });
      }
      const use = await ctx.db.prepare(`SELECT e.id, e.slug, c.name ${inUseFrom([id])} LIMIT 1`).first<{ id: string; slug: string | null; name: string }>();
      if (use) {
        const by = inScope(ctx, use.name) ? `${use.name}/${use.slug ?? use.id}` : "an entry in another collection";
        throw new FemtoError("forbidden", `${limitedMediaWho(ctx)} can restore only media no entry uses (${id} is used by ${by})`, {
          hint: askEditor(ctx),
        });
      }
    }
    const [res] = await ctx.db.batch([
      ctx.db.prepare(`UPDATE media SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL${contributor ? ` AND NOT EXISTS (SELECT 1 ${inUseFrom([id])})` : ""}`).bind(id),
      ...logSelect(ctx, `SELECT 'media.restore', 'media', id, collection, ${MEDIA_LABEL}, NULL FROM media WHERE id = ? AND changes() = 1`, [id]),
    ]);
    if (contributor && res!.meta.changes === 0) throw changedWhileSaving();
  } else {
    try {
      await ctx.db.batch([
        ...logSelect(ctx, collectionLogged("collection.restore", "deleted_at IS NOT NULL", "e.trashed_with = c.id"), [id]),
        ctx.db.prepare("UPDATE entries SET deleted_at = NULL, trashed_with = NULL WHERE trashed_with = ?").bind(id),
        ctx.db.prepare("UPDATE collections SET deleted_at = NULL WHERE id = ?").bind(id),
        bumpPublicSeq(ctx.db),
      ]);
    } finally {
      forgetCollections(ctx);
    }
  }
  return found.item;
}

/**
 * Deletes every stored object of these items, read from their version rows before the rows go: each version's key once
 * (a restored version shares its key), and media/<id>, which an item an older Worker wrote has without a version row.
 */
async function deleteMediaObjects(ctx: Ctx, ids: string[]): Promise<void> {
  await deleteObjects(ctx, await mediaObjectKeys(ctx, ids));
}

async function mediaObjectKeys(ctx: Ctx, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { results } = await ctx.db
    .prepare("SELECT DISTINCT r2_key FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ r2_key: string }>();
  return [...new Set([...ids.map(r2Key), ...results.map((r) => r.r2_key)])];
}

async function deleteObjects(ctx: Ctx, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) {
    await ctx.bucket.delete(keys.slice(i, i + R2_DELETE_BATCH));
  }
}

/** Deletes everything in the trash (manager or admin; no confirmation: the trash is the undo of everything before it). `deleted` counts the items listTrash shows (a collection's own entries are part of it). */
export async function emptyTrash(ctx: Ctx): Promise<{ deleted: number }> {
  requireManager(ctx);
  const items = await listTrash(ctx);
  // A trashed collection's files are closed, so listTrash does not show them, yet they go with it: taken unfiltered.
  const { results: owned } = await ctx.db
    .prepare("SELECT id FROM media WHERE collection IN (SELECT name FROM collections WHERE deleted_at IS NOT NULL)").all<{ id: string }>();
  const mediaIds = [...new Set([...items.filter((i) => i.type === "media").map((i) => i.id), ...owned.map((r) => r.id)])];
  await deleteMediaObjects(ctx, mediaIds);
  const gone = "deleted_at IS NOT NULL OR collection_id IN (SELECT id FROM collections WHERE deleted_at IS NOT NULL)";
  const ids = JSON.stringify(mediaIds);
  // The media read above, still in the trash or of a still-trashed collection when the batch runs: a collection restored
  // in between keeps its files' rows (with the collection's rows, so they stay consistent). Run before the collections go.
  const mediaGone = "SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND " +
    "(deleted_at IS NOT NULL OR collection IN (SELECT name FROM collections WHERE deleted_at IS NOT NULL))";
  try {
    await ctx.db.batch([
      // One row per item deleted for good, written before the rows go (the batch is all or nothing).
      ...logSelect(ctx,
        `SELECT 'trash.empty', 'entry', e.id, c.name, ${ENTRY_TITLE_SQL}, NULL FROM entries e JOIN collections c ON c.id = e.collection_id ` +
          `WHERE e.id IN (SELECT id FROM entries WHERE ${gone})`, []),
      ...logSelect(ctx, "SELECT 'trash.empty', 'collection', id, name, name, NULL FROM collections WHERE deleted_at IS NOT NULL", []),
      ...logSelect(ctx, `SELECT 'trash.empty', 'media', id, collection, ${MEDIA_LABEL}, NULL FROM media WHERE id IN (${mediaGone})`, [ids]),
      ctx.db.prepare(`DELETE FROM media_versions WHERE media_id IN (${mediaGone})`).bind(ids),
      ctx.db.prepare(`DELETE FROM media WHERE id IN (${mediaGone})`).bind(ids),
      ctx.db.prepare(`DELETE FROM entry_revisions WHERE entry_id IN (SELECT id FROM entries WHERE ${gone})`),
      ctx.db.prepare(`DELETE FROM entry_former_slugs WHERE entry_id IN (SELECT id FROM entries WHERE ${gone})`),
      ctx.db.prepare(`DELETE FROM entries WHERE ${gone}`),
      ctx.db.prepare("DELETE FROM collections WHERE deleted_at IS NOT NULL"),
    ]);
  } finally {
    forgetCollections(ctx);
  }
  await syncIndexes(ctx.db); // a purged collection may have been the last to need an index
  return { deleted: items.length };
}
