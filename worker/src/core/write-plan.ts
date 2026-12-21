import { assertCanEdit, assertCanPublish } from "./access";
import { ledgerIssues } from "./balance";
import type { Ctx } from "./context";
import type { EntryInput, EntryPatch, EntryRow } from "./entries";
import { FemtoError, invalid, type Issue } from "./errors";
import { isObject, SLUG_RE } from "./ids";
import type { RefLookups } from "./lookups";
import { acceptMatches } from "./media";
import { revisionStatements } from "./revisions";
import { holderReadable, roleIn } from "./role-table";
import type { Collection, FieldDef, Status } from "./types";
import { uniqueGuard, uniqueIssues, type HolderReadable } from "./unique";
import { validateData, type ValidateResult } from "./validate";

/**
 * One write of one entry, as the planner takes it. `edit` is PATCH; with `status` it is the batch's combined item (the
 * data merged and the status changed in one save). `put` is PUT on a single collection's existing entry.
 */
export type WriteOp =
  | { op: "create"; input: EntryInput; id: string }
  | { op: "edit"; patch: EntryPatch; status?: Status }
  | { op: "publish"; publishedAt?: string; unpublishAt?: string | null }
  | { op: "unpublish" }
  | { op: "put"; data: unknown; status?: Status };

/** The content a save leaves on the entry. */
export interface Change {
  data: Record<string, unknown>; status: Status; slug: string | null; publishedAt: string | null; unpublishAt: string | null;
}

/** What the check of a write read: the lookups covering its refs, and the results of `uniqueStatements` for `store`. */
export interface Checked { lookups: RefLookups; unique: D1Result[] }

/**
 * A write after the checks that need no D1 call. The caller looks up `refs` and the unique values of `store` (null when
 * the write already failed, so no unique value is checked), then `finish` gives the write's error or its save.
 */
export interface PlanStart {
  refs: ValidateResult["refs"] | undefined;
  store: { data: Record<string, unknown>; selfId: string } | null;
  finish(checked: Checked): PlannedWrite | FemtoError;
}

/**
 * A checked save. `row` is null for a create. `refs` are those of the whole resulting data (a published result warns about
 * those the public cannot see). `checked` is null for the one write that checks nothing (unpublish): no unique guard.
 * `at` is the time the write was planned (a create's timestamps).
 */
export interface PlannedWrite {
  id: string; row: EntryRow | null; change: Change; refs: ValidateResult["refs"] | undefined; checked: RefLookups | null; at: string;
}

export const owned = (row: EntryRow) => ({ status: row.status, createdBy: row.created_by });
export const storedData = (row: EntryRow) => JSON.parse(row.data) as Record<string, unknown>;

function parseSlug(slug: unknown): { value: string | null; issues: Issue[] } {
  if (slug === null || slug === undefined) return { value: null, issues: [] };
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    return { value: null, issues: [{ path: "slug", message: "invalid slug", expected: SLUG_RE.source, received: slug }] };
  }
  return { value: slug, issues: [] };
}

/** A date-time entry property (`publishedAt`, `unpublishAt`), normalized to UTC; null and undefined give null. */
function parseDateTime(v: unknown, name: "publishedAt" | "unpublishAt"): { value: string | null; issues: Issue[] } {
  if (v === undefined || v === null) return { value: null, issues: [] };
  const r = validateData([{ name, type: "datetime" }], { [name]: v }, { enforceRequired: false });
  return {
    value: (r.data[name] as string | undefined) ?? null,
    issues: r.issues.map(i => ({ ...i, path: name })),
  };
}
const parsePublishedAt = (v: unknown) => parseDateTime(v, "publishedAt");
const parseUnpublishAt = (v: unknown) => parseDateTime(v, "unpublishAt");

