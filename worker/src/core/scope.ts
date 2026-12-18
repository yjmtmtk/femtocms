// A user's scope (users.collections): outside it a scoped user is a keyless visitor for reads and is refused for writes.
// A submitter reads as a keyless visitor everywhere, its scope included. Every read-visibility check asks roleIn, and every
// entry write asks assertInScope before its role check.
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import type { Role } from "./roles";

/** The collections the caller is limited to; null for the whole site, a caller without a user, or an internal context. */
export function scopeOf(ctx: Ctx): readonly string[] | null {
  return ctx.user?.collections ?? null;
}

export function inScope(ctx: Ctx, collection: string): boolean {
  const scope = scopeOf(ctx);
  return scope === null || scope.includes(collection);
}

/** The role the caller reads `collection` with: "public" for a submitter or outside the scope, else its own role. */
export function roleIn(ctx: Ctx, collection: string): Role {
  return ctx.role === "submitter" || !inScope(ctx, collection) ? "public" : ctx.role;
}

/** Writes outside the scope are `forbidden`; it says nothing about the collection. */
export function assertInScope(ctx: Ctx, collection: string): void {
  if (inScope(ctx, collection)) return;
  throw new FemtoError("forbidden", `This key works only in ${scopeOf(ctx)!.join(", ")}`, {
    hint: "Ask a manager or admin to add this collection to your collections.",
  });
}
