// Signed, time-limited links to private files (0.28.0). A link is the media URL of one version plus `exp` (unix seconds)
// and `sig`, the preview secret's HMAC over `media:<id>:<version>:<exp>`. It opens exactly that version while it is kept
// (a later replace does not end it), never falls back to the latest, and ends with the file: trashing or deleting it
// makes the URL a 404 (serveMedia).
import { assertStaff } from "./access";
import type { Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { mediaNotFound } from "./media";
import { findOpenMedia } from "./media-access";
import { hmacSigner, hmacVerify } from "./preview";
import { mediaUrl } from "./present";

export const MEDIA_LINK_DEFAULT_SECONDS = 3600;
export const MEDIA_LINK_MAX_SECONDS = 604_800;

const payload = (id: string, version: string | number, exp: number | string) => `media:${id}:${version}:${exp}`;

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
  const sign = await hmacSigner(ctx);
  const exp = Math.floor(ctx.now().getTime() / 1000) + seconds;
  return Promise.all(items.map(async (m) => ({
    url: `${mediaUrl(ctx.origin, m)}&exp=${exp}&sig=${await sign(payload(m.id, m.version, exp))}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  })));
}

/**
 * The seconds a link has left, or null: a part is missing, `exp` is not a whole number, it is not in the future, or the
 * signature is not the one for exactly this id, version text and expiry. It says nothing about whether that version is kept.
 */
export async function verifyMediaLink(
  ctx: Ctx, id: string, version: string | null, exp: string | null, sig: string | null,
): Promise<number | null> {
  if (version === null || exp === null || sig === null || !/^[0-9]{1,12}$/.test(exp)) return null;
  const left = Number(exp) - Math.floor(ctx.now().getTime() / 1000);
  if (left <= 0) return null;
  return (await hmacVerify(ctx, payload(id, version, exp), sig)) ? left : null;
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
  if (!row) throw mediaNotFound(id);
  if (row.private !== 1) {
    throw new FemtoError("bad_request", `Media "${id}" is public: its url never ends`, {
      hint: "Use its url as it is (list_media); links that end are for private files.",
    });
  }
  const seconds = expires === undefined ? MEDIA_LINK_DEFAULT_SECONDS : linkSeconds(expires);
  const [link] = await mediaLinks(ctx, [{ id, filename: row.filename, version: row.version }], seconds);
  return { id, ...link! };
}
