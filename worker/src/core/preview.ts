import { assertStaff } from "./access";
import { getCollectionRow } from "./collections";
import { createCtx, getSetting, type Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { getEntryRecord } from "./entries";
import { expandHref } from "./href";
import { presentEntry, type ApiEntry, type PresentOpts } from "./present";
import { assertInScope } from "./scope";
import type { Collection } from "./types";

export const DEFAULT_PREVIEW_TTL_SECONDS = 86_400;
export const MAX_PREVIEW_TTL_SECONDS = 2_592_000;

const SECRET_KEY = "preview_secret";
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const unauthorized = (why: string) =>
  new FemtoError("unauthorized", `Invalid preview URL (${why})`, { hint: "Call POST /api/<collection>/<id>/preview to issue a new URL." });

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Strict: only the url-safe alphabet and canonical (re-encodes to the same text); null otherwise. */
function b64urlDecode(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length % 4 === 1) return null;
  try {
    const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return b64urlEncode(bytes) === s ? bytes : null;
  } catch {
    return null;
  }
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function getSecret(ctx: Ctx): Promise<string> {
  const existing = await getSetting(ctx, SECRET_KEY);
  if (existing) return existing;
  // DO NOTHING + re-read: concurrent first uses all end up with whichever secret was stored first.
  await ctx.db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
    .bind(SECRET_KEY, hex(crypto.getRandomValues(new Uint8Array(32))))
    .run();
  return (await getSetting(ctx, SECRET_KEY))!;
}

async function hmacKey(ctx: Ctx, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(await getSecret(ctx)), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

/** A signer under the site's preview secret (the key is imported once): text -> its HMAC-SHA256 as base64url. */
export async function hmacSigner(ctx: Ctx): Promise<(text: string) => Promise<string>> {
  const key = await hmacKey(ctx, "sign");
  return async (text) => b64urlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text))));
}

/** The HMAC-SHA256 of `text` under the site's preview secret, as base64url. Preview tokens and media links share it. */
export async function hmacSign(ctx: Ctx, text: string): Promise<string> {
  return (await hmacSigner(ctx))(text);
}

/** Whether `sig` (strict base64url: no padding, no other characters) is the signature of `text`; `verify` compares in constant time. */
export async function hmacVerify(ctx: Ctx, text: string, sig: string): Promise<boolean> {
  const bytes = b64urlDecode(sig);
  return bytes !== null && crypto.subtle.verify("HMAC", await hmacKey(ctx, "verify"), bytes, enc.encode(text));
}

/**
 * Staff only, in the caller's scope (outside it `forbidden`). `idOrSlug` may be a slug; the token always carries the entry
 * id. Drafts are allowed.
 * `ttlSeconds` comes straight from the caller (a request body or tool argument), so it is checked here: an integer from 1 to 30 days.
 */
export async function createPreviewUrl(
  ctx: Ctx, collection: string, idOrSlug: string, opts?: { ttlSeconds?: unknown },
): Promise<{ url: string; token: string; expiresAt: string; pageUrl: string | null }> {
  assertInScope(ctx, collection);
  assertStaff(ctx);
  const ttl = opts?.ttlSeconds;
  if (ttl !== undefined && !(Number.isInteger(ttl) && (ttl as number) >= 1 && (ttl as number) <= MAX_PREVIEW_TTL_SECONDS)) {
    throw invalid([{
      path: "ttlSeconds", message: `ttlSeconds must be an integer from 1 to ${MAX_PREVIEW_TTL_SECONDS} (seconds)`,
      expected: `integer 1..${MAX_PREVIEW_TTL_SECONDS}`, received: ttl,
    }]);
  }
  const entry = await getEntryRecord(ctx, collection, idOrSlug);
  const exp = Math.floor(ctx.now().getTime() / 1000) + ((ttl as number | undefined) ?? DEFAULT_PREVIEW_TTL_SECONDS);
  const payload = b64urlEncode(enc.encode(`${entry.id}.${exp}`));
  const token = `${payload}.${await hmacSign(ctx, payload)}`;
  const { href } = await getCollectionRow(ctx, collection);
  return { url: `${ctx.origin}/preview/${token}`, token, expiresAt: new Date(exp * 1000).toISOString(), pageUrl: href ? withPreview(expandHref(href, entry), token) : null };
}

