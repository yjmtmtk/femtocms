// `entries`: list, balance, stats, batch, get, create, update, delete, publish, unpublish, review requests and revisions.
import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { parse as parseYaml } from "yaml";
import { ApiError, type FemtoClient } from "../client";
import { MAX_BATCH_BYTES } from "../../../worker/src/core/batch-limits";
import { PLAN_CAPS } from "../../../worker/src/core/plan";
import type { ItemError } from "../../../worker/src/core/errors";
import { clean, humanList, items, moreLine, str, totalLine, type Obj } from "../output";
import { RESERVED_COLLECTION_NAMES, isObject } from "../../../worker/src/core/ids";
import type { Collection, FieldDef } from "../../../worker/src/core/types";
import { clientFor, collect, guarded, isJson, messageOption, out, pageQuery } from "./shared";

/** `[collection, idOrSlug]`: commands with two positional arguments take them as a tuple. */
export type EntryRef = [collection: string, id: string];

export function readText(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`Could not read ${what} ${path}: ${(e as Error).message}`);
  }
}

// --- entries ------------------------------------------------------------------------------------

export interface EntriesListOpts {
  limit?: string | number;
  offset?: string | number;
  sort?: string;
  filter?: string[];
  fields?: string;
  expand?: string;
  status?: string;
}

export interface EntryWriteOpts {
  data?: string;
  set?: string[];
  file?: string;
  bodyField?: string;
  slug?: string;
  publish?: boolean;
  publishedAt?: string;
  /** ISO 8601, or "none" to clear it. */
  unpublishAt?: string;
}

/** `--unpublish-at none` clears the date (null); anything else goes to the server as it is. */
const unpublishValue = (v: string | undefined): string | null | undefined => (v === "none" ? null : v);

/** `k=v` -> `filter[k]=v`, `k[op]=v` -> `filter[k][op]=v`. */
function filterQuery(spec: string): [string, string] {
  const m = /^([^[\]=]+)(?:\[([^[\]=]+)\])?=(.*)$/s.exec(spec);
  if (!m) throw new Error(`--filter has an invalid format: "${spec}" (expected k=v or k[op]=v)`);
  const [, key, op, value] = m;
  return [op ? `filter[${key}][${op}]` : `filter[${key}]`, value!];
}

/** Adds each `--filter` to `query` (a later one wins over an earlier one of the same key). */
function addFilters(query: Record<string, string | undefined>, specs: string[] | undefined): void {
  for (const spec of specs ?? []) {
    const [k, v] = filterQuery(spec);
    query[k] = v;
  }
}

/** The entries route of a collection (list, create, a single collection's entry). */
const collectionPath = (collection: string) => `/api/${encodeURIComponent(collection)}`;

export async function entriesList(client: FemtoClient, collection: string, opts: EntriesListOpts): Promise<unknown> {
  const query: Record<string, string | undefined> = {
    ...pageQuery(opts),
    sort: opts.sort,
    fields: opts.fields,
    expand: opts.expand,
    status: opts.status,
    total: "1",
  };
  addFilters(query, opts.filter);
  return client.request("GET", collectionPath(collection), { query });
}

// --- entries balance ----------------------------------------------------------------------------

export interface EntriesBalanceOpts {
  limit?: string | number;
  offset?: string | number;
}

/**
 * `entries balance <collection> [value]`: the sum of the balance field per group (one item per group), or for the one group
 * `value`. The group field is read from the collection, so a value needs the collection to have a balance with `by`.
 */
export async function entriesBalance(
  client: FemtoClient, collection: string, value: string | undefined, opts: EntriesBalanceOpts,
): Promise<unknown> {
  const query: Record<string, string | undefined> = {
    balance: "1",
    ...pageQuery(opts),
  };
  if (value !== undefined) {
    const def = await client.request<{ fields?: { name: string; balance?: { by?: string } }[] }>(
      "GET", `/api/collections/${encodeURIComponent(collection)}`,
    );
    const field = (def?.fields ?? []).find((f) => isObject(f.balance));
    if (!field) throw new Error(`Collection "${collection}" has no balance field`);
    const by = field.balance!.by;
    if (!by) throw new Error(`Collection "${collection}" has one balance for all its lines: leave out the value`);
    query[`filter[${by}]`] = value;
  }
  return client.request("GET", collectionPath(collection), { query });
}

