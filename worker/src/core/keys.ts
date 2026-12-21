import { LABEL_MAX, logAsKey, logSelect } from "./activity";
import {
  isDelegate, refuseOwnInvitation, requireKeyManager, requireOwnKeyCaller, requireChildKeyMaker, requirePeopleCaller, requireUnrestrictedKey,
} from "./access";
import type { Ctx } from "./context";
import { FemtoError, assertKnownKeys, assertOptionalBoolean, authRequired, invalid } from "./errors";
import { newId } from "./ids";
import {
  INVITATION_DAYS, KEY_LABEL_MAX, KEY_PREFIX_LENGTH, checkKeyLabel, checkedExpiry, cliArg, generateKey, generateTicket, hashKey, noSuchUserHint,
} from "./key-format";
import { SUBMITTER_DEFAULT_LIMITS, formatLimit, parseLimits, windowOf, type KeyLimit } from "./limits";
import { expiredAt, whereOf } from "./key-auth";
import { OWNER_ID, canManagePeople, checkedKeyRoles, expandTable, rolesJson, topRole, widerKeys, type RoleTable } from "./roles";
import {
  assertInReach, assertReinvitable, changedMeanwhile, delegateChanged, findUser, notTheirs, reachSql, staffSql, submitterSql, userNotFound, widerList,
  type UserInfo,
} from "./users";
import { allows, parseWhere, within, type WhereRule } from "./where";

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
  /** The key this one was issued under (OAuth), or null for a key made by keys create. Revoking the parent revokes this key. */
  parentKeyId: string | null;
  /** The OAuth client this key was issued to, or null. */
  clientId: string | null;
  /** When the key stops working (ISO, UTC), or null for never. */
  expiresAt: string | null;
  /** Whether `expiresAt` has been reached (an expiry that cannot be read counts as reached). */
  expired: boolean;
  /** The key's write limits as `5/minute`, or null for none. */
  limits: string[] | null;
  /** The writes counted in the current window of each limit (on the root key: an OAuth child shares its parent's), or null without limits. */
  usage: { limit: string; count: number }[] | null;
  /**
   * The key's own stored rule: a root key's rule, an own child key's own rule. null for none (anywhere, or a child that only follows
   * its parent's rule: an app key always has none).
   */
  where: WhereRule | null;
  /** The last time the key was refused for being used from elsewhere (recorded at most once an hour), or null. */
  refusedAt: string | null;
  /**
   * null for a key not made by an invitation. `{ until, used: false }` while the invitation's ticket is unused (the row is
   * pending: it cannot authenticate, and `prefix` is the ticket's), `{ until: null, used: true }` once it was exchanged.
   */
  invitation: { until: string | null; used: boolean } | null;
  /** The key's own role table (a child key made with roles: every request meets it with the user's table), or null for none. */
  roles: RoleTable | null;
}

interface KeyRow {
  id: string; user_id: string; user_name: string; user_roles: string; user_invited_by: string | null; prefix: string; label: string | null;
  created_at: string; last_used_at: string | null; revoked_at: string | null;
  parent_key_id: string | null; client_id: string | null; expires_at: string | null; limits: string | null; counts: string;
  where_rule: string | null; refused_at: string | null; ticketed: number; ticket_until: string | null; roles: string | null;
}

// `counts` holds the counter rows of the key's root key (its own id, or its parent's), so a list reads them in the same query.
const SELECT =
  "SELECT k.id, k.user_id, u.name AS user_name, u.roles AS user_roles, u.invited_by AS user_invited_by, k.prefix, k.label, k.created_at, k.last_used_at, k.revoked_at, k.parent_key_id, k.client_id, " +
  "k.expires_at, k.limits, (SELECT json_group_array(json_object('per', c.per, 'start', c.window_start, 'count', c.count)) FROM key_counts c " +
  "WHERE c.key_id = COALESCE(k.parent_key_id, k.id)) AS counts, " +
  "k.where_rule, k.refused_at, k.ticket_hash IS NOT NULL AS ticketed, k.ticket_until, k.roles " +
  "FROM keys k JOIN users u ON u.id = k.user_id";

const toInfo = (r: KeyRow, now: Date): KeyInfo => {
  const limits = r.limits === null ? null : (JSON.parse(r.limits) as KeyLimit[]);
  const counts = JSON.parse(r.counts) as { per: string; start: string; count: number }[];
  return {
    id: r.id, user: { id: r.user_id, name: r.user_name }, prefix: r.prefix, label: r.label,
    createdAt: r.created_at, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at,
    parentKeyId: r.parent_key_id, clientId: r.client_id,
    expiresAt: r.expires_at, expired: expiredAt(r.expires_at, now),
    limits: limits && limits.map(formatLimit),
    // Only the window that holds `now` counts: an earlier window's row is left until the next write prunes it.
    usage: limits && limits.map((l) => ({
      limit: formatLimit(l),
      count: counts.find((c) => c.per === l.per && c.start === windowOf(l.per, now).start)?.count ?? 0,
    })),
    where: whereOf(r.where_rule), refusedAt: r.refused_at,
    invitation: r.ticketed === 0 ? null : { until: r.ticket_until, used: r.ticket_until === null },
    roles: r.roles === null ? null : (JSON.parse(r.roles) as RoleTable),
  };
};

/** The user of a key row, as the reach checks take it. */
const rowUser = (r: KeyRow) => ({ id: r.user_id, name: r.user_name, roles: JSON.parse(r.user_roles) as RoleTable, invitedBy: r.user_invited_by });

const isSubmitter = (roles: RoleTable) => topRole(roles) === "submitter";

