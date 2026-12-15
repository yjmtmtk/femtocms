import type { Ctx } from "./context";
import { toRecord as toMediaRecord, type MediaRow } from "./media";
import type { MediaRecord, Status } from "./types";

/** An entry some data points at, in any state: writes report trashed and misplaced targets, presentation hides them. */
export interface RefEntry {
  collection: string; entryDeleted: boolean; collectionDeleted: boolean;
  status: Status; publishedAt: string | null; unpublishAt: string | null;
}

/** What a write checks and a presenter shows: live media, referenced entries and user names, each keyed by id. */
export interface RefLookups { media: Map<string, MediaRecord>; entries: Map<string, RefEntry>; names: Map<string, string> }

export interface LookupIds { media: Iterable<string>; entries: Iterable<string>; users: Iterable<string | null> }

interface EntryLookupRow {
  id: string; cname: string; e_deleted: string | null; c_deleted: string | null;
  status: Status; published_at: string | null; unpublish_at: string | null;
}

// Ids travel as one JSON array each, so D1's bind limit never matters however many there are.
const MEDIA_SQL = "SELECT * FROM media WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))";
const ENTRIES_SQL =
  "SELECT e.id, c.name AS cname, e.deleted_at AS e_deleted, c.deleted_at AS c_deleted, e.status, e.published_at, e.unpublish_at " +
  "FROM entries e JOIN collections c ON c.id = e.collection_id WHERE e.id IN (SELECT value FROM json_each(?))";
const USERS_SQL = "SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))";

function distinct(ids: LookupIds): { media: string[]; entries: string[]; users: string[] } {
  return {
    media: [...new Set(ids.media)],
    entries: [...new Set(ids.entries)],
    users: [...new Set([...ids.users].filter((id): id is string => id !== null))],
  };
}

/** Exactly 3 statements, in this order: live media, entries (any state, with their collections), user names. */
export function lookupStatements(db: D1Database, ids: LookupIds): D1PreparedStatement[] {
  const d = distinct(ids);
  return [
    db.prepare(MEDIA_SQL).bind(JSON.stringify(d.media)),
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
      collection: r.cname, entryDeleted: r.e_deleted !== null, collectionDeleted: r.c_deleted !== null,
      status: r.status, publishedAt: r.published_at, unpublishAt: r.unpublish_at,
    }])),
    names: new Map(users.results.map((r) => [r.id, r.name])),
  };
}

export const noLookups = (): RefLookups => ({ media: new Map(), entries: new Map(), names: new Map() });

/** One batch for all three lookups; no D1 call when there is nothing to look up. */
export async function loadLookups(ctx: Ctx, ids: LookupIds): Promise<RefLookups> {
  const d = distinct(ids);
  if (d.media.length === 0 && d.entries.length === 0 && d.users.length === 0) return noLookups();
  return readLookups(await ctx.db.batch(lookupStatements(ctx.db, d)));
}
