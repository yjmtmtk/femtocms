import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { createCollection } from "../src/core/collections";
import { createEntry, getEntryRecord, listEntryRecords, publishEntry, requestReview, unpublishEntry } from "../src/core/entries";
import { buildListQuery, DEFAULT_ORDER_SQL, indexableField, indexOrder, listParamsFrom, listWhere, parseListParams, visibleWhere, type ListParams } from "../src/core/query";
import type { Collection, FieldDef } from "../src/core/types";
import { paidEnv } from "./fixtures/plan";
import { userCtx } from "./fixtures/users";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const reader = () => userCtx("reader", "u_site", "site");
const member = () => userCtx("contributor", "u_hanako", "hanako");
const q = (s: string) => parseListParams(new URLSearchParams(s));
const titles = (r: { items: { data: Record<string, unknown> }[] }) => r.items.map(e => e.data.title);

const news = { name: "news", kind: "list", fields: [
  { name: "title", type: "text", required: true },
  { name: "category", type: "select", options: ["info", "event"] },
  { name: "tags", type: "select", options: ["a", "b", "c"], multiple: true },
  { name: "price", type: "number" },
  { name: "featured", type: "boolean" },
  { name: "when", type: "datetime" },
  { name: "items", type: "list", fields: [{ name: "x", type: "text" }] },
  { name: "extra", type: "json" } ] };

let ids: string[] = [];

beforeEach(async () => {
  await createCollection(admin(), news);
  const a = await createEntry(admin(), "news", { slug: "a", data: { title: "Apple", category: "info", price: 500, tags: ["a", "b"], featured: true, when: "2026-01-01T00:00:00Z" } });
  const b = await createEntry(admin(), "news", { slug: "b", data: { title: "Banana 100%", category: "event", price: 1000, tags: ["c"], featured: false, when: "2026-02-01T00:00:00Z" } });
  const c = await createEntry(member(), "news", { slug: "c", data: { title: "Cherry", category: "info", price: 2000 } });
  ids = [a.id, b.id, c.id];
  await publishEntry(admin(), "news", a.id);
  await publishEntry(admin(), "news", b.id);
});

describe("parseListParams", () => {
  it("parses filter / fields / expand / limit", () => {
    expect(q("filter[category]=info&filter[price][gte]=1000&fields=title,body&expand=author&limit=5&offset=2&sort=-price&status=all"))
      .toEqual({
        filter: { category: "info", price: { gte: "1000" } }, fields: ["title", "body"], expand: ["author"],
        limit: 5, offset: 2, sort: "-price", status: "all",
      });
  });
  it("a plain value and an operator on the same field are merged into eq", () => {
    expect(q("filter[price]=1&filter[price][lt]=9").filter).toEqual({ price: { eq: "1", lt: "9" } });
  });
  it("an invalid value gives 400", () => {
    expect(() => q("limit=abc")).toThrowError(expect.objectContaining({ code: "bad_request" }));
    expect(() => q("status=weird")).toThrowError(expect.objectContaining({ code: "bad_request" }));
    expect(() => q("filter[a][b][c]=1")).toThrowError(expect.objectContaining({ code: "bad_request" }));
  });
  it("total=1|true asks for the count, total=0|false does not; anything else is 400", () => {
    expect(q("total=1").total).toBe(true);
    expect(q("total=true").total).toBe(true);
    expect(q("total=0").total).toBe(false);
    expect(q("total=false").total).toBe(false);
    expect(q("limit=5")).not.toHaveProperty("total");
    for (const v of ["yes", "", "2", "TRUE"]) {
      expect(() => q(`total=${v}`)).toThrowError(expect.objectContaining({
        code: "bad_request", hint: "total is on or off: use total=1 (or true) for on, total=0 (or false) for off.",
      }));
    }
  });
  it("html=1|true asks for HTML, html=0|false does not; anything else is 400", () => {
    expect(q("html=1")).toEqual({ html: true });
    expect(q("html=true")).toEqual({ html: true });
    expect(q("html=false")).toEqual({ html: false });
    expect(q("html=0")).toEqual({ html: false });
    expect(() => q("html=yes")).toThrowError(expect.objectContaining({ code: "bad_request", message: 'Invalid html (received "yes")' }));
  });
});

