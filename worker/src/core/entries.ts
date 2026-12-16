import { assertCanCreate, assertCanEdit, assertCanPublish, assertStaff } from "./access";
import { keptWithin } from "./budget";
import {
  collectionFrom, collectionStatement, getCollection, memoMark, rememberCollection, toCollection, type CollectionRow,
} from "./collections";
import type { Ctx } from "./context";
import { collectionNotFound, entryNotFound, FemtoError, invalid, type Issue } from "./errors";
import { isObject, newId, SLUG_RE } from "./ids";
import { loadLookups, lookupStatements, presentIds, readLookups, type LookupIds, type RefEntry, type RefLookups } from "./lookups";
import { acceptMatches } from "./media";
import { buildListQuery, runPage, type ListParams } from "./query";
import { isStaff } from "./roles";
import { entryRowWithTrash, revisionRow, revisionStatements } from "./revisions";
import type { Collection, EntryRecord, FieldDef, Status } from "./types";
import { throwUniqueIssues, uniqueGuard, uniqueStatements, uniqueTakenWhileSaving } from "./unique";
import { validateData, type ValidateResult } from "./validate";

export interface EntryRow {
  id: string; collection_id: string; slug: string | null; status: Status; data: string;
  created_at: string; updated_at: string; published_at: string | null; unpublish_at: string | null; deleted_at: string | null;
  created_by: string | null; updated_by: string | null; review_requested_at: string | null;
}

export interface EntryInput { data?: unknown; slug?: string | null; status?: Status; publishedAt?: string; unpublishAt?: string | null }
export interface EntryPatch { data?: unknown; slug?: string | null; publishedAt?: string; unpublishAt?: string | null }

const toRecord = (r: EntryRow): EntryRecord => ({
  id: r.id, collectionId: r.collection_id, slug: r.slug, status: r.status,
  data: JSON.parse(r.data) as Record<string, unknown>,
  createdAt: r.created_at, updatedAt: r.updated_at, publishedAt: r.published_at, unpublishAt: r.unpublish_at, createdBy: r.created_by,
  updatedBy: r.updated_by, reviewRequested: r.review_requested_at !== null,
});

/** A row of a list page: the entry columns, its data as `fdata` (see ListQuery). */
type ListRow = Omit<EntryRow, "data"> & { fdata: string };

/**
 * A list row as a record. With `projected` the data holds only the named fields, and json_object gave null for the ones the
 * entry does not have: those top-level nulls are dropped (validateData never stores a top-level null). Nested values stay
 * exactly as stored.
 */
export function toListRecord(row: ListRow, projected: boolean): EntryRecord {
  const record = toRecord({ ...row, data: row.fdata });
  if (projected) for (const [k, v] of Object.entries(record.data)) if (v === null) delete record.data[k];
  return record;
}

/** What a write already knows about the record it returned, so presenting it needs no D1 call (see entryOut). */
export interface WriteInfo { collection: Collection; lookups: RefLookups; warnings: string[] }

const writes = new WeakMap<EntryRecord, WriteInfo>();

/** The collection and lookups of the write that returned `record`; undefined for a record no write function returned. */
export const writeInfo = (record: EntryRecord): WriteInfo | undefined => writes.get(record);

/** Every write function returns through this: `lookups` must cover what presenting `record` needs (see presentWith). */
function written(record: EntryRecord, collection: Collection, lookups: RefLookups, warnings: string[] = []): EntryRecord {
  writes.set(record, { collection, lookups, warnings });
  return record;
}

/**
 * What an entry operation reads before it decides anything: the live collection, its live entry with that id or slug
 * (for `null`, a single collection's one entry; none for a list collection) and, for reads, the entry that last left
 * that slug. Read in one batch, together with the caller's key when the request has one (see callerCtx); the role
 * checks run on it afterwards in the usual order.
 */
export interface Target { collection: Collection | null; row: EntryRow | null; formerRow: EntryRow | null }

const TARGET_SQL =
  "SELECT e.* FROM entries e JOIN collections c ON c.id = e.collection_id " +
  "WHERE c.name = ? AND c.deleted_at IS NULL AND e.deleted_at IS NULL";
const FORMER_SLUG_SQL =
  "SELECT e.* FROM entry_former_slugs f JOIN collections c ON c.id = f.collection_id JOIN entries e ON e.id = f.entry_id " +
  "WHERE c.name = ? AND c.deleted_at IS NULL AND f.slug = ? AND e.collection_id = f.collection_id AND e.deleted_at IS NULL";

/** The statements of a Target, for a caller's batch; read the results with readTarget. `formerSlug` is for reads only. */
export function targetReads(
  db: D1Database, collection: string, idOrSlug: string | null, opts?: { formerSlug?: boolean },
): D1PreparedStatement[] {
  const out = [
    collectionStatement(db, collection),
    idOrSlug === null
      ? db.prepare(`${TARGET_SQL} AND c.kind = 'single' LIMIT 1`).bind(collection)
      : db.prepare(`${TARGET_SQL} AND (e.id = ? OR e.slug = ?)`).bind(collection, idOrSlug, idOrSlug),
  ];
  if (opts?.formerSlug && idOrSlug !== null) out.push(db.prepare(FORMER_SLUG_SQL).bind(collection, idOrSlug));
  return out;
}

