import { getCollection, getCollectionRow } from "./collections";
import type { Ctx } from "./context";
import { canRead, getEntryRecordsByIds, getSingle, listEntryRecords, type ListResult } from "./entries";
import { ENTRY_ID_RE, isObject, MEDIA_ID_RE } from "./ids";
import { mediaIdsIn, renderMarkdown, rewriteMediaLinks } from "./markdown";
import type { ListParams } from "./query";
import { isStaff } from "./roles";
import type { Collection, EntryRecord, FieldDef, MediaRecord, Status } from "./types";
import { nameOf, userNames } from "./users";

export interface ApiMedia {
  /** Versioned URL (`?v=<version>`): the bytes behind it never change, so it is cached for a year. */
  id: string; url: string;
  /** Stable URL: always the latest version, cached for 60 seconds. For links that must not break when the file is replaced. */
  stableUrl: string; version: number;
  filename: string; mimeType: string; size: number;
  width: number | null; height: number | null; alt: string; createdAt: string;
}

export interface ApiEntry {
  id: string; slug: string | null; status: Status; createdAt: string; updatedAt: string; publishedAt: string | null;
  unpublishAt: string | null;
  data: Record<string, unknown>; html: Record<string, string>;
  /** Reference fields whose value in `data` was replaced by the referenced entry (or entries) because of `expand`. */
  expanded?: string[];
  /** Only for the roles that can see drafts (contributor, editor, admin). */
  reviewRequested?: boolean;
  /** Current name of the user who created the entry (null when nobody's or unknown). Only for the roles that can see drafts. */
  createdBy?: string | null;
  /** Current name of the user who last saved the content (null when unknown). Only for the roles that can see drafts. */
  updatedBy?: string | null;
}

export interface PresentOpts { fields?: string[]; expand?: string[] }

interface MediaRow {
  id: string; filename: string; mime_type: string; size: number; width: number | null; height: number | null;
  alt: string; version: number; created_at: string;
}

// toWellFormed: encodeURIComponent throws on a lone surrogate, and a stored name must never turn a read into a 500.
export const mediaStableUrl = (origin: string, m: { id: string; filename: string }): string =>
  `${origin}/media/${m.id}/${encodeURIComponent(m.filename.toWellFormed())}`;

export const mediaUrl = (origin: string, m: { id: string; filename: string; version: number }): string =>
  `${mediaStableUrl(origin, m)}?v=${m.version}`;

export function presentMedia(ctx: Ctx, m: MediaRecord): ApiMedia {
  return {
    id: m.id, url: mediaUrl(ctx.origin, m), stableUrl: mediaStableUrl(ctx.origin, m), version: m.version, filename: m.filename, mimeType: m.mimeType, size: m.size,
    width: m.width, height: m.height, alt: m.alt, createdAt: m.createdAt,
  };
}

type MediaMap = Map<string, ApiMedia>;
/** Live entry id (not trashed, collection not trashed) -> its collection name. */
type OwnerMap = Map<string, string>;
/** `html`: Markdown source -> its HTML with media links already pointing at the current versions. */
interface Lookups { media: MediaMap; owners: OwnerMap; html: Map<string, string> }

// Only well-formed ids are looked up; anything else stored in an image / reference field is legacy data and passes through.
const isMediaId = (v: unknown): v is string => typeof v === "string" && MEDIA_ID_RE.test(v);
const isEntryId = (v: unknown): v is string => typeof v === "string" && ENTRY_ID_RE.test(v);

// Own properties only, so a field named "constructor" or "toString" never picks up Object.prototype.
const own = (data: Record<string, unknown>, name: string): unknown => (Object.hasOwn(data, name) ? data[name] : undefined);

// Walks the stored values of `fields` the same way shapeData does and collects media ids of image and file fields (lists included).
function collectMediaIds(fields: FieldDef[], data: Record<string, unknown>, into: Set<string>): void {
  for (const f of fields) {
    const v = own(data, f.name);
    if (f.type === "image" || f.type === "file") {
      for (const x of Array.isArray(v) ? v : [v]) if (isMediaId(x)) into.add(x);
    } else if (f.type === "list" && Array.isArray(v)) {
      for (const item of v) if (isObject(item)) collectMediaIds(f.fields ?? [], item, into);
    }
  }
}

