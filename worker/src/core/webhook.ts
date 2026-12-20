import { logRows, logSelect } from "./activity";
import { refuseChildKey, requireAdmin } from "./access";
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { VERSION } from "../version";

// The rebuild webhook: one site-wide URL. A minute cron (see `scheduled` in index.ts) compares a fingerprint of what the
// public can see with the one last delivered, and POSTs when it changed. A burst of edits gives one call, and a scheduled
// publishedAt arriving or an unpublishAt passing changes the fingerprint by itself.
//
// The fingerprint reads every public entry, so the minute tick does not compute it each time. It first reads a change
// signature from indexes only (changeSignature): each collection's newest entries.updated_at, the live collections' count,
// newest updated_at and row id sum, and the public_seq counter; plus whether a published entry's publishedAt or any
// unpublishAt falls between the last check and now, or an entry or a collection was saved shortly before the last check (a
// save that committed late; see WRITE_LOOKBACK_MS). Only when the signature differs from the stored one, or `due` is true, is the
// fingerprint computed (and a draft edit, which moves the signature, still sends nothing).
// Every save moves entries.updated_at or collections.updated_at. Trash and restore (of entries and collections), reset and
// import change what the public sees without moving either, so they bump public_seq in their own batch (bumpPublicSeq):
// without it, trashing entry A and restoring entry B in the same minute would leave the signature as it was.

const KEYS = {
  url: "webhook_url",
  fingerprint: "webhook_fingerprint",
  failures: "webhook_failures",
  lastSentAt: "webhook_last_sent_at",
  lastAttemptAt: "webhook_last_attempt_at",
  lastStatus: "webhook_last_status",
  lastError: "webhook_last_error",
  signature: "webhook_signature",
  /** The end of the window the stored signature covers: a scheduled time after it is still to be seen. */
  checkedAt: "webhook_checked_at",
} as const;

/** A counter of the changes the public can see that move no updated_at. Not cleared with the webhook settings. */
export const PUBLIC_SEQ_KEY = "public_seq";

