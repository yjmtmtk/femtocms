import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, FemtoClient } from "../src/client";
import { MAX_BATCH_BYTES } from "../../worker/src/core/batch-limits";
import { sizeLabel } from "../../worker/src/render/core.js";
import {
  collectionsCreate, collectionsDelete, collectionsUpdate, previewCmd, previewText, trashEmpty, trashRestore, usageCmd, usageText,
} from "../src/commands/content";
import {
  balanceText, entriesBalance, entriesBatch, entriesCreate, splitBatches, entriesDelete, entriesGet, entriesList, entriesPublish, entriesStats, statsText,
  entriesUpdate, writtenText,
} from "../src/commands/entries";
import {
  mediaDelete, mediaCopy, mediaListText, mediaPrune, mediaReplace, mediaRestore, mediaUpdate, mediaUpload, mediaUrl, mediaUrlText, mediaVersions, pruneText, storedText,
} from "../src/commands/media";
import { keysCreate, keysList, keysRevoke } from "../src/commands/keys";
import { droppedNotice, exportCmd, importCmd } from "../src/commands/transfer";
import { setExit } from "../src/output";
import { buildProgram } from "../src/index";
import { STREAM_UPLOAD_MAX, uploadFile } from "../src/media-upload";
import { ensureLocalDir, writeLocalState } from "../src/deploy/local";
import { hashKey } from "../../worker/src/core/key-format";

interface Call {
  method: string;
  path: string;
  search: string;
  headers: Headers;
  json?: any;
  body?: BodyInit | null;
  /** The size of a Uint8Array body, or of a streamed body once the fake server has read it. */
  size?: number;
  /** A streamed body, read in full (only for small files). */
  bytes?: Buffer;
}
type Handler = unknown | ((call: Call) => Response | unknown);

/** A fake server: routes are keyed "METHOD /path?query" (exact) or "METHOD /path". Every request is recorded in order. */
function recorder(routes: Record<string, Handler> = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body;
    const call: Call = { method, path: url.pathname, search: url.search, headers: new Headers(init?.headers), body };
    if (typeof body === "string") call.json = JSON.parse(body);
    else if (ArrayBuffer.isView(body)) call.size = body.byteLength;
    else if (body && typeof body === "object" && Symbol.asyncIterator in body) {
      const chunks: Buffer[] = [];
      for await (const c of body as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(c));
      const all = Buffer.concat(chunks);
      call.bytes = all;
      call.size = all.byteLength;
    }
    calls.push(call);
    const key = [`${method} ${url.pathname}${url.search}`, `${method} ${url.pathname}`].find((k) => k in routes);
    if (!key) {
      return Response.json({ error: { code: "not_found", message: `no route ${method} ${url.pathname}${url.search}` } }, { status: 404 });
    }
    const h = routes[key];
    const res = typeof h === "function" ? (h as (c: Call) => unknown)(call) : h;
    if (res instanceof Response) return res;
    if (res === null) return new Response(null, { status: 204 });
    return Response.json(res);
  }) as typeof fetch;
  return { calls, fetchImpl, client: new FemtoClient({ url: "https://cms.test", key: "fcms_admin_x" }, fetchImpl) };
}

const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

const newsCollection = {
  id: "c_000000000001", name: "news", label: "お知らせ", description: null, kind: "list", public: true,
  fields: [
    { name: "title", type: "text", required: true },
    { name: "body", type: "markdown" },
    { name: "price", type: "number" },
    { name: "featured", type: "boolean" },
    { name: "tags", type: "select", options: ["a", "b", "c"], multiple: true },
    { name: "kind", type: "select", options: ["x", "y"] },
    { name: "gallery", type: "image", multiple: true },
    { name: "related", type: "reference", collection: "news", multiple: true },
    { name: "meta", type: "json" },
  ],
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
};
const entry = { id: "e_000000000001", slug: null, status: "draft", createdAt: "", updatedAt: "", publishedAt: null, data: {}, html: {} };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "femtocms-cmd-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
const file = (name: string, text: string) => {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
};

describe("collections", () => {
  it("create posts a JSON definition as it is, whatever the extension", async () => {
    const r = recorder({ "POST /api/collections": entry });
    await collectionsCreate(r.client, { file: file("d.json", '{"name":"x","fields":[]}') });
    expect(r.calls[0]!.json).toEqual({ name: "x", fields: [] });
    await collectionsCreate(r.client, { file: file("def.txt", '{"name":"news","label":"お知らせ"}') });
    expect(r.calls[1]!.json).toEqual({ name: "news", label: "お知らせ" });
  });

  it("YAML definition files are refused, naming JSON, before any request", async () => {
    const r = recorder({ "POST /api/collections": entry, "PATCH /api/collections/news": newsCollection });
    for (const name of ["def.yaml", "def.yml", "DEF.YML"]) {
      const p = join(dir, name);
      const msg = `${p} is YAML. Collection definitions are JSON only: write the same keys as JSON (femtocms guide news prints an example)`;
      // the file does not even need to exist: the extension alone is refused
      await expect(collectionsCreate(r.client, { file: p })).rejects.toThrow(msg);
      await expect(collectionsUpdate(r.client, "news", { file: p })).rejects.toThrow(msg);
    }
    expect(r.calls).toHaveLength(0);
  });

  it("invalid JSON is refused with is not valid JSON, also for YAML text in a .txt file", async () => {
    const r = recorder({ "POST /api/collections": entry });
    const bad = file("bad.json", "{not json");
    await expect(collectionsCreate(r.client, { file: bad })).rejects.toThrow(`${bad} is not valid JSON (collection definitions are JSON only): `);
    const txt = file("def.txt", "name: news\nlabel: x\n");
    await expect(collectionsCreate(r.client, { file: txt })).rejects.toThrow(`${txt} is not valid JSON (collection definitions are JSON only): `);
    expect(r.calls).toHaveLength(0);
  });

  it("create without --file fails before any request", async () => {
    const r = recorder({ "POST /api/collections": entry });
    await expect(collectionsCreate(r.client, {})).rejects.toThrow("--file");
    expect(r.calls).toHaveLength(0);
  });

  it("update adds --allow-remove names to the PATCH body", async () => {
    const r = recorder({ "PATCH /api/collections/news": newsCollection });
    await collectionsUpdate(r.client, "news", { file: file("d.json", '{"label":"L","fields":[]}'), allowRemove: ["body", "items.sku"] });
    expect(r.calls[0]!.json).toEqual({ label: "L", fields: [], allowRemove: ["body", "items.sku"] });
    await collectionsUpdate(r.client, "news", { file: file("d2.json", '{"label":"L"}'), allowRemove: [] });
    expect(r.calls[1]!.json).toEqual({ label: "L" });
  });

  it("update PATCHes the --file content; delete sends DELETE", async () => {
    const r = recorder({ "PATCH /api/collections/news": newsCollection, "DELETE /api/collections/news": null });
    await collectionsUpdate(r.client, "news", { file: file("u.json", '{"label":"新しい"}') });
    expect(r.calls[0]).toMatchObject({ method: "PATCH", path: "/api/collections/news", json: { label: "新しい" } });
    await expect(collectionsUpdate(r.client, "news", {})).rejects.toThrow("--file");
    await collectionsDelete(r.client, "news");
    expect(r.calls[1]).toMatchObject({ method: "DELETE", path: "/api/collections/news" });
  });
});

describe("entries list", () => {
  it("maps --filter / --fields / --expand / --sort to the query", async () => {
    const r = recorder({ "GET /api/news": { items: [], total: 0, limit: 10, offset: 0 } });
    await entriesList(r.client, "news", {
      limit: "5", offset: "10", sort: "-publishedAt", filter: ["kind=x", "price[gte]=100", "price[lte]=500"],
      fields: "title,price", expand: "related", status: "all",
    });
    const q = new URLSearchParams(r.calls[0]!.search);
    expect(Object.fromEntries(q)).toEqual({
      limit: "5", offset: "10", sort: "-publishedAt", "filter[kind]": "x", "filter[price][gte]": "100",
      "filter[price][lte]": "500", fields: "title,price", expand: "related", status: "all", total: "1",
    });
  });

  it("does not send status unless given (the server default is published). An invalid --filter is an error", async () => {
    const r = recorder({ "GET /api/news": { items: [] } });
    await entriesList(r.client, "news", {});
    expect(r.calls[0]!.search).toBe("?total=1");
    await expect(entriesList(r.client, "news", { filter: ["nope"] })).rejects.toThrow("--filter");
  });
});

describe("entries stats", () => {
  it("asks for the fields with the list's filters and status", async () => {
    const r = recorder({ "GET /api/sales": { entries: 0, stats: {} } });
    await entriesStats(r.client, "sales", "amount,qty", { filter: ["day[gte]=2026-12-01", "title=x"], status: "all" });
    expect(Object.fromEntries(new URLSearchParams(r.calls[0]!.search))).toEqual({
      stats: "amount,qty", status: "all", "filter[day][gte]": "2026-12-01", "filter[title]": "x" });
  });
  it("a bad --filter is an error before any request", async () => {
    const r = recorder({});
    await expect(entriesStats(r.client, "sales", "amount", { filter: ["nonsense"] })).rejects.toThrow("--filter has an invalid format");
    expect(r.calls).toEqual([]);
  });
  it("prints one row per field, then the entries", () => {
    expect(statsText({ entries: 3, stats: {
      amount: { count: 2, sum: 30, avg: 15, min: 10, max: 20 }, qty: { count: 0, sum: 0, avg: null, min: null, max: null } } }))
      .toMatch(/^field\s+count\s+sum\s+avg\s+min\s+max\namount\s+2\s+30\s+15\s+10\s+20\nqty\s+0\s+0\s+-\s+-\s+-\nentries: 3$/);
  });
});

describe("entries balance", () => {
  const stock = {
    name: "stock",
    fields: [{ name: "item", type: "reference" }, { name: "qty", type: "number", integer: true, balance: { by: "item", min: 0 } }],
  };

  it("asks for every group, or reads the by field and asks for one", async () => {
    const r = recorder({ "GET /api/stock": { items: [], limit: 10, offset: 0, hasMore: false }, "GET /api/collections/stock": stock });
    await entriesBalance(r.client, "stock", undefined, { limit: "5" });
    expect(Object.fromEntries(new URLSearchParams(r.calls[0]!.search))).toEqual({ balance: "1", limit: "5" });
    await entriesBalance(r.client, "stock", "e_a", {});
    expect(r.calls[1]).toMatchObject({ method: "GET", path: "/api/collections/stock" });
    expect(Object.fromEntries(new URLSearchParams(r.calls[2]!.search))).toEqual({ balance: "1", "filter[item]": "e_a" });
  });

  it("passes --offset through", async () => {
    const r = recorder({ "GET /api/stock": { items: [], limit: 10, offset: 20, hasMore: false } });
    await entriesBalance(r.client, "stock", undefined, { offset: 20 });
    expect(Object.fromEntries(new URLSearchParams(r.calls[0]!.search))).toEqual({ balance: "1", offset: "20" });
  });

  it("a value for a collection without a balance, or without by, is an error", async () => {
    const plain = { name: "news", fields: [{ name: "title", type: "text" }] };
    const all = { name: "pool", fields: [{ name: "qty", type: "number", integer: true, balance: { min: 0 } }] };
    const r = recorder({ "GET /api/collections/news": plain, "GET /api/collections/pool": all });
    await expect(entriesBalance(r.client, "news", "x", {})).rejects.toThrow('Collection "news" has no balance field');
    await expect(entriesBalance(r.client, "pool", "x", {})).rejects.toThrow(
      'Collection "pool" has one balance for all its lines: leave out the value',
    );
    expect(r.calls.every((c) => c.path.startsWith("/api/collections/"))).toBe(true);
  });

  it("prints a table of groups", () => {
    expect(balanceText({ items: [{ item: "e_a", qty: 7 }], hasMore: true, nextOffset: 10 })).toMatch(/item\s+qty\ne_a\s+7\nMore: --offset 10$/);
    expect(balanceText({ items: [], hasMore: false })).toBe("(no lines)");
  });
});

describe("entries create", () => {
  it("--file puts the front matter and the body into data", async () => {
    const post = file("post.md", "---\ntitle: 冬\n---\n# 本文");
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await entriesCreate(r.client, "news", { file: post, publish: true });
    expect(r.calls.find((c) => c.method === "POST")!.json).toEqual({ data: { title: "冬", body: "# 本文" }, status: "published" });
  });

  it("does not send status without --publish. --slug can be passed", async () => {
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await entriesCreate(r.client, "news", { data: '{"title":"a"}', slug: "a" });
    expect(r.calls.map((c) => c.method)).toEqual(["GET", "POST"]); // the collection kind decides POST vs PUT
    expect(r.calls[1]!.json).toEqual({ data: { title: "a" }, slug: "a" });
  });

  it("--published-at becomes publishedAt in the body", async () => {
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await entriesCreate(r.client, "news", { data: '{"title":"a"}', publishedAt: "2026-01-02T03:04:05Z", publish: true });
    expect(r.calls[1]!.json).toEqual({ data: { title: "a" }, status: "published", publishedAt: "2026-01-02T03:04:05Z" });
  });

  it("--set converts values to the field type", async () => {
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await entriesCreate(r.client, "news", {
      set: [
        "price=1000", "featured=true", "tags=a, b", "kind=x", "gallery=m_000000000001,m_000000000002",
        "related=e_000000000001", 'meta={"a":[1,2]}', "title=a=b",
      ],
    });
    expect(r.calls.find((c) => c.method === "POST")!.json).toEqual({
      data: {
        price: 1000, featured: true, tags: ["a", "b"], kind: "x", gallery: ["m_000000000001", "m_000000000002"],
        related: ["e_000000000001"], meta: { a: [1, 2] }, title: "a=b",
      },
    });
  });

  it("an invalid --set value or an unknown field fails before anything is written", async () => {
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await expect(entriesCreate(r.client, "news", { set: ["price=abc"] })).rejects.toThrow("price");
    await expect(entriesCreate(r.client, "news", { set: ["price="] })).rejects.toThrow("price");
    await expect(entriesCreate(r.client, "news", { set: ["featured=yes"] })).rejects.toThrow("featured");
    await expect(entriesCreate(r.client, "news", { set: ["meta={bad"] })).rejects.toThrow("meta");
    await expect(entriesCreate(r.client, "news", { set: ["novalue"] })).rejects.toThrow("--set");
    const err = await entriesCreate(r.client, "news", { set: ["nope=1"] }).catch((e: Error) => e);
    expect((err as Error).message).toContain("nope");
    expect((err as Error).message).toContain("title, body, price");
    expect(writes(r.calls)).toEqual([]);
  });

  it("priority: --data, then front matter, then --set override one another in that order", async () => {
    const post = file("p.md", "---\ntitle: FM\nprice: 1\n---\nhello");
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await entriesCreate(r.client, "news", { data: '{"title":"D","kind":"y","price":0}', file: post, set: ["price=3"] });
    expect(r.calls.find((c) => c.method === "POST")!.json.data).toEqual({ title: "FM", kind: "y", price: 3, body: "hello" });
  });

  it("--data must be a JSON object", async () => {
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await expect(entriesCreate(r.client, "news", { data: "[1]" })).rejects.toThrow("--data");
    await expect(entriesCreate(r.client, "news", { data: "{x" })).rejects.toThrow("--data");
    expect(r.calls).toEqual([]);
  });

  it("front matter exists only when the file starts with '---\\n'; otherwise the whole text is the body", async () => {
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await entriesCreate(r.client, "news", { file: file("a.md", "# 見出し\n\n---\n\n続き\n") });
    expect(r.calls.find((c) => c.method === "POST")!.json.data).toEqual({ body: "# 見出し\n\n---\n\n続き" });
  });

  it("--body-field chooses where the body goes. A name that does not exist is an error", async () => {
    const col = { ...newsCollection, fields: [{ name: "title", type: "text" }, { name: "intro", type: "markdown" }, { name: "body", type: "markdown" }] };
    const r = recorder({ "GET /api/collections/news": col, "POST /api/news": entry });
    const post = file("a.md", "---\ntitle: t\n---\ntext");
    await entriesCreate(r.client, "news", { file: post, bodyField: "body" });
    expect(r.calls.find((c) => c.method === "POST")!.json.data).toEqual({ title: "t", body: "text" });
    await entriesCreate(r.client, "news", { file: post });
    expect(r.calls.filter((c) => c.method === "POST")[1]!.json.data).toEqual({ title: "t", intro: "text" });
    await expect(entriesCreate(r.client, "news", { file: post, bodyField: "zzz" })).rejects.toThrow("zzz");
  });

  it("a body with no markdown field is an error. With an empty body, only the front matter is sent", async () => {
    const col = { ...newsCollection, fields: [{ name: "title", type: "text" }] };
    const r = recorder({ "GET /api/collections/news": col, "POST /api/news": entry });
    await expect(entriesCreate(r.client, "news", { file: file("a.md", "---\ntitle: t\n---\nbody") })).rejects.toThrow("markdown");
    expect(writes(r.calls)).toEqual([]);
    await entriesCreate(r.client, "news", { file: file("b.md", "---\ntitle: t\n---\n") });
    expect(r.calls.find((c) => c.method === "POST")!.json.data).toEqual({ title: "t" });
  });

  it("front matter that is not a mapping, or is not closed, is an error", async () => {
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    await expect(entriesCreate(r.client, "news", { file: file("a.md", "---\n- a\n- b\n---\nx") })).rejects.toThrow("front matter");
    await expect(entriesCreate(r.client, "news", { file: file("b.md", "---\ntitle: t\nbody") })).rejects.toThrow("front matter");
    expect(writes(r.calls)).toEqual([]);
  });
});

describe("single collections", () => {
  const about = { ...newsCollection, name: "about", kind: "single", fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }] };

  it("entries create sends { data, status? } with PUT /api/<c> for a single collection", async () => {
    const r = recorder({ "GET /api/collections/about": about, "PUT /api/about": entry });
    await entriesCreate(r.client, "about", { data: '{"title":"私たち"}', set: ["body=hi"], publish: true });
    const put = r.calls.find((c) => c.method === "PUT")!;
    expect(put.path).toBe("/api/about");
    expect(put.json).toEqual({ data: { title: "私たち", body: "hi" }, status: "published" });
    expect(r.calls.some((c) => c.method === "POST")).toBe(false);

    await entriesCreate(r.client, "about", { data: '{"title":"x"}' });
    expect(r.calls.filter((c) => c.method === "PUT")[1]!.json).toEqual({ data: { title: "x" } });
    await expect(entriesCreate(r.client, "about", { data: "{}", slug: "s" })).rejects.toThrow("slug");
    await expect(entriesCreate(r.client, "about", { data: "{}", publishedAt: "2026-01-01T00:00:00Z" })).rejects.toThrow("--published-at");
    expect(r.calls.filter((c) => c.method === "PUT")).toHaveLength(2);
  });

  it("entries get without an id does one GET /api/<c> for a single collection", async () => {
    const r = recorder({ "GET /api/about": { ...entry, id: "e_single" }, "GET /api/news/e1": entry });
    expect(await entriesGet(r.client, ["about"])).toMatchObject({ id: "e_single" });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ method: "GET", path: "/api/about" });
    await entriesGet(r.client, ["news", "e1"]);
    expect(r.calls.at(-1)!.path).toBe("/api/news/e1");
  });

  it("entries get without an id on a list collection is one request, then an error", async () => {
    const r = recorder({ "GET /api/news": { items: [entry], total: 1, limit: 10, offset: 0 } });
    await expect(entriesGet(r.client, ["news"])).rejects.toThrow(
      'The collection "news" is a list collection. Give the entry id or slug',
    );
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ method: "GET", path: "/api/news" });
  });
});