// Renders the Markdown fields among `fields` into `into` (source -> HTML) and adds the media ids their links name to `ids`.
function renderMarkdownFields(ctx: Ctx, fields: FieldDef[], data: Record<string, unknown>, into: Map<string, string>, ids: Set<string>): void {
  for (const f of fields) {
    const v = own(data, f.name);
    if (f.type !== "markdown" || typeof v !== "string" || into.has(v)) continue;
    const html = renderMarkdown(v);
    into.set(v, html);
    for (const id of mediaIdsIn(html, ctx.origin)) ids.add(id);
  }
}

/** HTML from rendered Markdown with this site's media links (absolute or root-relative) pointing at each item's current versioned URL. */
export async function withCurrentMediaUrls(ctx: Ctx, htmls: string[]): Promise<string[]> {
  const ids = new Set<string>();
  for (const h of htmls) for (const id of mediaIdsIn(h, ctx.origin)) ids.add(id);
  if (ids.size === 0) return htmls;
  const urls = new Map([...await loadMedia(ctx, ids)].map(([id, m]) => [id, m.url]));
  return htmls.map((h) => rewriteMediaLinks(h, urls, ctx.origin));
}

// Collects the entry ids held by the reference fields among `fields` (lists included), except the fields named in `skip`.
function collectEntryIds(fields: FieldDef[], data: Record<string, unknown>, into: Set<string>, skip?: Set<string>): void {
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

/** A reference id is shown only while its target is live and in the field's collection (R17). */
const liveRef = (f: FieldDef, id: string, owners: OwnerMap) => owners.get(id) === f.collection;

// v1: inside lists, images become ApiMedia too, references stay id strings (expand is top-level only) and markdown stays a raw string (no html).
// Images and references whose target is missing / trashed (or, for references, in another collection) read as null; in a
// `multiple` array they are removed. Non-id legacy values pass through.
function shapeData(fields: FieldDef[], data: Record<string, unknown>, lk: Lookups): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (!Object.hasOwn(data, f.name)) continue;
    const v = data[f.name];
    const media = f.type === "image" || f.type === "file";
    if (media && f.multiple === true && Array.isArray(v)) {
      out[f.name] = v.flatMap((x) => (isMediaId(x) ? (lk.media.get(x) ?? []) : [x]));
    } else if (media && isMediaId(v)) out[f.name] = lk.media.get(v) ?? null;
    else if (f.type === "reference" && f.multiple === true && Array.isArray(v)) {
      out[f.name] = v.filter((x) => !isEntryId(x) || liveRef(f, x, lk.owners));
    } else if (f.type === "reference" && isEntryId(v)) out[f.name] = liveRef(f, v, lk.owners) ? v : null;
    else if (f.type === "list" && Array.isArray(v)) {
      out[f.name] = v.map((item) => (isObject(item) ? shapeData(f.fields ?? [], item, lk) : item));
    } else out[f.name] = v;
  }
  return out;
}

