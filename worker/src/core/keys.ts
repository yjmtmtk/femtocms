import { INSERT_ACTIVITY, LABEL_MAX, logSelect, retention } from "./activity";
import { isChildKey, requireManager, type CallerKey, type CallerUser, type Ctx } from "./context";
import { FemtoError, assertKnownKeys, invalid } from "./errors";
import { newId } from "./ids";
import {
  INVITATION_DAYS, KEY_LABEL_MAX, KEY_PREFIX_LENGTH, KEY_RE, TICKET_RE, checkKeyLabel, checkedExpiry, cliArg, generateKey, generateTicket, hashKey,
  noSuchUserHint,
} from "./key-format";
import { SUBMITTER_DEFAULT_LIMITS, formatLimit, parseLimits, windowOf, type KeyLimit } from "./limits";
import { OWNER_ID, canManagePeople, type UserRole } from "./roles";
import { assertInReach, findUser, inReachSql, userNotFound, type UserInfo } from "./users";
import { allows, parseWhere, whereKinds, within, type From, type WhereRule } from "./where";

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
}

interface KeyRow {
  id: string; user_id: string; user_name: string; user_role: UserRole; prefix: string; label: string | null;
  created_at: string; last_used_at: string | null; revoked_at: string | null;
  parent_key_id: string | null; client_id: string | null; expires_at: string | null; limits: string | null; counts: string;
  where_rule: string | null; refused_at: string | null; ticketed: number; ticket_until: string | null;
}

// `counts` holds the counter rows of the key's root key (its own id, or its parent's), so a list reads them in the same query.
const SELECT =
  "SELECT k.id, k.user_id, u.name AS user_name, u.role AS user_role, k.prefix, k.label, k.created_at, k.last_used_at, k.revoked_at, k.parent_key_id, k.client_id, " +
  "k.expires_at, k.limits, (SELECT json_group_array(json_object('per', c.per, 'start', c.window_start, 'count', c.count)) FROM key_counts c " +
  "WHERE c.key_id = COALESCE(k.parent_key_id, k.id)) AS counts, " +
  "k.where_rule, k.refused_at, k.ticket_hash IS NOT NULL AS ticketed, k.ticket_until " +
  "FROM keys k JOIN users u ON u.id = k.user_id";

/** A stored `where_rule` (JSON written by femtocms, already checked), or null for none. */
const whereOf = (stored: string | null): WhereRule | null => (stored === null ? null : (JSON.parse(stored) as WhereRule));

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
  };
};

/** Only the owner creates, changes or revokes the owner's keys, so another admin can never lock the owner out. */
function assertOwnerKeyAccess(ctx: Ctx, userId: string): void {
  if (userId !== OWNER_ID || ctx.user?.id === OWNER_ID) return;
  throw new FemtoError("forbidden", "Only the owner can create, change or revoke the owner's keys", {
    hint: "Ask the owner to do it. An owner who lost their key gets a new one by running femtocms deploy again.",
  });
}

const noSuchUser = (ref: string, removed: UserInfo | null) =>
  new FemtoError("not_found", `User "${ref}" not found`, { hint: noSuchUserHint(ref, removed ? removed.name : null) });