// --- entries stats ------------------------------------------------------------------------------

export interface EntriesStatsOpts {
  filter?: string[];
  status?: string;
}

/**
 * `entries stats <collection> <fields>`: count, sum, avg, min and max of number fields over the entries a list with the same
 * filters and status would match. The field list goes to the server as typed (the server checks it).
 */
export async function entriesStats(client: FemtoClient, collection: string, fields: string, opts: EntriesStatsOpts): Promise<unknown> {
  const query: Record<string, string | undefined> = { stats: fields, status: opts.status };
  addFilters(query, opts.filter);
  return client.request("GET", collectionPath(collection), { query });
}

// --- entries batch -------------------------------------------------------------------------------

/**
 * Splits `items` into batches in order: a batch closes when it holds `maxItems` items, or when the next item would take
 * `JSON.stringify({ items })` over `maxBytes` (UTF-8). An item over the cap by itself goes alone (the server reports it).
 */
export function splitBatches(items: unknown[], maxItems: number, maxBytes: number): unknown[][] {
  const EMPTY = Buffer.byteLength(JSON.stringify({ items: [] }), "utf8");
  const out: unknown[][] = [];
  let batch: unknown[] = [];
  let bytes = EMPTY;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), "utf8") + (batch.length ? 1 : 0); // the comma
    if (batch.length && (batch.length >= maxItems || bytes + size > maxBytes)) {
      out.push(batch);
      batch = [];
      bytes = EMPTY;
    }
    bytes += Buffer.byteLength(JSON.stringify(item), "utf8") + (batch.length ? 1 : 0);
    batch.push(item);
  }
  if (batch.length) out.push(batch);
  return out;
}

async function readStdin(): Promise<string> {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** The site's batch size from GET /api/me (`caps.batch`); without a usable one, the smallest size any site takes. */
async function siteBatchSize(client: FemtoClient): Promise<number> {
  const me = await client.request<{ caps?: { batch?: unknown } }>("GET", "/api/me");
  const n = me?.caps?.batch;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : PLAN_CAPS.free.batch;
}

type BatchAnswer = { items: { result?: string }[]; warnings?: string[] };
const counts = (items: { result?: string }[]) => {
  const n = (r: string) => items.filter((i) => i.result === r).length;
  return `${n("created")} created, ${n("updated")} updated, ${n("unchanged")} unchanged`;
};
const range = (from: number, to: number) => `${from}–${to}`;

/**
 * `entries batch`: sends the items of a JSON file (an array, `-` for stdin) in batches of the site's size, one after another,
 * and stops at the first batch that fails. A 503 is sent again (a resent batch cannot create or change twice). On a failure
 * the error numbers the failing items by their place in the file and says what was saved.
 */
export async function entriesBatch(
  client: FemtoClient, collection: string, opts: { file: string },
  io: { log(line: string): void; readStdin?(): Promise<string> } = { log: (l) => process.stdout.write(`${l}\n`) },
): Promise<{ items: unknown[]; warnings: string[] }> {
  const text = opts.file === "-" ? await (io.readStdin ?? readStdin)() : readText(opts.file, "items file");
  let items: unknown;
  try {
    items = JSON.parse(text);
  } catch (e) {
    throw new Error(`${opts.file === "-" ? "stdin" : opts.file} is not valid JSON: it must be a JSON array of items (${(e as Error).message})`);
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`${opts.file === "-" ? "stdin" : opts.file} must be a JSON array of items, e.g. [{"id": "e_...", "data": {"price": 100}}]`);
  }
  const batches = splitBatches(items, await siteBatchSize(client), MAX_BATCH_BYTES);
  const saved: unknown[] = [];
  const warnings: string[] = [];
  let start = 0;
  for (const [k, batch] of batches.entries()) {
    let answer: BatchAnswer;
    try {
      answer = await client.request<BatchAnswer>("POST", `${collectionPath(collection)}/batch`, { json: { items: batch }, resend503: true });
    } catch (e) {
      throw batchFailure(e, items, start, k, batches.length);
    }
    saved.push(...answer.items);
    warnings.push(...(answer.warnings ?? []));
    io.log(`Saved items ${range(start + 1, start + batch.length)} (batch ${k + 1} of ${batches.length}): ${counts(answer.items)}`);
    start += batch.length;
  }
  return { items: saved, warnings };
}

