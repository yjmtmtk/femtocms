// Authentication on every request: the bearer key's hash, the key row behind it, its expiry and where rules, and the
// bookkeeping of its use (touchKey) and refusals (assertKeyPlace). Key management is keys.ts.
import { logAsKey } from "./activity";
import type { CallerUser } from "./context";
import { FemtoError } from "./errors";
import { KEY_RE, TICKET_RE, hashKey } from "./key-format";
import type { KeyLimit } from "./limits";
import { RESTRICTED_FROM } from "./role-table";
import { effectiveTable, topRole, type RoleTable, type UserRole } from "./roles";
import { allows, whereKinds, type From, type WhereRule } from "./where";

/** A stored `where_rule` (JSON written by femtocms, already checked), or null for none. */
export const whereOf = (stored: string | null): WhereRule | null => (stored === null ? null : (JSON.parse(stored) as WhereRule));

/** The answer to every key that cannot be used: unknown, malformed, revoked and removed users' keys look the same. */
export const invalidKey = (): FemtoError =>
  new FemtoError("unauthorized", "Invalid API key", {
    hint: "Check the header Authorization: Bearer <API key>. A revoked key cannot be used.",
  });

/** The answer to an invitation ticket sent as a key: it is exchanged first, never used (no D1 call is made to say so). */
const ticketNotKey = (): FemtoError =>
  new FemtoError("unauthorized", "This is an invitation, not a key", {
    hint:
      'Exchange it for your own key first: npx femtocms login --url <site URL> --key <invitation>, paste it on an MCP connector\'s sign-in page, or POST /api/keys/redeem with {"invitation": "..."}.',
  });

/** The answer to a key whose expiry has passed (a key that cannot be used any more, but did exist: unlike invalidKey it says so). */
export const keyExpired = (): FemtoError =>
  new FemtoError("key_expired", "This API key has expired", {
    hint: "Ask whoever invited you or gave you this key for a new invitation: the delegate who invited you, a manager or an admin.",
  });

/** The answer to a key used from a place its rule does not allow: only the kinds and the caller's own IP and host, never an allowed value. */
const keyWhere = (rule: WhereRule, from: From): FemtoError =>
  new FemtoError("key_where", "This API key cannot be used from here", {
    hint: `Seen from IP ${from.ip ?? "(unknown)"} on host ${from.host}. This key may be used only from some ${whereKinds(rule)}: use it from there, or ask a manager or admin.`,
  });

/** Whether an expiry (ISO text, or null for none) has been reached at `now`. Text that is not a time counts as reached: it fails closed. */
export const expiredAt = (expiresAt: string | null, now: Date): boolean => expiresAt !== null && !(Date.parse(expiresAt) > now.getTime());

const TOUCH_INTERVAL_MS = 60_000;

/**
 * The SHA-256 of the key in an Authorization header, without a D1 call. No header -> null (public). Anything present must
 * be `Bearer <key>` with a well-formed key, otherwise `unauthorized`; an invitation ticket (`fcmsi_…`) is `unauthorized` with
 * its own text. The token is never logged or echoed.
 */
export async function bearerHash(authorization: string | null): Promise<string | null> {
  if (authorization === null) return null;
  const m = /^bearer +(\S+)$/i.exec(authorization);
  if (m && TICKET_RE.test(m[1]!)) throw ticketNotKey();
  if (!m || !KEY_RE.test(m[1]!)) throw invalidKey();
  return hashKey(m[1]!);
}

interface ActiveKeyRow {
  key_id: string; parent_key_id: string | null; root_key_id: string; last_used_at: string | null; refused_at: string | null;
  connection: string; expires_at: string | null; limits: string | null; where_rule: string | null; own_where: string | null;
  id: string; name: string; roles: string; can_invite: number; key_roles: string | null; restricted: string;
}

