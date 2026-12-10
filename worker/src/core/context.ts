import type { Env } from "../env";
import { FemtoError } from "./errors";
import type { Role, UserRole } from "./roles";

/** The user behind the calling key. */
export interface CallerUser { id: string; name: string; role: UserRole }

export interface Ctx {
  env: Env;
  db: D1Database;
  bucket: R2Bucket;
  siteName: string;
  origin: string;
  role: Role;
  /** The calling user; null for public callers and internal contexts. */
  user: CallerUser | null;
  now(): Date;
}

export function createCtx(env: Env, origin: string, role: Role, user?: { id: string; name: string }): Ctx {
  return {
    env,
    db: env.DB,
    bucket: env.MEDIA,
    siteName: env.SITE_NAME,
    origin,
    role,
    user: user && role !== "public" ? { id: user.id, name: user.name, role } : null,
    now: () => new Date(),
  };
}

const LEVEL: Record<Role, number> = { public: 0, reader: 1, contributor: 1, editor: 1, admin: 2 };

/** admin satisfies reader. A caller with too low a role gets `unauthorized` if anonymous, else `forbidden`. */
export function requireRole(ctx: Ctx, role: "admin" | "reader"): void {
  if (LEVEL[ctx.role] >= LEVEL[role]) return;
  if (ctx.role === "public") {
    throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
  }
  throw new FemtoError("forbidden", `This operation requires the ${role} role`, { hint: "Ask an admin to do this." });
}

export function requireConfirm(ctx: Ctx, confirm: string | undefined): void {
  if (confirm !== ctx.siteName) {
    throw new FemtoError("confirmation_required", "Confirmation required", {
      hint: `Set confirm to "${ctx.siteName}".`,
    });
  }
}

export async function getSetting(ctx: Ctx, key: string): Promise<string | null> {
  const row = await ctx.db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(ctx: Ctx, key: string, value: string): Promise<void> {
  await ctx.db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}