/** The Target in the results of `targetReads`, in its order. */
export function readTarget(results: D1Result[]): Target {
  const first = (r: D1Result | undefined) => (r?.results[0] as EntryRow | undefined) ?? null;
  return { collection: collectionFrom(results[0]!), row: first(results[1]), formerRow: first(results[2]) };
}

/** `pre` when the caller's batch read it, else one batch now, whose collection is remembered for this request. */
async function targetOf(
  ctx: Ctx, collection: string, idOrSlug: string | null, pre: Target | undefined, opts?: { formerSlug?: boolean },
): Promise<Target> {
  if (pre) return pre;
  const since = memoMark(ctx);
  const t = readTarget(await ctx.db.batch(targetReads(ctx.db, collection, idOrSlug, opts)));
  rememberCollection(ctx, collection, t.collection, since);
  return t;
}

function liveCollection(t: Target, name: string): Collection {
  if (!t.collection) throw collectionNotFound(name);
  return t.collection;
}

function liveRow(t: Target, c: Collection, idOrSlug: string): EntryRow {
  if (!t.row) throw entryNotFound(c.name, idOrSlug);
  return t.row;
}

/**
 * Writes: readers and the public are turned away before anything about the collection is told (`check`, assertStaff by
 * default), then a missing collection, then a missing entry. The caller then checks the edit rule.
 */
async function writeTarget(
  ctx: Ctx, collection: string, idOrSlug: string, pre: Target | undefined, check: (ctx: Ctx) => void = assertStaff,
): Promise<{ c: Collection; row: EntryRow }> {
  check(ctx);
  const t = await targetOf(ctx, collection, idOrSlug, pre);
  const c = liveCollection(t, collection);
  return { c, row: liveRow(t, c, idOrSlug) };
}

const owned = (row: EntryRow) => ({ status: row.status, createdBy: row.created_by });

function assertSingle(c: Collection, verb: string): void {
  if (c.kind !== "single") {
    throw new FemtoError("bad_request", `Collection "${c.name}" is not a single collection, so ${verb} cannot be used`, {
      hint: "For a list collection, use GET /api/<name>/<idOrSlug>.",
    });
  }
}

// Public may read published entries of public collections; reader: published of any; staff: everything.
// A published entry whose publishedAt is still in the future (scheduled) stays hidden from them until then, and one whose
// unpublishAt has passed (expired) is hidden from then on.
export function canRead(ctx: Ctx, c: Collection, status: Status, publishedAt: string | null, unpublishAt: string | null): boolean {
  if (isStaff(ctx.role)) return true;
  if (ctx.role === "public" && !c.public) return false;
  const now = ctx.now().toISOString();
  return status === "published" && publishedAt !== null && publishedAt <= now && (unpublishAt === null || unpublishAt > now);
}

// The collection's columns come aliased c_*, so they do not shadow the entry's.
const WITH_COLLECTIONS_SQL =
  "SELECT e.*, c.id AS c_id, c.name AS c_name, c.label AS c_label, c.description AS c_description, c.kind AS c_kind, " +
  "c.public AS c_public, c.href AS c_href, c.fields AS c_fields, c.created_at AS c_created_at, c.updated_at AS c_updated_at " +
  "FROM entries e JOIN collections c ON c.id = e.collection_id " +
  "WHERE e.id IN (SELECT value FROM json_each(?)) AND e.deleted_at IS NULL " +
  "AND c.name IN (SELECT value FROM json_each(?)) AND c.deleted_at IS NULL";

/**
 * Live entries among `ids` that sit in a live collection named in `collections`, each with its collection: one statement
 * (no visibility filter; callers apply canRead). Ids and names go in as JSON arrays, so D1's bind limit doesn't matter.
 */
export async function getEntriesWithCollections(
  ctx: Ctx, ids: string[], collections: string[],
): Promise<{ collection: Collection; record: EntryRecord }[]> {
  const { results } = await ctx.db.prepare(WITH_COLLECTIONS_SQL)
    .bind(JSON.stringify(ids), JSON.stringify(collections)).all<EntryRow & Record<`c_${string}`, unknown>>();
  const byId = new Map<string, Collection>(); // each collection's fields are parsed once
  return results.map((r) => {
    let c = byId.get(r.collection_id);
    if (!c) {
      c = toCollection({
        id: r.c_id, name: r.c_name, label: r.c_label, description: r.c_description, kind: r.c_kind, public: r.c_public,
        href: r.c_href, fields: r.c_fields, created_at: r.c_created_at, updated_at: r.c_updated_at, deleted_at: null,
      } as CollectionRow);
      byId.set(r.collection_id, c);
    }
    return { collection: c, record: toRecord(r) };
  });
}

/**
 * One entry by id or slug (`null` for a single collection's only entry), visible to the caller or `not_found`. A slug no
 * entry holds now finds the entry that last left it (its former slug); writes never do. `pre`: read with `formerSlug`.
 */
export async function getEntryRecord(ctx: Ctx, collection: string, idOrSlug: string | null, pre?: Target): Promise<EntryRecord> {
  const t = await targetOf(ctx, collection, idOrSlug, pre, { formerSlug: true });
  const c = liveCollection(t, collection);
  const label = idOrSlug ?? collection;
  if (ctx.role === "public" && !c.public) throw entryNotFound(collection, label);
  const row = t.row ?? (idOrSlug === null ? null : t.formerRow);
  if (!row || !canRead(ctx, c, row.status, row.published_at, row.unpublish_at)) throw entryNotFound(collection, label);
  return toRecord(row);
}