describe("entries get with a reserved collection name", () => {
  it.each(["me", "export"])("entries get %s (no id) fails with the 404 of GET /api/collections/%s, one request", async (name) => {
    const notFound = () => Response.json({ error: { code: "not_found", message: `Collection "${name}" not found` } }, { status: 404 });
    // A route at /api/<name> would answer for the fixed route (me, export): it must never be asked.
    const r = recorder({ [`GET /api/collections/${name}`]: notFound, [`GET /api/${name}`]: { leaked: true } });
    await expect(entriesGet(r.client, [name])).rejects.toMatchObject({ status: 404, code: "not_found", message: `Collection "${name}" not found` });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ method: "GET", path: `/api/collections/${name}` });
  });
});

describe("entries update / publish", () => {
  it("update --publish calls POST publish after the PATCH", async () => {
    const r = recorder({
      "PATCH /api/news/e_000000000001": entry,
      "POST /api/news/e_000000000001/publish": { ...entry, status: "published" },
    });
    const result = await entriesUpdate(r.client, ["news", "e_000000000001"], { data: '{"title":"x"}', publish: true });
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "PATCH /api/news/e_000000000001", "POST /api/news/e_000000000001/publish",
    ]);
    expect(r.calls[0]!.json).toEqual({ data: { title: "x" } });
    expect(result).toMatchObject({ status: "published" });
  });

  it("update --published-at alone still sends PATCH { publishedAt }", async () => {
    const r = recorder({ "PATCH /api/news/e1": entry });
    await entriesUpdate(r.client, ["news", "e1"], { publishedAt: "2026-01-02T00:00:00Z" });
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH /api/news/e1"]);
    expect(r.calls[0]!.json).toEqual({ publishedAt: "2026-01-02T00:00:00Z" });
  });

  it("publish --at sends publishedAt; without it no body", async () => {
    const r = recorder({ "POST /api/news/e1/publish": entry });
    await entriesPublish(r.client, ["news", "e1"], { at: "2099-01-01T00:00:00Z" });
    await entriesPublish(r.client, ["news", "e1"], {});
    expect(r.calls[0]!.json).toEqual({ publishedAt: "2099-01-01T00:00:00Z" });
    expect(r.calls[1]!.json).toBeUndefined();
  });

  it("publish --until sends unpublishAt; update --unpublish-at sends it, and none clears it", async () => {
    const r = recorder({ "POST /api/news/e1/publish": entry, "PATCH /api/news/e1": entry });
    await entriesPublish(r.client, ["news", "e1"], { until: "2099-02-01T00:00:00Z" });
    await entriesUpdate(r.client, ["news", "e1"], { unpublishAt: "2099-03-01T00:00:00Z" });
    await entriesUpdate(r.client, ["news", "e1"], { unpublishAt: "none" });
    expect(r.calls.map((c) => c.json)).toEqual([
      { unpublishAt: "2099-02-01T00:00:00Z" }, { unpublishAt: "2099-03-01T00:00:00Z" }, { unpublishAt: null },
    ]);
  });

  it("update with nothing to change is an error. publish / unpublish / delete call their matching API", async () => {
    const r = recorder({
      "POST /api/news/e1/publish": entry, "POST /api/news/e1/unpublish": entry, "DELETE /api/news/e1": null,
    });
    await expect(entriesUpdate(r.client, ["news", "e1"], {})).rejects.toThrow("Nothing to update");
    await entriesPublish(r.client, ["news", "e1"], {});
    await entriesDelete(r.client, ["news", "e1"], {});
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/news/e1/publish", "DELETE /api/news/e1"]);
  });
});

describe("media prune / usage", () => {
  const item = (id: string, filename: string, size: number) => ({ id, filename, size, createdAt: "2026-12-01T00:00:00.000Z" });

  it("media prune POSTs apply as a boolean", async () => {
    const r = recorder({ "POST /api/media/prune": { applied: false, items: [], count: 0, bytes: 0 } });
    await mediaPrune(r.client, {});
    expect(r.calls[0]).toMatchObject({ method: "POST", path: "/api/media/prune", json: { apply: false } });
    await mediaPrune(r.client, { apply: true });
    expect(r.calls[1]!.json).toEqual({ apply: true });
  });

  it("the media prune help says (at least 1 hour old)", () => {
    const media = buildProgram().commands.find((c) => c.name() === "media")!;
    expect(media.commands.find((c) => c.name() === "prune")!.description()).toContain("(at least 1 hour old)");
  });

  it("media delete POSTs every id and force to /api/media/delete", async () => {
    const r = recorder({ "POST /api/media/delete": { trashed: ["m_a", "m_b"] } });
    expect(await mediaDelete(r.client, ["m_a", "m_b"], { force: true })).toEqual({ trashed: ["m_a", "m_b"] });
    expect(r.calls[0]).toMatchObject({ method: "POST", path: "/api/media/delete", json: { ids: ["m_a", "m_b"], force: true } });
    await mediaDelete(r.client, ["m_a"], {});
    expect(r.calls[1]!.json).toEqual({ ids: ["m_a"], force: false });
    await mediaDelete(r.client, ["m_a"], { permanent: true });
    expect(r.calls[2]!.json).toEqual({ ids: ["m_a"], permanent: true });
  });

  it("usage GETs /api/usage", async () => {
    const r = recorder({ "GET /api/usage": { database: { bytes: 1 } } });
    expect(await usageCmd(r.client)).toEqual({ database: { bytes: 1 } });
    expect(r.calls[0]).toMatchObject({ method: "GET", path: "/api/usage" });
  });

  it("pruneText without apply lists the candidates, the total and the next command", () => {
    const text = pruneText({
      applied: false, count: 2, bytes: 8800000,
      items: [item("m_000000000001", "old.png", 1536), item("m_000000000002", "unused.jpg", 8798464)],
    });
    for (const s of ["m_000000000001", "old.png", "m_000000000002", "unused.jpg", "1.5 KB", sizeLabel(8800000), "femtocms media prune --apply"]) {
      expect(text).toContain(s);
    }
  });

  it("pruneText without apply warns that media used only in the website's own HTML is listed too", () => {
    const text = pruneText({ applied: false, count: 1, bytes: 10, items: [item("m_000000000001", "a.png", 10)] });
    expect(text).toContain("website's own HTML");
    expect(text).toContain("check the list before applying");
    expect(text).toContain("checks again when it runs");
  });

  it("pruneText ends with the apply command", () => {
    const r = { applied: false, count: 1, bytes: 10, items: [item("m_000000000001", "a.png", 10)] };
    expect(pruneText(r)).toMatch(/femtocms media prune --apply$/);
  });

  it("pruneText says that emptying the trash deletes everything in it, not only the pruned files", () => {
    const text = pruneText({ applied: true, count: 1, bytes: 2048, items: [item("m_000000000001", "old.png", 2048)] });
    expect(text).toContain("To free the space for good, a manager or admin runs: femtocms trash empty (this permanently deletes everything in the trash, not only these files)");
  });

  it("prune and usage name swept form uploads", () => {
    const text = pruneText({ applied: true, count: 0, bytes: 0, items: [], swept: ["m_000000000001", "m_000000000002"] });
    expect(text).toContain("Deleted for good 2 form uploads no entry used.");
    expect(pruneText({ applied: true, count: 0, bytes: 0, items: [], swept: ["m_000000000001"] })).toContain("Deleted for good 1 form upload no entry used.");
    expect(pruneText({ applied: true, count: 0, bytes: 0, items: [], swept: [] })).not.toContain("form upload");
    const withItems = pruneText({ applied: true, count: 1, bytes: 10, items: [item("m_000000000003", "a.png", 10)], swept: ["m_000000000001"] });
    expect(withItems).toContain("Moved 1 file");
    expect(withItems).toContain("Deleted for good 1 form upload no entry used.");
    const usage = usageText({ database: { bytes: 1 }, media: { count: 3, bytes: 30, orphans: { count: 2, bytes: 20 } }, entries: {} });
    expect(usage).toMatch(/form uploads\s+2 files\s+20 B/);
  });

  it("pruneText uses singular grammar for one file and plural for several", () => {
    const one = pruneText({ applied: false, count: 1, bytes: 10, items: [item("m_000000000001", "a.png", 10)] });
    expect(one).toContain("1 file (10 B) is not used by any entry and is at least 1 hour old:");
    const two = pruneText({ applied: false, count: 2, bytes: 20, items: [item("m_000000000001", "a.png", 10), item("m_000000000002", "b.png", 10)] });
    expect(two).toContain("2 files (20 B) are not used by any entry and are at least 1 hour old:");
  });

  it("pruneText with nothing to prune says so and suggests no command", () => {
    const text = pruneText({ applied: false, count: 0, bytes: 0, items: [] });
    expect(text).toContain("Nothing to prune");
    expect(text).toContain("less than 1 hour old");
    expect(text).not.toContain("--apply");
  });

  it("pruneText with apply says what moved, how to undo (trash restore) and how to free space (trash empty)", () => {
    const text = pruneText({ applied: true, count: 1, bytes: 2048, items: [item("m_000000000001", "old.png", 2048)] });
    expect(text).toContain("Moved 1 file");
    expect(text).toContain("2.0 KB");
    expect(text).toContain("m_000000000001");
    expect(text).toContain("femtocms trash restore");
    expect(text).toContain("femtocms trash empty");
  });

  const usage = (bytes: number | null): { database: { bytes: number | null }; media: Record<string, { count: number; bytes: number } | number>; entries: unknown; storageWarning?: boolean; databaseWarning?: boolean } => ({
    database: { bytes },
    media: {
      count: 10, bytes: 20 * 1024 * 1024,
      inUse: { count: 5, bytes: 10 * 1024 * 1024 }, unused: { count: 3, bytes: 6 * 1024 * 1024 },
      recent: { count: 1, bytes: 1024 * 1024 }, trashed: { count: 1, bytes: 3 * 1024 * 1024 },
    },
    entries: { count: 7, drafts: 2, trashed: 1, revisions: 12 },
  });

  it("usageText shows D1 and media sizes next to the free-tier limits", () => {
    const text = usageText(usage(2 * 1024 * 1024));
    expect(text).toContain("2.0 MB");
    expect(text).toContain("500 MB");
    expect(text).toContain("20.0 MB");
    expect(text).toContain("10 GB");
    expect(text).toMatch(/in use\s+5 files\s+10\.0 MB/);
    expect(text).toMatch(/unused\s+3 files\s+6\.0 MB/);
    expect(text).toMatch(/recent\s+1 file\s+1\.0 MB/);
    expect(text).toMatch(/trashed\s+1 file\s+3\.0 MB/);
    expect(text).toContain("7 entries");
    expect(text).toContain("12 revisions");
  });

  it("usageText shows versions, uploads and the 80 % warning", () => {
    const u = usage(1024);
    u.media.uploads = { count: 2, bytes: 64 * 1024 * 1024 };
    const text = usageText(u);
    expect(text).toMatch(/Media \(R2\): 10 files, 20\.0 MB[^\n]*every kept version/);
    expect(text).toMatch(/uploads\s+2 files\s+64\.0 MB/);
    expect(text).not.toMatch(/80 %/);
    const warned = usageText({ ...u, storageWarning: true });
    expect(warned).toMatch(/80 %/);
    expect(warned).toContain("10 GB");
    expect(warned).toContain("femtocms media prune");
  });

  it("usageText names both Workers plans for D1, and warns at 80 % of the Free limit", () => {
    const text = usageText(usage(Math.round(1.2 * 1024 * 1024)));
    expect(text.split("\n")[0]).toBe("D1 database: 1.2 MB (Workers Free: 500 MB, Workers Paid: 10 GB)");
    expect(text).not.toContain("Warning: the database");
    const warned = usageText({ ...usage(450_000_000), databaseWarning: true });
    expect(warned.split("\n")).toContain("Warning: the database is at 80 % or more of the Workers Free limit (500 MB); Workers Paid allows 10 GB.");
  });

  it("usageText says unknown when the database size is not known", () => {
    expect(usageText(usage(null))).toMatch(/D1 database: unknown/);
  });

  it("writtenText says Scheduled for a published entry with a future publishedAt, and the plain line otherwise", () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    expect(writtenText("Updated")({ id: "e_1", status: "published", publishedAt: future })).toBe(`Scheduled: e_1 (publishes at ${future})`);
    expect(writtenText("Updated")({ id: "e_1", status: "published", publishedAt: "2020-01-01T00:00:00.000Z" })).toBe("Updated: e_1 (published)");
    expect(writtenText("Created")({ id: "e_2", status: "draft", publishedAt: future })).toBe("Created: e_2 (draft)");
  });

  it("writtenText does not call a publish scheduled when only this machine's clock is behind the server's", () => {
    const skewed = new Date(Date.now() + 5000).toISOString();
    expect(writtenText("Published")({ id: "e_1", status: "published", publishedAt: skewed })).toBe("Published: e_1 (published)");
    const later = new Date(Date.now() + 5 * 60000).toISOString();
    expect(writtenText("Published")({ id: "e_1", status: "published", publishedAt: later })).toBe(`Scheduled: e_1 (publishes at ${later})`);
  });

  it("sizeLabel (shared with the renderer)", () => {
    expect(sizeLabel(0)).toBe("0 B");
    expect(sizeLabel(1023)).toBe("1023 B");
    expect(sizeLabel(1536)).toBe("1.5 KB");
    expect(sizeLabel(8800000)).toBe("8.4 MB");
    expect(sizeLabel(3 * 1024 ** 3)).toBe("3.0 GB");
    expect(sizeLabel(1048575)).toBe("1.0 MB");
    expect(sizeLabel(1073741823)).toBe("1.0 GB");
  });
});

describe("media / preview", () => {
  it("preview POSTs and returns the url", async () => {
    const r = recorder({ "POST /api/news/e1/preview": { url: "https://cms.test/preview/t", token: "t", expiresAt: "x" } });
    expect(await previewCmd(r.client, ["news", "e1"], {})).toMatchObject({ url: "https://cms.test/preview/t" });
    expect(r.calls[0]!.json).toBeUndefined();
  });

  it("preview prints the url, the token, and how to see the draft in the website's own design", () => {
    const text = previewText({ url: "https://cms.test/preview/t.k", token: "t.k", expiresAt: "2026-12-12T00:00:00.000Z" });
    expect(text.split("\n")[0]).toBe("https://cms.test/preview/t.k");
    expect(text).toContain("Token: t.k");
    expect(text).toContain("embed.js");
    expect(text).toContain("preview=t.k");
  });

  it("preview follows the collection's href: the entry's own page with ?preview=, not news.html?slug=", () => {
    const text = previewText({ url: "https://cms.test/preview/t.k", token: "t.k", expiresAt: "x", pageUrl: "https://lp.test/news/opening-day?preview=t.k" });
    expect(text).toContain("open https://lp.test/news/opening-day?preview=t.k");
    expect(text).not.toContain("news.html?slug=");
  });

  it("preview --ttl sends what was typed and shows the server's error", async () => {
    const r = recorder({
      "POST /api/news/e1/preview": (call: Call) =>
        (call.json as { ttlSeconds: unknown }).ttlSeconds === 3600
          ? { url: "https://cms.test/preview/t", token: "t", expiresAt: "x" }
          : Response.json(
            { error: { code: "validation_failed", message: "ttlSeconds must be an integer from 1 to 2592000 (seconds)" } },
            { status: 422 },
          ),
    });
    await previewCmd(r.client, ["news", "e1"], { ttl: "3600" });
    expect(r.calls[0]!.json).toEqual({ ttlSeconds: 3600 });
    const sent: unknown[] = [0, "abc", "1.5", ""];
    for (const [i, ttl] of ["0", "abc", "1.5", ""].entries()) {
      await expect(previewCmd(r.client, ["news", "e1"], { ttl }), ttl).rejects.toThrow("ttlSeconds must be an integer");
      expect(r.calls[i + 1]!.json).toEqual({ ttlSeconds: sent[i] });
    }
    expect(r.calls).toHaveLength(5);
  });

  it("media upload --url sends JSON { url, alt, filename }. A file and --url cannot be combined", async () => {
    const r = recorder({ "POST /api/media": { id: "m_000000000001" } });
    await mediaUpload(r.client, undefined, { url: "https://img.test/a.png", alt: "説明", filename: "b.png" });
    expect(r.calls[0]!.json).toEqual({ url: "https://img.test/a.png", alt: "説明", filename: "b.png" });
    await mediaUpload(r.client, undefined, { url: "https://img.test/a.png" });
    expect(r.calls[1]!.json).toEqual({ url: "https://img.test/a.png" });
    await expect(mediaUpload(r.client, undefined, {})).rejects.toThrow("--url");
    await expect(mediaUpload(r.client, file("x.png", "x"), { url: "https://img.test/a.png" })).rejects.toThrow("--url");
    expect(r.calls).toHaveLength(2);
  });

  it("media upload --resume with --private is refused: the collection is set when the upload starts", async () => {
    const r = recorder({ "GET /api/media/uploads/s_000000000001": { uploadId: "s_000000000001", partSize: 5, partCount: 2, parts: [] } });
    await expect(mediaUpload(r.client, file("x.png", "x"), { resume: "s_000000000001", private: "applications" })).rejects.toThrow(
      /--private cannot be used with --resume: the collection is set when the upload starts/,
    );
    expect(r.calls).toHaveLength(0); // refused before anything is sent
    await expect(mediaUpload(r.client, undefined, { resume: "s_000000000001", private: "applications", url: "https://img.test/a.png" })).rejects.toThrow("--url");
  });

  it("media update --alt sends PATCH /api/media/:id { alt }. Without --alt it is an error", async () => {
    const r = recorder({ "PATCH /api/media/m_000000000001": { id: "m_000000000001", alt: "新" } });
    expect(await mediaUpdate(r.client, "m_000000000001", { alt: "新" })).toMatchObject({ alt: "新" });
    expect(r.calls[0]!.json).toEqual({ alt: "新" });
    await mediaUpdate(r.client, "m_000000000001", { alt: "" });
    expect(r.calls[1]!.json).toEqual({ alt: "" });
    await expect(mediaUpdate(r.client, "m_000000000001", {})).rejects.toThrow("Nothing to change. Pass --alt <text> or --public");
    expect(r.calls).toHaveLength(2);
  });

  it("upload --private <collection> sends private=<collection> (a file, --url); without it nothing is sent", async () => {
    const r = recorder({ "POST /api/media": { id: "m_000000000001" } });
    await mediaUpload(r.client, file("a.png", "hello"), { private: "applications" });
    expect(new URLSearchParams(r.calls[0]!.search).get("private")).toBe("applications");
    await mediaUpload(r.client, undefined, { url: "https://img.test/a.png", private: "applications" });
    expect(new URLSearchParams(r.calls[1]!.search).get("private")).toBe("applications");
    expect(r.calls[1]!.json).toEqual({ url: "https://img.test/a.png" });
    await mediaUpload(r.client, file("b.png", "hello"), {});
    expect(new URLSearchParams(r.calls[2]!.search).has("private")).toBe(false);
    await mediaUpload(r.client, undefined, { url: "https://img.test/a.png" });
    expect(new URLSearchParams(r.calls[3]!.search).has("private")).toBe(false);
  });

  it("update --public sends private: false; copy sends private: <c> or false, exactly one, before any request", async () => {
    const r = recorder({ "PATCH /api/media/m_000000000001": { id: "m_000000000001" }, "POST /api/media/m_000000000001/copy": { id: "m_000000000002", version: 1, private: "staff", url: "U", urlExpiresAt: "T" } });
    await mediaUpdate(r.client, "m_000000000001", { public: true });
    expect(r.calls[0]!.json).toEqual({ private: false });
    await mediaUpdate(r.client, "m_000000000001", { alt: "x", public: true });
    expect(r.calls[1]!.json).toEqual({ alt: "x", private: false });
    await expect(mediaUpdate(r.client, "m_000000000001", {})).rejects.toThrow("Nothing to change. Pass --alt <text> or --public");
    await mediaCopy(r.client, "m_000000000001", { private: "staff" });
    expect(r.calls[2]!.json).toEqual({ private: "staff" });
    await mediaCopy(r.client, "m_000000000001", { public: true });
    expect(r.calls[3]!.json).toEqual({ private: false });
    for (const bad of [{}, { public: true, private: "staff" }]) {
      await expect(mediaCopy(r.client, "m_000000000001", bad)).rejects.toThrow("Pass --private <collection> or --public (exactly one)");
    }
    expect(r.calls).toHaveLength(4);
  });

  it("media url sends expires as typed (seconds as a number) and prints the link and its end", async () => {
    const r = recorder({ "POST /api/media/m_000000000001/url": { id: "m_000000000001", url: "U", expiresAt: "T" } });
    await mediaUrl(r.client, "m_000000000001", { expires: "7d" });
    expect(r.calls[0]!.json).toEqual({ expires: "7d" });
    await mediaUrl(r.client, "m_000000000001", { expires: "3600" });
    expect(r.calls[1]!.json).toEqual({ expires: 3600 });
    await mediaUrl(r.client, "m_000000000001", {});
    expect(r.calls[2]!.json).toEqual({});
    expect(mediaUrlText({ url: "U", expiresAt: "T" })).toBe("U\nWorks until T.");
  });

  it("a private item is stored without its signed link, with the line that makes a new one; a public one as before", () => {
    const signed = "https://cms.test/media/m_000000000001/a.png?v=1&exp=1&sig=s";
    const text = storedText("Uploaded")({ id: "m_000000000001", version: 1, private: "applications", stableUrl: null, url: signed, urlExpiresAt: "T" });
    expect(text).toBe("Uploaded: m_000000000001 (version 1, private to applications)\nA link that ends: femtocms media url m_000000000001");
    expect(text).not.toContain("sig=");
    expect(storedText("Uploaded")({ id: "m_1", version: 1, private: false, url: "U" })).toBe("Uploaded: m_1 (version 1)  U");
    expect(storedText("Copied")({ id: "m_2", version: 1, private: "staff", url: "U", urlExpiresAt: "T" }))
      .toBe("Copied: m_2 (version 1, private to staff)\nA link that ends: femtocms media url m_2");
    expect(storedText("Uploaded")({ id: "m_3", version: 1, private: "staff", url: "U", warning: "w" }))
      .toBe("Uploaded: m_3 (version 1, private to staff)\nA link that ends: femtocms media url m_3\nWarning: w");
  });

  it("the media list shows each file's collection in its private column", () => {
    const text = mediaListText({ items: [
      { id: "m_1", filename: "a.pdf", mimeType: "application/pdf", size: 4, createdBy: null, alt: "", private: "applications" },
      { id: "m_2", filename: "b.png", mimeType: "image/png", size: 4, createdBy: null, alt: "", private: false },
    ] });
    const [head, one, two] = text.split("\n");
    expect(head!.split(/\s+/).slice(0, 5)).toEqual(["id", "filename", "mimeType", "size", "private"]);
    expect(one).toMatch(/\s+4\s+applications\s/);
    expect(two).toMatch(/\s+4\s+-\s/);
  });

  it("the media url command is listed with --expires", () => {
    const media = buildProgram().commands.find((c) => c.name() === "media")!;
    const url = media.commands.find((c) => c.name() === "url")!;
    expect(url.description()).toBe("A link to a private file that works without a key until it ends (default 1 hour, at most 7 days)");
    expect(url.options.map((o) => o.long)).toContain("--expires");
    const up = media.commands.find((c) => c.name() === "upload")!;
    expect(up.options.map((o) => o.long)).toContain("--private");
    const upd = media.commands.find((c) => c.name() === "update")!;
    expect(upd.options.map((o) => o.long)).toContain("--public");
    expect(upd.options.map((o) => o.long)).not.toContain("--private");
    const copy = media.commands.find((c) => c.name() === "copy")!;
    expect(copy.options.map((o) => o.long)).toEqual(["--private", "--public", "--message"]);
  });
});

