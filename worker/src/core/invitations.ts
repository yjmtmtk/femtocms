import { VERSION } from "../version";
import { logAsKey } from "./activity";
import { isDelegate, refuseOwnInvitation, requirePeopleCaller, requireUnrestrictedKey } from "./access";
import type { Ctx } from "./context";
import { FemtoError, assertOptionalBoolean, invalid } from "./errors";
import { handoverMessage, isWebsiteUrl } from "./handover";
import { assertKeyPlace, whereOf } from "./key-auth";
import { KEY_PREFIX_LENGTH, checkedExpiry, cliArg, generateKey, hashKey } from "./key-format";
import { assertInvitable, checkedKeyLabel, createKey, keyChanged, readKeyInfo, whereForNewKey, type KeyInfo } from "./keys";
import { parseLimits } from "./limits";
import { shownRoles } from "./role-table";
import { checkedRoles, describeRoles, mcpRefusal, rolesJson, topRole, type RoleTable } from "./roles";
import { addUser, assertGrantable, assertInReach, assertReinvitable, checkedName, findUser, type UserInfo } from "./users";

function checkedWebsite(website: unknown): string {
  if (typeof website === "string" && isWebsiteUrl(website)) return website;
  throw new FemtoError("bad_request", "website must be an absolute http:// or https:// URL", {
    hint: "Pass the public website's address, such as https://example.com, or leave website out.",
  });
}

/**
 * Gives a person access and returns the note to send them: the same text as the CLI's `keys create --invite`. It holds a
 * one-time invitation (a ticket, not a key) that the person exchanges once for their own key. A new name
 * creates the user (roles default to `{ "*": "editor" }`), a removed user's name restores them (with their stored table when
 * roles is left out: never widened by default), and an active user gets another invitation (their roles never change here).
 * Every check runs before anything is written, in this order: the requested table is one the caller may give, the user is in
 * the caller's reach, a delegate gives roles for a new user, the table (given or restored) is one the caller may give, no
 * submitter (a submitter gets a key), no table change for an active user, a delegate's active invitee is not wider than
 * the delegate, the website, the expiry, limits and where. Then addUser (new or removed user) and
 * createKey, which check again in their writes. `expiresAt`, `limits` and `where` go to the new key (where: never wider than
 * the caller's rule, which a new key copies when where is left out).
 * No local-site warning: the CMS line shows a local URL.
 */
export async function inviteUser(
  ctx: Ctx,
  input: {
    user: unknown; roles?: unknown; label?: unknown; website?: unknown; replace?: unknown; expiresAt?: unknown; limits?: unknown; where?: unknown;
  },
): Promise<{ user: UserInfo; keyId: string; invitation: string }> {
  requirePeopleCaller(ctx);
  requireUnrestrictedKey(ctx); // before addUser writes anything
  const ref = typeof input?.user === "string" ? input.user.trim() : "";
  if (ref === "") {
    throw invalid([{ path: "user", message: "user must be a user's name or id", expected: "string", received: input?.user }]);
  }
  const requested = input.roles === undefined ? undefined : checkedRoles(input.roles);
  assertOptionalBoolean(input.replace, "replace");
  const label = checkedKeyLabel(input.label);
  // Checked here too, so a refusal comes before addUser writes a user (createKey checks them again).
  checkedExpiry(input.expiresAt, ctx.now());
  parseLimits(input.limits);
  whereForNewKey(ctx, input.where);

  if (requested !== undefined) assertGrantable(ctx, requested);
  const existing = await findUser(ctx, ref);
  if (existing) assertInReach(ctx, existing);
  if (existing) refuseOwnInvitation(ctx, existing.id);
  const active = existing && existing.removedAt === null ? existing : null;
  const name = existing ? existing.name : checkedName(ref);
  // No default is safe for a delegate: the refusal names their own table.
  if (requested === undefined && !existing && isDelegate(ctx)) {
    throw invalid([{ path: "roles", message: `roles is required: give the new user's roles, within yours (${describeRoles(shownRoles(ctx.user!))})` }]);
  }
  const roles: RoleTable = requested ?? existing?.roles ?? { "*": "editor" };
  // A removed user restored with their stored table: checked like a given one.
  if (requested === undefined && existing && !active) assertGrantable(ctx, roles);
  assertInvitable(name, roles);
  if (active && rolesJson(roles) !== rolesJson(active.roles)) {
    throw new FemtoError("conflict", `User "${active.name}" already has other roles`, {
      hint: `Re-inviting never changes roles: change them with update_user (CLI: femtocms users update ${cliArg(active.name)} --roles <table>).`,
    });
  }
  if (active) assertReinvitable(ctx, active);
  const website = input.website === undefined ? undefined : checkedWebsite(input.website);

  const user = active ?? (await addUser(ctx, { name, roles })).user;
  const { invitation: ticket, info } = await createKey(ctx, user.id, {
    invitation: true, label, replace: input.replace === true, expiresAt: input.expiresAt, limits: input.limits, where: input.where,
  });
  const invitation = handoverMessage({
    siteName: ctx.siteName, url: ctx.origin, invitation: ticket, until: info.invitation!.until!, userName: user.name, roles: user.roles, version: VERSION, website,
  });
  return { user, keyId: info.id, invitation };
}

interface TicketRow {
  id: string; ticket_until: string | null; revoked_at: string | null; where_rule: string | null; refused_at: string | null;
  roles: string; removed_at: string | null;
}

const TICKET_SELECT =
  "SELECT k.id, k.ticket_until, k.revoked_at, k.where_rule, k.refused_at, u.roles, u.removed_at " +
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
    await ctx.db.batch(logAsKey(
      ctx, now, "'key.reuse', 'key', k.id, NULL, COALESCE(k.label, k.prefix), json_object('user', u.name)",
      "k.id = ? AND NOT EXISTS (SELECT 1 FROM activity WHERE action = 'key.reuse' AND target_type = 'key' AND target_id = ? AND at > ?)",
      [row.id, row.id, new Date(ctx.now().getTime() - REUSE_INTERVAL_MS).toISOString()],
    ));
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
 * it); with `opts.mcp` (the sign-in page) the user is not a reader or submitter (a read or submit key cannot use MCP). Then one guarded UPDATE swaps the hash and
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
  const role = topRole(JSON.parse(row.roles) as RoleTable);
  const mcpRefused = opts?.mcp ? mcpRefusal(role) : null;
  if (mcpRefused !== null) {
    // A reader's ticket is good for the terminal and the HTTP API, and is not burned here.
    throw new FemtoError("forbidden", mcpRefused, role === "reader"
      ? { hint: `Exchange it in a terminal (npx femtocms login --url ${ctx.origin} --key <invitation>) or with POST /api/keys/redeem.` }
      : undefined);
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
    ...logAsKey(ctx, now, "'key.redeem', 'key', k.id, NULL, COALESCE(k.label, k.prefix), json_object('user', u.name)", "k.id = ? AND changes() = 1", [row.id]),
  ]);
  if (res!.meta.changes === 0) {
    // A concurrent exchange, revoke or removal won: answer as that came first (a second use is 409 and its record).
    await assertTicketPending(ctx, await ctx.db.prepare(TICKET_SELECT).bind(ticketHash).first<TicketRow>());
    throw keyChanged(row.id);
  }
  return { key, info: await readKeyInfo(ctx, row.id) };
}