/** A page of a list. `hasMore`: a next page exists. `total` (every match counted) only when the caller asked for it. */
/** `nextOffset` (= offset + items.length) only when `hasMore`: a page may hold fewer than `limit` (the page budget). */
export interface ListResult { items: EntryRecord[]; limit: number; offset: number; hasMore: boolean; nextOffset?: number; total?: number }

/**
 * Lists entries with the same visibility rules as single reads. Returns full records (field selection is a presentation
 * concern). `pre`: the collection the caller already read (null when there was none). The page is one statement, kept
 * within the page budget unless `opts.budget` is false (the server's own rendering); with `params.total` a count of every
 * match joins it in one batch. Rows the page keeps that were over their share of the budget are read by id after it.
 */
export async function listEntryRecords(
  ctx: Ctx, collection: string, params: ListParams, pre?: Collection | null, opts: { budget?: boolean } = {},
): Promise<ListResult> {
  const c = await getCollection(ctx, collection, pre);
  const now = ctx.now().toISOString();
  const q = buildListQuery(c, params, ctx.role, now, opts.budget === false ? { budget: null } : {});
  const page = ctx.db.prepare(q.sql).bind(...q.binds);
  const budget = q.budget;
  const { rows, hasMore, total } = await runPage<Omit<ListRow, "fdata"> & { fdata: string | null; cost?: number }>(
    ctx.db, page, q.limit, params.total ? () => ctx.db.prepare(q.countSql).bind(...q.binds) : undefined,
    budget === null ? undefined : (r) => keptWithin(r.map((x) => x.cost ?? 0), budget),
  );
  // Rows over their share of the budget came without their data: read the ones the page keeps by id. A row gone since the
  // page statement drops out.
  const missing = rows.filter((r) => r.fdata === null).map((r) => r.id);
  const byId = new Map(missing.length
    ? (await ctx.db.prepare(q.rowsSql).bind(JSON.stringify(missing)).all<ListRow>()).results.map((r) => [r.id, r])
    : []);
  const items = rows.flatMap((r): ListRow[] => r.fdata !== null ? [{ ...r, fdata: r.fdata }] : byId.has(r.id) ? [byId.get(r.id)!] : []);
  return {
    items: items.map((r) => toListRecord(r, q.projected)), limit: q.limit, offset: q.offset, hasMore,
    ...(hasMore && { nextOffset: q.offset + items.length }), ...(total !== undefined && { total }),
  };
}

export async function getSingle(ctx: Ctx, collection: string): Promise<EntryRecord> {
  const t = await targetOf(ctx, collection, null, undefined);
  assertSingle(liveCollection(t, collection), "GET /api/<name>");
  return getEntryRecord(ctx, collection, null, t);
}

/** Media / referenced entries in `refs` that do not exist (or are trashed, or live in the wrong collection), from lookups that cover them. */
export function refIssues(refs: ValidateResult["refs"], lk: RefLookups): Issue[] {
  const issues: Issue[] = [];
  const at = (paths: string[] | undefined, message: string, expected: string, received: string) => {
    for (const path of paths ?? ["data"]) issues.push({ path, message, expected, received });
  };
  for (const id of refs.media) {
    if (!lk.media.has(id)) at(refs.paths.media[id], "media not found (missing or in trash)", "existing media id", id);
  }
  // The type rule: an image field takes images only; a file field takes any file, limited by its `accept`.
  for (const use of refs.uses) {
    const m = lk.media.get(use.id);
    if (!m) continue; // reported above
    if (use.kind === "image" && !m.mimeType.startsWith("image/")) {
      issues.push({ path: use.path, message: NOT_IMAGE, expected: "image media id", received: m.mimeType });
    } else if (use.kind === "file" && use.accept && !acceptMatches(use.accept, m.mimeType, m.filename)) {
      issues.push({
        path: use.path, message: `media does not match the field's accept list (${use.accept.join(", ")})`,
        expected: `media of type ${use.accept.join(" or ")}`, received: `${m.mimeType} (${m.filename})`,
      });
    }
  }
  for (const ref of refs.entries) {
    const row = lk.entries.get(ref.id);
    const paths = refs.paths.entries[`${ref.collection}/${ref.id}`];
    const expected = `existing entry id in "${ref.collection}"`;
    if (!row || row.entryDeleted || row.collectionDeleted) at(paths, "referenced entry not found (missing or in trash)", expected, ref.id);
    else if (row.collection !== ref.collection) at(paths, `referenced entry belongs to "${row.collection}"`, expected, ref.id);
  }
  return issues;
}

/** Why the public cannot see a referenced entry: the state to name in a warning, or null when it can (the canRead rule). */
function hiddenState(e: RefEntry, now: string): string | null {
  if (!e.collectionPublic) return "in a collection that is not public";
  if (e.status !== "published" || e.publishedAt === null) return "draft";
  if (e.publishedAt > now) return `scheduled for ${e.publishedAt}`;
  if (e.unpublishAt !== null && e.unpublishAt <= now) return `unpublished since ${e.unpublishAt}`;
  return null;
}