/** unpublishAt must come after publishedAt, or the entry would be hidden before (or as soon as) it appears. */
export function windowIssues(publishedAt: string | null, unpublishAt: string | null): Issue[] {
  if (publishedAt === null || unpublishAt === null || unpublishAt > publishedAt) return [];
  return [{
    path: "unpublishAt", message: `must be later than publishedAt (${publishedAt})`,
    expected: `a date-time after ${publishedAt}, or null`, received: unpublishAt,
  }];
}
/** Publishing with an unpublishAt already behind us would report "published" for an entry nobody can see. */
function passedIssues(unpublishAt: string | null, now: string): Issue[] {
  if (unpublishAt === null || unpublishAt > now) return [];
  return [{ path: "unpublishAt", message: `has already passed (${unpublishAt})`, expected: `a date-time after ${now}, or null`, received: unpublishAt }];
}
/** The publish checks of the dates: the window, then (when it holds) an unpublishAt that has passed. */
const publishDateIssues = (publishedAt: string | null, unpublishAt: string | null, now: string): Issue[] => {
  const window = windowIssues(publishedAt, unpublishAt);
  return [...window, ...(window.length ? [] : passedIssues(unpublishAt, now))];
};

export const NOT_IMAGE = "media is not an image";
export const NOT_IMAGE_HINT = `An image field takes images only: pick an image. Only if the field is meant to hold other files too, make it a "file" field (collections update, or update_collection over MCP).`;
const WINDOW_HINT = "Set unpublishAt later than publishedAt and than now, or clear it with null.";
export const invalidWindow = (issues: Issue[]): FemtoError =>
  issues.some((i) => i.path === "unpublishAt") && issues.every((i) => i.path === "unpublishAt")
    ? new FemtoError("validation_failed", "Invalid input", { issues, hint: WINDOW_HINT })
    : issues.some((i) => i.message === NOT_IMAGE)
      ? new FemtoError("validation_failed", "Invalid input", { issues, hint: NOT_IMAGE_HINT })
      : invalid(issues);

/**
 * Media / referenced entries in `refs` that do not exist (or are trashed, or live in the wrong collection), from lookups that cover them.
 * `closed`: the caller may not open private files (a submitter), so an issue about one shows its id, never its type, name or size.
 */
export function refIssues(refs: ValidateResult["refs"], lk: RefLookups, closed = false): Issue[] {
  const issues: Issue[] = [];
  const at = (paths: string[] | undefined, message: string, expected: string, received: string) => {
    for (const path of paths ?? ["data"]) issues.push({ path, message, expected, received });
  };
  for (const id of refs.media) {
    if (!lk.media.has(id)) at(refs.paths.media[id], "media not found (missing, in the trash, or private to another collection)", "a public media id, or one private to this collection", id);
  }
  // The type rule: an image field takes images only; a file field takes any file, limited by its `accept`.
  for (const use of refs.uses) {
    const m = lk.media.get(use.id);
    if (!m) continue; // reported above
    const hidden = closed && m.private !== false;
    if (use.kind === "image" && !m.mimeType.startsWith("image/")) {
      issues.push({ path: use.path, message: NOT_IMAGE, expected: "image media id", received: hidden ? use.id : m.mimeType });
    } else if (use.kind === "file" && use.accept && !acceptMatches(use.accept, m.mimeType, m.filename)) {
      issues.push({
        path: use.path, message: `media does not match the field's accept list (${use.accept.join(", ")})`,
        expected: `media of type ${use.accept.join(" or ")}`, received: hidden ? use.id : `${m.mimeType} (${m.filename})`,
      });
    }
    if (use.maxSize !== undefined && m.size > use.maxSize) {
      issues.push({
        path: use.path, message: `media is larger than the field's maxSize (${use.maxSize} bytes)`,
        expected: `media of at most ${use.maxSize} bytes`, received: hidden ? use.id : `${m.size} bytes`,
      });
    }
  }
  for (const ref of refs.entries) {
    const row = lk.entries.get(ref.id);
    const paths = refs.paths.entries[`${ref.collection}/${ref.id}`];
    const expected = `existing entry id in "${ref.collection}"`;
    if (!row || row.entryDeleted || row.collectionDeleted) at(paths, "referenced entry not found (missing or in trash)", expected, ref.id);
    else if (row.collection !== ref.collection) at(paths, `referenced entry belongs to "${row.collection}"`, expected, ref.id);
  }
  return issues;
}

