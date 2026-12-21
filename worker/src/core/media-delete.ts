// Media removal: moving media to the trash (all or nothing, judged on each item's rights), deleting the caller's own unused
// media for good, the sweep of orphaned form uploads, and aborting upload sessions (expired ones, those of media deleted
// for good, all of them on reset). The trash itself (list, restore, empty) is trash.ts; the sessions are media-sessions.ts.
import { assertStaff, canChangeMediaOf, limitedMediaWho } from "./access";
import { logSelect, mediaLabelSql } from "./activity";
import type { Ctx } from "./context";
import { changedWhileSaving } from "./entries";
import { FemtoError, invalid } from "./errors";
import { MEDIA_ID_RE } from "./ids";
import { r2Key } from "./media";
import { hiddenMedia } from "./media-access";
import { canPublish, isStaff, type Role } from "./roles";
import { holderReadable, roleIn } from "./role-table";
import type { Status } from "./types";

const R2_DELETE_BATCH = 1000;

/**
 * Media younger than this (1 hour) is never pruned, so an upload made just before its entry is created is safe, and the
 * files of a failed import can be pruned the same day.
 */
export const PRUNE_MIN_AGE_MS = 3_600_000;

/** A media item's log label (`FROM media`): its id when private, else its filename. */
const MEDIA_LABEL = mediaLabelSql("media");

/**
 * Log rows for the media of the JSON id list `?` that the move right before it trashed at `?` (this move's time; a
 * refused move changed nothing).
 */
export const mediaTrashLogged = (detail: string) =>
  `SELECT 'media.trash', 'media', id, collection, ${MEDIA_LABEL}, ${detail} FROM media ` +
  "WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at = ? AND changes() > 0";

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
export const inUseFrom = (ids: string[]) =>
  "FROM entries e JOIN collections c ON c.id = e.collection_id " +
  `WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL AND ${mentionsAnyMedia(ids)}`;

/** The hint of a media refusal: an editor in some collections is told to ask a user with `"*": editor`, a manager or an admin. */
export const askEditor = (ctx: Ctx): string =>
  ctx.role === "contributor"
    ? "Leave them, or ask an editor, manager or admin to do this."
    : canChangeMediaOf(ctx, null) // "*": editor with a downward entry: what it may not change is private to such a collection
      ? "Leave them, or ask an editor of their collection, a manager or an admin to do this."
      : 'Leave them, or ask a user with "*": editor, a manager or an admin to do this.';

/** Of these media ids, those that exist (live or trashed) and were not uploaded by the caller: no uploader is nobody's. */
export async function notOwn(ctx: Ctx, ids: string[]): Promise<string[]> {
  const { results } = await ctx.db
    .prepare("SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND (created_by IS NULL OR created_by IS NOT ?)")
    .bind(JSON.stringify(ids), ctx.user?.id ?? null).all<{ id: string }>();
  const found = new Set(results.map((r) => r.id));
  return ids.filter((id) => found.has(id));
}

/**
 * Of these media ids, those the caller has no editor's rights on (canChangeMediaOf): every id for a contributor, none for
 * staff who are editors or above everywhere (no read), and otherwise the existing files the caller may not change: public
 * ones for an editor in some collections, and files private to collections where it is not an editor (with `"*": editor`
 * too, a downward entry such as `payroll: reader` keeps payroll's files). In the order given.
 */