/**
 * Warnings for a published entry whose data points at live entries the public cannot see (draft, scheduled, expired or in a
 * collection that is not public; the same rule as canRead for the public). One per path. Missing and trashed targets are
 * reference issues, not warnings, and `selfId` (the entry being written) is never named.
 */
export function draftRefWarnings(refs: ValidateResult["refs"], lk: RefLookups, now: string, selfId: string): string[] {
  const warnings: string[] = [];
  for (const ref of refs.entries) {
    const e = lk.entries.get(ref.id);
    if (!e || e.entryDeleted || e.collectionDeleted || ref.id === selfId) continue;
    const state = hiddenState(e, now);
    if (state === null) continue;
    for (const path of new Set(refs.paths.entries[`${ref.collection}/${ref.id}`] ?? [])) {
      warnings.push(`${path} points at ${ref.id}, which the public cannot see (${state}), so public pages show nothing for it.`);
    }
  }
  return warnings;
}

/** The users presenting a written entry may name: its creator, the caller (who may become its last editor) and its last editor. */
const people = (ctx: Ctx, row: EntryRow | null): (string | null)[] =>
  [row?.created_by ?? null, ctx.user?.id ?? null, row?.updated_by ?? null];

/** What presenting `data` after the write looks up (see presentIds), plus `users`. */
function shownIds(ctx: Ctx, c: Collection, data: Record<string, unknown>, users: (string | null)[]): LookupIds {
  const ids = presentIds(c.fields, data);
  return { media: ids.media, entries: ids.entries, users };
}

/**
 * The one D1 trip of a checked write before it saves: the media and entries `refs` name, what presenting the stored data
 * will show, the user names and the unique values. `store` is the data to be stored; null when validation already
 * failed, so no unique value is checked (the caller throws before it would read them).
 */
async function checkBatch(
  ctx: Ctx, c: Collection, refs: ValidateResult["refs"] | undefined,
  store: { data: Record<string, unknown>; selfId: string } | null, users: (string | null)[],
): Promise<{ lookups: RefLookups; unique: D1Result[] }> {
  const shown = store ? shownIds(ctx, c, store.data, users) : { media: [], entries: [], users };
  const ids: LookupIds = {
    media: [...(refs?.media ?? []), ...shown.media],
    entries: [...(refs?.entries.map((r) => r.id) ?? []), ...shown.entries],
    users,
  };
  const unique = store ? uniqueStatements(ctx.db, c, store.data, store.selfId) : [];
  if (unique.length === 0) return { lookups: await loadLookups(ctx, ids), unique: [] };
  const results = await ctx.db.batch([...lookupStatements(ctx.db, ids), ...unique]);
  return { lookups: readLookups(results.slice(0, 3)), unique: results.slice(3) };
}

function parseSlug(slug: unknown): { value: string | null; issues: Issue[] } {
  if (slug === null || slug === undefined) return { value: null, issues: [] };
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    return { value: null, issues: [{ path: "slug", message: "invalid slug", expected: SLUG_RE.source, received: slug }] };
  }
  return { value: slug, issues: [] };
}

/** A date-time entry property (`publishedAt`, `unpublishAt`), normalized to UTC; null and undefined give null. */
function parseDateTime(v: unknown, name: "publishedAt" | "unpublishAt"): { value: string | null; issues: Issue[] } {
  if (v === undefined || v === null) return { value: null, issues: [] };
  const r = validateData([{ name, type: "datetime" }], { [name]: v }, { enforceRequired: false });
  return {
    value: (r.data[name] as string | undefined) ?? null,
    issues: r.issues.map(i => ({ ...i, path: name })),
  };
}
const parsePublishedAt = (v: unknown) => parseDateTime(v, "publishedAt");
const parseUnpublishAt = (v: unknown) => parseDateTime(v, "unpublishAt");

/** unpublishAt must come after publishedAt, or the entry would be hidden before (or as soon as) it appears. */
function windowIssues(publishedAt: string | null, unpublishAt: string | null): Issue[] {
  if (publishedAt === null || unpublishAt === null || unpublishAt > publishedAt) return [];
  return [{
    path: "unpublishAt", message: `must be later than publishedAt (${publishedAt})`,
    expected: `a date-time after ${publishedAt}, or null`, received: unpublishAt,
  }];
}
/** Publishing with an unpublishAt already behind us would report "published" for an entry nobody can see. */
function passedIssues(unpublishAt: string | null, now: string): Issue[] {
  if (unpublishAt === null || unpublishAt > now) return [];
  return [{ path: "unpublishAt", message: `has already passed (${unpublishAt})`, expected: `a date-time after ${now}, or null`, received: unpublishAt }];
}
const NOT_IMAGE = "media is not an image";
const NOT_IMAGE_HINT = `An image field holds a file that is not an image: change the field's type to "file" (update_collection). A file field accepts any file and no entry data changes.`;
const WINDOW_HINT = "Set unpublishAt later than publishedAt and than now, or clear it with null.";
const invalidWindow = (issues: Issue[]): FemtoError =>
  issues.some((i) => i.path === "unpublishAt") && issues.every((i) => i.path === "unpublishAt")
    ? new FemtoError("validation_failed", "Invalid input", { issues, hint: WINDOW_HINT })
    : issues.some((i) => i.message === NOT_IMAGE)
      ? new FemtoError("validation_failed", "Invalid input", { issues, hint: NOT_IMAGE_HINT })
      : invalid(issues);