/**
 * The fields a stored value holds that the definition no longer has, for a warning: top-level keys not defined, then
 * for each defined `list` whose stored value is an array, the sub-keys of its object items not defined (`list.sub`).
 * Distinct, in data key order.
 */
export function goneFields(fields: FieldDef[], data: Record<string, unknown>): string[] {
  const gone = new Set<string>();
  for (const [key, value] of Object.entries(data)) {
    const f = fields.find(d => d.name === key);
    if (!f) gone.add(key);
    else if (f.type === "list" && Array.isArray(value)) {
      const sub = new Set((f.fields ?? []).map(s => s.name));
      for (const item of value) {
        if (isObject(item)) for (const k of Object.keys(item)) if (!sub.has(k)) gone.add(`${key}.${k}`);
      }
    }
  }
  return [...gone];
}

const needRow = (row: EntryRow | null, op: string): EntryRow => {
  if (!row) throw new Error(`write planner: ${op} needs the entry`);
  return row;
};

/**
 * Plans one write of `row` (null for a create): the role checks that need the row (they throw `forbidden`), parsing,
 * validation, the merge and the date windows. No D1 call. The caller's earlier checks stay its own: the
 * role checks that need no row (assertStaffIn, assertCanCreate, assertCanPublish on publish and unpublish) and the target.
 */
export function startWrite(ctx: Ctx, c: Collection, row: EntryRow | null, op: WriteOp): PlanStart {
  const now = ctx.now().toISOString();
  const readable = holderReadable(ctx, c.name);
  switch (op.op) {
    case "create": return startCreate(c, op.input, op.id, now, roleIn(ctx, c.name) === "submitter", readable);
    case "edit": return startEdit(ctx, c, needRow(row, op.op), op.patch, op.status, now, readable);
    case "publish": return startPublish(c, needRow(row, op.op), op, now, readable);
    case "unpublish": {
      const r = needRow(row, op.op);
      const w: PlannedWrite = {
        id: r.id, row: r, refs: undefined, checked: null, at: now,
        change: { data: storedData(r), status: "draft", slug: r.slug, publishedAt: r.published_at, unpublishAt: r.unpublish_at },
      };
      // Unpublishing does not check the data, so a duplicate from before `unique` never blocks it.
      return { refs: undefined, store: null, finish: () => w };
    }
    case "put": return startPut(ctx, c, needRow(row, op.op), op.data, op.status, now, readable);
  }
}

/**
 * `submitter`: the caller is a submitter, which means two things here. Required fields are checked on a draft too: a submitter's draft is all it ever sends, so it
 * must be whole. The caller may open no private file, so a file's issue names it by id only (see refIssues).
 */
function startCreate(c: Collection, input: EntryInput, id: string, now: string, submitter: boolean, readable: HolderReadable): PlanStart {
  const status: Status = input.status ?? "draft";
  const slug = parseSlug(input.slug);
  const pubAt = parsePublishedAt(input.publishedAt);
  const unpubAt = parseUnpublishAt(input.unpublishAt);
  const v = validateData(c.fields, input.data ?? {}, { enforceRequired: submitter || status === "published" });
  const publishedAt = pubAt.value ?? (status === "published" ? now : null);
  const issues = [
    ...slug.issues, ...pubAt.issues, ...unpubAt.issues, ...(pubAt.issues.length || unpubAt.issues.length ? [] : windowIssues(publishedAt, unpubAt.value)),
    ...v.issues,
  ];
  return {
    refs: v.refs,
    store: issues.length ? null : { data: v.data, selfId: id },
    finish: ({ lookups, unique }) => {
      const all = [...issues, ...refIssues(v.refs, lookups, submitter), ...ledgerIssues(c.fields, v.data)];
      if (all.length) return invalidWindow(all);
      return uniqueIssues(c, v.data, unique, readable) ?? {
        id, row: null, refs: v.refs, checked: lookups, at: now,
        change: { data: v.data, status, slug: slug.value, publishedAt, unpublishAt: unpubAt.value },
      };
    },
  };
}

