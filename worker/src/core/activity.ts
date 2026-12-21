import { assertStaff, isDelegate } from "./access";
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { mediaOpenSql } from "./media-access";
import { capsOf } from "./plan";
import { clampInt, parseListParams, runPage } from "./query";
import { entryTitle } from "./revisions";
import { canManagePeople } from "./roles";
import { collectionsAtLeast, collectionsSql } from "./role-table";
import type { Status } from "./types";
import { findUser, reachSql, userNotFound } from "./users";
import { ISO_RE, validDatePrefix } from "./validate";

/**
 * The site-wide activity log: who did what, when, through which connection. Its statements join the D1 batch of the
 * operation they record, so an operation never succeeds without its row. Rows never hold entry data, key plaintext or
 * hashes, or request bodies; only retention removes them.
 */

/** Every recorded action (the API's vocabulary). */
export const ACTIONS = [
  "entry.create", "entry.update", "entry.publish", "entry.unpublish", "entry.trash", "entry.restore",
  "entry.restore_revision", "entry.request_review",
  "collection.create", "collection.update", "collection.trash", "collection.restore",
  "media.upload", "media.replace", "media.restore_version", "media.update", "media.copy", "media.trash", "media.restore", "media.delete",
  "trash.empty",
  "user.add", "user.update", "user.remove",
  "key.create", "key.revoke", "key.connect", "key.update", "key.refuse", "key.redeem", "key.reuse", "key.rotate",
  "webhook.set", "webhook.clear", "site.import", "site.reset",
] as const;
export type Action = (typeof ACTIONS)[number];
export const TARGET_TYPES = ["entry", "collection", "media", "user", "key", "site"] as const;
export type TargetType = (typeof TARGET_TYPES)[number];

/** One row to log. `label` is a snapshot of the target's title or name, so the row stays readable once it is gone. */
export interface ActivityRow {
  action: Action;
  targetType: TargetType;
  targetId: string | null;
  collection?: string | null;
  label?: string | null;
  detail?: Record<string, unknown> | null;
}

/** Rows older than this are removed. */
export const ACTIVITY_KEEP_DAYS = 365;
/** At most this many expired rows are removed per logged write: bounded work, and a log that keeps up as it grows. */
export const ACTIVITY_PRUNE_BATCH = 500;

/**
 * A label names its target; it is never a copy of content. Longer ones are cut (in characters), which also keeps the
 * JSON of a 1,000-row batch far under D1's cap on one value.
 */
export const LABEL_MAX = 200;

/** `label` cut to LABEL_MAX, without leaving half of a surrogate pair at the end. */
const cutLabel = (label: string): string => label.slice(0, LABEL_MAX).replace(/[\ud800-\udbff]$/, "");

/**
 * How the log names a media item, in SQL, for rows of alias `alias` (columns `id`, `filename`, `collection`): a private file
 * by its id (its file name may say what it holds, and the log keeps a year), a public one by its filename. Cut to LABEL_MAX.
 */
export const mediaLabelSql = (alias: string): string =>
  `CASE WHEN ${alias}.collection IS NOT NULL THEN ${alias}.id ELSE substr(${alias}.filename, 1, ${LABEL_MAX}) END`;

/** The column list every log INSERT starts with; the caller's six values come first. */
export const INSERT_ACTIVITY =
  "INSERT INTO activity (at, user_id, user_name, key_id, connection, message, action, target_type, target_id, collection, label, detail)";

/** at, user_id, user_name, key_id, connection, message: the same for every row of one operation. */
function callerValues(ctx: Ctx): unknown[] {
  return [
    ctx.now().toISOString(), ctx.user?.id ?? null, ctx.user?.name ?? null, ctx.key?.id ?? null, ctx.key?.connection ?? null,
    ctx.message ?? null,
  ];
}

const J = (path: string) => `json_extract(j.value, '$.${path}')`;

/**
 * The statements that log `rows`, for the operation's own batch: one INSERT over the rows as one JSON array (no per-row
 * statement or JS work, so 1,000 rows cost one statement), then retention. `[]` for no rows. `when` is a WHERE condition
 * that guards the INSERT, such as `changes() = 1` right after a single-row write: a write that did not happen logs nothing.
 * `detail` is stored as JSON text (json_extract of an object gives its text), absent values as NULL.
 */
