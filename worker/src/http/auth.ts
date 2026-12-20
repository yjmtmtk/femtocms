import type { Context, MiddlewareHandler } from "hono";
import { createCtx, type Ctx } from "../core/context";
import { FemtoError } from "../core/errors";
import { guardedDb } from "../core/d1";
import { assertKeyPlace, bearerHash, callerFromKeyRow, invalidKey, keyStatement, touchKey, type Caller } from "../core/key-auth";
import { consumeWrites } from "../core/limits";
import { checkMessage, IMPORT_FILE_HINT, noRecord } from "../core/message";
import { fromRequest, type From } from "../core/where";
import type { Env } from "../env";

/** Hono generic for routes that sit behind `authMiddleware`. */
export type AuthEnv = { Bindings: Env; Variables: { ctx: Ctx; keyHash: string | null } };

/** Only parses the Authorization header (a malformed one is `unauthorized` here, with no D1 call). See callerCtx. */
export const authMiddleware: MiddlewareHandler<AuthEnv> = async (c, next) => {
  c.set("keyHash", await bearerHash(c.req.header("Authorization") ?? null));
  await next();
};

// executionCtx is a throwing getter when the app is invoked without one (e.g. app.request in tests).
export function waitUntilOf(c: { readonly executionCtx: Pick<ExecutionContext, "waitUntil"> }): ((p: Promise<unknown>) => void) | undefined {
  try {
    const exec = c.executionCtx;
    return (p) => exec.waitUntil(p);
  } catch {
    return undefined;
  }
}

// Writes that are not counted against a key's limits: they make no change of their own (a rendered or preview page, a media link) or are
// the steps after an upload was started (starting it counts), and a batch counts once per item in its own route.
const UNCOUNTED_WRITES = [
  /^POST \/api\/render$/,
  /^POST \/api\/[^/]+\/[^/]+\/preview$/,
  /^POST \/api\/media\/[^/]+\/url$/,
  /^PUT \/api\/media\/uploads\/[^/]+\/parts\/[^/]+$/,
  /^POST \/api\/media\/uploads\/[^/]+\/complete$/,
  /^DELETE \/api\/media\/uploads\/[^/]+$/,
  /^POST \/api\/[^/]+\/batch$/,
];

// Writes that record nothing by design, with the hint that says where the message goes instead. Starting an upload and its parts
// record nothing (the complete step records the file); an import's file upload records nothing of its own (POST /api/import does).
const COMPLETE_HINT = "Send the message with POST /api/media/uploads/<id>/complete, the request that stores the file.";
const NO_RECORD_WRITES: { re: RegExp; hint: string }[] = [
  { re: /^POST \/api\/render$/, hint: "A rendered page changes nothing; leave the message out." },
  { re: /^POST \/api\/[^/]+\/[^/]+\/preview$/, hint: "A preview link changes nothing; leave the message out." },
  { re: /^POST \/api\/media\/[^/]+\/url$/, hint: "A media link changes nothing; leave the message out." },
  { re: /^POST \/api\/media\/uploads$/, hint: COMPLETE_HINT },
  { re: /^PUT \/api\/media\/uploads\/[^/]+\/parts\/[^/]+$/, hint: COMPLETE_HINT },
  { re: /^DELETE \/api\/media\/uploads\/[^/]+$/, hint: "An aborted upload records nothing; leave the message out." },
  { re: /^PUT \/api\/media\/[^/]+$/, hint: IMPORT_FILE_HINT },
  { re: /^POST \/api\/keys\/redeem$/, hint: "An exchanged invitation records no message; leave it out." },
];

/** Whether this request counts as one write against its key's limits: a POST, PUT, PATCH or DELETE on /api/*, but for the uncounted ones. */
export function isCountedWrite(method: string, path: string): boolean {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method) || !path.startsWith("/api/")) return false;
  return !UNCOUNTED_WRITES.some((re) => re.test(`${method} ${path}`));
}

/**
 * The caller's reason for this request, from the Femtocms-Message header (percent-encoded UTF-8), or null when it is not sent.
 * Refuses it where it cannot be recorded or must not be sent (see the checks below, in this order); `role` is the caller's.
 */
function messageOf(c: Context<AuthEnv>, role: Ctx["role"]): string | null {
  const raw = c.req.header("Femtocms-Message");
  if (raw === undefined) return null;
  const method = c.req.method;
  const path = c.req.path;
  if (path === "/mcp" || path === "/mcp/") {
    throw new FemtoError("bad_request", "Femtocms-Message is not read over MCP", { hint: "Pass message as the write tool's argument." });
  }
  if (method === "GET" || method === "HEAD") {
    throw new FemtoError("bad_request", "Femtocms-Message is for writes; this request changes nothing", {
      hint: "Send it with a request that changes something (POST, PUT, PATCH or DELETE).",
    });
  }
  const none = NO_RECORD_WRITES.find((w) => w.re.test(`${method} ${path}`));
  if (none) throw noRecord(none.hint);
  if (role === "submitter") {
    throw new FemtoError("forbidden", "A form key sends no message", {
      hint: "A submitter key is public, so its words would reach staff and their AIs. Leave the message out.",
    });
  }
  let decoded: string;
  try {
    if (/[^\x20-\x7e]/.test(raw)) throw new Error("not ASCII");
    decoded = decodeURIComponent(raw);
  } catch {
    throw new FemtoError("bad_request", "Femtocms-Message is not percent-encoded UTF-8", {
      hint: "Encode the text with encodeURIComponent (a literal % is %25), for example Femtocms-Message: %E4%BE%A1%E6%A0%BC%E3%82%92%E4%BF%AE%E6%AD%A3",
    });
  }
  return checkMessage(decoded);
}

