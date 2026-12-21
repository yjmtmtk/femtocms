import { getCollection } from "./collections";
import type { Ctx } from "./context";
import { canRead, getEntriesWithCollections, getEntryRecord, listEntryRecords, writeInfo, type ListResult, type Target } from "./entries";
import { isObject } from "./ids";
import {
  collectEntryIds, collectMediaIds, isEntryId, isMediaId, loadLookups, own, renderMarkdownFields, type RefLookups,
} from "./lookups";
import { mediaOpenSql } from "./media-access";
import { mediaIdsIn, renderMarkdown, rewriteMediaLinks } from "./markdown";
import { mediaLinks } from "./media-links";
import type { ListParams } from "./query";
import { isStaff } from "./roles";
import { readRoleIn } from "./role-table";
import type { Collection, EntryRecord, FieldDef, MediaRecord, Status } from "./types";
import { nameOf, userNames } from "./users";

export interface ApiMedia {
  /**
   * Versioned URL (`?v=<version>`): the bytes behind it never change, so it is cached for a year. For a private file, a
   * signed link to that version that ends at `urlExpiresAt` (1 hour).
   */
  id: string; url: string;
  /**
   * Stable URL: always the latest version, cached for 60 seconds. For links that must not break when the file is replaced.
   * Null for a private file (only signed links open it without a key).
   */
  stableUrl: string | null; version: number;
  filename: string; mimeType: string; size: number;
  width: number | null; height: number | null; alt: string; createdAt: string;
  /** `false` for a public file; for a private one, the collection it belongs to. Private files open only for those who may open them (and through signed links); everyone else gets a missing file. */
  private: false | string;
  /** When the signed `url` of a private file ends. */
  urlExpiresAt?: string;
}

export interface ApiEntry {
  id: string; slug: string | null; status: Status; createdAt: string; updatedAt: string; publishedAt: string | null;
  unpublishAt: string | null;
  data: Record<string, unknown>;
  /** Only when asked (`html: true`): each shown Markdown field as HTML, left out of `data`. */
  html?: Record<string, string>;
  /** Reference fields whose value in `data` was replaced by the referenced entry (or entries) because of `expand`. */
  expanded?: string[];
  /** Only for the roles that can see drafts (contributor, editor, manager, admin). */
  reviewRequested?: boolean;
  /** Current name of the user who created the entry (null when nobody's or unknown). Only for the roles that can see drafts. */
  createdBy?: string | null;
  /** Current name of the user who last saved the content (null when unknown). Only for the roles that can see drafts. */
  updatedBy?: string | null;
}

/**
 * `html`: Markdown fields as HTML only (in `html`, not in `data`); without it they are their source in `data` and nothing is
 * rendered. `preview`: the id of a previewed entry, whose own image and file field media open whoever asks (never the
 * media of expanded entries or of other entries).
 */
export interface PresentOpts { fields?: string[]; expand?: string[]; html?: boolean; preview?: string }

// toWellFormed: encodeURIComponent throws on a lone surrogate, and a stored name must never turn a read into a 500.
export const mediaStableUrl = (origin: string, m: { id: string; filename: string }): string =>
  `${origin}/media/${m.id}/${encodeURIComponent(m.filename.toWellFormed())}`;

export const mediaUrl = (origin: string, m: { id: string; filename: string; version: number }): string =>
  `${mediaStableUrl(origin, m)}?v=${m.version}`;

/**
 * Media as the API shows them, keyed like `media`. A private item gets a 1-hour signed link (`url`, `urlExpiresAt`) and no
 * stable URL: `media` must hold only items the caller may open (lookups filter by mediaOpenSql). One key import per call.
 */
export async function presentMediaMap(ctx: Ctx, media: Map<string, MediaRecord>): Promise<Map<string, ApiMedia>> {
  const priv = [...media.values()].filter((m) => m.private);
  const links = new Map((await mediaLinks(ctx, priv)).map((l, i) => [priv[i]!.id, l]));
  return new Map([...media].map(([id, m]) => {
    const link = links.get(m.id);
    return [id, {
      id: m.id, url: link ? link.url : mediaUrl(ctx.origin, m), stableUrl: link ? null : mediaStableUrl(ctx.origin, m),
      version: m.version, filename: m.filename, mimeType: m.mimeType, size: m.size, width: m.width, height: m.height,
      alt: m.alt, createdAt: m.createdAt, private: m.private, ...(link ? { urlExpiresAt: link.expiresAt } : {}),
    }];
  }));
}

/** One media item as the API shows it (see presentMediaMap): only for an item the caller may open. */
export async function presentMedia(ctx: Ctx, m: MediaRecord): Promise<ApiMedia> {
  return (await presentMediaMap(ctx, new Map([[m.id, m]]))).get(m.id)!;
}

/** The staff media list: each item also names its uploader (null when unknown). Never used for public output. */
export async function presentMediaList(ctx: Ctx, items: MediaRecord[]): Promise<(ApiMedia & { createdBy: string | null })[]> {
  const [names, shown] = await Promise.all([
    userNames(ctx, items.map((m) => m.createdBy ?? null)),
    presentMediaMap(ctx, new Map(items.map((m) => [m.id, m]))),
  ]);
  return items.map((m) => ({ ...shown.get(m.id)!, createdBy: nameOf(names, m.createdBy ?? null) }));
}

