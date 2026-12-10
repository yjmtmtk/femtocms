import type { Env } from "../env";
import { requireRole, type Ctx } from "./context";
import { FemtoError } from "./errors";
import { newId } from "./ids";
import { KEY_PREFIX_LENGTH, KEY_RE, checkKeyLabel, cliArg, generateKey, hashKey, noSuchUserHint } from "./key-format";
import { OWNER_ID, type Role, type UserRole } from "./roles";
import { findUser, userNotFound, type UserInfo } from "./users";

export interface KeyInfo {
  id: string;
  user: { id: string; name: string };
  /** First 16 characters of the plaintext key. */
  prefix: string;
  /** What uses the key (`claude-code`, `site-server`), or null. Only a name for humans: never used for auth or authorship. */
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface KeyRow {
  id: string; user_id: string; user_name: string; prefix: string; label: string | null;
  created_at: string; last_used_at: string | null; revoked_at: string | null;
}

const SELECT =
  "SELECT k.id, k.user_id, u.name AS user_name, k.prefix, k.label, k.created_at, k.last_used_at, k.revoked_at " +
  "FROM keys k JOIN users u ON u.id = k.user_id";

const toInfo = (r: KeyRow): KeyInfo => ({
  id: r.id, user: { id: r.user_id, name: r.user_name }, prefix: r.prefix, label: r.label,
  createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at,
});

/** Only the owner creates or revokes the owner's keys, so another admin can never lock the owner out. */
function assertOwnerKeyAccess(ctx: Ctx, userId: string): void {
  if (userId !== OWNER_ID || ctx.user?.id === OWNER_ID) return;
  throw new FemtoError("forbidden", "Only the owner can create or revoke the owner's keys", {
    hint: "Ask the owner to do it. An owner who lost their key gets a new one by running femtocms deploy again.",
  });
}

const noSuchUser = (ref: string, removed: UserInfo | null) =>
  new FemtoError("not_found", `User "${ref}" not found`, { hint: noSuchUserHint(ref, removed ? removed.name : null) });

/**
 * A new key for an existing, active user; it never creates a user. The plaintext key is returned here and nowhere else;
 * only its SHA-256 is stored. With `replace`, the user's other active keys are revoked in the same batch.
 * An optional `label` (trimmed, empty or null = none, at most 64 characters) names what uses the key.
 * Only the owner may create keys for the owner.
 */
export async function createKey(
  ctx: Ctx, userRef: string, opts?: { replace?: boolean; label?: unknown },
): Promise<{ key: string; info: KeyInfo }> {
  requireRole(ctx, "admin");
  let label: string | null = null;
  if (opts?.label !== undefined && opts.label !== null) {
    const checked = checkKeyLabel(opts.label);
    if (!checked.ok) {
      throw new FemtoError("validation_failed", "Invalid key", { issues: [{ path: "label", message: checked.message, expected: "string", received: opts.label }] });
    }
    label = checked.label;
  }
  const user = await findUser(ctx, userRef);
  if (!user || user.removedAt !== null) throw noSuchUser(userRef, user);
  assertOwnerKeyAccess(ctx, user.id);

  const key = generateKey();
  const id = newId("k");
  const createdAt = ctx.now().toISOString();
  const prefix = key.slice(0, KEY_PREFIX_LENGTH);
  // Inserted only while the user is still active, so a concurrent removal cannot leave it a fresh key.
  const insert = ctx.db
    .prepare(
      "INSERT INTO keys (id, user_id, hash, prefix, label, created_at) SELECT ?, id, ?, ?, ?, ? FROM users WHERE id = ? AND removed_at IS NULL",
    )
    .bind(id, await hashKey(key), prefix, label, createdAt, user.id);
  const statements = [insert];
  if (opts?.replace) {
    statements.push(
      ctx.db.prepare("UPDATE keys SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL").bind(createdAt, user.id, id),
    );
  }
  const [inserted] = await ctx.db.batch(statements);
  if (inserted!.meta.changes === 0) throw noSuchUser(userRef, user); // removed meanwhile
  return { key, info: { id, user: { id: user.id, name: user.name }, prefix, label, createdAt, lastUsedAt: null, revokedAt: null } };
}

/** Newest first, revoked keys included; only the keys of `userRef` when given. Never exposes the hash. */
export async function listKeys(ctx: Ctx, userRef?: string): Promise<KeyInfo[]> {
  requireRole(ctx, "admin");
  let stmt = ctx.db.prepare(`${SELECT} ORDER BY k.created_at DESC, k.rowid DESC`);
  if (userRef !== undefined) {
    const user = await findUser(ctx, userRef);
    if (!user) throw userNotFound(userRef);
    stmt = ctx.db.prepare(`${SELECT} WHERE k.user_id = ? ORDER BY k.created_at DESC, k.rowid DESC`).bind(user.id);
  }
  const { results } = await stmt.all<KeyRow>();
  return results.map(toInfo);
}

const fetchKey = (ctx: Ctx, id: string) => ctx.db.prepare(`${SELECT} WHERE k.id = ?`).bind(id).first<KeyRow>();

/**
 * Idempotent. Only the owner may revoke the owner's keys. The owner's last active key is protected by a single
 * conditional UPDATE, so concurrent revokes can't both win.
 */
export async function revokeKey(ctx: Ctx, id: string): Promise<KeyInfo> {
  requireRole(ctx, "admin");
  const existing = await fetchKey(ctx, id);
  if (!existing) throw new FemtoError("not_found", `Key "${id}" not found`, { hint: "Run keys list to see the keys." });
  assertOwnerKeyAccess(ctx, existing.user_id);
  if (existing.revoked_at) return toInfo(existing);

  const res = await ctx.db
    .prepare(
      "UPDATE keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND (user_id != ? OR EXISTS " +
        "(SELECT 1 FROM keys WHERE user_id = ? AND revoked_at IS NULL AND id != ?))",
    )
    .bind(ctx.now().toISOString(), id, OWNER_ID, OWNER_ID, id)
    .run();
  const after = (await fetchKey(ctx, id))!;
  if (res.meta.changes === 0 && !after.revoked_at) {
    throw new FemtoError("conflict", "Cannot revoke the owner's last active key", {
      hint: `To rotate it, run keys create ${cliArg(after.user_name)} --replace.`,
    });
  }
  return toInfo(after);
}

const unauthorized = () =>
  new FemtoError("unauthorized", "Invalid API key", {
    hint: "Check the header Authorization: Bearer <API key>. A revoked key cannot be used.",
  });

const TOUCH_INTERVAL_MS = 60_000;

/**
 * No Authorization header -> public, no user. Anything present must be `Bearer <active key of an active user>`, otherwise
 * `unauthorized` (unknown, malformed, revoked keys and keys of removed users are indistinguishable to the caller).
 * The token is never logged or echoed.
 */
export async function resolveCaller(
  env: Env, authorization: string | null, waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ role: Role; user: { id: string; name: string } | null }> {
  if (authorization === null) return { role: "public", user: null };
  const m = /^bearer +(\S+)$/i.exec(authorization);
  if (!m || !KEY_RE.test(m[1]!)) throw unauthorized();

  const row = await env.DB
    .prepare(
      "SELECT k.id AS key_id, k.last_used_at, u.id, u.name, u.role FROM keys k JOIN users u ON u.id = k.user_id " +
        "WHERE k.hash = ? AND k.revoked_at IS NULL AND u.removed_at IS NULL",
    )
    .bind(await hashKey(m[1]!))
    .first<{ key_id: string; last_used_at: string | null; id: string; name: string; role: UserRole }>();
  if (!row) throw unauthorized();

  if (waitUntil) {
    const now = Date.now();
    if (!row.last_used_at || now - Date.parse(row.last_used_at) >= TOUCH_INTERVAL_MS) {
      // Best effort: a failed bookkeeping write must never fail (or be awaited by) the request.
      waitUntil(
        env.DB.prepare("UPDATE keys SET last_used_at = ? WHERE id = ?")
          .bind(new Date(now).toISOString(), row.key_id).run().catch(() => undefined),
      );
    }
  }
  return { role: row.role, user: { id: row.id, name: row.name } };
}