function shapeEntry(
  collection: Collection, r: EntryRecord, lk: Lookups, fieldFilter: Set<string> | undefined,
  expanded: Map<string, ApiEntry | null>, names: Map<string, string> | null,
): ApiEntry {
  const shown = collection.fields.filter((f) => !fieldFilter || fieldFilter.has(f.name));
  const data = shapeData(shown, r.data, lk);
  const html: Record<string, string> = {};
  const replaced: string[] = [];
  for (const f of shown) {
    const v = own(r.data, f.name);
    if (f.type === "markdown" && typeof v === "string") html[f.name] = lk.html.get(v) ?? renderMarkdown(v);
    if (f.type === "reference" && typeof v === "string" && expanded.has(`${f.name}\0${v}`)) {
      data[f.name] = expanded.get(`${f.name}\0${v}`);
      replaced.push(f.name);
    } else if (f.type === "reference" && f.multiple === true && Array.isArray(v)) {
      // Only expanded fields have entries in `expanded`; unreadable / missing / trashed elements are removed from the array.
      const key = (x: unknown) => `${f.name}\0${x}`;
      if (v.some((x) => typeof x === "string" && expanded.has(key(x)))) {
        data[f.name] = v.flatMap((x) => (typeof x === "string" && expanded.has(key(x)) ? (expanded.get(key(x)) ?? []) : [x]));
        replaced.push(f.name);
      }
    }
  }
  // `expanded` sits outside `data`, so stored values cannot fake it: clients may treat these fields as real entries
  // (the embed script renders their html only because of this list).
  return {
    id: r.id, slug: r.slug, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt, publishedAt: r.publishedAt,
    unpublishAt: r.unpublishAt, data, html, ...(replaced.length ? { expanded: replaced } : {}),
    ...(names ? { reviewRequested: r.reviewRequested, createdBy: nameOf(names, r.createdBy), updatedBy: nameOf(names, r.updatedBy) } : {}),
  };
}

/** One query for every reference target the output shows (none when there is nothing to check). */
async function loadOwners(ctx: Ctx, ids: Set<string>): Promise<OwnerMap> {
  const map: OwnerMap = new Map();
  if (ids.size === 0) return map;
  const { results } = await ctx.db
    .prepare(
      "SELECT e.id AS id, c.name AS cname FROM entries e JOIN collections c ON c.id = e.collection_id " +
        "WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL AND e.id IN (SELECT value FROM json_each(?))",
    )
    .bind(JSON.stringify([...ids]))
    .all<{ id: string; cname: string }>();
  for (const r of results) map.set(r.id, r.cname);
  return map;
}

async function loadMedia(ctx: Ctx, ids: Set<string>): Promise<MediaMap> {
  const map: MediaMap = new Map();
  if (ids.size === 0) return map;
  const { results } = await ctx.db
    .prepare("SELECT * FROM media WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify([...ids]))
    .all<MediaRow>();
  for (const r of results) {
    map.set(r.id, presentMedia(ctx, {
      id: r.id, filename: r.filename, mimeType: r.mime_type, size: r.size, width: r.width, height: r.height,
      alt: r.alt, version: r.version, createdAt: r.created_at,
    }));
  }
  return map;
}

/** Referenced entries keyed by `${fieldName}\0${id}`; null when missing, trashed, in another collection or not visible to the caller. */
async function loadExpanded(
  ctx: Ctx, collection: Collection, records: EntryRecord[], expand: string[],
): Promise<{ refs: Map<string, { collection: Collection; record: EntryRecord } | null> }> {
  const wanted = collection.fields.filter((f) => f.type === "reference" && f.collection && expand.includes(f.name));
  const keys = new Map<string, { field: FieldDef; id: string }>();
  for (const r of records) {
    for (const f of wanted) {
      const v = own(r.data, f.name);
      for (const id of Array.isArray(v) ? v : [v]) if (typeof id === "string") keys.set(`${f.name}\0${id}`, { field: f, id });
    }
  }
  const refs = new Map<string, { collection: Collection; record: EntryRecord } | null>();
  if (keys.size === 0) return { refs };

  const targets = new Map<string, Collection | null>();
  for (const name of new Set(wanted.map((f) => f.collection!))) {
    targets.set(name, await getCollectionRow(ctx, name).catch(() => null));
  }
  const live = [...targets.values()].filter((c): c is Collection => c !== null);
  const rows = live.length
    ? await getEntryRecordsByIds(ctx, [...new Set([...keys.values()].map((k) => k.id))], live.map((c) => c.id))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const [key, { field, id }] of keys) {
    const c = targets.get(field.collection!);
    const r = byId.get(id);
    refs.set(key, c && r && r.collectionId === c.id && canRead(ctx, c, r.status, r.publishedAt, r.unpublishAt) ? { collection: c, record: r } : null);
  }
  return { refs };
}

