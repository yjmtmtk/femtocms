import type { Ctx } from "./context";
import type { Status } from "./types";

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
  "media.replace", "media.restore_version", "media.trash", "media.restore",
  "trash.empty",
  "user.add", "user.update", "user.remove",
  "key.create", "key.revoke", "key.connect",
  "webhook.set", "webhook.clear", "site.import", "site.reset",
] as const;
export type Action = (typeof ACTIONS)[number];
export type TargetType = "entry" | "collection" | "media" | "user" | "key" | "site";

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

/** The column list every log INSERT starts with; the caller's five values come first. */
export const INSERT_ACTIVITY =
  "INSERT INTO activity (at, user_id, user_name, key_id, connection, action, target_type, target_id, collection, label, detail)";

/** at, user_id, user_name, key_id, connection: the same for every row of one operation. */
function callerValues(ctx: Ctx): unknown[] {
  return [ctx.now().toISOString(), ctx.user?.id ?? null, ctx.user?.name ?? null, ctx.key?.id ?? null, ctx.key?.connection ?? null];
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
      `${INSERT_ACTIVITY} SELECT ?, ?, ?, ?, ?, ${J("action")}, ${J("targetType")}, ${J("targetId")}, ${J("collection")}, ` +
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
    ctx.db.prepare(`${INSERT_ACTIVITY} SELECT ?, ?, ?, ?, ?, s.* FROM (${select}) s`).bind(...callerValues(ctx), ...binds),
    retention(ctx),
  ];
}

/**
 * Removes up to ACTIVITY_PRUNE_BATCH rows older than ACTIVITY_KEEP_DAYS. It runs with every logged write (the cron is
 * opt-in), and when nothing has expired it is one probe of the `at` index.
 */
export function retention(ctx: Ctx): D1PreparedStatement {
  const cutoff = new Date(ctx.now().getTime() - ACTIVITY_KEEP_DAYS * 86_400_000).toISOString();
  return ctx.db
    .prepare(`DELETE FROM activity WHERE id IN (SELECT id FROM activity WHERE at < ? LIMIT ${ACTIVITY_PRUNE_BATCH})`)
    .bind(cutoff);
}

/**
 * entryTitle in SQL, for entries `e` of collections `c`: the first `text` field's value when it is a non-empty string,
 * else the slug, else the id, cut to LABEL_MAX characters. Field names match FIELD_NAME_RE, so `'$.' || name` is a safe
 * JSON path.
 */
export const ENTRY_TITLE_SQL =
  "substr(COALESCE((SELECT CASE WHEN json_type(e.data, t.p) = 'text' AND json_extract(e.data, t.p) <> '' THEN json_extract(e.data, t.p) END " +
  "FROM (SELECT '$.' || json_extract(f.value, '$.name') AS p FROM json_each(c.fields) f " +
  `WHERE json_extract(f.value, '$.type') = 'text' ORDER BY f.key LIMIT 1) t), e.slug, e.id), 1, ${LABEL_MAX})`;

/** The action of a save: no entry before is a create, a status change a publish or an unpublish, anything else an update. */
export function entryAction(before: { status: Status } | null, after: { status: Status }): Action {
  if (!before) return "entry.create";
  if (before.status !== after.status) return after.status === "published" ? "entry.publish" : "entry.unpublish";
  return "entry.update";
}
