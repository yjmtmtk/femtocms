import type { Env } from "../env";
import { requireRole, type Ctx } from "./context";
import { FemtoError } from "./errors";
import { newId } from "./ids";
import { normalizePermissions, type Permission } from "./permissions";
import { KEY_PREFIX_LENGTH, KEY_RE, checkKeyName, generateKey, hashKey } from "./key-format";
import type { Role } from "./types";

type KeyRole = "admin" | "read" | "member";

export interface ApiKeyInfo {
  id: string;
  name: string;
  role: KeyRole;
  /** Permissions of a member key in canonical order; empty for admin and read keys. */
  permissions: Permission[];
  /** First 16 characters of the plaintext key. */
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface KeyRow {
  id: string; name: string; role: KeyRole; permissions: string; prefix: string;
  created_at: string; last_used_at: string | null; revoked_at: string | null;
}

const COLUMNS = "id, name, role, permissions, prefix, created_at, last_used_at, revoked_at";

/** Stored as the JSON of the canonical-order array; anything unreadable counts as no permissions. */
function parsePermissions(json: string): Permission[] {
  try {
    const n = normalizePermissions(JSON.parse(json));
    return n.ok ? n.permissions : [];
  } catch {
    return [];
  }
}

const toInfo = (r: KeyRow): ApiKeyInfo => ({
  id: r.id, name: r.name, role: r.role, permissions: parsePermissions(r.permissions), prefix: r.prefix,
  createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at,
});

/** The plaintext key is returned here and nowhere else; only its SHA-256 is stored. */
export async function createKey(
  ctx: Ctx, input: { name: string; role: KeyRole; permissions?: unknown },
): Promise<{ key: string; info: ApiKeyInfo }> {
  requireRole(ctx, "admin");
  const checked = checkKeyName(input?.name);
  if (!checked.ok) {
    throw new FemtoError("validation_failed", "Invalid key name", { issues: [{ path: "name", message: checked.message }] });
  }
  if (input.role !== "admin" && input.role !== "read" && input.role !== "member") {
    throw new FemtoError("validation_failed", "Invalid key role", {
      issues: [{ path: "role", message: 'role must be "admin", "read" or "member"', expected: "admin | read | member", received: input.role }],
    });
  }
  let permissions: Permission[] = [];
  if (input.role === "member") {
    const n = normalizePermissions(input.permissions);
    if (!n.ok) {
      throw new FemtoError("validation_failed", "Invalid key permissions", { issues: [{ path: "permissions", message: n.message }] });
    }
    permissions = n.permissions;
  } else if (input.permissions !== undefined) {
    throw new FemtoError("validation_failed", "Invalid key permissions", {
      issues: [{ path: "permissions", message: `${input.role} keys cannot have permissions (only member keys can)` }],
    });
  }
  const key = generateKey(input.role);
  const id = newId("k");
  const createdAt = ctx.now().toISOString();
  await ctx.db
    .prepare("INSERT INTO api_keys (id, name, role, permissions, hash, prefix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, checked.name, input.role, JSON.stringify(permissions), await hashKey(key), key.slice(0, KEY_PREFIX_LENGTH), createdAt)
    .run();
  return { key, info: { id, name: checked.name, role: input.role, permissions, prefix: key.slice(0, KEY_PREFIX_LENGTH), createdAt, lastUsedAt: null, revokedAt: null } };
}

/** Newest first, revoked keys included. Never exposes the hash. */
export async function listKeys(ctx: Ctx): Promise<ApiKeyInfo[]> {
  requireRole(ctx, "admin");
  const { results } = await ctx.db
    .prepare(`SELECT ${COLUMNS} FROM api_keys ORDER BY created_at DESC, rowid DESC`)
    .all<KeyRow>();
  return results.map(toInfo);
}

const fetchKey = (ctx: Ctx, id: string) =>
  ctx.db.prepare(`SELECT ${COLUMNS} FROM api_keys WHERE id = ?`).bind(id).first<KeyRow>();

/** Idempotent. The last active admin key is protected by a single conditional UPDATE, so concurrent revokes can't both win. */
export async function revokeKey(ctx: Ctx, id: string): Promise<ApiKeyInfo> {
  requireRole(ctx, "admin");
  const existing = await fetchKey(ctx, id);
  if (!existing) throw new FemtoError("not_found", `Key "${id}" not found`, { hint: "Call list_keys to see the existing keys." });
  if (existing.revoked_at) return toInfo(existing);

  const res = await ctx.db
    .prepare(
      "UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND (role != 'admin' OR EXISTS " +
        "(SELECT 1 FROM api_keys WHERE role = 'admin' AND revoked_at IS NULL AND id != ?))",
    )
    .bind(ctx.now().toISOString(), id, id)
    .run();
  const after = (await fetchKey(ctx, id))!;
  if (res.meta.changes === 0 && !after.revoked_at) {
    throw new FemtoError("conflict", "Cannot revoke the last active admin key", {
      hint: "Create another admin key first, then revoke this one.",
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
 * No Authorization header -> public with no key identity. Anything present must be `Bearer <valid active key>`, otherwise `unauthorized`
 * (unknown, malformed and revoked keys are indistinguishable to the caller). The token is never logged or echoed.
 */
export async function resolveKey(
  env: Env, authorization: string | null, waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ role: Role; key: { name: string; permissions: Permission[] } | null }> {
  if (authorization === null) return { role: "public", key: null };
  const m = /^bearer +(\S+)$/i.exec(authorization);
  if (!m || !KEY_RE.test(m[1]!)) throw unauthorized();

  const row = await env.DB
    .prepare("SELECT id, name, role, permissions, last_used_at FROM api_keys WHERE hash = ? AND revoked_at IS NULL")
    .bind(await hashKey(m[1]!))
    .first<{ id: string; name: string; role: KeyRole; permissions: string; last_used_at: string | null }>();
  if (!row) throw unauthorized();

  if (waitUntil) {
    const now = Date.now();
    if (!row.last_used_at || now - Date.parse(row.last_used_at) >= TOUCH_INTERVAL_MS) {
      // Best effort: a failed bookkeeping write must never fail (or be awaited by) the request.
      waitUntil(
        env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
          .bind(new Date(now).toISOString(), row.id).run().catch(() => undefined),
      );
    }
  }
  return { role: row.role, key: { name: row.name, permissions: parsePermissions(row.permissions) } };
}