/**
 * Former-slug bookkeeping for an entry whose slug goes from `from` to `to`, run in the same batch right after the write:
 * the slug it takes loses its former row (the holder wins), and the slug it leaves points at it. Each statement applies
 * only if the write did (the entry now holds `to`), so a guarded write that changed nothing records nothing.
 */
export function formerSlugStatements(ctx: Ctx, c: Collection, entryId: string, from: string | null, to: string | null): D1PreparedStatement[] {
  if (from === to) return [];
  const applied = "EXISTS (SELECT 1 FROM entries WHERE id = ? AND slug IS ?)";
  const out: D1PreparedStatement[] = [];
  if (to !== null) {
    out.push(ctx.db.prepare(`DELETE FROM entry_former_slugs WHERE collection_id = ? AND slug = ? AND ${applied}`).bind(c.id, to, entryId, to));
  }
  if (from !== null) {
    out.push(ctx.db
      .prepare(
        `INSERT INTO entry_former_slugs (collection_id, slug, entry_id, replaced_at) SELECT ?, ?, ?, ? WHERE ${applied} ` +
          "ON CONFLICT(collection_id, slug) DO UPDATE SET entry_id = excluded.entry_id, replaced_at = excluded.replaced_at",
      )
      .bind(c.id, from, entryId, ctx.now().toISOString(), entryId, to));
  }
  return out;
}

// Normalized schema fields plus stored keys the schema no longer knows (kept untouched, R1).
function persistable(fields: FieldDef[], normalized: Record<string, unknown>, stored: Record<string, unknown>) {
  const names = new Set(fields.map(f => f.name));
  const kept = Object.fromEntries(Object.entries(stored).filter(([k]) => !names.has(k)));
  return { ...kept, ...normalized };
}

