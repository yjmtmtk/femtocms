import { assertCanAskStatus, assertCanCreate, assertCanEdit, assertCanPublish, assertStaffIn, submitterCreateDenied } from "./access";
import { entryAction, entryLabel, logRows, type Action, type ActivityRow } from "./activity";
import { balanceAssertion, guardRefusal, ledgerIssues, ledgerOf, lineOf, touchedGroups } from "./balance";
import {
  collectionFrom, collectionStatement, definitionGuardOf, getCollection, memoMark,
  rememberCollection, settleHidden, toCollection, type CollectionRow,
} from "./collections";
import type { Ctx } from "./context";
import { d1ErrorText, isUniqueViolation } from "./d1";
import { assertKnownKeys, collectionNotFound, entryNotFound, FemtoError } from "./errors";
import { newId } from "./ids";
import {
  loadLookups, lookupStatements, noLookups, presentIds, readLookups, type LookupIds, type RefEntry, type RefLookups,
} from "./lookups";
import { addedMediaIssues, assertAddableMedia, MEDIA_NOT_FOUND, mediaOfCollectionSql, mediaOpenSql } from "./media-access";
import { buildListQuery, runPage, type ListParams } from "./query";
import { capsOf } from "./plan";
import { entryRowWithTrash, revisionRow, revisionStatements, sameContent } from "./revisions";
import { foundBy, holderReadable, readRoleIn, readsDraftOf, roleIn, seesDraftsOf, viewerIn } from "./role-table";
import type { Collection, EntryRecord, Status } from "./types";
import { uniqueIssues, uniqueStatements, uniqueTakenWhileSaving } from "./unique";
import { validateData, type ValidateResult } from "./validate";
import {
  goneFields, invalidWindow, NOT_IMAGE, NOT_IMAGE_HINT, owned, refIssues, startWrite, storedData, windowIssues, writeStatements,
  type PlannedWrite, type PlanStart,
} from "./write-plan";

export interface EntryRow {
  id: string; collection_id: string; slug: string | null; status: Status; data: string;
  created_at: string; updated_at: string; published_at: string | null; unpublish_at: string | null; deleted_at: string | null;
  created_by: string | null; updated_by: string | null; review_requested_at: string | null;
}

export interface EntryInput { data?: unknown; slug?: string | null; status?: Status; publishedAt?: string; unpublishAt?: string | null }
export interface EntryPatch { data?: unknown; slug?: string | null; publishedAt?: string; unpublishAt?: string | null }
export interface PublishOpts { publishedAt?: string; unpublishAt?: string | null }

/**
 * What each single write takes (the bodies of POST, PATCH and PUT and of publish). Any other property is refused with
 * 422 like a batch item's, once the caller, the collection and the entry are known: `{"title":"x"}` without `data` never
 * saves an empty draft, and a misspelled key is never dropped.
 */
const KEYS = {
  create: ["data", "slug", "status", "publishedAt", "unpublishAt"],
  edit: ["data", "slug", "publishedAt", "unpublishAt"],
  put: ["data", "status"],
  publish: ["publishedAt", "unpublishAt"],
} as const;
// The usual mistake is a field value at the top level ({"title": "x"}), so bodies that take data say where it goes.
const DATA_HINT = 'Field values go inside data, e.g. {"data": {"title": "..."}}.';
const knownKeys = (input: object, keys: readonly string[]) =>
  assertKnownKeys(input as Record<string, unknown>, keys, keys.includes("data") ? DATA_HINT : undefined);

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

/** The Target's collection, or the unknown collection's answer (a hidden non-public one too: foundBy). */
function liveCollection(ctx: Ctx, t: Target, name: string): Collection {
  const c = foundBy(ctx, name, t.collection);
  if (!c) throw collectionNotFound(name);
  return c;
}

function liveRow(t: Target, c: Collection, idOrSlug: string): EntryRow {
  if (!t.row) throw entryNotFound(c.name, idOrSlug);
  return t.row;
}

/**
 * Writes: a collection where the caller has no role, then readers and the public are turned away before anything about the
 * collection is told (`check`, assertStaffIn by default: both in that order; a hidden name, read first by settleHidden, is
 * judged as an unknown one), then a missing collection, then a missing entry or one the caller cannot read (canRead). The
 * caller then checks the edit rule.
 */
