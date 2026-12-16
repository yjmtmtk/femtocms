import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { updateEntry } from "../src/core/entries";
import { runWebhook, setWebhook } from "../src/core/webhook";
import { app } from "../src/index";
import { id36, seedBigSite } from "./fixtures/big-site";
import { rowsDb } from "./fixtures/rows-db";

// Rows read (meta.rows_read) by the statements of a request on a site the size of the audit's: 3,000 entries, 1,000 media.
// The bounds are local miniflare numbers; real D1 reads about as many or fewer.
const K = "fcms_" + "w".repeat(32);
const exec = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

/** A public GET with its D1 calls measured. */
async function get(path: string) {
  const m = rowsDb(env.DB);
  const res = await app.request(`https://cms.test${path}`, {}, { ...env, DB: m.db }, exec());
  const text = await res.text();
  return { res, m, text };
}

/** The page statement of a list read (`FROM entries WHERE collection_id`, no count). */
const isPage = (sql: string) => sql.startsWith("SELECT ") && !sql.startsWith("SELECT COUNT") && sql.includes("FROM entries WHERE collection_id");
/** The statement that reads, by id, the rows of a page that came without their data (over their share of the budget). */
const isById = (sql: string) => sql.includes("FROM json_each(?) AS j JOIN entries AS e");

/** What the page statement of a list read read. */
function pageRead(m: ReturnType<typeof rowsDb>): number {
  const page = m.trips.flat().filter((s) => isPage(s.sql));
  expect(page).toHaveLength(1);
  return page[0]!.read;
}

/** What the read by id read (0 when the page came whole). */
function byIdRead(m: ReturnType<typeof rowsDb>): number {
  const s = m.trips.flat().filter((x) => isById(x.sql));
  expect(s.length).toBeLessThanOrEqual(1);
  return s[0]?.read ?? 0;
}

describe("rows read by a public list", () => {
  it("the page statement of a default public list reads at most 15 rows", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const { res, m } = await get("/api/posts");
    expect(res.status).toBe(200);
    expect(pageRead(m)).toBeLessThanOrEqual(15);
  });

  it("sort=-publishedAt with 1,000 entries sharing one publishedAt: the page statement reads at most 15 rows", { timeout: 60_000 }, async () => {
    await seedBigSite(K, { tie: true });
    const { res, m } = await get("/api/posts?sort=-publishedAt");
    expect(res.status).toBe(200);
    expect(pageRead(m)).toBeLessThanOrEqual(15);
  });

  it("the default order with the same tie group: at most 15", { timeout: 60_000 }, async () => {
    await seedBigSite(K, { tie: true });
    const { res, m } = await get("/api/posts");
    expect(res.status).toBe(200);
    expect(pageRead(m)).toBeLessThanOrEqual(15);
  });
});

describe("whole collection in pages of 1000", () => {
  // Measured locally (2,750 public posts of ~2.2 KB). With fields=title every row is within its share of the budget, so
  // each page is one statement: 3 pages read 6,003 rows, exactly offset + limit + 1 each. Full rows are over their share
  // (~1 KB at limit=1000), so each page reads offset + 1,001 rows for ids and costs, then the rows it keeps by id, which
  // miniflare counts twice (the json_each row and the entry): 7 pages, 15,407 + 5,500 rows.
  // The projection (fields) reads the same rows in the page statement as full rows (D1 bills rows, not bytes); it only
  // spares the read by id when it brings rows within their share.
  it("following nextOffset reads offset + limit + 1 rows per page, plus the rows kept when they come by id", { timeout: 120_000 }, async () => {
    await seedBigSite(K);
    for (const query of ["fields=title&", ""]) {
      let offset = 0;
      let read = 0;
      let byId = 0;
      let bound = 0;
      let pages = 0;
      const ids: string[] = [];
      for (;;) {
        const { m, text } = await get(`/api/posts?${query}limit=1000&offset=${offset}`);
        const page = JSON.parse(text) as { items: { id: string }[]; hasMore: boolean; nextOffset?: number };
        read += pageRead(m);
        byId += byIdRead(m);
        bound += offset + 1001;
        pages++;
        ids.push(...page.items.map((e) => e.id));
        if (!page.hasMore) break;
        offset = page.nextOffset!;
      }
      expect(ids).toHaveLength(2750);
      expect(new Set(ids).size).toBe(2750);
      expect(read, `${query} ${pages} pages`).toBeLessThanOrEqual(1.1 * bound);
      if (query) {
        expect(pages).toBe(3);
        expect(byId).toBe(0);
      } else {
        expect(pages).toBeGreaterThan(3);
        expect(byId).toBeLessThanOrEqual(2 * 2750);
      }
    }
  });
});

// Whole requests: every statement of the request, the key check and the collection reads included.
describe("rows read by a whole public request", () => {
  it("a default public list reads at most 200 rows", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const { res, m } = await get("/api/posts");
    expect(res.status).toBe(200);
    expect(m.total().read, JSON.stringify(m.trips)).toBeLessThanOrEqual(200);
  });

  it("a filtered public list reads at most 400 rows", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const { res, m } = await get("/api/posts?filter[tags][contains]=a");
    expect(res.status).toBe(200);
    expect(m.total().read, JSON.stringify(m.trips)).toBeLessThanOrEqual(400);
  });

  it("the feed reads at most 250 rows", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const { res, m } = await get("/feed/posts");
    expect(res.status).toBe(200);
    expect(m.total().read, JSON.stringify(m.trips)).toBeLessThanOrEqual(250);
  });

  it("the sitemap reads at most 2,900 rows", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const m = rowsDb(env.DB);
    const res = await app.request("https://cms.test/feed/sitemap.xml", {}, { ...env, DB: m.db }, exec());
    expect(res.status).toBe(200);
    expect((await res.text()).match(/<loc>/g)).toHaveLength(2829);
    expect(m.total().read, JSON.stringify(m.trips)).toBeLessThanOrEqual(2900);
  });

  it("?total=1 adds total 2,750 and one count statement", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const counts = (m: ReturnType<typeof rowsDb>) => m.trips.flat().filter((s) => s.sql.startsWith("SELECT COUNT(*)")).length;
    const plain = await get("/api/posts");
    expect(plain.res.status).toBe(200);
    expect(counts(plain.m)).toBe(0);
    const m = rowsDb(env.DB);
    const res = await app.request("https://cms.test/api/posts?total=1", {}, { ...env, DB: m.db }, exec());
    expect(await res.json()).toMatchObject({ total: 2750, hasMore: true, limit: 10, offset: 0 });
    expect(counts(m)).toBe(1);
  });
});