export function logRows(ctx: Ctx, rows: ActivityRow[], opts?: { when?: string }): D1PreparedStatement[] {
  if (rows.length === 0) return [];
  const insert = ctx.db
    .prepare(
      `${INSERT_ACTIVITY} SELECT ?, ?, ?, ?, ?, ?, ${J("action")}, ${J("targetType")}, ${J("targetId")}, ${J("collection")}, ` +
        `${J("label")}, ${J("detail")} FROM json_each(?) j WHERE ${opts?.when ?? "1"}`,
    )
    .bind(...callerValues(ctx), JSON.stringify(rows.map((r) => (r.label && r.label.length > LABEL_MAX ? { ...r, label: cutLabel(r.label) } : r))));
  return [insert, retention(ctx)];
}

/**
 * The statements that log the rows `select` finds, for when the targets' names are in the database rather than in hand
 * (trash, restore, empty trash). `select` returns the columns action, target_type, target_id, collection, label, detail,
 * in that order, and takes `binds`; it may guard itself in its WHERE. Then retention.
 */
export function logSelect(ctx: Ctx, select: string, binds: unknown[]): D1PreparedStatement[] {
  return [
    ctx.db.prepare(`${INSERT_ACTIVITY} SELECT ?, ?, ?, ?, ?, ?, s.* FROM (${select}) s`).bind(...callerValues(ctx), ...binds),
    retention(ctx),
  ];
}

/**
 * One log row with a key and its user as the actor, for a request whose context has no caller (an OAuth approval, an
 * invitation's exchange or reuse, a refusal by place), then retention. `columns` are the row's action, target_type,
 * target_id, collection, label and detail, read with `k` (the key) and `u` (its user); `where` picks the key; `binds` are
 * theirs, in that order, after `at`.
 */
export function logAsKey(ctx: Pick<Ctx, "db" | "now">, at: string, columns: string, where: string, binds: unknown[]): D1PreparedStatement[] {
  return [
    ctx.db
      .prepare(`${INSERT_ACTIVITY} SELECT ?, u.id, u.name, k.id, COALESCE(k.label, k.prefix), NULL, ${columns} FROM keys k JOIN users u ON u.id = k.user_id WHERE ${where}`)
      .bind(at, ...binds),
    retention(ctx),
  ];
}

/**
 * Removes up to ACTIVITY_PRUNE_BATCH rows older than ACTIVITY_KEEP_DAYS. It runs with every logged write (the cron is
 * opt-in), and when nothing has expired it is one probe of the `at` index.
 */
export function retention(ctx: Pick<Ctx, "db" | "now">): D1PreparedStatement {
  const cutoff = new Date(ctx.now().getTime() - ACTIVITY_KEEP_DAYS * 86_400_000).toISOString();
  return ctx.db
    .prepare(`DELETE FROM activity WHERE id IN (SELECT id FROM activity WHERE at < ? LIMIT ${ACTIVITY_PRUNE_BATCH})`)
    .bind(cutoff);
}

/**
 * entryLabel in SQL, for entries `e` of collections `c`: in a public collection the `title` value when it is a
 * non-empty string, else the slug, else the id; in a private one the id. Cut to LABEL_MAX characters.
 */
export const ENTRY_TITLE_SQL =
  "substr(CASE WHEN c.public = 1 THEN COALESCE(CASE WHEN json_type(e.data, '$.title') = 'text' AND json_extract(e.data, '$.title') <> '' " +
  `THEN json_extract(e.data, '$.title') END, e.slug, e.id) ELSE e.id END, 1, ${LABEL_MAX})`;

/**
 * How the log names an entry. A private collection holds what visitors send (a form's name or email, and a slug a
 * submitter may choose), and the log keeps a year, so there it is the id, never text from the entry; a public one shows
 * its title.
 */
export function entryLabel(c: { public: boolean }, data: Record<string, unknown>, slug: string | null, id: string): string {
  return c.public ? entryTitle(data, slug, id) : id;
}

/** The action of a save: no entry before is a create, a status change a publish or an unpublish, anything else an update. */
export function entryAction(before: { status: Status } | null, after: { status: Status }): Action {
  if (!before) return "entry.create";
  if (before.status !== after.status) return after.status === "published" ? "entry.publish" : "entry.unpublish";
  return "entry.update";
}