/** Counts one such change. Put it in the batch of the write it counts. */
export const bumpPublicSeq = (db: D1Database): D1PreparedStatement =>
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('${PUBLIC_SEQ_KEY}', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`,
  );

export const WEBHOOK_URL_MAX_LENGTH = 500;
/** Consecutive failed deliveries of one change before it is given up (the fingerprint is stored anyway). */
export const WEBHOOK_MAX_FAILURES = 3;
const TIMEOUT_MS = 10_000;

/** `lastSentAt` is the last successful delivery; `lastAttemptAt` the last delivery tried (success, failure or give-up). */
export interface WebhookState {
  url: string | null; lastSentAt: string | null; lastAttemptAt: string | null; lastStatus: number | null; lastError: string | null;
}

async function readSettings(ctx: Ctx): Promise<Map<string, string>> {
  const { results } = await ctx.db.prepare("SELECT key, value FROM settings WHERE key LIKE 'webhook\\_%' ESCAPE '\\'").all<{ key: string; value: string }>();
  return new Map(results.map((r) => [r.key, r.value]));
}

const stateOf = (s: Map<string, string>): WebhookState => ({
  url: s.get(KEYS.url) ?? null,
  lastSentAt: s.get(KEYS.lastSentAt) ?? null,
  lastAttemptAt: s.get(KEYS.lastAttemptAt) ?? null,
  lastStatus: s.has(KEYS.lastStatus) ? Number(s.get(KEYS.lastStatus)) : null,
  lastError: s.get(KEYS.lastError) ?? null,
});

const put = (ctx: Ctx, key: string, value: string) =>
  ctx.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(key, value);
const del = (ctx: Ctx, key: string) => ctx.db.prepare("DELETE FROM settings WHERE key = ?").bind(key);

/**
 * What the public can see right now, as a short string: the published, visible entries of public, live collections
 * (count, newest update, sum of row ids, so trashing one entry and restoring another still differs) and the live
 * collections (count, newest update). Media-only changes (alt text) do not show here.
 */
export async function publicFingerprint(ctx: Ctx): Promise<string> {
  const now = ctx.now().toISOString();
  const row = await ctx.db
    .prepare(
      "SELECT (SELECT COUNT(*) || '/' || COALESCE(MAX(e.updated_at), '') || '/' || TOTAL(e.rowid) FROM entries e " +
        "JOIN collections c ON c.id = e.collection_id WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL AND c.public = 1 " +
        "AND e.status = 'published' AND e.published_at <= ? AND (e.unpublish_at IS NULL OR e.unpublish_at > ?)) " +
        "|| ' ' || (SELECT COUNT(*) || '/' || COALESCE(MAX(updated_at), '') FROM collections WHERE deleted_at IS NULL) AS fp",
    )
    .bind(now, now)
    .first<{ fp: string }>();
  return row!.fp;
}

/**
 * How far before the window start an entry's or a collection's updated_at still makes a tick check the fingerprint. A save
 * takes its time (`now`) a round trip or more before it commits, so a save can commit after a later one, after a tick has
 * stored the newer time as the newest: its own updated_at then moves no maximum (nor the collections' count or row id
 * sum). The lookback is longer than any write's time between taking `now` and committing, so such a save is still seen.
 * Cost: each change makes about two more ticks compute the fingerprint. The lookback ends at the tick's now, so an
 * updated_at in the future (an imported updatedAt) counts only in the ticks just after that time arrives. The fingerprint
 * still decides whether anything is sent, so this costs reads, never a wrong or missed call.
 */
export const WRITE_LOOKBACK_MS = 120_000;

/**
 * The change signature and `due`, in one statement that reads entries only through indexes (entries_updated,
 * entries_status, entries_unpublish): a few rows per collection, whatever the entry count. Every part is COALESCEd, so
 * the signature is never NULL. `due` is true when a published entry's publishedAt or any unpublishAt fell in
 * (since, now], or a live collection's entry or any collection has updated_at in (since − WRITE_LOOKBACK_MS, now]; false
 * when `since` is null (a NULL bound compares to nothing).
 */
export async function changeSignature(ctx: Ctx, since: string | null, now: string): Promise<{ signature: string; due: boolean }> {
  const lookback = since === null ? null : new Date(Date.parse(since) - WRITE_LOOKBACK_MS).toISOString();
  const row = await ctx.db
    .prepare(
      "SELECT (SELECT COALESCE(group_concat(m, ','), '') FROM (SELECT COALESCE((SELECT MAX(e.updated_at) FROM entries e " +
        "WHERE e.collection_id = c.id), '') AS m FROM collections c ORDER BY c.rowid)) " +
        "|| ' ' || (SELECT COUNT(*) || '/' || COALESCE(MAX(updated_at), '') || '/' || TOTAL(rowid) FROM collections WHERE deleted_at IS NULL) " +
        `|| ' ' || COALESCE((SELECT value FROM settings WHERE key = '${PUBLIC_SEQ_KEY}'), '0') AS signature, ` +
        "(EXISTS (SELECT 1 FROM collections c WHERE EXISTS (SELECT 1 FROM entries e WHERE e.collection_id = c.id " +
        "AND e.deleted_at IS NULL AND e.status = 'published' AND e.published_at > ? AND e.published_at <= ?)) " +
        "OR EXISTS (SELECT 1 FROM entries WHERE unpublish_at > ? AND unpublish_at <= ?) " +
        "OR EXISTS (SELECT 1 FROM collections c WHERE c.deleted_at IS NULL AND EXISTS (SELECT 1 FROM entries e " +
        "WHERE e.collection_id = c.id AND e.updated_at > ? AND e.updated_at <= ?)) " +
        "OR EXISTS (SELECT 1 FROM collections WHERE updated_at > ? AND updated_at <= ?)) AS due",
    )
    .bind(since, now, since, now, lookback, now, lookback, now)
    .first<{ signature: string; due: number }>();
  return { signature: row!.signature, due: row!.due === 1 };
}

/** Admin only, with a root key: a child key reaches at most what a manager reaches, and a manager has no webhook. */
export function requireWebhookCaller(ctx: Ctx): void {
  requireAdmin(ctx);
  refuseChildKey(ctx, "A child key cannot use the rebuild webhook",
    "Use your own admin key, not an app's (a terminal or script using this same key is refused too). A child key reaches at most what a manager reaches.");
}

export async function getWebhook(ctx: Ctx): Promise<WebhookState> {
  requireWebhookCaller(ctx);
  return stateOf(await readSettings(ctx));
}

/** Sets the URL (absolute https, at most 500 characters). The current fingerprint is stored with it, so setting never fires. */
export async function setWebhook(ctx: Ctx, url: unknown): Promise<WebhookState> {
  requireWebhookCaller(ctx);
  const problem = urlProblem(url);
  if (problem) {
    throw new FemtoError("validation_failed", "Invalid input", {
      issues: [{ path: "url", message: problem, expected: `an https:// URL of at most ${WEBHOOK_URL_MAX_LENGTH} characters`, received: url }],
      hint: "Use the deploy hook URL your host gives you (Cloudflare Pages, Netlify and Vercel deploy hooks accept a POST).",
    });
  }
  const now = ctx.now().toISOString();
  // The signature first: a write between the two reads shows as a changed signature at the next tick.
  const { signature } = await changeSignature(ctx, null, now);
  await ctx.db.batch([
    ...Object.values(KEYS).map((k) => del(ctx, k)),
    put(ctx, KEYS.url, url as string),
    put(ctx, KEYS.fingerprint, await publicFingerprint(ctx)),
    put(ctx, KEYS.signature, signature),
    put(ctx, KEYS.checkedAt, now),
    // Only the origin: a deploy hook URL carries its secret in the path.
    ...logRows(ctx, [{ action: "webhook.set", targetType: "site", targetId: null, label: new URL(url as string).origin }]),
  ]);
  return getWebhook(ctx);
}

