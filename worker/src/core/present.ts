import type { Ctx } from "./context";
import { canSeeDrafts } from "./access";
import { renderMarkdown } from "./markdown";
import type { Collection, EntryRecord, FieldDef, MediaRecord, Status } from "./types";

export interface ApiMedia {
  id: string; url: string; filename: string; mimeType: string; size: number;
  width: number | null; height: number | null; alt: string; createdAt: string;
}

export interface ApiEntry {
  id: string; slug: string | null; status: Status; createdAt: string; updatedAt: string; publishedAt: string | null;
  data: Record<string, unknown>; html: Record<string, string>;
  /** Only for admin and member keys (who can see drafts). */
  reviewRequested?: boolean;
  createdBy?: string | null;
  /** Name of the key that last saved the content (null when unknown). Only for admin and member keys. */
  updatedBy?: string | null;
}

export interface PresentOpts { fields?: string[] }

interface MediaRow {
  id: string; filename: string; mime_type: string; size: number; width: number | null; height: number | null;
  alt: string; created_at: string;
}

// toWellFormed: encodeURIComponent throws on a lone surrogate, and a stored name must never turn a read into a 500.
export const mediaUrl = (origin: string, m: { id: string; filename: string }): string =>
  `${origin}/media/${m.id}/${encodeURIComponent(m.filename.toWellFormed())}`;

export function presentMedia(ctx: Ctx, m: MediaRecord): ApiMedia {
  return {
    id: m.id, url: mediaUrl(ctx.origin, m), filename: m.filename, mimeType: m.mimeType, size: m.size,
    width: m.width, height: m.height, alt: m.alt, createdAt: m.createdAt,
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

type MediaMap = Map<string, ApiMedia>;

// Only well-formed ids are looked up; anything else stored in an image field passes through.
const MEDIA_ID_RE = /^m_[0-9a-z]{12}$/;
const isMediaId = (v: unknown): v is string => typeof v === "string" && MEDIA_ID_RE.test(v);

// Own properties only, so a field named "constructor" or "toString" never picks up Object.prototype.
const own = (data: Record<string, unknown>, name: string): unknown => (Object.hasOwn(data, name) ? data[name] : undefined);

// Walks the stored values of `fields` the same way shapeData does and collects image ids (lists included).
function collectMediaIds(fields: FieldDef[], data: Record<string, unknown>, into: Set<string>): void {
  for (const f of fields) {
    const v = own(data, f.name);
    if (f.type === "image") {
      for (const x of Array.isArray(v) ? v : [v]) if (isMediaId(x)) into.add(x);
    } else if (f.type === "list" && Array.isArray(v)) {
      for (const item of v) if (isObject(item)) collectMediaIds(f.fields ?? [], item, into);
    }
  }
}

// Inside lists, images become ApiMedia too and markdown stays a raw string (no html).
// Images whose target is missing / trashed read as null; in a `multiple` array they are removed. Non-id values pass through.
function shapeData(fields: FieldDef[], data: Record<string, unknown>, media: MediaMap): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (!Object.hasOwn(data, f.name)) continue;
    const v = data[f.name];
    if (f.type === "image" && f.multiple === true && Array.isArray(v)) {
      out[f.name] = v.flatMap((x) => (isMediaId(x) ? (media.get(x) ?? []) : [x]));
    } else if (f.type === "image" && isMediaId(v)) out[f.name] = media.get(v) ?? null;
    else if (f.type === "list" && Array.isArray(v)) {
      out[f.name] = v.map((item) => (isObject(item) ? shapeData(f.fields ?? [], item, media) : item));
    } else out[f.name] = v;
  }
  return out;
}

function shapeEntry(
  collection: Collection, r: EntryRecord, media: MediaMap, fieldFilter: Set<string> | undefined, withMeta: boolean,
): ApiEntry {
  const shown = collection.fields.filter((f) => !fieldFilter || fieldFilter.has(f.name));
  const data = shapeData(shown, r.data, media);
  const html: Record<string, string> = {};
  for (const f of shown) {
    const v = own(r.data, f.name);
    if (f.type === "markdown" && typeof v === "string") html[f.name] = renderMarkdown(v);
  }
  return {
    id: r.id, slug: r.slug, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt, publishedAt: r.publishedAt,
    data, html,
    ...(withMeta ? { reviewRequested: r.reviewRequested, createdBy: r.createdBy, updatedBy: r.updatedBy } : {}),
  };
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
      alt: r.alt, createdAt: r.created_at,
    }));
  }
  return map;
}

export async function presentEntries(
  ctx: Ctx, collection: Collection, records: EntryRecord[], opts: PresentOpts,
): Promise<ApiEntry[]> {
  const fieldFilter = opts.fields ? new Set(opts.fields) : undefined;
  // A single media query covers all the records.
  const mediaIds = new Set<string>();
  const visibleFields = collection.fields.filter((f) => !fieldFilter || fieldFilter.has(f.name));
  for (const r of records) collectMediaIds(visibleFields, r.data, mediaIds);
  const media = await loadMedia(ctx, mediaIds);
  const withMeta = canSeeDrafts(ctx.role);
  return records.map((r) => shapeEntry(collection, r, media, fieldFilter, withMeta));
}

export async function presentEntry(
  ctx: Ctx, collection: Collection, record: EntryRecord, opts: PresentOpts,
): Promise<ApiEntry> {
  return (await presentEntries(ctx, collection, [record], opts))[0];
}