export async function presentEntries(
  ctx: Ctx, collection: Collection, records: EntryRecord[], opts: PresentOpts,
): Promise<ApiEntry[]> {
  const fieldFilter = opts.fields ? new Set(opts.fields) : undefined;
  const { refs } = await loadExpanded(ctx, collection, records, opts.expand ?? []);

  // A single media query and a single reference-existence query cover the records and any expanded references.
  // Expanded fields are resolved by loadExpanded itself, so their ids need no existence check.
  const mediaIds = new Set<string>();
  const entryIds = new Set<string>();
  const visibleFields = collection.fields.filter((f) => !fieldFilter || fieldFilter.has(f.name));
  const expandedFields = new Set(
    collection.fields.filter((f) => f.type === "reference" && f.collection && (opts.expand ?? []).includes(f.name)).map((f) => f.name),
  );
  // Markdown bodies are rendered here, once, so the media they link to is looked up in the same batch as the fields' media.
  const rendered = new Map<string, string>();
  for (const r of records) {
    collectMediaIds(visibleFields, r.data, mediaIds);
    collectEntryIds(visibleFields, r.data, entryIds, expandedFields);
    renderMarkdownFields(ctx, visibleFields, r.data, rendered, mediaIds);
  }
  for (const ref of refs.values()) {
    if (!ref) continue;
    collectMediaIds(ref.collection.fields, ref.record.data, mediaIds);
    collectEntryIds(ref.collection.fields, ref.record.data, entryIds);
    renderMarkdownFields(ctx, ref.collection.fields, ref.record.data, rendered, mediaIds);
  }
  const media = await loadMedia(ctx, mediaIds);
  const urls = new Map([...media].map(([id, m]) => [id, m.url]));
  const html = new Map([...rendered].map(([src, h]) => [src, rewriteMediaLinks(h, urls, ctx.origin)]));
  const lk: Lookups = { media, owners: await loadOwners(ctx, entryIds), html };

  // Authorship is stored as user ids and shown as the users' current names (one query), only to the roles that see drafts.
  let names: Map<string, string> | null = null;
  if (isStaff(ctx.role)) {
    const shown = [...records, ...[...refs.values()].flatMap((ref) => (ref ? [ref.record] : []))];
    names = await userNames(ctx, shown.flatMap((r) => [r.createdBy, r.updatedBy]));
  }

  // Expanded entries are shaped without further expansion.
  const expanded = new Map<string, ApiEntry | null>();
  for (const [key, ref] of refs) {
    expanded.set(key, ref ? shapeEntry(ref.collection, ref.record, lk, undefined, new Map(), names) : null);
  }
  return records.map((r) => shapeEntry(collection, r, lk, fieldFilter, expanded, names));
}

export async function presentEntry(
  ctx: Ctx, collection: Collection, record: EntryRecord, opts: PresentOpts,
): Promise<ApiEntry> {
  return (await presentEntries(ctx, collection, [record], opts))[0];
}

/** The entry a write or a state change returned, as the API shows it (no field selection, no expansion). */
export async function entryOut(ctx: Ctx, collection: string, record: EntryRecord): Promise<ApiEntry> {
  return presentEntry(ctx, await getCollection(ctx, collection), record, {});
}

/** What `GET /api/<c>` and `list_entries` return: a single collection gives its one entry, a list collection the presented page. */
export async function readCollectionEntries(
  ctx: Ctx, collection: string, params: ListParams,
): Promise<ApiEntry | (Omit<ListResult, "items"> & { items: ApiEntry[] })> {
  const def = await getCollection(ctx, collection);
  const opts = { fields: params.fields, expand: params.expand };
  if (def.kind === "single") return presentEntry(ctx, def, await getSingle(ctx, collection), opts);
  const page = await listEntryRecords(ctx, collection, params);
  return { ...page, items: await presentEntries(ctx, def, page.items, opts) };
}