async function writeTarget(
  ctx: Ctx, collection: string, idOrSlug: string, pre: Target | undefined,
  check: (ctx: Ctx, collection: string) => unknown = assertStaffIn,
): Promise<{ c: Collection; row: EntryRow }> {
  await settleHidden(ctx, collection);
  check(ctx, collection);
  const t = await targetOf(ctx, collection, idOrSlug, pre);
  const c = liveCollection(ctx, t, collection);
  const row = liveRow(t, c, idOrSlug);
  // An entry the caller cannot read (a contributor and another's draft) is not there for its writes either.
  if (!canRead(ctx, c, readFacts(row))) throw entryNotFound(c.name, idOrSlug);
  return { c, row };
}

function assertSingle(c: Collection, verb: string): void {
  if (c.kind !== "single") {
    throw new FemtoError("bad_request", `Collection "${c.name}" is not a single collection, so ${verb} cannot be used`, {
      hint: "For a list collection, use GET /api/<name>/<idOrSlug>.",
    });
  }
}

// Public may read published entries of public collections; reader: published of any; a contributor: published entries and
// the drafts its user created; editors and above: everything. The role is the one the caller reads this collection with
// (readRoleIn): where a user's table gives no role, and for a submitter, it is "public". A published entry whose
// publishedAt is still in the future (scheduled) stays hidden from readers and the public until then, and one whose
// unpublishAt has passed (expired) is hidden from then on.
export function canRead(
  ctx: Ctx, c: Pick<Collection, "name" | "public">,
  row: { status: Status; publishedAt: string | null; unpublishAt: string | null; createdBy: string | null },
): boolean {
  const drafts = seesDraftsOf(ctx, c.name);
  if (drafts !== "none") return readsDraftOf(drafts, ctx.user?.id, row);
  if (readRoleIn(ctx, c.name) === "public" && !c.public) return false;
  const now = ctx.now().toISOString();
  return row.status === "published" && row.publishedAt !== null && row.publishedAt <= now && (row.unpublishAt === null || row.unpublishAt > now);
}

/** What canRead reads of a stored row. */
export const readFacts = (r: Pick<EntryRow, "status" | "published_at" | "unpublish_at" | "created_by">) =>
  ({ status: r.status, publishedAt: r.published_at, unpublishAt: r.unpublish_at, createdBy: r.created_by });

// The collection's columns come aliased c_*, so they do not shadow the entry's.
const WITH_COLLECTIONS_SQL =
  "SELECT e.*, c.id AS c_id, c.name AS c_name, c.label AS c_label, c.description AS c_description, c.kind AS c_kind, " +
  "c.public AS c_public, c.restricted AS c_restricted, c.href AS c_href, c.fields AS c_fields, c.created_at AS c_created_at, c.updated_at AS c_updated_at " +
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
        restricted: r.c_restricted, href: r.c_href, fields: r.c_fields, created_at: r.c_created_at, updated_at: r.c_updated_at, deleted_at: null,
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
  const c = liveCollection(ctx, t, collection);
  const label = idOrSlug ?? collection;
  if (readRoleIn(ctx, c.name) === "public" && !c.public) throw entryNotFound(collection, label);
  const row = t.row ?? (idOrSlug === null ? null : t.formerRow);
  if (!row || !canRead(ctx, c, readFacts(row))) throw entryNotFound(collection, label);
  return toRecord(row);
}

/**
 * A page of a list. `hasMore`: a next page exists; then `nextOffset` (= offset + items.length) is where it starts. `total`
 * (every match counted) only when the caller asked for it.
 */
export interface ListResult { items: EntryRecord[]; limit: number; offset: number; hasMore: boolean; nextOffset?: number; total?: number }

/**
 * Lists entries with the same visibility rules as single reads. Returns full records (field selection is a presentation
 * concern, but with `fields` only the named fields are read). `pre`: the collection the caller already read (null when
 * there was none). `limit` goes up to the site's list max (plan.ts). The page is one statement; with `params.total` a count
 * of every match joins it in one batch.
 */
