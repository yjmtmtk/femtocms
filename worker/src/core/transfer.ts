import { logRows } from "./activity";
import { ledgerIssues, ledgerOf, lineOf } from "./balance";
import { parseCollectionInput } from "./collection-def";
import { forgetCollections, referencedCollections } from "./collections";
import { refuseChildKey, requireAdmin, requireUnrestrictedKey } from "./access";
import type { Ctx } from "./context";
import { assertKnownKeys, FemtoError, invalid, type Issue } from "./errors";
import { COLLECTION_NAME_RE, ENTRY_ID_RE, isObject, MEDIA_ID_RE, newId, SLUG_RE } from "./ids";
import { checkKeyLabel, checkUserName } from "./key-format";
import { formatLimit, parseLimits, type KeyLimit } from "./limits";
import { keyLimitsProblem, mayManageKeysOf, withinCaller } from "./keys";
import { NO_COLLECTION, PUBLIC_COLLECTION } from "./media-access";
import { cleanFile, md5Hex, PRIVATE_SHAPE, r2Key } from "./media";
import { mediaUrl } from "./present";
import { canInviteProblem, checkedRoles, legacyTable, OWNER_ID, rolesJson, topRole, USER_ROLES, type RoleTable, type UserRole } from "./roles";
import { syncIndexes } from "./sync-indexes";
import type { CollectionInput, EntryRecord, FieldDef, MediaRecord, Status } from "./types";
import { UNIQUE_EXPECTED, UNIQUE_MESSAGE, uniqueValues } from "./unique";
import { validateData, type ValidateResult } from "./validate";
import { bumpPublicSeq } from "./webhook";
import { parseWhere, type WhereRule } from "./where";

/**
 * `roles`: the user's role table (0.36.0 on; a file made before takes `role` and `collections` instead, mapped as the migration
 * maps them). `invitedBy`: the delegate who invited the user, as stored (null after independence).
 */
export interface ExportUser {
  id: string; name: string; roles: RoleTable; canInvite: boolean; invitedBy: string | null; createdAt: string; removedAt: string | null;
}
/**
 * A key without its plaintext: the hash cannot be reversed, but anyone importing the file makes the key valid on that site.
 * `expiresAt` and `limits` (as `5/minute`) are null for none (0.25.0 on; a file without them imports as null). Write
 * counters are never exported.
 */
export interface ExportKey {
  id: string; userId: string; hash: string; prefix: string; label?: string | null; createdAt: string; revokedAt: string | null;
  expiresAt: string | null; limits: string[] | null;
  /** Where the key may be used from (0.32.0 on; a file without it imports as null, anywhere). */
  where: WhereRule | null;
}

export interface ExportData {
  format: "femtocms-export";
  version: 1;
  exportedAt: string;
  site: string;
  collections: CollectionInput[];
  entries: (Omit<EntryRecord, "collectionId" | "createdBy" | "updatedBy" | "reviewRequested" | "unpublishAt"> & {
    collection: string; createdBy?: string | null; updatedBy?: string | null; reviewRequested?: boolean;
    /** Every export from 0.8.0 on has it; an older export without it imports with null. */
    unpublishAt?: string | null;
    /** Slugs the entry had before, newest first (0.12.0 on; omitted when none). A read by one still finds the entry. */
    formerSlugs?: string[];
  })[];
  /**
   * `createdBy` (the uploader's user id, or null) and `formUpload` (a submitter's form upload that is still private, so the
   * sweep owns it) are in every export from 0.28.0 on; an older export without them imports with null and false.
   * `private` is false (a public file) or the name of the non-public collection the file belongs to, a collection of the
   * export (the files of a trashed collection are left out); absent (before 0.28.0) imports as public.
   */
  media: (Omit<MediaRecord, "version" | "createdBy"> & { url: string; createdBy?: string | null; formUpload?: boolean })[];
  users: ExportUser[];
  keys: ExportKey[];
  /** Stored values left out because they fail their field's current definition. Every export has it; import ignores it. */
  dropped?: DroppedValue[];
}

export interface DroppedValue { collection: string; entry: string; path: string; message: string }

const FORMAT = "femtocms-export";
// D1 caps a bound string at 2MB; rows are sent as JSON arrays (one statement per table chunk) and kept well below that.
const CHUNK_BYTES = 500_000;

/** `collections[0]` + `fields[1].options` -> `collections[0].fields[1].options`. */
const join = (prefix: string, path: string) =>
  path === "" ? prefix : path.startsWith("[") ? prefix + path : `${prefix}.${path}`;

// ---------------------------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------------------------

/** What an export may point at: media ids (with the collection each is private to, or null) and entry ids (with their collection) that are in the same export. */
interface Targets { media: Map<string, string | null>; entries: Map<string, string> }

/** Reports a stored value the export leaves out because it fails its field's current definition. `path` is like `data.rows[1].sku`. */
type Drop = (path: string, message: string) => void;

/**
 * Cleans stored entry data so the export imports strictly (R10, R11). Only keys the schema defines survive, also
 * inside `list` items. A value invalid for its field's current definition is dropped and reported
 * through `drop` (so is a reference whose target is now in another collection, and a file private to another collection:
 * `collection` is the entry's); an image / file / reference whose target is not part of the export is dropped silently
 * (trashed or deleted: reads show null for it anyway).
 */
function exportableData(fields: FieldDef[], data: Record<string, unknown>, collection: string, targets: Targets, path: string, drop: Drop): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = data[f.name];
    const at = `${path}.${f.name}`;
    if (v === undefined || v === null) continue;
    if (f.type === "list" || (f.multiple === true && (f.type === "image" || f.type === "file" || f.type === "reference"))) {
      if (!Array.isArray(v)) {
        drop(at, "must be an array");
        continue;
      }
    }
    if (f.type === "list") {
      out[f.name] = (v as unknown[]).flatMap((item, i) => {
        if (isObject(item)) return [exportableData(f.fields ?? [], item, collection, targets, `${at}[${i}]`, drop)];
        drop(`${at}[${i}]`, "must be an object");
        return [];
      });
      continue;
    }
    if (f.multiple === true && (f.type === "image" || f.type === "file" || f.type === "reference")) {
      // Keep the array; drop only the dangling / invalid elements (possibly leaving []).
      const one: FieldDef = { ...f, multiple: false };
      out[f.name] = (v as unknown[]).flatMap((x, i) => {
        const kept = exportableValue(one, x, collection, targets, `${at}[${i}]`, drop);
        return kept === undefined ? [] : [kept];
      });
      continue;
    }
    const kept = exportableValue(f, v, collection, targets, at, drop);
    if (kept !== undefined) out[f.name] = kept;
  }
  return out;
}