/** Whether the caller may add, change or revoke keys of `userId`: only the owner touches the owner's keys (keys create and import). */
export const mayManageKeysOf = (ctx: Ctx, userId: string): boolean => userId !== OWNER_ID || ctx.user?.id === OWNER_ID;

/** Only the owner creates, changes or revokes the owner's keys, so another admin can never lock the owner out. */
function assertOwnerKeyAccess(ctx: Ctx, userId: string): void {
  if (mayManageKeysOf(ctx, userId)) return;
  throw new FemtoError("forbidden", "Only the owner can create, change or revoke the owner's keys", {
    hint: "Ask the owner to do it. An owner who lost their key gets a new one by running femtocms deploy again.",
  });
}

const noSuchUser = (ref: string, removed: UserInfo | null) =>
  new FemtoError("not_found", `User "${ref}" not found`, { hint: noSuchUserHint(ref, removed ? removed.name : null) });

/**
 * What the limit rules say of a key's limits (keys create and import): `owner` when the owner's key has limits (it may have
 * none), `submitter` when a submitter's key has none (it needs some), else null.
 */
export function keyLimitsProblem(user: { id: string; roles?: RoleTable }, limits: KeyLimit[] | null): "owner" | "submitter" | null {
  if (user.id === OWNER_ID) return limits !== null ? "owner" : null;
  return user.roles !== undefined && isSubmitter(user.roles) && limits === null ? "submitter" : null;
}

/** The limits of a new key: the given ones, else a submitter's defaults; none for the owner, whose keys cannot have any. */
function limitsForNewKey(given: KeyLimit[] | null, user: { id: string; roles: RoleTable }): KeyLimit[] | null {
  const problem = keyLimitsProblem(user, given);
  if (problem === "owner") {
    throw new FemtoError("bad_request", "The owner's keys cannot have write limits", {
      hint: "Limits are for keys that others hold. Make a user for that key (users add) and give it the limits.",
    });
  }
  return problem === "submitter" ? SUBMITTER_DEFAULT_LIMITS : given;
}

/** Keeps an expiring owner key from being inserted unless the owner has another active key with no expiry. */
const OPEN_OWNER_KEY_SQL = " AND EXISTS (SELECT 1 FROM keys o WHERE o.user_id = users.id AND o.revoked_at IS NULL AND o.expires_at IS NULL)";