type MediaMap = Map<string, ApiMedia>;
/** Live entry id (not trashed, collection not trashed) -> its collection name. */
type OwnerMap = Map<string, string>;
/** `html`: Markdown source -> its HTML with media links already pointing at the current versions. */
interface Lookups { media: MediaMap; owners: OwnerMap; html: Map<string, string> }

/** HTML from rendered Markdown with this site's media links (absolute or root-relative) pointing at each item's current versioned URL. */
export async function withCurrentMediaUrls(ctx: Ctx, htmls: string[]): Promise<string[]> {
  const ids = new Set<string>();
  for (const h of htmls) for (const id of mediaIdsIn(h, ctx.origin)) ids.add(id);
  if (ids.size === 0) return htmls;
  const { media } = await loadLookups(ctx, { media: ids, entries: [], users: [] });
  const urls = new Map([...media].map(([id, m]) => [id, mediaUrl(ctx.origin, m)]));
  return htmls.map((h) => rewriteMediaLinks(h, urls, ctx.origin));
}

/** A reference id is shown only while its target is live and in the field's collection (R17). */
const liveRef = (f: FieldDef, id: string, owners: OwnerMap) => owners.get(id) === f.collection;

// v1: inside lists, images become ApiMedia too, references stay id strings (expand is top-level only) and markdown stays a raw string (no html; new definitions refuse markdown inside a list since 0.24.0).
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
  expanded: Map<string, ApiEntry | null>, names: Map<string, string> | null, withHtml: boolean,
): ApiEntry {
  const shown = collection.fields.filter((f) => !fieldFilter || fieldFilter.has(f.name));
  const data = shapeData(shown, r.data, lk);
  const html: Record<string, string> = {};
  const replaced: string[] = [];
  for (const f of shown) {
    const v = own(r.data, f.name);
    if (withHtml && f.type === "markdown" && typeof v === "string") {
      html[f.name] = lk.html.get(v) ?? renderMarkdown(v);
      delete data[f.name];
    }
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
    unpublishAt: r.unpublishAt, data, ...(withHtml ? { html } : {}), ...(replaced.length ? { expanded: replaced } : {}),
    ...(names ? { reviewRequested: r.reviewRequested, createdBy: nameOf(names, r.createdBy), updatedBy: nameOf(names, r.updatedBy) } : {}),
  };
}

// The lookups as shapeData reads them: media as the API shows it, live reference targets only, and Markdown HTML whose
// media links point at the current versions (an open private item: at its signed link; anything else stays as written).
async function presentable(ctx: Ctx, lk: RefLookups, rendered: Map<string, string>): Promise<Lookups> {
  const media: MediaMap = await presentMediaMap(ctx, lk.media);
  const owners: OwnerMap = new Map();
  for (const [id, e] of lk.entries) if (!e.entryDeleted && !e.collectionDeleted) owners.set(id, e.collection);
  const urls = new Map([...media].map(([id, m]) => [id, m.url]));
  const html = new Map([...rendered].map(([src, h]) => [src, rewriteMediaLinks(h, urls, ctx.origin)]));
  return { media, owners, html };
}

/**
 * Referenced entries keyed by `${fieldName}\0${id}`; null when missing, trashed, in another collection or not visible to
 * the caller (canRead: where the table gives no role, what a visitor sees).
 */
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

  // One statement: the live targets in the fields' live collections, each with its collection.
  const found = await getEntriesWithCollections(
    ctx, [...new Set([...keys.values()].map((k) => k.id))], [...new Set(wanted.map((f) => f.collection!))],
  );
  const byId = new Map(found.map((x) => [x.record.id, x]));
  for (const [key, { field, id }] of keys) {
    const x = byId.get(id);
    const ok = x && x.collection.name === field.collection
      && canRead(ctx, x.collection, x.record);
    refs.set(key, ok ? x : null);
  }
  return { refs };
}