/** The error of batch `k` (its first item is `start` in the file): items renumbered to the file, and what was saved. */
function batchFailure(e: unknown, file: unknown[], start: number, k: number, total: number): unknown {
  const savedLine = (start === 0 ? "Saved: nothing." : `Saved: items ${range(1, start)} (batches ${range(1, k)} of ${total}).`) +
    ` Not saved: items ${range(start + 1, file.length)}. Fix the file and run the same command again: items already saved come back unchanged.`;
  const extra = { saved: { items: start, batches: k } };
  if (!(e instanceof ApiError)) return e;
  const name = (i: number) => {
    const it = file[i];
    return isObject(it) ? str(it.id) || str(it.slug) || "-" : "-";
  };
  const items: ItemError[] | undefined = e.items?.map((it) => ({ ...it, index: start + it.index }));
  const details = (items ?? []).flatMap((it) => [
    `item ${it.index + 1} (${name(it.index)}): ${it.message}`,
    ...(it.issues ?? []).map((i) => `    ${i.path}: ${i.message}${i.expected ? ` (expected: ${i.expected})` : ""}`),
    ...(!it.issues?.length && it.hint ? [`    ${it.hint}`] : []),
  ]);
  return new ApiError(e.status, e.code, e.message, {
    // The per-item lines replace the flattened issues and the server's hint (which speaks of one batch).
    ...(items ? {} : { issues: e.issues, hint: e.hint }),
    retrySafe: e.retrySafe, items, details: [...details, savedLine], extra,
  });
}

/** The answer of entries batch for people: the total (each batch had its own line). */
function batchText(r: unknown, batches: number): string {
  const items = (isObject(r) && Array.isArray(r.items) ? r.items : []) as { result?: string }[];
  return `Saved ${items.length} items in ${batches} ${batches === 1 ? "batch" : "batches"}: ${counts(items)}`;
}

/** With no id, a single collection returns its one entry (like MCP get_entry); a list collection needs an id. */
export async function entriesGet(client: FemtoClient, [collection, id]: [collection: string, id?: string]): Promise<unknown> {
  if (id !== undefined) return client.request("GET", entryPath(collection, id));
  // A reserved name is never a collection, and GET /api/<name> would reach the fixed route of that name (me, usage, export ...).
  // Ask the collection route, which answers with the 404 "Collection not found" (it can only fail).
  if (RESERVED_COLLECTION_NAMES.includes(collection)) {
    await client.request("GET", `/api/collections/${encodeURIComponent(collection)}`);
  }
  // One request: a single collection answers with its entry, a list collection with a page ({ items }).
  const result = await client.request<unknown>("GET", collectionPath(collection));
  if (isObject(result) && Array.isArray(result.items)) {
    throw new Error(`The collection "${collection}" is a list collection. Give the entry id or slug`);
  }
  return result;
}

export const entryPath = (collection: string, id: string, action = "") =>
  `${collectionPath(collection)}/${encodeURIComponent(id)}${action}`;

/** Splits `---\n<yaml>\n---\n<body>`. Only a file that starts with `---\n` has front matter. */
function splitFrontMatter(text: string, path: string): { front: Obj; body: string } {
  if (!/^---\r?\n/.test(text)) return { front: {}, body: text };
  const m = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) throw new Error(`The front matter in ${path} is not closed (the second --- is missing)`);
  let front: unknown;
  try {
    front = parseYaml(m[1] ?? "");
  } catch (e) {
    throw new Error(`Could not parse the front matter in ${path} as YAML: ${(e as Error).message}`);
  }
  if (front === null || front === undefined) front = {};
  if (!isObject(front)) throw new Error(`The front matter in ${path} must be a key: value mapping`);
  return { front, body: text.slice(m[0].length) };
}

