import { assertCanCreate, assertStaffIn } from "./access";
import { logRows, type ActivityRow } from "./activity";
import { balanceAssertion, guardRefusal, ledgerOf, lineOf, touchedGroups, type LineMove } from "./balance";
import { collectionFrom, collectionStatement, definitionGuardOf } from "./collections";
import type { Ctx } from "./context";
import { d1ErrorText } from "./d1";
import { canRead, slugHint, slugTaken, draftRefWarnings, entryActivity, readFacts, type EntryRow } from "./entries";
import { collectionNotFound, entryNotFound, FemtoError, invalid, unknownKeyIssues, type Issue, type ItemError } from "./errors";
import { isObject, newId, SLUG_RE } from "./ids";
import { lookupStatements, noLookups, presentIds, readLookups, type RefLookups } from "./lookups";
import { addedMediaIssues, mediaOfCollectionSql } from "./media-access";
import { pruneStatement, sameContent } from "./revisions";
import { foundBy } from "./role-table";
import type { Collection, Status } from "./types";
import { UNIQUE_EXPECTED, UNIQUE_MESSAGE, uniqueValues } from "./unique";
import { startWrite, storedData, writeStatements, type PlannedWrite, type PlanStart } from "./write-plan";

import { MAX_BATCH_BYTES } from "./batch-limits";

/** The body cap of a batch, on every plan (the CLI keeps each batch under it). */
export { MAX_BATCH_BYTES };

export interface BatchItem {
  id?: string; slug?: string | null; create?: boolean; data?: unknown; status?: Status; publishedAt?: string; unpublishAt?: string | null;
}

export interface BatchResult {
  items: { id: string; slug: string | null; result: "created" | "updated" | "unchanged"; status: Status }[];
  warnings: string[];
}

const KEYS = ["id", "slug", "create", "data", "status", "publishedAt", "unpublishAt"];

export const batchTooLarge = (): FemtoError =>
  new FemtoError("payload_too_large", `A batch body is at most ${MAX_BATCH_BYTES / 1024 / 1024} MB`, {
    hint: "Send fewer items per batch; the CLI's entries batch keeps each batch under the cap for you.",
  });

/** The body of a batch: `{ items: [...] }` with 1 to `maxItems` items. Each item's shape is checked by saveEntries. */
export function parseBatchBody(text: string, maxItems: number): { items: unknown[] } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new FemtoError("bad_request", "Request body is not valid JSON", {
      hint: 'Send a JSON object {"items": [...]} with the header Content-Type: application/json.',
    });
  }
  if (!isObject(body)) {
    throw new FemtoError("bad_request", "Request body must be a JSON object", { hint: 'Send {"items": [...]}.' });
  }
  if (!Array.isArray(body.items)) {
    throw new FemtoError("bad_request", "items must be an array", { hint: 'Send {"items": [...]}: one object per entry to save.' });
  }
  checkBatchCount(body.items.length, maxItems);
  return { items: body.items };
}

/** A batch holds 1 to the site's batch max items: more would have to drop writes, so it is refused, not cut. */
export function checkBatchCount(n: number, maxItems: number): void {
  if (n < 1 || n > maxItems) {
    throw new FemtoError("bad_request", `A batch takes 1 to ${maxItems} items (received ${n})`, {
      hint: `This site takes up to ${maxItems} items per batch. Send them in batches of ${maxItems}; the CLI's entries batch does this for you.`,
    });
  }
}

const ENTRIES_OF = "SELECT e.* FROM entries e JOIN collections c ON c.id = e.collection_id WHERE c.name = ? AND c.deleted_at IS NULL";

const stringsOf = (items: unknown[], key: "id" | "slug"): string[] =>
  [...new Set(items.flatMap((i) => (isObject(i) && typeof i[key] === "string" ? [i[key] as string] : [])))];

/**
 * Round trip 1 after the key: the collection, the live entries the items name by id, the entries holding a slug an item
 * names or sets (trash included, so the item can be told why) and the live entries that had those slugs before. With no
 * items (the body is refused), only the collection.
 */
