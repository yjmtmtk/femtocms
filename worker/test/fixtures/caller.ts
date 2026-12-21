import type { Env } from "../../src/env";
import { guardedDb } from "../../src/core/d1";
import { bearerHash, callerFromKeyRow, invalidKey, keyStatement, touchKey } from "../../src/core/key-auth";
import type { Role } from "../../src/core/roles";

/**
 * The role and user an Authorization header stands for, read the way callerCtx reads it (no header -> public; a malformed,
 * unknown or revoked key, or one of a removed user -> `unauthorized`; an expired key -> `key_expired`). Only for tests
 * that check whether a key works: it leaves out the user's role table and canInvite, and the key's limits; role is the strongest role of the table.
 */
export async function resolveCaller(
  env: Env, authorization: string | null, waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ role: Role; user: { id: string; name: string } | null }> {
  const hash = await bearerHash(authorization);
  if (hash === null) return { role: "public", user: null };
  const caller = callerFromKeyRow(await keyStatement(guardedDb(env.DB), hash).first(), new Date());
  if (!caller) throw invalidKey();
  touchKey(env.DB, caller, waitUntil);
  return { role: caller.role, user: { id: caller.user.id, name: caller.user.name } };
}