export async function clearWebhook(ctx: Ctx): Promise<WebhookState> {
  requireWebhookCaller(ctx);
  await ctx.db.batch([
    // Before the deletes, and only when a URL was set.
    ...logSelect(ctx, `SELECT 'webhook.clear', 'site', NULL, NULL, NULL, NULL WHERE EXISTS (SELECT 1 FROM settings WHERE key = '${KEYS.url}')`, []),
    ...Object.values(KEYS).map((k) => del(ctx, k)),
  ]);
  return getWebhook(ctx);
}

function urlProblem(url: unknown): string | undefined {
  if (typeof url !== "string" || url === "") return "url is required";
  if (url.length > WEBHOOK_URL_MAX_LENGTH) return `url is longer than ${WEBHOOK_URL_MAX_LENGTH} characters`;
  if (!/^https:\/\//i.test(url)) return "url must start with https://";
  try {
    new URL(url);
  } catch {
    return "url is not a valid URL";
  }
  return undefined;
}

export type WebhookRun = "none" | "unchanged" | "sent" | "failed" | "gave_up";

/** One cron tick. Internal: no role check. `fetcher` is for tests. */
export async function runWebhook(ctx: Ctx, fetcher: typeof fetch = fetch): Promise<WebhookRun> {
  // The schedule can outlive the URL (cf cannot remove it), so the common tick is this one small read.
  const set = await ctx.db.prepare(`SELECT value FROM settings WHERE key = '${KEYS.url}'`).first<{ value: string }>();
  if (!set?.value) return "none";
  const s = await readSettings(ctx);
  const url = set.value;
  const at = ctx.now().toISOString();
  const stored = s.get(KEYS.signature);
  const { signature, due } = await changeSignature(ctx, s.get(KEYS.checkedAt) ?? null, at);
  // Nothing stored yet (a site from before the signature) counts as changed: the fingerprint decides.
  if (stored !== undefined && signature === stored && !due) return "unchanged";

  // The signature and the window move only with the fingerprint, so a failed delivery keeps both and the next tick retries.
  const seen = [put(ctx, KEYS.signature, signature), put(ctx, KEYS.checkedAt, at)];
  const fingerprint = await publicFingerprint(ctx);
  if (fingerprint === s.get(KEYS.fingerprint)) {
    await ctx.db.batch(seen);
    return "unchanged";
  }

  let status: number | null = null;
  let error: string | null = null;
  try {
    const res = await fetcher(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": `femtocms/${VERSION}` },
      body: JSON.stringify({ site: ctx.siteName, event: "content_changed", at }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    await res.body?.cancel();
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  if (error === null) {
    await ctx.db.batch([
      put(ctx, KEYS.fingerprint, fingerprint), ...seen, put(ctx, KEYS.lastSentAt, at), put(ctx, KEYS.lastAttemptAt, at),
      put(ctx, KEYS.lastStatus, String(status)), del(ctx, KEYS.lastError), del(ctx, KEYS.failures),
    ]);
    return "sent";
  }
  const failures = Number(s.get(KEYS.failures) ?? "0") + 1;
  const givesUp = failures >= WEBHOOK_MAX_FAILURES;
  await ctx.db.batch([
    put(ctx, KEYS.lastAttemptAt, at),
    status === null ? del(ctx, KEYS.lastStatus) : put(ctx, KEYS.lastStatus, String(status)),
    put(ctx, KEYS.lastError, givesUp ? `${error} (gave up after ${failures} attempts)` : error),
    ...(givesUp ? [put(ctx, KEYS.fingerprint, fingerprint), ...seen, del(ctx, KEYS.failures)] : [put(ctx, KEYS.failures, String(failures))]),
  ]);
  return givesUp ? "gave_up" : "failed";
}