// --- reading -----------------------------------------------------------------------------------------------------------

/**
 * The filters and page of a read. `since` is inclusive, `until` exclusive. `after` (a row id) reads the rows after it, oldest
 * first, and never goes with `offset`.
 */
export interface ActivityParams {
  since?: string; until?: string; user?: string; action?: string; collection?: string; target?: string; limit?: number; offset?: number;
  after?: number;
}

/** One row as the API shows it: `user` is the name at the time, `detail` parsed, absent values null. */
export interface ActivityItem {
  id: number; at: string; action: string; targetType: string; targetId: string | null; collection: string | null; label: string | null;
  user: string | null; userId: string | null; keyId: string | null; connection: string | null; message: string | null;
  detail: Record<string, unknown> | null;
}

/** A page of the log newest first, by offset. (Type aliases, not interfaces: the MCP tools take them as plain records.) */
export type ActivityOffsetPage = { items: ActivityItem[]; limit: number; offset: number; hasMore: boolean; nextOffset?: number };

/**
 * A page of the log after a row id, oldest first. `nextAfter` is where the next look starts: the last row returned when the
 * page filled up, else the last row examined (it may be a row the caller does not read), or `after` when nothing lies past it.
 * `hasMore`: rows lay past `nextAfter` when the read ran.
 */
export type ActivityAfterPage = { items: ActivityItem[]; limit: number; after: number; nextAfter: number; hasMore: boolean };

export const ACTIVITY_DEFAULT_LIMIT = 50;

/** A mistaken `after`, in the query or in a call. */
function badAfter(received: string): FemtoError {
  return new FemtoError("bad_request", `Invalid after (received "${received}")`, {
    hint: "after is the nextAfter of an earlier answer: a row id, a whole number (0 starts at the oldest row kept).",
  });
}

/** The areas an `action` filter may name as a prefix: `entry.`, `collection.`, ... */
const AREAS = [...new Set(ACTIONS.map((a) => a.slice(0, a.indexOf(".") + 1)))];

/** The filters of GET /api/activity. limit and offset are integers, refused like a list's; after is digits only. */
export function activityParams(query: URLSearchParams): ActivityParams {
  const { limit, offset } = parseListParams(query); // the other names of this read are not list names, so it reads only these two
  const params: ActivityParams = { limit, offset };
  for (const name of ["since", "until", "user", "action", "collection", "target"] as const) {
    const value = query.get(name);
    if (value !== null) params[name] = value;
  }
  const after = query.get("after");
  if (after !== null) {
    if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) throw badAfter(after);
    params.after = Number(after);
  }
  return params;
}

/** An ISO 8601 date or date-time as UTC. Date.parse alone also reads "7" as July 2001, so the shape is checked first. */
function instant(name: string, value: string): string {
  const ms = ISO_RE.test(value) && validDatePrefix(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) {
    throw new FemtoError("bad_request", `Invalid ${name} (received "${value}")`, {
      hint: `${name} is an ISO 8601 date or date-time, such as 2026-12-17, 2026-12-17T09:00:00Z or 2026-12-17T09:00:00+09:00. The CLI also takes a duration before now: 30m, 12h, 7d, 2w.`,
    });
  }
  return new Date(ms).toISOString();
}

interface ActivityDbRow {
  id: number; at: string; user_id: string | null; user_name: string | null; key_id: string | null; connection: string | null; message: string | null;
  action: string; target_type: string; target_id: string | null; collection: string | null; label: string | null; detail: string | null;
}

/** D1 refuses a compound SELECT of more than 5 terms. */
const UNION_TERMS = 5;

/** `selects` joined by UNION ALL, nested so that no compound has more than UNION_TERMS terms. */
function unionAll(selects: string[]): string {
  if (selects.length <= UNION_TERMS) return selects.join(" UNION ALL ");
  const groups: string[] = [];
  for (let i = 0; i < selects.length; i += UNION_TERMS) groups.push(`SELECT * FROM (${selects.slice(i, i + UNION_TERMS).join(" UNION ALL ")})`);
  return unionAll(groups);
}

