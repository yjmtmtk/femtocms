// Temporary: Task 9 removes scopeOf and this file (MCP).
// The old scope, read from the role table: the named collections of a table without "*".
import type { Ctx } from "./context";

/** The named collections of a table without "*"; null for a table with "*", a caller without a user, or an internal context. */
export function scopeOf(ctx: Ctx): readonly string[] | null {
  if (!ctx.user || Object.hasOwn(ctx.user.roles, "*")) return null;
  return Object.keys(ctx.user.roles);
}
