// Signed, time-limited links to private files (0.28.0). A link is the media URL of one version plus `exp` (unix seconds)
// and `sig`, the preview secret's HMAC over `media:<id>:<version>:<link_seq>:<exp>`. It opens exactly that version while
// it is kept (a later replace does not end it), never falls back to the latest, and ends with the file: trashing or
// deleting it makes the URL a 404 (serveMedia). `link_seq` is bumped each time the item goes to the trash, so restoring
// the file does not bring back a link made before: to end every link to a file, trash it and restore it.
import { assertStaff } from "./access";
import type { Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { mediaNotFound } from "./media";
import { findOpenMedia } from "./media-access";
import { hmacSigner, hmacVerify } from "./preview";
import { mediaUrl } from "./present";

export const MEDIA_LINK_DEFAULT_SECONDS = 3600;
export const MEDIA_LINK_MAX_SECONDS = 604_800;

const payload = (id: string, version: string | number, seq: number, exp: number | string) => `media:${id}:${version}:${seq}:${exp}`;

/** The `link_seq` of each live-or-trashed item (a missing id has none). */
async function linkSeqs(ctx: Ctx, ids: string[]): Promise<Map<string, number>> {
  const { results } = await ctx.db
    .prepare("SELECT id, link_seq FROM media WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids))
    .all<{ id: string; link_seq: number }>();
  return new Map(results.map((r) => [r.id, r.link_seq]));
}

/** Links to the given versions, in input order: `seconds` (default 1 hour, at most 7 days) from now. */
export async function mediaLinks(
  ctx: Ctx, items: { id: string; filename: string; version: number }[], seconds: number = MEDIA_LINK_DEFAULT_SECONDS,
): Promise<{ url: string; expiresAt: string }[]> {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MEDIA_LINK_MAX_SECONDS) {
    throw invalid([{
      path: "expires", message: `A link lasts from 1 second to ${MEDIA_LINK_MAX_SECONDS} seconds (7 days)`,
      expected: `integer 1..${MEDIA_LINK_MAX_SECONDS}`, received: seconds,
    }]);
  }
  if (items.length === 0) return [];
  const [sign, seqs] = await Promise.all([hmacSigner(ctx), linkSeqs(ctx, [...new Set(items.map((m) => m.id))])]);
  const exp = Math.floor(ctx.now().getTime() / 1000) + seconds;
  return Promise.all(items.map(async (m) => ({
    url: `${mediaUrl(ctx.origin, m)}&exp=${exp}&sig=${await sign(payload(m.id, m.version, seqs.get(m.id) ?? 0, exp))}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  })));
}

/**
 * The seconds a link has left, or null: a part is missing, `exp` is not a whole number, it is not in the future, or the
 * signature is not the one for exactly this id, version text, link sequence and expiry. It says nothing about whether that version is kept.
 */
export async function verifyMediaLink(
  ctx: Ctx, id: string, version: string | null, exp: string | null, sig: string | null,
): Promise<number | null> {
  if (version === null || exp === null || sig === null || !/^[0-9]{1,12}$/.test(exp)) return null;
  const left = Number(exp) - Math.floor(ctx.now().getTime() / 1000);
  if (left <= 0) return null;
  const seq = (await linkSeqs(ctx, [id])).get(id);
  if (seq === undefined) return null;
  return (await hmacVerify(ctx, payload(id, version, seq, exp), sig)) ? left : null;
}

const EXPIRES_MESSAGE = "expires must be a duration such as 1h or 7d, or a number of seconds, from 1 second to 7 days";

/** `expires` as seconds: `<n>h`, `<n>d`, or a whole number of seconds (a number, or digits as text), 1 second to 7 days. */
function linkSeconds(expires: unknown): number {
  let seconds = NaN;
  if (typeof expires === "number") seconds = expires;
  else if (typeof expires === "string") {
    const m = /^([0-9]{1,9})([hd]?)$/.exec(expires);
    if (m) seconds = Number(m[1]) * (m[2] === "h" ? 3600 : m[2] === "d" ? 86_400 : 1);
  }
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MEDIA_LINK_MAX_SECONDS) {
    throw invalid([{ path: "expires", message: EXPIRES_MESSAGE, expected: "<n>h | <n>d | seconds, up to 7 days", received: expires }]);
  }
  return seconds;
}

/**
 * A link to the current version of a private file the caller may open, for `expires` (default 1 hour, at most 7 days).
 * A public file has none: its URL never ends. A file the caller may not open is not found.
 */
export async function createMediaLink(ctx: Ctx, id: string, expires?: unknown): Promise<{ id: string; url: string; expiresAt: string }> {
  assertStaff(ctx);
  const row = await findOpenMedia(ctx, id);
  if (!row) throw mediaNotFound(ctx, id);
  if (row.collection === null) {
    throw new FemtoError("bad_request", `Media "${id}" is public: its url never ends`, {
      hint: "Use its url as it is (see media list, or list_media over MCP); links that end are for private files.",
    });
  }
  const seconds = expires === undefined ? MEDIA_LINK_DEFAULT_SECONDS : linkSeconds(expires);
  const [link] = await mediaLinks(ctx, [{ id, filename: row.filename, version: row.version }], seconds);
  return { id, ...link! };
}
