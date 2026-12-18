import type { Context, MiddlewareHandler } from "hono";
import { createCtx, type Ctx } from "../core/context";
import { guardedDb } from "../core/d1";
import { bearerHash, callerFromKeyRow, invalidKey, keyStatement, touchKey } from "../core/keys";
import type { Env } from "../env";

/** Hono generic for routes that sit behind `authMiddleware`. */
export type AuthEnv = { Bindings: Env; Variables: { ctx: Ctx; keyHash: string | null } };

/** Only parses the Authorization header (a malformed one is `unauthorized` here, with no D1 call). See callerCtx. */
export const authMiddleware: MiddlewareHandler<AuthEnv> = async (c, next) => {
  c.set("keyHash", await bearerHash(c.req.header("Authorization") ?? null));
  await next();
};

// executionCtx is a throwing getter when the app is invoked without one (e.g. app.request in tests).
function waitUntilOf(c: Context<AuthEnv>): ((p: Promise<unknown>) => void) | undefined {
  try {
    const exec = c.executionCtx;
    return (p) => exec.waitUntil(p);
  } catch {
    return undefined;
  }
}

/**
 * The caller's context, with `reads` sent in the same D1 batch as the key lookup (key first), so a request that needs a
 * collection or an entry pays one round trip for both. An unknown key is `unauthorized` before any result of `reads` is
 * looked at. `results` are those of `reads`, in order. The context is kept on `c`: later calls send only their `reads`.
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
    ctx = { ...createCtx(c.env, origin, caller.role, caller.user, { id: caller.keyId, connection: caller.connection, rootId: caller.rootKeyId, limits: caller.limits }), db };
  }
  c.set("ctx", ctx);
  return { ctx, results: hash === null ? all : all.slice(1) };
}

/** The caller's context (see callerCtx). */
export const ctxOf = async (c: Context<AuthEnv>): Promise<Ctx> => (await callerCtx(c)).ctx;