/** Maps a UNIQUE violation to `conflict`. For slugs it looks up the holder so the hint can say whether it is in the trash. */
async function conflictFrom(ctx: Ctx, e: unknown, c: Collection, slug: string | null, selfId: string): Promise<unknown> {
  const msg = e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}` : "";
  if (!/UNIQUE constraint failed/i.test(msg)) return e;
  if (!/slug/i.test(msg)) return new FemtoError("conflict", "An entry with the same id already exists");
  const holder = await ctx.db
    .prepare("SELECT deleted_at FROM entries WHERE collection_id = ? AND slug = ? AND id != ?")
    .bind(c.id, slug, selfId).first<{ deleted_at: string | null }>();
  return new FemtoError("conflict", `slug "${slug}" is already in use in collection "${c.name}"`, {
    hint: holder?.deleted_at
      ? "That slug is used by an entry in the trash. Call restore_from_trash to bring it back, empty the trash, or use a different slug."
      : "Use a different slug.",
  });
}

/** The last statement of every write batch: the saved row, so nothing is read after the write. */
const savedRow = (ctx: Ctx, id: string) => ctx.db.prepare("SELECT * FROM entries WHERE id = ?").bind(id);
const savedRecord = (result: D1Result): EntryRecord => toRecord(result.results[0] as EntryRow);

/** `pre`: the Target of (collection, null), so a single collection's existing entry is known. */
export async function createEntry(ctx: Ctx, collection: string, input: EntryInput, pre?: Target): Promise<EntryRecord> {
  const status: Status = input.status ?? "draft";
  assertCanCreate(ctx, status);
  const t = await targetOf(ctx, collection, null, pre);
  const c = liveCollection(t, collection);
  if (c.kind === "single" && t.row) {
    throw new FemtoError("conflict", `Single collection "${c.name}" already has an entry`, {
      hint: "For a single collection, use PUT /api/<name>.",
    });
  }
  const slug = parseSlug(input.slug);
  const pubAt = parsePublishedAt(input.publishedAt);
  const unpubAt = parseUnpublishAt(input.unpublishAt);
  const v = validateData(c.fields, input.data ?? {}, { enforceRequired: status === "published" });
  const now = ctx.now().toISOString();
  const publishedAt = pubAt.value ?? (status === "published" ? now : null);
  const issues = [
    ...slug.issues, ...pubAt.issues, ...unpubAt.issues, ...(pubAt.issues.length || unpubAt.issues.length ? [] : windowIssues(publishedAt, unpubAt.value)),
    ...v.issues,
  ];
  const id = newId("e");
  const { lookups, unique } = await checkBatch(ctx, c, v.refs, issues.length ? null : { data: v.data, selfId: id }, people(ctx, null));
  issues.push(...refIssues(v.refs, lookups));
  if (issues.length) throw invalidWindow(issues);
  throwUniqueIssues(c, v.data, unique);

  const guard = uniqueGuard(c, v.data, id);
  let results: D1Result[];
  try {
    const insert = ctx.db
      .prepare(
        "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at, unpublish_at, created_by, updated_by) " +
          `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard ? guard.sql : "1"}`,
      )
      .bind(
        id, c.id, slug.value, status, JSON.stringify(v.data), now, now, publishedAt, unpubAt.value, ctx.user?.id ?? null, ctx.user?.id ?? null,
        ...(guard?.binds ?? []),
      );
    results = await ctx.db.batch([insert, ...formerSlugStatements(ctx, c, id, null, slug.value), savedRow(ctx, id)]);
  } catch (e) {
    throw await conflictFrom(ctx, e, c, slug.value, id);
  }
  if (results[0]!.meta.changes === 0) throw uniqueTakenWhileSaving();
  return written(savedRecord(results.at(-1)!), c, lookups, status === "published" ? draftRefWarnings(v.refs, lookups, now, id) : []);
}

export interface Change {
  data: Record<string, unknown>; status: Status; slug: string | null; publishedAt: string | null; unpublishAt: string | null;
}

/** A guarded UPDATE changed no row: the entry's status changed (or it was trashed) after it was read. */
export const changedWhileSaving = (): FemtoError =>
  new FemtoError("conflict", "The entry changed while it was being saved", {
    hint: "The entry changed while saving; read it again and retry.",
  });

/**
 * Saves a content change of `row` in one batch: the revision of `row` (when the content changes), the UPDATE and the
 * version bump. The UPDATE (and the revision INSERT) only apply while the entry is still exactly `row` (status, trash
 * state and content), so a concurrent publish/unpublish cannot be undone and a concurrent edit is never overwritten
 * (not even by a save that changes nothing): the later save gets `changedWhileSaving`.
 *
 * `checked` holds the lookups of the write's check batch; such a write also guards its unique values. Null for the one
 * write that checks nothing (unpublish): no unique guard, and the lookups for presenting it ride at the end of this batch.
 * `refs`: the references of all of `ch.data`; a published result warns about those the public cannot see.
 */
async function saveRow(
  ctx: Ctx, c: Collection, row: EntryRow, ch: Change, checked: RefLookups | null, refs?: ValidateResult["refs"],
): Promise<EntryRecord> {
  const guard = checked ? uniqueGuard(c, ch.data, row.id) : null;
  const revision = revisionStatements(ctx, row, ch, guard);
  // Publishing answers any review request (CASE); edits and unpublishing leave the flag as it is.
  // updated_by moves only when the content changes, so it keeps naming who wrote what is stored.
  const update = ctx.db
    .prepare(
      "UPDATE entries SET slug = ?, status = ?, data = ?, published_at = ?, unpublish_at = ?, updated_at = ?, " +
        "updated_by = CASE WHEN ? THEN ? ELSE updated_by END, " +
        "review_requested_at = CASE WHEN ? = 'published' THEN NULL ELSE review_requested_at END " +
        "WHERE id = ? AND status = ? AND deleted_at IS NULL AND data = ? AND slug IS ? AND published_at IS ? AND unpublish_at IS ?" +
        (guard ? ` AND ${guard.sql}` : ""),
    )
    .bind(
      ch.slug, ch.status, JSON.stringify(ch.data), ch.publishedAt, ch.unpublishAt, ctx.now().toISOString(),
      revision.length > 0 ? 1 : 0, ctx.user?.id ?? null, ch.status,
      row.id, row.status, row.data, row.slug, row.published_at, row.unpublish_at,
      ...(guard?.binds ?? []),
    );
  const lookups = checked ? [] : lookupStatements(ctx.db, shownIds(ctx, c, ch.data, people(ctx, row)));
  let results: D1Result[];
  try {
    // The revision statements come first, so they see the row as it was before the UPDATE; the saved row comes last.
    results = await ctx.db.batch([
      ...revision, update, ...formerSlugStatements(ctx, c, row.id, row.slug, ch.slug), ...lookups, savedRow(ctx, row.id),
    ]);
  } catch (e) {
    throw await conflictFrom(ctx, e, c, ch.slug, row.id);
  }
  if (results[revision.length]!.meta.changes === 0) throw changedWhileSaving();
  const warnings = checked && refs && ch.status === "published" ? draftRefWarnings(refs, checked, ctx.now().toISOString(), row.id) : [];
  return written(savedRecord(results.at(-1)!), c, checked ?? readLookups(results.slice(-1 - lookups.length, -1)), warnings);
}

const storedData = (row: EntryRow) => JSON.parse(row.data) as Record<string, unknown>;

export async function updateEntry(
  ctx: Ctx, collection: string, idOrSlug: string, patch: EntryPatch, pre?: Target,
): Promise<EntryRecord> {
  const { c, row } = await writeTarget(ctx, collection, idOrSlug, pre);
  assertCanEdit(ctx, owned(row));
  const stored = storedData(row);

  const slug = patch.slug === undefined ? { value: row.slug, issues: [] } : parseSlug(patch.slug);
  const pubAt = patch.publishedAt === undefined ? { value: row.published_at, issues: [] } : parsePublishedAt(patch.publishedAt);
  const unpubAt = patch.unpublishAt === undefined ? { value: row.unpublish_at, issues: [] } : parseUnpublishAt(patch.unpublishAt);
  const issues: Issue[] = [...slug.issues, ...pubAt.issues, ...unpubAt.issues];
  if (!pubAt.issues.length && !unpubAt.issues.length) issues.push(...windowIssues(pubAt.value, unpubAt.value));
  // A published entry without a publish time would be hidden from the public for good (see canRead).
  const clearsPublishTime = row.status === "published" && patch.publishedAt === null;
  if (clearsPublishTime) {
    issues.push({ path: "publishedAt", message: "a published entry needs a publish time", expected: "a date-time", received: null });
  }

  // (a) the incoming patch alone: unknown keys and types. Refs are only checked for what is being written.
  let patchData: Record<string, unknown> = {};
  let patchRefs: ValidateResult["refs"] | undefined;
  if (patch.data !== undefined) {
    const p = validateData(c.fields, patch.data, { enforceRequired: false, applyDefaults: false });
    issues.push(...p.issues);
    patchRefs = p.refs;
    if (isObject(patch.data)) patchData = patch.data;
  }

  // (b) merged over stored, schema fields only. Defaults apply on create only, so a field cleared
  // earlier (null, R8) stays absent; raw patch values are merged so the patch's own defaults don't leak in.
  const merged = validateData(c.fields, { ...stored, ...patchData }, {
    enforceRequired: row.status === "published", ignoreUnknown: true, applyDefaults: false,
  });
  const data = persistable(c.fields, merged.data, stored);
  const known = issues.length === 0 && merged.issues.length === 0;
  const { lookups, unique } = await checkBatch(ctx, c, patchRefs, known ? { data, selfId: row.id } : null, people(ctx, row));

  // Throw order: (a) with the refs it writes, then (b), then unique values.
  if (patchRefs) issues.push(...refIssues(patchRefs, lookups));
  if (issues.length) {
    throw clearsPublishTime
      ? new FemtoError("validation_failed", "Invalid input", {
        issues, hint: "Set a date for publishedAt, or unpublish the entry first.",
      })
      : invalidWindow(issues);
  }
  if (merged.issues.length) throw invalid(merged.issues);
  throwUniqueIssues(c, data, unique);

  return saveRow(ctx, c, row, {
    data, status: row.status, slug: slug.value, publishedAt: pubAt.value, unpublishAt: unpubAt.value,
  }, lookups, merged.refs);
}

/**
 * `opts.publishedAt` sets the publication time (a future time schedules the entry); without it an existing one is kept.
 * `opts.unpublishAt` sets when it stops being shown (null clears it); without it the stored one is kept.
 */
export async function publishEntry(
  ctx: Ctx, collection: string, idOrSlug: string, opts?: { publishedAt?: string; unpublishAt?: string | null }, pre?: Target,
): Promise<EntryRecord> {
  const { c, row } = await writeTarget(ctx, collection, idOrSlug, pre, assertCanPublish);
  const stored = storedData(row);
  const pubAt = parsePublishedAt(opts?.publishedAt);
  const unpubAt = opts?.unpublishAt === undefined ? { value: row.unpublish_at, issues: [] } : parseUnpublishAt(opts.unpublishAt);
  const now = ctx.now().toISOString();
  const publishedAt = pubAt.value ?? row.published_at ?? now;
  const v = validateData(c.fields, stored, { enforceRequired: true, ignoreUnknown: true, applyDefaults: false });
  const window = pubAt.issues.length || unpubAt.issues.length ? [] : windowIssues(publishedAt, unpubAt.value);
  const issues = [
    ...pubAt.issues, ...unpubAt.issues, ...window, ...(window.length ? [] : passedIssues(unpubAt.value, now)),
    ...v.issues,
  ];
  const data = persistable(c.fields, v.data, stored);
  const { lookups, unique } = await checkBatch(ctx, c, v.refs, issues.length ? null : { data, selfId: row.id }, people(ctx, row));
  issues.push(...refIssues(v.refs, lookups));
  if (issues.length) throw invalidWindow(issues);
  throwUniqueIssues(c, data, unique);
  return saveRow(ctx, c, row, { data, status: "published", slug: row.slug, publishedAt, unpublishAt: unpubAt.value }, lookups, v.refs);
}

export async function unpublishEntry(ctx: Ctx, collection: string, idOrSlug: string, pre?: Target): Promise<EntryRecord> {
  const { c, row } = await writeTarget(ctx, collection, idOrSlug, pre, assertCanPublish);
  return saveRow(ctx, c, row, {
    data: storedData(row), status: "draft", slug: row.slug, publishedAt: row.published_at, unpublishAt: row.unpublish_at,
  }, null); // unpublishing does not check the data, so a duplicate from before `unique` never blocks it
}

/** Sets or clears the review flag on a draft. Not an edit of the content, so only the content version moves. */
async function setReviewFlag(
  ctx: Ctx, collection: string, idOrSlug: string, requested: boolean, pre: Target | undefined,
): Promise<EntryRecord> {
  const { c, row } = await writeTarget(ctx, collection, idOrSlug, pre);
  assertCanEdit(ctx, owned(row));
  if (row.status !== "draft") {
    throw requested
      ? new FemtoError("bad_request", `Entry "${idOrSlug}" is published, so it cannot be sent for review`, {
        hint: "Only drafts can be sent for review.",
      })
      : new FemtoError("bad_request", `Entry "${idOrSlug}" is published, so it has no review request to withdraw`, {
        hint: "Only drafts can have a review request.",
      });
  }
  const shown = shownIds(ctx, c, storedData(row), people(ctx, row));
  if ((row.review_requested_at !== null) === requested) return written(toRecord(row), c, await loadLookups(ctx, shown));
  // The lookups for presenting the entry ride in the same batch, after the UPDATE; the saved row comes last.
  const [res, ...rest] = await ctx.db.batch([
    ctx.db
      .prepare("UPDATE entries SET review_requested_at = ? WHERE id = ? AND status = 'draft' AND deleted_at IS NULL")
      .bind(requested ? ctx.now().toISOString() : null, row.id),
    ...lookupStatements(ctx.db, shown),
    savedRow(ctx, row.id),
  ]);
  if (res!.meta.changes === 0) throw changedWhileSaving();
  return written(savedRecord(rest.at(-1)!), c, readLookups(rest.slice(0, -1)));
}

/** Asks someone who can publish to look at this draft. The entry stays a draft; publishing clears the flag. */
export const requestReview = (ctx: Ctx, collection: string, idOrSlug: string, pre?: Target) =>
  setReviewFlag(ctx, collection, idOrSlug, true, pre);
export const withdrawReview = (ctx: Ctx, collection: string, idOrSlug: string, pre?: Target) =>
  setReviewFlag(ctx, collection, idOrSlug, false, pre);

/** `pre`: the Target of (collection, null). */
export async function putSingle(
  ctx: Ctx, collection: string, input: { data: unknown; status?: Status }, pre?: Target,
): Promise<EntryRecord> {
  assertStaff(ctx);
  const t = await targetOf(ctx, collection, null, pre);
  const c = liveCollection(t, collection);
  assertSingle(c, "PUT /api/<name>");
  const row = t.row;
  // No entry: the create rule (createEntry checks it). An entry: the edit rule for its status, plus publish to change the status.
  if (!row) return createEntry(ctx, collection, { data: input.data, status: input.status }, t);
  assertCanEdit(ctx, owned(row));
  if (input.status !== undefined && input.status !== row.status) assertCanPublish(ctx);

  const status = input.status ?? row.status;
  const v = validateData(c.fields, input.data, { enforceRequired: status === "published", applyDefaults: false });
  const data = persistable(c.fields, v.data, storedData(row));
  const { lookups, unique } = await checkBatch(ctx, c, v.refs, v.issues.length ? null : { data, selfId: row.id }, people(ctx, row));
  const issues = [...v.issues, ...refIssues(v.refs, lookups)];
  if (issues.length) throw invalidWindow(issues);
  throwUniqueIssues(c, data, unique);
  return saveRow(ctx, c, row, {
    data, status, slug: row.slug,
    publishedAt: row.published_at ?? (status === "published" ? ctx.now().toISOString() : null), unpublishAt: row.unpublish_at,
  }, lookups, v.refs);
}

/**
 * Puts a revision's data, slug and publishedAt (when it has one, together with its unpublishAt) back on the entry. The
 * status stays as it is, but the restored dates come with it, so a future publishedAt hides a published entry again until then. It needs the
 * right to edit the entry as it is now. It is a save like any other: validated against today's collection, and the current state is kept as a revision (restoring that one undoes it).
 */
export async function restoreRevision(
  ctx: Ctx, collection: string, idOrSlug: string, revisionId: string, pre?: Target,
): Promise<EntryRecord> {
  assertStaff(ctx);
  const t = await targetOf(ctx, collection, idOrSlug, pre);
  const c = liveCollection(t, collection);
  // An entry in the trash is not in the Target: only then is it looked up again, to say so.
  const row = t.row ?? (await entryRowWithTrash(ctx, c, idOrSlug));
  if (row.deleted_at !== null) {
    throw new FemtoError("not_found", `Entry "${idOrSlug}" is in the trash, so its revisions cannot be restored`, {
      hint: "Restore the entry from the trash first (restore_from_trash), then restore the revision.",
    });
  }
  assertCanEdit(ctx, owned(row));
  const rev = await revisionRow(ctx, row, revisionId);
  const stored = JSON.parse(rev.data) as Record<string, unknown>;
  const v = validateData(c.fields, stored, { enforceRequired: row.status === "published", ignoreUnknown: true, applyDefaults: false });
  const publishedAt = rev.published_at ?? row.published_at;
  const unpublishAt = rev.published_at !== null ? rev.unpublish_at : row.unpublish_at;
  const window = windowIssues(publishedAt, unpublishAt);
  const data = persistable(c.fields, v.data, stored);
  const known = v.issues.length === 0 && window.length === 0;
  const { lookups, unique } = await checkBatch(ctx, c, v.refs, known ? { data, selfId: row.id } : null, people(ctx, row));

  // Throw order: the data with its refs, then the dates, then unique values.
  const missing = refIssues(v.refs, lookups);
  if (v.issues.length || missing.length) {
    const hints = [
      missing.some((i) => i.message.startsWith("media not found") || i.message.startsWith("referenced entry"))
        ? "The revision uses media or entries that are missing or in the trash. Restore them from the trash first (restore_from_trash), or pick another revision." : "",
      missing.some((i) => i.message === NOT_IMAGE) ? NOT_IMAGE_HINT : "",
    ].filter(Boolean);
    throw new FemtoError("validation_failed", "Invalid input", {
      issues: [...v.issues, ...missing], ...(hints.length ? { hint: hints.join(" ") } : {}),
    });
  }
  if (window.length) throw invalidWindow(window);
  throwUniqueIssues(c, data, unique);
  return saveRow(ctx, c, row, { data, status: row.status, slug: rev.slug, publishedAt, unpublishAt }, lookups, v.refs);
}
