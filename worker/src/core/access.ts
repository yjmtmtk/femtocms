// Every content write is decided here, by the caller's role in the collection (spec §4.2; the role table since 0.36.0).
// Readers and the public are turned away like requireAdmin would (unauthorized without a key, else forbidden). A submitter
// only creates drafts in a list collection its table names; a contributor writes only drafts, and only its own; editors,
// managers and admins write anything. Readers, submitters and contributors can never change what the public site shows.
import type { CallerKey, CallerUser, Ctx } from "./context";
import { FemtoError, authRequired } from "./errors";
import type { ListStatus } from "./query";
import { assertRoleIn, publicMediaRole, readRoleIn, roleIn, shownRoles } from "./role-table";
import { canManagePeople, canPublish, isStaff, type Role } from "./roles";
import type { Collection, Status } from "./types";

interface Owned { status: Status; createdBy: string | null }

const deny = (message: string, hint: string) => new FemtoError("forbidden", message, { hint });

// A NULL owner is nobody's, and a context without a user owns nothing.
const isOwn = (ctx: Ctx, entry: Owned): boolean =>
  ctx.user !== null && entry.createdBy !== null && entry.createdBy === ctx.user.id;

const STAFF_MESSAGE = "This operation requires the contributor, editor, manager or admin role";
const staffHint = (role: Role): string =>
  role === "submitter"
    ? "A submitter key can only create drafts in its collections (POST /api/<collection>)."
    : "A reader can only read published entries. Ask a contributor or editor there to do this, or whoever manages you (a manager or admin, or the delegate who invited you) to change your roles.";

/** Contributor, editor, manager or admin (in some collection: the strongest role): drafts, revisions, the trash list, media list and preview URLs. */
export function assertStaff(ctx: Ctx): void {
  if (isStaff(ctx.role)) return;
  if (ctx.role === "public") throw authRequired();
  throw deny(STAFF_MESSAGE, staffHint(ctx.role));
}

/** A refusal's hint for the role in `collection`: prefixed by `Your role in "<c>" is <role>. ` when the table (its hidden names left out) has more than one entry. */
const inHint = (ctx: Ctx, collection: string, role: Role, hint: string): string =>
  ctx.user && Object.keys(shownRoles(ctx.user)).length > 1 ? `Your role in "${collection}" is ${role}. ${hint}` : hint;

/**
 * A staff role in `collection`: assertRoleIn (no role there is refused first, whatever the role elsewhere; a hidden name is
 * judged as an unknown one), then a role below contributor there is refused with assertStaff's message. Returns the role in
 * the collection. `known`: the collection as the caller read it, for assertRoleIn.
 */
export function assertStaffIn(ctx: Ctx, collection: string, known?: { public: boolean } | null): Role {
  const role = assertRoleIn(ctx, collection, known);
  if (isStaff(role)) return role;
  if (role === "public") throw authRequired();
  throw deny(STAFF_MESSAGE, inHint(ctx, collection, role, staffHint(role)));
}

/**
 * `status` other than `published` (draft, pending, all) on a list or on stats asks for drafts: a caller whose role in `c`
 * reads none (a visitor, a reader, a submitter, or no role there) is refused, not given the published entries instead. No key
 * is unauthorized; a key is forbidden, its hint naming why. The collection was found first, so a collection the caller cannot
 * see stays "not found".
 */
export function assertCanAskStatus(ctx: Ctx, c: Collection, status: ListStatus | undefined): void {
  if (status === undefined || status === "published") return;
  const role = readRoleIn(ctx, c.name);
  if (isStaff(role)) return;
  if (!ctx.user && role === "public") {
    throw new FemtoError("unauthorized", `status=${status} needs a key with the contributor role or above in "${c.name}"`, {
      hint: "Without a key you read published entries only. Leave status out, or send a key.",
    });
  }
  const rest = `: you read published entries only, and whether drafts exist is not shown to you. Leave status out, or ask the people who work in "${c.name}".`;
  const prefix = roleIn(ctx, c.name) === "submitter" ? "A submitter key reads what a visitor reads"
    : role === "public" ? `You have no role in "${c.name}"` : `Your role in "${c.name}" is ${role}`;
  throw deny(`Drafts are not visible to you in "${c.name}", so status=${status} cannot be used`, prefix + rest);
}

/** The refusal of a submitter's create that is not a plain draft in a list collection. */
export const submitterCreateDenied = (message: string): FemtoError =>
  deny(message, "A submitter key only creates drafts in a list collection.");

// The asserts below that take `collection` judge the caller's role in it (assertStaffIn): where the table gives no role,
// every write is refused, whatever the role elsewhere.