function coerce(field: FieldDef, raw: string): unknown {
  switch (field.type) {
    case "number": {
      const n = Number(raw);
      if (raw.trim() === "" || Number.isNaN(n)) throw new Error(`--set ${field.name}=${raw}: give a number`);
      return n;
    }
    case "boolean":
      if (raw === "true") return true;
      if (raw === "false") return false;
      throw new Error(`--set ${field.name}=${raw}: give true or false`);
    case "json":
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(`--set ${field.name}=${raw}: not valid JSON`);
      }
    case "select":
    case "image":
    case "file":
    case "reference":
      return field.multiple ? raw.split(",").map((s) => s.trim()).filter(Boolean) : raw;
    default:
      return raw;
  }
}

function parseDataFlag(text: string): Obj {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`Could not parse --data as JSON: ${(e as Error).message}`);
  }
  if (!isObject(parsed)) throw new Error("--data must be a JSON object ({...})");
  return parsed;
}

/** Entry data from --data, then --file (front matter + body), then --set (which wins). Throws before any write. */
async function buildEntryInput(
  client: FemtoClient, collection: string, opts: EntryWriteOpts, needsSchema: boolean,
): Promise<{ data: Obj; slug?: string; kind?: Collection["kind"] }> {
  const data: Obj = opts.data === undefined ? {} : parseDataFlag(opts.data);
  const sets = opts.set ?? [];
  const def = needsSchema || sets.length > 0 || opts.file !== undefined
    ? await client.request<Collection>("GET", `/api/collections/${encodeURIComponent(collection)}`)
    : undefined;
  const fields = def?.fields ?? [];
  const names = () => fields.map((f) => f.name).join(", ");

  if (opts.file !== undefined) {
    const { front, body } = splitFrontMatter(readText(opts.file, "file"), opts.file);
    Object.assign(data, front);
    const text = body.replace(/^(?:\r?\n)+/, "").trimEnd();
    if (text !== "") {
      if (opts.bodyField !== undefined && !fields.some((f) => f.name === opts.bodyField)) {
        throw new Error(`--body-field "${opts.bodyField}" is not a field of the collection "${collection}". Fields: ${names()}`);
      }
      const target = opts.bodyField ?? fields.find((f) => f.type === "markdown")?.name;
      if (!target) {
        throw new Error(
          `The collection "${collection}" has no markdown field to put the body in. Pass --body-field, or leave the body empty`,
        );
      }
      data[target] = text;
    }
  }

  for (const spec of sets) {
    const i = spec.indexOf("=");
    if (i <= 0) throw new Error(`--set has an invalid format: "${spec}" (expected k=v)`);
    const key = spec.slice(0, i);
    const field = fields.find((f) => f.name === key);
    if (!field) throw new Error(`--set field "${key}" is not a field of the collection "${collection}". Fields: ${names()}`);
    data[key] = coerce(field, spec.slice(i + 1));
  }
  return { data, slug: opts.slug, kind: def?.kind };
}

export async function entriesCreate(client: FemtoClient, collection: string, opts: EntryWriteOpts): Promise<unknown> {
  // create needs the collection's kind: a single collection is written with PUT (like MCP create_entry).
  const { data, slug, kind } = await buildEntryInput(client, collection, opts, true);
  const publishedAt = opts.publishedAt;
  if (kind === "single") {
    if (slug !== undefined) throw new Error(`--slug cannot be used: the collection "${collection}" is a single collection`);
    if (publishedAt !== undefined || opts.unpublishAt !== undefined) {
      const flag = publishedAt !== undefined ? "--published-at" : "--unpublish-at";
      throw new Error(`${flag} cannot be used when creating: the collection "${collection}" is a single collection. Set it after creating with entries update <collection> <id> ${flag}`);
    }
    return client.request("PUT", collectionPath(collection), {
      json: { data, ...(opts.publish && { status: "published" }) },
    });
  }
  const unpublishAt = unpublishValue(opts.unpublishAt);
  return client.request("POST", collectionPath(collection), {
    json: {
      data, ...(slug !== undefined && { slug }), ...(opts.publish && { status: "published" }),
      ...(publishedAt !== undefined && { publishedAt }), ...(unpublishAt !== undefined && { unpublishAt }),
    },
  });
}

