import type { Env } from "../env";
import { guardedDb } from "./d1";
import { FemtoError } from "./errors";
import type { KeyLimit } from "./limits";
import { canManagePeople, type Role, type UserRole } from "./roles";
import type { Collection } from "./types";
import type { From, WhereRule } from "./where";

/**
 * The collections this request has read (see getCollection and listCollections in collections.ts): `all` is what
 * listCollections returned, `byName` each collection by name (null: none live). Any collection write clears it.
 */
export interface CollectionMemo { all: Collection[] | null; byName: Map<string, Collection | null> }

/** The user behind the calling key. */
export interface CallerUser {
  id: string; name: string; role: UserRole;
  /** The collections the user is limited to (editor, contributor, reader, submitter), or null for all of them. */
  collections: readonly string[] | null;
}

/**
 * The calling key, as the activity log names it: its id and its label (a connection key's label is its client name), else
 * its prefix. `rootId` is the key's own id, or its parent's for an OAuth child (limits are counted per root); `limits` are
 * the key's write limits, null for none. `expiresAt` is the key's expiry (it has not been reached, or the key would not have
 * authenticated), null or absent for none. `where` is the rule that applies from the root (a child key's is its parent's), null for
 * none; `ownWhere` is a child key's own rule (null or absent for none): the request has passed both. `hash` is the SHA-256 the request authenticated with (rotation guards its
 * UPDATE with it); absent in contexts built without a request.
 */
export interface CallerKey {
  id: string; connection: string; rootId: string; limits: KeyLimit[] | null; expiresAt?: string | null; where: WhereRule | null; ownWhere?: WhereRule | null; hash?: string;
}

export interface Ctx {
  env: Env;
  db: D1Database;
  bucket: R2Bucket;
  siteName: string;
  origin: string;
  role: Role;
  /** The calling user; null for public callers and internal contexts. */
  user: CallerUser | null;
  /** The calling key; absent or null for public callers and internal contexts (their log rows name no key). */
  key?: CallerKey | null;
  now(): Date;
  /** Per request; created on first use when a context was built without createCtx. */
  memo?: CollectionMemo;
  /**
   * The caller's checked reason for this write (see checkMessage): stored on the log rows and revisions the write makes.
   * Absent or null for none, and for internal contexts.
   */
  message?: string | null;
  /** Where the request comes from (CF-Connecting-IP and the URL's host): set for key callers and public callers, absent for internal contexts. */
  from?: From;
}

export function createCtx(env: Env, origin: string, role: Role, user?: { id: string; name: string; collections?: readonly string[] | null }, key?: CallerKey): Ctx {
  return {
    env,
    db: guardedDb(env.DB),
    bucket: env.MEDIA,
    siteName: env.SITE_NAME,
    origin,
    role,
    user: user && role !== "public" ? { id: user.id, name: user.name, role, collections: user.collections ?? null } : null,
    key: key && role !== "public" ? key : null,
    now: () => new Date(),
    memo: { all: null, byName: new Map() },
  };
}

/**
 * Whether the calling key is a child key: an app key (an MCP sign-in page) or an own child key (keys create --child), whose id
 * differs from its root's. A child key reaches at most what a manager reaches for people and the activity log, and manages
 * no keys but invitations, on every channel (see assertInReach and requireKeyManager). False without a key: every staff
 * request carries its key (keyCtx), and the contexts built without one are internal (cron, reads made on the server's behalf).
 */
export function isChildKey(ctx: Ctx): boolean {
  return !!ctx.key && ctx.key.id !== ctx.key.rootId;
}

/** Refuses a child key (`forbidden`, with this message and hint). Run after the role check, so a lower role hears that first. */
export function refuseChildKey(ctx: Ctx, message: string, hint: string): void {
  if (isChildKey(ctx)) throw new FemtoError("forbidden", message, { hint });
}

/** Admin only. A caller with a lower role gets `unauthorized` if anonymous, else `forbidden`. */
export function requireAdmin(ctx: Ctx): void {
  if (ctx.role === "admin") return;
  if (ctx.role === "public") {
    throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
  }
  throw new FemtoError("forbidden", "This operation requires the admin role", { hint: "Ask an admin to do this." });
}

/** Manager or admin: people and keys (and emptying the trash). Anonymous callers get `unauthorized`, others `forbidden`. */
export function requireManager(ctx: Ctx): void {
  if (canManagePeople(ctx.role)) return;
  if (ctx.role === "public") {
    throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
  }
  throw new FemtoError("forbidden", "This operation requires the manager or admin role", { hint: "Ask a manager or admin to do this." });
}

export async function getSetting(ctx: Ctx, key: string): Promise<string | null> {
  const row = await ctx.db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}
