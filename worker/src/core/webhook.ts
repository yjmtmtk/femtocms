import { requireAdmin, type Ctx } from "./context";
import { FemtoError } from "./errors";
import { VERSION } from "../version";

// The rebuild webhook: one site-wide URL. A minute cron (see `scheduled` in index.ts) compares a fingerprint of what the
// public can see with the one last delivered, and POSTs when it changed. Write paths are never touched: a burst of edits
// gives one call, and a scheduled publishedAt arriving or an unpublishAt passing changes the fingerprint by itself.

const KEYS = {
  url: "webhook_url",
  fingerprint: "webhook_fingerprint",
  failures: "webhook_failures",
  lastSentAt: "webhook_last_sent_at",
  lastAttemptAt: "webhook_last_attempt_at",
  lastStatus: "webhook_last_status",
  lastError: "webhook_last_error",
} as const;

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

export async function getWebhook(ctx: Ctx): Promise<WebhookState> {
  requireAdmin(ctx);
  return stateOf(await readSettings(ctx));
}

/** Sets the URL (absolute https, at most 500 characters). The current fingerprint is stored with it, so setting never fires. */
export async function setWebhook(ctx: Ctx, url: unknown): Promise<WebhookState> {
  requireAdmin(ctx);
  const problem = urlProblem(url);
  if (problem) {
    throw new FemtoError("validation_failed", "Invalid input", {
      issues: [{ path: "url", message: problem, expected: `an https:// URL of at most ${WEBHOOK_URL_MAX_LENGTH} characters`, received: url }],
      hint: "Use the deploy hook URL your host gives you (Cloudflare Pages, Netlify and Vercel deploy hooks accept a POST).",
    });
  }
  await ctx.db.batch([
    ...Object.values(KEYS).map((k) => del(ctx, k)),
    put(ctx, KEYS.url, url as string),
    put(ctx, KEYS.fingerprint, await publicFingerprint(ctx)),
  ]);
  return getWebhook(ctx);
}

export async function clearWebhook(ctx: Ctx): Promise<WebhookState> {
  requireAdmin(ctx);
  await ctx.db.batch(Object.values(KEYS).map((k) => del(ctx, k)));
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
  const fingerprint = await publicFingerprint(ctx);
  if (fingerprint === s.get(KEYS.fingerprint)) return "unchanged";

  const at = ctx.now().toISOString();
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
      put(ctx, KEYS.fingerprint, fingerprint), put(ctx, KEYS.lastSentAt, at), put(ctx, KEYS.lastAttemptAt, at), put(ctx, KEYS.lastStatus, String(status)),
      del(ctx, KEYS.lastError), del(ctx, KEYS.failures),
    ]);
    return "sent";
  }
  const failures = Number(s.get(KEYS.failures) ?? "0") + 1;
  const givesUp = failures >= WEBHOOK_MAX_FAILURES;
  await ctx.db.batch([
    put(ctx, KEYS.lastAttemptAt, at),
    status === null ? del(ctx, KEYS.lastStatus) : put(ctx, KEYS.lastStatus, String(status)),
    put(ctx, KEYS.lastError, givesUp ? `${error} (gave up after ${failures} attempts)` : error),
    ...(givesUp ? [put(ctx, KEYS.fingerprint, fingerprint), del(ctx, KEYS.failures)] : [put(ctx, KEYS.failures, String(failures))]),
  ]);
  return givesUp ? "gave_up" : "failed";
}