export async function presentEntries(
  ctx: Ctx, collection: Collection, records: EntryRecord[], opts: PresentOpts,
): Promise<ApiEntry[]> {
  const fieldFilter = opts.fields ? new Set(opts.fields) : undefined;
  const { refs } = await loadExpanded(ctx, collection, records, opts.expand ?? []);

  // One lookup batch (media, reference targets, user names) covers the records and any expanded references.
  // Expanded fields are resolved by loadExpanded itself, so their ids need no existence check.
  const mediaIds = new Set<string>();
  const entryIds = new Set<string>();
  const visibleFields = collection.fields.filter((f) => !fieldFilter || fieldFilter.has(f.name));
  const expandedFields = new Set(
    collection.fields.filter((f) => f.type === "reference" && f.collection && (opts.expand ?? []).includes(f.name)).map((f) => f.name),
  );
  // With html, Markdown bodies are rendered here, once, so the media they link to is looked up in the same batch as the
  // fields' media. Without it nothing is rendered.
  const withHtml = opts.html === true;
  const rendered = new Map<string, string>();
  // The files the shown entries hold open without asking the rule again: each entry is live and one the caller reads, so it
  // holds them (mediaOpenSql's `held`, no extra query). A Markdown body already rendered for an earlier entry adds nothing
  // here, so its files go through the rule. A preview also opens its entry's own image and file fields.
  const held = new Set<string>();
  for (const r of records) {
    const ids = new Set<string>();
    collectMediaIds(visibleFields, r.data, ids);
    collectEntryIds(visibleFields, r.data, entryIds, expandedFields);
    if (withHtml) renderMarkdownFields(ctx, visibleFields, r.data, rendered, ids);
    const holds = canRead(ctx, collection, r);
    for (const id of ids) {
      mediaIds.add(id);
      if (holds) held.add(id);
    }
    if (opts.preview !== undefined && r.id === opts.preview) collectMediaIds(collection.fields, r.data, held);
  }
  for (const ref of refs.values()) {
    if (!ref) continue;
    collectMediaIds(ref.collection.fields, ref.record.data, mediaIds);
    collectEntryIds(ref.collection.fields, ref.record.data, entryIds);
    if (withHtml) renderMarkdownFields(ctx, ref.collection.fields, ref.record.data, rendered, mediaIds);
  }
  // Authorship is stored as user ids and shown as the users' current names, only to the roles that see drafts: per
  // collection, so an expanded entry where the caller is not staff shows none.
  const staffIn = (c: Collection) => isStaff(readRoleIn(ctx, c.name));
  const shown = [
    ...(staffIn(collection) ? records : []),
    ...[...refs.values()].flatMap((ref) => (ref && staffIn(ref.collection) ? [ref.record] : [])),
  ];
  const found = await loadLookups(ctx, {
    media: mediaIds, entries: entryIds, users: shown.flatMap((r) => [r.createdBy, r.updatedBy]),
  }, mediaOpenSql(ctx, held.size > 0 ? { held: { collection: collection.name, ids: [...held] } } : {}));
  const lk = await presentable(ctx, found, rendered);
  const namesIn = (c: Collection) => (staffIn(c) ? found.names : null);

  // Expanded entries are shaped without further expansion, with the same html choice.
  const expanded = new Map<string, ApiEntry | null>();
  for (const [key, ref] of refs) {
    expanded.set(key, ref ? shapeEntry(ref.collection, ref.record, lk, undefined, new Map(), namesIn(ref.collection), withHtml) : null);
  }
  return records.map((r) => shapeEntry(collection, r, lk, fieldFilter, expanded, namesIn(collection), withHtml));
}

export async function presentEntry(
  ctx: Ctx, collection: Collection, record: EntryRecord, opts: PresentOpts,
): Promise<ApiEntry> {
  return (await presentEntries(ctx, collection, [record], opts))[0];
}

/**
 * `record` as a write answers it (no field selection, no expansion, Markdown as its source), from lookups already made:
 * they must cover `presentIds(collection.fields, record.data)` and the record's createdBy / updatedBy. No D1 call, except
 * reading the signing secret when it shows a private file.
 */
export async function presentWith(ctx: Ctx, collection: Collection, record: EntryRecord, lk: RefLookups): Promise<ApiEntry> {
  const lookups = await presentable(ctx, lk, new Map());
  return shapeEntry(collection, record, lookups, undefined, new Map(), isStaff(readRoleIn(ctx, collection.name)) ? lk.names : null, false);
}

/**
 * The entry a write or a state change returned, as the API shows it (no field selection, no expansion). A record a write
 * function returned comes with the collection and lookups that write made, so presenting it needs no D1 call; it also
 * carries `warnings` when the write published references the public cannot see.
 */
export async function entryOut(ctx: Ctx, collection: string, record: EntryRecord): Promise<ApiEntry & { warnings?: string[] }> {
  const info = writeInfo(record);
  if (info) {
    const entry = await presentWith(ctx, info.collection, record, info.lookups);
    return info.warnings.length > 0 ? { ...entry, warnings: info.warnings } : entry;
  }
  return presentEntry(ctx, await getCollection(ctx, collection), record, {});
}

/**
 * What `GET /api/<c>` and `list_entries` return: a single collection gives its one entry, a list collection the presented
 * page. `pre`: the Target of (collection, null) the caller's batch already read, so neither is read again.
 */
export async function readCollectionEntries(
  ctx: Ctx, collection: string, params: ListParams, pre?: Target,
): Promise<ApiEntry | (Omit<ListResult, "items"> & { items: ApiEntry[] })> {
  const def = await getCollection(ctx, collection, pre?.collection);
  const opts = { fields: params.fields, expand: params.expand, html: params.html };
  if (def.kind === "single") return presentEntry(ctx, def, await getEntryRecord(ctx, collection, null, pre), opts);
  const page = await listEntryRecords(ctx, collection, params, def);
  return { ...page, items: await presentEntries(ctx, def, page.items, opts) };
}
