import { VERSION } from "../version";
import { requireManager, type Ctx } from "./context";
import { FemtoError, invalid } from "./errors";
import { handoverMessage, isWebsiteUrl } from "./handover";
import { checkedExpiry, cliArg } from "./key-format";
import { checkedKeyLabel, createKey, requireUnrestrictedKey, whereForNewKey } from "./keys";
import { parseLimits } from "./limits";
import type { UserRole } from "./roles";
import { addUser, assertGrantable, assertInReach, checkedCollections, checkedName, checkedRole, findUser, type UserInfo } from "./users";

const withArticle = (role: UserRole) => `${/^[aeiou]/.test(role) ? "an" : "a"} ${role}`;

function checkedWebsite(website: unknown): string {
  if (typeof website === "string" && isWebsiteUrl(website)) return website;
  throw new FemtoError("bad_request", "website must be an absolute http:// or https:// URL", {
    hint: "Pass the public website's address, such as https://example.com, or leave website out.",
  });
}

/**
 * Gives a person access and returns the note to send them: the same text as the CLI's `keys create --invite`. A new name
 * creates the user (role defaults to editor), a removed user's name restores them, and an active user gets another key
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
  const active = existing && existing.removedAt === null ? existing : null;
  const name = existing ? existing.name : checkedName(ref);
  const role = requested ?? active?.role ?? "editor";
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
  const { key, info } = await createKey(ctx, user.id, {
    label, replace: input.replace === true, expiresAt: input.expiresAt, limits: input.limits, where: input.where,
  });
  const invitation = handoverMessage({ siteName: ctx.siteName, url: ctx.origin, key, userName: user.name, role, version: VERSION, website });
  return { user, keyId: info.id, invitation };
}