/**
 * What happened, newest first, one page, as far as the caller may read. Every key but a submitter's reads the log. With
 * `after`, the rows after that row id instead, oldest first, among at most the site's list maximum rows examined (one look's work is
 * bounded however much happened since); the same rows are read, by the same rule.
 *
 * Everyone reads the rows about themselves (own rows): the key rows (key.create, key.revoke, key.connect, key.update,
 * key.refuse, key.redeem, key.reuse, key.rotate) whose key is one of their own keys (child and app keys included), and the
 * user rows whose user is themselves. On these, keyId and connection show only when the acting key is one of their own
 * keys: a row about my key written by an admin never names the admin's key. A reader (no contributor role anywhere) reads
 * only these.
 *
 * A contributor or editor also sees the rows of collections where it is a contributor or editor (collectionsAtLeast): entry
 * and collection rows of those collections, and media rows of public files (collection NULL) or of files private to those
 * collections; never other user, key or site rows, never the '' rows of files gone before 0.31.0 (their collection is
 * unknown), and never keyId or connection there. Where it is a contributor (not an editor) a row shows only when its target
 * is readable: its own rows, collection rows, entry rows of an entry that exists (live or trashed) and is published or its
 * own, and media rows of a file it may open (mediaOpenSql). A delegate (canInvite) also sees the user and key rows whose
 * target is one of the users they invited (now: an invitee made independent leaves the view, past rows too) or such a user's
 * key, without keyId or connection. Through "*" only collections that still exist (live or in the trash) count: a collection
 * deleted for good leaves no row to say it was restricted, so its rows show only to a table (the user's or the key's own)
 * that names it.
 *
 * A manager (and an admin on a child key, on every channel) sees every row, but a key row only when the key's user is in
 * their reach or the key is their own, and keyId and connection only when the row's caller is in their reach or (own rows)
 * the acting key is their own: the rule that hides admin and reader keys from them elsewhere. An admin sees everything. A ''
 * collection reads as null for everyone.
 */