/** How many active keys of the owner have no expiry. */
async function ownerOpenKeys(ctx: Ctx): Promise<number> {
  const row = await ctx.db
    .prepare("SELECT COUNT(*) AS n FROM keys WHERE user_id = ? AND revoked_at IS NULL AND expires_at IS NULL")
    .bind(OWNER_ID)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const ownerNeedsOpenKey = (hint: string) =>
  new FemtoError("conflict", "The owner must keep an active key with no expiry", { hint });

/**
 * The where rule of a new key: never wider than the caller's, and the caller's is two rules: `ctx.key.where` (the root's: for a
 * child key its parent's, live) and `ctx.key.ownWhere` (a child key's own). Left out (`undefined`), the caller's own rule is
 * copied, else the root's (none for a caller without one); given, it is parsed (`null` is anywhere). Either way it must lie within
 * both rules, else `forbidden`. Pure: checked before anything is written.
 */
export function whereForNewKey(ctx: Ctx, raw: unknown): WhereRule | null {
  const rule = raw === undefined ? (ctx.key?.ownWhere ?? ctx.key?.where ?? null) : parseWhere(raw);
  assertWithinCaller(ctx, rule);
  return rule;
}

/** Whether a rule lies within both of the caller's rules (`null`, anywhere, does not when the caller has a rule): keys create and import. */
export const withinCaller = (ctx: Ctx, rule: WhereRule | null): boolean =>
  within(rule, ctx.key?.where ?? null) && within(rule, ctx.key?.ownWhere ?? null);

/** Refuses a rule wider than either of the caller's rules (`null`, anywhere, from a caller with a rule too). */
function assertWithinCaller(ctx: Ctx, rule: WhereRule | null): void {
  if (withinCaller(ctx, rule)) return;
  throw new FemtoError("forbidden", "A key limited to some places can only make keys limited to the same places or fewer", {
    hint: "Leave where out to copy your key's rule, or give IP ranges and host names inside it. A key without a rule can give any.",
  });
}

/** Refuses a rule that would leave the request being made unable to continue (only for a caller with a key and a place). */
function assertNotShutOut(ctx: Ctx, rule: WhereRule | null): void {
  if (!ctx.key || !ctx.from || allows(rule, ctx.from)) return;
  throw new FemtoError("conflict", "This would shut out the request you are making now", {
    hint: `This request comes from IP ${ctx.from.ip ?? "(unknown)"} on host ${ctx.from.host}, which the new rule does not allow. Include them, or make the change from a place the rule allows.`,
  });
}

/** A key's label as stored: trimmed, null when absent or empty; `validation_failed` when it is not a valid label. */
export function checkedKeyLabel(label: unknown): string | null {
  if (label === undefined || label === null) return null;
  const checked = checkKeyLabel(label);
  if (!checked.ok) {
    throw new FemtoError("validation_failed", "Invalid key", { issues: [{ path: "label", message: checked.message, expected: "string", received: label }] });
  }
  return checked.label;
}

/** What an invitation can be made for: a person who can use MCP (a table whose strongest role is staff). A reader or a submitter has no handover message. */
export function assertInvitable(name: string, roles: RoleTable): void {
  const role = topRole(roles);
  if (role === "reader") {
    throw new FemtoError("bad_request", `${name} is a reader, and readers cannot use MCP, so there is no handover message`, {
      hint: "Use this key on a server and read through the HTTP API.",
    });
  }
  if (role === "submitter") {
    throw new FemtoError("bad_request", `${name} is a submitter, and submitters cannot use MCP, so there is no handover message`, {
      hint: "Use this key on a server and write through the HTTP API.",
    });
  }
}

/** `invitation` as given: absent or a boolean, else `validation_failed` on `invitation`. */
function checkedInvitation(invitation: unknown): boolean {
  assertOptionalBoolean(invitation, "invitation");
  return invitation === true;
}

interface KeyOptions { replace?: boolean; label?: unknown; expiresAt?: unknown; limits?: unknown; where?: unknown }

/**
 * A new key for an existing, active user; it never creates a user. The plaintext key is returned here and nowhere else;
 * only its SHA-256 is stored. With `replace`, the user's other active keys are revoked in the same batch.
 * An optional `label` (trimmed, empty or null = none, at most 64 characters) names what uses the key. An optional `expiresAt`
 * (a date, which ends that UTC day, or a date-time with a zone; in the future) and `limits` (`["5/minute", "100/day"]`) are
 * stored with it; a submitter's key without limits gets `SUBMITTER_DEFAULT_LIMITS`. The owner's keys cannot have limits, and
 * the owner keeps an active key with no expiry: an expiring owner key is refused when it would leave none.
 * Only the owner may create keys for the owner. A manager (and an admin on a child key) creates keys only for managers, editors and
 * contributors; a child key makes only invitations (requireKeyManager). A delegate makes only invitations, only for the users
 * they invited, and never for one who is now wider than they are (assertReinvitable).
 * `where` (see whereForNewKey) is never wider than the caller's rule; replacing the caller's own keys with a rule that
 * does not allow this request is refused (it would revoke the key the request is made with).
 * With `invitation: true` it makes a pending row instead: the answer holds a one-time ticket (`fcmsi_…`, valid `INVITATION_DAYS`
 * days or until the key's own expiry when that is sooner) and no key. The ticket never authenticates; it is exchanged once
 * for a key of the same row. The owner, a reader and a submitter cannot be invited (refused before anything is written).
 */
export async function createKey(
  ctx: Ctx, userRef: string, opts: KeyOptions & { invitation: true },
): Promise<{ invitation: string; info: KeyInfo }>;
export async function createKey(
  ctx: Ctx, userRef: string, opts?: KeyOptions & { invitation?: false },
): Promise<{ key: string; info: KeyInfo }>;
export async function createKey(
  ctx: Ctx, userRef: string, opts?: KeyOptions & { invitation?: unknown },
): Promise<{ key: string; info: KeyInfo } | { invitation: string; info: KeyInfo }>;
export async function createKey(
  ctx: Ctx, userRef: string, opts?: KeyOptions & { invitation?: unknown },
): Promise<{ key: string; info: KeyInfo } | { invitation: string; info: KeyInfo }> {
  requirePeopleCaller(ctx);
  // A child key and a delegate make invitations only (a people action, as invite_user): never another key. Before the limits
  // check, as on PATCH.
  if (opts?.invitation !== true) {
    if (isDelegate(ctx)) {
      throw new FemtoError("forbidden", "You can make only invitations", { hint: "femtocms keys create <user> --invite (MCP invite_user)." });
    }
    requireKeyManager(ctx);
  }
  requireUnrestrictedKey(ctx);
  const invitation = checkedInvitation(opts?.invitation);
  const label = checkedKeyLabel(opts?.label);
  const expiresAt = checkedExpiry(opts?.expiresAt, ctx.now());
  const given = parseLimits(opts?.limits);
  const where = whereForNewKey(ctx, opts?.where);
  const user = await findUser(ctx, userRef);
  if (user) assertInReach(ctx, user);
  if (!user || user.removedAt !== null) throw noSuchUser(userRef, user);
  refuseOwnInvitation(ctx, user.id);
  if (invitation) {
    if (user.id === OWNER_ID) {
      throw new FemtoError("bad_request", "The owner cannot be invited", {
        hint: "The owner's keys come from femtocms deploy, or from keys create without --invite.",
      });
    }
    assertInvitable(user.name, user.roles);
    assertReinvitable(ctx, user);
  }
  assertOwnerKeyAccess(ctx, user.id);
  if (opts?.replace && user.id === ctx.user?.id) assertNotShutOut(ctx, where);
  const limits = limitsForNewKey(given, user);
  if (user.id === OWNER_ID && expiresAt !== null) {
    const openKeys = opts?.replace ? 0 : await ownerOpenKeys(ctx);
    if (openKeys === 0) {
      throw ownerNeedsOpenKey(
        opts?.replace ? "Create the key without --replace, or without an expiry." : "Create a key without an expiry first.",
      );
    }
  }

  // An invitation's secret is its ticket: it fills `hash` too, until the exchange swaps in the key's.
  const secret = invitation ? generateTicket() : generateKey();
  const id = newId("k");
  const createdAt = ctx.now().toISOString();
  const prefix = secret.slice(0, KEY_PREFIX_LENGTH);
  const secretHash = await hashKey(secret);
  // The earlier of seven days and the key's own expiry (ISO texts: text order is time order).
  const week = new Date(Date.parse(createdAt) + INVITATION_DAYS * 86_400_000).toISOString();
  const ticketUntil = !invitation ? null : expiresAt !== null && expiresAt < week ? expiresAt : week;
  // Inserted only while the user is still active (and, for a manager, still in reach), so a concurrent removal or
  // promotion cannot leave it a fresh key. Also only while the user is a submitter exactly when it was when the limits were
  // chosen: a table change to or from submitter that landed meanwhile would otherwise leave a key without a submitter's
  // default limits, or a non-submitter's key (one that reads drafts) where a submitter's was meant.
  const reach = reachSql(ctx);
  const insert = ctx.db
    .prepare(
      `INSERT INTO keys (id, user_id, hash, prefix, label, created_at, expires_at, limits, where_rule${invitation ? ", ticket_hash, ticket_until" : ""}) ` +
        `SELECT ?, id, ?, ?, ?, ?, ?, ?, ?${invitation ? ", ?, ?" : ""} FROM users ` +
        `WHERE id = ? AND removed_at IS NULL${reach.sql} AND (${submitterSql("users")}) = ?` +
        // An expiring owner key only while another key of the owner has no expiry (the revoke guard keeps that one).
        (expiresAt !== null && user.id === OWNER_ID ? OPEN_OWNER_KEY_SQL : ""),
    )
    .bind(
      id, secretHash, prefix, label, createdAt, expiresAt, limits && JSON.stringify(limits), where && JSON.stringify(where),
      ...(invitation ? [secretHash, ticketUntil] : []),
      user.id, ...reach.binds, isSubmitter(user.roles) ? 1 : 0,
    );
  // Right after the insert it guards; `revoked` counts the keys the replace below will revoke (it guards by state).
  const revoked = opts?.replace ? ", 'revoked', (SELECT COUNT(*) FROM keys WHERE user_id = u.id AND id != ? AND revoked_at IS NULL)" : "";
  // The rule is in the detail only when the key has one.
  const whereDetail = where ? ", 'where', json(?)" : "";
  // Only an invitation says so.
  const invitationDetail = invitation ? ", 'invitation', json('true')" : "";
  const statements = [
    insert,
    ...logSelect(
      ctx,
      `SELECT 'key.create', 'key', ?, NULL, ?, json_object('user', u.name${revoked}${whereDetail}${invitationDetail}) FROM users u WHERE u.id = ? AND changes() = 1`,
      [id, label ?? prefix, ...(opts?.replace ? [id] : []), ...(where ? [JSON.stringify(where)] : []), user.id],
    ),
  ];
  if (opts?.replace) {
    // Only once the new key exists: a refused insert never revokes the others.
    statements.push(
      ctx.db
        .prepare("UPDATE keys SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM keys WHERE id = ?)")
        .bind(createdAt, user.id, id, id),
    );
  }
  const [inserted] = await ctx.db.batch(statements);
  if (inserted!.meta.changes === 0) {
    // A delegate changed, or it was removed meanwhile, or its table changed out of a manager's reach, or to or from submitter.
    if (await delegateChanged(ctx)) throw changedMeanwhile(ctx.user!);
    const now = await findUser(ctx, user.id);
    if (now && now.removedAt === null) {
      assertInReach(ctx, now);
      if (isSubmitter(now.roles) !== isSubmitter(user.roles)) {
        throw changedMeanwhile(now);
      }
      if (user.id === OWNER_ID && expiresAt !== null) throw ownerNeedsOpenKey("Create a key without an expiry first.");
    }
    throw noSuchUser(userRef, now);
  }
  const info: KeyInfo = {
    id, user: { id: user.id, name: user.name }, prefix, label, createdAt, lastUsedAt: null, revokedAt: null, parentKeyId: null, clientId: null,
    expiresAt, expired: false, limits: limits && limits.map(formatLimit), usage: limits && limits.map((l) => ({ limit: formatLimit(l), count: 0 })),
    where, refusedAt: null, invitation: invitation ? { until: ticketUntil, used: false } : null, roles: null,
  };
  return invitation ? { invitation: secret, info } : { key: secret, info };
}

/**
 * Newest first, revoked keys included; only the keys of `userRef` when given. Never exposes the hash. A manager sees
 * only the keys of managers, editors and contributors (OAuth children included); a child key lists none (requireKeyManager).
 * A delegate's root key lists their own keys and their invitees' keys (or one of those users'). Anyone else lists their own
 * keys (listOwnKeys); a `userRef` that is not the caller is refused, an unknown one with the same answer. Other routes (and
 * the activity log, for any staff) still tell whether a name exists: this list makes no promise beyond its own answer.
 */
export async function listKeys(ctx: Ctx, userRef?: string): Promise<KeyInfo[]> {
  if (!canManagePeople(ctx.role)) {
    requireOwnKeyCaller(ctx);
    if (isDelegate(ctx)) return listDelegateKeys(ctx, userRef);
    if (userRef !== undefined && (await findUser(ctx, userRef))?.id !== ctx.user.id) {
      throw new FemtoError("forbidden", "You can list only your own keys", {
        hint: "Leave the user out: keys list shows your own keys. A manager or admin lists other people's.",
      });
    }
    return listOwnKeys(ctx);
  }
  requireKeyManager(ctx);
  const reach = reachSql(ctx, "u");
  const where = `WHERE 1 = 1${reach.sql}`;
  let stmt = ctx.db.prepare(`${SELECT} ${where} ORDER BY k.created_at DESC, k.rowid DESC`).bind(...reach.binds);
  if (userRef !== undefined) {
    const user = await findUser(ctx, userRef);
    if (!user) throw userNotFound(userRef);
    assertInReach(ctx, user);
    stmt = ctx.db.prepare(`${SELECT} ${where} AND k.user_id = ? ORDER BY k.created_at DESC, k.rowid DESC`).bind(...reach.binds, user.id);
  }
  const { results } = await stmt.all<KeyRow>();
  const now = ctx.now();
  return results.map((r) => toInfo(r, now));
}

/** A delegate's list: their own keys and their invitees' (with `userRef`, that user's: themselves or an invitee; anyone else, an unknown name too, is refused). */
async function listDelegateKeys(ctx: Ctx & { user: { id: string } }, userRef?: string): Promise<KeyInfo[]> {
  let stmt = ctx.db.prepare(`${SELECT} WHERE (k.user_id = ? OR u.invited_by = ?) ORDER BY k.created_at DESC, k.rowid DESC`).bind(ctx.user.id, ctx.user.id);
  if (userRef !== undefined) {
    const user = await findUser(ctx, userRef);
    if (!user) throw notTheirs({ name: userRef });
    if (user.id !== ctx.user.id) assertInReach(ctx, user);
    stmt = ctx.db.prepare(`${SELECT} WHERE k.user_id = ? ORDER BY k.created_at DESC, k.rowid DESC`).bind(user.id);
  }
  const { results } = await stmt.all<KeyRow>();
  const now = ctx.now();
  return results.map((r) => toInfo(r, now));
}

/** The caller's own keys, newest first: root keys, own child keys, app keys and pending invitations, revoked ones too. */
export async function listOwnKeys(ctx: Ctx): Promise<KeyInfo[]> {
  requireOwnKeyCaller(ctx);
  const { results } = await ctx.db
    .prepare(`${SELECT} WHERE k.user_id = ? ORDER BY k.created_at DESC, k.rowid DESC`)
    .bind(ctx.user.id)
    .all<KeyRow>();
  const now = ctx.now();
  return results.map((r) => toInfo(r, now));
}

const fetchKey = (ctx: Ctx, id: string) => ctx.db.prepare(`${SELECT} WHERE k.id = ?`).bind(id).first<KeyRow>();

/** The key `id` as answered right after a write that made or changed it (the row exists). */
export const readKeyInfo = async (ctx: Ctx, id: string): Promise<KeyInfo> => toInfo((await fetchKey(ctx, id))!, ctx.now());

/** A guarded key write changed nothing although its checks still pass: something changed the key meanwhile. */
export const keyChanged = (id: string) => new FemtoError("conflict", `Key "${id}" changed while this ran`, { hint: "Try again." });

const keyNotFound = (id: string) => new FemtoError("not_found", `Key "${id}" not found`, { hint: "List the keys with keys list (GET /api/keys); MCP list_keys shows only your own." });

/** The checks of a rule change that read the key: found, in reach, the owner's only by the owner, a root key (an own child key's rule is set when it is made), not revoked. */
function assertRuleChangeable(ctx: Ctx, id: string, row: KeyRow | null): asserts row is KeyRow {
  if (!row) throw keyNotFound(id);
  assertInReach(ctx, rowUser(row), { byKey: true });
  assertOwnerKeyAccess(ctx, row.user_id);
  if (row.parent_key_id !== null && row.client_id === null) {
    throw new FemtoError("bad_request", "A child key's own rule is set when it is made", {
      hint:
        `Make a new child key with the rule you want (femtocms keys create --child --label <app> --ip/--host) and revoke this one. Its parent's rule applies too: femtocms keys update ${row.parent_key_id} (HTTP: PATCH /api/keys/${row.parent_key_id}).`,
    });
  }
  if (row.parent_key_id !== null) {
    throw new FemtoError("bad_request", "A connection key follows its parent's rule", {
      hint: `Change its parent's rule: femtocms keys update ${row.parent_key_id} (HTTP: PATCH /api/keys/${row.parent_key_id}).`,
    });
  }
  if (row.revoked_at !== null) {
    throw new FemtoError("conflict", `Key "${id}" is revoked`, { hint: "A revoked key is never used again, so it needs no rule." });
  }
}

/**
 * Changes where a key may be used from (`PATCH /api/keys/:id`, body `{ where }`): the rule given replaces the old one
 * (never merged), `null` removes it. Only root keys (a connection key follows its parent's rule, read at each request),
 * never revoked ones, never wider than the caller's rule, and never one that shuts out the request being made (the
 * caller's own root key, a connection key's parent included). Checked in this order; the UPDATE repeats the key's
 * conditions, so a concurrent revoke or promotion wins and is answered as if it had come first.
 */
export async function updateKeyWhere(ctx: Ctx, id: string, body: Record<string, unknown>): Promise<KeyInfo> {
  requireKeyManager(ctx);
  requireUnrestrictedKey(ctx);
  assertKnownKeys(body, ["where"], "Only where changes on a key. For another label, expiry or limits, make a new key (keys create --replace) and revoke this one.");
  if (body.where === undefined) {
    throw invalid([{
      path: "where", message: "where is required: an object with ip and/or host, or null for anywhere",
      expected: "{ ip?: string[], host?: string[] } | null", received: undefined,
    }]);
  }
  const rule = parseWhere(body.where);
  assertRuleChangeable(ctx, id, await fetchKey(ctx, id));
  assertWithinCaller(ctx, rule);
  if (id === ctx.key?.rootId) assertNotShutOut(ctx, rule);

  const reach = reachSql(ctx);
  const [res] = await ctx.db.batch([
    ctx.db
      .prepare(
        "UPDATE keys SET where_rule = ? WHERE id = ? AND revoked_at IS NULL AND parent_key_id IS NULL " +
          `AND user_id IN (SELECT id FROM users WHERE 1 = 1${reach.sql})`,
      )
      .bind(rule && JSON.stringify(rule), id, ...reach.binds),
    // Right after the update it guards.
    ...logSelect(
      ctx,
      "SELECT 'key.update', 'key', k.id, NULL, COALESCE(k.label, k.prefix), json_object('user', u.name, 'where', json(?)) " +
        "FROM keys k JOIN users u ON u.id = k.user_id WHERE k.id = ? AND changes() = 1",
      [rule && JSON.stringify(rule), id],
    ),
  ]);
  const after = await fetchKey(ctx, id);
  if (res!.meta.changes === 0) {
    assertRuleChangeable(ctx, id, after); // revoked or promoted out of reach meanwhile
    throw keyChanged(id);
  }
  return toInfo(after!, ctx.now());
}

/**
 * Idempotent. Only the owner may revoke the owner's keys. The owner's last active key with no expiry is protected by a
 * conditional UPDATE (the key's own children do not count as another key, they die with it, and keys with an expiry do
 * not count: they run out), so concurrent revokes can't both win.
 * Revoking a key also revokes its active children, in the same batch. A manager revokes only keys of managers, editors
 * and contributors; the UPDATE carries that condition, so a concurrent promotion wins. A delegate's root key revokes their own
 * keys and their invitees' (the UPDATE repeats that, and that the delegate is unchanged). A child key revokes none
 * (requireKeyManager, requireOwnKeyCaller). Anyone else revokes their own keys only (revokeOwnKey).
 */
export async function revokeKey(ctx: Ctx, id: string): Promise<KeyInfo> {
  const delegate = isDelegate(ctx);
  if (!canManagePeople(ctx.role) && !delegate) return revokeOwnKey(ctx, id);
  if (delegate) requireOwnKeyCaller(ctx);
  else requireKeyManager(ctx);
  const existing = await fetchKey(ctx, id);
  if (!existing) throw keyNotFound(id);
  if (delegate && existing.user_id === ctx.user!.id) return revokeOwnKey(ctx, id);
  assertInReach(ctx, rowUser(existing), { byKey: true });
  assertOwnerKeyAccess(ctx, existing.user_id);
  if (existing.revoked_at) return toInfo(existing, ctx.now());
  const reach = reachSql(ctx);
  return revokeRow(ctx, id, {
    sql: `AND user_id IN (SELECT id FROM users WHERE 1 = 1${reach.sql})`,
    binds: reach.binds,
    // The delegate changed, or the user was promoted out of a manager's reach (or made independent) meanwhile.
    refused: async (after) => {
      if (await delegateChanged(ctx)) throw changedMeanwhile(ctx.user!);
      assertInReach(ctx, rowUser(after), { byKey: true });
    },
  });
}

/** Revokes a key of the caller's own (any of the caller's keys: root, own child, app key, pending invitation). Idempotent; 404 for anyone else's. */
export async function revokeOwnKey(ctx: Ctx, id: string): Promise<KeyInfo> {
  requireOwnKeyCaller(ctx);
  const existing = await fetchKey(ctx, id);
  if (!existing || existing.user_id !== ctx.user.id) throw keyNotFound(id);
  if (existing.revoked_at) return toInfo(existing, ctx.now());
  return revokeRow(ctx, id, { sql: "AND user_id = ?", binds: [ctx.user.id], refused: () => {} });
}

/**
 * The batch of a revoke, the one source for the cascade, the owner's last-open-key guard and the `key.revoke` row: the key,
 * its row, then its children. `scope` is what the UPDATE adds to say whose key it may revoke (its SQL, binds, and the check
 * to repeat when it changed nothing and the key is still open, before the guard's conflict is reported).
 */
async function revokeRow(
  ctx: Ctx, id: string, scope: { sql: string; binds: unknown[]; refused: (after: KeyRow) => void | Promise<void> },
): Promise<KeyInfo> {
  const now = ctx.now().toISOString();
  const [res] = await ctx.db.batch([
    ctx.db
      .prepare(
        "UPDATE keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND (user_id != ? OR EXISTS " +
          "(SELECT 1 FROM keys WHERE user_id = ? AND revoked_at IS NULL AND expires_at IS NULL AND id != ? AND (parent_key_id IS NULL OR parent_key_id != ?))) " +
          scope.sql,
      )
      .bind(now, id, OWNER_ID, OWNER_ID, id, id, ...scope.binds),
    // Right after the revoke it guards, counting the children the next statement revokes.
    ...logSelect(
      ctx,
      "SELECT 'key.revoke', 'key', k.id, NULL, COALESCE(k.label, k.prefix), json_object('user', u.name, 'children', " +
        "(SELECT COUNT(*) FROM keys c WHERE c.parent_key_id = k.id AND c.revoked_at IS NULL)) " +
        "FROM keys k JOIN users u ON u.id = k.user_id WHERE k.id = ? AND changes() = 1",
      [id],
    ),
    // Only once the key itself is revoked (the guard above may have refused).
    ctx.db
      .prepare(
        "UPDATE keys SET revoked_at = ? WHERE parent_key_id = ? AND revoked_at IS NULL " +
          "AND EXISTS (SELECT 1 FROM keys WHERE id = ? AND revoked_at IS NOT NULL)",
      )
      .bind(now, id, id),
  ]);
  const after = (await fetchKey(ctx, id))!;
  if (res!.meta.changes === 0 && !after.revoked_at) {
    await scope.refused(after);
    throw new FemtoError("conflict", "Cannot revoke the owner's last active key", {
      hint: `To rotate it, run keys create ${cliArg(after.user_name)} --replace.`,
    });
  }
  return toInfo(after, ctx.now());
}

/**
 * Swaps the calling key's secret in place (same row: id, label, createdAt, expiry, limits, counters and where rule stay) and
 * answers the new key once; the old secret stops at once. Children are kept unless `revokeChildren: true`, which revokes all
 * of the key's open children in the same batch (use it when the key may have leaked). One batch, guarded by the old hash: of two
 * concurrent rotations one wins and the other is a 409; the log row and the children's revoke follow only a rotation that happened.
 */
export async function rotateKey(
  ctx: Ctx, opts: { revokeChildren?: unknown },
): Promise<{ key: string; info: KeyInfo; children: { kept: number; revoked: number } }> {
  requireOwnKeyCaller(ctx);
  const { revokeChildren } = opts;
  assertOptionalBoolean(revokeChildren, "revokeChildren");
  const oldHash = ctx.key.hash;
  if (!oldHash) throw authRequired();
  const id = ctx.key.id;
  const key = generateKey();
  const newHash = await hashKey(key);
  const prefix = key.slice(0, KEY_PREFIX_LENGTH);
  const open = "(SELECT COUNT(*) FROM keys c WHERE c.parent_key_id = k.id AND c.revoked_at IS NULL)";
  const statements = [
    ctx.db
      .prepare(
        "UPDATE keys SET hash = ?, prefix = ? WHERE id = ? AND hash = ? AND revoked_at IS NULL AND parent_key_id IS NULL AND ticket_until IS NULL " +
          "AND user_id IN (SELECT id FROM users WHERE removed_at IS NULL)",
      )
      .bind(newHash, prefix, id, oldHash),
    // Right after the rotation it guards (changes() is the rotation's).
    ...logSelect(
      ctx,
      `SELECT 'key.rotate', 'key', k.id, NULL, COALESCE(k.label, k.prefix), json_object('user', u.name, 'kept', ${revokeChildren ? "0" : open}, ` +
        `'revoked', ${revokeChildren ? open : "0"}) FROM keys k JOIN users u ON u.id = k.user_id WHERE k.id = ? AND changes() = 1`,
      [id],
    ),
    // A sign-in the old secret started (an OAuth code made with this key) stops with it, on every rotation, once it happened.
    ctx.db
      .prepare("DELETE FROM oauth_codes WHERE parent_key_id = ? AND EXISTS (SELECT 1 FROM keys WHERE id = ? AND hash = ?)")
      .bind(id, id, newHash),
  ];
  // The children are counted before the statement that revokes them.
  const countAt = statements.length;
  statements.push(
    ctx.db
      .prepare("SELECT COUNT(*) AS n FROM keys WHERE parent_key_id = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM keys WHERE id = ? AND hash = ?)")
      .bind(id, id, newHash),
  );
  // Only with revokeChildren, and only once the rotation happened.
  if (revokeChildren) {
    statements.push(
      ctx.db
        .prepare("UPDATE keys SET revoked_at = ? WHERE parent_key_id = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM keys WHERE id = ? AND hash = ?)")
        .bind(ctx.now().toISOString(), id, id, newHash),
    );
  }
  const results = await ctx.db.batch(statements);
  const rotated = results[0]!;
  const counted = results[countAt]!;
  if (rotated.meta.changes === 0) {
    throw new FemtoError("conflict", `Key "${id}" changed while this ran`, {
      hint: "It was rotated or revoked meanwhile. If you did not do that, ask a manager or admin to revoke it.",
    });
  }
  const n = (counted.results[0] as { n: number }).n;
  return {
    key, info: await readKeyInfo(ctx, id),
    children: revokeChildren ? { kept: 0, revoked: n } : { kept: n, revoked: 0 },
  };
}

/**
 * A child key of the calling root key, for an app or a script the caller runs (the answer holds its key once). It belongs to the
 * same user and is tied to the parent (`parent_key_id`, no OAuth client): it shares the parent's write limits (counted at the
 * root), ends no later than the parent (left out, the parent's expiry is copied), and is held to the parent's live where rule and,
 * when it has one, its own, which must lie within the parent's. `roles` (left out or null: none) is a table of its own, of reader,
 * contributor, editor and visitor, never wider than the caller's (expanded over the restricted collections); every request meets
 * it with the user's table, so a later narrowing of the user narrows the child too. `label` is required (it names the app in the activity log). Every
 * check comes before anything is written; the INSERT is guarded by the parent still being an open root key of a user who is not
 * a reader or submitter. Own-key operations skip requireManager and requireUnrestrictedKey: a child cannot widen anything.
 */
export async function createChildKey(
  ctx: Ctx, body: { label?: unknown; expiresAt?: unknown; where?: unknown; limits?: unknown; roles?: unknown },
): Promise<{ key: string; info: KeyInfo }> {
  requireChildKeyMaker(ctx);
  if (body.limits !== undefined) {
    throw new FemtoError("bad_request", "A child key shares its parent's write limits", {
      hint: "Leave limits out: the child's writes count against your key's limits. For limits of its own, ask a manager or admin for a separate key.",
    });
  }
  const label = checkedKeyLabel(body.label);
  if (label === null) {
    throw invalid([{ path: "label", message: "label is required: name the app that will use the key", expected: "string", received: body.label }]);
  }
  const expiresAt = checkedExpiry(body.expiresAt, ctx.now());
  const parentExpiry = ctx.key.expiresAt ?? null;
  if (expiresAt !== null && parentExpiry !== null && Date.parse(expiresAt) > Date.parse(parentExpiry)) {
    throw new FemtoError("forbidden", "A child key cannot outlive its parent", {
      hint: `Give an expiry on or before ${parentExpiry}, or leave it out to copy your key's.`,
    });
  }
  // Left out or null: no own rule (the parent's still applies); given: no wider than the parent's.
  const where = body.where === undefined ? null : parseWhere(body.where);
  if (where !== null) assertWithinCaller(ctx, where);
  const roles = childRoles(ctx, body.roles);

  const parentHash = ctx.key.hash;
  if (!parentHash) throw authRequired();
  const key = generateKey();
  const id = newId("k");
  const createdAt = ctx.now().toISOString();
  const prefix = key.slice(0, KEY_PREFIX_LENGTH);
  const [inserted] = await ctx.db.batch([
    ctx.db
      .prepare(
        "INSERT INTO keys (id, user_id, hash, prefix, label, created_at, parent_key_id, client_id, expires_at, limits, where_rule, roles) " +
          "SELECT ?, u.id, ?, ?, ?, ?, k.id, NULL, COALESCE(?, k.expires_at), k.limits, ?, ? FROM keys k JOIN users u ON u.id = k.user_id " +
          // The parent's secret is the one the caller sent: a rotation that landed meanwhile (its old secret is a leaked one) inserts nothing.
          "WHERE k.id = ? AND k.hash = ? AND k.parent_key_id IS NULL AND k.revoked_at IS NULL AND k.ticket_until IS NULL AND u.removed_at IS NULL " +
          `AND ${staffSql("u")} AND (k.expires_at IS NULL OR k.expires_at > ?)`,
      )
      .bind(
        id, await hashKey(key), prefix, label, createdAt, expiresAt, where && JSON.stringify(where), roles && rolesJson(roles),
        ctx.key.id, parentHash, createdAt,
      ),
    // Right after the insert it guards; the rule and the table are in the detail only when the child has them.
    ...logSelect(
      ctx,
      `SELECT 'key.create', 'key', ?, NULL, ?, json_object('user', u.name, 'parent', ?${where ? ", 'where', json(?)" : ""}${roles ? ", 'roles', json(?)" : ""}) ` +
        "FROM users u WHERE u.id = ? AND changes() = 1",
      [id, label, ctx.key.id, ...(where ? [JSON.stringify(where)] : []), ...(roles ? [rolesJson(roles)] : []), ctx.user.id],
    ),
  ]);
  if (inserted!.meta.changes === 0) {
    throw keyChanged(ctx.key.id);
  }
  return { key, info: await readKeyInfo(ctx, id) };
}

/**
 * A child key's own table: none when left out or null; else a valid child table (checkedKeyRoles) no wider than the caller's
 * effective table, where both are expanded over the restricted collections (the comparison delegated invites use).
 */
function childRoles(ctx: Ctx & { user: { roles: RoleTable; restricted: readonly string[] } }, input: unknown): RoleTable | null {
  if (input === undefined || input === null) return null;
  const table = checkedKeyRoles(input);
  const wider = widerKeys(expandTable(table, ctx.user.restricted), ctx.user.roles);
  if (wider.length === 0) return table;
  throw new FemtoError("forbidden", "A child key gets no more than you have", {
    hint: `Wider than yours in: ${widerList(wider)}. Give a lower role there, or leave roles out for your own rights.`,
  });
}

/** A label from an app we do not control: made valid (control characters out, cut to the limit) or dropped; never throws. */
function childLabel(label: string): string | null {
  const cleaned = label.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, KEY_LABEL_MAX).replace(/[\ud800-\udbff]$/, "");
  const checked = checkKeyLabel(cleaned);
  return checked.ok ? checked.label : null;
}