/** The normalized value when it is valid for `f` and points only at things in the export; otherwise undefined (an invalid value is reported). */
function exportableValue(f: FieldDef, v: unknown, collection: string, targets: Targets, at: string, drop: Drop): unknown {
  const r = validateData([f], { [f.name]: v }, { enforceRequired: false, ignoreUnknown: true, applyDefaults: false });
  if (r.issues.length) {
    drop(at, r.issues[0]!.message);
    return undefined;
  }
  // A target in the export but in another collection (the field's `collection` changed) fails the definition: report it.
  const moved = r.refs.entries.find((e) => targets.entries.has(e.id) && targets.entries.get(e.id) !== e.collection);
  if (moved) {
    drop(at, `referenced entry belongs to "${targets.entries.get(moved.id)}"`);
    return undefined;
  }
  // A file private to another collection (a stale hold: entry writes refuse it) would fail the import's own check.
  if (r.refs.media.some((id) => (targets.media.get(id) ?? collection) !== collection)) {
    drop(at, "media is private to another collection");
    return undefined;
  }
  const dangling =
    r.refs.media.some((id) => !targets.media.has(id)) ||
    r.refs.entries.some((e) => !targets.entries.has(e.id));
  return dangling ? undefined : r.data[f.name];
}

/**
 * Who may export or import (and upload an import's files): an admin (requireAdmin first, so other roles hear that), and not
 * through a child key. An export lists every user and key hash and an import makes users and keys: a child key (at most a
 * manager's reach) does neither.
 */
export function requireTransferCaller(ctx: Ctx): void {
  requireAdmin(ctx);
  refuseChildKey(ctx, "A child key cannot export or import",
    "An export holds every user and key hash and an import makes users and keys: use your own admin key, not an app's (femtocms export and femtocms import in a terminal).");
}

/** The id of an import's file (putImportFile, an import upload session): a media id, else `bad_request`. */
export function checkImportId(id: string): void {
  if (!MEDIA_ID_RE.test(id)) {
    throw new FemtoError("bad_request", `Invalid media id format: "${id}"`, { hint: "Use m_ followed by 12 lowercase letters or digits (example: m_0123456789ab)." });
  }
}

/** Everything except the trash and `settings`: users and keys (without plaintext or `last_used_at`) and entry authorship included. Entry data is the stored value (media / references stay ids) cleaned by exportableData so it always re-imports. */
export async function exportData(ctx: Ctx): Promise<ExportData> {
  requireTransferCaller(ctx);
  const [collections, entries, media, users, keys, former] = await ctx.db.batch([
    ctx.db.prepare("SELECT * FROM collections WHERE deleted_at IS NULL ORDER BY name"),
    ctx.db.prepare(
      "SELECT e.*, c.name AS cname FROM entries e JOIN collections c ON c.id = e.collection_id " +
        "WHERE e.deleted_at IS NULL AND c.deleted_at IS NULL ORDER BY c.name, e.created_at, e.id",
    ),
    // A trashed collection's files stay out (they cannot be imported: their collection is not in the file).
    ctx.db.prepare(
      "SELECT * FROM media WHERE deleted_at IS NULL AND (collection IS NULL OR collection IN (SELECT name FROM collections WHERE deleted_at IS NULL)) " +
        "ORDER BY created_at, id",
    ),
    ctx.db.prepare("SELECT * FROM users ORDER BY created_at, id"),
    // Child keys (OAuth) stay on the site they were issued by, and an unused invitation (a pending row) is not a key yet.
    ctx.db.prepare("SELECT * FROM keys WHERE parent_key_id IS NULL AND ticket_until IS NULL ORDER BY created_at, id"),
    // Newest first; import inserts them oldest first, so rowid breaks a tie in replaced_at the same way next time.
    ctx.db.prepare("SELECT entry_id, slug FROM entry_former_slugs ORDER BY replaced_at DESC, rowid DESC"),
  ]);
  type Row = Record<string, string | number | null>;
  const formerSlugs = new Map<string, string[]>();
  for (const r of former.results as Row[]) {
    const list = formerSlugs.get(r.entry_id as string) ?? [];
    list.push(r.slug as string);
    formerSlugs.set(r.entry_id as string, list);
  }
  const targets: Targets = {
    media: new Map((media.results as Row[]).map((r) => [r.id as string, r.collection as string | null])),
    entries: new Map((entries.results as Row[]).map((r) => [r.id as string, r.cname as string])),
  };
  const schemas = new Map((collections.results as Row[]).map((r) => [r.name as string, JSON.parse(r.fields as string) as FieldDef[]]));
  const dropped: DroppedValue[] = [];
  const out: Omit<ExportData, "dropped"> = {
    format: FORMAT, version: 1, exportedAt: ctx.now().toISOString(), site: ctx.siteName,
    collections: (collections.results as Row[]).map((r): CollectionInput => ({
      name: r.name as string,
      ...(r.label !== null ? { label: r.label as string } : {}),
      ...(r.description !== null ? { description: r.description as string } : {}),
      kind: r.kind as "list" | "single", public: r.public === 1, restricted: r.restricted === 1,
      ...(r.href !== null && r.href !== undefined ? { href: r.href as string } : {}),
      fields: JSON.parse(r.fields as string) as FieldDef[],
    })),
    entries: (entries.results as Row[]).map((r) => ({
      id: r.id as string, collection: r.cname as string, slug: r.slug as string | null, status: r.status as Status,
      data: exportableData(schemas.get(r.cname as string) ?? [], JSON.parse(r.data as string) as Record<string, unknown>, r.cname as string, targets, "data",
        (path, message) => dropped.push({ collection: r.cname as string, entry: r.id as string, path, message })),
      createdAt: r.created_at as string, updatedAt: r.updated_at as string, publishedAt: r.published_at as string | null,
      unpublishAt: r.unpublish_at as string | null, createdBy: r.created_by as string | null, updatedBy: r.updated_by as string | null, reviewRequested: r.review_requested_at !== null,
      ...(formerSlugs.has(r.id as string) ? { formerSlugs: formerSlugs.get(r.id as string)! } : {}),
    })),
    users: (users.results as Row[]).map((r): ExportUser => ({
      id: r.id as string, name: r.name as string, roles: JSON.parse(r.roles as string) as RoleTable, canInvite: r.can_invite === 1,
      invitedBy: r.invited_by as string | null, createdAt: r.created_at as string, removedAt: r.removed_at as string | null,
    })),
    keys: (keys.results as Row[]).map((r): ExportKey => ({
      id: r.id as string, userId: r.user_id as string, hash: r.hash as string, prefix: r.prefix as string, label: r.label as string | null,
      createdAt: r.created_at as string, revokedAt: r.revoked_at as string | null, expiresAt: r.expires_at as string | null,
      limits: r.limits === null ? null : (JSON.parse(r.limits as string) as KeyLimit[]).map(formatLimit),
      where: r.where_rule === null ? null : (JSON.parse(r.where_rule as string) as WhereRule),
    })),
    media: (media.results as Row[]).map((r) => {
      const m: Omit<MediaRecord, "version"> = {
        id: r.id as string, filename: r.filename as string, mimeType: r.mime_type as string, size: r.size as number,
        width: r.width as number | null, height: r.height as number | null, alt: r.alt as string, createdAt: r.created_at as string,
        private: (r.collection as string | null) ?? false,
      };
      // A form upload made public is ordinary media for good (a public file cannot be made private), so it carries no mark.
      return {
        ...m, url: mediaUrl(ctx.origin, { ...m, version: r.version as number }), createdBy: r.created_by as string | null,
        formUpload: r.form_upload === 1 && r.collection !== null,
      };
    }),
  };
  dropUniqueRepeats(out.entries, schemas, dropped);
  return { ...out, dropped }; // filled while the entries above were mapped, then by dropUniqueRepeats
}