describe("round trips and stray reads (D7)", () => {
  it("a list GET reads no entry row of the target statement", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const { res, m } = await get("/api/posts");
    expect(res.status).toBe(200);
    const target = m.trips.flat().filter((s) => s.sql.startsWith("SELECT e.* FROM entries e JOIN collections c"));
    expect(target, JSON.stringify(m.trips)).toHaveLength(1);
    expect(target[0]!.read).toBeLessThanOrEqual(1);
  });

  // The audit's article page: a pages list, the article (with the page title) and a list of recent posts.
  it("the 3-embed article page renders in at most 8 round trips", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const html = "<!DOCTYPE html><html><head><title>Site</title></head><body>" +
      '<nav data-femtocms="pages" data-limit="5" data-fields="title"></nav>' +
      '<article data-femtocms-entry="posts" data-document-title></article>' +
      '<aside data-femtocms="posts" data-limit="3" data-fields="title"></aside></body></html>';
    const m = rowsDb(env.DB);
    const res = await app.request("https://cms.test/api/render", {
      method: "POST", headers: { Authorization: `Bearer ${K}`, "Content-Type": "application/json" },
      body: JSON.stringify({ html, url: "https://example.com/news/post-5", route: { key: "post-5" } }),
    }, { ...env, DB: m.db }, exec());
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Femtocms-Rendered")).toBe("1");
    expect(await res.text()).toContain("Post 5");
    expect(m.trips.length, JSON.stringify(m.trips.map((t) => t.map((s) => s.sql.slice(0, 60))))).toBeLessThanOrEqual(8);
  });
});

describe("rows read by the minute webhook tick", () => {
  const ok = (async () => new Response("ok")) as unknown as typeof fetch;
  /** One tick, `later` ms after now (the seeded collections and setWebhook are written at the real time). */
  const tick = async (later = 0) => {
    const m = rowsDb(env.DB);
    const ctx = createCtx({ ...env, DB: m.db }, "", "public");
    const run = await runWebhook(later ? { ...ctx, now: () => new Date(Date.now() + later) } : ctx, ok);
    return { run, m };
  };
  const fingerprintSent = (m: ReturnType<typeof rowsDb>) => m.trips.flat().some((s) => s.sql.startsWith("SELECT (SELECT COUNT(*) ||"));

  it("an unchanged webhook tick reads at most 100 rows", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    await setWebhook(createCtx(env, "https://cms.test", "admin"), "https://hooks.example.com/build");
    // Three and four minutes on: the second tick's write lookback (two minutes before the first) is past the writes of the
    // seed, so the collections it just created no longer make the tick check.
    expect((await tick(180_000)).run).toBe("unchanged");
    const { run, m } = await tick(240_000);
    expect(run).toBe("unchanged");
    expect(fingerprintSent(m)).toBe(false);
    expect(m.total().read, JSON.stringify(m.trips)).toBeLessThanOrEqual(100);
  });

  it("a tick after a change computes the fingerprint", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const admin = createCtx(env, "https://cms.test", "admin");
    await setWebhook(admin, "https://hooks.example.com/build");
    expect((await tick()).run).toBe("unchanged");
    await updateEntry(admin, "posts", id36("e", 0), { data: { title: "Changed" } });
    const { run, m } = await tick();
    expect(run).toBe("sent");
    expect(fingerprintSent(m)).toBe(true);
  });
});

describe("rows read by usage", () => {
  // Measured: 14,007 rows in 15 statements (scan pages 500, 1,000, 1,000, 500 and 500, 1,000, 1,000, 1,000, 1,000, 500);
  // the statement bound leaves 2 to spare.
  it("usage reads at most 15,000 rows in at most 17 statements", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const m = rowsDb(env.DB);
    const res = await app.request("https://cms.test/api/usage", { headers: { Authorization: `Bearer ${K}` } }, { ...env, DB: m.db }, exec());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ entries: { count: 2950, drafts: 100, trashed: 50, revisions: 5000 }, imageFieldIssues: [] });
    const t = m.total();
    expect(t.read, JSON.stringify(m.trips)).toBeLessThanOrEqual(15_000);
    expect(t.statements, JSON.stringify(m.trips)).toBeLessThanOrEqual(17);
  });
});

describe("rows read by media serving", () => {
  it("serving a media file reads at most 5 rows in one round trip", { timeout: 60_000 }, async () => {
    await seedBigSite(K);
    const id = id36("m", 500);
    await env.MEDIA.put(`media/${id}`, "png-bytes");
    for (const path of [`/media/${id}/f500.png`, `/media/${id}/f500.png?v=1`]) {
      const { res, m } = await get(path);
      expect(res.status).toBe(200);
      expect(m.trips, JSON.stringify(m.trips)).toHaveLength(1);
      expect(m.total().read, JSON.stringify(m.trips)).toBeLessThanOrEqual(5);
    }
  });
});