/**
 * A new key for the parent's user, tied to the parent (`parent_key_id`) and an OAuth client. No role check: the caller
 * has already authenticated the parent. Earlier active keys of the same parent and client are revoked in the same batch.
 * The child has the parent's expiry and limits (its writes count against the parent's). Null when the parent is no longer
 * active (revoked, expired, or its user removed) or is itself a child: there is only one level.
 */
export async function issueChildKey(
  ctx: Ctx, args: { parentKeyId: string; clientId: string; label: string },
): Promise<{ key: string; info: KeyInfo } | null> {
  const key = generateKey();
  const id = newId("k");
  const createdAt = ctx.now().toISOString();
  const prefix = key.slice(0, KEY_PREFIX_LENGTH);
  const label = childLabel(args.label);
  const [inserted] = await ctx.db.batch([
    ctx.db
      .prepare(
        "INSERT INTO keys (id, user_id, hash, prefix, label, created_at, parent_key_id, client_id, expires_at, limits) " +
          "SELECT ?, u.id, ?, ?, ?, ?, k.id, ?, k.expires_at, k.limits FROM keys k JOIN users u ON u.id = k.user_id " +
          "WHERE k.id = ? AND k.parent_key_id IS NULL AND k.revoked_at IS NULL AND k.ticket_until IS NULL AND u.removed_at IS NULL " +
          "AND (k.expires_at IS NULL OR k.expires_at > ?)",
      )
      .bind(id, await hashKey(key), prefix, label, createdAt, args.clientId, args.parentKeyId, createdAt),
    // The approval is logged as the parent key's user and key (the caller ctx is public), right after the insert it
    // guards; `client` is the cleaned name the key's label holds (null when unusable: the app chose it), and `replaced`
    // counts the earlier keys the next statement revokes.
    ...logAsKey(
      ctx, createdAt,
      `'key.connect', 'key', ?, NULL, substr(?, 1, ${LABEL_MAX}), json_object('user', u.name, 'client', substr(?, 1, ${LABEL_MAX}), ` +
        "'replaced', (SELECT COUNT(*) FROM keys o WHERE o.parent_key_id = k.id AND o.client_id = ? AND o.id != ? AND o.revoked_at IS NULL))",
      "k.id = ? AND changes() = 1",
      [id, label ?? prefix, label, args.clientId, id, args.parentKeyId],
    ),
    ctx.db
      .prepare(
        "UPDATE keys SET revoked_at = ? WHERE parent_key_id = ? AND client_id = ? AND id != ? AND revoked_at IS NULL " +
          "AND EXISTS (SELECT 1 FROM keys WHERE id = ?)",
      )
      .bind(createdAt, args.parentKeyId, args.clientId, id, id),
  ]);
  if (inserted!.meta.changes === 0) return null;
  return { key, info: await readKeyInfo(ctx, id) };
}