/**
 * PATCH, and the batch's combined item when `status` changes the entry's status: the merged data is validated once
 * against the resulting status, then the status change applies its own rules (publish time default, window and passed
 * unpublishAt, all references of the data checked as publish checks them; the review flag is cleared by the UPDATE).
 * Errors come in PATCH order (slug and dates, the patch's types and references, the merged data, a ledger line's group,
 * unique values), then the publish checks.
 */
function startEdit(
  ctx: Ctx, c: Collection, row: EntryRow, patch: EntryPatch, status: Status | undefined, now: string, readable: HolderReadable,
): PlanStart {
  assertCanEdit(ctx, owned(row), c.name);
  const result: Status = status ?? row.status;
  const publishes = result === "published" && row.status !== "published";
  if (result !== row.status) assertCanPublish(ctx, c.name);
  const stored = storedData(row);

  const slug = patch.slug === undefined ? { value: row.slug, issues: [] } : parseSlug(patch.slug);
  const pubAt = patch.publishedAt === undefined ? { value: row.published_at, issues: [] } : parsePublishedAt(patch.publishedAt);
  const unpubAt = patch.unpublishAt === undefined ? { value: row.unpublish_at, issues: [] } : parseUnpublishAt(patch.unpublishAt);
  const issues: Issue[] = [...slug.issues, ...pubAt.issues, ...unpubAt.issues];
  if (!pubAt.issues.length && !unpubAt.issues.length) issues.push(...windowIssues(pubAt.value, unpubAt.value));
  // A published entry without a publish time would be hidden from the public for good (see canRead).
  const clearsPublishTime = row.status === "published" && result === "published" && patch.publishedAt === null;
  if (clearsPublishTime) {
    issues.push({ path: "publishedAt", message: "a published entry needs a publish time", expected: "a date-time", received: null });
  }

  // (a) the incoming patch alone: unknown keys and types. Refs are only checked for what is being written.
  let patchData: Record<string, unknown> = {};
  let patchRefs: ValidateResult["refs"] | undefined;
  if (patch.data !== undefined) {
    const p = validateData(c.fields, patch.data, { enforceRequired: false, applyDefaults: false });
    issues.push(...p.issues);
    patchRefs = p.refs;
    if (isObject(patch.data)) patchData = patch.data;
  }

  // (b) merged over stored, schema fields only. Defaults apply on create only, so a field cleared
  // earlier (null, R8) stays absent; raw patch values are merged so the patch's own defaults don't leak in.
  const merged = validateData(c.fields, { ...stored, ...patchData }, {
    enforceRequired: result === "published", ignoreUnknown: true, applyDefaults: false,
  });
  const data = merged.data;
  const known = issues.length === 0 && merged.issues.length === 0;
  const publishedAt = publishes ? (pubAt.value ?? now) : pubAt.value;

  return {
    // Publishing checks every reference of the data (publish_entry does); an edit only those it writes.
    refs: publishes ? merged.refs : patchRefs,
    store: known ? { data, selfId: row.id } : null,
    finish: ({ lookups, unique }) => {
      // Throw order: (a) with the refs it writes, then (b), then a ledger line's group, then unique values, then the publish checks.
      const first = [...issues, ...(patchRefs ? refIssues(patchRefs, lookups) : [])];
      if (first.length) {
        return clearsPublishTime
          ? new FemtoError("validation_failed", "Invalid input", {
            issues: first, hint: "Set a date for publishedAt, or unpublish the entry first.",
          })
          : invalidWindow(first);
      }
      if (merged.issues.length) return invalid(merged.issues);
      const line = ledgerIssues(c.fields, data);
      if (line.length) return invalid(line);
      const u = uniqueIssues(c, data, unique, readable);
      if (u) return u;
      if (publishes) {
        const late = [...publishDateIssues(publishedAt, unpubAt.value, now), ...refIssues(merged.refs, lookups)];
        if (late.length) return invalidWindow(late);
      }
      return {
        id: row.id, row, refs: merged.refs, checked: lookups, at: now,
        change: { data, status: result, slug: slug.value, publishedAt, unpublishAt: unpubAt.value },
      };
    },
  };
}