/** `url` with preview=<token> added to its query (before any #fragment). The token is URL-safe. */
function withPreview(url: string, token: string): string {
  const hash = url.indexOf("#");
  const [base, fragment] = hash < 0 ? [url, ""] : [url.slice(0, hash), url.slice(hash)];
  return `${base}${base.includes("?") ? "&" : "?"}preview=${token}${fragment}`;
}

/** Told to whoever creates a preview link: the website's own pages can show the draft too (embed.js and femtocms's
 *  server renders read ?preview=). pageUrl: the entry's page from the collection's href, when it has one. */
export function previewSiteHint(token: string, pageUrl?: string | null): string {
  if (pageUrl) return `To show the draft in the website's own design, open ${pageUrl} (its page must load embed.js or be rendered by femtocms).`;
  return `If the website's article page loads embed.js, add preview=${token} to its URL (e.g. news.html?slug=<slug>&preview=${token}) to show the draft in the site's own design.`;
}

/** Any role may call this: the token itself is the credential. Malformed, forged and expired tokens are all `unauthorized`. */
export async function verifyPreviewToken(ctx: Ctx, token: string): Promise<{ entryId: string }> {
  const parts = token.split(".");
  if (parts.length !== 2) throw unauthorized("format");
  const [payloadB64, sigB64] = parts;
  const sig = b64urlDecode(sigB64);
  const payloadBytes = b64urlDecode(payloadB64);
  if (!sig || !payloadBytes) throw unauthorized("format");
  if (!(await hmacVerify(ctx, payloadB64, sigB64))) throw unauthorized("signature");
  let payload: string;
  try {
    payload = dec.decode(payloadBytes);
  } catch {
    throw unauthorized("format");
  }
  const m = /^(e_[0-9a-z]{12})\.(\d{1,12})$/.exec(payload);
  if (!m) throw unauthorized("format");
  if (Number(m[2]) <= Math.floor(ctx.now().getTime() / 1000)) throw unauthorized("expired");
  return { entryId: m[1] };
}

/** Collection name of a live (not trashed) entry, looked up by id alone since the token carries no collection. */
async function collectionOfEntry(ctx: Ctx, entryId: string): Promise<string | null> {
  const row = await ctx.db
    .prepare(
      "SELECT c.name AS name FROM entries e JOIN collections c ON c.id = e.collection_id " +
        "WHERE e.id = ? AND e.deleted_at IS NULL AND c.deleted_at IS NULL",
    )
    .bind(entryId)
    .first<{ name: string }>();
  return row?.name ?? null;
}

/**
 * Loads the one entry a `/preview/:token` URL grants (drafts included, no expansion), with the private files of its own
 * image and file fields opened. Trashed or missing -> not_found.
 */
export async function loadPreview(ctx: Ctx, token: string): Promise<{ collection: Collection; entry: ApiEntry }> {
  const { entryId } = await verifyPreviewToken(ctx, token);
  const name = await collectionOfEntry(ctx, entryId);
  if (!name) throw new FemtoError("not_found", "The entry to preview was not found", { hint: "The entry may have been deleted." });
  // Admin-equivalent visibility, but only for this single entry.
  const adminCtx = createCtx(ctx.env, ctx.origin, "admin");
  const record = await getEntryRecord(adminCtx, name, entryId);
  const collection = await getCollectionRow(adminCtx, name);
  return { collection, entry: await presentEntry(ctx, collection, record, { html: true, preview: entryId }) };
}

/**
 * `GET /api/:c/:id?preview=<token>`: the normal read first; if it fails with not_found and the token is for exactly this
 * entry, return the draft instead. An invalid token is `unauthorized`; a valid token for another entry changes nothing.
 * The token's entry, read either way, shows the private files of its own image and file fields (opts.preview).
 */
export async function readEntryWithPreview(
  ctx: Ctx, collection: string, idOrSlug: string, token: string, opts: PresentOpts,
): Promise<ApiEntry> {
  const { entryId } = await verifyPreviewToken(ctx, token);
  const adminCtx = createCtx(ctx.env, ctx.origin, "admin");
  const coll = await getCollectionRow(adminCtx, collection);
  let record;
  try {
    record = await getEntryRecord(ctx, collection, idOrSlug);
  } catch (err) {
    if (!(err instanceof FemtoError) || err.code !== "not_found") throw err;
    const draft = await getEntryRecord(adminCtx, collection, idOrSlug).catch(() => null);
    if (!draft || draft.id !== entryId) throw err;
    record = draft;
  }
  return presentEntry(ctx, coll, record, { ...opts, preview: entryId });
}
