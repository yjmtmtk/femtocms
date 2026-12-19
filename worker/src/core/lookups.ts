import type { Ctx } from "./context";
import { ENTRY_ID_RE, isObject, MEDIA_ID_RE } from "./ids";
import { mediaIdsIn, renderMarkdown } from "./markdown";
import { toRecord as toMediaRecord, type MediaRow } from "./media";
import { mediaOpenSql, type OpenSql } from "./media-access";
import type { FieldDef, MediaRecord, Status } from "./types";

/** An entry some data points at, in any state: writes report trashed and misplaced targets, presentation hides them. */
export interface RefEntry {
  collection: string; collectionPublic: boolean; entryDeleted: boolean; collectionDeleted: boolean;
  status: Status; publishedAt: string | null; unpublishAt: string | null;
}

/** What a write checks and a presenter shows: live media, referenced entries and user names, each keyed by id. */
export interface RefLookups { media: Map<string, MediaRecord>; entries: Map<string, RefEntry>; names: Map<string, string> }

export interface LookupIds { media: Iterable<string>; entries: Iterable<string>; users: Iterable<string | null> }

interface EntryLookupRow {
  id: string; cname: string; c_public: number; e_deleted: string | null; c_deleted: string | null;
  status: Status; published_at: string | null; unpublish_at: string | null;
}

// Ids travel as one JSON array each, so D1's bind limit never matters however many there are. A media row the caller may
// not open (see mediaOpenSql) is not found, like a missing one.
const mediaSql = (open: OpenSql) =>
  `SELECT m.* FROM media m WHERE m.deleted_at IS NULL AND m.id IN (SELECT value FROM json_each(?)) AND (${open.sql})`;
const ENTRIES_SQL =
  "SELECT e.id, c.name AS cname, c.public AS c_public, e.deleted_at AS e_deleted, c.deleted_at AS c_deleted, e.status, e.published_at, e.unpublish_at " +
  "FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.id IN (SELECT value FROM json_each(?))";
const USERS_SQL = "SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))";

function distinct(ids: LookupIds): { media: string[]; entries: string[]; users: string[] } {
  return {
    media: [...new Set(ids.media)],
    entries: [...new Set(ids.entries)],
    users: [...new Set([...ids.users].filter((id): id is string => id !== null))],
  };
}

/** What lookups of `media` filter the media by: mediaOpenSql (with `opts`), built only when there is an id to look up. */
export async function lookupOpen(
  ctx: Ctx, media: Iterable<string>, opts: { write?: boolean; grant?: string[] } = {},
): Promise<OpenSql> {
  for (const _ of media) return mediaOpenSql(ctx, opts);
  return { sql: "1", binds: [] };
}

/**
 * Exactly 3 statements, in this order: live media the caller may open (`open`, see lookupOpen), entries (any state, with
 * their collections), user names.
 */
export function lookupStatements(db: D1Database, ids: LookupIds, open: OpenSql): D1PreparedStatement[] {
  const d = distinct(ids);
  return [
    db.prepare(mediaSql(open)).bind(JSON.stringify(d.media), ...open.binds),
    db.prepare(ENTRIES_SQL).bind(JSON.stringify(d.entries)),
    db.prepare(USERS_SQL).bind(JSON.stringify(d.users)),
  ];
}

/** Reads the results of `lookupStatements`, in its order. */
export function readLookups(results: D1Result[]): RefLookups {
  const [media, entries, users] = results as [D1Result<MediaRow>, D1Result<EntryLookupRow>, D1Result<{ id: string; name: string }>];
  return {
    media: new Map(media.results.map((r) => [r.id, toMediaRecord(r)])),
    entries: new Map(entries.results.map((r) => [r.id, {
      collection: r.cname, collectionPublic: r.c_public === 1, entryDeleted: r.e_deleted !== null, collectionDeleted: r.c_deleted !== null,
      status: r.status, publishedAt: r.published_at, unpublishAt: r.unpublish_at,
    }])),
    names: new Map(users.results.map((r) => [r.id, r.name])),
  };
}

export const noLookups = (): RefLookups => ({ media: new Map(), entries: new Map(), names: new Map() });

/**
 * One batch with a statement for each kind that has ids to look up; no D1 call when there is nothing to look up. Media
 * are only those the caller may open (mediaOpenSql with `opts`, built only when there are media ids).
 */