export async function listEntryRecords(ctx: Ctx, collection: string, params: ListParams, pre?: Collection | null): Promise<ListResult> {
  const c = await getCollection(ctx, collection, pre);
  assertCanAskStatus(ctx, c, params.status);
  const now = ctx.now().toISOString();
  const q = buildListQuery(c, params, viewerIn(ctx, c.name), now, capsOf(ctx.env).list);
  const page = ctx.db.prepare(q.sql).bind(...q.binds);
  const { rows, hasMore, total } = await runPage<ListRow>(
    ctx.db, page, q.limit, params.total ? () => ctx.db.prepare(q.countSql).bind(...q.binds) : undefined,
  );
  return {
    items: rows.map((r) => toListRecord(r, q.projected)), limit: q.limit, offset: q.offset, hasMore,
    ...(hasMore && { nextOffset: q.offset + rows.length }), ...(total !== undefined && { total }),
  };
}

export async function getSingle(ctx: Ctx, collection: string): Promise<EntryRecord> {
  const t = await targetOf(ctx, collection, null, undefined);
  assertSingle(liveCollection(ctx, t, collection), "GET /api/<name>");
  return getEntryRecord(ctx, collection, null, t);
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
  // An entry of `c` holds public files and files private to `c`, whoever writes: any other id is a miss.
  const media = mediaOfCollectionSql(c.name);
  if (unique.length === 0) return { lookups: await loadLookups(ctx, ids, media), unique: [] };
  const results = await ctx.db.batch([...lookupStatements(ctx.db, ids, media), ...unique]);
  return { lookups: readLookups(results.slice(0, 3)), unique: results.slice(3) };
}

/** The hint of a slug taken by an entry in the trash. */
const SLUG_IN_TRASH_HINT = "That slug is held by an entry in the trash. Use a different slug, or restore that entry (trash restore <id>, or restore_from_trash over MCP) and change its slug. Emptying the trash also frees it, but only a manager or admin can, and it deletes everything in the trash.";

/** The `conflict` of a slug another entry holds. */
export const slugTaken = (c: Pick<Collection, "name">, slug: string, hint: string) =>
  new FemtoError("conflict", `slug "${slug}" is already in use in collection "${c.name}"`, { hint });

/**
 * The hint of a slug `holder` holds (a single write here, each item of a batch in batch.ts): the trash hint only for a
 * holder in the trash that the caller may read; an entry it may not read (another's draft, trashed or not; a submitter reads
 * none) is not told about at all.
 */
export function slugHint(
  ctx: Ctx, c: Pick<Collection, "name">, holder: { status: Status; created_by: string | null; deleted_at: string | null } | null | undefined,
): string {
  const readable = holder && holderReadable(ctx, c.name)({ status: holder.status, createdBy: holder.created_by });
  return readable && holder.deleted_at ? SLUG_IN_TRASH_HINT : "Use a different slug.";
}

/** Maps a UNIQUE violation to `conflict`. For slugs it looks up the holder so the hint can say whether it is in the trash. */
async function conflictFrom(ctx: Ctx, e: unknown, c: Collection, slug: string | null, selfId: string): Promise<unknown> {
  if (!isUniqueViolation(e)) return e;
  const msg = d1ErrorText(e as Error);
  if (!/slug/i.test(msg)) return new FemtoError("conflict", "An entry with the same id already exists");
  const holder = await ctx.db
    .prepare("SELECT status, created_by, deleted_at FROM entries WHERE collection_id = ? AND slug = ? AND id != ?")
    .bind(c.id, slug, selfId).first<{ status: Status; created_by: string | null; deleted_at: string | null }>();
  return slugTaken(c, slug!, slugHint(ctx, c, holder));
}

/** The last statement of every write batch: the saved row, so nothing is read after the write. */
const savedRow = (ctx: Ctx, id: string) => ctx.db.prepare("SELECT * FROM entries WHERE id = ?").bind(id);
const savedRecord = (result: D1Result): EntryRecord => toRecord(result.results[0] as EntryRow);

/** The check of a planned write (`checkBatch`), then its error, the files it adds (assertAddableMedia), or its save. */
async function checkedWrite(ctx: Ctx, c: Collection, s: PlanStart, row: EntryRow | null): Promise<PlannedWrite> {
  const w = s.finish(await checkBatch(ctx, c, s.refs, s.store, people(ctx, row)));
  if (w instanceof FemtoError) throw w;
  await assertAddableMedia(ctx, c, [{ before: row && storedData(row), after: w.change.data, path: "" }]);
  return w;
}

/**
 * `pre`: the Target of (collection, null), so a single collection's existing entry is known. The Target is read without
 * the public filter, so a submitter finds a private collection of its table (it reads that collection as a visitor, so
 * getCollection would not); a submitter sets no publish times and writes no single collection.
 */