export async function entriesUpdate(client: FemtoClient, [collection, id]: EntryRef, opts: EntryWriteOpts): Promise<unknown> {
  const { data, slug } = await buildEntryInput(client, collection, opts, false);
  const publishedAt = opts.publishedAt;
  const unpublishAt = unpublishValue(opts.unpublishAt);
  const changed = Object.keys(data).length > 0 || slug !== undefined || publishedAt !== undefined || unpublishAt !== undefined;
  if (!changed && !opts.publish) {
    throw new Error("Nothing to update. Pass one of --data, --set, --file, --slug, --published-at, --unpublish-at or --publish");
  }
  let result: unknown;
  if (changed) {
    result = await client.request("PATCH", entryPath(collection, id), {
      json: {
        ...(Object.keys(data).length > 0 && { data }), ...(slug !== undefined && { slug }),
        ...(publishedAt !== undefined && { publishedAt }), ...(unpublishAt !== undefined && { unpublishAt }),
      },
    });
  }
  return opts.publish ? client.request("POST", entryPath(collection, id, "/publish")) : result;
}

export async function entriesDelete(client: FemtoClient, [collection, id]: EntryRef, _opts: object): Promise<unknown> {
  await client.request("DELETE", entryPath(collection, id));
  return { trashed: id };
}

export async function entriesPublish(
  client: FemtoClient, [collection, id]: EntryRef, opts: { at?: string; until?: string },
): Promise<unknown> {
  const path = entryPath(collection, id, "/publish");
  const until = unpublishValue(opts.until);
  const json = { ...(opts.at !== undefined && { publishedAt: opts.at }), ...(until !== undefined && { unpublishAt: until }) };
  return Object.keys(json).length === 0 ? client.request("POST", path) : client.request("POST", path, { json });
}

export async function entriesRequestReview(client: FemtoClient, [collection, id]: EntryRef, _opts: object): Promise<unknown> {
  return client.request("POST", entryPath(collection, id, "/review"));
}

export async function entriesUnpublish(client: FemtoClient, [collection, id]: EntryRef, _opts: object): Promise<unknown> {
  return client.request("POST", entryPath(collection, id, "/unpublish"));
}

/** With a revision id, one revision (with its data); without, the entry's revisions, newest first. */
export async function entriesRevisions(client: FemtoClient, [collection, id]: EntryRef, revisionId?: string): Promise<unknown> {
  return client.request("GET", entryPath(collection, id, `/revisions${revisionId === undefined ? "" : `/${encodeURIComponent(revisionId)}`}`));
}

export async function entriesRestoreRevision(client: FemtoClient, [collection, id]: EntryRef, revisionId: string): Promise<unknown> {
  return client.request("POST", entryPath(collection, id, `/revisions/${encodeURIComponent(revisionId)}/restore`));
}

/** How far this machine's clock may lag the server's before a fresh publish (publishedAt = the server's now) reads as scheduled. */
const CLOCK_SKEW_MS = 60_000;

/** The one-line result of create, update and publish. A published entry with a future publishedAt is scheduled, not live
 *  yet; "future" allows for this machine's clock being up to a minute behind the server's. */
export function writtenText(verb: string): (r: unknown) => string {
  return r => {
    const { id, status, publishedAt } = r as Obj;
    return status === "published" && typeof publishedAt === "string" && Date.parse(publishedAt) > Date.now() + CLOCK_SKEW_MS
      ? `Scheduled: ${str(id)} (publishes at ${publishedAt})`
      : `${verb}: ${str(id)} (${str(status)})`;
  };
}

function humanEntries(result: unknown): string {
  if (!isObject(result) || !Array.isArray(result.items)) return JSON.stringify(result, null, 2);
  const rows = (result.items as Obj[]).map((e) => {
    const data = isObject(e.data) ? e.data : {};
    const title = Object.values(data).find((v) => typeof v === "string");
    return [str(e.id), str(e.slug) || "-", str(e.status), str(e.publishedAt) || "-", str(title)];
  });
  return humanList(["id", "slug", "status", "publishedAt", "title"], rows) + totalLine(result) + moreLine(result);
}