/**
 * `publishedAt` sets the publication time (a future time schedules the entry); without it an existing one is kept.
 * `unpublishAt` sets when it stops being shown (null clears it); without it the stored one is kept.
 */
function startPublish(
  c: Collection, row: EntryRow, op: { publishedAt?: string; unpublishAt?: string | null }, now: string, readable: HolderReadable,
): PlanStart {
  const stored = storedData(row);
  const pubAt = parsePublishedAt(op.publishedAt);
  const unpubAt = op.unpublishAt === undefined ? { value: row.unpublish_at, issues: [] } : parseUnpublishAt(op.unpublishAt);
  const publishedAt = pubAt.value ?? row.published_at ?? now;
  const v = validateData(c.fields, stored, { enforceRequired: true, ignoreUnknown: true, applyDefaults: false });
  const issues = [
    ...pubAt.issues, ...unpubAt.issues,
    ...(pubAt.issues.length || unpubAt.issues.length ? [] : publishDateIssues(publishedAt, unpubAt.value, now)),
    ...v.issues,
  ];
  const data = v.data;
  return {
    refs: v.refs,
    store: issues.length ? null : { data, selfId: row.id },
    finish: ({ lookups, unique }) => {
      const all = [...issues, ...refIssues(v.refs, lookups), ...ledgerIssues(c.fields, data)];
      if (all.length) return invalidWindow(all);
      return uniqueIssues(c, data, unique, readable) ?? {
        id: row.id, row, refs: v.refs, checked: lookups, at: now,
        change: { data, status: "published", slug: row.slug, publishedAt, unpublishAt: unpubAt.value },
      };
    },
  };
}

/** PUT on a single collection's entry: the edit rule for its status, plus publish to change the status. */
function startPut(
  ctx: Ctx, c: Collection, row: EntryRow, input: unknown, status: Status | undefined, now: string, readable: HolderReadable,
): PlanStart {
  assertCanEdit(ctx, owned(row), c.name);
  if (status !== undefined && status !== row.status) assertCanPublish(ctx, c.name);
  const result = status ?? row.status;
  const v = validateData(c.fields, input, { enforceRequired: result === "published", applyDefaults: false });
  const data = v.data;
  return {
    refs: v.refs,
    store: v.issues.length ? null : { data, selfId: row.id },
    finish: ({ lookups, unique }) => {
      const issues = [...v.issues, ...refIssues(v.refs, lookups)];
      if (issues.length) return invalidWindow(issues);
      return uniqueIssues(c, data, unique, readable) ?? {
        id: row.id, row, refs: v.refs, checked: lookups, at: now,
        change: {
          data, status: result, slug: row.slug,
          publishedAt: row.published_at ?? (result === "published" ? now : null), unpublishAt: row.unpublish_at,
        },
      };
    },
  };
}

/**
 * Former-slug bookkeeping for an entry whose slug goes from `from` to `to`, run in the same batch right after the write:
 * the slug it takes loses its former row (the holder wins), and the slug it leaves points at it. Each statement applies
 * only if the write did (the entry now holds `to`), so a guarded write that changed nothing records nothing.
 */
export function formerSlugStatements(ctx: Ctx, c: Collection, entryId: string, from: string | null, to: string | null): D1PreparedStatement[] {
  if (from === to) return [];
  const applied = "EXISTS (SELECT 1 FROM entries WHERE id = ? AND slug IS ?)";
  const out: D1PreparedStatement[] = [];
  if (to !== null) {
    out.push(ctx.db.prepare(`DELETE FROM entry_former_slugs WHERE collection_id = ? AND slug = ? AND ${applied}`).bind(c.id, to, entryId, to));
  }
  if (from !== null) {
    out.push(ctx.db
      .prepare(
        `INSERT INTO entry_former_slugs (collection_id, slug, entry_id, replaced_at) SELECT ?, ?, ?, ? WHERE ${applied} ` +
          "ON CONFLICT(collection_id, slug) DO UPDATE SET entry_id = excluded.entry_id, replaced_at = excluded.replaced_at",
      )
      .bind(c.id, from, entryId, ctx.now().toISOString(), entryId, to));
  }
  return out;
}

