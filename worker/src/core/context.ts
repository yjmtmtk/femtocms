import type { Env } from "../env";
import { guardedDb } from "./d1";
import type { KeyLimit } from "./limits";
import type { Role, RoleTable, UserRole } from "./roles";
import type { Collection } from "./types";
import type { From, WhereRule } from "./where";

/**
 * The collections this request has read (see getCollection and listCollections in collections.ts): `all` is what
 * listCollections returned, `byName` each collection by name (null: none live). Any collection write clears it.
 */
export interface CollectionMemo { all: Collection[] | null; byName: Map<string, Collection | null> }

/**
 * The user behind the calling key. `roles` is the effective table (effectiveTable: the user's table, met with the key's own
 * table, expanded over the restricted collections): every access check reads it, and `role` is its strongest role (topRole).
 */
export interface CallerUser {
  id: string; name: string; role: UserRole;
  /** The effective table: every access check reads this. */
  roles: RoleTable;
  /** The user's stored table: the delegate guards compare its text (rolesJson); GET /api/me answers it. */
  storedRoles: RoleTable;
  /** The calling key's own table (a child key with a table of its own), else null. */
  keyRoles: RoleTable | null;
  /**
   * The restricted collections hidden from the caller: the effective table gives no role there and neither the user's table
   * nor the key's own names them (effectiveTable). They answer as unknown names, and no "Your roles" line names them.
   */
  hidden: readonly string[];
  /** Every restricted collection, live or in the trash, as the authentication statement read them. */
  restricted: readonly string[];
  /** Whether the caller may invite people (a delegate): the user's, but false on a key with its own table. */
  canInvite: boolean;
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

/**
 * A context. `user.roles` defaults to `{ "*": role }`, `storedRoles` to `roles`, `keyRoles` to null, `hidden` and
 * `restricted` to none and `canInvite` to false: only internal and test contexts leave them out (a key caller passes the
 * effective table, whose topRole is `role`, and the rest as authentication read it). A key with its own table never invites.
 */
export function createCtx(
  env: Env, origin: string, role: Role,
  user?: {
    id: string; name: string; roles?: RoleTable; storedRoles?: RoleTable; keyRoles?: RoleTable | null;
    hidden?: readonly string[]; restricted?: readonly string[]; canInvite?: boolean;
  },
  key?: CallerKey,
): Ctx {
  return {
    env,
    db: guardedDb(env.DB),
    bucket: env.MEDIA,
    siteName: env.SITE_NAME,
    origin,
    role,
    user: user && role !== "public" ? callerUser(role, user) : null,
    key: key && role !== "public" ? key : null,
    now: () => new Date(),
    memo: { all: null, byName: new Map() },
  };
}

function callerUser(role: UserRole, user: NonNullable<Parameters<typeof createCtx>[3]>): CallerUser {
  const roles = user.roles ?? { "*": role };
  const keyRoles = user.keyRoles ?? null;
  return {
    id: user.id, name: user.name, role, roles, storedRoles: user.storedRoles ?? roles, keyRoles,
    hidden: user.hidden ?? [], restricted: user.restricted ?? [], canInvite: (user.canInvite ?? false) && keyRoles === null,
  };
}

export async function getSetting(ctx: Ctx, key: string): Promise<string | null> {
  const row = await ctx.db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}
