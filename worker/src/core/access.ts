// Every member write is decided here (spec §4.5). Admin always passes; read and public are rejected exactly like
// requireRole(ctx, "admin"); a member needs the permissions its key carries.
import { requireRole, type Ctx } from "./context";
import { FemtoError } from "./errors";
import type { Permission } from "./permissions";
import type { Role, Status } from "./types";

const PUBLISH_HINT = "This key cannot publish. Call request_review and ask someone whose key can publish.";

interface Owned { status: Status; createdBy: string | null }

/** true for admin (skip the permission checks), false for a member; throws for read and public. */
function isAdmin(ctx: Ctx): boolean {
  if (ctx.role === "admin") return true;
  if (ctx.role !== "member") requireRole(ctx, "admin");
  return false;
}

const has = (ctx: Ctx, p: Permission): boolean => ctx.key?.permissions.has(p) ?? false;

// A NULL owner is nobody's, and a context without a key owns nothing.
const isOwn = (ctx: Ctx, entry: Owned): boolean =>
  ctx.key !== null && entry.createdBy !== null && entry.createdBy === ctx.key.name;

const deny = (message: string, hint: string) => new FemtoError("forbidden", message, { hint });

/** Admin and member keys see drafts; read keys and the public see published entries only. */
export function canSeeDrafts(role: Role): boolean {
  return role === "admin" || role === "member";
}

/** Admin or member: the read-only operations every member may use. */
export function assertMember(ctx: Ctx): void {
  isAdmin(ctx);
}

export function assertCanPublish(ctx: Ctx): void {
  if (isAdmin(ctx) || has(ctx, "publish")) return;
  throw deny("Publishing or unpublishing requires the publish permission", PUBLISH_HINT);
}

export function assertCanCreate(ctx: Ctx, status: Status): void {
  if (isAdmin(ctx)) return;
  if (status === "published") return assertCanPublish(ctx);
  if (has(ctx, "write_drafts") || has(ctx, "publish")) return;
  throw deny("Creating an entry requires the write_drafts or publish permission", "This key cannot create entries.");
}

export function assertCanEdit(ctx: Ctx, entry: Owned): void {
  if (isAdmin(ctx)) return;
  if (entry.status === "published") {
    if (has(ctx, "edit_published")) return;
    throw deny("Editing a published entry requires the edit_published permission", "This key cannot edit published entries.");
  }
  if (isOwn(ctx, entry)) {
    if (has(ctx, "write_drafts")) return;
    throw deny("Editing a draft this key created requires the write_drafts permission", "This key cannot edit drafts.");
  }
  if (has(ctx, "edit_others")) return;
  throw deny(
    "Editing a draft created by another key (or by an unknown key) requires the edit_others permission",
    has(ctx, "write_drafts") ? "This key can only edit drafts it created." : "This key cannot edit drafts.",
  );
}

/** Trash or restore. Judged on the entry's stored status (trashing does not change it). */
export function assertCanTrash(ctx: Ctx, entry: Owned): void {
  if (isAdmin(ctx)) return;
  if (entry.status === "draft") return assertCanEdit(ctx, entry);
  if (has(ctx, "edit_published") && has(ctx, "publish")) return;
  throw deny(
    "Trashing or restoring a published entry requires the edit_published and publish permissions",
    "This key cannot trash or restore published entries.",
  );
}

export function assertCanUploadMedia(ctx: Ctx): void {
  if (isAdmin(ctx) || has(ctx, "upload_media")) return;
  throw deny("Uploading media requires the upload_media permission", "This key cannot upload media.");
}
