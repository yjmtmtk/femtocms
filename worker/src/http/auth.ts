import type { Context, MiddlewareHandler } from "hono";
import { createCtx, type Ctx } from "../core/context";
import { FemtoError } from "../core/errors";
import { guardedDb } from "../core/d1";
import { bearerHash, callerFromKeyRow, invalidKey, keyStatement, touchKey } from "../core/keys";
import { consumeWrites } from "../core/limits";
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

/** Whether this request counts as one write against its key's limits: a POST, PUT, PATCH or DELETE on /api/*, but for the uncounted ones. */
export function isCountedWrite(method: string, path: string): boolean {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method) || !path.startsWith("/api/")) return false;
  return !UNCOUNTED_WRITES.some((re) => re.test(`${method} ${path}`));
}

function keyCtx(env: Env, origin: string, caller: NonNullable<ReturnType<typeof callerFromKeyRow>>, db: D1Database): Ctx {
  const key = { id: caller.keyId, connection: caller.connection, rootId: caller.rootKeyId, limits: caller.limits, expiresAt: caller.expiresAt };
  return { ...createCtx(env, origin, caller.role, caller.user, key), db };
}

/**
 * The context of the key in an Authorization header, or null for no header, a malformed header, an unknown, revoked or
 * expired key (never an error: a media URL answers all of them as a missing file). Touches the key like any request, and
 * counts no write: reading a file is not one. For the one route that serves with a key but without the auth middleware.
 */
export async function keyCaller(
  env: Env, origin: string, authorization: string | null, waitUntil?: (p: Promise<unknown>) => void,
): Promise<Ctx | null> {
  try {
    const hash = await bearerHash(authorization);
    if (hash === null) return null;
    const db = guardedDb(env.DB);
    const caller = callerFromKeyRow((await keyStatement(db, hash).first()) ?? null, new Date());
    if (!caller) return null;
    touchKey(env.DB, caller, waitUntil);
    return keyCtx(env, origin, caller, db);
  } catch (err) {
    if (err instanceof FemtoError && (err.code === "unauthorized" || err.code === "key_expired")) return null;
    throw err;
  }
}

/**
 * The caller's context, with `reads` sent in the same D1 batch as the key lookup (key first), so a request that needs a
 * collection or an entry pays one round trip for both. An unknown key is `unauthorized` before any result of `reads` is
 * looked at. `results` are those of `reads`, in order. The context is kept on `c`: later calls send only their `reads`.
 * A key with write limits uses up one write here, once per request, when the request is a counted write (isCountedWrite).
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
  let ctx: Ctx;
  if (hash === null) {
    ctx = { ...createCtx(c.env, origin, "public"), db };
  } else {
    const caller = callerFromKeyRow(all[0]!.results[0], new Date());
    if (!caller) throw invalidKey();
    touchKey(c.env.DB, caller, waitUntilOf(c));
    ctx = keyCtx(c.env, origin, caller, db);
  }
  if (ctx.key && isCountedWrite(c.req.method, c.req.path)) await consumeWrites(ctx, 1);
  c.set("ctx", ctx);
  return { ctx, results: hash === null ? all : all.slice(1) };
}

/** The caller's context (see callerCtx). */
export const ctxOf = async (c: Context<AuthEnv>): Promise<Ctx> => (await callerCtx(c)).ctx;