/** The limits of a new key: the given ones, else a submitter's defaults; none for the owner, whose keys cannot have any. */
function limitsForNewKey(given: KeyLimit[] | null, user: { id: string; role: UserRole }): KeyLimit[] | null {
  if (user.id === OWNER_ID) {
    if (given) {
      throw new FemtoError("bad_request", "The owner's keys cannot have write limits", {
        hint: "Limits are for keys that others hold. Make a user for that key (users add) and give it the limits.",
      });
    }
    return null;
  }
  return given ?? (user.role === "submitter" ? SUBMITTER_DEFAULT_LIMITS : null);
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
 * A key with write limits or an expiry cannot create or change keys (create, invite, import and a where-rule update): it could otherwise mint one without them, and a new key has
 * counters of its own, so comparing limits would not be enough. (OAuth children are not created here: they copy their
 * parent's expiry and share its counters.) Checked before anything is written.
 */
export function requireUnrestrictedKey(ctx: Ctx): void {
  if (!ctx.key?.limits && !ctx.key?.expiresAt) return;
  throw new FemtoError("forbidden", "This key cannot create or change keys", {
    hint: "Keys with write limits or an expiry cannot create or change keys; use a key without them.",
  });
}

/**
 * The caller may manage its own keys (rotate, own child keys, own list, own revoke): a key caller, not a submitter, with a
 * root key. Run first by each of them. They skip requireManager and requireUnrestrictedKey: a key with limits or an expiry
 * may rotate and make child keys, since neither can widen anything.
 */
export function requireOwnKeyCaller(ctx: Ctx): asserts ctx is Ctx & { key: CallerKey; user: CallerUser } {
  if (!ctx.key || !ctx.user) {
    throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
  }
  if (ctx.role === "submitter") {
    throw new FemtoError("forbidden", "A form key cannot manage keys", {
      hint: "A submitter key is public. A manager or admin replaces it: femtocms keys create <user> --replace.",
    });
  }
  if (isChildKey(ctx)) throw childCannotManageKeys();
}

/** A child key manages no keys, its own or anyone else's; it may still invite people (a people action). */
const childCannotManageKeys = () =>
  new FemtoError("forbidden", "A child key cannot manage keys", {
    hint:
      "Use your own key, not an app's: manage keys from a terminal (femtocms keys) or with your own key over the HTTP API; a child key may still invite people. An app connected through an MCP sign-in page holds a child key.",
  });

/**
 * A child key never invites its own user: the invitation would become a root key of that user in the app's hands (and with
 * `replace` revoke the person's own keys). Its root key may.
 */
export function refuseOwnInvitation(ctx: Ctx, userId: string): void {
  if (isChildKey(ctx) && userId === ctx.user?.id) throw childCannotManageKeys();
}

/**
 * The caller may manage other people's keys (list them, revoke one, change a rule, make one that is not an invitation): a
 * manager or admin (requireManager first, so other roles hear that) with a root key. A child key never does, a manager's
 * too, on every channel; an invitation is a people action and createKey lets a child key make one.
 */
export function requireKeyManager(ctx: Ctx): void {
  requireManager(ctx);
  if (isChildKey(ctx)) throw childCannotManageKeys();
}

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

/** Refuses a rule wider than either of the caller's rules (`null`, anywhere, from a caller with a rule too). */
function assertWithinCaller(ctx: Ctx, rule: WhereRule | null): void {
  if (within(rule, ctx.key?.where ?? null) && within(rule, ctx.key?.ownWhere ?? null)) return;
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

/** What an invitation can be made for: a person who can use MCP. A reader or a submitter has no handover message. */
export function assertInvitableRole(name: string, role: UserRole): asserts role is Exclude<UserRole, "reader" | "submitter"> {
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
  if (invitation === undefined || typeof invitation === "boolean") return invitation === true;
  throw invalid([{ path: "invitation", message: "invitation must be true or false", expected: "boolean", received: invitation }]);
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
 * contributors; a child key makes only invitations (requireKeyManager).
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
  requireManager(ctx);
  // A child key makes invitations only (a people action, as invite_user): never another key. Before the limits check, as on PATCH.
  if (opts?.invitation !== true) requireKeyManager(ctx);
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
    assertInvitableRole(user.name, user.role);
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
  // chosen: a role change to or from submitter that landed meanwhile would otherwise leave a key without a submitter's
  // default limits, or a non-submitter's key (one that reads drafts) where a submitter's was meant.
  const insert = ctx.db
    .prepare(
      `INSERT INTO keys (id, user_id, hash, prefix, label, created_at, expires_at, limits, where_rule${invitation ? ", ticket_hash, ticket_until" : ""}) ` +
        `SELECT ?, id, ?, ?, ?, ?, ?, ?, ?${invitation ? ", ?, ?" : ""} FROM users ` +
        `WHERE id = ? AND removed_at IS NULL${inReachSql(ctx)} AND (role = 'submitter') = ?` +
        // An expiring owner key only while another key of the owner has no expiry (the revoke guard keeps that one).
        (expiresAt !== null && user.id === OWNER_ID ? OPEN_OWNER_KEY_SQL : ""),
    )
    .bind(
      id, secretHash, prefix, label, createdAt, expiresAt, limits && JSON.stringify(limits), where && JSON.stringify(where),
      ...(invitation ? [secretHash, ticketUntil] : []),
      user.id, user.role === "submitter" ? 1 : 0,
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
    // Removed meanwhile, or its role changed out of a manager's reach, or to or from submitter.
    const now = await findUser(ctx, user.id);
    if (now && now.removedAt === null) {
      assertInReach(ctx, now);
      if ((now.role === "submitter") !== (user.role === "submitter")) {
        throw new FemtoError("conflict", `User "${now.name}" changed while this ran`, { hint: "Try again." });
      }
      if (user.id === OWNER_ID && expiresAt !== null) throw ownerNeedsOpenKey("Create a key without an expiry first.");
    }
    throw noSuchUser(userRef, now);
  }
  const info: KeyInfo = {
    id, user: { id: user.id, name: user.name }, prefix, label, createdAt, lastUsedAt: null, revokedAt: null, parentKeyId: null, clientId: null,
    expiresAt, expired: false, limits: limits && limits.map(formatLimit), usage: limits && limits.map((l) => ({ limit: formatLimit(l), count: 0 })),
    where, refusedAt: null, invitation: invitation ? { until: ticketUntil, used: false } : null,
  };
  return invitation ? { invitation: secret, info } : { key: secret, info };
}

/**
 * Newest first, revoked keys included; only the keys of `userRef` when given. Never exposes the hash. A manager sees
 * only the keys of managers, editors and contributors (OAuth children included); a child key lists none (requireKeyManager).
 * Anyone else lists their own keys (listOwnKeys); a `userRef` that is not the caller (an unknown one too, so names are not revealed) is refused.
 */
export async function listKeys(ctx: Ctx, userRef?: string): Promise<KeyInfo[]> {
  if (!canManagePeople(ctx.role)) {
    requireOwnKeyCaller(ctx);
    if (userRef !== undefined && (await findUser(ctx, userRef))?.id !== ctx.user.id) {
      throw new FemtoError("forbidden", "You can list only your own keys", {
        hint: "Leave the user out: keys list shows your own keys. A manager or admin lists other people's.",
      });
    }
    return listOwnKeys(ctx);
  }
  requireKeyManager(ctx);
  const where = `WHERE 1 = 1${inReachSql(ctx, "u")}`;
  let stmt = ctx.db.prepare(`${SELECT} ${where} ORDER BY k.created_at DESC, k.rowid DESC`);
  if (userRef !== undefined) {
    const user = await findUser(ctx, userRef);
    if (!user) throw userNotFound(userRef);
    assertInReach(ctx, user);
    stmt = ctx.db.prepare(`${SELECT} ${where} AND k.user_id = ? ORDER BY k.created_at DESC, k.rowid DESC`).bind(user.id);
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

const keyNotFound = (id: string) => new FemtoError("not_found", `Key "${id}" not found`, { hint: "List the keys with keys list (GET /api/keys); MCP list_keys shows only your own." });

/** The checks of a rule change that read the key: found, in reach, the owner's only by the owner, a root key (an own child key's rule is set when it is made), not revoked. */
function assertRuleChangeable(ctx: Ctx, id: string, row: KeyRow | null): asserts row is KeyRow {
  if (!row) throw keyNotFound(id);
  assertInReach(ctx, { id: row.user_id, role: row.user_role });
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

  const [res] = await ctx.db.batch([
    ctx.db
      .prepare(
        "UPDATE keys SET where_rule = ? WHERE id = ? AND revoked_at IS NULL AND parent_key_id IS NULL " +
          `AND user_id IN (SELECT id FROM users WHERE 1 = 1${inReachSql(ctx)})`,
      )
      .bind(rule && JSON.stringify(rule), id),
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
    throw new FemtoError("conflict", `Key "${id}" changed while this ran`, { hint: "Try again." });
  }
  return toInfo(after!, ctx.now());
}

/**
 * Idempotent. Only the owner may revoke the owner's keys. The owner's last active key with no expiry is protected by a
 * conditional UPDATE (the key's own children do not count as another key, they die with it, and keys with an expiry do
 * not count: they run out), so concurrent revokes can't both win.
 * Revoking a key also revokes its active children, in the same batch. A manager revokes only keys of managers, editors
 * and contributors; the UPDATE carries that condition, so a concurrent promotion wins. A child key revokes none
 * (requireKeyManager). Anyone else revokes their own keys only (revokeOwnKey).
 */
export async function revokeKey(ctx: Ctx, id: string): Promise<KeyInfo> {
  if (!canManagePeople(ctx.role)) return revokeOwnKey(ctx, id);
  requireKeyManager(ctx);
  const existing = await fetchKey(ctx, id);
  if (!existing) throw keyNotFound(id);
  assertInReach(ctx, { id: existing.user_id, role: existing.user_role });
  assertOwnerKeyAccess(ctx, existing.user_id);
  if (existing.revoked_at) return toInfo(existing, ctx.now());
  return revokeRow(ctx, id, {
    sql: `AND user_id IN (SELECT id FROM users WHERE 1 = 1${inReachSql(ctx)})`,
    binds: [],
    refused: (after) => assertInReach(ctx, { id: after.user_id, role: after.user_role }), // promoted out of a manager's reach meanwhile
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
  ctx: Ctx, id: string, scope: { sql: string; binds: unknown[]; refused: (after: KeyRow) => void },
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
    scope.refused(after);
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
  if (revokeChildren !== undefined && typeof revokeChildren !== "boolean") {
    throw invalid([{ path: "revokeChildren", message: "revokeChildren must be true or false", expected: "boolean", received: revokeChildren }]);
  }
  const oldHash = ctx.key.hash;
  if (!oldHash) throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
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
    key, info: toInfo((await fetchKey(ctx, id))!, ctx.now()),
    children: revokeChildren ? { kept: 0, revoked: n } : { kept: n, revoked: 0 },
  };
}

/** The caller may make child keys: an own-key caller (requireOwnKeyCaller), and not a reader. Run first by createChildKey and its route. */
export function requireChildKeyMaker(ctx: Ctx): asserts ctx is Ctx & { key: CallerKey; user: CallerUser } {
  requireOwnKeyCaller(ctx);
  if (ctx.role === "reader") {
    throw new FemtoError("forbidden", "A reader cannot make child keys", {
      hint: "A reader key is for one server; a manager or admin makes another key for a second one.",
    });
  }
}

/**
 * A child key of the calling root key, for an app or a script the caller runs (the answer holds its key once). It belongs to the
 * same user and is tied to the parent (`parent_key_id`, no OAuth client): it shares the parent's write limits (counted at the
 * root), ends no later than the parent (left out, the parent's expiry is copied), and is held to the parent's live where rule and,
 * when it has one, its own, which must lie within the parent's. `label` is required (it names the app in the activity log). Every
 * check comes before anything is written; the INSERT is guarded by the parent still being an open root key of a user who is not
 * a reader or submitter. Own-key operations skip requireManager and requireUnrestrictedKey: a child cannot widen anything.
 */
export async function createChildKey(
  ctx: Ctx, body: { label?: unknown; expiresAt?: unknown; where?: unknown; limits?: unknown },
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

  const parentHash = ctx.key.hash;
  if (!parentHash) throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
  const key = generateKey();
  const id = newId("k");
  const createdAt = ctx.now().toISOString();
  const prefix = key.slice(0, KEY_PREFIX_LENGTH);
  const [inserted] = await ctx.db.batch([
    ctx.db
      .prepare(
        "INSERT INTO keys (id, user_id, hash, prefix, label, created_at, parent_key_id, client_id, expires_at, limits, where_rule) " +
          "SELECT ?, u.id, ?, ?, ?, ?, k.id, NULL, COALESCE(?, k.expires_at), k.limits, ? FROM keys k JOIN users u ON u.id = k.user_id " +
          // The parent's secret is the one the caller sent: a rotation that landed meanwhile (its old secret is a leaked one) inserts nothing.
          "WHERE k.id = ? AND k.hash = ? AND k.parent_key_id IS NULL AND k.revoked_at IS NULL AND k.ticket_until IS NULL AND u.removed_at IS NULL " +
          "AND u.role NOT IN ('reader', 'submitter') AND (k.expires_at IS NULL OR k.expires_at > ?)",
      )
      .bind(id, await hashKey(key), prefix, label, createdAt, expiresAt, where && JSON.stringify(where), ctx.key.id, parentHash, createdAt),
    // Right after the insert it guards; the rule is in the detail only when the child has one.
    ...logSelect(
      ctx,
      `SELECT 'key.create', 'key', ?, NULL, ?, json_object('user', u.name, 'parent', ?${where ? ", 'where', json(?)" : ""}) FROM users u WHERE u.id = ? AND changes() = 1`,
      [id, label, ctx.key.id, ...(where ? [JSON.stringify(where)] : []), ctx.user.id],
    ),
  ]);
  if (inserted!.meta.changes === 0) {
    throw new FemtoError("conflict", `Key "${ctx.key.id}" changed while this ran`, { hint: "Try again." });
  }
  return { key, info: toInfo((await fetchKey(ctx, id))!, ctx.now()) };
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
    ctx.db
      .prepare(
        `${INSERT_ACTIVITY} SELECT ?, u.id, u.name, k.id, COALESCE(k.label, k.prefix), NULL, 'key.connect', 'key', ?, NULL, substr(?, 1, ${LABEL_MAX}), ` +
          `json_object('user', u.name, 'client', substr(?, 1, ${LABEL_MAX}), 'replaced', (SELECT COUNT(*) FROM keys o ` +
          "WHERE o.parent_key_id = k.id AND o.client_id = ? AND o.id != ? AND o.revoked_at IS NULL)) " +
          "FROM keys k JOIN users u ON u.id = k.user_id WHERE k.id = ? AND changes() = 1",
      )
      .bind(createdAt, id, label ?? prefix, label, args.clientId, id, args.parentKeyId),
    retention(ctx),
    ctx.db
      .prepare(
        "UPDATE keys SET revoked_at = ? WHERE parent_key_id = ? AND client_id = ? AND id != ? AND revoked_at IS NULL " +
          "AND EXISTS (SELECT 1 FROM keys WHERE id = ?)",
      )
      .bind(createdAt, args.parentKeyId, args.clientId, id, id),
  ]);
  if (inserted!.meta.changes === 0) return null;
  return { key, info: toInfo((await fetchKey(ctx, id))!, ctx.now()) };
}

interface TicketRow {
  id: string; ticket_until: string | null; revoked_at: string | null; where_rule: string | null; refused_at: string | null;
  role: UserRole; removed_at: string | null;
}

const TICKET_SELECT =
  "SELECT k.id, k.ticket_until, k.revoked_at, k.where_rule, k.refused_at, u.role, u.removed_at " +
  "FROM keys k JOIN users u ON u.id = k.user_id WHERE k.ticket_hash = ?";

const REUSE_INTERVAL_MS = 3_600_000;

/**
 * Answers an invitation that cannot be exchanged (spec steps 2-4): unknown, revoked or removed user -> `unauthorized`; used ->
 * the reuse record (one awaited batch, at most one `key.reuse` row per key per hour) and `conflict`; expired -> `key_expired`.
 * Returns when the row is a pending, live ticket.
 */
async function assertTicketPending(ctx: Ctx, row: TicketRow | null): Promise<TicketRow> {
  if (!row || row.revoked_at !== null || row.removed_at !== null) {
    throw new FemtoError("unauthorized", "Invalid invitation", {
      hint: "Check that you copied the whole fcmsi_… text. A revoked invitation cannot be used: ask whoever invited you for a new one.",
    });
  }
  const now = ctx.now().toISOString();
  if (row.ticket_until === null) {
    await ctx.db.batch([
      ctx.db
        .prepare(
          `${INSERT_ACTIVITY} SELECT ?, u.id, u.name, k.id, COALESCE(k.label, k.prefix), NULL, 'key.reuse', 'key', k.id, NULL, COALESCE(k.label, k.prefix), ` +
            "json_object('user', u.name) FROM keys k JOIN users u ON u.id = k.user_id WHERE k.id = ? " +
            "AND NOT EXISTS (SELECT 1 FROM activity WHERE action = 'key.reuse' AND target_type = 'key' AND target_id = ? AND at > ?)",
        )
        .bind(now, row.id, row.id, new Date(ctx.now().getTime() - REUSE_INTERVAL_MS).toISOString()),
      retention(ctx),
    ]);
    throw new FemtoError("conflict", "This invitation has already been used", {
      hint: `If you exchanged it yourself, use that key (femtocms login saved it in your profile). If not, someone else did: tell whoever invited you now, so they revoke key ${row.id} and invite you again.`,
    });
  }
  if (row.ticket_until <= now) {
    throw new FemtoError("key_expired", "This invitation has expired", { hint: "Ask whoever invited you for a new one." });
  }
  return row;
}

/**
 * Exchanges an invitation ticket for a key of the same row (the key id never changes). `ctx` is a public context with `from`
 * (without it this is a programming error and throws: the place is never skipped). Checks, in order: the ticket is known, not
 * revoked, its user not removed; unused (a second use is `409` plus at most one `key.reuse` row an hour, and revokes nothing);
 * not expired; the key's where rule allows `ctx.from` (before the ticket is used, so a thief outside the fence cannot burn
 * it); with `opts.mcp` (the sign-in page) the user is not a reader or submitter. Then one guarded UPDATE swaps the hash and
 * prefix and clears `ticket_until`, followed by the `key.redeem` row: of two concurrent exchanges exactly one changes the row,
 * and the other is answered as a second use.
 */
export async function redeemInvitation(
  ctx: Ctx, ticket: string, waitUntil?: (p: Promise<unknown>) => void, opts?: { mcp?: boolean },
): Promise<{ key: string; info: KeyInfo }> {
  if (!ctx.from) throw new Error("redeemInvitation needs ctx.from: the place of the request is always checked");
  const ticketHash = await hashKey(ticket);
  const row = await assertTicketPending(ctx, await ctx.db.prepare(TICKET_SELECT).bind(ticketHash).first<TicketRow>());
  try {
    assertKeyPlace(ctx.db, { keyId: row.id, where: whereOf(row.where_rule), refusedAt: row.refused_at }, ctx.from, waitUntil);
  } catch (err) {
    // The same refusal, said of the invitation: no key exists yet.
    if (err instanceof FemtoError && err.code === "key_where") {
      throw new FemtoError("key_where", "This invitation cannot be used from here", { hint: err.hint });
    }
    throw err;
  }
  if (opts?.mcp && row.role === "reader") {
    throw new FemtoError("forbidden", "A read key cannot use MCP; use a contributor, editor, manager or admin key.");
  }
  if (opts?.mcp && row.role === "submitter") {
    throw new FemtoError("forbidden", "A submitter key cannot use MCP; use a contributor, editor, manager or admin key.");
  }
  const key = generateKey();
  const now = ctx.now().toISOString();
  const [res] = await ctx.db.batch([
    ctx.db
      .prepare(
        "UPDATE keys SET hash = ?, prefix = ?, ticket_until = NULL WHERE ticket_hash = ? AND ticket_until > ? AND revoked_at IS NULL " +
          "AND user_id IN (SELECT id FROM users WHERE removed_at IS NULL)",
      )
      .bind(await hashKey(key), key.slice(0, KEY_PREFIX_LENGTH), ticketHash, now),
    ctx.db
      .prepare(
        `${INSERT_ACTIVITY} SELECT ?, u.id, u.name, k.id, COALESCE(k.label, k.prefix), NULL, 'key.redeem', 'key', k.id, NULL, COALESCE(k.label, k.prefix), ` +
          "json_object('user', u.name) FROM keys k JOIN users u ON u.id = k.user_id WHERE k.id = ? AND changes() = 1",
      )
      .bind(now, row.id),
    retention(ctx),
  ]);
  if (res!.meta.changes === 0) {
    // A concurrent exchange, revoke or removal won: answer as that came first (a second use is 409 and its record).
    await assertTicketPending(ctx, await ctx.db.prepare(TICKET_SELECT).bind(ticketHash).first<TicketRow>());
    throw new FemtoError("conflict", `Key "${row.id}" changed while this ran`, { hint: "Try again." });
  }
  return { key, info: toInfo((await fetchKey(ctx, row.id))!, ctx.now()) };
}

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
  new FemtoError("key_expired", "This API key has expired", { hint: "Ask a manager or admin for a new key." });

/** The answer to a key used from a place its rule does not allow: only the kinds and the caller's own IP and host, never an allowed value. */
const keyWhere = (rule: WhereRule, from: From): FemtoError =>
  new FemtoError("key_where", "This API key cannot be used from here", {
    hint: `Seen from IP ${from.ip ?? "(unknown)"} on host ${from.host}. This key may be used only from some ${whereKinds(rule)}: use it from there, or ask a manager or admin.`,
  });

/** Whether an expiry (ISO text, or null for none) has been reached at `now`. Text that is not a time counts as reached: it fails closed. */
const expiredAt = (expiresAt: string | null, now: Date): boolean => expiresAt !== null && !(Date.parse(expiresAt) > now.getTime());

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
  id: string; name: string; role: UserRole; collections: string | null;
}

/**
 * The unrevoked key with this hash, of a user who is not removed (no row otherwise), with the user's scope and the key's
 * expiry, limits and where rules (`where_rule`: the root's, a child's being its parent's, read at every request; `own_where`: a
 * child's own, null for a root key and for an app key). `root_key_id` is the key's own id, or its parent's. For a caller's batch. A pending invitation (`ticket_until` set) is never found: its hash is its
 * ticket's, which `bearerHash` refuses already, so this is the second guard.
 */
export function keyStatement(db: D1Database, hash: string): D1PreparedStatement {
  return db
    .prepare(
      "SELECT k.id AS key_id, k.parent_key_id, COALESCE(k.parent_key_id, k.id) AS root_key_id, k.last_used_at, k.refused_at, " +
        "COALESCE(k.label, k.prefix) AS connection, k.expires_at, k.limits, " +
        "CASE WHEN k.parent_key_id IS NULL THEN k.where_rule ELSE p.where_rule END AS where_rule, " +
        "CASE WHEN k.parent_key_id IS NULL THEN NULL ELSE k.where_rule END AS own_where, " +
        "u.id, u.name, u.role, u.collections " +
        "FROM keys k JOIN users u ON u.id = k.user_id LEFT JOIN keys p ON p.id = k.parent_key_id " +
        "WHERE k.hash = ? AND k.revoked_at IS NULL AND k.ticket_until IS NULL AND u.removed_at IS NULL",
    )
    .bind(hash);
}

/** The caller behind a usable key (see callerFromKeyRow). */
export interface Caller {
  role: UserRole; user: { id: string; name: string; collections: string[] | null }; keyId: string; rootKeyId: string;
  limits: KeyLimit[] | null; expiresAt: string | null; connection: string; lastUsedAt: string | null;
  /** The rule that applies from the root (a child key's is its parent's), or null for anywhere; not checked yet (assertKeyPlace). */
  where: WhereRule | null;
  /** A child key's own rule, checked together with `where`; null for a root key, an app key and a child without one. */
  ownWhere: WhereRule | null;
  refusedAt: string | null;
}

/**
 * The caller behind a row of `keyStatement`; null when there is no row (the key cannot be used), `key_expired` when its
 * expiry has been reached at `now`. `connection` names the key in the activity log: its label (for a connection key, the
 * OAuth client name `issueChildKey` stored), else its prefix. `rootKeyId` is the key whose limits are counted. The place
 * is checked next, by assertKeyPlace.
 */
export function callerFromKeyRow(row: unknown, now: Date): Caller | null {
  if (!row) return null;
  const r = row as ActiveKeyRow;
  if (expiredAt(r.expires_at, now)) throw keyExpired();
  return {
    role: r.role,
    user: { id: r.id, name: r.name, collections: r.collections === null ? null : (JSON.parse(r.collections) as string[]) },
    keyId: r.key_id, rootKeyId: r.root_key_id, limits: r.limits === null ? null : (JSON.parse(r.limits) as KeyLimit[]),
    expiresAt: r.expires_at, connection: r.connection, lastUsedAt: r.last_used_at,
    where: whereOf(r.where_rule), ownWhere: whereOf(r.own_where), refusedAt: r.refused_at,
  };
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
          db
            .prepare(
              `${INSERT_ACTIVITY} SELECT ?, u.id, u.name, k.id, COALESCE(k.label, k.prefix), NULL, 'key.refuse', 'key', k.id, NULL, ` +
                "COALESCE(k.label, k.prefix), json_object('ip', ?, 'host', ?) FROM keys k JOIN users u ON u.id = k.user_id " +
                "WHERE k.id = ? AND changes() = 1",
            )
            .bind(at, from.ip, from.host, caller.keyId),
          retention({ db, now: () => new Date(now) }),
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
 * `expired` at the time of the call). `lastUsedAt` and `refusedAt` are there for the caller's bookkeeping, `where` (the
 * root's rule, a child key's being its parent's) and `ownWhere` (a child key's own) for assertKeyPlace.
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
        user: { id: row.id, name: row.name, role: row.role },
      }
    : null;
}
