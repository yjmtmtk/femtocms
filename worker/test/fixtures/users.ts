import { env } from "cloudflare:test";
import { createCtx, type Ctx } from "../../src/core/context";
import { createKey } from "../../src/core/keys";
import type { UserRole } from "../../src/core/roles";

export const ORIGIN = "https://cms.test";

/** Inserts an active user row, so presenters can show its name. */
export async function seedUser(id: string, name: string, role: UserRole): Promise<void> {
  await env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, name, role, "2026-12-01T00:00:00.000Z").run();
}

/** A context for this user (the row is not inserted; call seedUser for that). */
export function userCtx(role: UserRole, id: string, name: string): Ctx {
  return createCtx(env, ORIGIN, role, { id, name });
}

/** Inserts an active user (id `u_<name>` unless given) and returns a new key of it. */
export async function userKey(role: UserRole, name: string, id = `u_${name}`): Promise<string> {
  await seedUser(id, name, role);
  return (await createKey(userCtx("admin", "u_owner", "owner"), id)).key;
}