async function limitedMedia(ctx: Ctx, ids: string[]): Promise<string[]> {
  if (!canPublish(ctx.role)) return ids;
  if (ids.length === 0) return [];
  const below = ctx.user && Object.entries(ctx.user.roles).some(([k, v]) => k !== "*" && !canPublish(v as Role));
  if (canChangeMediaOf(ctx, null) && !below) return [];
  const { results } = await ctx.db.prepare("SELECT id, collection FROM media WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ id: string; collection: string | null }>();
  const limited = new Set(results.filter((r) => !canChangeMediaOf(ctx, r.collection)).map((r) => r.id));
  return ids.filter((id) => limited.has(id));
}

/**
 * Moves media to the trash, all or nothing. Each item is judged on its own rights (canChangeMediaOf): with an editor's
 * rights any item moves, and with `force` one entries use too. Without them (a contributor; an editor in some collections on public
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
    // With editor rights on public media, what is limited is files private to collections where the caller is not an editor.
    const privateOnly = canChangeMediaOf(ctx, null);
    if (force) {
      throw new FemtoError("forbidden", privateOnly
        ? `Files private to collections where you are not an editor cannot be moved with force (${limited.join(", ")}); nothing was moved`
        : `${limitedMediaWho(ctx)} cannot move media that entries use (force)`, { hint: askEditor(ctx) });
    }
    const others = await notOwn(ctx, limited);
    if (others.length) {
      throw new FemtoError("forbidden", privateOnly
        ? `Files private to collections where you are not an editor move only when you uploaded them (not ${others.join(", ")}); nothing was moved`
        : `${limitedMediaWho(ctx)} can move only media it uploaded (not ${others.join(", ")}); nothing was moved`, { hint: askEditor(ctx) });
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

/** True when no live entry (of a live collection) and no field default mentions any of these ids: only revisions and trashed entries do. Read only to word a refusal. */
async function onlyOldMentions(ctx: Ctx, ids: string[]): Promise<boolean> {
  const live = await ctx.db.prepare(
    `SELECT 1 ${inUseFrom(ids)} UNION ALL SELECT 1 FROM collections c WHERE ${mentionsAnyMedia(ids, "c.fields")} LIMIT 1`,
  ).first();
  return live === null;
}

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
    throw new FemtoError("not_found", `Media not found: ${missing.join(", ")}`, { hint: "See the media with media list or trash list, or list_media or list_trash over MCP; nothing was deleted." });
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
        hint: await onlyOldMentions(ctx, used)
          ? "Only revisions or trashed entries still mention it, and you cannot remove those: move it to the trash instead (femtocms media delete <id>, delete_media over MCP); it is deleted for good when a manager or admin empties the trash."
          : "Remove them from those entries first, and ask an admin to change a field default that names them; a trashed entry goes when a manager or admin empties the trash, and a revision when its entry is deleted for good.",
      });
  }

  // 2. The files.
  const keys = await mediaObjectKeys(ctx, unique);
  const { results: sessions } = await ctx.db
    .prepare("SELECT id, r2_key, r2_upload_id FROM media_uploads WHERE media_id IN (SELECT value FROM json_each(?))")
    .bind(json).all<{ id: string; r2_key: string; r2_upload_id: string }>();

  // 3. The rows, guarded: still the caller's and still in the trash.
  const guard = own(" AND deleted_at IS NOT NULL");
  await purgeMedia(ctx, keys, () => [
    // The file's collection is read here, before the DELETE below in this batch.
    ...logSelect(ctx, `SELECT 'media.delete', 'media', j.value, (SELECT m.collection FROM media m WHERE m.id = j.value), NULL, NULL FROM json_each(?) j WHERE ${guard}`, [json, json, me]),
    ctx.db.prepare(`DELETE FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?)) AND ${guard} RETURNING r2_key`).bind(json, json, me),
    ctx.db.prepare(`DELETE FROM media WHERE id IN (SELECT value FROM json_each(?)) AND ${guard} RETURNING id`).bind(json, json, me),
  ], (deleted) => {
    if (deleted !== unique.length) throw changedWhileSaving();
  });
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
  const guard = `id IN (SELECT value FROM json_each(?)) AND deleted_at IS NOT NULL AND ${form}`;
  return purgeMedia(ctx, keys, () => [
    ctx.db.prepare(`DELETE FROM media_versions WHERE media_id IN (SELECT id FROM media WHERE ${guard}) RETURNING r2_key`).bind(json),
    ctx.db.prepare(`DELETE FROM media WHERE ${guard} RETURNING id`).bind(json),
  ]);
}

/**
 * Steps 2 and 3 of deleting trashed media for good (deleteMediaForGood, sweepOrphanUploads): deletes the objects at `keys`
 * (mediaObjectKeys, read while the items were in the trash), then builds `statements` and runs them as one batch (it ends
 * with the guarded DELETE of the version rows RETURNING r2_key, then of the media rows RETURNING id), lets `check` refuse the number of
 * items deleted, then deletes the objects of the version rows removed that `keys` did not know. Returns the ids deleted.
 */
