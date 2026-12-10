import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { bootstrapSql } from "../src/core/key-format";

const K = "fcms_admin_" + "a".repeat(32);
const NOW = "2026-11-26T00:00:00.000Z";
const CUSTOM = "https://cms.example.com";
const WORKERS_DEV = "https://femtocms.example.workers.dev";

const call = (base: string, method: string, path: string, opts: { body?: unknown; key?: string; headers?: Record<string, string> } = {}) =>
  SELF.fetch(`${base}${path}`, {
    method,
    headers: {
      ...(opts.key ? { Authorization: `Bearer ${opts.key}` } : {}),
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const admin = (method: string, path: string, body?: unknown) => call(CUSTOM, method, path, { key: K, body });

const news = { name: "news", fields: [{ name: "title", type: "text", required: true }] };

async function publish(title: string, slug?: string) {
  const res = await admin("POST", "/api/news", { data: { title }, slug, status: "published" });
  expect(res.status).toBe(201);
  return json(res);
}

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, "test", NOW));
  expect((await admin("POST", "/api/collections", news)).status).toBe(201);
});

describe("cache headers on public GET", () => {
  it("max-age=60 and a weak ETag; the same ETag gives 304 (no body, headers kept)", async () => {
    await publish("a", "a");
    for (const path of ["/api/news", "/api/news/a", "/api/collections/news"]) {
      const r1 = await call(WORKERS_DEV, "GET", path);
      expect(r1.status).toBe(200);
      expect(r1.headers.get("cache-control")).toBe("public, max-age=60");
      const etag = r1.headers.get("etag")!;
      expect(etag).toMatch(/^W\/"[0-9a-f]{40}"$/);
      await r1.text();
      const r2 = await call(WORKERS_DEV, "GET", path, { headers: { "If-None-Match": etag } });
      expect(r2.status).toBe(304);
      expect(r2.headers.get("etag")).toBe(etag);
      expect(r2.headers.get("cache-control")).toBe("public, max-age=60");
      expect(await r2.text()).toBe("");
    }
  });

  it("If-None-Match: multiple tags, *, and a mismatch", async () => {
    await publish("a");
    const etag = (await call(WORKERS_DEV, "GET", "/api/news")).headers.get("etag")!;
    const inm = (v: string) => call(WORKERS_DEV, "GET", "/api/news", { headers: { "If-None-Match": v } });
    expect((await inm(`W/"nope", ${etag}`)).status).toBe(304);
    expect((await inm("*")).status).toBe(304);
    const miss = await inm('W/"nope"');
    expect(miss.status).toBe(200);
    expect(miss.headers.get("etag")).toBe(etag);
  });

  it("the ETag changes when the content changes", async () => {
    await publish("a");
    const etag1 = (await call(WORKERS_DEV, "GET", "/api/news")).headers.get("etag");
    await publish("b");
    const etag2 = (await call(WORKERS_DEV, "GET", "/api/news")).headers.get("etag");
    expect(etag2).not.toBe(etag1);
  });

  it("requests with a key get private, no-store (no ETag)", async () => {
    await publish("a", "a");
    for (const path of ["/api/news", "/api/news/a", "/api/collections/news"]) {
      for (const base of [WORKERS_DEV, CUSTOM]) {
        const res = await call(base, "GET", path, { key: K });
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("private, no-store");
        expect(res.headers.get("etag")).toBeNull();
      }
    }
  });

  it("?preview= gets private, no-store", async () => {
    const e = await json(await admin("POST", "/api/news", { data: { title: "draft" } }));
    const { url } = await json(await admin("POST", `/api/news/${e.id}/preview`, {}));
    const token = new URL(url).pathname.split("/").pop()!;
    const res = await call(CUSTOM, "GET", `/api/news/${e.id}?preview=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    // ...also when a plain list carries ?preview=
    const list = await call(CUSTOM, "GET", "/api/news?preview=x");
    expect(list.headers.get("cache-control")).toBe("private, no-store");
  });

  it("error responses are not cached (own headers kept)", async () => {
    const res = await call(CUSTOM, "GET", "/api/news/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).not.toBe("public, max-age=60");
    expect(res.headers.get("etag")).toBeNull();
    expect((await json(res)).error.code).toBe("not_found");
  });

  it("CORS headers are present on normal and 304 responses", async () => {
    await publish("a");
    const origin = { Origin: "https://site.example" };
    const r1 = await call(CUSTOM, "GET", "/api/news", { headers: origin });
    expect(r1.headers.get("access-control-allow-origin")).toBe("*");
    const r2 = await call(CUSTOM, "GET", "/api/news", { headers: { ...origin, "If-None-Match": r1.headers.get("etag")! } });
    expect(r2.status).toBe(304);
    expect(r2.headers.get("access-control-allow-origin")).toBe("*");
  });
});