export async function createEntry(ctx: Ctx, collection: string, input: EntryInput, pre?: Target): Promise<EntryRecord> {
  await settleHidden(ctx, collection);
  assertCanCreate(ctx, input.status ?? "draft", collection);
  const submitter = roleIn(ctx, collection) === "submitter";
  if (submitter && (input.publishedAt !== undefined || input.unpublishAt !== undefined)) {
    throw submitterCreateDenied("A submitter key cannot set publishedAt or unpublishAt");
  }
  const t = await targetOf(ctx, collection, null, pre);
  const c = liveCollection(ctx, t, collection);
  if (submitter && c.kind === "single") {
    throw submitterCreateDenied(`Collection "${c.name}" is a single collection, which a submitter key cannot write`);
  }
  knownKeys(input, KEYS.create);
  if (c.kind === "single" && t.row) {
    throw new FemtoError("conflict", `Single collection "${c.name}" already has an entry`, {
      hint: "For a single collection, use PUT /api/<name>.",
    });
  }
  return saveRow(ctx, c, await checkedWrite(ctx, c, startWrite(ctx, c, null, { op: "create", input, id: newId("e") }), null));
}

export type { Change } from "./write-plan";

/** A guarded UPDATE changed no row: the entry's status changed (or it was trashed) after it was read. */
export const changedWhileSaving = (): FemtoError =>
  new FemtoError("conflict", "The entry changed while it was being saved", {
    hint: "The entry changed while saving; read it again and retry.",
  });

/**
 * Saves a planned write in one batch (see writeStatements), the saved row last. A create whose guarded INSERT changed
 * nothing lost a unique value to another write; an update whose guarded UPDATE changed nothing lost to a concurrent
 * change (`changedWhileSaving`). A write that checked nothing (unpublish) has the lookups for presenting it ride in this
 * batch. A published result warns about references the public cannot see. A write that changes a ledger's group sums is
 * refused (balanceRefusal) when a group it touches would end out of range; any write, when the collection's definition
 * changed since it was read (definitionGuard).
 */
async function saveRow(
  ctx: Ctx, c: Collection, w: PlannedWrite, opts?: { action?: Action; detail?: Record<string, unknown>; warnings?: string[] },
): Promise<EntryRecord> {
  const changed = w.row === null || !sameContent(w.row, w.change);
  const { statements, write } = writeStatements(ctx, c, w, { changed });
  // The log row sits right after the write, guarded by it: a write that changed no row (a lost race) logs nothing.
  if (changed) statements.splice(write + 1, 0, ...logRows(ctx, [entryActivity(c, w, opts)], { when: "changes() = 1" }));
  // A line that changes a group's sum: the batch ends with the check of each group it touches (after the write and its log).
  const l = ledgerOf(c.fields);
  const moves = l ? [{ before: w.row && lineOf(l, storedData(w.row)), after: lineOf(l, w.change.data) }] : [];
  const groups = touchedGroups(moves);
  if (l && groups.length) statements.push(balanceAssertion(ctx.db, c.id, l, groups));
  // Every check above used the definition read at the start: the batch fails if a collection update landed since.
  statements.push(definitionGuardOf(ctx.db, c));
  const shown = w.checked ? null : shownIds(ctx, c, w.change.data, people(ctx, w.row));
  const lookups = shown ? lookupStatements(ctx.db, shown, mediaOpenSql(ctx)) : [];
  let results: D1Result[];
  try {
    results = await ctx.db.batch([...statements, ...lookups, savedRow(ctx, w.id)]);
  } catch (e) {
    throw (await guardRefusal(ctx, e, c, l, moves)) ?? (await conflictFrom(ctx, e, c, w.change.slug, w.id));
  }
  if (results[write]!.meta.changes === 0) throw w.row ? changedWhileSaving() : uniqueTakenWhileSaving();
  const warnings = [
    ...(opts?.warnings ?? []),
    ...(c.public && w.checked && w.refs && w.change.status === "published" ? draftRefWarnings(w.refs, w.checked, w.at, w.id) : []),
  ];
  return written(savedRecord(results.at(-1)!), c, w.checked ?? readLookups(results.slice(-1 - lookups.length, -1)), warnings);
}

/**
 * The log row of a save that changed the entry: its action (see entryAction) unless the caller names one, and its title
 * as saved. A create made published says so in its detail.
 */
