import { VERSION } from "../version";
import { INSERT_ACTIVITY, retention } from "./activity";
import { refuseOwnInvitation, requireManager, requireUnrestrictedKey } from "./access";
import type { Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { handoverMessage, isWebsiteUrl } from "./handover";
import { assertKeyPlace, whereOf } from "./key-auth";
import { KEY_PREFIX_LENGTH, checkedExpiry, cliArg, generateKey, hashKey } from "./key-format";
import { assertInvitableRole, checkedKeyLabel, createKey, readKeyInfo, whereForNewKey, type KeyInfo } from "./keys";
import { parseLimits } from "./limits";
import { mcpRefusal, type UserRole } from "./roles";
import { addUser, assertGrantable, assertInReach, checkedCollections, checkedName, checkedRole, findUser, type UserInfo } from "./users";

const withArticle = (role: UserRole) => `${/^[aeiou]/.test(role) ? "an" : "a"} ${role}`;

function checkedWebsite(website: unknown): string {
  if (typeof website === "string" && isWebsiteUrl(website)) return website;
  throw new FemtoError("bad_request", "website must be an absolute http:// or https:// URL", {
    hint: "Pass the public website's address, such as https://example.com, or leave website out.",
  });
}

/**
 * Gives a person access and returns the note to send them: the same text as the CLI's `keys create --invite`. It holds a
 * one-time invitation (a ticket, not a key) that the person exchanges once for their own key. A new name
 * creates the user (role defaults to editor), a removed user's name restores them, and an active user gets another invitation
 * (their role never changes here). Every check runs before anything is written, in this order: the requested role is one
 * the caller may give, the user is in the caller's reach, no reader (readers cannot use MCP), no role change for an active
 * user, the website, the expiry, limits and where. Then addUser (new or removed user) and createKey, which check again in their writes.
 * `collections` limits a new or restored user to those collections; an active user's scope never changes here either
 * (update_user does). `expiresAt`, `limits` and `where` go to the new key (where: never wider than the caller's rule,
 * which a new key copies when where is left out).
 * No local-site warning: the CMS line shows a local URL.
 */
export async function inviteUser(
  ctx: Ctx,
  input: {
    user: unknown; role?: unknown; label?: unknown; website?: unknown; replace?: unknown; collections?: unknown; expiresAt?: unknown; limits?: unknown;
    where?: unknown;
  },
): Promise<{ user: UserInfo; keyId: string; invitation: string }> {
  requireManager(ctx);
  requireUnrestrictedKey(ctx); // before addUser writes anything
  const ref = typeof input?.user === "string" ? input.user.trim() : "";
  if (ref === "") {
    throw invalid([{ path: "user", message: "user must be a user's name or id", expected: "string", received: input?.user }]);
  }
  const requested = input.role === undefined ? undefined : checkedRole(input.role);
  if (input.replace !== undefined && typeof input.replace !== "boolean") {
    throw invalid([{ path: "replace", message: "replace must be true or false", expected: "boolean", received: input.replace }]);
  }
  const label = checkedKeyLabel(input.label);
  const collections = input.collections === undefined ? undefined : checkedCollections(input.collections);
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
  const role = requested ?? active?.role ?? "editor";
  assertInvitableRole(name, role);
  if (active && role !== active.role) {
    throw new FemtoError("conflict", `User "${active.name}" is already ${withArticle(active.role)}`, {
      hint: `Re-inviting never changes a role: change it with update_user (CLI: femtocms users set-role ${cliArg(active.name)} ${role}).`,
    });
  }
  if (active && collections !== undefined && JSON.stringify(collections) !== JSON.stringify(active.collections)) {
    throw new FemtoError("conflict", `User "${active.name}" is already limited to ${active.collections?.join(", ") ?? "no collections (the whole site)"}`, {
      hint: `Re-inviting never changes a scope: change it with update_user (CLI: femtocms users set-collections ${cliArg(active.name)} <a,b> or --all).`,
    });
  }
  const website = input.website === undefined ? undefined : checkedWebsite(input.website);

  const user = active ?? (await addUser(ctx, { name, role, collections })).user;
  const { invitation: ticket, info } = await createKey(ctx, user.id, {
    invitation: true, label, replace: input.replace === true, expiresAt: input.expiresAt, limits: input.limits, where: input.where,
  });
  const invitation = handoverMessage({
    siteName: ctx.siteName, url: ctx.origin, invitation: ticket, until: info.invitation!.until!, userName: user.name, role, version: VERSION, website,
  });
  return { user, keyId: info.id, invitation };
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
  const mcpRefused = opts?.mcp ? mcpRefusal(row.role) : null;
  if (mcpRefused !== null) throw new FemtoError("forbidden", mcpRefused);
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
  return { key, info: await readKeyInfo(ctx, row.id) };
}