/**
 * The unrevoked key with this hash, of a user who is not removed (no row otherwise), with the user's roles and the key's
 * expiry, limits and where rules (`where_rule`: the root's, a child's being its parent's, read at every request; `own_where`: a
 * child's own, null for a root key and for an app key). `root_key_id` is the key's own id, or its parent's. `key_roles` is the
 * key's own table (null: none), and `restricted` the JSON list of every restricted collection, live or in the trash
 * (RESTRICTED_FROM: one row of the partial index collections_restricted each), read at every request so a switch takes effect
 * at the next one. For a caller's batch.
 * A pending invitation (`ticket_until` set) is never found: its hash is its ticket's, which `bearerHash` refuses already, so
 * this is the second guard.
 */
export function keyStatement(db: D1Database, hash: string): D1PreparedStatement {
  return db
    .prepare(
      "SELECT k.id AS key_id, k.parent_key_id, COALESCE(k.parent_key_id, k.id) AS root_key_id, k.last_used_at, k.refused_at, " +
        "COALESCE(k.label, k.prefix) AS connection, k.expires_at, k.limits, " +
        "CASE WHEN k.parent_key_id IS NULL THEN k.where_rule ELSE p.where_rule END AS where_rule, " +
        "CASE WHEN k.parent_key_id IS NULL THEN NULL ELSE k.where_rule END AS own_where, " +
        "u.id, u.name, u.roles, u.can_invite, k.roles AS key_roles, " +
        `(SELECT json_group_array(name) ${RESTRICTED_FROM}) AS restricted ` +
        "FROM keys k JOIN users u ON u.id = k.user_id LEFT JOIN keys p ON p.id = k.parent_key_id " +
        "WHERE k.hash = ? AND k.revoked_at IS NULL AND k.ticket_until IS NULL AND u.removed_at IS NULL",
    )
    .bind(hash);
}

/** The caller behind a usable key (see callerFromKeyRow): `role` is the strongest role of the effective table `user.roles`. */
export interface Caller {
  role: UserRole; user: Omit<CallerUser, "role">; keyId: string; rootKeyId: string;
  limits: KeyLimit[] | null; expiresAt: string | null; connection: string; lastUsedAt: string | null;
  /** The rule that applies from the root (a child key's is its parent's), or null for anywhere; not checked yet (assertKeyPlace). */
  where: WhereRule | null;
  /** A child key's own rule, checked together with `where`; null for a root key, an app key and a child without one. */
  ownWhere: WhereRule | null;
  refusedAt: string | null;
}

/**
 * The caller behind a row of `keyStatement`; null when there is no row (the key cannot be used), `key_expired` when its
 * expiry has been reached at `now`. `user.roles` is the effective table (rowTables), `user.storedRoles` the user's own.
 * `connection` names the key in the activity log: its label (for a connection key, the OAuth client name `issueChildKey`
 * stored), else its prefix. `rootKeyId` is the key whose limits are counted. The place
 * is checked next, by assertKeyPlace.
 */
export function callerFromKeyRow(row: unknown, now: Date): Caller | null {
  if (!row) return null;
  const r = row as ActiveKeyRow;
  if (expiredAt(r.expires_at, now)) throw keyExpired();
  const t = rowTables(r);
  return {
    role: topRole(t.roles),
    user: { id: r.id, name: r.name, ...t, canInvite: r.can_invite === 1 },
    keyId: r.key_id, rootKeyId: r.root_key_id, limits: r.limits === null ? null : (JSON.parse(r.limits) as KeyLimit[]),
    expiresAt: r.expires_at, connection: r.connection, lastUsedAt: r.last_used_at,
    where: whereOf(r.where_rule), ownWhere: whereOf(r.own_where), refusedAt: r.refused_at,
  };
}

/** The tables of a row of `keyStatement`: the user's stored table, the key's own, the restricted names and the effective table. */
function rowTables(r: ActiveKeyRow): Pick<CallerUser, "roles" | "storedRoles" | "keyRoles" | "hidden" | "restricted"> {
  const storedRoles = JSON.parse(r.roles) as RoleTable;
  const keyRoles = r.key_roles === null ? null : (JSON.parse(r.key_roles) as RoleTable);
  const restricted = (JSON.parse(r.restricted) as string[]).sort();
  return { ...effectiveTable(storedRoles, keyRoles, restricted), storedRoles, keyRoles, restricted };
}