export function entryActivity(
  c: Collection, w: PlannedWrite, opts?: { action?: Action; detail?: Record<string, unknown> },
): ActivityRow {
  return {
    action: opts?.action ?? entryAction(w.row, w.change), targetType: "entry", targetId: w.id, collection: c.name,
    label: entryLabel(c, w.change.data, w.change.slug, w.id),
    detail: opts?.detail ?? (w.row === null && w.change.status === "published" ? { status: "published" } : null),
  };
}

export async function updateEntry(
  ctx: Ctx, collection: string, idOrSlug: string, patch: EntryPatch, pre?: Target,
): Promise<EntryRecord> {
  const { c, row } = await writeTarget(ctx, collection, idOrSlug, pre);
  knownKeys(patch, KEYS.edit);
  return saveRow(ctx, c, await checkedWrite(ctx, c, startWrite(ctx, c, row, { op: "edit", patch }), row));
}

/**
 * `opts.publishedAt` sets the publication time (a future time schedules the entry); without it an existing one is kept.
 * `opts.unpublishAt` sets when it stops being shown (null clears it); without it the stored one is kept.
 */
export async function publishEntry(
  ctx: Ctx, collection: string, idOrSlug: string, opts: PublishOpts = {}, pre?: Target,
): Promise<EntryRecord> {
  const { c, row } = await writeTarget(ctx, collection, idOrSlug, pre, assertCanPublish);
  knownKeys(opts, KEYS.publish);
  return saveRow(ctx, c, await checkedWrite(ctx, c, startWrite(ctx, c, row, { op: "publish", ...opts }), row));
}

export async function unpublishEntry(ctx: Ctx, collection: string, idOrSlug: string, pre?: Target): Promise<EntryRecord> {
  const { c, row } = await writeTarget(ctx, collection, idOrSlug, pre, assertCanPublish);
  // Unpublishing checks nothing, so it reads nothing before the write.
  const w = startWrite(ctx, c, row, { op: "unpublish" }).finish({ lookups: noLookups(), unique: [] });
  if (w instanceof FemtoError) throw w;
  return saveRow(ctx, c, w);
}

/**
 * Asks someone who can publish to look at this draft. The entry stays a draft; publishing it clears the flag.
 * Not an edit of the content, so only the content version moves.
 */
export async function requestReview(ctx: Ctx, collection: string, idOrSlug: string, pre?: Target): Promise<EntryRecord> {
  const { c, row } = await writeTarget(ctx, collection, idOrSlug, pre);
  assertCanEdit(ctx, owned(row), c.name);
  if (row.status !== "draft") {
    throw new FemtoError("bad_request", `Entry "${idOrSlug}" is published, so it cannot be sent for review`, {
      hint: "Only drafts can be sent for review.",
    });
  }
  const shown = shownIds(ctx, c, storedData(row), people(ctx, row));
  if (row.review_requested_at !== null) return written(toRecord(row), c, await loadLookups(ctx, shown));
  // The lookups for presenting the entry ride in the same batch, after the UPDATE; the saved row comes last.
  const log = logRows(ctx, [{
    action: "entry.request_review", targetType: "entry", targetId: row.id, collection: c.name,
    label: entryLabel(c, storedData(row), row.slug, row.id),
  }], { when: "changes() = 1" });
  const [res, ...rest] = await ctx.db.batch([
    ctx.db
      .prepare("UPDATE entries SET review_requested_at = ? WHERE id = ? AND status = 'draft' AND deleted_at IS NULL")
      .bind(ctx.now().toISOString(), row.id),
    ...log,
    ...lookupStatements(ctx.db, shown, mediaOpenSql(ctx)),
    savedRow(ctx, row.id),
  ]);
  if (res!.meta.changes === 0) throw changedWhileSaving();
  return written(savedRecord(rest.at(-1)!), c, readLookups(rest.slice(log.length, -1)));
}


/** `pre`: the Target of (collection, null). */
export async function putSingle(
  ctx: Ctx, collection: string, input: { data: unknown; status?: Status }, pre?: Target,
): Promise<EntryRecord> {
  await settleHidden(ctx, collection);
  assertStaffIn(ctx, collection);
  const t = await targetOf(ctx, collection, null, pre);
  const c = liveCollection(ctx, t, collection);
  assertSingle(c, "PUT /api/<name>");
  knownKeys(input, KEYS.put);
  const row = t.row;
  // No entry: the create rule (createEntry checks it). An entry: the edit rule for its status, plus publish to change the status.
  if (!row) return createEntry(ctx, collection, { data: input.data, status: input.status }, t);
  return saveRow(ctx, c, await checkedWrite(ctx, c, startWrite(ctx, c, row, { op: "put", data: input.data, status: input.status }), row));
}