export function assertCanPublish(ctx: Ctx, collection: string): void {
  const role = assertStaffIn(ctx, collection);
  if (canPublish(role)) return;
  throw deny(
    "Publishing or unpublishing requires the editor, manager or admin role",
    inHint(ctx, collection, role, "A contributor cannot publish. Request a review with entries request-review <collection> <id> (request_review over MCP) and ask an editor, manager or admin to publish it."),
  );
}

/**
 * A submitter (in this collection) passes only for a draft (createEntry also refuses its publish times and a single
 * collection); everyone else needs staff, and publish for a published entry.
 */
export function assertCanCreate(ctx: Ctx, status: Status, collection: string): void {
  if (assertRoleIn(ctx, collection) === "submitter") {
    if (status === "draft") return;
    throw submitterCreateDenied("A submitter key cannot publish");
  }
  assertStaffIn(ctx, collection);
  if (status === "published") assertCanPublish(ctx, collection);
}

/**
 * Editors, managers and admins edit anything; a contributor edits only drafts it created. Writes by id never bring a
 * contributor another's draft (it cannot read it: not_found first); a single collection's PUT still does.
 */
export function assertCanEdit(ctx: Ctx, entry: Owned, collection: string): void {
  const role = assertStaffIn(ctx, collection);
  if (canPublish(role)) return;
  if (entry.status === "published") {
    throw deny(
      "Editing a published entry requires the editor, manager or admin role",
      inHint(ctx, collection, role, "A contributor cannot change what is published. Ask an editor, manager or admin to change it."),
    );
  }
  if (!isOwn(ctx, entry)) {
    throw deny(
      "A contributor can only edit drafts they created",
      inHint(ctx, collection, role, "Create your own draft, or ask an editor, manager or admin to change this one."),
    );
  }
}

/** Trash or restore: the edit rule, judged on the entry's stored status (trashing does not change it). */
export function assertCanTrash(ctx: Ctx, entry: Owned, collection: string): void {
  const role = assertStaffIn(ctx, collection);
  if (canPublish(role)) return;
  if (entry.status === "published") {
    throw deny(
      "Trashing or restoring a published entry requires the editor, manager or admin role",
      inHint(ctx, collection, role, "A contributor cannot change what is published. Ask an editor, manager or admin to do this."),
    );
  }
  assertCanEdit(ctx, entry, collection);
}

/**
 * Media is shared across collections, so editor rights on public media need `"*": editor` (or the manager or admin role):
 * an editor of some collections has a contributor's rights on it (publicMediaRole), so it cannot break a page where it may
 * not publish. The site-wide actions (prune) ask this.
 */
export const canChangeAnyMedia = (ctx: Ctx): boolean => publicMediaRole(ctx) === "editor";

/**
 * Whether the caller has an editor's rights on a media item: on public media (`collection` null) the public media role
 * editor; on a file private to a collection, the editor role or above in that collection (only that collection shows it).
 */
export const canChangeMediaOf = (ctx: Ctx, collection: string | null): boolean =>
  collection === null ? canChangeAnyMedia(ctx) : canPublish(roleIn(ctx, collection));

/** Who a media refusal names without those rights: a contributor, or an editor in some collections (not with `"*": editor`). */
export const limitedMediaWho = (ctx: Ctx): string =>
  ctx.role === "contributor" ? "A contributor" : "An editor in some collections";

/**
 * Copying a file private to `collection` into public media: the rights of making it public in place (canChangeMediaOf).
 * The caller opened the file (findOpenMedia), so a refusal is forbidden, not a missing id.
 */
export function assertCanCopyPublic(ctx: Ctx, collection: string): void {
  if (canChangeMediaOf(ctx, collection)) return;
  throw deny(
    "Copying a private file into public media requires an editor's rights on it: the editor role or above in the file's collection " +
      "(the same rights as making it public)",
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
  if (collection !== null && canPublish(ctx.role)) {
    // An editor elsewhere ("*": editor with payroll: reader too): what is missing is the role in this file's collection.
    const role = roleIn(ctx, collection);
    throw deny(
      `Changing a file private to "${collection}" (alt text, making it public, replacing the file or restoring a version) requires the editor role or above there: you are ${role === "public" ? "visitor" : role} in "${collection}"`,
      `Upload a new file instead, or ask an editor of "${collection}", a manager or an admin to change it.`,
    );
  }
  throw deny(
    "Changing existing media (alt text, replacing the file or restoring a version) requires the editor, manager or admin role" +
      (canPublish(ctx.role) ? ' with "*": editor (public media is shared across collections)' : ""),
    canPublish(ctx.role)
      ? 'An editor in some collections sets alt text when uploading and can upload a new file instead. To change existing media, ask a user with "*": editor, a manager or an admin.'
      : "A contributor sets alt text when uploading and can upload a new file instead. To change existing media, ask an editor, manager or admin.",
  );
}

// Role gates (admin, manager) and the child-key refusal, used across core.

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
  if (ctx.role === "public") throw authRequired();
  throw new FemtoError("forbidden", "This operation requires the admin role", { hint: "Ask an admin to do this." });
}

