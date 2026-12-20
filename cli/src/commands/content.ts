import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { Command } from "commander";
import { parse as parseYaml } from "yaml";
import { ApiError, type FemtoClient } from "../client";
import { MAX_BATCH_BYTES } from "../../../worker/src/core/batch-limits";
import { PLAN_CAPS } from "../../../worker/src/core/plan";
import type { ItemError } from "../../../worker/src/core/errors";
import { uploadFile, type UploadFileOpts } from "../media-upload";
import { clean, print, table } from "../output";
import { sizeLabel } from "../../../worker/src/render/core.js";
import { RESERVED_COLLECTION_NAMES, isObject } from "../../../worker/src/core/ids";
import type { Collection, FieldDef } from "../../../worker/src/core/types";
import { clientFor, guarded, isJson, messageOption } from "./admin";

type Obj = Record<string, unknown>;
/** `[collection, idOrSlug]`: commands with two positional arguments take them as a tuple. */
export type EntryRef = [collection: string, id: string];

const collect = (v: string, prev: string[]) => [...prev, v];

function readText(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`Could not read ${what} ${path}: ${(e as Error).message}`);
  }
}

// --- collections --------------------------------------------------------------------------------

/** A collection definition file: JSON only (a `.yaml` / `.yml` file is refused before it is read). */
function readDefinition(path: string): Obj {
  if ([".yaml", ".yml"].includes(extname(path).toLowerCase())) {
    throw new Error(`${path} is YAML. Collection definitions are JSON only: write the same keys as JSON (femtocms guide news prints an example)`);
  }
  const text = readText(path, "definition file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path} is not valid JSON (collection definitions are JSON only): ${(e as Error).message}`);
  }
  if (!isObject(parsed)) throw new Error(`${path} must contain a collection definition object`);
  return parsed;
}

export async function collectionsList(client: FemtoClient): Promise<unknown> {
  return client.request("GET", "/api/collections");
}

export async function collectionsGet(client: FemtoClient, name: string): Promise<unknown> {
  return client.request("GET", `/api/collections/${encodeURIComponent(name)}`);
}

export async function collectionsCreate(client: FemtoClient, opts: { file?: string }): Promise<unknown> {
  if (!opts.file) throw new Error("Pass --file with the collection definition (JSON) to create");
  return client.request("POST", "/api/collections", { json: readDefinition(opts.file) });
}

export async function collectionsUpdate(
  client: FemtoClient, name: string, opts: { file?: string; allowRemove?: string[] },
): Promise<unknown> {
  if (!opts.file) throw new Error("Pass --file with the collection definition (JSON) to update with");
  const def = readDefinition(opts.file);
  const json = opts.allowRemove?.length ? { ...def, allowRemove: opts.allowRemove } : def;
  return client.request("PATCH", `/api/collections/${encodeURIComponent(name)}`, { json });
}

