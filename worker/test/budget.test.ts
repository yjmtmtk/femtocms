import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ENTRY_COST, EXPAND_COST, HTML_WEIGHT, PAGE_BUDGET } from "../src/core/budget";
import { bootstrapSql } from "../src/core/key-format";

// A list page holds the longest run of rows whose cost (a fixed weight per entry, the bytes of the data it returns, Markdown
// weighted with html=1, references weighted with expand) fits the budget. Expectations come from the exported constants.
const K = "fcms_" + "b".repeat(32);
const NOW = "2026-12-01T00:00:00.000Z";
const ORIGIN = "https://cms.test";

const api = (method: string, path: string, body?: unknown, key: string | null = K) =>
  SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();

const posts = {
  name: "posts",
  fields: [
    { name: "title", type: "text" }, { name: "blob", type: "text" }, { name: "body", type: "markdown" },
    { name: "refs", type: "reference", collection: "tags", multiple: true },
  ],
};

async function collectionId(name: string): Promise<string> {
  return (await env.DB.prepare("SELECT id FROM collections WHERE name = ?").bind(name).first<{ id: string }>())!.id;
}

/**
 * `count` published posts, newest first by index: post i has a `blob` (text) or `body` (Markdown) of `size` characters,
 * published at NOW minus i minutes. Inserted by one statement.
 */
async function seed(count: number, size: number, opts: { field?: "blob" | "body"; refs?: string[]; from?: number } = {}) {
  const cid = await collectionId("posts");
  const field = opts.field ?? "blob";
  const from = opts.from ?? 0;
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at)
     SELECT printf('e_%012d', i), ?, printf('p%d', i), 'published',
            json_object('title', printf('T%d', i), '${field}', substr(replace(hex(zeroblob(?)), '0', 'x'), 1, ?), 'refs', json(?)),
            ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', ?, printf('-%d minutes', i)) FROM n`,
  ).bind(from, from + count - 1, cid, size, size, JSON.stringify(opts.refs ?? []), NOW, NOW, NOW).run();
}

/** The byte lengths of the stored data of the public list, in the default order. */
async function rowBytes(): Promise<number[]> {
  const { results } = await env.DB.prepare(
    "SELECT length(CAST(data AS BLOB)) AS b FROM entries WHERE status = 'published' AND collection_id = (SELECT id FROM collections WHERE name = 'posts') " +
      "ORDER BY published_at DESC, created_at DESC, id ASC",
  ).all<{ b: number }>();
  return results.map((r) => r.b);
}

/** The largest n whose first n costs add up to the budget or less (at least 1). */
function fits(costs: number[]): number {
  let run = 0;
  let n = 0;
  for (const c of costs) {
    if (run + c > PAGE_BUDGET) break;
    run += c;
    n++;
  }
  return Math.max(1, n);
}

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
  expect((await api("POST", "/api/collections", { name: "tags", fields: [{ name: "name", type: "text" }] })).status).toBe(201);
  expect((await api("POST", "/api/collections", posts)).status).toBe(201);
});