/** Manager or admin: people and keys (and emptying the trash). Anonymous callers get `unauthorized`, others `forbidden`. */
export function requireManager(ctx: Ctx): void {
  if (canManagePeople(ctx.role)) return;
  if (ctx.role === "public") throw authRequired();
  throw new FemtoError("forbidden", "This operation requires the manager or admin role", { hint: "Ask a manager or admin to do this." });
}

/** A delegate: a user caller with canInvite who is not a manager or admin. They manage only the users they invited. */
export function isDelegate(ctx: Ctx): boolean {
  return ctx.user !== null && ctx.user.canInvite && !canManagePeople(ctx.role);
}

/** Manager, admin or delegate: adding, changing and removing people (the core narrows a delegate to their invitees). */
export function requirePeopleCaller(ctx: Ctx): void {
  if (canManagePeople(ctx.role) || isDelegate(ctx)) return;
  if (ctx.role === "public") throw authRequired();
  // A child key with its own table: its role is at most editor and canInvite reads false, whatever its user may do.
  if (ctx.user?.keyRoles != null) {
    throw new FemtoError("forbidden", "A child key with its own roles never invites or manages people", {
      hint: "A child key made with roles never invites, whatever your own rights. If you may invite, use your own key or a child key made without roles.",
    });
  }
  throw new FemtoError("forbidden", "This operation requires the manager or admin role", {
    hint: "Ask a manager or admin to do this, or to give you the invite permission.",
  });
}

// Key gates: who may create, change or manage keys.

/**
 * A key with write limits or an expiry cannot create or change keys (create, invite, import and a where-rule update): it could otherwise mint one without them, and a new key has
 * counters of its own, so comparing limits would not be enough. (OAuth children are not created here: they copy their
 * parent's expiry and share its counters.) Checked before anything is written.
 */
export function requireUnrestrictedKey(ctx: Ctx): void {
  if (!ctx.key?.limits && !ctx.key?.expiresAt) return;
  throw new FemtoError("forbidden", "This key cannot create or change keys", {
    hint: "Keys with write limits or an expiry cannot create or change keys; use a key without them.",
  });
}

/** A child key manages no keys, its own or anyone else's; one without a table of its own may still invite people (a people action). */
const refuseChildKeyManagement = (ctx: Ctx): void =>
  refuseChildKey(ctx, "A child key cannot manage keys",
    "Use your own key, not an app's: manage keys from a terminal (femtocms keys) or with your own key over the HTTP API" +
      (ctx.user?.keyRoles != null ? ". A child key made with roles never invites people either." : "; a child key may still invite people.") +
      " An app connected through an MCP sign-in page holds a child key.");

/**
 * The caller may manage its own keys (rotate, own child keys, own list, own revoke): a key caller, not a submitter, with a
 * root key. Run first by each of them. They skip requireManager and requireUnrestrictedKey: a key with limits or an expiry
 * may rotate and make child keys, since neither can widen anything.
 */
export function requireOwnKeyCaller(ctx: Ctx): asserts ctx is Ctx & { key: CallerKey; user: CallerUser } {
  if (!ctx.key || !ctx.user) throw authRequired();
  if (ctx.role === "submitter") {
    throw new FemtoError("forbidden", "A form key cannot manage keys", {
      hint: "A submitter key is public. A manager or admin replaces it: femtocms keys create <user> --replace.",
    });
  }
  refuseChildKeyManagement(ctx);
}

/**
 * A child key never invites its own user: the invitation would become a root key of that user in the app's hands (and with
 * `replace` revoke the person's own keys). Its root key may.
 */
export function refuseOwnInvitation(ctx: Ctx, userId: string): void {
  if (userId === ctx.user?.id) refuseChildKeyManagement(ctx);
}

/**
 * The caller may manage other people's keys (list them, revoke one, change a rule, make one that is not an invitation): a
 * manager or admin (requireManager first, so other roles hear that) with a root key. A child key never does, a manager's
 * too, on every channel; an invitation is a people action and createKey lets a child key make one.
 */
export function requireKeyManager(ctx: Ctx): void {
  requireManager(ctx);
  refuseChildKeyManagement(ctx);
}

/** The caller may make child keys: an own-key caller (requireOwnKeyCaller), and not a reader. Run first by createChildKey and its route. */
export function requireChildKeyMaker(ctx: Ctx): asserts ctx is Ctx & { key: CallerKey; user: CallerUser } {
  requireOwnKeyCaller(ctx);
  if (ctx.role === "reader") {
    throw new FemtoError("forbidden", "A reader cannot make child keys", {
      hint: "A reader key is for one server; a manager or admin makes another key for a second one.",
    });
  }
}