/**
 * Adding `unique` does not re-check stored entries, so two can still hold one value. Import refuses that, so (like a
 * value that fails its pattern) the export keeps the first holder's value and drops and lists the later ones.
 */
function dropUniqueRepeats(entries: ExportData["entries"], schemas: Map<string, FieldDef[]>, dropped: DroppedValue[]): void {
  const holders = new Map<string, string>();
  for (const e of entries) {
    for (const u of uniqueValues(schemas.get(e.collection) ?? [], e.data)) {
      const key = `${e.collection}\0${u.name}\0${typeof u.value}\0${u.value}`;
      const holder = holders.get(key);
      if (holder === undefined) {
        holders.set(key, e.id);
        continue;
      }
      delete e.data[u.name];
      dropped.push({ collection: e.collection, entry: e.id, path: `data.${u.name}`, message: `${UNIQUE_MESSAGE} (${holder})` });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------------------------

interface PlannedCollection { index: number; def: CollectionInput; id: string }
interface PlannedEntry {
  id: string; collectionId: string; slug: string | null; status: Status; data: Record<string, unknown>;
  createdAt: string; updatedAt: string; publishedAt: string | null; unpublishAt: string | null;
  createdBy: string | null; updatedBy: string | null; reviewRequestedAt: string | null;
}
/** `md5`: R2's MD5 of the uploaded file (null for one that went up in parts). */
interface PlannedMedia { index: number; record: MediaRecord & { createdBy: string | null; formUpload: boolean }; md5: string | null }
interface PlannedFormerSlug { collectionId: string; slug: string; entryId: string }
/** `collections` and `limits` as stored: JSON text, or null. */
/** `roles` is the stored text (rolesJson), `canInvite` 0 or 1. */
type PlannedUser = Omit<ExportUser, "roles" | "canInvite"> & { roles: string; canInvite: 0 | 1 };
type PlannedKey = Omit<ExportKey, "limits" | "where"> & { limits: string | null; where: string | null };
interface Plan {
  collections: PlannedCollection[]; entries: PlannedEntry[]; media: PlannedMedia[]; users: PlannedUser[]; keys: PlannedKey[];
  formerSlugs: PlannedFormerSlug[];
}

const HASH_RE = /^[0-9a-f]{64}$/;
/** What the users.name UNIQUE COLLATE NOCASE index compares: SQLite folds ASCII letters only. */
const foldName = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

const isTimestamp = (v: unknown): v is string => typeof v === "string" && v !== "" && !Number.isNaN(Date.parse(v));
/** Stored like every other write: UTC with milliseconds, so sorting and filtering compare like with like. Call after isTimestamp. */
const iso = (v: string) => new Date(v).toISOString();
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

type Push = (path: string, message: string, expected?: string, received?: unknown) => void;
type Collect = <T>(prefix: string, check: () => T) => { value: T } | null;

const LEGACY_SCOPE_MAX = 100;

/**
 * A file user's role table (or null after recording its issues): `roles` as checkedRoles checks it (issues on
 * `users[i].roles.<key>`), or, from a file made before 0.36.0, `role` and `collections` mapped as migration 0017 maps them
 * (with the rules of that version: 1 to 100 names, a submitter has them, a manager or admin has none). Never both.
 */
function importedRoles(raw: Record<string, unknown>, p: string, push: Push, collect: Collect): RoleTable | null {
  if (raw.roles !== undefined) {
    if (raw.role !== undefined) {
      push(`${p}.role`, "give roles, or role and collections from a file made before 0.36.0, not both", "roles", raw.role);
      return null;
    }
    if (raw.collections !== undefined) {
      push(`${p}.collections`, "give roles, or role and collections from a file made before 0.36.0, not both", "roles", raw.collections);
      return null;
    }
    return collect(p, () => checkedRoles(raw.roles))?.value ?? null;
  }
  const role = raw.role as UserRole;
  if (!USER_ROLES.includes(role)) {
    push(`${p}.role`, "Invalid role", USER_ROLES.join(" | "), raw.role);
    return null;
  }
  const scope = raw.collections ?? null;
  if (scope === null) {
    if (role === "submitter") push(`${p}.collections`, "a submitter needs the collections it may write to", `a list of 1 to ${LEGACY_SCOPE_MAX} collection names`, null);
    return role === "submitter" ? null : legacyTable(role, null);
  }
  const names = Array.isArray(scope) ? scope : [];
  if (!Array.isArray(scope) || names.length === 0 || names.length > LEGACY_SCOPE_MAX
    || names.some((n) => typeof n !== "string" || !COLLECTION_NAME_RE.test(n))) {
    push(`${p}.collections`, `collections must be null or a list of 1 to ${LEGACY_SCOPE_MAX} collection names`,
      `null (the whole site) or a list of 1 to ${LEGACY_SCOPE_MAX} collection names`, scope);
    return null;
  }
  if (role === "admin" || role === "manager") {
    push(`${p}.collections`, `a${role === "admin" ? "n" : ""} ${role} cannot be limited to collections`, "null", scope);
    return null;
  }
  return legacyTable(role, [...new Set(names as string[])]);
}

/**
 * Import works only into an empty site: no collections and no media, live or trashed. Entries need a collection, so
 * none can exist without one, and nothing sits in the trash either. Users and keys do not count.
 * Throws `conflict` otherwise; writes nothing.
 */
export async function assertEmptySite(ctx: Ctx): Promise<void> {
  const row = await ctx.db
    .prepare("SELECT (SELECT COUNT(*) FROM collections) + (SELECT COUNT(*) FROM media) AS n")
    .first<{ n: number }>();
  if (row && row.n > 0) {
    throw new FemtoError("conflict", "The site is not empty", {
      hint: "Import works only into an empty site. Run femtocms dev --reset (local) or destroy and deploy (production) first.",
    });
  }
}

/**
 * Sizes and MD5s (null when R2 gives none) of the R2 objects `media/<id>` for the given ids. Instead of one `head` per media (a subrequest each, which a big
 * import would run out of), it pages through the `media/` prefix: one `list` call per 1000 stored objects, stopping as
 * soon as every id has been seen. The cost grows with the bucket, not with the import, and stays small for a CMS-sized bucket.
 */
async function r2Files(ctx: Ctx, ids: Set<string>): Promise<Map<string, { size: number; md5: string | null }>> {
  const sizes = new Map<string, { size: number; md5: string | null }>();
  if (ids.size === 0) return sizes;
  const prefix = r2Key("");
  let cursor: string | undefined;
  do {
    const page = await ctx.bucket.list({ prefix, cursor, limit: 1000 });
    for (const o of page.objects) {
      const id = o.key.slice(prefix.length);
      if (ids.has(id)) sizes.set(id, { size: o.size, md5: md5Hex(o) });
    }
    cursor = page.truncated && sizes.size < ids.size ? page.cursor : undefined;
  } while (cursor);
  return sizes;
}

/**
 * Every ledger group must sum within its range once the file is in. The site is empty and every imported entry is live
 * (the export holds no trash), so the lines of the file are the whole ledger. Throws `conflict` naming the first group,
 * in the order its first line appears in the file, that is out of range.
 */
function assertBalances(defs: Map<string, PlannedCollection>, entries: { collection: string; data: Record<string, unknown> }[]): void {
  const sums = new Map<string, { collection: string; group: string | null; sum: number }>();
  for (const e of entries) {
    const d = defs.get(e.collection);
    const l = d && ledgerOf(d.def.fields);
    const line = l && lineOf(l, e.data);
    if (!l || !line) continue;
    const key = `${e.collection}\0${line.group}`;
    const seen = sums.get(key) ?? { collection: e.collection, group: line.group, sum: 0 };
    seen.sum += line.amount;
    sums.set(key, seen);
  }
  for (const { collection, group, sum } of sums.values()) {
    const l = ledgerOf(defs.get(collection)!.def.fields)!;
    const side = l.min !== null && sum < l.min ? `below ${l.min}` : l.max !== null && sum > l.max ? `above ${l.max}` : null;
    if (side === null) continue;
    const who = l.by === null ? "" : ` for ${l.by} "${group}"`;
    throw new FemtoError("conflict", `Import refused: the balance of ${l.field}${who} in ${collection} would be ${sum} (${side}). Nothing was imported`, {
      hint: "Fix the lines of that group in the file, or the collection's balance, and import again.",
    });
  }
}

/** Checks the whole export against the current DB and returns what to write. Throws validation_failed listing every problem; writes nothing. */
async function planImport(ctx: Ctx, data: unknown): Promise<Plan> {
  const issues: Issue[] = [];
  const push = (path: string, message: string, expected?: string, received?: unknown) =>
    issues.push({ path, message, ...(expected !== undefined ? { expected } : {}), ...(received !== undefined ? { received } : {}) });
  /** Runs a check that throws `validation_failed` and records its issues under `prefix` instead; null when it threw. */
  const collect = <T>(prefix: string, check: () => T): { value: T } | null => {
    try {
      return { value: check() };
    } catch (e) {
      if (!(e instanceof FemtoError) || !e.issues) throw e;
      issues.push(...e.issues.map((x) => ({ ...x, path: join(prefix, x.path) })));
      return null;
    }
  };

  if (!isObject(data)) throw invalid([{ path: "data", message: "object required", expected: "femtocms export object", received: data }]);
  if (data.format !== FORMAT) push("format", `format must be "${FORMAT}"`, FORMAT, data.format);
  if (data.version !== 1) push("version", "Only version 1 is supported", "1", data.version);
  for (const key of ["collections", "entries", "media"] as const) {
    if (!Array.isArray(data[key])) push(key, `${key} must be an array`, "array", data[key]);
  }
  if (issues.length) throw invalid(issues);
  const rawCollections = data.collections as unknown[];
  const rawEntries = data.entries as unknown[];
  const rawMedia = data.media as unknown[];

  // --- collections
  const planned: PlannedCollection[] = [];
  const defs = new Map<string, PlannedCollection>();
  rawCollections.forEach((raw, i) => {
    let def: CollectionInput;
    try {
      def = parseCollectionInput(raw, "create", "all"); // an export holds definitions made before 0.24.0 too
    } catch (e) {
      if (!(e instanceof FemtoError) || !e.issues) throw e;
      issues.push(...e.issues.map((x) => ({ ...x, path: join(`collections[${i}]`, x.path) })));
      return;
    }
    if (defs.has(def.name)) {
      push(`collections[${i}].name`, `Duplicate collection name "${def.name}"`);
      return;
    }
    const p = { index: i, def, id: newId("c") };
    defs.set(def.name, p);
    planned.push(p);
  });
  for (const { index, def } of planned) {
    for (const ref of referencedCollections(def.fields)) {
      if (!defs.has(ref.collection)) {
        push(`collections[${index}].${ref.path}`, `Referenced collection "${ref.collection}" is not in the import`);
      }
    }
  }
  const collectionOf = (name: string): { id: string; fields: FieldDef[] } | undefined => {
    const d = defs.get(name);
    return d && { id: d.id, fields: d.def.fields };
  };

  // --- users: upserted by id. A name (NOCASE) another id already holds on the target would fail the unique index.
  const [targetRows, openKeyRows] = await ctx.db.batch([
    ctx.db.prepare("SELECT id, name, roles FROM users"),
    // Users of the target with an active key without limits: the file cannot make them submitters (as users update cannot).
    ctx.db.prepare("SELECT DISTINCT user_id FROM keys WHERE revoked_at IS NULL AND limits IS NULL"),
  ]);
  const targetUsers = targetRows.results as { id: string; name: string; roles: string }[];
  const targetIds = new Set(targetUsers.map((u) => u.id));
  const targetByName = new Map(targetUsers.map((u) => [foldName(u.name), u.id]));
  const unlimitedKeyHolders = new Set((openKeyRows.results as { user_id: string }[]).map((r) => r.user_id));
  /** The table each user has after the import: the file's, else the target's. */
  const roles = new Map(targetUsers.map((u) => [u.id, JSON.parse(u.roles) as RoleTable]));
  /** `invitedBy` of each file user, checked once every file id is known. */
  const invitedBys: { path: string; id: string; invitedBy: string }[] = [];
  const users: PlannedUser[] = [];
  const fileIds = new Set<string>();
  const fileNames = new Map<string, string>(); // folded name -> id
  if (!Array.isArray(data.users)) push("users", "users must be an array", "array", data.users);
  (Array.isArray(data.users) ? (data.users as unknown[]) : []).forEach((raw, i) => {
    const p = `users[${i}]`;
    if (!isObject(raw)) return push(p, "object required", "object", raw);
    const before = issues.length;
    const id = raw.id;
    if (typeof id !== "string" || id === "") push(`${p}.id`, "Invalid user id", "non-empty string", id);
    else if (fileIds.has(id)) push(`${p}.id`, `Duplicate user id "${id}"`);
    else fileIds.add(id);
    const name = checkUserName(raw.name);
    if (!name.ok) push(`${p}.name`, name.message, "1 to 100 characters, no control characters, not starting with u_", raw.name);
    const table = importedRoles(raw, p, push, collect);
    if (raw.canInvite !== undefined && typeof raw.canInvite !== "boolean") push(`${p}.canInvite`, "canInvite must be true or false", "boolean", raw.canInvite);
    const canInvite = raw.canInvite === true && id !== OWNER_ID;
    if (canInvite && table) {
      const problem = canInviteProblem(table);
      if (problem !== null) push(`${p}.canInvite`, problem, "false", raw.canInvite);
    }
    const invitedBy = raw.invitedBy === undefined || raw.invitedBy === null || id === OWNER_ID ? null : raw.invitedBy;
    if (invitedBy !== null && (typeof invitedBy !== "string" || invitedBy === "")) {
      push(`${p}.invitedBy`, "invitedBy must be the id of another user in the file, or null", "user id | null", raw.invitedBy);
    } else if (invitedBy !== null && canInvite) {
      push(`${p}.canInvite`, "a user invited by a delegate cannot hold canInvite", "false", raw.canInvite);
    } else if (invitedBy !== null && typeof id === "string") {
      invitedBys.push({ path: `${p}.invitedBy`, id, invitedBy: invitedBy as string });
    }
    if (table && topRole(table) === "submitter" && typeof id === "string" && id !== OWNER_ID && unlimitedKeyHolders.has(id)) {
      push(`${p}.${raw.roles !== undefined ? "roles" : "role"}`, `User "${id}" has an active key without write limits on this site, so it cannot become a submitter`,
        "revoke that user's keys on this site first");
    }
    if (!isTimestamp(raw.createdAt)) push(`${p}.createdAt`, "A date-time in ISO 8601 format is required", "ISO 8601 datetime string", raw.createdAt);
    if (raw.removedAt !== null && raw.removedAt !== undefined && !isTimestamp(raw.removedAt)) {
      push(`${p}.removedAt`, "A date-time in ISO 8601 format, or null, is required", "ISO 8601 datetime string | null", raw.removedAt);
    }
    if (issues.length > before || typeof id !== "string" || !name.ok || !table) return;
    const folded = foldName(name.name);
    const clash = targetByName.get(folded);
    const other = fileNames.get(folded);
    if (clash !== undefined && clash !== id) {
      push(`${p}.name`, `User name "${name.name}" is already used by "${clash}" on this site; the file gives it to "${id}"`, "a name no other user has");
    } else if (other !== undefined) {
      push(`${p}.name`, `User name "${name.name}" is used by both "${other}" and "${id}" in the file`, "a name no other user has");
    } else {
      fileNames.set(folded, id);
    }
    // The owner is always {"*": "admin"}, without canInvite or invitedBy, and never removed, whatever the file says.
    const owner = id === OWNER_ID;
    const stored: RoleTable = owner ? { "*": "admin" } : table;
    users.push({
      id, name: name.name, roles: rolesJson(stored), canInvite: canInvite ? 1 : 0, invitedBy: invitedBy as string | null,
      createdAt: iso(raw.createdAt as string), removedAt: owner || !raw.removedAt ? null : iso(raw.removedAt as string),
    });
    roles.set(id, stored);
  });
  for (const { path, id, invitedBy } of invitedBys) {
    if (invitedBy === id || !fileIds.has(invitedBy)) {
      push(path, invitedBy === id ? "A user cannot be invited by themselves" : `User "${invitedBy}" is not in the file`, "the id of another user in the file", invitedBy);
    }
  }

  // --- keys: INSERT OR IGNORE, so a key never changes owner; each needs a user from the file or the target
  const keys: PlannedKey[] = [];
  if (!Array.isArray(data.keys)) push("keys", "keys must be an array", "array", data.keys);
  (Array.isArray(data.keys) ? (data.keys as unknown[]) : []).forEach((raw, i) => {
    const p = `keys[${i}]`;
    if (!isObject(raw)) return push(p, "object required", "object", raw);
    const before = issues.length;
    for (const k of ["id", "prefix"] as const) {
      if (typeof raw[k] !== "string" || raw[k] === "") push(`${p}.${k}`, `${k} is required`, "non-empty string", raw[k]);
    }
    if (typeof raw.hash !== "string" || !HASH_RE.test(raw.hash)) push(`${p}.hash`, "Invalid key hash", "SHA-256 as 64 hex characters", "(hidden)");
    if (typeof raw.userId !== "string" || raw.userId === "") push(`${p}.userId`, "userId is required", "non-empty string", raw.userId);
    else if (!fileIds.has(raw.userId) && !targetIds.has(raw.userId)) {
      push(`${p}.userId`, `User "${raw.userId}" is neither in the file nor on this site`, "a user id from users", raw.userId);
    } else if (!mayManageKeysOf(ctx, raw.userId)) {
      // As with keys create: only the owner adds the owner's keys, so another admin cannot become the owner.
      push(`${p}.userId`, "Only the owner can import the owner's keys", "a key of another user (the owner imports the owner's keys)", raw.userId);
    }
    if (!isTimestamp(raw.createdAt)) push(`${p}.createdAt`, "A date-time in ISO 8601 format is required", "ISO 8601 datetime string", raw.createdAt);
    if (raw.revokedAt !== null && raw.revokedAt !== undefined && !isTimestamp(raw.revokedAt)) {
      push(`${p}.revokedAt`, "A date-time in ISO 8601 format, or null, is required", "ISO 8601 datetime string | null", raw.revokedAt);
    }
    let label: string | null = null;
    if (raw.label !== undefined && raw.label !== null) {
      const checked = checkKeyLabel(raw.label);
      if (checked.ok) label = checked.label;
      else push(`${p}.label`, checked.message, "string of at most 64 characters | null", raw.label);
    }
    // Any date-time, a past one too: an expired key stays expired.
    if (raw.expiresAt !== null && raw.expiresAt !== undefined && !isTimestamp(raw.expiresAt)) {
      push(`${p}.expiresAt`, "A date-time in ISO 8601 format, or null, is required", "ISO 8601 datetime string | null", raw.expiresAt);
    }
    const limits = collect(p, () => parseLimits(raw.limits));
    if (limits && typeof raw.userId === "string") {
      // As keys create: the owner's keys have no limits, and a submitter's active key has some (the defaults are not filled in).
      const problem = keyLimitsProblem({ id: raw.userId, roles: roles.get(raw.userId) }, limits.value);
      if (problem === "owner") {
        push(`${p}.limits`, "The owner's keys cannot have write limits", "null", raw.limits);
      } else if (problem === "submitter" && !raw.revokedAt) {
        push(`${p}.limits`, "An active key of a submitter needs write limits", 'limits such as ["5/minute", "100/day"]', raw.limits);
      }
    }
    // Absent (a file from before 0.32.0) is anywhere. A caller with a rule imports no active key wider than its own.
    const where = collect(p, () => (raw.where === undefined ? null : parseWhere(raw.where)));
    if (where && !raw.revokedAt && !withinCaller(ctx, where.value)) {
      push(`${p}.where`, "Your key is limited to some places, so every active key you import must be limited to the same places or fewer");
    }
    if (issues.length > before || !limits || !where) return;
    keys.push({
      id: raw.id as string, userId: raw.userId as string, hash: raw.hash as string, prefix: raw.prefix as string, label,
      createdAt: iso(raw.createdAt as string), revokedAt: raw.revokedAt ? iso(raw.revokedAt as string) : null,
      expiresAt: typeof raw.expiresAt === "string" ? iso(raw.expiresAt) : null,
      limits: limits.value === null ? null : JSON.stringify(limits.value),
      where: where.value === null ? null : JSON.stringify(where.value),
    });
  });

  // --- media (shape only; the files are checked against R2 below)
  const mediaIds = new Map<string, string | null>(); // id -> the collection the file is private to
  const media: PlannedMedia[] = [];
  rawMedia.forEach((raw, i) => {
    const p = `media[${i}]`;
    if (!isObject(raw)) return push(p, "object required", "object", raw);
    const before = issues.length;
    if (typeof raw.id !== "string" || !MEDIA_ID_RE.test(raw.id)) push(`${p}.id`, "Invalid media id", "m_ + 12 chars of [0-9a-z]", raw.id);
    else if (mediaIds.has(raw.id)) push(`${p}.id`, `Duplicate media id "${raw.id}"`);
    else mediaIds.set(raw.id, typeof raw.private === "string" ? raw.private : null);
    if (typeof raw.filename !== "string" || raw.filename === "") push(`${p}.filename`, "filename is required", "string", raw.filename);
    if (typeof raw.mimeType !== "string") push(`${p}.mimeType`, "mimeType is required", "string", raw.mimeType);
    for (const k of ["width", "height"] as const) {
      if (raw[k] !== null && raw[k] !== undefined && !isCount(raw[k])) push(`${p}.${k}`, `${k} must be an integer of 0 or more, or null`, "integer | null", raw[k]);
    }
    if (typeof raw.alt !== "string") push(`${p}.alt`, "alt must be a string", "string", raw.alt);
    // Absent (an export from before 0.28.0) is public; anything but false or the name of a non-public collection of the file
    // is refused, never read as public. An empty string names no collection.
    if (raw.private !== undefined && raw.private !== false) {
      if (typeof raw.private !== "string") push(`${p}.private`, PRIVATE_SHAPE, "false | collection name", raw.private);
      else {
        const owner = defs.get(raw.private);
        if (!owner) push(`${p}.private`, `${NO_COLLECTION(raw.private)} in the file`, "a collection of the file", raw.private);
        else if (owner.def.public) push(`${p}.private`, PUBLIC_COLLECTION(raw.private), "a collection with public: false", raw.private);
      }
    }
    // Absent (an export from before 0.28.0) is none. The uploader may delete the file for good, so it must be a user of the
    // file or of this site, as a key's userId.
    if (raw.createdBy !== null && raw.createdBy !== undefined) {
      if (typeof raw.createdBy !== "string" || raw.createdBy === "") push(`${p}.createdBy`, "createdBy must be a user id, or null", "user id | null", raw.createdBy);
      else if (!fileIds.has(raw.createdBy) && !targetIds.has(raw.createdBy)) {
        push(`${p}.createdBy`, `User "${raw.createdBy}" is neither in the file nor on this site`, "a user id from users, or null", raw.createdBy);
      }
    }
    // Absent is false. The sweep takes only private form uploads, and a public file never becomes private, so a mark on a
    // public file would mean nothing: it is refused, not dropped.
    if (raw.formUpload !== undefined && typeof raw.formUpload !== "boolean") {
      push(`${p}.formUpload`, "formUpload must be true or false", "boolean", raw.formUpload);
    } else if (raw.formUpload === true && typeof raw.private !== "string") {
      push(`${p}.formUpload`, "Only a private file can be a form upload: a form upload made public is ordinary media", "false (the file is public)", raw.formUpload);
    }
    if (!isTimestamp(raw.createdAt)) push(`${p}.createdAt`, "A date-time in ISO 8601 format is required", "ISO 8601 datetime string", raw.createdAt);
    if (issues.length > before) return;
    // Same clean-up as every upload path. `size` of the export is ignored: it comes from R2. The `url` is never read.
    const { filename, mimeType } = cleanFile(raw.filename as string, raw.mimeType as string);
    media.push({
      index: i,
      record: {
        id: raw.id as string, filename, mimeType, size: 0,
        width: (raw.width as number | null | undefined) ?? null, height: (raw.height as number | null | undefined) ?? null,
        alt: raw.alt as string, version: 1, createdAt: iso(raw.createdAt as string),
        private: typeof raw.private === "string" ? raw.private : false, createdBy: (raw.createdBy as string | null | undefined) ?? null, formUpload: raw.formUpload === true,
      },
      md5: null,
    });
  });

  // --- entries
  interface Pending { index: number; collection: string; refs: ValidateResult["refs"] }
  const pending: Pending[] = [];
  const entries: (PlannedEntry & { index: number; collection: string })[] = [];
  const entryIds = new Map<string, string>(); // id -> collection name
  const slugs = new Set<string>();
  const plannedFormer: { collectionId: string; entryId: string; slugs: string[] }[] = [];
  rawEntries.forEach((raw, i) => {
    const p = `entries[${i}]`;
    if (!isObject(raw)) return push(p, "object required", "object", raw);
    const before = issues.length;
    const id = raw.id;
    if (typeof id !== "string" || !ENTRY_ID_RE.test(id)) push(`${p}.id`, "Invalid entry id", "e_ + 12 chars of [0-9a-z]", id);
    else if (entryIds.has(id)) push(`${p}.id`, `Duplicate entry id "${id}"`);
    const c = typeof raw.collection === "string" ? collectionOf(raw.collection) : undefined;
    if (!c) push(`${p}.collection`, `Collection "${String(raw.collection)}" is not in the import`, "collection name", raw.collection);
    const slug = raw.slug ?? null;
    if (slug !== null && (typeof slug !== "string" || !SLUG_RE.test(slug))) {
      push(`${p}.slug`, "Invalid slug", SLUG_RE.source, slug);
    } else if (slug !== null && c) {
      const key = `${c.id}/${slug}`;
      if (slugs.has(key)) push(`${p}.slug`, `Duplicate slug "${slug}" in the import`);
      slugs.add(key);
    }
    const former: string[] = [];
    if (raw.formerSlugs !== undefined) {
      if (!Array.isArray(raw.formerSlugs)) push(`${p}.formerSlugs`, "formerSlugs must be an array of slugs", "array of slugs", raw.formerSlugs);
      else {
        raw.formerSlugs.forEach((f, j) => {
          if (typeof f !== "string" || !SLUG_RE.test(f)) push(`${p}.formerSlugs[${j}]`, "Invalid slug", SLUG_RE.source, f);
          else former.push(f);
        });
      }
    }
    if (c) plannedFormer.push({ collectionId: c.id, entryId: String(id), slugs: former });
    const status = raw.status;
    if (status !== "draft" && status !== "published") push(`${p}.status`, 'status must be "draft" or "published"', "draft | published", status);
    for (const k of ["createdAt", "updatedAt"] as const) {
      if (!isTimestamp(raw[k])) push(`${p}.${k}`, "A date-time in ISO 8601 format is required", "ISO 8601 datetime string", raw[k]);
    }
    for (const k of ["publishedAt", "unpublishAt"] as const) {
      if (raw[k] !== null && raw[k] !== undefined && !isTimestamp(raw[k])) {
        push(`${p}.${k}`, "A date-time in ISO 8601 format, or null, is required", "ISO 8601 datetime string | null", raw[k]);
      }
    }
    for (const k of ["createdBy", "updatedBy"] as const) {
      if (raw[k] !== null && raw[k] !== undefined && (typeof raw[k] !== "string" || raw[k] === "")) {
        push(`${p}.${k}`, `${k} must be a user id, or null`, "user id | null", raw[k]);
      }
    }
    if (raw.reviewRequested !== undefined && typeof raw.reviewRequested !== "boolean") {
      push(`${p}.reviewRequested`, "reviewRequested must be a boolean", "boolean", raw.reviewRequested);
    }
    let normalized: Record<string, unknown> = {};
    if (c && (status === "draft" || status === "published")) {
      const v = validateData(c.fields, raw.data, { enforceRequired: false, ignoreUnknown: false, applyDefaults: false });
      issues.push(...v.issues.map((x) => ({ ...x, path: join(p, x.path) })));
      normalized = v.data;
      pending.push({ index: i, collection: raw.collection as string, refs: v.refs });
    }
    if (typeof id === "string") entryIds.set(id, String(raw.collection));
    if (issues.length > before || !c) return;
    const updatedAt = iso(raw.updatedAt as string);
    const publishedAt = typeof raw.publishedAt === "string" ? iso(raw.publishedAt) : null;
    entries.push({
      index: i, collection: raw.collection as string, id: id as string, collectionId: c.id, slug: slug as string | null,
      status: status as Status, data: normalized, createdAt: iso(raw.createdAt as string), updatedAt,
      // A published entry always has a publication date (as publishEntry guarantees); the export's last update is the best guess.
      publishedAt: publishedAt ?? (status === "published" ? updatedAt : null),
      unpublishAt: typeof raw.unpublishAt === "string" ? iso(raw.unpublishAt) : null,
      createdBy: (raw.createdBy as string | null | undefined) ?? null, updatedBy: (raw.updatedBy as string | null | undefined) ?? null,
      // Only a draft can wait for review; the request time is not exported, so the last update stands in for it.
      reviewRequestedAt: raw.reviewRequested === true && status === "draft" ? updatedAt : null,
    });
  });

  // --- references: only to media and entries in the import (the site is empty)
  for (const { index, collection, refs } of pending) {
    for (const id of refs.media) {
      // A public file, or one private to the entry's own collection (as an entry write allows).
      if (mediaIds.has(id) && (mediaIds.get(id) ?? collection) === collection) continue;
      for (const path of refs.paths.media[id] ?? ["data"]) {
        push(join(`entries[${index}]`, path), "media not found (not in the import, or private to another collection)", "a public media id from the import, or one private to this collection", id);
      }
    }
    for (const ref of refs.entries) {
      const owner = entryIds.get(ref.id);
      if (owner === ref.collection) continue;
      const expected = `entry id in "${ref.collection}" from the import`;
      const message = owner === undefined ? "referenced entry not found (not in the import)" : `referenced entry belongs to "${owner}"`;
      for (const path of refs.paths.entries[`${ref.collection}/${ref.id}`] ?? ["data"]) {
        push(join(`entries[${index}]`, path), message, expected, ref.id);
      }
    }
  }

  // --- unique values: the site is empty, so only the file itself can hold a duplicate
  const seenUnique = new Set<string>();
  for (const e of entries) {
    const c = collectionOf(e.collection);
    if (!c) continue;
    for (const u of uniqueValues(c.fields, e.data)) {
      const key = `${e.collectionId}\0${u.name}\0${typeof u.value}\0${u.value}`;
      if (seenUnique.has(key)) push(`entries[${e.index}].data.${u.name}`, UNIQUE_MESSAGE, UNIQUE_EXPECTED, u.value);
      seenUnique.add(key);
    }
  }

  // --- ledgers: a line with an amount names its group
  for (const e of entries) {
    const c = collectionOf(e.collection);
    if (c) issues.push(...ledgerIssues(c.fields, e.data).map((x) => ({ ...x, path: join(`entries[${e.index}]`, x.path) })));
  }

  // --- single collections hold at most one entry
  for (const d of defs.values()) {
    if (d.def.kind !== "single") continue;
    const imported = entries.filter((e) => e.collectionId === d.id);
    if (imported.length > 1) push(`entries[${imported[imported.length - 1].index}]`, `Single collection "${d.def.name}" can hold at most 1 active entry`);
  }

  // --- what R2 already holds under the imported ids (the CLI uploads the files first)
  const files = await r2Files(ctx, new Set(media.map((m) => m.record.id)));

  // --- every media file must already be in R2 (the CLI uploads them first); the server never fetches one
  for (const m of media) {
    const file = files.get(m.record.id);
    if (file !== undefined) {
      m.record.size = file.size;
      m.md5 = file.md5;
    } else {
      push(
        `media[${m.index}]`,
        `The file of media "${m.record.id}" (${m.record.filename}) is not uploaded. Upload the file first, then import again`,
        "an uploaded file",
      );
    }
  }

  // --- former slugs: a current slug wins, then the first entry that names one; each entry's oldest first (see exportData)
  const formerSlugs: PlannedFormerSlug[] = [];
  const taken = new Set(slugs);
  for (const f of plannedFormer) {
    const kept = f.slugs.filter((slug) => {
      const key = `${f.collectionId}/${slug}`;
      if (taken.has(key)) return false;
      taken.add(key);
      return true;
    });
    for (const slug of kept.reverse()) formerSlugs.push({ collectionId: f.collectionId, slug, entryId: f.entryId });
  }

  if (issues.length) throw invalid(issues, "Invalid import data. Nothing was written");
  assertBalances(defs, entries);
  return { collections: planned, entries, media, users, keys, formerSlugs };
}

/**
 * Deletes the R2 object of every media id in the import, whatever the reason it failed. assertEmptySite has run, so no
 * media row exists and nothing points at these objects; left behind, they would block `destroy` (it removes only the
 * objects that have rows, and a non-empty bucket cannot be deleted). The CLI uploads the files again on a retry.
 */
async function removeImportedObjects(ctx: Ctx, data: unknown): Promise<void> {
  const raw = isObject(data) && Array.isArray(data.media) ? (data.media as unknown[]) : [];
  const keys = raw.flatMap((m) => (isObject(m) && typeof m.id === "string" && MEDIA_ID_RE.test(m.id) ? [r2Key(m.id)] : []));
  for (let i = 0; i < keys.length; i += 1000) await ctx.bucket.delete(keys.slice(i, i + 1000)).catch(() => {});
}

/** One INSERT ... SELECT per chunk of rows: the rows are a JSON array in a single bound parameter, so a big import stays a handful of statements. */
function insertChunks(ctx: Ctx, sql: string, rows: Record<string, unknown>[]): D1PreparedStatement[] {
  const enc = new TextEncoder();
  const out: D1PreparedStatement[] = [];
  let chunk: Record<string, unknown>[] = [];
  let bytes = 0;
  const flush = () => {
    if (chunk.length) out.push(ctx.db.prepare(sql).bind(JSON.stringify(chunk)));
    chunk = [];
    bytes = 0;
  };
  for (const row of rows) {
    const size = enc.encode(JSON.stringify(row)).length;
    if (bytes + size > CHUNK_BYTES) flush();
    chunk.push(row);
    bytes += size;
  }
  flush();
  return out;
}

const J = (key: string) => `json_extract(value, '$.${key}')`;

/** `input` is the request body as it came: `{ data }`, and any other property is refused (after the role checks, files removed). */
export async function importData(ctx: Ctx, input: Record<string, unknown>): Promise<{ collections: number; entries: number; media: number }> {
  // Before the try: a refused child key must not delete the files an admin is uploading for a real import.
  requireTransferCaller(ctx);
  await assertEmptySite(ctx);

  try {
    // The file may hold key hashes, so this is creating keys: a key with limits or an expiry cannot. Inside the try so the
    // files uploaded ahead of the import are removed as on any other refusal.
    requireUnrestrictedKey(ctx);
    assertKnownKeys(input, ["data"]);
    const plan = await planImport(ctx, input.data);
    return await writeImport(ctx, plan);
  } catch (e) {
    await removeImportedObjects(ctx, input.data);
    throw e;
  }
}

async function writeImport(ctx: Ctx, plan: Plan): Promise<{ collections: number; entries: number; media: number }> {
  const now = ctx.now().toISOString();
  const statements: D1PreparedStatement[] = [
    // Users before keys (foreign key). An existing id keeps its created_at; the rest comes from the file (invited_by names a
    // user of the file, checked in the plan).
    ...insertChunks(
      ctx,
      "INSERT INTO users (id, name, roles, can_invite, invited_by, created_at, removed_at) " +
        `SELECT ${J("id")}, ${J("name")}, ${J("roles")}, ${J("canInvite")}, ${J("invitedBy")}, ${J("createdAt")}, ${J("removedAt")} FROM json_each(?) WHERE true ` +
        "ON CONFLICT(id) DO UPDATE SET name = excluded.name, roles = excluded.roles, can_invite = excluded.can_invite, " +
        "invited_by = excluded.invited_by, removed_at = excluded.removed_at",
      plan.users.map((u) => ({ ...u })),
    ),
    ...insertChunks(
      ctx,
      // Counters (key_counts) are never imported: an imported key starts with none.
      "INSERT OR IGNORE INTO keys (id, user_id, hash, prefix, label, created_at, revoked_at, expires_at, limits, where_rule) " +
        `SELECT ${J("id")}, ${J("userId")}, ${J("hash")}, ${J("prefix")}, ${J("label")}, ${J("createdAt")}, ${J("revokedAt")}, ${J("expiresAt")}, ${J("limits")}, ${J("where")} FROM json_each(?)`,
      plan.keys.map((k) => ({ ...k })),
    ),
    ...insertChunks(
      ctx,
      "INSERT INTO collections (id, name, label, description, kind, public, restricted, href, fields, created_at, updated_at, deleted_at) " +
        `SELECT ${J("id")}, ${J("name")}, ${J("label")}, ${J("description")}, ${J("kind")}, ${J("public")}, ${J("restricted")}, ${J("href")}, ${J("fields")}, ${J("now")}, ${J("now")}, NULL ` +
        "FROM json_each(?)",
      plan.collections.map(({ def, id }) => ({
        id, name: def.name, label: def.label ?? null, description: def.description ?? null, kind: def.kind ?? "list",
        public: def.public === false ? 0 : 1, restricted: def.restricted === true ? 1 : 0, href: def.href ?? null, fields: JSON.stringify(def.fields), now,
      })),
    ),
    ...insertChunks(
      ctx,
      "INSERT INTO media (id, filename, mime_type, size, width, height, alt, collection, created_at, created_by, form_upload, deleted_at) " +
        `SELECT ${J("id")}, ${J("filename")}, ${J("mimeType")}, ${J("size")}, ${J("width")}, ${J("height")}, ${J("alt")}, ${J("private")}, ${J("createdAt")}, ${J("createdBy")}, ${J("formUpload")}, NULL ` +
        "FROM json_each(?)",
      plan.media.map((m) => ({ ...m.record, private: m.record.private || null })),
    ),
    // Version 1 of every imported item is the object the CLI uploaded at `media/<id>`.
    ...insertChunks(
      ctx,
      "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, created_by, md5) " +
        `SELECT ${J("id")}, 1, 'media/' || ${J("id")}, ${J("filename")}, ${J("mimeType")}, ${J("size")}, ${J("width")}, ${J("height")}, ${J("createdAt")}, ${J("createdBy")}, ${J("md5")} ` +
        "FROM json_each(?)",
      plan.media.map((m) => ({ ...m.record, createdBy: ctx.user?.id ?? null, md5: m.md5 })),
    ),
    ...insertChunks(
      ctx,
      "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at, unpublish_at, deleted_at, trashed_with, created_by, updated_by, review_requested_at) " +
        `SELECT ${J("id")}, ${J("collectionId")}, ${J("slug")}, ${J("status")}, ${J("data")}, ${J("createdAt")}, ${J("updatedAt")}, ${J("publishedAt")}, ${J("unpublishAt")}, NULL, NULL, ${J("createdBy")}, ${J("updatedBy")}, ${J("reviewRequestedAt")} ` +
        "FROM json_each(?)",
      plan.entries.map(({ id, collectionId, slug, status, data, createdAt, updatedAt, publishedAt, unpublishAt, createdBy, updatedBy, reviewRequestedAt }) => ({
        id, collectionId, slug, status, data: JSON.stringify(data), createdAt, updatedAt, publishedAt, unpublishAt,
        createdBy, updatedBy, reviewRequestedAt,
      })),
    ),
    ...insertChunks(
      ctx,
      "INSERT INTO entry_former_slugs (collection_id, slug, entry_id, replaced_at) " +
        `SELECT ${J("collectionId")}, ${J("slug")}, ${J("entryId")}, ${J("now")} FROM json_each(?)`,
      plan.formerSlugs.map((f) => ({ ...f, now })),
    ),
  ];
  if (statements.length === 0) {
    // D1 would answer "No SQL statements detected"; say what it means instead.
    throw new FemtoError("validation_failed", "The file has nothing to import", {
      issues: [{ path: "data", message: "no collections, entries, media, users or keys" }],
      hint: "There is nothing to import: the site is already as empty as the file. Skip the import, or check that you chose the right export folder.",
    });
  }
  // One transaction: all of it or none of it. Imported entries keep their own updatedAt, so public_seq tells the webhook.
  try {
    const counts = {
      collections: plan.collections.length, entries: plan.entries.length, media: plan.media.length, users: plan.users.length, keys: plan.keys.length,
    };
    await ctx.db.batch([
      ...statements,
      bumpPublicSeq(ctx.db),
      ...logRows(ctx, [{ action: "site.import", targetType: "site", targetId: null, detail: counts }]),
    ]);
  } finally {
    forgetCollections(ctx);
  }
  await syncIndexes(ctx.db);
  return { collections: plan.collections.length, entries: plan.entries.length, media: plan.media.length };
}