const REFUSAL_INTERVAL_MS = 3_600_000;

/**
 * Throws key_where when the key's rule does not allow `from` (the root's `where` first, then the child's `ownWhere`; the hint names
 * the kinds of the rule that refused), after scheduling the refusal record: through `waitUntil`,
 * never awaited and never failing the request, and skipped without `waitUntil` or when the key was refused less than an
 * hour ago (no statement at all, so refusals cannot become write load). Otherwise one batch: `refused_at` set to now unless
 * a refusal of the last hour won meanwhile, then, only when that changed the row, a `key.refuse` row as the key's user and
 * key (the key used: the child for a connection key) with the IP and host it was seen from, then retention.
 */
export function assertKeyPlace(
  db: D1Database, caller: { keyId: string; where: WhereRule | null; ownWhere?: WhereRule | null; refusedAt: string | null }, from: From,
  waitUntil?: (p: Promise<unknown>) => void,
): void {
  const refusing = caller.where !== null && !allows(caller.where, from) ? caller.where
    : caller.ownWhere && !allows(caller.ownWhere, from) ? caller.ownWhere : null;
  if (refusing === null) return;
  const now = Date.now();
  if (waitUntil && !(caller.refusedAt && now - Date.parse(caller.refusedAt) < REFUSAL_INTERVAL_MS)) {
    const at = new Date(now).toISOString();
    waitUntil(
      db
        .batch([
          db
            .prepare("UPDATE keys SET refused_at = ? WHERE id = ? AND (refused_at IS NULL OR refused_at < ?)")
            .bind(at, caller.keyId, new Date(now - REFUSAL_INTERVAL_MS).toISOString()),
          ...logAsKey(
            { db, now: () => new Date(now) }, at, "'key.refuse', 'key', k.id, NULL, COALESCE(k.label, k.prefix), json_object('ip', ?, 'host', ?)",
            "k.id = ? AND changes() = 1", [from.ip, from.host, caller.keyId],
          ),
        ])
        .catch(() => undefined),
    );
  }
  throw keyWhere(refusing, from);
}

/**
 * Records that a key was used, at most once a minute, through `waitUntil`: best effort, never awaited by the request, and
 * a failed bookkeeping write never fails it. Without `waitUntil`, nothing is recorded.
 */
export function touchKey(db: D1Database, key: { keyId: string; lastUsedAt: string | null }, waitUntil?: (p: Promise<unknown>) => void): void {
  if (!waitUntil) return;
  const now = Date.now();
  if (key.lastUsedAt && now - Date.parse(key.lastUsedAt) < TOUCH_INTERVAL_MS) return;
  waitUntil(
    db.prepare("UPDATE keys SET last_used_at = ? WHERE id = ?").bind(new Date(now).toISOString(), key.keyId).run().catch(() => undefined),
  );
}

/**
 * The unrevoked key (by plaintext) of a user who is not removed, or null; an expired key is still found (`expiresAt`, and
 * `expired` at the time of the call). `user.role` is the strongest role of the effective table. `lastUsedAt` and `refusedAt`
 * are there for the caller's bookkeeping, `where` (the root's rule, a child key's being its parent's) and `ownWhere` (a child
 * key's own) for assertKeyPlace.
 */
export async function findActiveKey(db: D1Database, key: string): Promise<{
  keyId: string; parentKeyId: string | null; lastUsedAt: string | null; expiresAt: string | null; expired: boolean;
  where: WhereRule | null; ownWhere: WhereRule | null; refusedAt: string | null; user: { id: string; name: string; role: UserRole };
} | null> {
  const row = await keyStatement(db, await hashKey(key)).first<ActiveKeyRow>();
  return row
    ? {
        keyId: row.key_id, parentKeyId: row.parent_key_id, lastUsedAt: row.last_used_at, expiresAt: row.expires_at,
        expired: expiredAt(row.expires_at, new Date()), where: whereOf(row.where_rule), ownWhere: whereOf(row.own_where),
        refusedAt: row.refused_at,
        user: { id: row.id, name: row.name, role: topRole(rowTables(row).roles) },
      }
    : null;
}