export async function collectionsDelete(client: FemtoClient, name: string): Promise<unknown> {
  await client.request("DELETE", `/api/collections/${encodeURIComponent(name)}`);
  return { trashed: name };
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

export async function entriesList(client: FemtoClient, collection: string, opts: EntriesListOpts): Promise<unknown> {
  const query: Record<string, string | undefined> = {
    limit: opts.limit === undefined ? undefined : String(opts.limit),
    offset: opts.offset === undefined ? undefined : String(opts.offset),
    sort: opts.sort,
    fields: opts.fields,
    expand: opts.expand,
    status: opts.status,
    total: "1",
  };
  for (const spec of opts.filter ?? []) {
    const [k, v] = filterQuery(spec);
    query[k] = v;
  }
  return client.request("GET", `/api/${encodeURIComponent(collection)}`, { query });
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
    limit: opts.limit === undefined ? undefined : String(opts.limit),
    offset: opts.offset === undefined ? undefined : String(opts.offset),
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
  return client.request("GET", `/api/${encodeURIComponent(collection)}`, { query });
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
  for (const spec of opts.filter ?? []) {
    const [k, v] = filterQuery(spec);
    query[k] = v;
  }
  return client.request("GET", `/api/${encodeURIComponent(collection)}`, { query });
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
      answer = await client.request<BatchAnswer>("POST", `/api/${encodeURIComponent(collection)}/batch`, { json: { items: batch }, resend503: true });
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
  const result = await client.request<unknown>("GET", `/api/${encodeURIComponent(collection)}`);
  if (isObject(result) && Array.isArray(result.items)) {
    throw new Error(`The collection "${collection}" is a list collection. Give the entry id or slug`);
  }
  return result;
}

const entryPath = (collection: string, id: string, action = "") =>
  `/api/${encodeURIComponent(collection)}/${encodeURIComponent(id)}${action}`;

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
    return client.request("PUT", `/api/${encodeURIComponent(collection)}`, {
      json: { data, ...(opts.publish && { status: "published" }) },
    });
  }
  const unpublishAt = unpublishValue(opts.unpublishAt);
  return client.request("POST", `/api/${encodeURIComponent(collection)}`, {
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

// --- media / preview ----------------------------------------------------------------------------

type FileOpts = Pick<UploadFileOpts, "filename" | "resume" | "onProgress" | "retryDelayMs">;
export interface MediaUploadOpts extends FileOpts { alt?: string; url?: string; new?: boolean; private?: string }

/** Exactly one source: the path of a local file (`what`) or --url; --resume only with a file. */
function checkSource(path: string | undefined, opts: { url?: string; resume?: string }, what: string): void {
  if ((path === undefined) === (opts.url === undefined)) throw new Error(`Give either the path of ${what} or --url <url>, not both`);
  if (opts.url !== undefined && opts.resume !== undefined) throw new Error("--resume continues the upload of a file: give the file, not --url");
}

/** A local file (any size: one request, or parts with --resume) or, with --url, a remote file the server downloads (JSON { url }). Exactly one of the two. */
export async function mediaUpload(client: FemtoClient, path: string | undefined, opts: MediaUploadOpts): Promise<unknown> {
  checkSource(path, opts, "a file to upload");
  if (opts.resume !== undefined && opts.private !== undefined) {
    throw new Error("--private cannot be used with --resume: the collection is set when the upload starts (a resumed upload keeps the one it started with)");
  }
  if (opts.url !== undefined) {
    return client.request("POST", "/api/media", {
      query: { new: opts.new === true ? "1" : undefined, private: opts.private },
      json: {
        url: opts.url, ...(opts.alt !== undefined && { alt: opts.alt }), ...(opts.filename !== undefined && { filename: opts.filename }),
      },
    });
  }
  return uploadFile(client, path!, opts);
}

export interface MediaReplaceOpts extends FileOpts { url?: string }

/** The file of an item changes and its id stays (a new version). A local file or, with --url, a remote one. Editor, manager or admin. */
export async function mediaReplace(client: FemtoClient, id: string, path: string | undefined, opts: MediaReplaceOpts): Promise<unknown> {
  checkSource(path, opts, "the new file");
  if (opts.url !== undefined) {
    return client.request("POST", `/api/media/${encodeURIComponent(id)}/replace`, {
      json: { url: opts.url, ...(opts.filename !== undefined && { filename: opts.filename }) },
    });
  }
  return uploadFile(client, path!, { ...opts, replace: id });
}

export async function mediaVersions(client: FemtoClient, id: string): Promise<unknown> {
  return client.request("GET", `/api/media/${encodeURIComponent(id)}/versions`);
}

/** Makes an earlier version current again, as a new version (so a restore can be undone). Editor, manager or admin. */
export async function mediaRestore(client: FemtoClient, id: string, opts: { version: string }): Promise<unknown> {
  return client.request("POST", `/api/media/${encodeURIComponent(id)}/versions/${encodeURIComponent(opts.version)}/restore`);
}

/** `public` makes a private file public (editor, manager or admin); a file never moves to another collection (`media copy` does that). */
export async function mediaUpdate(client: FemtoClient, id: string, opts: { alt?: string; public?: boolean }): Promise<unknown> {
  if (opts.alt === undefined && opts.public !== true) throw new Error("Nothing to change. Pass --alt <text> or --public");
  return client.request("PATCH", `/api/media/${encodeURIComponent(id)}`, {
    json: { ...(opts.alt !== undefined && { alt: opts.alt }), ...(opts.public === true && { private: false }) },
  });
}

/** A copy of a file made inside Cloudflare (no download): private to a collection, or public. Exactly one of the two. */
export async function mediaCopy(client: FemtoClient, id: string, opts: { private?: string; public?: boolean }): Promise<unknown> {
  if ((opts.private === undefined) === (opts.public !== true)) throw new Error("Pass --private <collection> or --public (exactly one)");
  return client.request("POST", `/api/media/${encodeURIComponent(id)}/copy`, { json: { private: opts.public === true ? false : opts.private } });
}

/** A link to a private file that works without a key. `expires` goes as typed (`12h`, `7d`), a whole number as seconds. */
export async function mediaUrl(client: FemtoClient, id: string, opts: { expires?: string }): Promise<unknown> {
  const e = opts.expires;
  const json = e === undefined ? {} : { expires: /^\d+$/.test(e) ? Number(e) : e };
  return client.request("POST", `/api/media/${encodeURIComponent(id)}/url`, { json });
}

export async function mediaList(client: FemtoClient, opts: { limit?: string | number; offset?: string | number }): Promise<unknown> {
  return client.request("GET", "/api/media", {
    query: {
      limit: opts.limit === undefined ? undefined : String(opts.limit),
      offset: opts.offset === undefined ? undefined : String(opts.offset),
      total: "1",
    },
  });
}

/**
 * All or nothing: media an entry uses is refused (the error names the entries) unless `force`.
 * `permanent` deletes the caller's own unused uploads for good instead (the server refuses it with `force`).
 */
export async function mediaDelete(client: FemtoClient, ids: string[], opts: { force?: boolean; permanent?: boolean }): Promise<unknown> {
  const json = opts.permanent ? { ids, permanent: true, ...(opts.force ? { force: true } : {}) } : { ids, force: !!opts.force };
  return client.request("POST", "/api/media/delete", { json });
}

export async function mediaPrune(client: FemtoClient, opts: { apply?: boolean }): Promise<unknown> {
  return client.request("POST", "/api/media/prune", { json: { apply: !!opts.apply } });
}

export async function usageCmd(client: FemtoClient): Promise<unknown> {
  return client.request("GET", "/api/usage");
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

/** What `collections update` prints: the name, then one line per removed field that held a value (the answer's `removed`). */
export function collectionUpdatedText(name: string): (r: unknown) => string {
  return r => {
    const removed = (r as Obj).removed;
    const lines = [`Updated: ${name}`];
    for (const x of Array.isArray(removed) ? (removed as Obj[]) : []) {
      const n = typeof x.entries === "number" ? x.entries : 0;
      lines.push(`Removed "${str(x.field)}" from ${n.toLocaleString("en-US")} ${n === 1 ? "entry" : "entries"} (kept in revisions)`);
    }
    return lines.join("\n");
  };
}

/** What `preview` prints: the link, the token, and how to see the draft in the website's own design (same advice as the
 *  MCP tool's previewSiteHint): the entry's page from the collection's href (pageUrl) when it has one. */
export function previewText(r: unknown): string {
  const url = str((r as Obj).url);
  const token = str((r as Obj).token);
  const pageUrl = str((r as Obj).pageUrl);
  return [
    url,
    `Token: ${token}`,
    pageUrl
      ? `To show the draft in the website's own design, open ${pageUrl} (its page must load embed.js or be rendered by femtocms).`
      : `If the website's article page loads embed.js, add preview=${token} to its URL (e.g. news.html?slug=<slug>&preview=${token}) to show the draft in the site's own design.`,
  ].join("\n");
}

/** --ttl goes to the server as typed (a whole number as a number); the server checks the range and answers with its own error. */
export async function previewCmd(client: FemtoClient, [collection, id]: EntryRef, opts: { ttl?: string }): Promise<unknown> {
  if (opts.ttl === undefined) return client.request("POST", entryPath(collection, id, "/preview"));
  return client.request("POST", entryPath(collection, id, "/preview"), { json: { ttlSeconds: /^\d+$/.test(opts.ttl) ? Number(opts.ttl) : opts.ttl } });
}

// --- trash --------------------------------------------------------------------------------------

export async function trashList(client: FemtoClient): Promise<unknown> {
  return client.request("GET", "/api/trash");
}

export async function trashRestore(client: FemtoClient, id: string, _opts: object): Promise<unknown> {
  return client.request("POST", `/api/trash/${encodeURIComponent(id)}/restore`);
}

export async function trashEmpty(client: FemtoClient): Promise<unknown> {
  return client.request("DELETE", "/api/trash");
}

// --- human output -------------------------------------------------------------------------------

const str = (v: unknown) => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v));

function humanList(header: string[], rows: string[][]): string {
  return rows.length === 0 ? "(none)" : table([header, ...rows]);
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

/** The `More: --offset` line under a list, when the answer says there is more. */
const moreLine = (r: unknown): string =>
  isObject(r) && r.hasMore === true && typeof r.nextOffset === "number" ? `\nMore: --offset ${r.nextOffset}` : "";

/** The `Total:` line under a list, when the answer has `total` (the CLI asks for it). */
const totalLine = (r: unknown): string => (isObject(r) && typeof r.total === "number" ? `\nTotal: ${r.total}` : "");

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

const items = (r: unknown): Obj[] => (isObject(r) && Array.isArray(r.items) ? (r.items as Obj[]) : []);

const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

/** What `media prune` prints: the candidates and the next step (dry run), or what moved and how to undo or finish it. */
export function pruneText(r: unknown): string {
  const o = r as Obj;
  const list = items(r);
  const bytes = sizeLabel(Number(o.bytes) || 0);
  const swept = Array.isArray(o.swept) ? o.swept.length : 0;
  const sweptLine = swept === 0 ? "" : `Deleted for good ${swept} form upload${swept === 1 ? "" : "s"} no entry used.`;
  const withSwept = (text: string) => (sweptLine === "" ? text : text + "\n" + sweptLine);
  if (list.length === 0) {
    return withSwept(o.applied === true ? "Nothing was moved to the trash." : "Nothing to prune: no unused media (or it is all less than 1 hour old).");
  }
  const rows = humanList(["id", "filename", "size"], list.map((m) => [str(m.id), str(m.filename), sizeLabel(Number(m.size) || 0)]));
  if (o.applied === true) {
    return withSwept([
      `Moved ${files(list.length)} (${bytes}) to the trash:`, rows, "",
      "To undo: femtocms trash restore <id>",
      "To free the space for good, a manager or admin runs: femtocms trash empty (this permanently deletes everything in the trash, not only these files)",
    ].join("\n"));
  }
  return [
    `${files(list.length)} (${bytes}) ${list.length === 1 ? "is" : "are"} not used by any entry and ${list.length === 1 ? "is" : "are"} at least 1 hour old:`, rows, "",
    "Media used only in the website's own HTML (not in an entry) is listed too, so check the list before applying.",
    "Applying checks again when it runs and moves what is unused then, which can differ from this list.",
    "To move them to the trash: femtocms media prune --apply",
  ].join("\n");
}

/** What `usage` prints: sizes next to the Cloudflare limits (D1 500 MB on Workers Free, 10 GB on Workers Paid; R2 10 GB free storage on both), and a warning when the database or media is near its limit. */
export function usageText(r: unknown): string {
  const o = r as { database?: Obj; media?: Obj; entries?: Obj; storageWarning?: boolean; databaseWarning?: boolean };
  const db = o.database?.bytes;
  const media = (o.media ?? {}) as Obj;
  const part = (k: string, label: string) => {
    const b = (media[k] ?? {}) as Obj;
    return ["  " + label, files(Number(b.count) || 0), sizeLabel(Number(b.bytes) || 0)];
  };
  const e = (o.entries ?? {}) as Obj;
  return [
    `D1 database: ${typeof db === "number" ? sizeLabel(db) : "unknown"} (Workers Free: 500 MB, Workers Paid: 10 GB)`,
    ...(o.databaseWarning === true ? ["Warning: the database is at 80 % or more of the Workers Free limit (500 MB); Workers Paid allows 10 GB."] : []),
    `Media (R2): ${files(Number(media.count) || 0)}, ${sizeLabel(Number(media.bytes) || 0)} with every kept version and unfinished upload (free tier: 10 GB)`,
    table([part("inUse", "in use"), part("unused", "unused"), part("recent", "recent"), part("trashed", "trashed"), part("orphans", "form uploads"), part("uploads", "uploads")]),
    ...(o.storageWarning === true ? [
      "Warning: media storage is at 80 % or more of the 10 GB free storage. Check with the owner before uploading more large files; " +
      "femtocms media prune lists unused media, and old versions go on their own (the newest 10 of each file are kept).",
    ] : []),
    `Entries: ${Number(e.count) || 0} entries, ${Number(e.drafts) || 0} drafts, ${Number(e.trashed) || 0} in the trash, ${Number(e.revisions) || 0} revisions`,
  ].join("\n");
}

/** What `media url` prints: the link, then when it ends. */
export function mediaUrlText(r: unknown): string {
  const o = r as Obj;
  return `${str(o.url)}\nWorks until ${str(o.expiresAt)}.`;
}

/** What `media list` prints: a `private` column (the file's collection, or `-`) after the size. */
export function mediaListText(r: unknown): string {
  return humanList(["id", "filename", "mimeType", "size", "private", "createdBy", "alt"], items(r).map((m) => [
    str(m.id), str(m.filename), str(m.mimeType), str(m.size), typeof m.private === "string" ? m.private : "-", m.createdBy == null ? "-" : str(m.createdBy), str(m.alt),
  ])) + totalLine(r);
}

/** What `media versions` prints: newest first, the one that is live marked. */
export function versionsText(r: unknown): string {
  return humanList(
    ["version", "filename", "size", "createdAt", "createdBy", ""],
    items(r).map((v) => [str(v.version), str(v.filename), sizeLabel(Number(v.size) || 0), str(v.createdAt), str(v.createdBy) || "-", v.current === true ? "current" : ""]),
  );
}

/** One line for an uploaded or replaced item, then the server's warning (a replace that changes the type) if there is one. */
export function storedText(verb: string): (r: unknown) => string {
  return (r) => {
    const o = r as Obj;
    if (o.existing === true) return `Already uploaded: ${str(o.id)} (same file)  ${str(o.url)}`;
    const collection = typeof o.private === "string" ? o.private : undefined;
    const line = `${verb}: ${str(o.id)} (version ${str(o.version)}${collection === undefined ? "" : `, private to ${collection}`})  ${str(o.url)}`;
    const text = collection !== undefined
      ? `${line}\nThe link works until ${str(o.urlExpiresAt)}; femtocms media url ${str(o.id)} makes a new one.`
      : line;
    return typeof o.warning === "string" ? `${text}\nWarning: ${o.warning}` : text;
  };
}

/** Progress on stderr: only on a terminal and never with --json, so scripts and AI tools read clean output. */
function progressFor(cmd: Command): { onProgress?: (sent: number, total: number) => void; done: () => void } {
  if (isJson(cmd) || process.stderr.isTTY !== true) return { done() {} };
  let shown = false;
  return {
    onProgress(sent, total) {
      shown = true;
      process.stderr.write(`\r${sizeLabel(sent)} / ${sizeLabel(total)} (${total === 0 ? 100 : Math.floor((sent / total) * 100)} %)`);
    },
    done() {
      if (shown) process.stderr.write("\n");
    },
  };
}

// --- commander wiring ---------------------------------------------------------------------------

export function registerContent(program: Command): void {
  const out = (cmd: Command, result: unknown, human?: (r: unknown) => string) => print(result, { json: isJson(cmd), human });

  const collections = program.command("collections").description("Manage collections (schemas)");
  collections
    .command("list")
    .description("List collections")
    .action(guarded(async (_o: object, cmd: Command) => {
      out(cmd, await collectionsList(clientFor(cmd)), (r) =>
        humanList(["name", "kind", "fields", "label"], items(r).map((c) => [
          str(c.name), str(c.kind), String(Array.isArray(c.fields) ? c.fields.length : 0), str(c.label),
        ])));
    }));
  collections
    .command("get <name>")
    .description("Show a collection definition")
    .action(guarded(async (name: string, _o: object, cmd: Command) => {
      out(cmd, await collectionsGet(clientFor(cmd), name));
    }));
  messageOption(
    collections
      .command("create")
      .description("Create a collection from a definition file (POSTs the content of --file)")
      .option("--file <path>", "Definition file (JSON)")
  )
    .action(guarded(async (o: { file?: string }, cmd: Command) => {
      out(cmd, await collectionsCreate(clientFor(cmd), o), (r) => `Created: ${str((r as Obj).name)}`);
    }));
  messageOption(
    collections
      .command("update <name>")
      .description("Update a collection definition (PATCHes the content of --file)")
      .option("--file <path>", "Definition file (JSON)")
      .option("--allow-remove <field>", "Remove this field although entries hold values in it (repeatable; list.sub for a field inside a list); its values are deleted (each entry keeps them in a revision)", collect, [])
  )
    .action(guarded(async (name: string, o: { file?: string; allowRemove?: string[] }, cmd: Command) => {
      out(cmd, await collectionsUpdate(clientFor(cmd), name, o), collectionUpdatedText(name));
    }));
  messageOption(
    collections
      .command("delete <name>")
      .description("Move a collection to the trash")
  )
    .action(guarded(async (name: string, _o: object, cmd: Command) => {
      out(cmd, await collectionsDelete(clientFor(cmd), name), () => `Moved to the trash: ${name}`);
    }));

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
  const written = writtenText;

  writeOptions(entries.command("create <collection>").description("Create an entry (sources in priority order: --data, --file, --set)")).action(
    guarded(async (c: string, o: EntryWriteOpts, cmd: Command) => {
      out(cmd, await entriesCreate(clientFor(cmd), c, o), written("Created"));
    }),
  );
  writeOptions(entries.command("update <collection> <id>").description("Update an entry (--publish publishes it after the update)")).action(
    guarded(async (c: string, id: string, o: EntryWriteOpts, cmd: Command) => {
      out(cmd, await entriesUpdate(clientFor(cmd), [c, id], o), written("Updated"));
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
      out(cmd, await entriesPublish(clientFor(cmd), [c, id], o), written("Published"));
    }));
  messageOption(
    entries
      .command("unpublish <collection> <id>")
      .description("Turn an entry back into a draft")
  )
    .action(guarded(async (c: string, id: string, o: object, cmd: Command) => {
      out(cmd, await entriesUnpublish(clientFor(cmd), [c, id], o), written("Reverted to draft"));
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
      out(cmd, await entriesRestoreRevision(clientFor(cmd), [c, id], rid), written("Restored"));
    }));

  const media = program.command("media").description("Manage media");
  messageOption(
    media
      .command("upload [file]")
      .description("Upload a file of any size (a local file or --url, not both). Large files go up in parts; an interrupted upload can be resumed")
      .option("--url <url>", "http(s) URL for the server to download (instead of a file)")
      .option("--alt <text>", "Alt text")
      .option("--filename <name>", "File name to store (default: the file name, or the end of the URL)")
      .option("--resume <uploadId>", "Continue an interrupted upload of the same file (the id is in the error it ended with)")
      .option("--new", "Upload a new item even when the site already has this file")
      .option("--private <collection>", "Store the file as private to this collection (one with public: false): it opens only for keys that can read that collection, or with a link that ends (media url)")
  )
    .action(guarded(async (file: string | undefined, o: MediaUploadOpts, cmd: Command) => {
      const progress = progressFor(cmd);
      try {
        out(cmd, await mediaUpload(clientFor(cmd), file, { ...o, onProgress: progress.onProgress }), storedText("Uploaded"));
      } finally {
        progress.done();
      }
    }));
  messageOption(
    media
      .command("replace <id> [file]")
      .description("Replace the file of media and keep its id: a new version, and the address that follows the newest one stays the same (editor, manager or admin)")
      .option("--url <url>", "http(s) URL for the server to download (instead of a file)")
      .option("--filename <name>", "File name to store (default: the file name, or the end of the URL)")
      .option("--resume <uploadId>", "Continue an interrupted upload of the same file")
  )
    .action(guarded(async (id: string, file: string | undefined, o: MediaReplaceOpts, cmd: Command) => {
      const progress = progressFor(cmd);
      try {
        out(cmd, await mediaReplace(clientFor(cmd), id, file, { ...o, onProgress: progress.onProgress }), storedText("Replaced"));
      } finally {
        progress.done();
      }
    }));
  media
    .command("versions <id>")
    .description("List the kept versions of media (the newest 10), newest first")
    .action(guarded(async (id: string, _o: object, cmd: Command) => {
      out(cmd, await mediaVersions(clientFor(cmd), id), versionsText);
    }));
  messageOption(
    media
      .command("restore <id>")
      .description("Make an earlier version current again, as a new version (editor, manager or admin)")
      .requiredOption("--version <n>", "The version to bring back (see media versions)")
  )
    .action(guarded(async (id: string, o: { version: string }, cmd: Command) => {
      out(cmd, await mediaRestore(clientFor(cmd), id, o), (r) => `Restored: ${id} is now version ${str((r as Obj).version)} (the file of version ${o.version})`);
    }));
  messageOption(
    media
      .command("update <id>")
      .description("Change the alt text of media, or make a private file public (editor, manager or admin; the file and URL stay as they are)")
      .option("--alt <text>", "New alt text (an empty string clears it)")
      .option("--public", "Make a private file public for good: anyone with its address can open it. To make it private again, copy it (media copy)")
  )
    .action(guarded(async (id: string, o: { alt?: string; public?: boolean }, cmd: Command) => {
      out(cmd, await mediaUpdate(clientFor(cmd), id, o), () => `Updated: ${id}`);
    }));
  messageOption(
    media
      .command("copy <id>")
      .description("Copy a file into a new item inside Cloudflare (nothing is downloaded): into a collection with --private, or public with --public. The source stays as it is.")
      .option("--private <collection>", "The collection the copy belongs to (one with public: false)")
      .option("--public", "Make the copy public (of a private file: needs the same rights as media update --public)")
  )
    .action(guarded(async (id: string, o: { private?: string; public?: boolean }, cmd: Command) => {
      out(cmd, await mediaCopy(clientFor(cmd), id, o), storedText("Copied"));
    }));
  media
    .command("url <id>")
    .description("A link to a private file that works without a key until it ends (default 1 hour, at most 7 days)")
    .option("--expires <12h|7d|seconds>", "How long the link works (default 1 hour, at most 7 days)")
    .action(guarded(async (id: string, o: { expires?: string }, cmd: Command) => {
      out(cmd, await mediaUrl(clientFor(cmd), id, o), mediaUrlText);
    }));
  media
    .command("list")
    .description("List media")
    .option("--limit <n>", "Number of items (default 10, max 100)")
    .option("--offset <n>", "Start position")
    .action(guarded(async (o: { limit?: string; offset?: string }, cmd: Command) => {
      out(cmd, await mediaList(clientFor(cmd), o), mediaListText);
    }));
  messageOption(
    media
      .command("delete <id...>")
      .description("Move media to the trash (an editor, manager or admin any media; a contributor only media it uploaded that no entry uses; up to 100 ids; media prune clears unused files in bulk). Nothing moves if an entry uses any of them, unless --force")
      .option("--force", "Also move media that entries use (their pages show a missing file until it is restored; editor, manager or admin)")
      .option("--permanent", "Delete for good instead, skipping the trash: only media you uploaded that no entry, trashed entry, revision or collection field default mentions (any role that uploads)")
  )
    .action(guarded(async (ids: string[], o: { force?: boolean; permanent?: boolean }, cmd: Command) => {
      out(cmd, await mediaDelete(clientFor(cmd), ids, o), (r) => {
        const deleted = (r as Obj).deleted as string[] | undefined;
        if (deleted) return `Deleted for good: ${deleted.join(", ")}`;
        return `Moved to the trash: ${(((r as Obj).trashed as string[] | undefined) ?? ids).join(", ")}`;
      });
    }));

  messageOption(
    media
      .command("prune")
      .description("Find media no entry uses (at least 1 hour old) and, with --apply, move it to the trash (editor, manager or admin)")
      .option("--apply", "Move them to the trash (without it, only list them)")
  )
    .action(guarded(async (o: { apply?: boolean }, cmd: Command) => {
      out(cmd, await mediaPrune(clientFor(cmd), o), (r) => pruneText(r));
    }));

  program
    .command("usage")
    .description("Show how much of the free storage the database and media use")
    .action(guarded(async (_o: object, cmd: Command) => {
      out(cmd, await usageCmd(clientFor(cmd)), usageText);
    }));

  program
    .command("preview <collection> <id>")
    .description("Print a preview URL for a draft")
    .option("--ttl <seconds>", "Lifetime in seconds (1 to 2592000; default 86400 = 24 hours)")
    .action(guarded(async (c: string, id: string, o: { ttl?: string }, cmd: Command) => {
      out(cmd, await previewCmd(clientFor(cmd), [c, id], o), previewText);
    }));

  const trash = program.command("trash").description("Manage the trash");
  trash
    .command("list")
    .description("List what is in the trash")
    .action(guarded(async (_o: object, cmd: Command) => {
      out(cmd, await trashList(clientFor(cmd)), (r) =>
        humanList(["type", "id", "title", "deletedAt"], items(r).map((t) => [str(t.type), str(t.id), str(t.title), str(t.deletedAt)])));
    }));
  messageOption(
    trash
      .command("restore <id>")
      .description("Restore an item from the trash")
  )
    .action(guarded(async (id: string, o: object, cmd: Command) => {
      out(cmd, await trashRestore(clientFor(cmd), id, o), () => `Restored: ${id}`);
    }));
  messageOption(
    trash
      .command("empty")
      .description("Empty the trash: delete everything in it for good (manager or admin)")
  )
    .action(guarded(async (_o: object, cmd: Command) => {
      out(cmd, await trashEmpty(clientFor(cmd)), (r) => `Trash emptied (${str((r as Obj).deleted)} items)`);
    }));
}