export async function listActivity(ctx: Ctx, params: ActivityParams): Promise<ActivityOffsetPage | ActivityAfterPage> {
  if (ctx.role === "public" || ctx.role === "submitter") assertStaff(ctx); // 401 without a key; a submitter's key reads nothing
  const after = params.after;
  if (after !== undefined) {
    if (!Number.isSafeInteger(after) || after < 0) throw badAfter(String(after));
    if (params.offset !== undefined) {
      throw new FemtoError("bad_request", "after and offset do not go together", { hint: "after continues from nextAfter; drop offset." });
    }
  }
  let where: string[] = [];
  // Numbered parameters: a read by branches repeats the filters in every branch, and D1 takes at most 100 bound values. A
  // parameter is made only where it is used (once), since D1 refuses a value the statement does not take.
  const binds: unknown[] = [];
  const param = (value: unknown): string => `?${binds.push(value)}`;
  const once = <T>(make: () => T): (() => T) => { let made: { v: T } | undefined; return () => (made ??= { v: make() }).v; };
  /** A fragment with ? placeholders, its binds as numbered parameters. */
  const numbered = (fragment: { sql: string; binds: unknown[] }): string => {
    let next = 0;
    return fragment.sql.replace(/\?/g, () => param(fragment.binds[next++]));
  };
  if (params.since !== undefined) where.push(`a.at >= ${param(instant("since", params.since))}`);
  if (params.until !== undefined) where.push(`a.at < ${param(instant("until", params.until))}`);
  if (params.user !== undefined) {
    const user = await findUser(ctx, params.user);
    if (!user) throw userNotFound(params.user);
    where.push(`a.user_id = ${param(user.id)}`);
  }
  if (params.action !== undefined) {
    const action = params.action;
    if ((ACTIONS as readonly string[]).includes(action)) where.push(`a.action = ${param(action)}`);
    else if (AREAS.includes(action)) where.push(`a.action LIKE ${param(`${action}%`)}`); // an area has no LIKE wildcard in it
    else {
      throw new FemtoError("bad_request", `Unknown action "${action}"`, {
        hint: `action is one of ${ACTIONS.join(", ")}, or an area ending in a dot for all of its actions: ${AREAS.join(", ")}.`,
      });
    }
  }
  if (params.collection !== undefined) {
    // '' would find the rows of files gone before 0.31.0, whose collection is unknown.
    if (params.collection === "") {
      throw new FemtoError("bad_request", 'Invalid collection (received "")', { hint: "collection is a collection name, such as news." });
    }
    where.push(`a.collection = ${param(params.collection)}`);
  }
  // Every target type named, so the lookup is a search of activity_target (target_type, target_id), not a walk of the log.
  if (params.target !== undefined) where.push(`a.target_type IN (${TARGET_TYPES.map((t) => `'${t}'`).join(", ")}) AND a.target_id = ${param(params.target)}`);

  const windowSize = capsOf(ctx.env).list;
  const limit = clampInt(params.limit, ACTIVITY_DEFAULT_LIMIT, 1, windowSize);
  const offset = clampInt(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const order = "ORDER BY a.at DESC, a.id DESC";
  const whereSql = (terms: string[]) => (terms.length ? ` WHERE ${terms.join(" AND ")}` : "");
  // The caller's id, and its keys (index keys_user; keys are never deleted).
  const me = once(() => param(ctx.user?.id ?? null));
  const ownKeys = once(() => `(SELECT id FROM keys WHERE user_id = ${me()})`);
  /** The rows about the caller: its keys' rows and its user's rows. */
  const own = once(() => `((a.target_type = 'key' AND a.target_id IN ${ownKeys()}) OR (a.target_type = 'user' AND a.target_id = ${me()}))`);
  /** An own row written with one of the caller's keys: the only rows whose keyId and connection it reads by being itself. */
  const ownByOwnKey = once(() => `(${own()} AND a.key_id IN ${ownKeys()})`);
  let keyId = "a.key_id";
  let connection = "a.connection";
  /** A read by branches (a table without "*"): their union finds the page's ids. */
  let union: string[] | null = null;
  /** A WITH clause the branches share (the band's rule, written once). */
  let shared = "";
  if (canManagePeople(ctx.role)) {
    // A manager's reach (an admin's child key's too), its binds as numbered parameters (repeated uses share them).
    const reach = numbered(reachSql(ctx, "u"));
    if (reach !== "") {
      const callerInReach = `EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id${reach})`;
      const shown = ctx.user ? `${callerInReach} OR ${ownByOwnKey()}` : callerInReach;
      keyId = `CASE WHEN ${shown} THEN a.key_id END`;
      connection = `CASE WHEN ${shown} THEN a.connection END`;
      // Keys are never deleted, so a key row always finds its key.
      const ownKey = ctx.user ? ` OR a.target_id IN ${ownKeys()}` : "";
      where.push(`(a.target_type <> 'key' OR EXISTS (SELECT 1 FROM keys k JOIN users u ON u.id = k.user_id WHERE k.id = a.target_id${reach})${ownKey})`);
    }
  } else {
    // Entry, collection and media rows and the caller's own rows; keyId and connection only on own rows written with an own
    // key. The + keeps activity_target out of the plan (it would read every such row and sort them); a target filter still uses it.
    keyId = ctx.user ? `CASE WHEN ${ownByOwnKey()} THEN a.key_id END` : "NULL";
    connection = ctx.user ? `CASE WHEN ${ownByOwnKey()} THEN a.connection END` : "NULL";
    const filters = [...where];
    const staff = ["+a.target_type IN ('entry', 'collection', 'media')"];
    // The rows of collections where the caller is a contributor or editor (call 8: a reader entry names no drafts), and public
    // files; none for a reader.
    const set = collectionsAtLeast(ctx, "contributor");
    const reads = set.all || set.only.length > 0;
    // Where it is a contributor and not an editor (the band), a row shows only when its target is readable to the caller:
    // one primary-key lookup per row, and for a file the open check.
    const editors = collectionsAtLeast(ctx, "editor");
    const edits = (name: string) => (editors.all ? !editors.except.includes(name) : editors.only.includes(name));
    const band = once(() => {
      const open = numbered(mediaOpenSql(ctx, { alias: "m", many: true }));
      return `(a.user_id = ${me()} OR a.target_type = 'collection' OR ` +
        `(a.target_type = 'entry' AND EXISTS (SELECT 1 FROM entries e WHERE e.id = a.target_id AND (e.status = 'published' OR e.created_by = ${me()}))) OR ` +
        `(a.target_type = 'media' AND EXISTS (SELECT 1 FROM media m WHERE m.id = a.target_id AND ${open})))`;
    });
    /** The band's rule in a read that is not split in branches: rows of collections where the caller edits pass. */
    const bandWalk = () => {
      const edited = numbered(collectionsSql(ctx, "editor", "a.collection"));
      return `(a.collection IS NULL OR ${edited === "0" ? "" : `${edited} OR `}${band()})`;
    };
    const hasBand = set.all ? !(editors.all && editors.except.every((n) => set.except.includes(n))) : set.only.some((n) => !edits(n));
    // A delegate also reads the user and key rows of the users they invited now (call: what a delegate reads).
    const others: string[] = [];
    if (isDelegate(ctx)) {
      const id = me();
      others.push(`((a.target_type = 'user' AND a.target_id IN (SELECT id FROM users WHERE invited_by = ${id})) OR ` +
        `(a.target_type = 'key' AND a.target_id IN (SELECT k.id FROM keys k JOIN users u ON u.id = k.user_id WHERE u.invited_by = ${id})))`);
    }
    if (ctx.user) others.push(own());
    /** The terms of a read that is not split in branches: the staff rows, or those or the other rows. */
    const walk = (): string[] => {
      if (others.length === 0) return reads ? [...filters, ...staff] : [...filters, "0"];
      return [...filters, `(${[...(reads ? [`(${staff.join(" AND ")})`] : []), ...others].join(" OR ")})`];
    };
    if (set.all) {
      // Walks activity_at, skipping the few rows it may not see ('' and the collections below contributor).
      staff.push(set.except.length
        ? `(a.collection IS NULL OR (a.collection <> '' AND a.collection NOT IN (SELECT value FROM json_each(${param(JSON.stringify(set.except))}))))`
        : "(a.collection IS NULL OR a.collection <> '')");
      // "*" reaches only collections that still exist, live or in the trash: a collection deleted for good leaves no row to
      // say it was restricted. A name the user's or the key's own table writes keeps the rule above. One probe of the
      // collections name index per row with a collection.
      if (ctx.user) {
        const u = ctx.user;
        const named = [...new Set([...Object.keys(u.storedRoles), ...Object.keys(u.keyRoles ?? {})])].filter((n) => n !== "*").sort();
        const kept = named.length ? `a.collection IN (SELECT value FROM json_each(${param(JSON.stringify(named))})) OR ` : "";
        staff.push(`(a.collection IS NULL OR ${kept}EXISTS (SELECT 1 FROM collections c WHERE c.name = a.collection))`);
      }
      if (hasBand) staff.push(bandWalk());
      where = walk();
    } else if (params.target !== undefined || after !== undefined) {
      // A target's rows are few, found by activity_target; an after read examines at most its window of rows. Both walk the
      // rows with every term per row, never by the branches below.
      if (reads) {
        staff.push(`(a.collection IN (SELECT value FROM json_each(${param(JSON.stringify(set.only))})) OR (a.target_type = 'media' AND a.collection IS NULL))`);
        if (hasBand) staff.push(bandWalk());
      }
      where = walk();
    } else {
      // One branch per collection of the set (on activity_collection) and one for public files (on activity_public_media,
      // which the planner would not pick), each reading at most offset + limit + 1 rows newest first: a small collection is
      // never found by walking the whole log. A collection filter never finds a public file's row, so it drops that branch.
      // A table holds at most 100 distinct names (checkedRoles), so no branch repeats. A delegate's invitees' rows and the
      // caller's own rows are one more branch each.
      const json = once(() => param(JSON.stringify(set.only)));
      const bound = once(() => param(offset + limit + 1));
      const branch = (from: string, terms: string[]) => `SELECT * FROM (SELECT a.id, a.at FROM ${from}${whereSql(terms)} ${order} LIMIT ${bound()})`;
      // The band's rule is written once, as a view each band branch looks a row up in by id (one more primary-key lookup per
      // row): copied into 100 branches it would pass D1's 100,000-byte limit on a statement. NOT MATERIALIZED: never built
      // whole, only searched for the row at hand.
      const seen = once(() => {
        shared = `WITH seen(id) AS NOT MATERIALIZED (SELECT a.id FROM activity a WHERE ${band()}) `;
        return "EXISTS (SELECT 1 FROM seen WHERE seen.id = a.id)";
      });
      union = set.only.map((name, i) =>
        branch("activity a", [...filters, ...staff, `a.collection = json_extract(${json()}, '$[${i}]')`, ...(edits(name) ? [] : [seen()])]));
      if (params.collection === undefined && reads) {
        union.push(branch("activity a INDEXED BY activity_public_media", [...filters, ...staff, "a.target_type = 'media' AND a.collection IS NULL"]));
      }
      for (const other of others) union.push(branch("activity a", [...filters, other]));
      if (union.length === 0) {
        // No collection and a collection filter, or a context with nothing to read: nothing to read.
        union = null;
        where = [...filters, "0"];
      }
    }
  }
  const columns =
    `a.id, a.at, a.user_id, a.user_name, ${keyId} AS key_id, ${connection} AS connection, a.message, a.action, a.target_type, ` +
    "a.target_id, NULLIF(a.collection, '') AS collection, a.label, a.detail";
  const item = (r: ActivityDbRow): ActivityItem => ({
    id: r.id, at: r.at, action: r.action, targetType: r.target_type, targetId: r.target_id, collection: r.collection, label: r.label,
    user: r.user_name, userId: r.user_id, keyId: r.key_id, connection: r.connection, message: r.message,
    detail: r.detail === null ? null : (JSON.parse(r.detail) as Record<string, unknown>),
  });

  if (after !== undefined) {
    // The window: the next rows by id (a search of the primary key), the caller's terms applied to them, the first `limit`
    // that pass. The edge says where the window ended (null: nothing past `after`) and whether rows lie past it; one batch,
    // so both see the same log.
    const pageSql =
      `SELECT ${columns} FROM (SELECT * FROM activity WHERE id > ${param(after)} ORDER BY id LIMIT ${param(windowSize)}) a${whereSql(where)} ` +
      `ORDER BY a.id LIMIT ${param(limit)}`;
    const edge = ctx.db
      .prepare(
        "SELECT e.last, EXISTS (SELECT 1 FROM activity x WHERE x.id > e.last) AS more, (SELECT max(id) FROM activity) AS newest " +
          "FROM (SELECT max(id) AS last FROM (SELECT id FROM activity WHERE id > ?1 ORDER BY id LIMIT ?2)) e",
      )
      .bind(after, windowSize);
    const [pageResult, edgeResult] = await ctx.db.batch([ctx.db.prepare(pageSql).bind(...binds), edge]);
    const { last, more, newest } = edgeResult!.results[0] as { last: number | null; more: number | null; newest: number | null };
    // Ids only grow (retention removes the oldest rows), so an `after` past the newest row comes from another log: a site
    // recreated since the value was kept. Refused, so the caller does not wait in silence until the new log passes it.
    if (after > (newest ?? 0)) {
      throw new FemtoError("bad_request", `after ${after} is past the newest row (${newest ?? "none yet"})`, {
        hint: "The log was probably started again (a recreated site). Drop the kept value and start again: read without after " +
          "and go on from the newest row's id, or use after=0.",
      });
    }
    const items = (pageResult!.results as ActivityDbRow[]).map(item);
    if (items.length === limit) {
      const nextAfter = items.at(-1)!.id;
      return { items, limit, after, nextAfter, hasMore: last !== null && (nextAfter < last || more === 1) };
    }
    return { items, limit, after, nextAfter: last ?? after, hasMore: more === 1 };
  }

  const sql = union
    ? `${shared}SELECT ${columns} FROM (SELECT id, at FROM (${unionAll(union)}) ORDER BY at DESC, id DESC LIMIT ${param(limit + 1)} ` +
      `OFFSET ${param(offset)}) p JOIN activity a ON a.id = p.id ORDER BY p.at DESC, p.id DESC`
    : `SELECT ${columns} FROM activity a${whereSql(where)} ${order} LIMIT ${param(limit + 1)} OFFSET ${param(offset)}`;
  const page = ctx.db.prepare(sql).bind(...binds);
  const { rows, hasMore } = await runPage<ActivityDbRow>(ctx.db, page, limit);
  return { items: rows.map(item), limit, offset, hasMore, ...(hasMore && { nextOffset: offset + rows.length }) };
}