async function purgeMedia(
  ctx: Ctx, keys: string[], statements: () => D1PreparedStatement[], check: (deleted: number) => void = () => {},
): Promise<string[]> {
  await deleteObjects(ctx, keys);
  const results = await ctx.db.batch(statements());
  const rows = results[results.length - 1]!.results as { id: string }[];
  check(rows.length);
  const known = new Set(keys);
  const late = (results[results.length - 2]!.results as { r2_key: string }[]).map((r) => r.r2_key).filter((k) => !known.has(k));
  await deleteObjects(ctx, [...new Set(late)]);
  return rows.map((r) => r.id);
}

/** What a caller is told of uses it may not name: a count, with no collection name and no slug. */
export function unnamedUses(entries: number, defaults: number): string[] {
  const out: string[] = [];
  if (entries) out.push(entries === 1 ? "an entry you cannot read" : `${entries} entries you cannot read`);
  if (defaults) out.push(defaults === 1 ? "a field default you cannot read" : `${defaults} field defaults you cannot read`);
  return out;
}

/**
 * Every entry (live or trashed), revision and collection definition that mentions one of these ids, as names per id:
 * "collection/slug", "a revision of collection/slug", "collection name (field default)". Uses in collections where the
 * caller is not staff, and entries it cannot read, are counted, not named (see unnamedUses).
 */
async function mentionsOf(ctx: Ctx, ids: string[]): Promise<Map<string, string[]>> {
  const [entries, revisions, collections] = await ctx.db.batch([
    ctx.db.prepare(
      "SELECT e.id, e.slug, c.name, e.data, e.status, e.created_by, e.deleted_at AS gone, c.deleted_at AS cgone FROM entries e JOIN collections c ON c.id = e.collection_id " +
        `WHERE ${mentionsAnyMedia(ids)} ORDER BY e.rowid`,
    ),
    ctx.db.prepare(
      "SELECT e.id, e.slug, c.name, e.status, e.created_by, r.data FROM entry_revisions r JOIN entries e ON e.id = r.entry_id JOIN collections c ON c.id = e.collection_id " +
        `WHERE ${mentionsAnyMedia(ids, "r.data")} ORDER BY r.rowid`,
    ),
    ctx.db.prepare(`SELECT c.id, NULL AS slug, c.name, c.fields AS data FROM collections c WHERE ${mentionsAnyMedia(ids, "c.fields")} ORDER BY c.rowid`),
  ]);
  type Row = UseRow & { gone?: string | null; cgone?: string | null };
  const uses = namedUses(ctx, ids);
  uses.add(entries!.results as Row[], (r) => `${r.name}/${r.slug ?? r.id}${r.gone || r.cgone ? " (in the trash)" : ""}`, "entry");
  uses.add(revisions!.results as Row[], (r) => `a revision of ${r.name}/${r.slug ?? r.id}`, "entry");
  uses.add(collections!.results as Row[], (r) => `collection ${r.name} (field default)`, "default");
  return uses.byId();
}

/**
 * A row that mentions media: `id` (an entry's, or a collection's for a field default), `name` its collection, `data` the text
 * searched; `status` and `created_by` are the entry's (a revision's row carries its entry's), absent for a field default.
 */
type UseRow = { id: string; slug: string | null; name: string; data: string; status?: Status; created_by?: string | null };

/**
 * The names of the rows that mention each of these ids, at most USES_SHOWN per id, each name once. Rows in collections
 * where the caller is not staff (no role, reader or submitter there: drafts, revisions and trashed entries are not theirs to
 * see) are counted (distinct entries, distinct field defaults), and so are entries it cannot read where it is staff (a
 * contributor and another's draft, a revision or trashed entry of one); they are told only by unnamedUses, after the named
 * ones. `add` takes rows in the order they are to be named; `byId` gives the result.
 */
