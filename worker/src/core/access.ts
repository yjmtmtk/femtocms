// Every content write is decided here, by role (spec §4.2). Readers and the public are turned away like
// requireAdmin would (unauthorized without a key, else forbidden). A contributor writes only drafts, and only its own;
// editors, managers and admins write anything. Readers and contributors can never change what the public site shows.
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { canPublish, isStaff } from "./roles";
import { assertInScope } from "./scope";
import type { Status } from "./types";

interface Owned { status: Status; createdBy: string | null }

const deny = (message: string, hint: string) => new FemtoError("forbidden", message, { hint });

// A NULL owner is nobody's, and a context without a user owns nothing.
const isOwn = (ctx: Ctx, entry: Owned): boolean =>
  ctx.user !== null && entry.createdBy !== null && entry.createdBy === ctx.user.id;

/** Contributor, editor, manager or admin: drafts, revisions, the trash list, media list and preview URLs. */
export function assertStaff(ctx: Ctx): void {
  if (isStaff(ctx.role)) return;
  if (ctx.role === "public") {
    throw new FemtoError("unauthorized", "Authentication required", { hint: "Send the header Authorization: Bearer <API key>." });
  }
  throw deny(
    "This operation requires the contributor, editor, manager or admin role",
    "A reader can only read published entries. Ask an admin to do this, or to change your role.",
  );
}

// The asserts below that take `collection` check the caller's scope first (assertInScope): outside it every write is
// refused, whatever the role.

export function assertCanPublish(ctx: Ctx, collection: string): void {
  assertInScope(ctx, collection);
  assertStaff(ctx);
  if (canPublish(ctx.role)) return;
  throw deny(
    "Publishing or unpublishing requires the editor, manager or admin role",
    "A contributor cannot publish. Call request_review and ask an editor, manager or admin to publish it.",
  );
}

export function assertCanCreate(ctx: Ctx, status: Status, collection: string): void {
  assertInScope(ctx, collection);
  assertStaff(ctx);
  if (status === "published") assertCanPublish(ctx, collection);
}

/** Editors, managers and admins edit anything; a contributor edits only drafts it created. */
export function assertCanEdit(ctx: Ctx, entry: Owned, collection: string): void {
  assertInScope(ctx, collection);
  assertStaff(ctx);
  if (canPublish(ctx.role)) return;
  if (entry.status === "published") {
    throw deny(
      "Editing a published entry requires the editor, manager or admin role",
      "A contributor cannot change what is published. Ask an editor, manager or admin to change it.",
    );
  }
  if (!isOwn(ctx, entry)) {
    throw deny(
      "A contributor can only edit drafts they created",
      "Create your own draft, or ask an editor, manager or admin to change this one.",
    );
  }
}

/** Trash or restore: the edit rule, judged on the entry's stored status (trashing does not change it). */
export function assertCanTrash(ctx: Ctx, entry: Owned, collection: string): void {
  assertInScope(ctx, collection);
  assertStaff(ctx);
  if (canPublish(ctx.role)) return;
  if (entry.status === "published") {
    throw deny(
      "Trashing or restoring a published entry requires the editor, manager or admin role",
      "A contributor cannot change what is published. Ask an editor, manager or admin to do this.",
    );
  }
  assertCanEdit(ctx, entry, collection);
}

/**
 * Changing existing media (alt text, replacing the file, restoring a version): editor, manager or admin, because the
 * public sees it wherever the media is shown.
 */
export function assertCanChangeMedia(ctx: Ctx): void {
  assertStaff(ctx);
  if (canPublish(ctx.role)) return;
  throw deny(
    "Changing existing media (alt text, replacing the file or restoring a version) requires the editor, manager or admin role",
    "A contributor sets alt text when uploading and can upload a new file instead. To change existing media, ask an editor, manager or admin.",
  );
}