export function batchReads(db: D1Database, collection: string, items: unknown[]): D1PreparedStatement[] {
  if (items.length === 0) return [collectionStatement(db, collection)];
  const slugs = JSON.stringify(stringsOf(items, "slug"));
  return [
    collectionStatement(db, collection),
    db.prepare(`${ENTRIES_OF} AND e.deleted_at IS NULL AND e.id IN (SELECT value FROM json_each(?))`).bind(collection, JSON.stringify(stringsOf(items, "id"))),
    db.prepare(`${ENTRIES_OF} AND e.slug IN (SELECT value FROM json_each(?))`).bind(collection, slugs),
    db.prepare(
      "SELECT f.slug, f.entry_id, e.status, e.created_by, e.published_at, e.unpublish_at FROM entry_former_slugs f JOIN collections c ON c.id = f.collection_id JOIN entries e ON e.id = f.entry_id " +
        "WHERE c.name = ? AND c.deleted_at IS NULL AND e.deleted_at IS NULL AND f.slug IN (SELECT value FROM json_each(?))",
    ).bind(collection, slugs),
  ];
}

/** The checks of the batch itself, in the single writes' order: the caller, the collection, its kind. */
export function batchCollection(ctx: Ctx, collection: string, reads: D1Result[]): Collection {
  const c = foundBy(ctx, collection, collectionFrom(reads[0]!));
  assertStaffIn(ctx, collection, c);
  if (!c) throw collectionNotFound(collection);
  if (c.kind === "single") {
    throw new FemtoError("bad_request", `Collection "${c.name}" is a single collection, so batch cannot be used`, {
      hint: "For a single collection, use PUT /api/<name>.",
    });
  }
  return c;
}

/** The check of one unique field for every item's value (ledger 13); it must plan onto entries_unique_<field>. */
export const batchUniqueSql = (field: string): string =>
  `SELECT e.id AS id, e.slug AS slug, e.deleted_at AS deleted_at, e.status AS status, e.created_by AS created_by, ` +
  `json_extract(e.data, '$.${field}') AS v FROM entries e ` +
  `WHERE e.collection_id = ? AND json_extract(e.data, '$.${field}') IN (SELECT value FROM json_each(?))`;

const SWAP_HINT = "Another item of this batch moves this value away from the entry that holds it, but items are saved in order, " +
  "so a swap cannot be saved in one batch. Do it in two batches: first move one entry to a temporary value, then set the final values.";

const itemError = (index: number, e: FemtoError): ItemError => ({
  index, code: e.code, message: e.message, ...(e.issues ? { issues: e.issues } : {}), ...(e.hint ? { hint: e.hint } : {}),
});

/** Runs `f`, turning a thrown FemtoError into the item's error. */
function attempt<T>(f: () => T): T | FemtoError {
  try {
    return f();
  } catch (e) {
    if (e instanceof FemtoError) return e;
    throw e;
  }
}

/** The shape of one item: its own properties, before anything is looked up. */
function itemShape(raw: unknown): BatchItem | FemtoError {
  if (!isObject(raw)) {
    return new FemtoError("validation_failed", "Invalid input", {
      issues: [{ path: "", message: "an item must be a JSON object", expected: "object", received: raw }],
    });
  }
  if (raw.id !== undefined && raw.create === true) {
    return new FemtoError("bad_request", "create cannot be used with id", { hint: 'To create an entry, name it by slug with "create": true.' });
  }
  const issues = unknownKeyIssues(raw, KEYS);
  if (raw.create !== undefined && typeof raw.create !== "boolean") {
    issues.push({ path: "create", message: "create must be true or false", expected: "boolean", received: raw.create });
  }
  if (raw.id !== undefined && typeof raw.id !== "string") {
    issues.push({ path: "id", message: "id must be a string", expected: "string", received: raw.id });
  }
  if (raw.status !== undefined && raw.status !== "draft" && raw.status !== "published") {
    issues.push({ path: "status", message: 'status must be "draft" or "published"', expected: "draft | published", received: raw.status });
  }
  if (issues.length) return new FemtoError("validation_failed", "Invalid input", { issues });
  if (raw.id === undefined && (raw.slug === undefined || raw.slug === null)) {
    return new FemtoError("bad_request", "An item must name its entry by id or slug", {
      hint: 'Add "id" to change an existing entry, or "slug" (with "create": true to create the entry when no entry has that slug).',
    });
  }
  if (raw.id === undefined && (typeof raw.slug !== "string" || !SLUG_RE.test(raw.slug))) {
    return new FemtoError("validation_failed", "Invalid input", {
      issues: [{ path: "slug", message: "invalid slug", expected: SLUG_RE.source, received: raw.slug }],
    });
  }
  return raw as BatchItem;
}

/** An item after its target is known: the entry it changes (null for a create) and its planned write. */
interface Slot { index: number; item: BatchItem; row: EntryRow | null; id: string; plan?: PlanStart; slug?: string | null }

