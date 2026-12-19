// Signed, time-limited links to private files (0.28.0). A link is the media URL of one version plus `exp` (unix seconds)
// and `sig`, the preview secret's HMAC over `media:<id>:<version>:<exp>`. It opens exactly that version while it is kept
// (a later replace does not end it), never falls back to the latest, and ends with the file: trashing or deleting it
// makes the URL a 404 (serveMedia).
import type { Ctx } from "./context";
import { invalid } from "./errors";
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