/** The hint of a revision restore refused for media or entries that are missing (a file the caller may not open included). */
const REVISION_MISSING_HINT = "The revision uses media or entries that are missing or in the trash. Restore them from the trash first (trash restore <id>, or restore_from_trash over MCP), or pick another revision.";

/**
 * Puts a revision's data, slug and publishedAt (when it has one, together with its unpublishAt) back on the entry. The
 * status stays as it is, but the restored dates come with it, so a future publishedAt hides a published entry again until then. It needs the
 * right to edit the entry as it is now. It is a save like any other: validated against today's collection, and the current state is kept as a revision (restoring that one undoes it).
 */
export async function restoreRevision(
  ctx: Ctx, collection: string, idOrSlug: string, revisionId: string, pre?: Target,
): Promise<EntryRecord> {
  await settleHidden(ctx, collection);
  assertStaffIn(ctx, collection);
  const t = await targetOf(ctx, collection, idOrSlug, pre);
  const c = liveCollection(ctx, t, collection);
  // An entry in the trash is not in the Target: only then is it looked up again, to say so.
  const row = t.row ?? (await entryRowWithTrash(ctx, c, idOrSlug));
  if (!canRead(ctx, c, readFacts(row))) throw entryNotFound(c.name, idOrSlug);
  if (row.deleted_at !== null) {
    throw new FemtoError("not_found", `Entry "${idOrSlug}" is in the trash, so its revisions cannot be restored`, {
      hint: "Restore the entry from the trash first (trash restore <id>, or restore_from_trash over MCP), then restore the revision.",
    });
  }
  assertCanEdit(ctx, owned(row), c.name);
  const rev = await revisionRow(ctx, row, revisionId);
  const stored = JSON.parse(rev.data) as Record<string, unknown>;
  const v = validateData(c.fields, stored, { enforceRequired: row.status === "published", ignoreUnknown: true, applyDefaults: false });
  const publishedAt = rev.published_at ?? row.published_at;
  const unpublishAt = rev.published_at !== null ? rev.unpublish_at : row.unpublish_at;
  const window = windowIssues(publishedAt, unpublishAt);
  const data = v.data;
  const gone = goneFields(c.fields, stored);
  const known = v.issues.length === 0 && window.length === 0;
  const { lookups, unique } = await checkBatch(ctx, c, v.refs, known ? { data, selfId: row.id } : null, people(ctx, row));

  // Throw order: the data with its refs, then the dates, then unique values.
  const missing = refIssues(v.refs, lookups);
  const line = ledgerIssues(c.fields, data);
  if (v.issues.length || line.length || missing.length) {
    const hints = [
      missing.some((i) => i.message === MEDIA_NOT_FOUND || i.message.startsWith("referenced entry")) ? REVISION_MISSING_HINT : "",
      missing.some((i) => i.message === NOT_IMAGE) ? NOT_IMAGE_HINT : "",
    ].filter(Boolean);
    throw new FemtoError("validation_failed", "Invalid input", {
      issues: [...v.issues, ...line, ...missing], ...(hints.length ? { hint: hints.join(" ") } : {}),
    });
  }
  if (window.length) throw invalidWindow(window);
  const taken = uniqueIssues(c, data, unique, holderReadable(ctx, c.name));
  if (taken) throw taken;
  // A file it adds that the caller may not open answers as a missing one, hint included.
  const [shut] = await addedMediaIssues(ctx, c, [{ before: storedData(row), after: data }]);
  if (shut!.length) throw new FemtoError("validation_failed", "Invalid input", { issues: shut, hint: REVISION_MISSING_HINT });
  return saveRow(ctx, c, {
    id: row.id, row, refs: v.refs, checked: lookups, at: ctx.now().toISOString(),
    change: { data, status: row.status, slug: rev.slug, publishedAt, unpublishAt },
  }, {
    action: "entry.restore_revision", detail: { revision: rev.id },
    warnings: gone.length ? [`This revision holds values for fields the collection no longer has: ${gone.join(", ")}. They were not restored. To bring them back, add the field again (collections update), then restore this revision again.`] : [],
  });
}