describe("trash", () => {
  it("trash empty sends DELETE /api/trash with no query", async () => {
    const r = recorder({ "DELETE /api/trash": { deleted: 2 } });
    expect(await trashEmpty(r.client)).toEqual({ deleted: 2 });
    expect(r.calls[0]).toMatchObject({ method: "DELETE", path: "/api/trash", search: "" });
  });

  it("the CLI has no trash delete: only list, restore and empty", () => {
    const trash = buildProgram().commands.find((c) => c.name() === "trash")!;
    expect(trash.commands.map((c) => c.name()).sort()).toEqual(["empty", "list", "restore"]);
  });
});

describe("keys", () => {
  it("create <user> posts to /api/users/<user>/keys, with no body unless --replace is given", async () => {
    const r = recorder({ "POST /api/users/Hanako%20K/keys": { key: "fcms_x", info: {} } });
    await keysCreate(r.client, "Hanako K");
    await keysCreate(r.client, "Hanako K", { replace: true });
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/users/Hanako%20K/keys", "POST /api/users/Hanako%20K/keys"]);
    expect(r.calls[0]!.body).toBeUndefined();
    expect(r.calls[1]!.json).toEqual({ replace: true });
  });

  it("list sends ?user= only when a user is given. revoke sends DELETE", async () => {
    const r = recorder({ "GET /api/keys": { items: [] }, "DELETE /api/keys/k_1": { id: "k_1" } });
    await keysList(r.client);
    await keysList(r.client, "hanako");
    await keysRevoke(r.client, "k_1", {});
    expect(r.calls[0]!.search).toBe("");
    expect(r.calls[1]!.search).toBe("?user=hanako");
    expect(r.calls[2]).toMatchObject({ method: "DELETE", path: "/api/keys/k_1" });
  });
});

const media = (id: string, filename: string, url?: string) => ({
  id, filename, mimeType: "image/png", size: 3, width: null, height: null, alt: "説明", createdAt: "t",
  ...(url ? { url } : {}),
});
const exportBody = (m: unknown[]) => ({
  format: "femtocms-export", version: 1, exportedAt: "t", site: "dev-site", collections: [], entries: [], media: m,
});

describe("export", () => {
  let stderr: string[];
  beforeEach(() => {
    stderr = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (stderr.push(String(s)), true)) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exportCmd itself prints nothing (the notice belongs to the export command)", async () => {
    const r = recorder({ "GET /api/export": exportBody([]) });
    await exportCmd(r.client, { out: join(dir, "out"), fetch: r.fetchImpl });
    expect(stderr.join("")).toBe("");
  });

  it("writes data.json and saves each media file to media/<id>-<filename> (the file name is sanitized)", async () => {
    const body = exportBody([
      media("m_000000000001", "a.png", "https://cms.test/media/m_000000000001/a.png"),
      media("m_000000000002", "../../evil/..\\x\u0000y.png", "https://cms.test/media/m_000000000002/x.png"),
    ]);
    const r = recorder({
      "GET /api/export": body,
      "GET /media/m_000000000001/a.png": () => new Response(new Uint8Array([1, 2, 3])),
      "GET /media/m_000000000002/x.png": () => new Response(new Uint8Array([4])),
    });
    const out = join(dir, "out");
    const res = await exportCmd(r.client, { out, fetch: r.fetchImpl });
    expect(res).toMatchObject({ dir: out, media: 2 });
    expect(JSON.parse(readFileSync(join(out, "data.json"), "utf8"))).toEqual(body);
    expect(readFileSync(join(out, "data.json"), "utf8")).toContain("\n  "); // pretty
    if (process.platform !== "win32") expect(statSync(join(out, "data.json")).mode & 0o777).toBe(0o600); // drafts, names, key hashes
    const files = readdirSync(join(out, "media")).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toBe("m_000000000001-a.png");
    expect(files[1]).toMatch(/^m_000000000002-[^/\\\u0000]+$/);
    expect(readdirSync(dir)).toEqual(["out"]); // nothing escaped the export dir
    expect([...readFileSync(join(out, "media", files[0]!))]).toEqual([1, 2, 3]);
    // media is public: the download carries no auth header
    const dl = r.calls.find((c) => c.path.startsWith("/media/"))!;
    expect(dl.headers.has("authorization")).toBe(false);
  });

  it("export writes a large file without buffering it", async () => {
    const MiB = 1024 * 1024;
    let pulled = 0;
    const chunk = new Uint8Array(MiB).fill(7);
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (pulled === 40) return ctl.close();
        pulled++;
        ctl.enqueue(chunk);
      },
    });
    const download = new Response(body);
    // Anything that reads the whole body into memory fails the export.
    for (const name of ["arrayBuffer", "blob", "bytes", "text", "json", "formData"] as const) {
      Object.defineProperty(download, name, { value: () => { throw new Error(`the whole body was read with ${name}()`); } });
    }
    const r = recorder({ "GET /api/export": exportBody([{ ...media("m_000000000001", "clip.mp4", "https://cms.test/media/m_000000000001/clip.mp4?v=1"), size: 40 * MiB }]) });
    const out = join(dir, "out");
    await exportCmd(r.client, { out, fetch: (async () => download) as unknown as typeof fetch });
    const written = join(out, "media", "m_000000000001-clip.mp4");
    expect(statSync(written).size).toBe(40 * MiB);
    expect(pulled).toBe(40);
    expect(readFileSync(written).subarray(39 * MiB).every((b) => b === 7)).toBe(true);
  });

  it("a download that breaks half way leaves no partial file and no data.json", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(new Uint8Array(1024));
        ctl.error(new Error("connection reset"));
      },
    });
    const r = recorder({ "GET /api/export": exportBody([media("m_000000000001", "a.png", "https://cms.test/media/m_000000000001/a.png?v=1")]) });
    const out = join(dir, "out");
    await expect(exportCmd(r.client, { out, fetch: (async () => new Response(body)) as unknown as typeof fetch })).rejects.toThrow(/m_000000000001.*connection reset/);
    expect(readdirSync(join(out, "media"))).toEqual([]);
    expect(existsSync(join(out, "data.json"))).toBe(false);
  });

  it("returns the values the server left out (dropped), or [] when the server sends none", async () => {
    const dropped = [{ collection: "codes", entry: "e_000000000001", path: "data.code", message: "does not match the pattern" }];
    const r = recorder({ "GET /api/export": { ...exportBody([]), dropped } });
    expect(await exportCmd(r.client, { out: join(dir, "a"), fetch: r.fetchImpl })).toMatchObject({ dropped });
    const r2 = recorder({ "GET /api/export": exportBody([]) });
    expect(await exportCmd(r2.client, { out: join(dir, "b"), fetch: r2.fetchImpl })).toMatchObject({ dropped: [] });
    const r3 = recorder({ "GET /api/export": { ...exportBody([]), dropped: "broken" } });
    expect(await exportCmd(r3.client, { out: join(dir, "c"), fetch: r3.fetchImpl })).toMatchObject({ dropped: [] });
  });

  it("downloads private files with the key and public ones without", async () => {
    const body = exportBody([
      { ...media("m_000000000001", "a.pdf", "https://cms.test/media/m_000000000001/a.pdf?v=1"), private: "applications" },
      { ...media("m_000000000002", "b.png", "https://cms.test/media/m_000000000002/b.png?v=1"), private: false },
      media("m_000000000003", "c.png", "https://cms.test/media/m_000000000003/c.png?v=1"),
    ]);
    const r = recorder({
      "GET /api/export": body,
      "GET /media/m_000000000001/a.pdf": () => new Response(new Uint8Array([1])),
      "GET /media/m_000000000002/b.png": () => new Response(new Uint8Array([2])),
      "GET /media/m_000000000003/c.png": () => new Response(new Uint8Array([3])),
    });
    await exportCmd(r.client, { out: join(dir, "out"), fetch: r.fetchImpl });
    const auth = (path: string) => r.calls.find((c) => c.path === path)!.headers.get("authorization");
    expect(auth("/media/m_000000000001/a.pdf")).toBe("Bearer fcms_admin_x");
    expect(auth("/media/m_000000000002/b.png")).toBeNull();
    expect(auth("/media/m_000000000003/c.png")).toBeNull();
  });

  it("sends the profile headers on every same-site download: a private file with the key, a public file with the headers only", async () => {
    const SECRET = "s3cr3t-VALUE-9f2c";
    const body = exportBody([
      { ...media("m_000000000001", "a.pdf", "https://cms.test/media/m_000000000001/a.pdf?v=1"), private: "applications" },
      media("m_000000000002", "b.png", "https://cms.test/media/m_000000000002/b.png?v=1"),
    ]);
    const r = recorder({
      "GET /api/export": body,
      "GET /media/m_000000000001/a.pdf": () => new Response(new Uint8Array([1])),
      "GET /media/m_000000000002/b.png": () => new Response(new Uint8Array([2])),
    });
    const client = new FemtoClient({ url: "https://cms.test", key: "fcms_admin_x", headers: { "CF-Access-Client-Secret": SECRET } }, r.fetchImpl);
    await exportCmd(client, { out: join(dir, "out"), fetch: r.fetchImpl });
    const at = (path: string) => r.calls.find((c) => c.path === path)!.headers;
    expect(at("/api/export").get("cf-access-client-secret")).toBe(SECRET);
    expect(at("/media/m_000000000001/a.pdf").get("authorization")).toBe("Bearer fcms_admin_x");
    expect(at("/media/m_000000000001/a.pdf").get("cf-access-client-secret")).toBe(SECRET);
    expect(at("/media/m_000000000002/b.png").get("authorization")).toBeNull();
    expect(at("/media/m_000000000002/b.png").get("cf-access-client-secret")).toBe(SECRET);
  });

  it("never sends the profile headers to another origin: a public file there gets none, a private one fails without them", async () => {
    const SECRET = "s3cr3t-VALUE-9f2c";
    const body = exportBody([media("m_000000000002", "b.png", "https://cdn.elsewhere.test/media/m_000000000002/b.png?v=1")]);
    const r = recorder({ "GET /api/export": body, "GET /media/m_000000000002/b.png": () => new Response(new Uint8Array([2])) });
    const client = new FemtoClient({ url: "https://cms.test", key: "fcms_admin_x", headers: { "CF-Access-Client-Secret": SECRET } }, r.fetchImpl);
    await exportCmd(client, { out: join(dir, "out"), fetch: r.fetchImpl });
    const dl = r.calls.find((c) => c.path === "/media/m_000000000002/b.png")!;
    expect([...dl.headers.keys()]).toEqual([]);

    const priv = exportBody([{ ...media("m_000000000001", "a.pdf", "https://cdn.elsewhere.test/media/m_000000000001/a.pdf?v=1"), private: "applications" }]);
    const r2 = recorder({ "GET /api/export": priv });
    const c2 = new FemtoClient({ url: "https://cms.test", key: "fcms_admin_x", headers: { "CF-Access-Client-Secret": SECRET } }, r2.fetchImpl);
    const e = await exportCmd(c2, { out: join(dir, "out2"), fetch: r2.fetchImpl }).catch((x: Error) => x);
    expect((e as Error).message).toMatch(/m_000000000001.*another site/);
    expect((e as Error).message).not.toContain(SECRET);
    expect(r2.calls.map((c) => c.path)).toEqual(["/api/export"]);
  });

  it("never sends the key to another site: a private file on another origin fails", async () => {
    const body = exportBody([{ ...media("m_000000000001", "a.pdf", "https://elsewhere.test/media/m_000000000001/a.pdf?v=1"), private: "applications" }]);
    const r = recorder({ "GET /api/export": body });
    await expect(exportCmd(r.client, { out: join(dir, "out"), fetch: r.fetchImpl })).rejects.toThrow(/m_000000000001.*another site/);
    expect(r.calls.map((c) => c.path)).toEqual(["/api/export"]);
  });

  it("droppedNotice names each left-out value, at most 10 unless told otherwise, and is empty when nothing was left out", () => {
    expect(droppedNotice([])).toBe("");
    const one = { collection: "codes", entry: "e_000000000001", path: "data.code", message: "does not match the pattern" };
    expect(droppedNotice([one])).toBe(
      "Left out 1 value that does not pass its field's current definition:\n" +
      "  codes e_000000000001 data.code: does not match the pattern",
    );
    const twelve = Array.from({ length: 12 }, () => one);
    const many = droppedNotice(twelve).split("\n");
    expect(many[0]).toContain("Left out 12 values");
    expect(many).toHaveLength(12); // heading + 10 + "... and 2 more"
    expect(many[11]).toBe("  ... and 2 more (all are listed under \"dropped\" in data.json)");
    expect(droppedNotice(twelve, Infinity).split("\n")).toHaveLength(13);
  });

  it("when a download fails, stops naming the media id and leaves no data.json", async () => {
    const r = recorder({
      "GET /api/export": exportBody([media("m_000000000001", "a.png", "https://cms.test/media/m_000000000001/a.png")]),
      "GET /media/m_000000000001/a.png": () => new Response("nope", { status: 404 }),
    });
    const out = join(dir, "out");
    await expect(exportCmd(r.client, { out, fetch: r.fetchImpl })).rejects.toThrow("m_000000000001");
    expect(existsSync(join(out, "data.json"))).toBe(false);
  });

  it("the default for --out is ./femtocms-export-YYYYMMDD-HHmmss", async () => {
    const r = recorder({ "GET /api/export": exportBody([]) });
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const res = (await exportCmd(r.client, { fetch: r.fetchImpl })) as { dir: string };
      expect(res.dir).toMatch(/^\.\/femtocms-export-\d{8}-\d{6}$/);
      expect(existsSync(join(dir, res.dir, "data.json"))).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("import", () => {
  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never); // the export notice
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  function makeDir(m: unknown[], files: Record<string, string>) {
    const d = join(dir, "exp");
    mkdirSync(join(d, "media"), { recursive: true });
    writeFileSync(join(d, "data.json"), JSON.stringify(exportBody(m)));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(d, "media", name), content);
    return d;
  }
  const imported = { collections: 0, entries: 0, media: 2 };

  it("PUTs media/<id>-* first, then POSTs data.json unchanged to /api/import", async () => {
    const d = makeDir(
      [
        media("m_000000000001", "a.png", "https://cms.test/media/m_000000000001/a.png"),
        media("m_000000000002", "remote.png", "https://other.test/r.png"),
      ],
      { "m_000000000001-a.png": "PNGDATA" },
    );
    const r = recorder({ "PUT /api/media/m_000000000001": media("m_000000000001", "a.png"), "POST /api/import": imported });
    await importCmd(r.client, d);
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /api/media/m_000000000001", "POST /api/import"]);
    const put = r.calls[0]!;
    expect(new URLSearchParams(put.search).get("filename")).toBe("a.png");
    expect(new URLSearchParams(put.search).has("alt")).toBe(false); // the alt text travels in data.json
    expect(put.headers.get("content-type")).toBe("image/png");
    expect(put.bytes!.toString()).toBe("PNGDATA"); // streamed from disk
    expect(put.headers.get("content-length")).toBe("7");
    const post = r.calls[1]!.json;
    expect(Object.keys(post)).toEqual(["data"]); // no mode, no confirm
    expect(post.data.media[0].url).toBe("https://cms.test/media/m_000000000001/a.png"); // sent unchanged: the server never reads it
    expect(post.data.media[1].url).toBe("https://other.test/r.png");
  });

  it("import sends files over 64 MiB in parts, as an importId session", async () => {
    const MiB = 1024 * 1024;
    const PART = 33554432;
    const m = { ...media("m_000000000001", "clip.mp4"), mimeType: "video/mp4" };
    const d = makeDir([m], { "m_000000000001-clip.mp4": "" });
    truncateSync(join(d, "media", "m_000000000001-clip.mp4"), 70 * MiB); // a sparse file
    const session = "s_000000000001";
    const r = recorder({
      "POST /api/media/uploads": (c: Call) => ({ uploadId: session, partSize: PART, partCount: Math.ceil(c.json.size / PART) }),
      [`PUT /api/media/uploads/${session}/parts/1`]: { n: 1 },
      [`PUT /api/media/uploads/${session}/parts/2`]: { n: 2 },
      [`PUT /api/media/uploads/${session}/parts/3`]: { n: 3 },
      [`POST /api/media/uploads/${session}/complete`]: m,
      "POST /api/import": imported,
    });
    await importCmd(r.client, d);
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/media/uploads",
      `PUT /api/media/uploads/${session}/parts/1`, `PUT /api/media/uploads/${session}/parts/2`, `PUT /api/media/uploads/${session}/parts/3`,
      `POST /api/media/uploads/${session}/complete`,
      "POST /api/import",
    ]);
    expect(r.calls[0]!.json).toEqual({ filename: "clip.mp4", size: 70 * MiB, mimeType: "video/mp4", importId: "m_000000000001" });
    expect(r.calls.filter((c) => c.path.includes("/parts/")).map((c) => c.size)).toEqual([PART, PART, 70 * MiB - 2 * PART]);
  });

  it("import sends a file of up to 64 MiB in one PUT, with no 20 MB step in between", async () => {
    const MiB = 1024 * 1024;
    const d = makeDir([{ ...media("m_000000000001", "clip.mp4"), mimeType: "video/mp4" }], { "m_000000000001-clip.mp4": "" });
    truncateSync(join(d, "media", "m_000000000001-clip.mp4"), 30 * MiB);
    const r = recorder({ "PUT /api/media/m_000000000001": { id: "m_000000000001" }, "POST /api/import": imported });
    await importCmd(r.client, d);
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /api/media/m_000000000001", "POST /api/import"]);
    expect(r.calls[0]!.headers.get("content-length")).toBe(String(30 * MiB));
    expect(r.calls[0]!.headers.get("content-type")).toBe("video/mp4");
  });

  it("the output of export can be imported as it is (the PUT comes before the import)", async () => {
    const m = media("m_000000000001", "a b.png", "https://cms.test/media/m_000000000001/a%20b.png");
    const server = recorder({
      "GET /api/export": exportBody([m]),
      "GET /media/m_000000000001/a%20b.png": () => new Response("BYTES"),
      "PUT /api/media/m_000000000001": m,
      "POST /api/import": imported,
    });
    const out = join(dir, "round");
    await exportCmd(server.client, { out, fetch: server.fetchImpl });
    server.calls.length = 0;
    await importCmd(server.client, out);
    expect(server.calls.map((c) => c.method)).toEqual(["PUT", "POST"]);
  });

  it("import has no --replace or --confirm, and the CLI has no reset command", () => {
    const program = buildProgram();
    const cmd = program.commands.find((c) => c.name() === "import")!;
    expect(cmd.options.map((o) => o.long)).toEqual(["--message"]);
    expect(cmd.helpInformation()).toMatch(/empty site/);
    expect(program.commands.map((c) => c.name())).not.toContain("reset");
  });

  it("the import help says media files are sent before the import call", () => {
    const cmd = buildProgram().commands.find((c) => c.name() === "import")!;
    expect(cmd.helpInformation()).toMatch(/before\s+the\s+data\s+is\s+validated/);
  });

  it("a missing or corrupt data.json gives a clear error", async () => {
    const r = recorder();
    await expect(importCmd(r.client, join(dir, "missing"))).rejects.toThrow("data.json");
    const bad = join(dir, "bad");
    mkdirSync(bad);
    writeFileSync(join(bad, "data.json"), "{x");
    await expect(importCmd(r.client, bad)).rejects.toThrow("data.json");
    expect(r.calls).toEqual([]);
  });
});