/** Fails (malformed JSON) when the statement before it changed no row, so the whole D1 batch is rolled back. */
const assertChanged = (ctx: Ctx) => ctx.db.prepare("SELECT json(CASE WHEN changes() = 1 THEN '0' ELSE 'x' END)");

/**
 * The statements that save `w`: a create's guarded INSERT, or an update's revision of the stored row (when the content
 * changes) and its guarded UPDATE; then the former-slug bookkeeping. `write` is the index of the INSERT / UPDATE.
 *
 * The UPDATE (and the revision INSERT) only apply while the entry is still exactly `w.row` (status, trash state and
 * content), so a concurrent publish/unpublish cannot be undone and a concurrent edit is never overwritten (not even by a
 * save that changes nothing). A checked write also guards its unique values. `prune: false` leaves the revision pruning
 * to the caller (one statement for many entries); `assert: true` adds a statement right after the write that fails the
 * batch when the write changed no row (and lets the revision INSERT drop its guard, see revisionStatements). `changed`:
 * whether the content changes, when the caller has compared it already (else it is compared here).
 */
export function writeStatements(
  ctx: Ctx, c: Collection, w: PlannedWrite, opts?: { prune?: boolean; assert?: boolean; changed?: boolean },
): { statements: D1PreparedStatement[]; write: number } {
  const ch = w.change;
  const assert = opts?.assert ? [assertChanged(ctx)] : [];
  const user = ctx.user?.id ?? null;
  if (w.row === null) {
    const guard = uniqueGuard(c, ch.data, w.id);
    const insert = ctx.db
      .prepare(
        "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at, unpublish_at, created_by, updated_by) " +
          `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard ? guard.sql : "1"}`,
      )
      .bind(
        w.id, c.id, ch.slug, ch.status, JSON.stringify(ch.data), w.at, w.at, ch.publishedAt, ch.unpublishAt, user, user,
        ...(guard?.binds ?? []),
      );
    return { statements: [insert, ...assert, ...formerSlugStatements(ctx, c, w.id, null, ch.slug)], write: 0 };
  }
  const row = w.row;
  const guard = w.checked ? uniqueGuard(c, ch.data, row.id) : null;
  const revision = revisionStatements(ctx, row, ch, guard, { prune: opts?.prune, changed: opts?.changed, asserted: opts?.assert === true });
  // Publishing answers any review request (CASE); edits and unpublishing leave the flag as it is.
  // updated_by moves only when the content changes, so it keeps naming who wrote what is stored.
  const update = ctx.db
    .prepare(
      "UPDATE entries SET slug = ?, status = ?, data = ?, published_at = ?, unpublish_at = ?, updated_at = ?, " +
        "updated_by = CASE WHEN ? THEN ? ELSE updated_by END, " +
        "review_requested_at = CASE WHEN ? = 'published' THEN NULL ELSE review_requested_at END " +
        "WHERE id = ? AND status = ? AND deleted_at IS NULL AND data = ? AND slug IS ? AND published_at IS ? AND unpublish_at IS ?" +
        (guard ? ` AND ${guard.sql}` : ""),
    )
    .bind(
      ch.slug, ch.status, JSON.stringify(ch.data), ch.publishedAt, ch.unpublishAt, ctx.now().toISOString(),
      revision.length > 0 ? 1 : 0, user, ch.status,
      row.id, row.status, row.data, row.slug, row.published_at, row.unpublish_at,
      ...(guard?.binds ?? []),
    );
  // The revision statements come first, so they see the row as it was before the UPDATE.
  return {
    statements: [...revision, update, ...assert, ...formerSlugStatements(ctx, c, row.id, row.slug, ch.slug)],
    write: revision.length,
  };
}