/** What `entries balance` prints: a table with the item keys as columns (values as stored), or `(no lines)`. */
export function balanceText(result: unknown): string {
  const list = items(result);
  if (list.length === 0) return "(no lines)";
  const keys = Object.keys(list[0]!);
  return humanList(keys, list.map((i) => keys.map((k) => str(i[k])))) + moreLine(result);
}

/** What `entries stats` prints: one row per field (`-` where a number is null), then `entries: <n>`. */
export function statsText(result: unknown): string {
  if (!isObject(result) || !isObject(result.stats)) return JSON.stringify(result, null, 2);
  const cell = (v: unknown) => (v === null || v === undefined ? "-" : str(v));
  const rows = Object.entries(result.stats).map(([name, s]) => {
    const f = isObject(s) ? s : {};
    return [name, cell(f.count), cell(f.sum), cell(f.avg), cell(f.min), cell(f.max)];
  });
  return `${humanList(["field", "count", "sum", "avg", "min", "max"], rows)}\nentries: ${str(result.entries)}`;
}

function humanRevisions(result: unknown): string {
  const rows = items(result).map((r) => [
    str(r.replacedAt), str(r.replacedBy) || "-", clean(str(r.message)) || "-", str(r.authoredBy) || "-", str(r.status), str(r.title) || "-", str(r.id),
  ]);
  return humanList(["replacedAt", "replacedBy", "message", "authoredBy", "status", "title", "id"], rows);
}

