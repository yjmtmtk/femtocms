import type { Ctx } from "./context";
import { FemtoError, invalid } from "./errors";

// Write limits of a key (keys.limits since schema 12): up to three `{ count, per }` entries, counted per root key.

/** The windows a limit can count in: the calendar minute, hour, day, month or year (UTC). */
export type LimitPer = "minute" | "hour" | "day" | "month" | "year";

/** At most `count` writes in each `per` window. */
export interface KeyLimit { count: number; per: LimitPer }

const PERS: readonly LimitPer[] = ["minute", "hour", "day", "month", "year"];
const MAX_LIMITS = 3;

/** What a submitter key gets when it is made without limits of its own. */
export const SUBMITTER_DEFAULT_LIMITS: KeyLimit[] = [{ count: 5, per: "minute" }, { count: 100, per: "day" }];

/** `{ count: 5, per: "minute" }` as `"5/minute"`. */
export const formatLimit = (l: KeyLimit): string => `${l.count}/${l.per}`;

/**
 * Reads limits given as `"<count>/<per>"` strings (`["5/minute", "100/day"]`): null for none (undefined, null or an empty
 * list), else the parsed list. A malformed item, a count that is not a positive integer, a window given twice and more than
 * three limits are `validation_failed`, naming the item.
 */
export function parseLimits(input: unknown, path = "limits"): KeyLimit[] | null {
  if (input === undefined || input === null) return null;
  const expected = 'an array of "<count>/<per>" strings, such as ["5/minute", "100/day"] (per: minute, hour, day, month or year)';
  if (!Array.isArray(input)) throw invalid([{ path, message: "must be an array of limit strings", expected, received: input }]);
  if (input.length === 0) return null;
  if (input.length > MAX_LIMITS) {
    throw invalid([{ path, message: `at most ${MAX_LIMITS} limits`, received: input.length }], undefined, "Keep one limit per window and at most three.");
  }
  const limits: KeyLimit[] = [];
  input.forEach((item, i) => {
    const at = `${path}[${i}]`;
    const m = typeof item === "string" ? /^(\d+)\/([a-z]+)$/.exec(item) : null;
    if (!m || !PERS.includes(m[2] as LimitPer)) throw invalid([{ path: at, message: "must look like 5/minute", expected, received: item }]);
    const count = Number(m[1]);
    if (!Number.isSafeInteger(count) || count < 1) throw invalid([{ path: at, message: "the count must be a positive whole number", received: item }]);
    const per = m[2] as LimitPer;
    if (limits.some((l) => l.per === per)) throw invalid([{ path: at, message: `a second limit for ${per}`, received: item }], undefined, "Give each window one limit.");
    limits.push({ count, per });
  });
  return limits;
}

/** The UTC window of this length that holds `now`: its first moment (ISO) and its end (exclusive). */
export function windowOf(per: LimitPer, now: Date): { start: string; end: Date } {
  const [y, mo, d, h, mi] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes()];
  const [from, to] =
    per === "minute" ? [Date.UTC(y, mo, d, h, mi), Date.UTC(y, mo, d, h, mi + 1)]
    : per === "hour" ? [Date.UTC(y, mo, d, h), Date.UTC(y, mo, d, h + 1)]
    : per === "day" ? [Date.UTC(y, mo, d), Date.UTC(y, mo, d + 1)]
    : per === "month" ? [Date.UTC(y, mo), Date.UTC(y, mo + 1)]
    : [Date.UTC(y, 0), Date.UTC(y + 1, 0)];
  return { start: new Date(from).toISOString(), end: new Date(to) };
}

// Raises the counter by ?n only while it stays within the limit; an insert only when n itself fits.
const UPSERT = `INSERT INTO key_counts (key_id, per, window_start, count) SELECT ?, ?, ?, ? WHERE ? <= ?
  ON CONFLICT (key_id, per, window_start) DO UPDATE SET count = count + ? WHERE count + ? <= ?`;

/**
 * Uses up `n` writes of the calling key (counted on its root key) in every window of its limits, in one batch. A no-op for a
 * key without limits. When any limit has no room for `n` more, nothing is added for that limit and the call is refused with
 * `rate_limited` naming the first full limit, with `retryAfter` the seconds until its window ends. A refused call counts in
 * none of the limits: the windows it raised are given back `n` in a second batch, so refusals (a bot, an agent retrying
 * without waiting) never use up the other windows. A request needing more than some limit's whole count can never fit, so it
 * is refused before anything is counted, as `rate_limited` without `retryAfter` (waiting would not help).
 */
export async function consumeWrites(ctx: Ctx, n: number): Promise<void> {
  const key = ctx.key;
  if (!key?.limits) return;
  const smallest = key.limits.reduce((a, b) => (b.count < a.count ? b : a));
  if (n > smallest.count) {
    throw new FemtoError("rate_limited", `This request needs ${n} writes but this key allows at most ${smallest.count} per ${smallest.per}`, {
      hint: `Send at most ${smallest.count} per batch.`,
    });
  }
  const now = ctx.now();
  const windows = key.limits.map((l) => ({ limit: l, ...windowOf(l.per, now) }));
  const results = await ctx.db.batch(
    windows.flatMap((w) => [
      ctx.db.prepare(UPSERT).bind(key.rootId, w.limit.per, w.start, n, n, w.limit.count, n, n, w.limit.count),
      ctx.db.prepare("DELETE FROM key_counts WHERE key_id = ? AND per = ? AND window_start < ?").bind(key.rootId, w.limit.per, w.start),
    ]),
  );
  const full = windows.findIndex((_, i) => results[i * 2].meta.changes === 0);
  if (full < 0) return;
  const raised = windows.filter((_, i) => results[i * 2].meta.changes > 0);
  if (raised.length) {
    await ctx.db.batch(raised.map((r) =>
      ctx.db.prepare("UPDATE key_counts SET count = count - ? WHERE key_id = ? AND per = ? AND window_start = ?").bind(n, key.rootId, r.limit.per, r.start)));
  }
  const w = windows[full];
  throw new FemtoError("rate_limited", `Too many writes for this key (${formatLimit(w.limit)})`, {
    hint: `Writes are counted per UTC ${w.limit.per}; try again after ${w.end.toISOString()}.`,
    retryAfter: Math.max(1, Math.ceil((w.end.getTime() - now.getTime()) / 1000)),
  });
}