export async function loadLookups(ctx: Ctx, ids: LookupIds, opts: { write?: boolean; grant?: string[] } = {}): Promise<RefLookups> {
  const d = distinct(ids);
  const open = await lookupOpen(ctx, d.media, opts);
  const kinds = [
    { list: d.media, statement: () => ctx.db.prepare(mediaSql(open)).bind(JSON.stringify(d.media), ...open.binds) },
    { list: d.entries, statement: () => ctx.db.prepare(ENTRIES_SQL).bind(JSON.stringify(d.entries)) },
    { list: d.users, statement: () => ctx.db.prepare(USERS_SQL).bind(JSON.stringify(d.users)) },
  ];
  const sent = kinds.flatMap((k, i) => (k.list.length > 0 ? [i] : []));
  if (sent.length === 0) return noLookups();
  const results = await ctx.db.batch(sent.map((i) => kinds[i]!.statement()));
  const empty = { results: [] } as unknown as D1Result;
  const of = (i: number) => results[sent.indexOf(i)] ?? empty;
  return readLookups([of(0), of(1), of(2)]);
}

// --- what presenting stored data looks up (shared by the writes and the presenter) --------------------

// Only well-formed ids are looked up; anything else stored in an image / reference field is legacy data and passes through.
export const isMediaId = (v: unknown): v is string => typeof v === "string" && MEDIA_ID_RE.test(v);
export const isEntryId = (v: unknown): v is string => typeof v === "string" && ENTRY_ID_RE.test(v);

// Own properties only, so a field named "constructor" or "toString" never picks up Object.prototype.
export const own = (data: Record<string, unknown>, name: string): unknown => (Object.hasOwn(data, name) ? data[name] : undefined);

/** Walks the stored values of `fields` the same way the presenter does and collects media ids of image and file fields (lists included). */
export function collectMediaIds(fields: FieldDef[], data: Record<string, unknown>, into: Set<string>): void {
  for (const f of fields) {
    const v = own(data, f.name);
    if (f.type === "image" || f.type === "file") {
      for (const x of Array.isArray(v) ? v : [v]) if (isMediaId(x)) into.add(x);
    } else if (f.type === "list" && Array.isArray(v)) {
      for (const item of v) if (isObject(item)) collectMediaIds(f.fields ?? [], item, into);
    }
  }
}

/**
 * The media ids in the image and file defaults of `fields` (list items' fields too). A default is the collection
 * definer's choice, not something the caller puts, so writes open these ids for any caller (`grant`).
 */
export function defaultMediaIds(fields: FieldDef[]): string[] {
  const ids = new Set<string>();
  for (const f of fields) {
    if ((f.type === "image" || f.type === "file") && f.default !== undefined) {
      for (const x of Array.isArray(f.default) ? f.default : [f.default]) if (isMediaId(x)) ids.add(x);
    } else if (f.type === "list") {
      for (const id of defaultMediaIds(f.fields ?? [])) ids.add(id);
    }
  }
  return [...ids];
}

/** Collects the entry ids held by the reference fields among `fields` (lists included), except the fields named in `skip`. */
export function collectEntryIds(fields: FieldDef[], data: Record<string, unknown>, into: Set<string>, skip?: Set<string>): void {
  for (const f of fields) {
    if (skip?.has(f.name)) continue;
    const v = own(data, f.name);
    if (f.type === "reference") {
      for (const x of Array.isArray(v) ? v : [v]) if (isEntryId(x)) into.add(x);
    } else if (f.type === "list" && Array.isArray(v)) {
      for (const item of v) if (isObject(item)) collectEntryIds(f.fields ?? [], item, into);
    }
  }
}

/** Renders the Markdown fields among `fields` into `into` (source -> HTML) and adds the media ids their links name to `ids`. */
export function renderMarkdownFields(
  ctx: Ctx, fields: FieldDef[], data: Record<string, unknown>, into: Map<string, string>, ids: Set<string>,
): void {
  for (const f of fields) {
    const v = own(data, f.name);
    if (f.type !== "markdown" || typeof v !== "string" || into.has(v)) continue;
    const html = renderMarkdown(v);
    into.set(v, html);
    for (const id of mediaIdsIn(html, ctx.origin)) ids.add(id);
  }
}

/**
 * What presenting `data` (stored under `fields`) as a write answers it looks up: the media of its image and file fields
 * and the entries its reference fields point at. Markdown is not rendered (write answers carry its source).
 */
export function presentIds(fields: FieldDef[], data: Record<string, unknown>): { media: Set<string>; entries: Set<string> } {
  const media = new Set<string>();
  const entries = new Set<string>();
  collectMediaIds(fields, data, media);
  collectEntryIds(fields, data, entries);
  return { media, entries };
}