describe("commander wiring", () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(String(s)), true)) as never);
    vi.stubEnv("FEMTOCMS_URL", "https://cms.test");
    vi.stubEnv("FEMTOCMS_KEY", "fcms_admin_x");
    setExit((code) => {
      throw new Error(`exit ${code}`);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    setExit((code) => process.exit(code));
  });
  const run = (...args: string[]) => buildProgram().parseAsync(["node", "femtocms", ...args]);

  const page = {
    items: [
      { id: "e_000000000001", slug: "winter", status: "published", publishedAt: "2026-01-01T00:00:00.000Z", data: { price: 1, title: "冬" } },
      { id: "e_000000000002", slug: null, status: "draft", publishedAt: null, data: { n: 1 } },
    ],
    total: 2, limit: 10, offset: 0,
  };

  it("help names the manager", () => {
    const program = buildProgram();
    const users = program.commands.find((c) => c.name() === "users")!;
    const sub = (name: string) => users.commands.find((c) => c.name() === name)!;
    expect(sub("add").options.find((o) => o.long === "--roles")!.description).toContain("news=editor,column=editor");
    expect(sub("update").options.find((o) => o.long === "--independent")!.description).toContain("admin");
    expect(users.description()).toBe("Manage users and their role tables (a manager or admin; a user with the invite permission manages the users they invited)");
    expect(program.commands.find((c) => c.name() === "keys")!.description()).toBe("Manage API keys. Anyone but a submitter rotates, lists and revokes their own keys; managers and admins manage everyone's");
    expect(sub("list").description()).toBe('List users: name, roles, invites (yes or -), invited by, state, number of active keys ("-" when you cannot manage the user), created');
    const media = program.commands.find((c) => c.name() === "media")!;
    for (const name of ["replace", "restore", "update"]) expect(media.commands.find((c) => c.name() === name)!.description()).toContain("(editor, manager or admin");
  });

  it("media delete m_a m_b --force sends both ids and prints what moved", async () => {
    const r = recorder({ "POST /api/media/delete": { trashed: ["m_a", "m_b"] } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("media", "delete", "m_a", "m_b", "--force");
    expect(r.calls[0]!.json).toEqual({ ids: ["m_a", "m_b"], force: true });
    expect(out.join("")).toBe("Moved to the trash: m_a, m_b\n");
  });

  it("media delete m_a --permanent deletes for good and says so; its help names who may", async () => {
    const r = recorder({ "POST /api/media/delete": { deleted: ["m_a"] } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("media", "delete", "m_a", "--permanent");
    expect(r.calls[0]!.json).toEqual({ ids: ["m_a"], permanent: true });
    expect(out.join("")).toBe("Deleted for good: m_a\n");
    const program = buildProgram();
    const del = program.commands.find((c) => c.name() === "media")!.commands.find((c) => c.name() === "delete")!;
    expect(del.description()).toContain("a contributor only media it uploaded that no entry uses");
    expect(del.options.find((o) => o.long === "--permanent")!.description).toContain("media you uploaded");
    expect(program.commands.find((c) => c.name() === "media")!.commands.find((c) => c.name() === "prune")!.description()).toContain("(editor, manager or admin)");
  });

  it("the collections update help says a removed field's values are deleted", () => {
    const update = buildProgram().commands.find((c) => c.name() === "collections")!.commands.find((c) => c.name() === "update")!;
    const help = update.options.find((o) => o.long === "--allow-remove")!.description;
    expect(help).toContain("its values are deleted (each entry keeps them in a revision)");
    expect(help).not.toContain("stay stored");
    expect(help).not.toContain("rename's target");
  });

  it("collections update takes --allow-remove (repeatable) and prints the result's warnings on stderr", async () => {
    const warning = "href uses {body}, and this update removes that field: change href, or entry URLs and the sitemap get an empty part there.";
    const r = recorder({ "PATCH /api/collections/news": { ...newsCollection, warnings: [warning] } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("collections", "update", "news", "--file", file("def.json", '{"fields":[]}'), "--allow-remove", "body", "--allow-remove", "items.sku");
    expect(r.calls[0]!.json).toEqual({ fields: [], allowRemove: ["body", "items.sku"] });
    expect(out.join("")).toBe("Updated: news\n");
    expect(err.join("")).toBe(`Warning: ${warning}\n`);
  });

  it("collections list prints a restricted column: yes or -", async () => {
    const r = recorder({ "GET /api/collections": { items: [
      { ...newsCollection, fields: [{ name: "title", type: "text" }], restricted: false },
      { ...newsCollection, name: "hr-files", label: "人事", fields: [], public: false, restricted: true },
    ] } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("collections", "list");
    const rows = out.join("").trimEnd().split("\n").map((l) => l.trim().split(/\s{2,}/));
    expect(rows).toEqual([
      ["name", "kind", "fields", "restricted", "label"],
      ["news", "list", "1", "-", "お知らせ"],
      ["hr-files", "list", "0", "yes", "人事"],
    ]);
  });

  it("collections update prints the removed fields and how many entries held a value; --json prints the answer as it is", async () => {
    const removed = [{ field: "sku", entries: 2994 }, { field: "items.note", entries: 1 }];
    const r = recorder({ "PATCH /api/collections/news": { ...newsCollection, removed } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("collections", "update", "news", "--file", file("def.json", '{"fields":[]}'), "--allow-remove", "sku", "--allow-remove", "items.note");
    expect(out.join("")).toBe(
      'Updated: news\nRemoved "sku" from 2,994 entries (kept in revisions)\nRemoved "items.note" from 1 entry (kept in revisions)\n',
    );
    out.length = 0;
    await run("--json", "collections", "update", "news", "--file", file("def.json", '{"fields":[]}'), "--allow-remove", "sku");
    expect(JSON.parse(out.join(""))).toEqual({ ...newsCollection, removed });
  });

  it("entries list --json prints the API JSON as it is. The human output shows id/slug/status/publishedAt/the first string", async () => {
    const r = recorder({ "GET /api/news": page });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("--json", "entries", "list", "news", "--filter", "kind=x", "--status", "all");
    expect(JSON.parse(out.join(""))).toEqual(page);
    expect(r.calls[0]!.search).toContain("filter%5Bkind%5D=x");
    out.length = 0;
    await run("entries", "list", "news");
    const text = out.join("");
    expect(text).toContain("e_000000000001");
    expect(text).toContain("winter");
    expect(text).toContain("冬");
    expect(text).toContain("published");
  });

  it("entries list prints More with nextOffset", async () => {
    const r = recorder({ "GET /api/news": { ...page, hasMore: true, nextOffset: 1000 } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("entries", "list", "news");
    expect(out.join("").trimEnd().split("\n").at(-1)).toBe("More: --offset 1000");
    out.length = 0;
    const done = recorder({ "GET /api/news": { ...page, hasMore: false } });
    vi.stubGlobal("fetch", done.fetchImpl);
    await run("entries", "list", "news");
    expect(out.join("")).not.toContain("More:");
    const program = buildProgram();
    const entries = program.commands.find((c) => c.name() === "entries")!;
    expect(entries.commands.find((c) => c.name() === "list")!.options.find((o) => o.long === "--limit")!.description)
      .toBe("Entries per page (default 10; up to 100 on Workers Free, 1,000 on Workers Paid; a larger number is lowered)");
    expect(entries.commands.find((c) => c.name() === "batch")!.description()).toBe(
      "Create or update the entries in a JSON file of items. Sent in batches of the site's size (25 on Workers Free, 1,000 on Workers Paid); each batch is all or nothing; the file as a whole is not",
    );
  });

  it("entries batch on the command line: lines, total, --json, and the failure report", async () => {
    const list = Array.from({ length: 3 }, (_, i) => ({ slug: `p-${i}`, data: { price: i } }));
    const answer = (call: Call) => ({
      items: (call.json.items as { slug: string }[]).map((it) => ({ id: `e_${it.slug}`, slug: it.slug, result: "created", status: "draft" })),
      warnings: ["items[0] (p-0): w"],
    });
    const r = recorder({ "GET /api/me": { caps: { batch: 2 } }, "POST /api/news/batch": answer });
    vi.stubGlobal("fetch", r.fetchImpl);
    const path = file("items.json", JSON.stringify(list));
    await run("entries", "batch", "news", "--file", path);
    expect(out.join("")).toBe([
      "Saved items 1–2 (batch 1 of 2): 2 created, 0 updated, 0 unchanged",
      "Saved items 3–3 (batch 2 of 2): 1 created, 0 updated, 0 unchanged",
      "Saved 3 items in 2 batches: 3 created, 0 updated, 0 unchanged",
    ].join("\n") + "\n");
    expect(err.join("")).toContain("Warning: items[0] (p-0): w");
    out.length = 0;
    err.length = 0;
    await run("--json", "entries", "batch", "news", "--file", path);
    const json = JSON.parse(out.join(""));
    expect(json.items).toHaveLength(3);
    expect(json.warnings).toEqual(["items[0] (p-0): w", "items[0] (p-0): w"]);

    let n = 0;
    const failing = recorder({
      "GET /api/me": { caps: { batch: 2 } },
      "POST /api/news/batch": (call: Call) => (++n === 2
        ? Response.json({ error: {
          code: "validation_failed", message: "1 of 1 items cannot be saved, so nothing was saved", hint: "h",
          issues: [{ path: "items[0]", message: "nope" }], items: [{ index: 0, code: "not_found", message: "Entry missing", hint: "nope" }],
        } }, { status: 422 })
        : answer(call)),
    });
    vi.stubGlobal("fetch", failing.fetchImpl);
    out.length = 0;
    err.length = 0;
    await expect(run("--json", "entries", "batch", "news", "--file", path)).rejects.toThrow("exit 1");
    const e = JSON.parse(err.join("").slice(err.join("").indexOf("{"))).error;
    expect(e).toMatchObject({ code: "validation_failed", saved: { items: 2, batches: 1 }, items: [{ index: 2, code: "not_found" }] });
    n = 0;
    err.length = 0;
    await expect(run("entries", "batch", "news", "--file", path)).rejects.toThrow("exit 1");
    expect(err.join("")).toContain("item 3 (p-2): Entry missing");
    expect(err.join("")).toContain("Saved: items 1–2 (batches 1–1 of 2). Not saved: items 3–3.");
  });

  it("entries list and media list ask for total and print it", async () => {
    const media = { items: [{ id: "m_000000000001", filename: "a.png", mimeType: "image/png", size: 10, createdBy: "hanako", alt: "" }], total: 7, limit: 50, offset: 0, hasMore: true };
    const r = recorder({ "GET /api/news": page, "GET /api/media": media });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("entries", "list", "news");
    expect(new URLSearchParams(r.calls[0]!.search).get("total")).toBe("1");
    expect(out.join("")).toContain("Total: 2");
    out.length = 0;
    await run("media", "list");
    expect(r.calls[1]!.path).toBe("/api/media");
    expect(new URLSearchParams(r.calls[1]!.search).get("total")).toBe("1");
    expect(out.join("")).toContain("m_000000000001");
    expect(out.join("")).toMatch(/createdBy/);
    expect(out.join("")).toMatch(/m_000000000001\s+a\.png\s+image\/png\s+10\s+-\s+hanako/);
    expect(out.join("")).toMatch(/\nTotal: 7\n$/);
  });

  it("media list prints no Total: line when the answer has no total", async () => {
    const r = recorder({ "GET /api/media": { items: [], limit: 50, offset: 0, hasMore: false } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("media", "list");
    expect(out.join("")).toBe("(none)\n");
  });

  it("entries list has no --after or --before option", async () => {
    const r = recorder({ "GET /api/news": page });
    vi.stubGlobal("fetch", r.fetchImpl);
    await expect(run("entries", "list", "news", "--after", "x")).rejects.toThrow();
    await expect(run("entries", "list", "news", "--before", "x")).rejects.toThrow();
    expect(r.calls).toEqual([]);
  });

  it("the --status help of entries list says the default is published", () => {
    const list = buildProgram().commands.find((c) => c.name() === "entries")!.commands.find((c) => c.name() === "list")!;
    expect(list.helpInformation()).toMatch(/published/);
    expect(list.helpInformation()).toMatch(/default:\s+published/);
  });

  it("entries create --set / --publish are wired as repeatable options", async () => {
    const r = recorder({ "GET /api/collections/news": newsCollection, "POST /api/news": entry });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("entries", "create", "news", "--set", "title=A", "--set", "price=2", "--publish");
    expect(r.calls.find((c) => c.method === "POST")!.json).toEqual({ data: { title: "A", price: 2 }, status: "published" });
  });

  it("entries balance prints a table of groups, and --json the answer as it came", async () => {
    const answer = { items: [{ item: "e_a", qty: 7 }], limit: 10, offset: 0, hasMore: false };
    const r = recorder({ "GET /api/stock": answer });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("entries", "balance", "stock", "--limit", "5", "--offset", "10");
    expect(Object.fromEntries(new URLSearchParams(r.calls[0]!.search))).toEqual({ balance: "1", limit: "5", offset: "10" });
    expect(out.join("")).toMatch(/item\s+qty\ne_a\s+7/);
    out.length = 0;
    await run("--json", "entries", "balance", "stock");
    expect(JSON.parse(out.join(""))).toEqual(answer);
  });

  it("trash empty sends DELETE /api/trash with no query and prints the count", async () => {
    const r = recorder({ "DELETE /api/trash": { deleted: 2 } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("trash", "empty");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ method: "DELETE", path: "/api/trash", search: "" });
    expect(out.join("")).toContain("Trash emptied (2 items)");
  });

  it("trash empty --confirm x is an unknown option and sends nothing", async () => {
    const r = recorder();
    vi.stubGlobal("fetch", r.fetchImpl);
    const program = buildProgram();
    for (const c of [program, ...program.commands, ...program.commands.flatMap((c) => c.commands)]) c.exitOverride().configureOutput({ writeErr: (t) => err.push(t) });
    await expect(program.parseAsync(["node", "femtocms", "trash", "empty", "--confirm", "x"])).rejects.toMatchObject({ code: "commander.unknownOption" });
    expect(err.join("")).toContain("unknown option '--confirm'");
    expect(r.calls).toEqual([]);
  });

  it("options and commands removed in 0.21.0 are unknown and send nothing", async () => {
    for (const [args, code, message] of [
      [["collections", "create", "--preset", "news"], "commander.unknownOption", "unknown option '--preset'"],
      [["collections", "create", "--name", "faq", "--field", "q:text"], "commander.unknownOption", "unknown option '--name'"],
      [["entries", "withdraw-review", "news", "e_1"], "commander.unknownCommand", "unknown command 'withdraw-review'"],
      [["media", "prune", "--ignore-trashed"], "commander.unknownOption", "unknown option '--ignore-trashed'"],
    ] as const) {
      const r = recorder();
      vi.stubGlobal("fetch", r.fetchImpl);
      err.length = 0;
      const program = buildProgram();
      for (const c of [program, ...program.commands, ...program.commands.flatMap((c) => c.commands)]) c.exitOverride().configureOutput({ writeErr: (t) => err.push(t) });
      await expect(program.parseAsync(["node", "femtocms", ...args])).rejects.toMatchObject({ code });
      expect(err.join("")).toContain(message);
      expect(r.calls).toEqual([]);
    }
  });

  it("entries list --status pending sends status=pending; request-review POSTs /review", async () => {
    const r = recorder({
      "GET /api/news": { items: [], total: 0, limit: 10, offset: 0 },
      "POST /api/news/e_1/review": { id: "e_1", status: "draft", reviewRequested: true },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("entries", "list", "news", "--status", "pending");
    expect(r.calls[0]!.search).toContain("status=pending");
    await run("entries", "request-review", "news", "e_1");
    expect(r.calls[1]).toMatchObject({ method: "POST", path: "/api/news/e_1/review" });
    expect(out.join("")).toContain("Review requested: e_1");
    expect(r.calls).toHaveLength(2);
  });

  it("entries revisions lists a table, reads one revision, and restore-revision POSTs the restore", async () => {
    const summary = { id: "r_1", replacedAt: "2026-12-01T00:00:00.000Z", authoredBy: "alice", replacedBy: null, message: null, status: "published", slug: "a", title: "Hello" };
    const revision = { ...summary, entryId: "e_1", data: { title: "Hello" }, publishedAt: null };
    const r = recorder({
      "GET /api/news/e_1/revisions": { items: [summary, { ...summary, id: "r_2", authoredBy: null, replacedBy: "bob", message: "価格を修正\u001b[31m", title: null }] },
      "GET /api/news/e_1/revisions/r_1": revision,
      "POST /api/news/e_1/revisions/r_1/restore": { id: "e_1", status: "draft", slug: "a", data: { title: "Hello" } },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("entries", "revisions", "news", "e_1");
    expect(r.calls[0]).toMatchObject({ method: "GET", path: "/api/news/e_1/revisions" });
    const lines = out.join("").split("\n");
    expect(lines[0]).toMatch(/^replacedAt\s+replacedBy\s+message\s+authoredBy\s+status\s+title\s+id$/);
    expect(lines[1]).toMatch(/^2026-12-01T00:00:00.000Z\s+-\s+-\s+alice\s+published\s+Hello\s+r_1$/);
    expect(lines[2]).toMatch(/^2026-12-01T00:00:00.000Z\s+bob\s+価格を修正\s+-\s+published\s+-\s+r_2$/);
    out.length = 0;
    await run("entries", "revisions", "news", "e_1", "r_1");
    expect(r.calls[1]).toMatchObject({ method: "GET", path: "/api/news/e_1/revisions/r_1" });
    expect(JSON.parse(out.join(""))).toEqual(revision);
    out.length = 0;
    await run("entries", "restore-revision", "news", "e_1", "r_1");
    expect(r.calls[2]).toMatchObject({ method: "POST", path: "/api/news/e_1/revisions/r_1/restore" });
    expect(out.join("")).toContain("Restored: e_1 (draft)");
  });

  it("export prints the privacy notice on stderr after writing the files, and no notice when it fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "femtocms-export-notice-"));
    try {
      const ok = recorder({ "GET /api/export": exportBody([]) });
      vi.stubGlobal("fetch", ok.fetchImpl);
      await run("export", "--out", join(dir, "ok"));
      expect(existsSync(join(dir, "ok", "data.json"))).toBe(true);
      expect(err.join("")).toBe("This export contains user names, roles and key hashes. Keep it private.\n");

      err.length = 0;
      const bad = recorder({ "GET /api/export": exportBody([{ id: "m_000000000001", filename: "a.png" }]) });
      vi.stubGlobal("fetch", bad.fetchImpl);
      await expect(run("export", "--out", join(dir, "bad"))).rejects.toThrow(/^exit /);
      expect(err.join("")).toContain("m_000000000001");
      expect(err.join("")).not.toContain("Keep it private");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("export from the local site leaves out the local owner key and says so; other keys stay, and a production export keeps every key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "femtocms-export-localkey-"));
    const cwd = process.cwd();
    try {
      const localKey = "fcms_" + "l".repeat(32);
      const keys = [
        { id: "k_local", user: "u_owner", hash: await hashKey(localKey) },
        { id: "k_other", user: "u_hanako", hash: await hashKey("fcms_" + "h".repeat(32)) },
      ];
      const body = { ...exportBody([]), users: [{ id: "u_owner" }, { id: "u_hanako" }], keys };
      const r = recorder({ "GET /api/export": body });
      vi.stubGlobal("fetch", r.fetchImpl);
      // A project that dev has run and that is deployed to "prod": --local reaches the local site.
      writeLocalState(ensureLocalDir(join(dir, "proj")), { version: 1, d1Id: "11111111-2222-3333-4444-555555555555", key: localKey, port: 8787, production: "prod" });
      process.chdir(join(dir, "proj"));
      vi.stubEnv("FEMTOCMS_URL", "");
      vi.stubEnv("FEMTOCMS_KEY", "");

      await run("--local", "export", "--out", join(dir, "local"));
      expect(r.calls[0]!.headers.get("authorization")).toBe(`Bearer ${localKey}`);
      const local = JSON.parse(readFileSync(join(dir, "local", "data.json"), "utf8"));
      expect(local.keys.map((k: { id: string }) => k.id)).toEqual(["k_other"]);
      expect(local.users).toEqual(body.users);
      if (process.platform !== "win32") expect(statSync(join(dir, "local", "data.json")).mode & 0o777).toBe(0o600);
      expect(err.join("")).toContain("Left out the local owner key: it is printed by femtocms dev and must not work in production.\n");

      // A folder not deployed yet reaches the local site without --local.
      err.length = 0;
      writeLocalState(join(dir, "proj", ".femtocms"), { version: 1, d1Id: "11111111-2222-3333-4444-555555555555", key: localKey, port: 8787 });
      await run("export", "--out", join(dir, "undeployed"));
      expect(JSON.parse(readFileSync(join(dir, "undeployed", "data.json"), "utf8")).keys.map((k: { id: string }) => k.id)).toEqual(["k_other"]);
      expect(err.join("")).toContain("Left out the local owner key");

      // Production (here: the environment) is exported as it is.
      err.length = 0;
      vi.stubEnv("FEMTOCMS_URL", "https://cms.test");
      vi.stubEnv("FEMTOCMS_KEY", localKey);
      await run("export", "--out", join(dir, "prod"));
      const prod = JSON.parse(readFileSync(join(dir, "prod", "data.json"), "utf8"));
      expect(prod.keys.map((k: { id: string }) => k.id)).toEqual(["k_local", "k_other"]);
      expect(err.join("")).not.toContain("Left out the local owner key");
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("export reached through the environment leaves out the local owner key when URL and key are the local site's; --json says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "femtocms-export-envlocal-"));
    const cwd = process.cwd();
    try {
      const localKey = "fcms_" + "l".repeat(32);
      const keys = [
        { id: "k_local", user: "u_owner", hash: await hashKey(localKey) },
        { id: "k_other", user: "u_hanako", hash: await hashKey("fcms_" + "h".repeat(32)) },
      ];
      const r = recorder({ "GET /api/export": { ...exportBody([]), users: [{ id: "u_owner" }], keys } });
      vi.stubGlobal("fetch", r.fetchImpl);
      writeLocalState(ensureLocalDir(join(dir, "proj")), { version: 1, d1Id: "11111111-2222-3333-4444-555555555555", key: localKey, port: 8787, production: "prod" });
      process.chdir(join(dir, "proj"));
      vi.stubEnv("FEMTOCMS_URL", "http://127.0.0.1:8787");
      vi.stubEnv("FEMTOCMS_KEY", localKey);

      await run("--json", "export", "--out", join(dir, "env"));
      expect(JSON.parse(readFileSync(join(dir, "env", "data.json"), "utf8")).keys.map((k: { id: string }) => k.id)).toEqual(["k_other"]);
      expect(JSON.parse(out.join(""))).toMatchObject({ dir: join(dir, "env"), leftOutLocalOwnerKey: true });
      expect(err.join("")).toContain("Left out the local owner key");

      // The local URL with another key is not the local owner key's connection: nothing is left out.
      out.length = 0;
      err.length = 0;
      vi.stubEnv("FEMTOCMS_KEY", "fcms_" + "h".repeat(32));
      await run("--json", "export", "--out", join(dir, "other"));
      expect(JSON.parse(readFileSync(join(dir, "other", "data.json"), "utf8")).keys.map((k: { id: string }) => k.id)).toEqual(["k_local", "k_other"]);
      expect(JSON.parse(out.join(""))).not.toHaveProperty("leftOutLocalOwnerKey");
      expect(err.join("")).not.toContain("Left out the local owner key");
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keys create <user> --label sends the label; without it no body is sent", async () => {
    const r = recorder({ "POST /api/users/hanako/keys": { key: "fcms_NEWKEY", info: { id: "k_1", user: { id: "u_1", name: "hanako" }, label: "claude-code" } } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "create", "hanako", "--label", "claude-code");
    expect(r.calls[0]!.json).toEqual({ label: "claude-code" });
    await run("keys", "create", "hanako", "--label", "x", "--replace");
    expect(r.calls[1]!.json).toEqual({ label: "x", replace: true });
    await run("keys", "create", "hanako");
    expect(r.calls[2]!.body).toBeUndefined();
  });

  it("keys list shows a label column after user (- when none)", async () => {
    const info = (id: string, label: string | null) =>
      ({ id, user: { id: "u_1", name: "owner" }, label, prefix: "fcms_AbCdEfGhIjK", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, parentKeyId: null, clientId: null });
    const r = recorder({ "GET /api/keys": { items: [info("k_1", "claude-code"), info("k_2", null)] } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "list");
    const lines = out.join("").split("\n");
    expect(lines[0]).toMatch(/^id\s+user\s+label\s+prefix\s+via\s+created\s+last used\s+expires\s+limits\s+roles\s+where\s+refused\s+state$/);
    expect(lines[1]).toMatch(/^k_1\s+owner\s+claude-code\s+fcms_AbCdEfGhIjK\s+/);
    expect(lines[2]).toMatch(/^k_2\s+owner\s+-\s+fcms_AbCdEfGhIjK\s+/);
  });

  it("keys list shows the parent key id in the via column (- for a key made by keys create)", async () => {
    const info = (id: string, parentKeyId: string | null) =>
      ({ id, user: { id: "u_1", name: "owner" }, label: "Claude", prefix: "fcms_AbCdEfGhIjK", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, parentKeyId, clientId: parentKeyId ? "https://app.test/c.json" : null });
    const r = recorder({ "GET /api/keys": { items: [info("k_child", "k_parent"), info("k_parent", null)] } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "list");
    const lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/^k_child\s+owner\s+Claude\s+fcms_AbCdEfGhIjK\s+k_parent \(app\.test\)\s+/); // the client's host comes from its client_id
    expect(lines[2]).toMatch(/^k_parent\s+owner\s+Claude\s+fcms_AbCdEfGhIjK\s+-\s+/);
  });

  it("keys revoke describes the owner's last active key as the protected one", async () => {
    const cmd = buildProgram().commands.find((c) => c.name() === "keys")!.commands.find((c) => c.name() === "revoke")!;
    expect(cmd.description()).toContain("owner's last active key");
    expect(cmd.description()).not.toContain("admin key");
  });

  it("keys list shows id, user, label, prefix, created, last used and state", async () => {
    const info = (id: string, name: string, lastUsedAt: string | null, revokedAt: string | null = null) =>
      ({ id, user: { id: "u_1", name }, label: null, prefix: "fcms_AbCdEfGhIjK", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt, revokedAt, parentKeyId: null, clientId: null });
    const r = recorder({
      "GET /api/keys": { items: [info("k_1", "owner", "2026-12-02T00:00:00.000Z"), info("k_2", "hanako", null, "2026-12-03T00:00:00.000Z")] },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "list");
    const lines = out.join("").split("\n");
    expect(lines[0]).toMatch(/^id\s+user\s+label\s+prefix\s+via\s+created\s+last used\s+expires\s+limits\s+roles\s+where\s+refused\s+state$/);
    expect(lines[1]).toMatch(/^k_1\s+owner\s+-\s+fcms_AbCdEfGhIjK\s+-\s+2026-12-01T00:00:00.000Z\s+2026-12-02T00:00:00.000Z\s+-\s+-\s+-\s+-\s+-\s+active$/);
    expect(lines[2]).toMatch(/^k_2\s+hanako\s+-\s+fcms_AbCdEfGhIjK\s+-\s+2026-12-01T00:00:00.000Z\s+-\s+-\s+-\s+-\s+-\s+-\s+revoked$/);
    await run("keys", "list", "hanako");
    expect(r.calls[1]!.search).toBe("?user=hanako");
  });

  it("keys create --expires and --limit send expiresAt and limits; a duration becomes a time, a date goes to the server as typed", async () => {
    const r = recorder({ "POST /api/users/form/keys": { key: "fcms_NEWKEY", info: { id: "k_1", user: { id: "u_1", name: "form" } } } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "create", "form", "--expires", "2999-12-31", "--limit", "5/minute", "--limit", "100/day");
    expect(r.calls[0]!.json).toEqual({ expiresAt: "2999-12-31", limits: ["5/minute", "100/day"] });
    const before = Date.now();
    await run("keys", "create", "form", "--expires", "7d");
    const at = Date.parse((r.calls[1]!.json as { expiresAt: string }).expiresAt);
    expect(at).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(at).toBeLessThan(Date.now() + 7 * 86_400_000 + 1);
    expect(new Date(at).toISOString()).toBe((r.calls[1]!.json as { expiresAt: string }).expiresAt);
    await run("keys", "create", "form", "--expires", "12h");
    expect(Date.parse((r.calls[2]!.json as { expiresAt: string }).expiresAt) - Date.now()).toBeLessThanOrEqual(12 * 3_600_000);
    expect(r.calls[2]!.json).not.toHaveProperty("limits");
  });

  it("keys list shows when a key expires (expired once past) and each limit with its count in the current window", async () => {
    const base = { user: { id: "u_1", name: "form" }, label: null, prefix: "fcms_AbCdEfGhIjK", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, parentKeyId: null, clientId: null };
    const r = recorder({
      "GET /api/keys": {
        items: [
          { ...base, id: "k_1", expiresAt: "2999-01-01T00:00:00.000Z", expired: false, limits: ["5/minute", "100/day"], usage: [{ limit: "5/minute", count: 2 }, { limit: "100/day", count: 40 }] },
          { ...base, id: "k_2", expiresAt: "2020-01-01T00:00:00.000Z", expired: true, limits: null, usage: null },
          { ...base, id: "k_3", expiresAt: null, expired: false, limits: null, usage: null },
        ],
      },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "list");
    const lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/\s2999-01-01T00:00:00\.000Z\s+5\/minute 2\/5, 100\/day 40\/100\s+-\s+-\s+-\s+active$/);
    expect(lines[2]).toMatch(/\s2020-01-01T00:00:00\.000Z expired\s+-\s+-\s+-\s+-\s+expired$/);
    expect(lines[3]).toMatch(/\s-\s+-\s+-\s+-\s+-\s+active$/);
  });

  it("keys create --ip and --host send where (repeatable); without them where is not sent", async () => {
    const info = { id: "k_1", user: { id: "u_1", name: "site" }, where: { ip: ["203.0.113.0/24", "198.51.100.7/32"], host: ["admin.example.com"] } };
    const r = recorder({ "POST /api/users/site/keys": { key: "fcms_NEWKEY", info } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "create", "site", "--ip", "203.0.113.0/24", "--ip", "198.51.100.7", "--host", "admin.example.com");
    expect(r.calls[0]!.json).toEqual({ where: { ip: ["203.0.113.0/24", "198.51.100.7"], host: ["admin.example.com"] } });
    await run("keys", "create", "site", "--host", "a.example.com", "--host", "b.example.com", "--label", "x");
    expect(r.calls[1]!.json).toEqual({ label: "x", where: { host: ["a.example.com", "b.example.com"] } });
    await run("keys", "create", "site", "--label", "x");
    expect(r.calls[2]!.json).toEqual({ label: "x" });
    expect(r.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("keys create --ip against a Worker older than 0.32.0 revokes the key at once and says so, without printing the key", async () => {
    const r = recorder({
      "POST /api/users/site/keys": { key: "fcms_NEWKEY_SECRET", info: { id: "k_9", user: { id: "u_1", name: "site" } } },
      "DELETE /api/keys/k_9": { revoked: true },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await expect(run("keys", "create", "site", "--ip", "203.0.113.0/24")).rejects.toThrow("exit 2");
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/users/site/keys", "DELETE /api/keys/k_9"]);
    expect(err.join("")).toContain(
      "This site's Worker is older than 0.32.0 and made the key without the --ip/--host rule, so the key was revoked at once. Run femtocms upgrade, then create the key again",
    );
    expect(out.join("") + err.join("")).not.toContain("fcms_NEWKEY_SECRET");
  });

  it("keys create --host against an old Worker whose revoke fails still stops, and names the key to revoke", async () => {
    const r = recorder({
      "POST /api/users/site/keys": { key: "fcms_NEWKEY_SECRET", info: { id: "k_9", user: { id: "u_1", name: "site" } } },
      "DELETE /api/keys/k_9": () => Response.json({ error: { code: "forbidden", message: "nope" } }, { status: 403 }),
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await expect(run("keys", "create", "site", "--host", "admin.example.com")).rejects.toThrow("exit 2");
    expect(err.join("")).toContain(
      "This site's Worker is older than 0.32.0 and made the key without the --ip/--host rule, and revoking it failed (nope). Run femtocms keys revoke k_9 now, then femtocms upgrade",
    );
    expect(err.join("")).not.toContain("revoked at once");
    expect(out.join("") + err.join("")).not.toContain("fcms_NEWKEY_SECRET");
  });

  it("keys create help names --ip and --host", () => {
    const cmd = buildProgram().commands.find((c) => c.name() === "keys")!.commands.find((c) => c.name() === "create")!;
    const help = (flag: string) => cmd.options.find((o) => o.long === flag)!.description;
    expect(help("--ip")).toBe("Allow the key only from this IP address or range (as Cloudflare's CF-Connecting-IP shows it), such as 203.0.113.0/24. Repeat for up to 20");
    expect(help("--host")).toBe("Allow the key only on this host name, such as admin.example.com. Repeat for up to 20");
  });

  it("keys update sends PATCH /api/keys/<id> with where, replaces the rule, and prints the new one", async () => {
    const info = { id: "k_1", user: { id: "u_1", name: "site" }, label: null, prefix: "fcms_AbCdEfGhIjK", where: { ip: ["203.0.113.0/24", "198.51.100.0/24"], host: ["admin.example.com"] }, refusedAt: null };
    const r = recorder({ "PATCH /api/keys/k_1": info });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "update", "k_1", "--ip", "203.0.113.0/24", "--ip", "198.51.100.0/24", "--host", "admin.example.com", "-m", "tighten");
    expect(r.calls[0]).toMatchObject({ method: "PATCH", path: "/api/keys/k_1", json: { where: { ip: ["203.0.113.0/24", "198.51.100.0/24"], host: ["admin.example.com"] } } });
    expect(r.calls[0]!.headers.get("femtocms-message")).toBe("tighten");
    expect(out.join("")).toBe("Updated: k_1 (where: ip 203.0.113.0/24 +1; host admin.example.com)\n");
    out.length = 0;
    await run("--json", "keys", "update", "k_1", "--host", "admin.example.com");
    expect(JSON.parse(out.join(""))).toEqual(info);
  });

  it("keys update --anywhere sends where null", async () => {
    const r = recorder({ "PATCH /api/keys/k_1": { id: "k_1", user: { id: "u_1", name: "site" }, where: null, refusedAt: null } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "update", "k_1", "--anywhere");
    expect(r.calls[0]!.json).toEqual({ where: null });
    expect(out.join("")).toBe("Updated: k_1 (where: -)\n");
  });

  it("keys update with nothing to change, or --anywhere with a rule, stops before any request", async () => {
    const r = recorder({ "PATCH /api/keys/k_1": {} });
    vi.stubGlobal("fetch", r.fetchImpl);
    await expect(run("keys", "update", "k_1")).rejects.toThrow("exit 2");
    expect(err.join("")).toContain("Give --ip and/or --host, or --anywhere");
    err.length = 0;
    await expect(run("keys", "update", "k_1", "--anywhere", "--ip", "203.0.113.0/24")).rejects.toThrow("exit 2");
    expect(err.join("")).toContain("--anywhere cannot be combined with --ip or --host");
    err.length = 0;
    await expect(run("keys", "update", "k_1", "--anywhere", "--host", "a.example.com")).rejects.toThrow("exit 2");
    expect(err.join("")).toContain("--anywhere cannot be combined with --ip or --host");
    expect(r.calls).toHaveLength(0);
  });

  it("keys update help texts", () => {
    const cmd = buildProgram().commands.find((c) => c.name() === "keys")!.commands.find((c) => c.name() === "update")!;
    expect(cmd.description()).toBe("Change where a key may be used from: the rule given replaces the old one (connection keys follow their parent)");
    const help = (flag: string) => cmd.options.find((o) => o.long === flag)!.description;
    expect(help("--ip")).toBe("Allow the key only from this IP address or range (as Cloudflare's CF-Connecting-IP shows it), such as 203.0.113.0/24. Repeat for up to 20");
    expect(help("--host")).toBe("Allow the key only on this host name, such as admin.example.com. Repeat for up to 20");
    expect(help("--anywhere")).toBe("Remove the rule: the key works from anywhere");
    expect(cmd.options.some((o) => o.long === "--message")).toBe(true);
  });

  it("keys list shows where (- none, (parent) for a connection key, first value and +N per kind) and when the last refusal was", async () => {
    const base = { user: { id: "u_1", name: "site" }, label: null, prefix: "fcms_AbCdEfGhIjK", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, parentKeyId: null, clientId: null };
    const r = recorder({
      "GET /api/keys": {
        items: [
          { ...base, id: "k_1", where: null, refusedAt: null },
          { ...base, id: "k_2", where: { ip: ["203.0.113.0/24"] }, refusedAt: "2026-12-19T10:00:00.000Z" },
          { ...base, id: "k_3", where: { ip: ["203.0.113.0/24", "198.51.100.0/24", "192.0.2.0/24"], host: ["a.example.com", "b.example.com"] }, refusedAt: null },
          { ...base, id: "k_4", where: { host: ["a.example.com"] }, refusedAt: null },
          { ...base, id: "k_5", parentKeyId: "k_3", clientId: "https://app.test/c.json", where: null, refusedAt: null },
        ],
      },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "list");
    const lines = out.join("").split("\n");
    expect(lines[0]).toMatch(/limits\s+roles\s+where\s+refused\s+state$/);
    expect(lines[1]).toMatch(/\s-\s+-\s+-\s+active$/);
    expect(lines[2]).toMatch(/\s-\s+ip 203\.0\.113\.0\/24\s+2026-12-19T10:00:00\.000Z\s+active$/);
    expect(lines[3]).toMatch(/\s-\s+ip 203\.0\.113\.0\/24 \+2; host a\.example\.com \+1\s+-\s+active$/);
    expect(lines[4]).toMatch(/\s-\s+host a\.example\.com\s+-\s+active$/);
    expect(lines[5]).toMatch(/\s-\s+\(parent\)\s+-\s+active$/);
  });

  describe("keys create --child", () => {
    const CHILD = "fcms_" + "C".repeat(32);
    const childInfo = { id: "k_child", user: { id: "u_1", name: "hanako" }, label: "blog", parentKeyId: "k_parent", where: null };
    const serve = () => recorder({ "POST /api/keys": { key: CHILD, info: childInfo } });
    const fails = async (args: string[], text: string) => {
      const r = serve();
      vi.stubGlobal("fetch", r.fetchImpl);
      out.length = 0;
      err.length = 0;
      await expect(run("keys", "create", ...args)).rejects.toThrow("exit 2");
      expect(err.join("")).toContain(text);
      expect(r.calls).toHaveLength(0);
    };

    it("POST /api/keys with label, expiresAt and where; prints the key once with its parent", async () => {
      const r = serve();
      vi.stubGlobal("fetch", r.fetchImpl);
      await run("keys", "create", "--child", "--label", "blog", "--expires", "2099-01-01", "--ip", "203.0.113.0/24", "--host", "a.example.com", "-m", "for the blog");
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]).toMatchObject({
        method: "POST", path: "/api/keys",
        json: { label: "blog", expiresAt: "2099-01-01", where: { ip: ["203.0.113.0/24"], host: ["a.example.com"] } },
      });
      expect(decodeURIComponent(r.calls[0]!.headers.get("femtocms-message")!)).toBe("for the blog");
      expect(out.join("")).toBe(`${CHILD}\nid: k_child  child of: k_parent\nPaste it into the app's secret settings now; it will not be shown again\n`);
    });

    it("sends only the label when nothing else is given, and --json is { key, info }", async () => {
      const r = serve();
      vi.stubGlobal("fetch", r.fetchImpl);
      await run("--json", "keys", "create", "--child", "--label", "blog");
      expect(r.calls[0]!.json).toEqual({ label: "blog" });
      expect(JSON.parse(out.join(""))).toEqual({ key: CHILD, info: childInfo });
    });

    it("--roles sends the table in the users add short form; without --child it is refused before any request", async () => {
      const r = serve();
      vi.stubGlobal("fetch", r.fetchImpl);
      await run("keys", "create", "--child", "--label", "report", "--roles", "reader");
      expect(r.calls[0]!.json).toEqual({ label: "report", roles: { "*": "reader" } });
      await run("keys", "create", "--child", "--label", "report", "--roles", "reader,expenses=contributor");
      expect(r.calls[1]!.json).toEqual({ label: "report", roles: { "*": "reader", expenses: "contributor" } });
      const hint = "roles narrow only a child key (keys create --child --roles); a user's table is set with users update.";
      await fails(["sato", "--roles", "reader"], hint);
      await fails(["sato", "--invite", "--roles", "reader"], hint);
      await fails(["--child", "--label", "x", "--roles", "reader,editor"], '--roles: give at most one bare role (it stands for "*")');
      await expect(keysCreate(r.client, "sato", { roles: "reader" })).rejects.toThrow(hint);
    });

    it("a duration becomes a time", async () => {
      const r = serve();
      vi.stubGlobal("fetch", r.fetchImpl);
      await run("keys", "create", "--child", "--label", "blog", "--expires", "7d");
      expect(r.calls[0]!.json.expiresAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    });

    it("flag errors come before any request, in the spec's order", async () => {
      await fails(["hanako", "--child", "--label", "x"], "--child makes a key of your own: leave out <user>");
      await fails(["--child", "--label", "x", "--invite", "--replace"], "--invite cannot be combined with --child");
      await fails(["--child", "--label", "x", "--replace", "--limit", "5/minute", "--website", "https://a.example.com"], "--replace cannot be combined with --child");
      await fails(["--child", "--label", "x", "--limit", "5/minute", "--website", "https://a.example.com"], "--limit cannot be combined with --child");
      await fails(["--child", "--label", "x", "--website", "https://a.example.com"], "--website cannot be combined with --child");
      await fails(["--child"], "--child needs --label <app>: name the app that will use the key");
      await fails(["--child", "--invite"], "--invite cannot be combined with --child");
      await fails([], "Give <user>, or --child for a key of your own");
      await fails(["--label", "x"], "Give <user>, or --child for a key of your own");
    });

    it("keys create with a user is unchanged", async () => {
      const r = recorder({ "POST /api/users/hanako/keys": { key: CHILD, info: { id: "k_1", user: { id: "u_1", name: "hanako" } } } });
      vi.stubGlobal("fetch", r.fetchImpl);
      await run("keys", "create", "hanako");
      expect(r.calls[0]!.path).toBe("/api/users/hanako/keys");
      expect(out.join("")).toContain("This key will not be shown again");
    });

    it("the command and option help", () => {
      const cmd = buildProgram().commands.find((c) => c.name() === "keys")!.commands.find((c) => c.name() === "create")!;
      expect(cmd.description()).toBe("Create a key for an existing user, or with --child a child key of your own (a key is shown only once)");
      expect(cmd.options.find((o) => o.long === "--child")!.description).toBe(
        "Make a child key of your own key for one app (needs --label): it shares your key's write limits, ends no later than it, and is revoked with it",
      );
      expect(cmd.options.find((o) => o.long === "--invite")!.description).toBe(
        "Print a short invitation for the person (CMS URL, a one-time invitation they exchange for their own key within 7 days, a link to the docs, role) instead of a key; with --json the answer also holds the ticket (fcmsi_...) alone as ticket",
      );
    });
  });

  it("keys list state: revoked, invited, invite expired, active; where of a child is its own rule then +parent, or (parent)", async () => {
    const base = { user: { id: "u_1", name: "hana" }, label: null, prefix: "fcms_AbCdEfGhIjK", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, parentKeyId: null, clientId: null, where: null, refusedAt: null };
    const r = recorder({
      "GET /api/keys": {
        items: [
          { ...base, id: "k_1", revokedAt: "2026-12-02T00:00:00.000Z" },
          { ...base, id: "k_2", prefix: "fcmsi_AbCdEfGhIj", invitation: { until: "2099-01-01T00:00:00.000Z", used: false } },
          { ...base, id: "k_3", prefix: "fcmsi_AbCdEfGhIj", invitation: { until: "2020-01-01T00:00:00.000Z", used: false } },
          { ...base, id: "k_4", invitation: { until: null, used: true } },
          { ...base, id: "k_5", revokedAt: "2026-12-02T00:00:00.000Z", invitation: { until: "2099-01-01T00:00:00.000Z", used: false } },
          { ...base, id: "k_6", parentKeyId: "k_4", where: { ip: ["203.0.113.0/24", "198.51.100.0/24"] } },
          { ...base, id: "k_7", parentKeyId: "k_4", where: null },
          { ...base, id: "k_8", where: { host: ["a.example.com"] } },
        ],
      },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "list");
    const lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/\srevoked$/);
    expect(lines[2]).toMatch(/\sinvited$/);
    expect(lines[3]).toMatch(/\sinvite expired$/);
    expect(lines[4]).toMatch(/\sactive$/);
    expect(lines[5]).toMatch(/\srevoked$/);
    expect(lines[6]).toMatch(/\sip 203\.0\.113\.0\/24 \+1 \+parent\s+-\s+active$/);
    expect(lines[7]).toMatch(/\s\(parent\)\s+-\s+active$/);
    expect(lines[8]).toMatch(/\shost a\.example\.com\s+-\s+active$/);
  });

  it("a 401 Invalid API key from any command prints the CLI's hint, not the server's", async () => {
    vi.stubGlobal("fetch", (async () => Response.json({ error: { code: "unauthorized", message: "Invalid API key", hint: "Send the key in the Authorization header" } }, { status: 401 })) as typeof fetch);
    await expect(run("keys", "list")).rejects.toThrow();
    expect(err.join("")).toContain("Hint: Check that you copied the whole key (fcms_ and 32 letters and digits). A revoked key cannot be used: ask whoever gave it to you for a new invitation.");
    expect(err.join("")).not.toContain("Authorization header");
    err.length = 0;
    await expect(run("entries", "list", "news")).rejects.toThrow();
    expect(err.join("")).toContain("Hint: Check that you copied the whole key");
    expect(err.join("")).not.toContain("Authorization header");
  });

  it("keys list state: expired for an unrevoked key past its expiry, after revoked, invited and invite expired", async () => {
    const base = { user: { id: "u_1", name: "hana" }, label: null, prefix: "fcms_AbCdEfGhIjK", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, parentKeyId: null, clientId: null, where: null, refusedAt: null, expiresAt: "2026-12-10T00:00:00.000Z", expired: true };
    const r = recorder({
      "GET /api/keys": {
        items: [
          { ...base, id: "k_1" },
          { ...base, id: "k_2", revokedAt: "2026-12-02T00:00:00.000Z" },
          { ...base, id: "k_3", invitation: { until: "2099-01-01T00:00:00.000Z", used: false } },
          { ...base, id: "k_4", invitation: { until: "2020-01-01T00:00:00.000Z", used: false } },
          { ...base, id: "k_5", invitation: { until: null, used: true } },
          { ...base, id: "k_6", expired: false, expiresAt: "2099-01-01T00:00:00.000Z" },
        ],
      },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "list");
    const lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/\sexpired$/);
    expect(lines[2]).toMatch(/\srevoked$/);
    expect(lines[3]).toMatch(/\sinvited$/);
    expect(lines[4]).toMatch(/\sinvite expired$/);
    expect(lines[5]).toMatch(/\sexpired$/);
    expect(lines[6]).toMatch(/\sactive$/);
  });

  it("keys list shows a child key's own table in roles, - for none", async () => {
    const base = { user: { id: "u_1", name: "hana" }, label: null, prefix: "fcms_AbCdEfGhIjK", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, parentKeyId: null, clientId: null, where: null, refusedAt: null };
    const r = recorder({
      "GET /api/keys": {
        items: [
          { ...base, id: "k_1", roles: null },
          { ...base, id: "k_2", parentKeyId: "k_1", roles: { "*": "reader" } },
          { ...base, id: "k_3", parentKeyId: "k_1", roles: { "*": "reader", payroll: "visitor", expenses: "contributor" } },
          { ...base, id: "k_4" },
        ],
      },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "list");
    const lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/\s-\s+-\s+-\s+-\s+active$/);
    expect(lines[2]).toMatch(/\s-\s+reader\s+\(parent\)\s+-\s+active$/);
    expect(lines[3]).toMatch(/\s-\s+reader,expenses=contributor,payroll=visitor\s+\(parent\)\s+-\s+active$/);
    expect(lines[4]).toMatch(/\s-\s+-\s+-\s+-\s+active$/);
  });

  it("keys list and keys revoke help texts", () => {
    const keys = buildProgram().commands.find((c) => c.name() === "keys")!;
    expect(keys.commands.find((c) => c.name() === "list")!.description()).toBe("List your own keys (a manager or admin: every key, or the keys of one user)");
    expect(keys.commands.find((c) => c.name() === "revoke")!.description()).toBe(
      "Revoke an API key and its child keys (your own; a manager or admin: anyone's in reach). The owner's last active key cannot be revoked",
    );
  });

  it("keys create prints the created key once, with a reminder", async () => {
    const r = recorder({ "POST /api/users/hanako/keys": { key: "fcms_NEWKEY", info: { id: "k_1", user: { id: "u_1", name: "hanako" } } } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("keys", "create", "hanako", "--replace");
    expect(r.calls[0]!.json).toEqual({ replace: true });
    expect(out.join("")).toContain("fcms_NEWKEY");
    expect(out.join("")).toContain("will not be shown again");
  });

  it("keys create for an unknown user shows the users add hint", async () => {
    const r = recorder({
      "POST /api/users/nobody/keys": () =>
        Response.json(
          { error: { code: "not_found", message: 'User "nobody" not found', hint: "Run users add nobody --role ... first." } },
          { status: 404 },
        ),
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await expect(run("keys", "create", "nobody")).rejects.toThrow("exit 1");
    expect(err.join("")).toContain('User "nobody" not found');
    expect(err.join("")).toContain("Hint: Run users add nobody --role ... first.");
  });

  it("--published-at / preview --ttl / media upload --url / media update are wired up", async () => {
    const r = recorder({
      "GET /api/collections/news": newsCollection, "POST /api/news": entry, "PATCH /api/news/e1": entry,
      "POST /api/news/e1/preview": { url: "https://cms.test/preview/tok" }, "POST /api/media": { id: "m_1", url: "u" },
      "PATCH /api/media/m_1": { id: "m_1", alt: "a" },
    });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("entries", "create", "news", "--set", "title=A", "--published-at", "2026-01-01T00:00:00Z");
    expect(r.calls.find((c) => c.method === "POST")!.json.publishedAt).toBe("2026-01-01T00:00:00Z");
    await run("entries", "update", "news", "e1", "--published-at", "2026-01-02T00:00:00Z");
    expect(r.calls.at(-1)!.json).toEqual({ publishedAt: "2026-01-02T00:00:00Z" });
    await run("preview", "news", "e1", "--ttl", "60");
    expect(r.calls.at(-1)!.json).toEqual({ ttlSeconds: 60 });
    await run("media", "upload", "--url", "https://img.test/a.png", "--alt", "x");
    expect(r.calls.at(-1)!.json).toEqual({ url: "https://img.test/a.png", alt: "x" });
    await run("media", "update", "m_1", "--alt", "a");
    expect(r.calls.at(-1)).toMatchObject({ method: "PATCH", path: "/api/media/m_1", json: { alt: "a" } });
  });

  it("media prune and usage are wired up, and --json prints the raw response", async () => {
    const pruned = { applied: true, items: [{ id: "m_1", filename: "a.png", size: 10, createdAt: "x" }], count: 1, bytes: 10 };
    const usage = { database: { bytes: null }, media: { count: 0, bytes: 0, inUse: { count: 0, bytes: 0 }, unused: { count: 0, bytes: 0 }, recent: { count: 0, bytes: 0 }, trashed: { count: 0, bytes: 0 } }, entries: { count: 0, drafts: 0, trashed: 0, revisions: 0 } };
    const r = recorder({ "POST /api/media/prune": pruned, "GET /api/usage": usage });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("media", "prune");
    expect(r.calls.at(-1)!.json).toEqual({ apply: false });
    await run("media", "prune", "--apply");
    expect(r.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/media/prune", json: { apply: true } });
    expect(out.join("")).toContain("Moved 1 file");
    out.length = 0;
    await run("--json", "media", "prune", "--apply");
    expect(JSON.parse(out.join(""))).toEqual(pruned);
    out.length = 0;
    await run("usage");
    expect(r.calls.at(-1)).toMatchObject({ method: "GET", path: "/api/usage" });
    expect(out.join("")).toContain("D1 database: unknown");
    out.length = 0;
    await run("--json", "usage");
    expect(JSON.parse(out.join(""))).toEqual(usage);
  });

  it("media upload --private prints no signed link; --json prints the API answer unchanged", async () => {
    const answer = { id: "m_000000000009", filename: "a.pdf", size: 5, version: 1, private: "applications", stableUrl: null, url: "https://cms.test/media/m_000000000009/a.pdf?v=1&exp=9&sig=SECRETSIG", urlExpiresAt: "2026-12-22T00:00:00.000Z" };
    const served = recorder({ "POST /api/media": answer });
    vi.stubGlobal("fetch", served.fetchImpl);
    await run("media", "upload", file("a.pdf", "hello"), "--private", "applications");
    expect(out.join("")).toBe("Uploaded: m_000000000009 (version 1, private to applications)\nA link that ends: femtocms media url m_000000000009\n");
    expect(out.join("")).not.toContain("SECRETSIG");
    out.length = 0;
    await run("--json", "media", "upload", file("a.pdf", "hello"), "--private", "applications");
    expect(JSON.parse(out.join(""))).toEqual(answer);
    out.length = 0;
    const pub = { id: "m_00000000000a", filename: "a.png", size: 5, version: 1, private: false, url: "https://cms.test/media/m_00000000000a/a.png?v=1" };
    vi.stubGlobal("fetch", recorder({ "POST /api/media": pub }).fetchImpl);
    await run("media", "upload", file("a.png", "hello"));
    expect(out.join("")).toBe(`Uploaded: m_00000000000a (version 1)  ${pub.url}\n`);
  });

  it("media upload prints Already uploaded for the server's existing answer; --json keeps existing: true", async () => {
    const existing = { id: "m_000000000007", filename: "old.png", size: 5, version: 1, url: "https://cms.test/media/m_000000000007/old.png?v=1" };
    const served = recorder({ "POST /api/media": { ...existing, existing: true } });
    vi.stubGlobal("fetch", served.fetchImpl);
    await run("media", "upload", file("a.png", "hello"));
    expect(out.join("")).toBe(`Already uploaded: m_000000000007 (same file)  ${existing.url}\n`);
    expect(served.calls.map((c) => c.method)).toEqual(["POST"]);
    out.length = 0;
    await run("--json", "media", "upload", file("a.png", "hello"));
    expect(JSON.parse(out.join(""))).toEqual({ ...existing, existing: true });
    out.length = 0;
    await run("media", "upload", file("a.png", "hello"), "--new");
    expect(served.calls.at(-1)!.method).toBe("POST");
    expect(new URLSearchParams(served.calls.at(-1)!.search).get("new")).toBe("1");
  });

  it("preview prints the URL on the first line, then the token and the website hint", async () => {
    const r = recorder({ "POST /api/news/e1/preview": { url: "https://cms.test/preview/tok", token: "tok", expiresAt: "x" } });
    vi.stubGlobal("fetch", r.fetchImpl);
    await run("preview", "news", "e1");
    const lines = out.join("").trim().split("\n");
    expect(lines[0]).toBe("https://cms.test/preview/tok");
    expect(lines[1]).toBe("Token: tok");
    expect(lines[2]).toContain("preview=tok");
  });
});

describe("media upload, replace, versions and restore", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const MiB = 1024 * 1024;
  const PART = 33554432;
  const big = (name: string, bytes: number) => {
    const p = join(dir, name);
    writeFileSync(p, "");
    truncateSync(p, bytes);
    return p;
  };
  const record = { id: "m_000000000001", filename: "a.png", size: 4, version: 1, url: "https://cms.test/media/m_000000000001/a.png?v=1" };
  const session = (extra: Record<string, unknown> = {}) => ({ uploadId: "s_000000000001", partSize: PART, partCount: 3, ...extra });
  const startSession = (call: Call) => ({ uploadId: "s_000000000001", partSize: PART, partCount: Math.ceil(call.json.size / PART) });
  const partRoutes = Object.fromEntries([1, 2, 3].map((n) => [`PUT /api/media/uploads/s_000000000001/parts/${n}`, { n }]));
  const partsOf = (calls: Call[]) => calls.filter((c) => c.method === "PUT" && c.path.includes("/parts/"));
  const noWait = { retryDelayMs: 0 };

  it("upload of a small file is one raw POST with filename and Content-Length", async () => {
    const r = recorder({ "POST /api/media": record });
    const p = join(dir, "photo.PNG");
    writeFileSync(p, Buffer.from([137, 80, 78, 71]));
    expect(await mediaUpload(r.client, p, { alt: "写真" })).toEqual(record);
    expect(r.calls.map((c) => c.method)).toEqual(["POST"]);
    const c = r.calls[0]!;
    expect(c).toMatchObject({ method: "POST", path: "/api/media" });
    expect(new URLSearchParams(c.search).get("filename")).toBe("photo.PNG");
    expect(new URLSearchParams(c.search).get("alt")).toBe("写真");
    expect(c.headers.get("content-length")).toBe("4");
    expect(c.headers.has("content-type")).toBe(false); // the server derives the type from the extension
    expect([...c.bytes!]).toEqual([137, 80, 78, 71]);
  });

  it("upload --private <collection> in a session sends it in the start body", async () => {
    const r = recorder({
      "POST /api/media/uploads": startSession, ...partRoutes, "POST /api/media/uploads/s_000000000001/complete": record,
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await uploadFile(r.client, big("huge.bin", STREAM_UPLOAD_MAX + 1), { private: "applications", ...noWait });
    expect(r.calls.find((c) => c.path === "/api/media/uploads")!.json.private).toBe("applications");
    const plain = recorder({
      "POST /api/media/uploads": startSession, ...partRoutes, "POST /api/media/uploads/s_000000000001/complete": record,
    });
    await uploadFile(plain.client, big("huge2.bin", STREAM_UPLOAD_MAX + 1), noWait);
    expect("private" in plain.calls.find((c) => c.path === "/api/media/uploads")!.json).toBe(false);
  });

  describe("the same file", () => {
    const existing = { ...record, id: "m_000000000007", filename: "old.png", size: 5, url: "https://cms.test/media/m_000000000007/old.png?v=1" };

    it("media upload sends the file without asking first, and passes on the server's 200 existing answer", async () => {
      const r = recorder({ "POST /api/media": record });
      expect(await mediaUpload(r.client, file("a.png", "hello"), {})).toEqual(record);
      expect(r.calls.map((c) => c.method)).toEqual(["POST"]);
      expect(new URLSearchParams(r.calls[0]!.search).has("new")).toBe(false);
      const served = recorder({ "POST /api/media": { ...existing, existing: true } });
      expect(await mediaUpload(served.client, file("b.png", "hello"), {})).toEqual({ ...existing, existing: true });
      expect(served.calls.map((c) => c.method)).toEqual(["POST"]);
    });

    it("--new sends new=1", async () => {
      const r = recorder({ "POST /api/media": record });
      await mediaUpload(r.client, file("a.png", "hello"), { new: true });
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]!.method).toBe("POST");
      expect(new URLSearchParams(r.calls[0]!.search).get("new")).toBe("1");
    });

    it("--new with --url sends new=1 too", async () => {
      const r = recorder({ "POST /api/media": record });
      await mediaUpload(r.client, undefined, { url: "https://img.test/a.png", new: true });
      expect(new URLSearchParams(r.calls[0]!.search).get("new")).toBe("1");
      expect(r.calls[0]!.json).toEqual({ url: "https://img.test/a.png" });
    });
  });

  it("upload sends alt only when given, --filename wins, and a given mimeType becomes the Content-Type (the CLI has no type table)", async () => {
    const r = recorder({ "POST /api/media": record });
    await mediaUpload(r.client, file("data.zzz", "x"), {});
    await mediaUpload(r.client, file("x.png", "x"), { filename: "hero.jpg" });
    await uploadFile(r.client, file("y.bin", "x"), { mimeType: "image/webp" });
    const posts = r.calls.filter((c) => c.method === "POST");
    expect(posts[0]!.headers.has("content-type")).toBe(false);
    expect(new URLSearchParams(posts[0]!.search).has("alt")).toBe(false);
    expect(new URLSearchParams(posts[1]!.search).get("filename")).toBe("hero.jpg");
    expect(posts[2]!.headers.get("content-type")).toBe("image/webp");
  });

  it("upload reports progress of a single request and a missing file is a clear error", async () => {
    const r = recorder({ "POST /api/media": record });
    const seen: number[] = [];
    await uploadFile(r.client, file("a.txt", "hello"), { onProgress: (sent, total) => seen.push(sent, total) });
    expect(seen.at(-2)).toBe(5);
    expect(seen.at(-1)).toBe(5);
    await expect(uploadFile(r.client, join(dir, "nope.png"), {})).rejects.toThrow(/Could not read .*nope\.png/);
    await expect(uploadFile(r.client, dir, {})).rejects.toThrow(/not a file/);
  });

  it("a file the server refuses as too large (413 from Cloudflare) gets a clear message", async () => {
    const r = recorder({ "POST /api/media": () => new Response("Payload Too Large", { status: 413 }) });
    await expect(mediaUpload(r.client, file("a.png", "x"), {})).rejects.toMatchObject({ code: "payload_too_large", message: expect.stringMatching(/too large for one request/) });
  });

  it("upload of a 70 MiB file uses a session with 32 MiB parts", async () => {
    const r = recorder({
      "POST /api/media/uploads": startSession,
      "PUT /api/media/uploads/s_000000000001/parts/1": { n: 1 },
      "PUT /api/media/uploads/s_000000000001/parts/2": { n: 2 },
      "PUT /api/media/uploads/s_000000000001/parts/3": { n: 3 },
      "POST /api/media/uploads/s_000000000001/complete": record,
    });
    const seen: number[] = [];
    expect(await mediaUpload(r.client, big("video.mp4", 70 * MiB), { alt: "v", onProgress: (sent) => seen.push(sent) })).toEqual(record);
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/media/uploads",
      "PUT /api/media/uploads/s_000000000001/parts/1", "PUT /api/media/uploads/s_000000000001/parts/2", "PUT /api/media/uploads/s_000000000001/parts/3",
      "POST /api/media/uploads/s_000000000001/complete",
    ]);
    expect(r.calls[0]!.json).toEqual({ filename: "video.mp4", size: 70 * MiB, alt: "v" });
    expect(partsOf(r.calls).map((c) => c.size)).toEqual([33554432, 33554432, 6291456]);
    expect(seen).toEqual([PART, 2 * PART, 70 * MiB]);
  });

  it("a new session prints how to continue it to stderr before the first part; --resume and import do not", async () => {
    const err: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(String(s)), true)) as never);
    let atFirstPart: string[] | undefined;
    const r = recorder({
      "POST /api/media/uploads": startSession,
      "PUT /api/media/uploads/s_000000000001/parts/1": () => ((atFirstPart ??= [...err]), { n: 1 }),
      "PUT /api/media/uploads/s_000000000001/parts/2": { n: 2 },
      "PUT /api/media/uploads/s_000000000001/parts/3": { n: 3 },
      "POST /api/media/uploads/s_000000000001/complete": record,
    });
    const p = big("video.mp4", 70 * MiB);
    await uploadFile(r.client, p, {});
    expect(atFirstPart).toEqual([`Upload s_000000000001 started. If it is interrupted, continue it with: femtocms media upload ${p} --resume s_000000000001\n`]);
    expect(err).toHaveLength(1);

    err.length = 0;
    const resumed = recorder({
      "GET /api/media/uploads/s_000000000001": session({ parts: [1, 2, 3], size: 70 * MiB, filename: "video.mp4" }),
      "POST /api/media/uploads/s_000000000001/complete": record,
    });
    await uploadFile(resumed.client, p, { resume: "s_000000000001" });
    expect(err).toEqual([]);

    const replacing = recorder({
      "POST /api/media/uploads": startSession, ...partRoutes,
      "POST /api/media/uploads/s_000000000001/complete": record,
      "GET /api/media/m_000000000009/versions": { items: [{ version: 1, filename: "a.mp4", size: 1 }] },
    });
    await uploadFile(replacing.client, p, { replace: "m_000000000009" });
    expect(err).toEqual([`Upload s_000000000001 started. If it is interrupted, continue it with: femtocms media replace m_000000000009 ${p} --resume s_000000000001\n`]);

    err.length = 0;
    const importing = recorder({ "POST /api/media/uploads": startSession, ...partRoutes, "POST /api/media/uploads/s_000000000001/complete": record });
    await uploadFile(importing.client, p, { importId: "m_000000000009", filename: "x.mp4" });
    expect(err).toEqual([]);
  });

  it("a session upload can replace an item or carry an importId", async () => {
    const r = recorder({
      "POST /api/media/uploads": startSession, ...partRoutes,
      "POST /api/media/uploads/s_000000000001/complete": record,
      "GET /api/media/m_000000000009/versions": { items: [{ version: 1, filename: "a.mp4", size: 1 }] },
    });
    const p = big("v.mp4", 65 * MiB);
    r.calls.length = 0;
    await uploadFile(r.client, p, { replace: "m_000000000009", ...noWait });
    // A replace first notes the current version (to tell a lost complete from a failed one), then starts the session.
    expect(r.calls[0]).toMatchObject({ method: "GET", path: "/api/media/m_000000000009/versions" });
    expect(r.calls[1]!.json).toMatchObject({ replace: "m_000000000009" });
    expect(r.calls[1]!.json).not.toHaveProperty("importId");
    r.calls.length = 0;
    await uploadFile(r.client, p, { importId: "m_000000000009", filename: "x.mp4", ...noWait });
    expect(r.calls[0]!.json).toMatchObject({ importId: "m_000000000009", filename: "x.mp4" });
    expect(r.calls[0]!.json).not.toHaveProperty("replace");
  });

  it("the largest file that still goes in one request is 64 MiB; one byte more starts a session", async () => {
    const r = recorder({ "POST /api/media": record, "POST /api/media/uploads": () => Response.json({ error: { code: "stop", message: "stop" } }, { status: 400 }) });
    await uploadFile(r.client, big("a.bin", 64 * MiB), {});
    expect(r.calls.map((c) => c.path)).toEqual(["/api/media"]);
    expect(r.calls[0]!.size).toBe(64 * MiB);
    expect(STREAM_UPLOAD_MAX).toBe(64 * MiB);
    await expect(uploadFile(r.client, big("b.bin", 64 * MiB + 1), {})).rejects.toThrow("stop");
    expect(r.calls.at(-1)!.path).toBe("/api/media/uploads");
  });

  it("a failed part is retried up to 3 times, then the error names the uploadId and --resume", async () => {
    let tries = 0;
    const r = recorder({
      "POST /api/media/uploads": session({ partCount: 3 }),
      "PUT /api/media/uploads/s_000000000001/parts/1": { n: 1 },
      "PUT /api/media/uploads/s_000000000001/parts/2": () => (++tries, Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 })),
    });
    const p = big("video.mp4", 70 * MiB);
    const err = (await mediaUpload(r.client, p, { ...noWait }).catch((e) => e)) as Error;
    expect(err.message).toContain("boom");
    expect(err.message).toContain("s_000000000001");
    expect(err.message).toContain(`femtocms media upload ${p} --resume s_000000000001`);
    expect(tries).toBe(4); // the first try and 3 retries
    expect(partsOf(r.calls).map((c) => c.path.at(-1))).toEqual(["1", "2", "2", "2", "2"]);
    expect(r.calls.some((c) => c.path.endsWith("/complete"))).toBe(false);
  });

  it("a part that fails once is retried and the upload goes on", async () => {
    let tries = 0;
    const r = recorder({
      "POST /api/media/uploads": startSession, ...partRoutes,
      "PUT /api/media/uploads/s_000000000001/parts/1": () => (++tries === 1 ? Response.json({ error: { code: "internal", message: "x" } }, { status: 503 }) : { n: 1 }),
      "POST /api/media/uploads/s_000000000001/complete": record,
    });
    expect(await uploadFile(r.client, big("v.mp4", 65 * MiB), { ...noWait })).toEqual(record);
    expect(tries).toBe(2);
  });

  it("a part the server rejects (4xx) is not retried", async () => {
    const r = recorder({
      "POST /api/media/uploads": startSession,
      "PUT /api/media/uploads/s_000000000001/parts/1": () => Response.json({ error: { code: "bad_request", message: "wrong size" } }, { status: 400 }),
    });
    await expect(uploadFile(r.client, big("v.mp4", 65 * MiB), { ...noWait })).rejects.toThrow("wrong size");
    expect(partsOf(r.calls)).toHaveLength(1);
  });

  it("--resume skips parts the server already has", async () => {
    const r = recorder({
      "GET /api/media/uploads/s_000000000001": session({ parts: [1, 3], size: 70 * MiB, filename: "video.mp4" }),
      "PUT /api/media/uploads/s_000000000001/parts/2": { n: 2 },
      "POST /api/media/uploads/s_000000000001/complete": record,
    });
    const seen: number[] = [];
    const p = big("video.mp4", 70 * MiB);
    expect(await mediaUpload(r.client, p, { resume: "s_000000000001", onProgress: (sent) => seen.push(sent) })).toEqual(record);
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/media/uploads/s_000000000001", "PUT /api/media/uploads/s_000000000001/parts/2", "POST /api/media/uploads/s_000000000001/complete",
    ]);
    expect(partsOf(r.calls)[0]!.size).toBe(PART);
    expect(seen.at(-1)).toBe(70 * MiB);
  });

  it("--resume of a file with another part count is refused before anything is sent", async () => {
    const r = recorder({ "GET /api/media/uploads/s_000000000001": session({ parts: [], size: 70 * MiB, filename: "other.mp4" }) });
    await expect(uploadFile(r.client, big("other.mp4", 10 * MiB), { resume: "s_000000000001" })).rejects.toThrow(/not the file/);
    expect(r.calls).toHaveLength(1);
  });

  it("--resume refuses a file of a different size (same part count), naming both sizes", async () => {
    const r = recorder({ "GET /api/media/uploads/s_000000000001": session({ parts: [1], size: 70 * MiB, filename: "video.mp4" }) });
    const err = (await uploadFile(r.client, big("video.mp4", 70 * MiB + 5), { resume: "s_000000000001" }).catch((e) => e)) as Error;
    expect(err.message).toContain(String(70 * MiB));
    expect(err.message).toContain(String(70 * MiB + 5));
    expect(err.message).toMatch(/without --resume/);
    expect(r.calls).toHaveLength(1);
  });

  it("--resume refuses a different filename unless --filename gives the stored one", async () => {
    const routes = {
      "GET /api/media/uploads/s_000000000001": session({ parts: [1, 2, 3], size: 70 * MiB, filename: "video.mp4" }),
      "POST /api/media/uploads/s_000000000001/complete": record,
    };
    const r = recorder(routes);
    const p = big("copy.mp4", 70 * MiB);
    await expect(uploadFile(r.client, p, { resume: "s_000000000001" })).rejects.toThrow(/video\.mp4/);
    await expect(uploadFile(r.client, p, { resume: "s_000000000001", filename: "other.mp4" })).rejects.toThrow(/video\.mp4/);
    expect(r.calls).toHaveLength(2);
    expect(await uploadFile(r.client, p, { resume: "s_000000000001", filename: "video.mp4" })).toEqual(record);
    // the same file name resumes without --filename
    expect(await uploadFile(recorder(routes).client, big("video.mp4", 70 * MiB), { resume: "s_000000000001" })).toEqual(record);
  });

  it("after a network error on complete, an open session is completed again", async () => {
    let completes = 0;
    const r = recorder({
      "POST /api/media/uploads": startSession, ...partRoutes,
      "GET /api/media/uploads/s_000000000001": session({ parts: [1, 2, 3], size: 65 * MiB, filename: "v.mp4" }),
      "POST /api/media/uploads/s_000000000001/complete": () => { if (++completes === 1) throw new TypeError("fetch failed"); return record; },
    });
    expect(await uploadFile(r.client, big("v.mp4", 65 * MiB), { ...noWait })).toEqual(record);
    expect(completes).toBe(2);
  });

  it("after a network error on complete, a session that is gone means it finished: the new item is found, not reported as failed", async () => {
    const r = recorder({
      "POST /api/media/uploads": startSession, ...partRoutes,
      "POST /api/media/uploads/s_000000000001/complete": () => { throw new TypeError("fetch failed"); },
      "GET /api/media/uploads/s_000000000001": () => Response.json({ error: { code: "not_found", message: "gone" } }, { status: 404 }),
      "GET /api/media": { items: [{ id: "m_000000000002", filename: "other.mp4", size: 1 }, { ...record, filename: "v.mp4", size: 65 * MiB }] },
    });
    expect(await uploadFile(r.client, big("v.mp4", 65 * MiB), { ...noWait })).toMatchObject({ id: "m_000000000001", filename: "v.mp4" });
  });

  it("after a lost complete of a replace, only a newer version with the same name and size counts as done", async () => {
    const v1 = { version: 1, filename: "v.mp4", size: 65 * MiB };
    const lost = (after: object[]) => {
      let reads = 0;
      return recorder({
        "POST /api/media/uploads": startSession, ...partRoutes,
        "POST /api/media/uploads/s_000000000001/complete": () => { throw new TypeError("fetch failed"); },
        "GET /api/media/uploads/s_000000000001": () => Response.json({ error: { code: "not_found", message: "gone" } }, { status: 404 }),
        // Read before the upload starts, then again after the lost answer.
        "GET /api/media/m_000000000001/versions": () => ({ items: reads++ === 0 ? [v1] : after }),
      });
    };
    const p = big("v.mp4", 65 * MiB);
    // The current version is the one from before (same name and size): the replace did not happen.
    await expect(mediaReplace(lost([v1]).client, "m_000000000001", p, { ...noWait })).rejects.toThrow("fetch failed");
    // A newer version of another name or size is someone else's.
    await expect(mediaReplace(lost([{ ...v1, version: 2, filename: "w.mp4" }, v1]).client, "m_000000000001", p, { ...noWait }))
      .rejects.toThrow("fetch failed");
    await expect(mediaReplace(lost([{ ...v1, version: 2, size: 1 }, v1]).client, "m_000000000001", p, { ...noWait }))
      .rejects.toThrow("fetch failed");
    // A newer version with this file's name and size is the replace.
    expect(await mediaReplace(lost([{ ...v1, version: 2 }, v1]).client, "m_000000000001", p, { ...noWait }))
      .toMatchObject({ id: "m_000000000001", version: 2 });
  });

  it("upload needs a file or --url, and --resume needs a file", async () => {
    const r = recorder();
    await expect(mediaUpload(r.client, undefined, { resume: "s_1" })).rejects.toThrow("--url");
    await expect(mediaUpload(r.client, undefined, { url: "https://img.test/a.png", resume: "s_1" })).rejects.toThrow("--resume");
    expect(r.calls).toHaveLength(0);
  });

  it("media replace sends the file to /api/media/<id>/replace", async () => {
    const r = recorder({ "POST /api/media/m_000000000001/replace": { ...record, version: 2, warning: "type changed" } });
    const p = join(dir, "new.png");
    writeFileSync(p, Buffer.from([1, 2, 3]));
    expect(await mediaReplace(r.client, "m_000000000001", p, {})).toMatchObject({ version: 2, warning: "type changed" });
    const c = r.calls[0]!;
    expect(new URLSearchParams(c.search).get("filename")).toBe("new.png");
    expect(c.headers.get("content-length")).toBe("3");
    expect([...c.bytes!]).toEqual([1, 2, 3]);
    await mediaReplace(r.client, "m_000000000001", p, { filename: "other.png" });
    expect(new URLSearchParams(r.calls[1]!.search).get("filename")).toBe("other.png");
  });

  it("media replace --url sends JSON { url }. A file and --url cannot be combined", async () => {
    const r = recorder({ "POST /api/media/m_000000000001/replace": record });
    await mediaReplace(r.client, "m_000000000001", undefined, { url: "https://img.test/a.png" });
    expect(r.calls[0]!.json).toEqual({ url: "https://img.test/a.png" });
    await mediaReplace(r.client, "m_000000000001", undefined, { url: "https://img.test/a.png", filename: "b.png" });
    expect(r.calls[1]!.json).toEqual({ url: "https://img.test/a.png", filename: "b.png" });
    await expect(mediaReplace(r.client, "m_000000000001", undefined, {})).rejects.toThrow("--url");
    await expect(mediaReplace(r.client, "m_000000000001", file("x.png", "x"), { url: "https://img.test/a.png" })).rejects.toThrow("--url");
    expect(r.calls).toHaveLength(2);
  });

  it("a replace that goes through a session tells how to resume it with media replace", async () => {
    const r = recorder({
      "GET /api/media/m_000000000001/versions": { items: [{ version: 1, filename: "a.mp4", size: 1 }] },
      "POST /api/media/uploads": startSession,
      "PUT /api/media/uploads/s_000000000001/parts/1": () => Response.json({ error: { code: "bad_request", message: "no" } }, { status: 400 }),
    });
    const p = big("v.mp4", 65 * MiB);
    const err = (await mediaReplace(r.client, "m_000000000001", p, { ...noWait }).catch((e) => e)) as Error;
    expect(r.calls.find((c) => c.path === "/api/media/uploads")!.json).toMatchObject({ replace: "m_000000000001" });
    expect(err.message).toContain(`femtocms media replace m_000000000001 ${p} --resume s_000000000001`);
  });

  const versions = {
    items: [
      { version: 3, filename: "b.png", mimeType: "image/png", size: 2048, createdAt: "2026-12-15T10:00:00.000Z", createdBy: "hanako", current: true },
      { version: 2, filename: "a.png", mimeType: "image/png", size: 1024, createdAt: "2026-12-14T10:00:00.000Z", createdBy: null, current: false },
    ],
  };

  it("media versions GETs the versions", async () => {
    const r = recorder({ "GET /api/media/m_000000000001/versions": versions });
    expect(await mediaVersions(r.client, "m_000000000001")).toEqual(versions);
  });

  it("media restore --version 2 posts to /versions/2/restore", async () => {
    const r = recorder({ "POST /api/media/m_000000000001/versions/2/restore": { ...record, version: 4 } });
    expect(await mediaRestore(r.client, "m_000000000001", { version: "2" })).toMatchObject({ version: 4 });
    expect(r.calls[0]).toMatchObject({ method: "POST", path: "/api/media/m_000000000001/versions/2/restore" });
  });

  describe("on the command line", () => {
    let out: string[];
    let err: string[];
    beforeEach(() => {
      out = [];
      err = [];
      vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
      vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(String(s)), true)) as never);
      vi.stubEnv("FEMTOCMS_URL", "https://cms.test");
      vi.stubEnv("FEMTOCMS_KEY", "fcms_admin_x");
      setExit((code) => { throw new Error(`exit ${code}`); });
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      setExit((code) => process.exit(code));
    });
    const run = (...args: string[]) => buildProgram().parseAsync(["node", "femtocms", ...args]);

    it("media versions prints version, filename, size and the current marker", async () => {
      vi.stubGlobal("fetch", recorder({ "GET /api/media/m_000000000001/versions": versions }).fetchImpl);
      await run("media", "versions", "m_000000000001");
      const text = out.join("");
      expect(text).toMatch(/3\s+b\.png\s+2\.0 KB[^\n]*current/);
      expect(text).toMatch(/2\s+a\.png\s+1\.0 KB/);
      expect(text.split("\n").find((l) => l.includes("a.png"))).not.toContain("current");
      expect(text).toContain("hanako");
    });

    it("media restore --version prints the new version, and --version is required", async () => {
      const r = recorder({ "POST /api/media/m_000000000001/versions/2/restore": { ...record, version: 4 } });
      vi.stubGlobal("fetch", r.fetchImpl);
      await run("media", "restore", "m_000000000001", "--version", "2");
      expect(out.join("")).toContain("version 4");
      expect(out.join("")).toContain("version 2");
      const restore = buildProgram().commands.find((c) => c.name() === "media")!.commands.find((c) => c.name() === "restore")!;
      expect(restore.options.find((o) => o.long === "--version")!.mandatory).toBe(true);
      expect(r.calls).toHaveLength(1);
    });

    it("media replace prints the warning; upload and replace wire up --resume and --filename", async () => {
      const r = recorder({ "POST /api/media/m_000000000001/replace": { ...record, version: 2, warning: "The type changed from image/png to application/pdf" }, "POST /api/media": record });
      vi.stubGlobal("fetch", r.fetchImpl);
      await run("media", "replace", "m_000000000001", file("n.pdf", "x"), "--filename", "n2.pdf");
      expect(new URLSearchParams(r.calls[0]!.search).get("filename")).toBe("n2.pdf");
      expect(out.join("")).toContain("version 2");
      expect(out.join("")).toContain("The type changed from image/png to application/pdf");
      out.length = 0;
      await run("--json", "media", "replace", "m_000000000001", "--url", "https://img.test/a.png");
      expect(JSON.parse(out.join("")).warning).toContain("type changed");
      out.length = 0;
      await run("media", "upload", file("a.png", "x"), "--alt", "A");
      expect(out.join("")).toContain("m_000000000001");
      expect(buildProgram().commands.find((c) => c.name() === "media")!.commands.find((c) => c.name() === "upload")!.helpInformation()).toContain("--resume");
    });

    it("progress goes to stderr only on a terminal and never with --json; the resume command is printed to stderr when a session starts", async () => {
      const routes = {
        "POST /api/media/uploads": startSession, ...partRoutes,
        "POST /api/media/uploads/s_000000000001/complete": record,
      };
      vi.stubGlobal("fetch", recorder(routes).fetchImpl);
      const p = big("v.mp4", 65 * MiB);
      const started = `Upload s_000000000001 started. If it is interrupted, continue it with: femtocms media upload ${p} --resume s_000000000001\n`;
      await run("media", "upload", p); // stderr is not a terminal here: no progress, only the resume command
      expect(err.join("")).toBe(started);
      err.length = 0;
      Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
      await run("media", "upload", p);
      expect(err.join("")).toMatch(/65\.0 MB \/ 65\.0 MB/);
      err.length = 0;
      await run("--json", "media", "upload", p); // stdout stays JSON; the notice is on stderr, progress is off
      expect(err.join("")).toBe(started);
      err.length = 0;
      delete (process.stderr as { isTTY?: boolean }).isTTY;

      vi.stubGlobal("fetch", recorder({ ...routes, "PUT /api/media/uploads/s_000000000001/parts/1": () => Response.json({ error: { code: "bad_request", message: "no" } }, { status: 400 }) }).fetchImpl);
      await expect(run("media", "upload", p)).rejects.toThrow("exit 1");
      expect(err.join("")).toContain("--resume s_000000000001");
    });
  });
});

describe("entries batch", () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ slug: `p-${String(i + 1).padStart(4, "0")}`, data: { price: i } }));
  /** A fake batch route: every item updated except the last two of each batch (unchanged). */
  const batchRoute = (fail?: { call: number; status: number; body: unknown }) => {
    let n = 0;
    return (call: Call) => {
      n++;
      if (fail && n === fail.call) return Response.json(fail.body, { status: fail.status });
      const list = call.json.items as { slug: string }[];
      return {
        items: list.map((it, i) => ({ id: `e_${it.slug}`, slug: it.slug, result: i >= list.length - 2 ? "unchanged" : "updated", status: "draft" })),
        warnings: [],
      };
    };
  };
  const sizes = (calls: Call[]) => calls.filter((c) => c.method === "POST").map((c) => c.json.items.length);

  it("entries batch sizes batches from the site", async () => {
    for (const [me, expected] of [
      [{ user: {}, plan: "free", caps: { list: 100, batch: 25 } }, Array(10).fill(25)],
      [{ user: {}, plan: "paid", caps: { list: 1000, batch: 1000 } }, [250]],
      [{ user: {}, plan: "paid", caps: { list: 1000, batch: 100 } }, [100, 100, 50]],
      // No caps (or only the 0.29 `limits`): the smallest batch a site takes.
      [{ user: {} }, Array(10).fill(25)],
      [{ user: {}, plan: "paid", limits: { list: 1000, batch: 100 } }, Array(10).fill(25)],
    ] as const) {
      const r = recorder({ "GET /api/me": me, "POST /api/news/batch": batchRoute() });
      const lines: string[] = [];
      const out = await entriesBatch(r.client, "news", { file: file("items.json", JSON.stringify(items(250))) }, { log: (l) => lines.push(l) });
      expect(r.calls.filter((c) => c.method === "GET").map((c) => c.path)).toEqual(["/api/me"]);
      expect(r.calls[0]!.path).toBe("/api/me");
      expect(sizes(r.calls)).toEqual(expected);
      expect(out.items).toHaveLength(250);
      if (expected.length === 3) {
        expect(lines).toEqual([
          "Saved items 1–100 (batch 1 of 3): 0 created, 98 updated, 2 unchanged",
          "Saved items 101–200 (batch 2 of 3): 0 created, 98 updated, 2 unchanged",
          "Saved items 201–250 (batch 3 of 3): 0 created, 48 updated, 2 unchanged",
        ]);
      }
    }
  });

  it("a failing batch stops the file and numbers items by their place in it", async () => {
    const failure = {
      error: {
        code: "validation_failed", message: "1 of 100 items cannot be saved, so nothing was saved",
        hint: "Fix the items listed in error.items (index counts from 0) and send the whole batch again.",
        issues: [{ path: "items[2].data.price", message: "must be a number" }],
        items: [{ index: 2, code: "validation_failed", message: "Invalid input", issues: [{ path: "data.price", message: "must be a number" }] }],
      },
    };
    const r = recorder({ "GET /api/me": { caps: { batch: 100 } }, "POST /api/news/batch": batchRoute({ call: 2, status: 422, body: failure }) });
    const err = await entriesBatch(r.client, "news", { file: file("items.json", JSON.stringify(items(250))) }, { log: () => {} }).catch((e) => e);
    expect(sizes(r.calls)).toEqual([100, 100]);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.items).toEqual([{ ...failure.error.items[0], index: 102 }]);
    expect(err.details).toEqual([
      "item 103 (p-0103): Invalid input",
      "    data.price: must be a number",
      "Saved: items 1–100 (batches 1–1 of 3). Not saved: items 101–250. Fix the file and run the same command again: items already saved come back unchanged.",
    ]);
    expect(err.extra).toEqual({ saved: { items: 100, batches: 1 } });
  });

  it("items that pass 10 MB together go in more batches", async () => {
    const big = Array.from({ length: 1000 }, (_, i) => ({ id: `e_${i}`, data: { body: "ü".repeat(12_500) } })); // ~25 KB each in UTF-8
    const batches = splitBatches(big, 1000, MAX_BATCH_BYTES);
    expect(batches.length).toBeGreaterThan(2);
    for (const b of batches) expect(Buffer.byteLength(JSON.stringify({ items: b }), "utf8")).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(batches.flat()).toEqual(big);
    const huge = { id: "e_x", data: { body: "x".repeat(MAX_BATCH_BYTES) } };
    expect(splitBatches([{ id: "a" }, huge, { id: "b" }], 1000, MAX_BATCH_BYTES)).toEqual([[{ id: "a" }], [huge], [{ id: "b" }]]);
    expect(splitBatches(items(5), 2, MAX_BATCH_BYTES).map((b) => b.length)).toEqual([2, 2, 1]);

    // Through entriesBatch the lines number items by their place in the file.
    const r = recorder({ "GET /api/me": { caps: { batch: 1000 } }, "POST /api/news/batch": batchRoute() });
    const lines: string[] = [];
    const small = Array.from({ length: 3 }, (_, i) => ({ slug: `s-${i}`, data: { body: "y".repeat(4 * 1024 * 1024) } }));
    await entriesBatch(r.client, "news", { file: file("big.json", JSON.stringify(small)) }, { log: (l) => lines.push(l) });
    expect(sizes(r.calls)).toEqual([2, 1]);
    expect(lines[0]).toMatch(/^Saved items 1–2 \(batch 1 of 2\)/);
    expect(lines[1]).toMatch(/^Saved items 3–3 \(batch 2 of 2\)/);
  });

  it("reads stdin with -, refuses a file that is not an array before any request", async () => {
    const r = recorder({ "GET /api/me": { caps: { batch: 100 } }, "POST /api/news/batch": batchRoute() });
    const out = await entriesBatch(r.client, "news", { file: "-" }, { log: () => {}, readStdin: async () => JSON.stringify(items(3)) });
    expect(out.items).toHaveLength(3);
    const none = recorder({});
    for (const text of ['{"items": []}', "not json", "[]"]) {
      await expect(entriesBatch(none.client, "news", { file: file("bad.json", text) }, { log: () => {} })).rejects.toThrow(/JSON array/);
    }
    expect(none.calls).toEqual([]);
  });

  it("a 404 (an unknown collection) keeps the server's own hint", async () => {
    const unknown = { error: { code: "not_found", message: 'Collection "news" not found', hint: "Call GET /api/collections to see the available collections." } };
    const n = recorder({ "GET /api/me": { caps: { batch: 100 } }, "POST /api/news/batch": () => Response.json(unknown, { status: 404 }) });
    const e2 = await entriesBatch(n.client, "news", { file: file("i.json", JSON.stringify(items(3))) }, { log: () => {} }).catch((e) => e);
    expect(e2).toBeInstanceOf(ApiError);
    expect(e2.hint).toBe(unknown.error.hint);
    expect(e2.details).toEqual(["Saved: nothing. Not saved: items 1–3. Fix the file and run the same command again: items already saved come back unchanged."]);
  });

  it("a 503 batch is sent again (resend503)", async () => {
    let n = 0;
    const r = recorder({
      "GET /api/me": { caps: { batch: 100 } },
      "POST /api/news/batch": (call: Call) => (++n === 1
        ? Response.json({ error: { code: "unavailable", message: "busy", retrySafe: false } }, { status: 503 })
        : batchRoute()(call)),
    });
    const client = new FemtoClient({ url: "https://cms.test", key: "fcms_admin_x" }, r.fetchImpl, { sleep: async () => {} });
    expect((await entriesBatch(client, "news", { file: file("i.json", JSON.stringify(items(2))) }, { log: () => {} })).items).toHaveLength(2);
    expect(sizes(r.calls)).toEqual([2, 2]);
  });
});
