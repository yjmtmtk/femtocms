import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { bootstrapSql } from "../src/core/key-format";
import { app } from "../src/index";
import { countingDb } from "./fixtures/count-db";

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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, "2026-12-15T00:00:00.000Z"));
  await env.DB.prepare("UPDATE keys SET last_used_at = ?").bind(new Date().toISOString()).run();
  await env.DB.prepare("INSERT INTO media (id, filename, mime_type, size, created_at) VALUES (?, 'a.png', 'image/png', 1, 'now')").bind(MEDIA).run();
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

  it("a public list makes 3", async () => {
    const res = await req("GET", "/api/products?limit=20", undefined, null);
    expect(res.status).toBe(200);
    expect((await json(res)).items).toHaveLength(1);
    expect(counter.calls).toHaveLength(3);
  });

  it("GET of a single collection makes 2", async () => {
    await seed("POST", "/api/collections", { name: "site", kind: "single", fields: [{ name: "body", type: "markdown" }] });
    await seed("PUT", "/api/site", { data: { body: BODY }, status: "published" });
    counter.calls.length = 0;
    const res = await req("GET", "/api/site", undefined, null);
    expect(res.status).toBe(200);
    expect((await json(res)).html.body).toContain(`/media/${MEDIA}/a.png?v=`);
    expect(counter.calls).toHaveLength(2);
  });

  it("a write answers what a read then shows", async () => {
    const path = `/api/products/${product}`;
    const patched = await json(await req("PATCH", path, { data: { title: "B" } }));
    expect(patched).toMatchObject({ data: { title: "B", image: { id: MEDIA }, category: facet }, createdBy: "owner" });
    expect(patched.html.body).toContain(`/media/${MEDIA}/a.png?v=`);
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
});
