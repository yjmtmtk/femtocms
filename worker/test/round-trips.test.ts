import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { countingDb } from "./fixtures/count-db";
import { rowsDb } from "./fixtures/rows-db";
import { json, withOwner } from "./fixtures/http";

// Sequential D1 round trips per request, counted on the binding under the guarded one. Only the request path counts:
// the owner key's last_used_at is fresh, so the once-a-minute touch (scheduled with waitUntil) is not due, and the test
// checks that nothing was scheduled.
const K = "fcms_" + "r".repeat(32);
const MEDIA = "m_photo0000001";
const BODY = `Look: ![photo](/media/${MEDIA}/a.png)`;

let counter: ReturnType<typeof countingDb>;
let pending: Promise<unknown>[];
let facet: string;
let product: string;

const exec = () =>
  ({ waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

function send(db: D1Database, method: string, path: string, body?: unknown, key: string | null = K): Promise<Response> {
  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const init = { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
  return Promise.resolve(app.request(`https://cms.test${path}`, init, { ...env, DB: db }, exec()));
}
/** A request whose D1 calls are counted. */
const req = (method: string, path: string, body?: unknown, key: string | null = K) => send(counter.db, method, path, body, key);
const seed = async (method: string, path: string, body?: unknown) => {
  const res = await send(env.DB, method, path, body);
  expect(res.status).toBeLessThan(300);
  return (await res.json()) as { id: string };
};

beforeEach(async () => {
  await withOwner("2026-12-15T00:00:00.000Z", K);
  await env.DB.prepare("UPDATE keys SET last_used_at = ?").bind(new Date().toISOString()).run();
  await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, created_at) VALUES (?, 'a.png', 'image/png', 1, 'now')").bind(MEDIA).run();
  // A restricted collection is present in every count: the key statement reads the restricted names in the same statement.
  await seed("POST", "/api/collections", { name: "hr", public: false, restricted: true, fields: [{ name: "name", type: "text" }] });
  await seed("POST", "/api/collections", { name: "facets", fields: [{ name: "name", type: "text" }] });
  await seed("POST", "/api/collections", {
    name: "products",
    fields: [
      { name: "title", type: "text", required: true }, { name: "sku", type: "text", unique: true },
      { name: "body", type: "markdown" }, { name: "image", type: "image" },
      { name: "category", type: "reference", collection: "facets" },
    ],
  });
  facet = (await seed("POST", "/api/facets", { data: { name: "f" }, status: "published" })).id;
  product = (await seed("POST", "/api/products", {
    data: { title: "A", sku: "S-1", body: BODY, image: MEDIA, category: facet }, status: "published",
  })).id;
  pending = [];
  counter = countingDb(env.DB);
});

describe("D1 round trips per request", () => {
  it("PATCH makes 3 D1 round trips", async () => {
    const res = await req("PATCH", `/api/products/${product}`, { data: { title: "B" } });
    expect(res.status).toBe(200);
    expect(counter.calls).toHaveLength(3);
    expect(pending).toHaveLength(0);
  });

  it("publish makes 3", async () => {
    const res = await req("POST", `/api/products/${product}/publish`);
    expect(res.status).toBe(200);
    expect(counter.calls).toHaveLength(3);
  });

  it("publish with a draft reference (the warning) still makes 3", async () => {
    const draft = (await seed("POST", "/api/facets", { data: { name: "d" } })).id;
    const p = (await seed("POST", "/api/products", { data: { title: "D", sku: "S-3", category: draft } })).id;
    counter.calls.length = 0;
    const res = await req("POST", `/api/products/${p}/publish`);
    expect(res.status).toBe(200);
    expect((await json(res)).warnings).toEqual([
      `data.category points at ${draft}, which the public cannot see (draft), so public pages show nothing for it.`,
    ]);
    expect(counter.calls).toHaveLength(3);
  });

  it("create makes 3", async () => {
    const res = await req("POST", "/api/products", { data: { title: "C", sku: "S-2", body: BODY, image: MEDIA, category: facet } });
    expect(res.status).toBe(201);
    expect(counter.calls).toHaveLength(3);
  });

  it("unpublish makes 2", async () => {
    const res = await req("POST", `/api/products/${product}/unpublish`);
    expect(res.status).toBe(200);
    expect(counter.calls).toHaveLength(2);
  });

  it("GET by id makes 2, with a key and without", async () => {
    expect((await req("GET", `/api/products/${product}`)).status).toBe(200);
    expect(counter.calls).toHaveLength(2);
    counter.calls.length = 0;
    expect((await req("GET", `/api/products/${product}`, undefined, null)).status).toBe(200);
    expect(counter.calls).toHaveLength(2);
  });

  it("a key with a role table authenticates in the same round trips", async () => {
    await seed("POST", "/api/users", { name: "pat", roles: { "*": "reader", products: "editor" } });
    const { key } = (await seed("POST", "/api/users/pat/keys")) as unknown as { key: string };
    await env.DB.prepare("UPDATE keys SET last_used_at = ?").bind(new Date().toISOString()).run();
    counter.calls.length = 0;
    expect((await req("GET", `/api/products/${product}`, undefined, key)).status).toBe(200);
    expect(counter.calls).toHaveLength(2);
    expect(pending).toHaveLength(0);
  });

  it("the authenticated read is still one statement", async () => {
    await seed("POST", "/api/users", { name: "rea", roles: { "*": "reader" } });
    const { key } = (await seed("POST", "/api/users/rea/keys")) as unknown as { key: string };
    await env.DB.prepare("UPDATE keys SET last_used_at = ?").bind(new Date().toISOString()).run();
    const trips = async (k: string | null) => {
      const m = rowsDb(env.DB);
      expect((await send(m.db, "GET", `/api/products/${product}`, undefined, k)).status).toBe(200);
      return m.trips;
    };
    const anonymous = await trips(null), keyed = await trips(key);
    expect(keyed.map((t) => t.length)).toEqual([anonymous[0]!.length + 1, ...anonymous.slice(1).map((t) => t.length)]);
    expect(keyed[0]![0]!.sql).toContain("FROM keys k");
    expect(keyed[0]![0]!.sql).toContain("restricted = 1");
    expect(pending).toHaveLength(0);
  });

  it("a public list makes 3", async () => {
    const res = await req("GET", "/api/products?limit=20", undefined, null);
    expect(res.status).toBe(200);
    expect((await json(res)).items).toHaveLength(1);
    expect(counter.calls).toHaveLength(3);
  });

  it("a list page is one statement (two with total=1, in one batch)", async () => {
    for (const [path, statements] of [["/api/products?limit=1000", 1], ["/api/products?limit=1000&total=1", 2]] as const) {
      const m = rowsDb(env.DB);
      const res = await send(m.db, "GET", path, undefined, null);
      expect(res.status).toBe(200);
      const trip = m.trips.find((t) => t.some((s) => s.sql.includes("FROM entries WHERE collection_id")))!;
      expect(trip.map((s) => s.sql.slice(0, 30)), path).toHaveLength(statements);
      expect(m.trips.flat().filter((s) => s.sql.includes("FROM entries WHERE collection_id"))).toHaveLength(statements);
    }
  });

  it("GET of a single collection makes 2", async () => {
    await seed("POST", "/api/collections", { name: "site", kind: "single", fields: [{ name: "body", type: "markdown" }] });
    await seed("PUT", "/api/site", { data: { body: BODY }, status: "published" });
    counter.calls.length = 0;
    const res = await req("GET", "/api/site?html=1", undefined, null);
    expect(res.status).toBe(200);
    expect((await json(res)).html.body).toContain(`/media/${MEDIA}/a.png?v=`);
    expect(counter.calls).toHaveLength(2);
  });

  it("a write answers what a read then shows", async () => {
    const path = `/api/products/${product}`;
    const patched = await json(await req("PATCH", path, { data: { title: "B" } }));
    expect(patched).toMatchObject({ data: { title: "B", image: { id: MEDIA }, category: facet }, createdBy: "owner" });
    expect(patched).not.toHaveProperty("html");
    expect(patched.data.body).toBe(BODY);
    expect(patched).toEqual(await json(await req("GET", path)));
  });

  it("a media file is served with 1 D1 round trip", async () => {
    await env.MEDIA.put(`media/${MEDIA}`, "png-bytes");
    await env.DB.prepare(
      "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, created_at) VALUES (?, 1, ?, 'a.png', 'image/png', 9, 'now')",
    ).bind(MEDIA, `media/${MEDIA}`).run();
    for (const [path, cache] of [[`/media/${MEDIA}/a.png`, "public, max-age=60"], [`/media/${MEDIA}/a.png?v=1`, "public, max-age=31536000, immutable"]]) {
      counter.calls.length = 0;
      const res = await req("GET", path, undefined, null);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe(cache);
      expect(new TextDecoder().decode(await res.arrayBuffer())).toBe("png-bytes");
      expect(counter.calls).toHaveLength(1);
    }
  });

  it("the feed makes 3", async () => {
    const res = await req("GET", "/feed/products", undefined, null);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`/media/${MEDIA}/a.png?v=`);
    expect(counter.calls).toHaveLength(3);
  });

  it("a batch of 25 (the Workers Free maximum) makes 3 round trips (2 when every item is unchanged; 3 for 1,000 on Workers Paid)", async () => {
    const create = Array.from({ length: 25 }, (_, i) => ({ slug: `b-${i}`, create: true, data: { title: `T${i}`, sku: `B-${i}`, category: facet } }));
    await seed("POST", "/api/products/batch", { items: create });
    counter.calls.length = 0;
    const items = create.map((it, i) => ({ slug: it.slug, data: { sku: `C-${i}`, image: MEDIA } }));
    const res = await req("POST", "/api/products/batch", { items });
    expect(res.status).toBe(200);
    expect(counter.calls).toHaveLength(3);
    counter.calls.length = 0;
    const again = await json(await req("POST", "/api/products/batch", { items }));
    expect(again.items.every((i: { result: string }) => i.result === "unchanged")).toBe(true);
    expect(counter.calls).toHaveLength(2);

    const cid = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'products'").first<{ id: string }>())!.id;
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999) " +
        "INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) " +
        "SELECT printf('e_bulk%07d', i), ?, 'draft', json_object('title', 't', 'sku', 'K-' || i), '2026-12-01', '2026-12-01' FROM n",
    ).bind(cid).run();
    counter.calls.length = 0;
    const many = Array.from({ length: 1000 }, (_, i) => ({ id: `e_bulk${String(i).padStart(7, "0")}`, data: { sku: `L-${i}` } }));
    const paid = await app.request("https://cms.test/api/products/batch", {
      method: "POST", headers: { Authorization: `Bearer ${K}`, "Content-Type": "application/json" }, body: JSON.stringify({ items: many }),
    }, { ...env, DB: counter.db, PLAN: "paid" }, exec());
    expect(paid.status).toBe(200);
    expect(counter.calls).toHaveLength(3);
  });

  /** A trip that reads only one collection by name: what the per-request memo saves. */
  const ownCollectionReads = (m: ReturnType<typeof rowsDb>) =>
    m.trips.filter((t) => t.length === 1 && t[0]!.sql.startsWith("SELECT * FROM collections WHERE name"));

  it("MCP get_entry reads no collection on its own", async () => {
    const m = rowsDb(env.DB);
    const res = await app.request("https://cms.test/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${K}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_entry", arguments: { collection: "products", id: product } },
      }),
    }, { ...env, DB: m.db }, exec());
    expect(res.status).toBe(200);
    const out = await json(res);
    expect(out.result.structuredContent).toMatchObject({ id: product, data: { title: "A", image: { id: MEDIA } } });
    expect(ownCollectionReads(m), JSON.stringify(m.trips)).toEqual([]);
  });

  it("the render endpoint reads no collection on its own", async () => {
    const html = "<!DOCTYPE html><html><head><title>P</title></head><body>" +
      '<div data-femtocms="facets" data-limit="5"></div>' +
      '<div data-femtocms-entry="products" data-document-title></div>' +
      '<div data-femtocms="products" data-limit="3"></div></body></html>';
    const m = rowsDb(env.DB);
    const res = await send(m.db, "POST", "/api/render", {
      html, url: `https://lp.test/products/${product}`, route: { collection: "products", key: product },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Femtocms-Rendered")).toBe("1");
    expect(await res.text()).toContain("<title>A |");
    expect(ownCollectionReads(m), JSON.stringify(m.trips)).toEqual([]);
  });
});