/**
 * Saves `items` (the parsed body) in `collection`, all or nothing. `reads` are the results of `batchReads` (after the
 * caller's key). Each item gets exactly the checks and errors of the single write it stands for; any failing item fails
 * the batch (422 `validation_failed` with `items`). Then one check batch for all items and one write batch.
 */
export async function saveEntries(ctx: Ctx, collection: string, items: unknown[], reads: D1Result[]): Promise<BatchResult> {
  const c = batchCollection(ctx, collection, reads);
  const rows = (r: D1Result | undefined) => (r?.results ?? []) as EntryRow[];
  const byId = new Map(rows(reads[1]).map((r) => [r.id, r]));
  const bySlug = new Map(rows(reads[2]).filter((r) => r.slug !== null).map((r) => [r.slug!, r]));
  // An entry the caller cannot read (a contributor and another's draft) is not there for an item (canRead).
  type Facts = Parameters<typeof readFacts>[0];
  const readable = (r: Facts) => canRead(ctx, c, readFacts(r));
  const former = new Map(((reads[3]?.results ?? []) as (Facts & { slug: string; entry_id: string })[])
    .filter(readable).map((r) => [r.slug, r.entry_id]));
  const errors = new Map<number, FemtoError>();
  const slots: Slot[] = [];

  // Shape, the create permission, the target.
  items.forEach((raw, index) => {
    const item = itemShape(raw);
    if (item instanceof FemtoError) return void errors.set(index, item);
    const create = item.create === true;
    if (create) {
      const denied = attempt(() => assertCanCreate(ctx, item.status ?? "draft", c.name));
      if (denied instanceof FemtoError) return void errors.set(index, denied);
    }
    if (item.id !== undefined) {
      const row = byId.get(item.id);
      if (!row || !readable(row)) return void errors.set(index, entryNotFound(c.name, item.id));
      return void slots.push({ index, item, row, id: row.id });
    }
    const slug = item.slug as string;
    const row = bySlug.get(slug);
    // Readable first, a trashed holder included: another's draft in the trash is not told of as being in the trash.
    if (row && !readable(row)) {
      return void errors.set(index, create ? slugTaken(c, slug, slugHint(ctx, c, row)) : entryNotFound(c.name, slug));
    }
    if (row?.deleted_at) return void errors.set(index, slugTaken(c, slug, slugHint(ctx, c, row)));
    if (row) return void slots.push({ index, item, row, id: row.id });
    if (create) return void slots.push({ index, item, row: null, id: newId("e") });
    const was = former.get(slug);
    errors.set(index, new FemtoError("not_found", `Entry "${slug}" not found in collection "${c.name}"`, {
      hint: `No entry has the slug "${slug}". To create a new entry with it, add "create": true to the item.` +
        (was ? ` "${slug}" is a former slug of entry ${was}: to change that entry, name it by its id.` : ""),
    }));
  });

  // The same entry twice.
  const named = new Map<string, number[]>();
  for (const s of slots) if (s.row) named.set(s.id, [...(named.get(s.id) ?? []), s.index]);
  for (const list of named.values()) {
    if (list.length < 2) continue;
    for (const i of list) {
      errors.set(i, new FemtoError("bad_request", `The batch names this entry more than once (${list.map((n) => `items[${n}]`).join(", ")})`, {
        hint: "Put the changes into one item.",
      }));
    }
  }

  // The row-dependent permissions, parsing, validation, the merge (no D1 call).
  const planned: Slot[] = [];
  for (const s of slots) {
    if (errors.has(s.index)) continue;
    const { item } = s;
    const plan = attempt(() => s.row
      ? startWrite(ctx, c, s.row, {
        op: "edit", status: item.status,
        patch: {
          data: item.data, slug: item.id !== undefined ? item.slug : undefined, publishedAt: item.publishedAt, unpublishAt: item.unpublishAt,
        },
      })
      : startWrite(ctx, c, null, {
        op: "create", id: s.id,
        input: { data: item.data, slug: item.slug, status: item.status, publishedAt: item.publishedAt, unpublishAt: item.unpublishAt },
      }));
    if (plan instanceof FemtoError) {
      errors.set(s.index, plan);
      continue;
    }
    s.plan = plan;
    // The slug the entry ends with, when it is a valid one (an invalid slug is the item's own error).
    const sets = item.id !== undefined && Object.hasOwn(item, "slug");
    s.slug = !sets ? s.row?.slug ?? (item.slug as string) : typeof item.slug === "string" && SLUG_RE.test(item.slug) ? item.slug : null;
    planned.push(s);
  }

  // Round trip 2: the references and media of every item, and one unique statement per unique field.
  const uniqueFields = c.fields.filter((f) => f.unique === true).map((f) => f.name);
  const wanted = new Map<string, unknown[]>(uniqueFields.map((f) => [f, []]));
  const media: string[] = [];
  const entries: string[] = [];
  for (const s of planned) {
    const p = s.plan!;
    if (p.refs) {
      media.push(...p.refs.media);
      entries.push(...p.refs.entries.map((r) => r.id));
    }
    if (!p.store) continue;
    entries.push(...presentIds(c.fields, p.store.data).entries); // the references a published result may warn about
    for (const u of uniqueValues(c.fields, p.store.data)) wanted.get(u.name)!.push(u.value);
  }
  const uniqueAsked = uniqueFields.filter((f) => wanted.get(f)!.length > 0);
  const lookupsAsked = media.length > 0 || entries.length > 0;
  let lookups: RefLookups = noLookups();
  const holders = new Map<string, { id: string; slug: string | null; deleted_at: string | null; status: Status; created_by: string | null; v: unknown }[]>();
  if (planned.length && (lookupsAsked || uniqueAsked.length)) {
    const results = await ctx.db.batch([
      ...(lookupsAsked ? lookupStatements(ctx.db, { media, entries, users: [] }, mediaOfCollectionSql(c.name)) : []),
      ...uniqueAsked.map((f) => ctx.db.prepare(batchUniqueSql(f)).bind(c.id, JSON.stringify(wanted.get(f)))),
    ]);
    if (lookupsAsked) lookups = readLookups(results.slice(0, 3));
    uniqueAsked.forEach((f, i) => holders.set(f, (results[(lookupsAsked ? 3 : 0) + i]!.results) as never));
  }

  // What each planned item ends with, for the checks inside the batch.
  const byEntry = new Map(planned.filter((s) => s.row).map((s) => [s.id, s]));
  const endValue = (s: Slot, f: string): unknown => (s.plan!.store ? s.plan!.store.data[f] : undefined);
  const key = (v: unknown) => JSON.stringify(v);
  const groups = new Map<string, number[]>(); // "slug\0<slug>" or "<field>\0<value>" -> item indexes
  const add = (k: string, i: number) => groups.set(k, [...(groups.get(k) ?? []), i]);
  for (const s of planned) {
    if (s.slug) add(`slug\u0000${s.slug}`, s.index);
    if (s.plan!.store) for (const u of uniqueValues(c.fields, s.plan!.store.data)) add(`${u.name}\u0000${key(u.value)}`, s.index);
  }
  const othersWith = (k: string, i: number) => (groups.get(k) ?? []).filter((n) => n !== i);

  // The holders of each unique value, by field and value key (built once: comparing every item with every holder was
  // O(n²) JSON.stringify, most of a 1,000-item batch's CPU).
  type Holder = { id: string; slug: string | null; deleted_at: string | null; status: Status; created_by: string | null; v: unknown };
  const heldBy = new Map<string, Map<string, Holder[]>>();
  for (const [f, list] of holders) {
    const byValue = new Map<string, Holder[]>();
    for (const h of list) {
      const k = key(h.v);
      const l = byValue.get(k);
      if (l) l.push(h);
      else byValue.set(k, [h]);
    }
    heldBy.set(f, byValue);
  }

  const writes = new Map<number, PlannedWrite>();
  for (const s of planned) {
    const p = s.plan!;
    const swaps: Issue[] = [];
    // Unique values another entry holds; an entry this batch also saves is judged by the checks below.
    const unique = p.store ? uniqueValues(c.fields, p.store.data).map((u) => {
      const held = (heldBy.get(u.name)?.get(key(u.value)) ?? []).filter((h) => h.id !== s.id);
      const outside = held.filter((h) => {
        const other = byEntry.get(h.id);
        if (!other || !other.plan!.store) return true;
        if (key(endValue(other, u.name)) !== key(u.value)) {
          swaps.push({ path: `data.${u.name}`, message: UNIQUE_MESSAGE, expected: UNIQUE_EXPECTED, received: u.value });
        }
        return false;
      });
      return { results: outside.slice(0, 1) } as unknown as D1Result;
    }) : [];
    const done = p.finish({ lookups, unique });
    const inBatch: Issue[] = [];
    if (s.slug) {
      const others = othersWith(`slug\u0000${s.slug}`, s.index);
      if (others.length) {
        inBatch.push({
          path: "slug", message: `already used by another item of this batch (items[${others[0]}])`, expected: "a slug no other entry has", received: s.slug,
        });
      }
    }
    if (p.store) {
      for (const u of uniqueValues(c.fields, p.store.data)) {
        const others = othersWith(`${u.name}\u0000${key(u.value)}`, s.index);
        if (others.length) {
          inBatch.push({
            path: `data.${u.name}`, message: `already used by another item of this batch (items[${others[0]}])`, expected: UNIQUE_EXPECTED, received: u.value,
          });
        }
      }
    }
    if (done instanceof FemtoError) {
      errors.set(s.index, done);
      continue;
    }
    if (inBatch.length) {
      errors.set(s.index, new FemtoError("validation_failed", "Invalid input", {
        issues: inBatch, hint: "Each item must end with its own slug and its own unique values.",
      }));
      continue;
    }
    if (swaps.length) {
      errors.set(s.index, new FemtoError("validation_failed", "Invalid input", { issues: swaps, hint: SWAP_HINT }));
      continue;
    }
    // A slug the entry takes that another entry holds now (the database's UNIQUE constraint only fires in a race).
    const to = done.change.slug;
    const holder = to !== null && to !== (s.row?.slug ?? null) ? bySlug.get(to) : undefined;
    if (holder && holder.id !== s.id) {
      const other = byEntry.get(holder.id);
      errors.set(s.index, slugTaken(c, to!, other && other.slug !== to ? SWAP_HINT : slugHint(ctx, c, holder)));
      continue;
    }
    writes.set(s.index, done);
  }

  // The files private to the collection that the items add, all in one check (no query when none is added): an item
  // adding one its writer may not open fails as with a missing file.
  const ready = planned.filter((s) => writes.has(s.index));
  const adds = await addedMediaIssues(ctx, c, ready.map((s) => {
    const w = writes.get(s.index)!;
    return { before: w.row && storedData(w.row), after: w.change.data };
  }));
  ready.forEach((s, n) => {
    if (adds[n]!.length) errors.set(s.index, invalid(adds[n]!));
  });

  if (errors.size) {
    const failed = [...errors.entries()].sort(([a], [b]) => a - b).map(([i, e]) => itemError(i, e));
    throw new FemtoError("validation_failed", `${failed.length} of ${items.length} items cannot be saved, so nothing was saved`, {
      hint: "Fix the items listed in error.items (index counts from 0) and send the whole batch again.",
      issues: failed.flatMap((f) => f.issues?.length
        ? f.issues.map((i) => ({ ...i, path: i.path === "" ? `items[${f.index}]` : `items[${f.index}].${i.path}` }))
        : [{ path: `items[${f.index}]`, message: f.hint ?? f.message }]),
      items: failed,
    });
  }

  // Round trip 3: one write batch, in item order; unchanged items write nothing.
  const answer: BatchResult["items"] = [];
  const statements: D1PreparedStatement[] = [];
  const updated: string[] = [];
  const logged: ActivityRow[] = [];
  const ledger = ledgerOf(c.fields);
  const moves: LineMove[] = [];
  for (const s of planned) {
    const w = writes.get(s.index)!;
    const unchanged = w.row !== null && sameContent(w.row, w.change);
    answer.push({ id: w.id, slug: w.change.slug, result: w.row === null ? "created" : unchanged ? "unchanged" : "updated", status: w.change.status });
    if (unchanged) continue;
    // `changed`: compared once here; the statement builder does not compare again.
    statements.push(...writeStatements(ctx, c, w, { prune: false, assert: true, changed: w.row !== null ? true : undefined }).statements);
    if (w.row) updated.push(w.id);
    logged.push(entryActivity(c, w));
    if (ledger) moves.push({ index: s.index, before: w.row && lineOf(ledger, storedData(w.row)), after: lineOf(ledger, w.change.data) });
  }
  if (updated.length) statements.push(pruneStatement(ctx, updated));
  // The balance is judged by the batch's end state: one check, after every write, of each group any item touches.
  const touched = touchedGroups(moves);
  if (ledger && touched.length) statements.push(balanceAssertion(ctx.db, c.id, ledger, touched));
  // Every check used the definition read in round trip 1: the batch fails if a collection update landed since.
  if (statements.length) statements.push(definitionGuardOf(ctx.db, c));
  // The batch is all or nothing (each write is asserted), so the log needs no guard: one statement for every item. It
  // comes last, after every assertion (its retention DELETE resets changes()).
  statements.push(...logRows(ctx, logged));
  if (statements.length) {
    try {
      await ctx.db.batch(statements);
    } catch (e) {
      throw (await guardRefusal(ctx, e, c, ledger, moves)) ?? (await writeFailure(ctx, e, planned.map((s) => ({ index: s.index, w: writes.get(s.index)! }))));
    }
  }

  return { items: answer, warnings: batchWarnings(c, planned.map((s) => writes.get(s.index)!), planned.map((s) => s.index), lookups, ctx) };
}