function namedUses(ctx: Ctx, ids: string[]) {
  const uses = new Map<string, string[]>();
  const unread = { entry: new Map<string, Set<string>>(), default: new Map<string, Set<string>>() };
  return {
    add<R extends UseRow>(rows: R[], label: (r: R) => string, kind: "entry" | "default"): void {
      for (const r of rows) {
        for (const id of ids) {
          if (!r.data.includes(id)) continue;
          const hidden = !isStaff(roleIn(ctx, r.name)) ||
            (r.status !== undefined && !holderReadable(ctx, r.name)({ status: r.status, createdBy: r.created_by ?? null }));
          if (hidden) {
            unread[kind].set(id, (unread[kind].get(id) ?? new Set()).add(r.id));
            continue;
          }
          const names = uses.get(id) ?? [];
          const name = label(r);
          if (names.length < USES_SHOWN && !names.includes(name)) names.push(name);
          uses.set(id, names);
        }
      }
    },
    byId(): Map<string, string[]> {
      for (const id of new Set([...unread.entry.keys(), ...unread.default.keys()])) {
        uses.set(id, [...(uses.get(id) ?? []), ...unnamedUses(unread.entry.get(id)?.size ?? 0, unread.default.get(id)?.size ?? 0)]);
      }
      return uses;
    },
  };
}

/**
 * The move is one guarded UPDATE: it changes rows only when every id is live and (without force) none is in use, so the
 * all-or-nothing rule holds in that one statement. Why it refused is read afterwards, only when it did.
 */
async function moveMedia(
  ctx: Ctx, given: string[], force: boolean, limited: Set<string>, hidden: Set<string>,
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
      hint: "See the existing media with media list, or list_media over MCP; nothing was moved.",
    });
  }
  if (force) throw changedWhileSaving();
  // Every entry that mentions any id, in entry order; which ids each one mentions is found here, not in SQL.
  const { results: rows } = await ctx.db.prepare(`SELECT e.id, e.slug, c.name, e.status, e.created_by, e.data ${inUseFrom(unique)} ORDER BY e.rowid`).all<UseRow>();
  const named = namedUses(ctx, unique);
  named.add(rows, (r) => `${r.name}/${r.slug ?? r.id}`, "entry");
  const uses = named.byId();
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
 * Every stored object of these items, read from their version rows before the rows go: each version's key once (a restored
 * version shares its key), and media/<id>, where every item's first version (and an imported file) is stored, even
 * when that version's row is gone.
 */
export async function mediaObjectKeys(ctx: Ctx, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { results } = await ctx.db
    .prepare("SELECT DISTINCT r2_key FROM media_versions WHERE media_id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ r2_key: string }>();
  return [...new Set([...ids.map(r2Key), ...results.map((r) => r.r2_key)])];
}

export async function deleteObjects(ctx: Ctx, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) {
    await ctx.bucket.delete(keys.slice(i, i + R2_DELETE_BATCH));
  }
}

// --- upload sessions that go ----------------------------------------------------------------

/** Expired sessions cleaned per call (session start, usage), so a backlog cannot use up the request's subrequests. */
const CLEANUP_BATCH = 20;

/** What aborting an upload session needs of its media_uploads row. */
export type SessionKey = { id: string; r2_key: string; r2_upload_id: string };

/** Aborts the R2 uploads of these sessions (one already gone is fine) and deletes their rows. */
export async function dropSessions(ctx: Ctx, rows: SessionKey[]): Promise<void> {
  if (rows.length === 0) return;
  for (const r of rows) await ctx.bucket.resumeMultipartUpload(r.r2_key, r.r2_upload_id).abort().catch(() => {});
  await ctx.db.prepare("DELETE FROM media_uploads WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(rows.map((r) => r.id))).run();
}

/**
 * Aborts and removes a few sessions past their expiry. There is no cron: this runs whenever a session starts and
 * whenever usage is read, so an abandoned upload does not hold R2 space for long.
 */
export async function cleanExpiredUploads(ctx: Ctx): Promise<void> {
  const { results } = await ctx.db
    .prepare("SELECT id, r2_key, r2_upload_id FROM media_uploads WHERE expires_at < ? ORDER BY expires_at LIMIT ?")
    .bind(ctx.now().toISOString(), CLEANUP_BATCH)
    .all<SessionKey>();
  await dropSessions(ctx, results);
}

/** Aborts and removes every session, finished or not (reset: nothing may complete into the emptied site). */
export async function dropAllUploads(ctx: Ctx): Promise<void> {
  const { results } = await ctx.db.prepare("SELECT id, r2_key, r2_upload_id FROM media_uploads").all<SessionKey>();
  await dropSessions(ctx, results);
}