describe("the page budget", () => {
  it("a heavy page returns fewer items", async () => {
    await seed(300, 5_000);
    const page = await json(await api("GET", "/api/posts?limit=1000", undefined, null));
    const expected = fits((await rowBytes()).map((b) => ENTRY_COST + b));
    expect(expected).toBeLessThan(300);
    expect(page.items).toHaveLength(expected);
    expect(page).toMatchObject({ limit: 1000, offset: 0, hasMore: true, nextOffset: expected });
    const next = await json(await api("GET", `/api/posts?limit=1000&offset=${page.nextOffset}`, undefined, null));
    expect(next.items[0].id).toBe(`e_${String(expected).padStart(12, "0")}`);
  });

  it("a page is never empty while hasMore", async () => {
    await seed(1, 1_500_000);
    await seed(5, 10, { from: 1 });
    const page = await json(await api("GET", "/api/posts?limit=1000", undefined, null));
    expect(page.items).toHaveLength(1);
    expect(page).toMatchObject({ hasMore: true, nextOffset: 1 });
    expect(page.items[0].id).toBe("e_000000000000");
    const rest = await json(await api("GET", "/api/posts?limit=1000&offset=1", undefined, null));
    expect(rest.items).toHaveLength(5);
    expect(rest.hasMore).toBe(false);
    expect(rest).not.toHaveProperty("nextOffset");
  });

  it("html and expand make pages shorter", async () => {
    const tagIds: string[] = [];
    for (let i = 0; i < 5; i++) tagIds.push((await json(await api("POST", "/api/tags", { data: { name: `t${i}` }, status: "published" }))).id);
    await seed(300, 1_000, { field: "body", refs: tagIds });
    const plain = (await json(await api("GET", "/api/posts?limit=1000", undefined, null))).items.length;
    const html = (await json(await api("GET", "/api/posts?limit=1000&html=1", undefined, null))).items.length;
    const expanded = (await json(await api("GET", "/api/posts?limit=1000&expand=refs", undefined, null))).items.length;
    const bytes = await rowBytes();
    expect(plain).toBe(Math.min(300, fits(bytes.map((b) => ENTRY_COST + b))));
    expect(html).toBe(fits(bytes.map((b) => ENTRY_COST + b + HTML_WEIGHT * 1_000)));
    expect(expanded).toBe(fits(bytes.map((b) => ENTRY_COST + b + EXPAND_COST * 5)));
    expect(html).toBeLessThan(plain);
    expect(expanded).toBeLessThan(plain);
  });

  it("rows over their share of the budget come by id, in page order, with their data", async () => {
    // Every third post is 3 KB (over its share at limit=1000, about 1 KB), the rest 10 bytes.
    for (let i = 0; i < 60; i++) await seed(1, i % 3 === 0 ? 3_000 : 10, { from: i });
    const page = await json(await api("GET", "/api/posts?limit=1000", undefined, null));
    const plain = await json(await api("GET", "/api/posts?limit=60", undefined, null));
    expect(page.items).toHaveLength(60);
    expect(page.items).toEqual(plain.items);
    expect(page.items.map((e: { data: { blob: string } }) => e.data.blob.length)).toEqual(
      Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? 3_000 : 10)),
    );
  });

  it("a page sorted by a field keeps its order when rows come by id", async () => {
    for (let i = 0; i < 30; i++) await seed(1, i % 2 === 0 ? 3_000 : 10, { from: i });
    const sorted = await json(await api("GET", "/api/posts?limit=1000&sort=title", undefined, null));
    const titles = sorted.items.map((e: { data: { title: string } }) => e.data.title);
    expect(titles).toEqual([...titles].sort());
    expect(titles).toHaveLength(30);
  });

  it("no nextOffset at the end", async () => {
    await seed(30, 10);
    const page = await json(await api("GET", "/api/posts?limit=1000", undefined, null));
    expect(page.items).toHaveLength(30);
    expect(page.hasMore).toBe(false);
    expect(page).not.toHaveProperty("nextOffset");
    const last = await json(await api("GET", "/api/posts?limit=20&offset=20", undefined, null));
    expect(last).toMatchObject({ hasMore: false });
    expect(last).not.toHaveProperty("nextOffset");
    const first = await json(await api("GET", "/api/posts?limit=20", undefined, null));
    expect(first).toMatchObject({ hasMore: true, nextOffset: 20 });
  });

  it("the server's own rendering has no budget", async () => {
    await seed(100, 55_000);
    const html = `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>P</title></head><body><div data-femtocms="posts" data-limit="100" data-fields="title"></div></body></html>`;
    const rendered = await (await api("POST", "/api/render", { html, url: "https://lp.test/" })).text();
    expect(rendered.match(/class="fcms-item"/g)).toHaveLength(100);
    // The API itself would shorten that page.
    expect((await json(await api("GET", "/api/posts?limit=100", undefined, null))).items.length).toBeLessThan(100);
    const feed = await (await SELF.fetch(`${ORIGIN}/feed/posts`)).text();
    expect(feed.match(/<item>/g)).toHaveLength(20);
  });
});