/** Added to the hint of a busy write batch: resending is safe because every item names its entry. */
export const BATCH_RESEND_HINT = "The batch may have been saved. Sending the same batch again is safe: each item names its entry by id or slug, " +
  "and items already saved come back unchanged.";

const texts = (e: unknown): string =>
  e instanceof Error ? d1ErrorText(e) : String(e);

const batchDidNotFinish = () =>
  new FemtoError("payload_too_large", "The batch did not finish in one database batch, so nothing was saved", {
    hint: "Send fewer items per batch (or smaller items), then send the rest in further batches. Nothing of this batch was " +
      "written, so sending the same items again is safe.",
  });

/**
 * The error of a failed write batch (D1 rolled all of it back). A guard that did not hold (the assertion's malformed JSON)
 * or a UNIQUE constraint means an entry changed after the check: 409, naming the items whose entry is no longer as it was
 * read (one read by id; skipped if it fails). A busy database keeps its 503, with the resend hint. Any other D1 failure
 * is a payload_too_large that says nothing was saved.
 */
async function writeFailure(ctx: Ctx, e: unknown, writes: { index: number; w: PlannedWrite }[]): Promise<unknown> {
  if (e instanceof FemtoError && e.code === "unavailable") {
    return new FemtoError("unavailable", e.message, { retrySafe: e.retrySafe, hint: `${e.hint ?? ""} ${BATCH_RESEND_HINT}`.trim() });
  }
  if (!/malformed JSON|UNIQUE constraint failed/i.test(texts(e))) {
    // Already explained (a Cloudflare limit, ...): as it is. Anything else D1 refused (its time limit, a size limit) undid
    // the whole batch: say so, instead of a bare 500 that leaves the caller guessing.
    if (e instanceof FemtoError) return e;
    console.error("entries batch: the write batch failed", e);
    return batchDidNotFinish();
  }
  let items: ItemError[] = [];
  const updates = writes.filter((x) => x.w.row !== null);
  try {
    const { results } = await ctx.db
      .prepare("SELECT * FROM entries WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(updates.map((x) => x.w.id))).all<EntryRow>();
    const now = new Map(results.map((r) => [r.id, r]));
    const same = (a: EntryRow, b: EntryRow | undefined) => b !== undefined && b.deleted_at === null &&
      (["status", "data", "slug", "published_at", "unpublish_at", "updated_at"] as const).every((k) => a[k] === b[k]);
    items = updates.filter((x) => !same(x.w.row!, now.get(x.w.id))).map((x) => ({
      index: x.index, code: "conflict" as const, message: "The entry changed while the batch was being saved",
      hint: "Read this entry again, then send the batch again.",
    }));
  } catch {
    // The items stay unnamed.
  }
  return new FemtoError("conflict", "An entry changed while the batch was being saved, so nothing was saved", {
    hint: "Read the entries again and send the batch again.", ...(items.length ? { items } : {}),
  });
}

/**
 * Draft-reference warnings against the state after the batch: an entry the batch publishes or unpublishes is looked at
 * with its new status and dates. Each text names the item.
 */
function batchWarnings(c: Collection, writes: PlannedWrite[], indexes: number[], lookups: RefLookups, ctx: Ctx): string[] {
  // No public page shows an entry of a collection that is not public, so nothing there is a page that shows too little.
  if (!c.public) return [];
  const after = new Map(lookups.entries);
  for (const w of writes) {
    const e = after.get(w.id);
    if (e) after.set(w.id, { ...e, status: w.change.status, publishedAt: w.change.publishedAt, unpublishAt: w.change.unpublishAt });
  }
  const lk: RefLookups = { ...lookups, entries: after };
  const now = ctx.now().toISOString();
  return writes.flatMap((w, n) => w.change.status === "published" && w.refs
    ? draftRefWarnings(w.refs, lk, now, w.id).map((t) => `items[${indexes[n]}] (${w.change.slug ?? w.id}): ${t}`)
    : []);
}