describe("listEntryRecords", () => {
  it("by default only published entries, sorted by publishedAt descending", async () => {
    const r = await listEntryRecords(pub(), "news", {});
    expect(r.items).toHaveLength(2);
    expect(r.items[0].publishedAt! >= r.items[1].publishedAt!).toBe(true);
  });
  it("filter and operators", async () => {
    const r = await listEntryRecords(admin(), "news", parseListParams(new URLSearchParams("filter[price][gte]=1000&status=all")));
    expect(r.items.every(e => (e.data.price as number) >= 1000)).toBe(true);
    expect(r.items).toHaveLength(2);
  });
  it("an unknown field or an SQL fragment gives 400 and a hint with the usable names", async () => {
    await expect(listEntryRecords(admin(), "news", { filter: { "title') OR 1=1--": "x" } }))
      .rejects.toMatchObject({ code: "bad_request", hint: expect.stringContaining("title") });
    await expect(listEntryRecords(admin(), "news", { sort: "-nope" })).rejects.toMatchObject({ code: "bad_request" });
  });
  it("limit is capped at the plan's list max: 100 without a plan setting, 1000 on Paid", async () => {
    expect((await listEntryRecords(admin(), "news", { limit: 5000 })).limit).toBe(100);
    expect((await listEntryRecords(createCtx(paidEnv(), "https://cms.test", "admin"), "news", { limit: 5000 })).limit).toBe(1000);
    expect((await listEntryRecords(admin(), "news", { limit: 0 })).limit).toBe(1);
    expect((await listEntryRecords(admin(), "news", {})).limit).toBe(10);
  });
  it("public and a read key see only published entries; asking for drafts is refused", async () => {
    expect((await listEntryRecords(pub(), "news", { status: "published" })).items).toHaveLength(2);
    expect((await listEntryRecords(reader(), "news", {})).items).toHaveLength(2);
    await expect(listEntryRecords(pub(), "news", { status: "all" })).rejects.toMatchObject({ code: "unauthorized" });
    await expect(listEntryRecords(reader(), "news", { status: "draft" })).rejects.toMatchObject({ code: "forbidden" });
  });
  it("admin can filter by status; the default is published", async () => {
    expect((await listEntryRecords(admin(), "news", {})).items).toHaveLength(2);
    expect(titles(await listEntryRecords(admin(), "news", { status: "draft" }))).toEqual(["Cherry"]);
    expect((await listEntryRecords(admin(), "news", { status: "all" })).items).toHaveLength(3);
  });
  it("trashed entries are always excluded", async () => {
    await env.DB.prepare("UPDATE entries SET deleted_at = ? WHERE id = ?").bind("now", ids[2]).run();
    expect((await listEntryRecords(admin(), "news", { status: "all" })).items).toHaveLength(2);
  });
  it("a private collection gives not_found for public, and read can read it", async () => {
    await createCollection(admin(), { name: "secret", public: false, fields: [{ name: "title", type: "text" }] });
    const e = await createEntry(admin(), "secret", { data: { title: "s" }, status: "published" });
    await expect(listEntryRecords(pub(), "secret", {})).rejects.toMatchObject({ code: "not_found" });
    await expect(listEntryRecords(admin(), "nope", {})).rejects.toMatchObject({ code: "not_found" });
    expect((await listEntryRecords(reader(), "secret", {})).items[0].id).toBe(e.id);
  });
  it("offset and total", async () => {
    const r = await listEntryRecords(admin(), "news", { status: "all", sort: "title", limit: 1, offset: 1, total: true });
    expect(titles(r)).toEqual(["Banana 100%"]);
    expect(r).toMatchObject({ total: 3, limit: 1, offset: 1, hasMore: true });
  });
  it("sort with multiple keys, and null comes last", async () => {
    expect(titles(await listEntryRecords(admin(), "news", { status: "all", sort: "-price" }))).toEqual(["Cherry", "Banana 100%", "Apple"]);
    expect(titles(await listEntryRecords(admin(), "news", { status: "all", sort: "-when" }))).toEqual(["Banana 100%", "Apple", "Cherry"]);
    expect(titles(await listEntryRecords(admin(), "news", { status: "all", sort: "when" }))).toEqual(["Apple", "Banana 100%", "Cherry"]);
    expect(titles(await listEntryRecords(admin(), "news", { status: "all", sort: "category,-title" }))).toEqual(["Banana 100%", "Cherry", "Apple"]);
    expect(titles(await listEntryRecords(admin(), "news", { status: "all", sort: "-publishedAt,title" }))[2]).toBe("Cherry");
  });
  it("filter and sort by built-in fields (slug, createdAt)", async () => {
    expect(titles(await listEntryRecords(admin(), "news", { status: "all", filter: { slug: "b" } }))).toEqual(["Banana 100%"]);
    expect(titles(await listEntryRecords(admin(), "news", { status: "all", filter: { slug: { in: "a,c" } }, sort: "-slug" }))).toEqual(["Cherry", "Apple"]);
    const future = await listEntryRecords(admin(), "news", { status: "all", filter: { createdAt: { gt: "2999-01-01" } } });
    expect(future.items).toHaveLength(0);
  });
  it("type conversion for eq / ne / in / lt", async () => {
    const run = (filter: Record<string, string | Record<string, string>>) =>
      listEntryRecords(admin(), "news", { status: "all", sort: "title", filter }).then(titles);
    expect(await run({ price: "1000" })).toEqual(["Banana 100%"]);
    expect(await run({ price: { lt: "1000" } })).toEqual(["Apple"]);
    expect(await run({ price: { in: "500,2000" } })).toEqual(["Apple", "Cherry"]);
    expect(await run({ featured: "true" })).toEqual(["Apple"]);
    expect(await run({ featured: "false" })).toEqual(["Banana 100%"]);
    expect(await run({ featured: { ne: "true" } })).toEqual(["Banana 100%", "Cherry"]); // ne keeps nulls
    expect(await run({ category: { ne: "info" } })).toEqual(["Banana 100%"]);
    expect(await run({ when: { gte: "2026-01-15" } })).toEqual(["Banana 100%"]);
    expect(await run({ category: "info", price: { gt: "500" } })).toEqual(["Cherry"]);
  });
  it("contains: text uses LIKE (% is treated as a character), multi-select matches an element", async () => {
    const run = (filter: Record<string, string | Record<string, string>>) =>
      listEntryRecords(admin(), "news", { status: "all", sort: "title", filter }).then(titles);
    expect(await run({ title: { contains: "an" } })).toEqual(["Banana 100%"]);
    expect(await run({ title: { contains: "%" } })).toEqual(["Banana 100%"]);
    expect(await run({ title: { contains: "_" } })).toEqual([]);
    expect(await run({ tags: { contains: "a" } })).toEqual(["Apple"]);
    expect(await run({ tags: { contains: "c" } })).toEqual(["Banana 100%"]);
  });
  it("a value or operator that does not fit the type, and list/json fields, give 400", async () => {
    const bad = (filter: Record<string, string | Record<string, string>>) =>
      expect(listEntryRecords(admin(), "news", { filter })).rejects.toMatchObject({ code: "bad_request" });
    await bad({ price: "abc" });
    await bad({ featured: "yes" });
    await bad({ when: "not a date" });
    await bad({ price: { contains: "1" } });
    await bad({ featured: { gt: "1" } });
    await bad({ tags: "a" });
    await bad({ title: { regex: "x" } });
    await bad({ items: "x" });
    await bad({ extra: "x" });
    await expect(listEntryRecords(admin(), "news", { sort: "tags" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(listEntryRecords(admin(), "news", { sort: "items" })).rejects.toMatchObject({ code: "bad_request" });
  });
  it("values are not interpreted as SQL", async () => {
    const r = await listEntryRecords(admin(), "news", { status: "all", filter: { title: "x' OR '1'='1" } });
    expect(r.items).toHaveLength(0);
    const r2 = await listEntryRecords(admin(), "news", { status: "all", filter: { title: { in: "a') OR 1=1 --,b" } } });
    expect(r2.items).toHaveLength(0);
  });
  it("an in over the bind limit gives 400", async () => {
    const many = Array.from({ length: 51 }, (_, i) => i).join(",");
    await expect(listEntryRecords(admin(), "news", { filter: { price: { in: many } } })).rejects.toMatchObject({ code: "bad_request" });
  });
  it("an unpublished draft disappears from the public list", async () => {
    await unpublishEntry(admin(), "news", ids[0]);
    expect((await listEntryRecords(pub(), "news", {})).items).toHaveLength(1);
  });
});

describe("member keys see their own drafts", () => {
  it("a member lists its own drafts with status=draft and status=all; a read key is refused both", async () => {
    await createEntry(admin(), "news", { data: { title: "Durian" } }); // not the member's: it does not see it
    expect(titles(await listEntryRecords(member(), "news", q("status=draft")))).toEqual(["Cherry"]);
    const all = await listEntryRecords(member(), "news", q("status=all"));
    expect(all.items).toHaveLength(3);
    expect(all.items.map(e => e.id).sort()).toEqual([...ids].sort());
    for (const status of ["draft", "all"]) {
      await expect(listEntryRecords(reader(), "news", q(`status=${status}`)), status).rejects.toMatchObject({ code: "forbidden" });
    }
    expect((await listEntryRecords(reader(), "news", q("status=published"))).items).toHaveLength(2);
  });

  it("a member reads its own draft by id; a read key gets not_found", async () => {
    expect(await getEntryRecord(member(), "news", ids[2])).toMatchObject({ id: ids[2], status: "draft" });
    await expect(getEntryRecord(reader(), "news", ids[2])).rejects.toMatchObject({ code: "not_found" });
  });

});

describe("status=pending", () => {
  it("parses, and returns only review-requested drafts for admin and member", async () => {
    expect(q("status=pending").status).toBe("pending");
    expect(titles(await listEntryRecords(admin(), "news", q("status=pending")))).toEqual([]);
    await requestReview(admin(), "news", ids[2]);
    const draft2 = await createEntry(admin(), "news", { data: { title: "Durian" } });
    for (const ctx of [admin(), member()]) {
      const r = await listEntryRecords(ctx, "news", q("status=pending"));
      expect(titles(r)).toEqual(["Cherry"]);
      expect(r.items).toHaveLength(1);
      expect(r.items[0].reviewRequested).toBe(true);
    }
    expect(draft2.reviewRequested).toBe(false);
  });

  it("a published entry never shows up as pending, even after publishing a flagged draft", async () => {
    await requestReview(admin(), "news", ids[2]);
    await publishEntry(admin(), "news", ids[2]);
    expect((await listEntryRecords(admin(), "news", q("status=pending"))).items).toHaveLength(0);
  });

  it("a read key and the public are refused, like status=draft", async () => {
    await requestReview(admin(), "news", ids[2]);
    await expect(listEntryRecords(reader(), "news", q("status=pending"))).rejects.toMatchObject({ code: "forbidden" });
    await expect(listEntryRecords(pub(), "news", q("status=pending"))).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("the invalid-status hint mentions pending", () => {
    expect(() => q("status=weird")).toThrowError(expect.objectContaining({ hint: expect.stringContaining("pending") }));
  });
});

describe("listParamsFrom", () => {
  // Today's list_entries conversion: build the HTTP query string, then parse it.
  type Args = Parameters<typeof listParamsFrom>[0];
  function viaQueryString(args: Args) {
    const qs = new URLSearchParams();
    if (args.limit !== undefined) qs.set("limit", String(args.limit));
    if (args.offset !== undefined) qs.set("offset", String(args.offset));
    if (args.sort !== undefined) qs.set("sort", args.sort);
    if (args.fields) qs.set("fields", args.fields.join(","));
    if (args.expand) qs.set("expand", args.expand.join(","));
    if (args.status !== undefined) qs.set("status", args.status);
    if (args.total !== undefined) qs.set("total", String(args.total));
    for (const [field, cond] of Object.entries(args.filter ?? {})) {
      if (typeof cond === "string") qs.set(`filter[${field}]`, cond);
      else for (const [op, v] of Object.entries(cond)) qs.set(`filter[${field}][${op}]`, v);
    }
    return parseListParams(qs);
  }

  const inputs: Args[] = [
    {},
    { limit: 5, offset: 2, sort: "-title" },
    { fields: ["title", " body ", ""] },
    { expand: ["a,b"] },
    { status: "pending" },
    { total: true },
    { total: false, limit: 3 },
    { filter: { title: "x", price: { gte: "1", lt: "9" } } },
    { filter: { title: {} } },
  ];
  it.each(inputs.map((a) => [JSON.stringify(a), a] as const))("equals parseListParams of the query string: %s", (_label, args) => {
    expect(listParamsFrom(args)).toEqual(viaQueryString(args));
  });

  it.each([
    ["a]", { "a]": "x" }, "filter[a]]"],
    ["an empty field name", { "": "x" }, "filter[]"],
    ["an empty operator name", { title: { "": "1" } }, "filter[title][]"],
    ["an operator name with ]", { title: { "g]": "1" } }, "filter[title][g]]"],
    ["a bad field name with operators", { "a]": { gt: "1" } }, "filter[a]][gt]"],
  ] as const)("rejects a malformed filter key like parseListParams: %s", (_label, filter, key) => {
    const args: Args = { filter: filter as Args["filter"] };
    const expected = (() => { try { parseListParams(new URLSearchParams([[key, "x"]])); } catch (e) { return e; } })();
    expect(expected).toMatchObject({ code: "bad_request", message: `Invalid filter format: "${key}"` });
    expect(() => listParamsFrom(args)).toThrow(expected as Error);
    expect(() => listParamsFrom(args)).toThrowError(expect.objectContaining({
      code: "bad_request", message: (expected as Error).message, hint: "Use filter[field]=value or filter[field][operator]=value.",
    }));
  });
});

describe("visibleWhere", () => {
  const c = { id: "c_vis000000001" } as Collection;
  it("answers the status it applied: what staff asked for, published for everyone else", () => {
    const now = "2026-12-16T00:00:00.000Z";
    expect(visibleWhere(c, { role: "admin", userId: null }, "draft", now).status).toBe("draft");
    expect(visibleWhere(c, { role: "contributor", userId: null }, "pending", now).status).toBe("pending");
    expect(visibleWhere(c, { role: "public", userId: null }, "draft", now).status).toBe("published");
    expect(visibleWhere(c, { role: "reader", userId: null }, "all", now).status).toBe("published");
  });
});

describe("ORDER BY", () => {
  const titled: Collection = {
    id: "c_order0000001", name: "t", label: null, description: null, kind: "list", public: true, restricted: false, href: null,
    fields: [{ name: "title", type: "text" }], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const NOW = "2026-12-16T00:00:00.000Z";
  const T = "json_extract(data, '$.title')";
  const orderBy = (role: "public" | "admin", sort?: string) => {
    const sql = buildListQuery(titled, { sort }, { role, userId: null }, NOW, 100).sql;
    return sql.slice(sql.indexOf("ORDER BY ") + 9, sql.indexOf(" LIMIT "));
  };

  it("wraps only keys whose NULLs would move", () => {
    expect(orderBy("public")).toBe("published_at DESC, created_at DESC, id ASC");
    expect(orderBy("public", "publishedAt")).toBe("published_at ASC, id ASC");
    expect(orderBy("admin", "publishedAt")).toBe("published_at IS NULL, published_at ASC, id ASC");
    expect(orderBy("admin", "-publishedAt")).toBe("published_at DESC, id ASC");
    expect(orderBy("admin", "slug")).toBe("slug IS NULL, slug ASC, id ASC");
    expect(orderBy("admin", "-slug")).toBe("slug DESC, id ASC");
    expect(orderBy("admin", "-title")).toBe(`${T} IS NULL, ${T} DESC, id ASC`);
    expect(orderBy("admin", "title")).toBe(`${T} IS NULL, ${T} ASC, id ASC`);
    expect(orderBy("admin", "createdAt")).toBe("created_at ASC, id ASC");
    expect(orderBy("admin", "unpublishAt")).toBe("unpublish_at IS NULL, unpublish_at ASC, id ASC");
  });

  it("a draft or pending list in the default order starts with a unary + (the planner would walk every live entry)", () => {
    const plain = "published_at DESC, created_at DESC, id ASC";
    const order = (role: "public" | "admin", status: "published" | "draft" | "pending" | "all", sort?: string) => {
      const sql = buildListQuery(titled, { status, sort }, { role, userId: null }, NOW, 100).sql;
      return sql.slice(sql.indexOf("ORDER BY ") + 9, sql.indexOf(" LIMIT "));
    };
    expect(order("admin", "draft")).toBe(`+${plain}`);
    expect(order("admin", "pending")).toBe(`+${plain}`);
    expect(order("admin", "all")).toBe(plain);
    expect(order("admin", "published")).toBe(plain);
    // The public always sees published entries, whatever it asks for.
    expect(order("public", "draft")).toBe(plain);
    // An explicit sort is untouched.
    expect(order("admin", "draft", "-publishedAt")).toBe("published_at DESC, id ASC");
    // A sort that names no key falls back to the default order, and so gets the + too.
    expect(order("admin", "draft", ",")).toBe(`+${plain}`);
    expect(order("admin", "pending", " ")).toBe(`+${plain}`);
    expect(order("admin", "all", ",")).toBe(plain);
  });
});

describe("limit up to the plan's list max", () => {
  const c: Collection = {
    id: "c_limit0000001", name: "t", label: null, description: null, kind: "list", public: true, restricted: false, href: null,
    fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }, { name: "ref", type: "reference", collection: "t" }],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const NOW = "2026-12-16T00:00:00.000Z";
  it("the max is kept, with and without fields, expand or html; more is lowered, less than 1 raised", () => {
    for (const extra of [{}, { fields: ["title"] }, { expand: ["ref"] }, { html: true }]) {
      const q = buildListQuery(c, { limit: 1000, ...extra }, { role: "public", userId: null }, NOW, 1000);
      expect(q.limit).toBe(1000);
      expect(q.sql).toContain("LIMIT 1001 OFFSET 0");
      for (const gone of ["cost", "CASE WHEN", "ROW_NUMBER"]) expect(q.sql).not.toContain(gone);
      const free = buildListQuery(c, { limit: 1000, ...extra }, { role: "public", userId: null }, NOW, 100);
      expect(free.limit).toBe(100);
      expect(free.sql).toContain("LIMIT 101 OFFSET 0");
    }
    expect(buildListQuery(c, { limit: 5000 }, { role: "public", userId: null }, NOW, 1000).limit).toBe(1000);
    expect(buildListQuery(c, { limit: 0 }, { role: "public", userId: null }, NOW, 1000).limit).toBe(1);
    expect(buildListQuery(c, {}, { role: "public", userId: null }, NOW, 100).limit).toBe(10);
    expect(buildListQuery(c, { limit: 1000 }, { role: "public", userId: null }, NOW, 1000).sql).toMatch(/^SELECT id, .*, data AS fdata FROM entries WHERE .* LIMIT 1001 OFFSET 0$/);
  });
});

describe("indexOrder", () => {
  const NOW = "2026-12-16T00:00:00.000Z";
  const fields: FieldDef[] = [
    { name: "category", type: "select", options: ["info", "event"] },
    { name: "recommended", type: "boolean" },
    { name: "code", type: "text" },
    { name: "tags", type: "select", options: ["a", "b"], multiple: true },
  ];
  const coll = { fields } as Collection;
  const listOrder = (sort: string) => {
    const sql = buildListQuery(coll, { sort }, { role: "public", userId: null }, NOW, 100).sql;
    return sql.slice(sql.indexOf("ORDER BY ") + 9, sql.indexOf(" LIMIT "));
  };

  it("true is the default order of a public list", () => {
    const o = indexOrder(fields, true);
    expect(o.sql).toBe(DEFAULT_ORDER_SQL);
    expect(o.keys).toEqual([{ name: "publishedAt", desc: true }, { name: "createdAt", desc: true }]);
  });

  it("sql is the ORDER BY the list query builds", () => {
    expect(indexOrder(fields, "-recommended,-publishedAt").sql).toBe(listOrder("-recommended,-publishedAt"));
    expect(indexOrder(fields, "-recommended,-publishedAt").sql).toBe(
      "json_extract(data, '$.recommended') IS NULL, json_extract(data, '$.recommended') DESC, published_at DESC, id ASC");
    expect(indexOrder(fields, "code").sql).toBe(listOrder("code"));
    expect(indexOrder(fields, " -recommended , slug ").sql).toBe(listOrder(" -recommended , slug "));
    expect(indexOrder(fields, " -recommended , slug ").sql).toContain("slug IS NULL, slug ASC");
    expect(indexOrder(fields, " -recommended , slug ").keys).toEqual([{ name: "recommended", desc: true }, { name: "slug", desc: false }]);
  });

  it("refuses a key the list query refuses", () => {
    expect(() => indexOrder(fields, "nope")).toThrow('Field cannot be used in sort: "nope"');
    expect(() => indexOrder(fields, "tags")).toThrow("a multiple field");
  });
});

describe("indexableField", () => {
  it("accepts the kinds that filter by equality", () => {
    const ok: FieldDef[] = [
      { name: "a", type: "text" }, { name: "a", type: "number" }, { name: "a", type: "boolean" }, { name: "a", type: "datetime" },
      { name: "a", type: "select", options: ["x"] }, { name: "a", type: "image" }, { name: "a", type: "file" },
      { name: "a", type: "reference", collection: "c" } as FieldDef,
    ];
    for (const f of ok) expect(indexableField(f), f.type).toBe(true);
    expect(indexableField({ name: "a", type: "select", options: ["x"], multiple: true })).toBe(false);
    expect(indexableField({ name: "a", type: "list", fields: [] } as FieldDef)).toBe(false);
    expect(indexableField({ name: "a", type: "json" })).toBe(false);
  });
});

describe("an eq filter on an indexed field pins its index", () => {
  const NOW = "2026-12-16T00:00:00.000Z";
  const collection = (fields: FieldDef[]): Collection => ({
    id: "c_pin000000001", name: "p", label: null, description: null, kind: "list", public: true, restricted: false, href: null,
    fields, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const indexed = collection([
    { name: "group", type: "text", index: true }, { name: "sku", type: "text", unique: true },
    { name: "title", type: "text" }, { name: "n", type: "number" },
  ]);
  // The same fields with no index or unique: the SQL of today.
  const plain = collection([
    { name: "group", type: "text" }, { name: "sku", type: "text" }, { name: "title", type: "text" }, { name: "n", type: "number" },
  ]);
  const sql = (c: Collection, params: ListParams, role: "public" | "admin" = "public") => {
    const q = buildListQuery(c, params, { role, userId: null }, NOW, 100);
    return { sql: q.sql, countSql: q.countSql, binds: q.binds };
  };
  const PUBLIC = "WHERE collection_id = ? AND +deleted_at IS NULL AND +status = ? AND published_at <= ? AND (unpublish_at IS NULL OR unpublish_at > ?) AND ";

  it("an eq filter on a field with index or unique writes the visibility terms with a unary +", () => {
    const filters: NonNullable<ListParams["filter"]>[] = [{ group: "g" }, { group: { eq: "g" } }, { sku: "S" }];
    for (const filter of filters) {
      const name = Object.keys(filter)[0]!;
      const q = sql(indexed, { filter });
      expect(q.sql, name).toContain(`FROM entries ${PUBLIC}json_extract(data, '$.${name}') = ? ORDER BY`);
      expect(q.countSql, name).toContain(PUBLIC);
      expect(q.binds).toEqual(sql(plain, { filter }).binds);
      expect(sql(indexed, { filter, status: "all" }, "admin").sql, name)
        .toContain(`WHERE collection_id = ? AND +deleted_at IS NULL AND json_extract(data, '$.${name}') = ?`);
    }
    // A unique field pins for drafts too: its value is rare.
    expect(sql(indexed, { filter: { sku: "S" }, status: "pending" }, "admin").sql)
      .toContain("WHERE collection_id = ? AND +deleted_at IS NULL AND +status = 'draft' AND review_requested_at IS NOT NULL AND ");
    expect(sql(indexed, { filter: { sku: "S" }, status: "draft" }, "admin").sql)
      .toContain("WHERE collection_id = ? AND +deleted_at IS NULL AND +status = ? AND ");
    // An indexed eq next to other conditions pins too.
    expect(sql(indexed, { filter: { group: "g", title: "t" } }).sql).toContain(PUBLIC);
  });

  it("a draft or pending list, or an empty unique value, keeps the SQL of a collection without indexes", () => {
    for (const status of ["draft", "pending"] as const) {
      for (const filter of [{ group: "g" }, { group: { eq: "g" } }]) {
        expect(sql(indexed, { filter, status }, "admin"), status).toEqual(sql(plain, { filter, status }, "admin"));
      }
    }
    for (const filter of [{ sku: "" }, { sku: { eq: "" } }]) expect(sql(indexed, { filter })).toEqual(sql(plain, { filter }));
  });

  // category's index serves one order only; the built-in indexes keep serving every other order.
  const catalog = (index: FieldDef["index"]) => collection([
    { name: "category", type: "select", options: ["c1", "c2"], index }, { name: "recommended", type: "boolean" },
    { name: "flag", type: "text", index: true }, { name: "title", type: "text" },
  ]);
  const ranked = catalog({ sort: "-recommended,-publishedAt" });
  const unindexed = collection([
    { name: "category", type: "select", options: ["c1", "c2"] }, { name: "recommended", type: "boolean" },
    { name: "flag", type: "text" }, { name: "title", type: "text" },
  ]);

  it("an index field pins only when its index serves the list's order", () => {
    const same: [ListParams, "public" | "admin"][] = [
      [{ filter: { category: "c1" } }, "public"], [{ filter: { category: "c1" }, sort: "-publishedAt" }, "public"],
      [{ filter: { category: "c1" }, status: "all" }, "admin"], [{ filter: { flag: "f" }, sort: "-publishedAt" }, "public"],
    ];
    for (const [params, role] of same) {
      expect(sql(ranked, params, role), JSON.stringify(params)).toEqual(sql(unindexed, params, role));
    }
    expect(sql(ranked, { filter: { category: "c1" }, sort: "-recommended,-publishedAt" }).sql).toContain(PUBLIC);
    expect(sql(ranked, { filter: { flag: "f" } }).sql).toContain(PUBLIC);
  });

  it("a list sorted first by a field value pins: it reads every match anyway", () => {
    expect(sql(ranked, { filter: { category: "c1" }, sort: "title" }).sql).toContain(PUBLIC);
    expect(sql(ranked, { filter: { flag: "f" }, sort: "-title" }).sql).toContain(PUBLIC);
    expect(sql(ranked, { filter: { flag: "f" }, sort: "title,-publishedAt" }).sql).toContain(PUBLIC);
  });

  it("a list sorted first by a built-in key keeps the order index, a field value later in the sort or not", () => {
    for (const sort of ["-publishedAt,title", "createdAt,-recommended"]) {
      for (const filter of [{ category: "c1" }, { flag: "f" }] as NonNullable<ListParams["filter"]>[]) {
        expect(sql(ranked, { filter, sort }), sort).toEqual(sql(unindexed, { filter, sort }));
      }
    }
  });

  it("a stale index sort does not pin and does not throw", () => {
    const stale = catalog({ sort: "-gone" });
    for (const params of [{ filter: { category: "c1" } }, { filter: { category: "c1" }, sort: "title" }] as ListParams[]) {
      expect(sql(stale, params), JSON.stringify(params)).toEqual(sql(unindexed, params));
    }
  });

  it("every other list keeps the SQL of a collection without indexes", () => {
    const lists: ListParams[] = [
      {}, { filter: { title: "t" } }, { filter: { group: { ne: "g" } } }, { filter: { group: { in: "a,b" } } },
      { filter: { n: { gt: "1" } } }, { sort: "-title" }, { sort: "group" }, { filter: { sku: { contains: "S" } } },
    ];
    for (const params of lists) {
      for (const [role, status] of [["public", undefined], ["admin", "all"], ["admin", "draft"], ["admin", "pending"]] as const) {
        const q = sql(indexed, { ...params, status }, role);
        expect(q, JSON.stringify({ params, role, status })).toEqual(sql(plain, { ...params, status }, role));
        expect(q.sql).not.toContain("+deleted_at");
      }
    }
  });

  it("a field that a built-in key shadows does not pin: the filter reads the entry's own column", () => {
    const shadowed = collection([{ name: "slug", type: "text", unique: true }, { name: "title", type: "text" }]);
    expect(sql(shadowed, { filter: { slug: "a" } }).sql).not.toContain("+deleted_at");
    expect(sql(shadowed, { filter: { slug: "a" } }).sql).toContain("slug = ?");
  });

  it("index: false and unique: false do not pin", () => {
    const off = collection([{ name: "group", type: "text", index: false }, { name: "sku", type: "text", unique: false }]);
    const filters: NonNullable<ListParams["filter"]>[] = [{ group: "g" }, { sku: "S" }];
    for (const filter of filters) expect(sql(off, { filter }).sql).not.toContain("+deleted_at");
  });
});

describe("listWhere", () => {
  const NOW = "2026-12-16T00:00:00.000Z";
  const CID = "c_where0000001";
  const c: Collection = {
    id: CID, name: "w", label: null, description: null, kind: "list", public: true, restricted: false, href: null,
    fields: [{ name: "group", type: "text", index: true }, { name: "code", type: "text" }],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("pins the visibility terms for an = on an indexed field, with no order", () => {
    expect(listWhere(c, { filter: { group: "g7" } }, { role: "public", userId: null }, NOW)).toEqual({
      whereSql: "collection_id = ? AND +deleted_at IS NULL AND +status = ? AND published_at <= ? AND (unpublish_at IS NULL OR unpublish_at > ?) AND json_extract(data, '$.group') = ?",
      binds: [CID, "published", NOW, NOW, "g7"], status: "published",
    });
    expect(listWhere(c, { filter: { code: "k" } }, { role: "public", userId: null }, NOW).whereSql).not.toContain("+");
    expect(listWhere(c, { status: "draft", filter: { group: "g7" } }, { role: "admin", userId: null }, NOW)).toEqual({
      whereSql: "collection_id = ? AND deleted_at IS NULL AND status = ? AND json_extract(data, '$.group') = ?",
      binds: [CID, "draft", "g7"], status: "draft",
    });
    expect(listWhere(c, { status: "all" }, { role: "public", userId: null }, NOW).status).toBe("published");
    expect(() => listWhere(c, { filter: { nope: "x" } }, { role: "public", userId: null }, NOW)).toThrow('Field cannot be used in filter: "nope"');
  });
});

describe("multiple reference, image and file fields filter like a multi-select", () => {
  beforeEach(async () => {
    await createCollection(admin(), { name: "tag", kind: "list", fields: [{ name: "title", type: "text", required: true }] });
    await createCollection(admin(), { name: "post", kind: "list", fields: [
      { name: "title", type: "text", required: true },
      { name: "tags", type: "reference", collection: "tag", multiple: true },
    ] });
  });

  it("contains matches an entry that holds the id among its references", async () => {
    const red = await createEntry(admin(), "tag", { slug: "red", data: { title: "Red" } });
    const blue = await createEntry(admin(), "tag", { slug: "blue", data: { title: "Blue" } });
    await createEntry(admin(), "post", { data: { title: "Both", tags: [red.id, blue.id] } });
    await createEntry(admin(), "post", { data: { title: "Blue only", tags: [blue.id] } });
    await createEntry(admin(), "post", { data: { title: "None", tags: [] } });
    await createEntry(admin(), "post", { data: { title: "Unset" } });
    const run = (filter: Record<string, string | Record<string, string>>) =>
      listEntryRecords(admin(), "post", { status: "all", sort: "title", filter }).then(titles);
    expect(await run({ tags: { contains: red.id } })).toEqual(["Both"]);
    expect(await run({ tags: { contains: blue.id } })).toEqual(["Blue only", "Both"]);
    expect(await run({ tags: { contains: "t_nope" } })).toEqual([]);
  });

  it("eq, ne, in and sort are refused, naming contains, as for a multi-select (eq used to answer [] silently)", async () => {
    for (const op of ["eq", "ne", "in"]) {
      await expect(listEntryRecords(admin(), "post", { filter: { tags: { [op]: "e_x" } } }))
        .rejects.toMatchObject({ code: "bad_request", hint: expect.stringContaining("contains") });
    }
    await expect(listEntryRecords(admin(), "post", { filter: { tags: "e_x" } })).rejects.toMatchObject({ code: "bad_request" });
    const sorted = await listEntryRecords(admin(), "post", { sort: "tags" }).catch((e) => e);
    expect(sorted).toMatchObject({ code: "bad_request", hint: expect.stringContaining('remove "tags" from sort') });
    expect(sorted.hint).toMatch(/sort by: title, /);
    expect(sorted.hint).not.toMatch(/sort by:.*\btags\b/);
  });

  it("multiple image and file fields take contains too; single ones keep eq", () => {
    const NOW = "2026-12-18T00:00:00.000Z";
    const coll = { fields: [
      { name: "photos", type: "image", multiple: true },
      { name: "docs", type: "file", multiple: true },
      { name: "cover", type: "image" },
    ] } as Collection;
    const sql = (filter: ListParams["filter"]) => buildListQuery(coll, { filter }, { role: "public", userId: null }, NOW, 10).sql;
    expect(sql({ photos: { contains: "m_a" } })).toContain("json_each(entries.data, '$.photos')");
    expect(sql({ docs: { contains: "m_a" } })).toContain("json_each(entries.data, '$.docs')");
    expect(sql({ cover: "m_a" })).toContain("json_extract(data, '$.cover') = ?");
    expect(() => sql({ photos: "m_a" })).toThrow('Operator "eq" cannot be used with "photos"');
  });

  it("a multiple reference, image or file field cannot carry an index", () => {
    expect(indexableField({ name: "a", type: "reference", collection: "c", multiple: true } as FieldDef)).toBe(false);
    expect(indexableField({ name: "a", type: "image", multiple: true })).toBe(false);
    expect(indexableField({ name: "a", type: "file", multiple: true })).toBe(false);
  });
});

describe("now in a date filter", () => {
  const NOW = "2026-12-18T09:00:00.000Z";
  const coll = { id: "c_now000000001", fields: [{ name: "when", type: "datetime" }, { name: "label", type: "text" }] } as Collection;

  it("stands for the time of the request, for a date field and the built-in dates", () => {
    const q = buildListQuery(coll, { filter: { when: { gte: "now" }, publishedAt: { lt: "now" }, unpublishAt: { gt: "now" } } }, { role: "public", userId: null }, NOW, 10);
    expect(q.binds.slice(-3)).toEqual([NOW, NOW, NOW]);
  });

  it("is a plain string on a field that is not a date", () => {
    const q = buildListQuery(coll, { filter: { label: "now" } }, { role: "public", userId: null }, NOW, 10);
    expect(q.binds.at(-1)).toBe("now");
  });

  it("upcoming and past events, on real rows", async () => {
    await createEntry(admin(), "news", { slug: "d", data: { title: "Durian", when: "2099-01-01T00:00:00Z" } });
    const run = (filter: Record<string, Record<string, string>>) =>
      listEntryRecords(admin(), "news", { status: "all", sort: "title", filter }).then(titles);
    expect(await run({ when: { gte: "now" } })).toEqual(["Durian"]);
    expect(await run({ when: { lt: "now" } })).toEqual(["Apple", "Banana 100%"]);
    await expect(run({ when: { gte: "today" } })).rejects.toMatchObject({ code: "bad_request", hint: expect.stringContaining("now") });
  });
});