function keyCtx(env: Env, origin: string, caller: Caller, hash: string, db: D1Database, from: From): Ctx {
  const key = {
    id: caller.keyId, connection: caller.connection, rootId: caller.rootKeyId, limits: caller.limits, expiresAt: caller.expiresAt, where: caller.where, ownWhere: caller.ownWhere, hash,
  };
  return { ...createCtx(env, origin, caller.role, caller.user, key), db, from };
}

/**
 * The context of the key in an Authorization header, or null for no header, a malformed header, an unknown, revoked or
 * expired key, or one used from a place its rule does not allow (never an error: a media URL answers all of them as a
 * missing file; the refusal is still recorded). Touches the key like any request, and counts no write: reading a file is
 * not one. For the one route that serves with a key but without the auth middleware. `ipHeader` is CF-Connecting-IP.
 */
export async function keyCaller(
  env: Env, url: string, authorization: string | null, ipHeader: string | null, waitUntil?: (p: Promise<unknown>) => void,
): Promise<Ctx | null> {
  try {
    const hash = await bearerHash(authorization);
    if (hash === null) return null;
    const db = guardedDb(env.DB);
    const caller = callerFromKeyRow((await keyStatement(db, hash).first()) ?? null, new Date());
    if (!caller) return null;
    const from = fromRequest(ipHeader, url);
    assertKeyPlace(env.DB, caller, from, waitUntil);
    touchKey(env.DB, caller, waitUntil);
    return keyCtx(env, new URL(url).origin, caller, hash, db, from);
  } catch (err) {
    if (err instanceof FemtoError && (err.code === "unauthorized" || err.code === "key_expired" || err.code === "key_where")) return null;
    throw err;
  }
}

/**
 * The caller's context, with `reads` sent in the same D1 batch as the key lookup (key first), so a request that needs a
 * collection or an entry pays one round trip for both. An unknown key is `unauthorized` before any result of `reads` is
 * looked at. `results` are those of `reads`, in order. The context is kept on `c`: later calls send only their `reads`.
 * A key used from a place its rule does not allow is `key_where`, right after the expiry check: it touches nothing and uses
 * no write. A key with write limits uses up one write here, once per request, when the request is a counted write
 * (isCountedWrite). The Femtocms-Message header is read here, once per request, and refused before that write is counted.
 */
export async function callerCtx(
  c: Context<AuthEnv>, reads?: (db: D1Database) => D1PreparedStatement[],
): Promise<{ ctx: Ctx; results: D1Result[] }> {
  const known = c.get("ctx") as Ctx | undefined;
  if (known) {
    const stmts = reads?.(known.db) ?? [];
    return { ctx: known, results: stmts.length ? await known.db.batch(stmts) : [] };
  }
  const hash = c.get("keyHash") ?? null;
  // One guard per request: the context gets the guarded binding that made the first batch.
  const db = guardedDb(c.env.DB);
  const stmts = [...(hash === null ? [] : [keyStatement(db, hash)]), ...(reads?.(db) ?? [])];
  const all = stmts.length ? await db.batch(stmts) : [];
  const origin = new URL(c.req.url).origin;
  const from = fromRequest(c.req.header("CF-Connecting-IP"), c.req.url);
  let ctx: Ctx;
  if (hash === null) {
    ctx = { ...createCtx(c.env, origin, "public"), db, from };
  } else {
    const caller = callerFromKeyRow(all[0]!.results[0], new Date());
    if (!caller) throw invalidKey();
    const waitUntil = waitUntilOf(c);
    assertKeyPlace(c.env.DB, caller, from, waitUntil); // before the touch and the message check: a refusal touches nothing
    touchKey(c.env.DB, caller, waitUntil);
    ctx = keyCtx(c.env, origin, caller, hash, db, from);
  }
  ctx.message = messageOf(c, ctx.role); // before the write is counted: a refused message uses up no limit
  if (ctx.key && isCountedWrite(c.req.method, c.req.path)) await consumeWrites(ctx, 1);
  c.set("ctx", ctx);
  return { ctx, results: hash === null ? all : all.slice(1) };
}

/** The caller's context (see callerCtx). */
export const ctxOf = async (c: Context<AuthEnv>): Promise<Ctx> => (await callerCtx(c)).ctx;