export function registerEntries(program: Command): void {
  const entries = program.command("entries").description("Manage entries");
  entries
    .command("list <collection>")
    .description("List entries (published only by default; use --status draft or all for drafts)")
    .option("--limit <n>", "Entries per page (default 10; up to 100 on Workers Free, 1,000 on Workers Paid; a larger number is lowered)")
    .option("--offset <n>", "Start position")
    .option("--sort <keys>", "Sort order (e.g. -publishedAt; comma-separated, a - prefix sorts descending)")
    .option("--filter <k=v>", "Filter (k=v or k[op]=v; repeatable)", collect, [])
    .option("--fields <a,b>", "Fields to return")
    .option("--expand <a,b>", "Reference fields to expand")
    .option("--status <status>", "draft | published | pending | all (default: published; pending = drafts waiting for review)")
    .action(guarded(async (c: string, o: EntriesListOpts, cmd: Command) => {
      out(cmd, await entriesList(clientFor(cmd), c, o), humanEntries);
    }));
  entries
    .command("balance <collection> [value]")
    .description("Show the balance of a ledger: the sum per group, or for one group (the value of its by field)")
    .option("--limit <n>", "Groups per page")
    .option("--offset <n>", "Start position")
    .action(guarded(async (c: string, v: string | undefined, o: EntriesBalanceOpts, cmd: Command) => {
      out(cmd, await entriesBalance(clientFor(cmd), c, v, o), balanceText);
    }));
  entries
    .command("stats <collection> <fields>")
    .description("Count, sum, average, min and max of number fields over the entries a list would match")
    .option("--filter <k=v>", "Filter (k=v or k[op]=v; repeatable)", collect, [])
    .option("--status <status>", "draft | published | pending | all (default: published)")
    .action(guarded(async (c: string, f: string, o: EntriesStatsOpts, cmd: Command) => {
      out(cmd, await entriesStats(clientFor(cmd), c, f, o), statsText);
    }));
  messageOption(
    entries
      .command("batch <collection>")
      .description("Create or update the entries in a JSON file of items. Sent in batches of the site's size (25 on Workers Free, 1,000 on Workers Paid); each batch is all or nothing; the file as a whole is not")
      .requiredOption("--file <path>", "JSON array of items ({ id | slug, create?, data?, status?, publishedAt?, unpublishAt? }); - reads stdin")
  )
    .action(guarded(async (c: string, o: { file: string }, cmd: Command) => {
      const json = isJson(cmd);
      // The per-batch lines go to stdout for people; with --json stdout holds only the JSON.
      let batches = 0;
      const log = (line: string) => {
        batches++;
        (json ? process.stderr : process.stdout).write(`${line}\n`);
      };
      const result = await entriesBatch(clientFor(cmd), c, o, { log });
      out(cmd, result, (r) => batchText(r, batches));
    }));
  entries
    .command("get <collection> [id]")
    .description("Get one entry (by id or slug; the id can be omitted for a single collection)")
    .action(guarded(async (c: string, id: string | undefined, _o: object, cmd: Command) => {
      out(cmd, await entriesGet(clientFor(cmd), [c, id]));
    }));

  const writeOptions = (cmd: Command) =>
    messageOption(cmd)
      .option("--data <json>", "Entry data as a JSON object")
      .option("--set <k=v>", "Field value (repeatable; converted to the field type)", collect, [])
      .option("--file <path>", "Markdown file (the YAML front matter becomes the data, the body goes to --body-field)")
      .option("--body-field <name>", "Field that receives the body (default: the first markdown field)")
      .option("--slug <slug>", "slug")
      .option("--published-at <iso>", "Publish date and time (ISO 8601, e.g. 2026-11-26T09:00:00Z)")
      .option("--unpublish-at <iso>", "When the published entry stops being shown to the public (ISO 8601); none clears it")
      .option("--publish", "Publish the entry");

  writeOptions(entries.command("create <collection>").description("Create an entry (sources in priority order: --data, --file, --set)")).action(
    guarded(async (c: string, o: EntryWriteOpts, cmd: Command) => {
      out(cmd, await entriesCreate(clientFor(cmd), c, o), writtenText("Created"));
    }),
  );
  writeOptions(entries.command("update <collection> <id>").description("Update an entry (--publish publishes it after the update)")).action(
    guarded(async (c: string, id: string, o: EntryWriteOpts, cmd: Command) => {
      out(cmd, await entriesUpdate(clientFor(cmd), [c, id], o), writtenText("Updated"));
    }),
  );
  messageOption(
    entries
      .command("delete <collection> <id>")
      .description("Move an entry to the trash")
  )
    .action(guarded(async (c: string, id: string, o: object, cmd: Command) => {
      out(cmd, await entriesDelete(clientFor(cmd), [c, id], o), () => `Moved to the trash: ${id}`);
    }));
  messageOption(
    entries
      .command("publish <collection> <id>")
      .description("Publish an entry")
      .option("--at <datetime>", "Publish at this ISO 8601 time; a future time schedules it. Include a time zone offset (e.g. 2026-12-12T09:00:00+09:00); without one the time is UTC.")
      .option("--until <datetime>", "Stop showing it to the public at this ISO 8601 time (it stays published; staff still see it); none clears it")
  )
    .action(guarded(async (c: string, id: string, o: { at?: string; until?: string }, cmd: Command) => {
      out(cmd, await entriesPublish(clientFor(cmd), [c, id], o), writtenText("Published"));
    }));
  messageOption(
    entries
      .command("unpublish <collection> <id>")
      .description("Turn an entry back into a draft")
  )
    .action(guarded(async (c: string, id: string, o: object, cmd: Command) => {
      out(cmd, await entriesUnpublish(clientFor(cmd), [c, id], o), writtenText("Reverted to draft"));
    }));

  messageOption(
    entries
      .command("request-review <collection> <id>")
      .description("Ask for a review of a draft (the entry stays a draft; publishing it clears the request)")
  )
    .action(guarded(async (c: string, id: string, o: object, cmd: Command) => {
      out(cmd, await entriesRequestReview(clientFor(cmd), [c, id], o), () => `Review requested: ${id}`);
    }));

  entries
    .command("revisions <collection> <id> [revisionId]")
    .description("List the earlier versions of an entry, or show one of them (by revision id)")
    .action(guarded(async (c: string, id: string, rid: string | undefined, _o: object, cmd: Command) => {
      out(cmd, await entriesRevisions(clientFor(cmd), [c, id], rid), rid === undefined ? humanRevisions : undefined);
    }));
  messageOption(
    entries
      .command("restore-revision <collection> <id> <revisionId>")
      .description("Bring back an earlier version of an entry (its status stays as it is now)")
  )
    .action(guarded(async (c: string, id: string, rid: string, _o: object, cmd: Command) => {
      out(cmd, await entriesRestoreRevision(clientFor(cmd), [c, id], rid), writtenText("Restored"));
    }));
}
