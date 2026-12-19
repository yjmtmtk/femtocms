// Every content write is decided here, by role (spec §4.2). Readers and the public are turned away like
// requireAdmin would (unauthorized without a key, else forbidden). A submitter only creates drafts in a list collection
// of its scope; a contributor writes only drafts, and only its own; editors, managers and admins write anything.
// Readers, submitters and contributors can never change what the public site shows.
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { canPublish, isStaff } from "./roles";
import { assertInScope, scopeOf } from "./scope";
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
    ctx.role === "submitter"
      ? "A submitter key can only create drafts in its collections (POST /api/<collection>)."
      : "A reader can only read published entries. Ask an admin to do this, or to change your role.",
  );
}

/** The refusal of a submitter's create that is not a plain draft in a list collection. */
export const submitterCreateDenied = (message: string): FemtoError =>
  deny(message, "A submitter key only creates drafts in a list collection.");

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

/**
 * A submitter passes only for a draft (createEntry also refuses its publish times and a single collection); everyone
 * else needs staff, and publish for a published entry.
 */
export function assertCanCreate(ctx: Ctx, status: Status, collection: string): void {
  assertInScope(ctx, collection);
  if (ctx.role === "submitter") {
    if (status === "draft") return;
    throw submitterCreateDenied("A submitter key cannot publish");
  }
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
 * Media is shared across collections, so a user limited to some collections (an editor or contributor: a manager or admin
 * never is) has a contributor's rights on public media: it cannot break a page outside its scope. Only an unscoped editor, manager or admin changes, trashes, restores or prunes
 * any media; the site-wide actions (prune) ask this.
 */
export const canChangeAnyMedia = (ctx: Ctx): boolean => canPublish(ctx.role) && scopeOf(ctx) === null;

/**
 * Whether the caller has an editor's rights on a media item: an editor, manager or admin without a scope on any item; an
 * editor limited to some collections on a file private to one of them (only that collection shows it). `collection` is the item's (null: public).
 */
export const canChangeMediaOf = (ctx: Ctx, collection: string | null): boolean =>
  canPublish(ctx.role) && (scopeOf(ctx) === null || (collection !== null && scopeOf(ctx)!.includes(collection)));

/** Who a media refusal names without those rights: a contributor, or an editor whose scope gives it those rights. */
export const limitedMediaWho = (ctx: Ctx): string =>
  ctx.role === "contributor" ? "A contributor" : "An editor limited to some collections";

/**
 * Copying a file private to `collection` into public media: the rights of making it public in place (canChangeMediaOf).
 * The caller opened the file (findOpenMedia), so a refusal is forbidden, not a missing id.
 */
export function assertCanCopyPublic(ctx: Ctx, collection: string): void {
  if (canChangeMediaOf(ctx, collection)) return;
  throw deny(
    "Copying a private file into public media requires an editor's rights on it: the editor, manager or admin role without a scope, " +
      "or an editor whose scope includes the file's collection (the same rights as making it public)",
    `${limitedMediaWho(ctx)} may copy it into another collection it may upload into: {"private": "<collection>"} ` +
      "(femtocms media copy <id> --private <collection>). To make it public, ask an editor, manager or admin.",
  );
}

/**
 * Changing an existing media item (alt text, making it public, replacing the file, its versions): canChangeMediaOf on the
 * item's collection. The caller reads the item first (findOpenMedia), so a file it may not open is a missing id.
 */
export function assertCanChangeMedia(ctx: Ctx, collection: string | null): void {
  assertStaff(ctx);
  if (canChangeMediaOf(ctx, collection)) return;
  throw deny(
    "Changing existing media (alt text, replacing the file or restoring a version) requires the editor, manager or admin role" +
      (canPublish(ctx.role) ? " without a scope (media is shared across collections)" : ""),
    canPublish(ctx.role)
      ? "A user limited to some collections sets alt text when uploading and can upload a new file instead. To change existing media, ask a manager or admin."
      : "A contributor sets alt text when uploading and can upload a new file instead. To change existing media, ask an editor, manager or admin.",
  );
}
