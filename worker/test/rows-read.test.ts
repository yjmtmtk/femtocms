import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { listActivity, type ActivityAfterPage, type ActivityParams } from "../src/core/activity";
import { createCtx, type Ctx } from "../src/core/context";
import { updateEntry } from "../src/core/entries";
import { runWebhook, setWebhook } from "../src/core/webhook";
import { app } from "../src/index";
import { id36, seedBigSite } from "./fixtures/big-site";
import { paidEnv } from "./fixtures/plan";
import { rowsDb } from "./fixtures/rows-db";
import { ORIGIN, seedUser, userCtx, userKey } from "./fixtures/users";
import { bootstrapSql } from "../src/core/key-format";

// Rows read (meta.rows_read) by the statements of a request on a site the size of the audit's: 3,000 entries, 1,000 media.
// The bounds are local miniflare numbers; real D1 reads about as many or fewer.
const K = "fcms_" + "w".repeat(32);
const exec = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

/** A public GET with its D1 calls measured (`paid`: on a site on Workers Paid). */
async function get(path: string, opts: { paid?: boolean } = {}) {
  const m = rowsDb(env.DB);
  const res = await app.request(`https://cms.test${path}`, {}, { ...(opts.paid ? paidEnv() : env), DB: m.db }, exec());
  const text = await res.text();
  return { res, m, text };
}

/** The page statement of a list read (`FROM entries WHERE collection_id … LIMIT`, not the count). */
const isPage = (sql: string) => sql.includes("FROM entries WHERE collection_id") && sql.includes(" LIMIT ");

/** What the page statement of a list read read. */
function pageRead(m: ReturnType<typeof rowsDb>): number {
  const page = m.trips.flat().filter((s) => isPage(s.sql));
  expect(page).toHaveLength(1);
  return page[0]!.read;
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
  // Measured locally (2,750 public posts of ~2.2 KB, Workers Paid): 3 pages read 6,003 rows, exactly offset + limit + 1
  // each, with fields=title and with full rows alike (D1 bills rows, not bytes: the projection changes no rows read).
  it("following nextOffset reads offset + limit + 1 rows per page", { timeout: 120_000 }, async () => {
    await seedBigSite(K);
    for (const query of ["fields=title&", ""]) {
      let offset = 0;
      let read = 0;
      let bound = 0;
      let pages = 0;
      const ids: string[] = [];
      for (;;) {
        const { m, text } = await get(`/api/posts?${query}limit=1000&offset=${offset}`, { paid: true });
        const page = JSON.parse(text) as { items: { id: string }[]; hasMore: boolean; nextOffset?: number };
        read += pageRead(m);
        bound += offset + 1001;
        pages++;
        ids.push(...page.items.map((e) => e.id));
        if (!page.hasMore) break;
        offset = page.nextOffset!;
      }
      expect(ids).toHaveLength(2750);
      expect(new Set(ids).size).toBe(2750);
      expect(pages).toBe(3);
      expect(read, `${query} ${pages} pages`).toBeLessThanOrEqual(1.1 * bound);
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
    expect(await res.json()).toMatchObject({ entries: { count: 2950, drafts: 100, trashed: 50, revisions: 5000 } });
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

// Measured locally (0.31.0): the four cases read 51, 205, 205 and 51 rows (before the scoped branches and the forced
// unscoped walk: 94,755, 48,506, 73,006 and 51); a 100-collection scope 355 (902 with every filter), a target 10, a scope
// on a site without public files 155. 0.37.0: a "*" read probes the collections name index once per walked row with a
// collection (only collections that still exist count): an unscoped editor reads 102 rows for a 50-row page (51 before).
// 0.38.0 `after` reads (page statement plus edge statement, the whole request; W = the plan's list maximum, 1,000 Paid, 100 Free;
// 50-row pages): nothing new (after = the newest id) reads 2 rows in every case; a look 20 rows behind the end 41 rows for admin
// and the "*" contributor, 43 for a table without "*" (the visible items in those 20 rows: 20 for admin, 0 for the others); a full
// window from id 1,000 reads, Paid / Free: admin 1,051 / 151 (the page stops at its 50 rows, the edge counts the window), the "*"
// contributor 1,211 / 281, a table without "*" 1,114 / 214; admin with limit 50 as above. The bounds: nothing new 5, a look 200,
// a window 5 W + 100. A window examined while little is visible (after = 1,000, limit 50; the whole window is read and the
// answer says where it ended, nextAfter = 1,000 + W, hasMore): Paid / Free, a reader 2,001 / 201 rows (0 items), a table
// `{small: contributor}` 2,012 / 212 (20 / 10 items); bound 3 W + 100.
describe("rows read by the activity log (50,000 rows)", () => {
  /**
   * A year's log in one statement, a row a minute, by share of every 1,000: 5% user, key and site rows, 1% in "small",
   * 50% in "big", 1% public media (collection NULL), 0.5% media whose file was gone at the upgrade (''), and the rest in
   * ten other collections, entries and private media alternating.
   */
  const seedLog = () => env.DB.prepare(
    "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 49999), " +
      "r(i, k) AS (SELECT i, i % 1000 FROM n) " +
      "INSERT INTO activity (at, user_id, user_name, action, target_type, target_id, collection) " +
      "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 1765000000 + i * 60, 'unixepoch'), 'u_owner', 'owner', " +
      "CASE WHEN k < 20 THEN 'user.update' WHEN k < 40 THEN 'key.create' WHEN k < 50 THEN 'webhook.set' " +
      "WHEN k >= 560 AND k < 575 THEN 'media.trash' WHEN k >= 575 AND i % 2 = 1 THEN 'media.copy' ELSE 'entry.update' END, " +
      "CASE WHEN k < 20 THEN 'user' WHEN k < 40 THEN 'key' WHEN k < 50 THEN 'site' " +
      "WHEN k >= 560 AND k < 575 THEN 'media' WHEN k >= 575 AND i % 2 = 1 THEN 'media' ELSE 'entry' END, " +
      "printf('t_%d', i), " +
      "CASE WHEN k < 50 THEN NULL WHEN k < 60 THEN 'small' WHEN k < 560 THEN 'big' WHEN k < 570 THEN NULL WHEN k < 575 THEN '' " +
      "ELSE printf('c%d', i % 10) END FROM r",
  ).run();

  /** What the page statement of listActivity read, as `ctx` with `params`, and how many items it gave. */
  async function pageRead(ctx: Ctx, params: ActivityParams = {}) {
    const m = rowsDb(env.DB);
    const page = await listActivity({ ...ctx, db: m.db }, params);
    const stmts = m.trips.flat().filter((s) => s.sql.includes("FROM activity a"));
    expect(stmts).toHaveLength(1);
    return { read: stmts[0]!.read, items: page.items };
  }

  it("a 50-row page reads under 2,000 rows in each of the four measured cases", { timeout: 60_000 }, async () => {
    await seedLog();
    // A contributor reads a row only when its target is readable (0.37.0): every entry exists, published, and no file does.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES ('c_big', 'big', 'list', '[]', '2025-01-01', '2025-01-01')"),
      env.DB.prepare("INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) SELECT target_id, 'c_big', 'published', '{}', at, at FROM activity WHERE target_type = 'entry'"),
    ]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM activity").first<{ n: number }>())!.n).toBe(50_000);
    const cases: [string, Ctx, ActivityParams][] = [
      ["unscoped contributor", userCtx("contributor", "u_co", "co"), {}],
      ["scoped editor, 1%", userCtx("editor", "u_ed", "ed", ["small"]), {}],
      ["scoped editor, 50%", userCtx("editor", "u_ed", "ed", ["big"]), {}],
      ["manager, collection=small", userCtx("manager", "u_mia", "mia"), { collection: "small" }],
    ];
    const measured: Record<string, number> = {};
    for (const [label, ctx, params] of cases) {
      const { read, items } = await pageRead(ctx, params);
      expect(items, label).toHaveLength(50);
      const ats = items.map((i) => i.at);
      expect(ats, label).toEqual([...ats].sort().reverse());
      measured[label] = read;
    }
    // The pages hold what each caller may see, newest first.
    const scopedSmall = (await pageRead(cases[1]![1])).items;
    expect(scopedSmall.every((i) => i.collection === "small" || (i.targetType === "media" && i.collection === null))).toBe(true);
    expect(scopedSmall.some((i) => i.collection === null) && scopedSmall.some((i) => i.collection === "small")).toBe(true);
    expect((await pageRead(cases[2]![1])).items.every((i) => i.collection === "big" || (i.targetType === "media" && i.collection === null))).toBe(true);
    expect((await pageRead(cases[3]![1], cases[3]![2])).items.every((i) => i.collection === "small")).toBe(true);
    expect((await pageRead(cases[0]![1])).items.every((i) => ["entry", "media"].includes(i.targetType) && i.collection !== "")).toBe(true);
    for (const [label, read] of Object.entries(measured)) expect(read, label).toBeLessThan(2000);
  });

  /** What a whole after read (the page statement and the edge statement) read, as `ctx` on `site` with `params`. */
  async function afterRead(ctx: Ctx, site: typeof env, params: ActivityParams) {
    const m = rowsDb(env.DB);
    const page = (await listActivity({ ...ctx, env: site, db: m.db }, params)) as ActivityAfterPage;
    const stmts = m.trips.flat().filter((s) => s.sql.includes("FROM activity"));
    expect(stmts, JSON.stringify(stmts)).toHaveLength(2);
    return { read: stmts.reduce((sum, s) => sum + s.read, 0), page };
  }

  it("an after read costs the window it examines: nothing new at most 5 rows (measured 2), a short look under 200, a full window 5 W + 100", { timeout: 120_000 }, async () => {
    await seedLog();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES ('c_big', 'big', 'list', '[]', '2025-01-01', '2025-01-01')"),
      env.DB.prepare("INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) SELECT target_id, 'c_big', 'published', '{}', at, at FROM activity WHERE target_type = 'entry'"),
    ]);
    const max = (await env.DB.prepare("SELECT max(id) AS m FROM activity").first<{ m: number }>())!.m;
    const callers: [string, Ctx][] = [
      ["admin", createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" })],
      ['contributor "*"', userCtx("contributor", "u_co", "co")],
      ["no *, band", userCtx({ big: "editor", small: "contributor" }, "u_co2", "co2")],
    ];
    const sites: [string, typeof env, number][] = [["Paid", paidEnv() as unknown as typeof env, 1000], ["Free", env, 100]];
    const measured: string[] = [];
    // `measured` is the line per case a failing bound prints; the numbers are in the comment above the describe.
    for (const [plan, site, window] of sites) {
      for (const [who, ctx] of callers) {
        const label = `${plan}, ${who}`;
        const nothing = await afterRead(ctx, site, { after: max });
        expect(nothing.page.items, label).toHaveLength(0);
        expect(nothing.page.hasMore, label).toBe(false);
        const typical = await afterRead(ctx, site, { after: max - 20 });
        const full = await afterRead(ctx, site, { after: 1000 });
        measured.push(`${label}: nothing ${nothing.read}, typical ${typical.read} (${typical.page.items.length} items), full ${full.read} (${full.page.items.length} items)`);
        expect(nothing.read, label).toBeLessThanOrEqual(5);
        expect(typical.read, label).toBeLessThanOrEqual(200);
        expect(full.read, label).toBeLessThanOrEqual(5 * window + 100);
        // The window is the most rows one look examines.
        expect(full.page.nextAfter, label).toBeLessThanOrEqual(1000 + window);
      }
      // The dense admin case stops early: a page of 50 reads the 50 rows, not the window.
      const dense = await afterRead(callers[0]![1], site, { after: 1000, limit: 50 });
      expect(dense.page.items, plan).toHaveLength(50);
      measured.push(`${plan}, admin, limit 50: ${dense.read}`);
      expect(dense.read, plan).toBeLessThanOrEqual(50 + window + 10);
    }
    expect(measured).toHaveLength(8);
  });

  it("a window examined while almost nothing in it is visible reads at most 3 W + 100 rows, and says where it ended", { timeout: 120_000 }, async () => {
    await seedLog();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO collections (id, name, kind, fields, created_at, updated_at) VALUES ('c_big', 'big', 'list', '[]', '2025-01-01', '2025-01-01')"),
      env.DB.prepare("INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) SELECT target_id, 'c_big', 'published', '{}', at, at FROM activity WHERE target_type = 'entry'"),
    ]);
    const callers: [string, Ctx][] = [["reader", userCtx("reader", "u_r", "r")], ['no *, ~1%', userCtx({ small: "contributor" }, "u_sm", "sm")]];
    const sites: [string, typeof env, number][] = [["Paid", paidEnv() as unknown as typeof env, 1000], ["Free", env, 100]];
    const measured: string[] = [];
    for (const [plan, site, window] of sites) {
      for (const [who, ctx] of callers) {
        const label = `${plan}, ${who}`;
        const { read, page } = await afterRead(ctx, site, { after: 1000, limit: 50 });
        measured.push(`${label}: ${read} rows, ${page.items.length} items`);
        // The whole window was examined (ids run from 1), and more lies past it.
        expect(page.nextAfter, label).toBe(1000 + window);
        expect(page.hasMore, label).toBe(true);
        expect(page.items.length, label).toBeLessThan(50);
        expect(read, label).toBeLessThanOrEqual(3 * window + 100);
      }
    }
    expect(measured).toHaveLength(4);
  });

  /** The ids a scoped reader's page should hold, by the plain rule (any plan). */
  const expectedIds = async (scope: string[], limit: number, offset: number) =>
    (await env.DB.prepare(
      "SELECT id FROM activity WHERE target_type IN ('entry', 'collection', 'media') AND (collection IN (SELECT value FROM json_each(?)) " +
        "OR (target_type = 'media' AND collection IS NULL)) ORDER BY at DESC, id DESC LIMIT ? OFFSET ?",
    ).bind(JSON.stringify(scope), limit, offset).all<{ id: number }>()).results.map((r) => r.id);

  it("a scoped read's pages are the plain rule's, deeper pages included", { timeout: 60_000 }, async () => {
    await seedLog();
    for (const scope of [["small"], ["big"], ["small", "c3", "big", "c7", "c1", "c2"]]) {
      const ctx = userCtx("editor", "u_ed", "ed", scope);
      for (const offset of [0, 50, 977]) {
        const page = await listActivity(ctx, { limit: 50, offset });
        expect(page.items.map((i) => i.id), `${scope} ${offset}`).toEqual(await expectedIds(scope, 50, offset));
        expect(page.hasMore, `${scope} ${offset}`).toBe((await expectedIds(scope, 51, offset)).length === 51);
      }
    }
  });

  it("rows of two scope collections and public files that share one at are paged in id order across page boundaries", async () => {
    // 90 rows over 10 times: each time holds rows of a, b, a public file and another collection.
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 89) " +
        "INSERT INTO activity (at, action, target_type, target_id, collection) SELECT printf('2026-12-%02dT00:00:00.000Z', 1 + i / 9), " +
        "CASE i % 3 WHEN 2 THEN 'media.trash' ELSE 'entry.update' END, CASE i % 3 WHEN 2 THEN 'media' ELSE 'entry' END, printf('t_%d', i), " +
        "CASE i % 4 WHEN 0 THEN 'a' WHEN 1 THEN 'b' WHEN 2 THEN NULL ELSE 'c' END FROM n",
    ).run();
    const scope = ["a", "b"];
    const ctx = userCtx("editor", "u_ed", "ed", scope);
    const whole = await expectedIds(scope, 1000, 0);
    expect(whole.length).toBeGreaterThan(30);
    const seen: number[] = [];
    for (let offset = 0; offset < whole.length; offset += 7) {
      const page = await listActivity(ctx, { limit: 7, offset });
      expect(page.items.map((i) => i.id), `offset ${offset}`).toEqual(await expectedIds(scope, 7, offset));
      seen.push(...page.items.map((i) => i.id));
    }
    expect(seen).toEqual(whole);
  });

  it("a scoped read stays bounded without public files, with a 100-collection scope, and with a target filter", { timeout: 60_000 }, async () => {
    await seedLog();
    await seedUser("u_owner", "owner", "admin");
    const small = userCtx("editor", "u_ed", "ed", ["small"]);
    const hundred = userCtx("editor", "u_ed", "ed", ["big", "small", ...Array.from({ length: 98 }, (_, i) => `x${i}`)]);
    const measured: Record<string, number> = {};
    const measure = async (label: string, ctx: Ctx, params: ActivityParams, items: number) => {
      const r = await pageRead(ctx, params);
      expect(r.items, label).toHaveLength(items);
      measured[label] = r.read;
    };
    await measure("100 collections", hundred, {}, 50);
    await measure("100 collections, every filter", hundred, { since: "2025-01-01", until: "2027-01-01", user: "owner", action: "entry." }, 50);
    await measure("1%, target", small, { target: "t_49050" }, 1);
    // No public file at all: the user, key and site rows (also without a collection) are not walked.
    await env.DB.exec("UPDATE activity SET collection = 'c1' WHERE target_type = 'media' AND collection IS NULL");
    await measure("1%, no public files", small, {}, 50);
    expect((await pageRead(small)).items.map((i) => i.id)).toEqual(await expectedIds(["small"], 50, 0));
    for (const [label, read] of Object.entries(measured)) expect(read, label).toBeLessThan(2000);
  });
});

/**
 * A private collection `inbox` of `entries` published entries (none holding a file), with `unheld` files private to it
 * uploaded by someone else (the caller may not open them), 10 of the caller's own and 20 public files; the caller is
 * `{"*": "reader", "inbox": "contributor"}`. Returns the caller's key.
 */
async function privateFilesSite(opts: { entries: number; unheld: number; holding?: boolean }): Promise<string> {
  await env.DB.exec(await bootstrapSql(K, "2026-12-01T00:00:00.000Z"));
  await env.DB.prepare("UPDATE keys SET last_used_at = ?").bind(new Date().toISOString()).run();
  const res = await app.request("https://cms.test/api/collections", {
    method: "POST", headers: { Authorization: `Bearer ${K}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "inbox", public: false, fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }, { name: "file", type: "file" }] }),
  }, env, exec());
  expect(res.status).toBe(201);
  const cid = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'inbox'").first<{ id: string }>())!.id;
  const body = "A line of text that an inbox entry holds, with no file in it. ".repeat(8);
  const entries = Array.from({ length: opts.entries }, (_, i) => ({
    id: id36("e", i), data: JSON.stringify({ title: `t${i}`, body, ...(opts.holding && i < opts.unheld ? { file: id36("m", i) } : {}) }),
  }));
  for (let i = 0; i < entries.length; i += 100) {
    await env.DB.prepare(
      "INSERT INTO entries (id, collection_id, status, data, created_at, updated_at, published_at, created_by) " +
        "SELECT json_extract(value, '$.id'), ?, 'published', json_extract(value, '$.data'), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'u_owner' FROM json_each(?)",
    ).bind(cid, JSON.stringify(entries.slice(i, i + 100))).run();
  }
  const media = [
    ...Array.from({ length: opts.unheld }, (_, i) => ({ id: id36("m", i), collection: "inbox", by: "u_other" })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: id36("m", 5000 + i), collection: "inbox", by: "u_con" })),
    ...Array.from({ length: 20 }, (_, i) => ({ id: id36("m", 9000 + i), collection: null, by: "u_owner" })),
  ].map((m, i) => ({ ...m, created: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString() }));
  for (let i = 0; i < media.length; i += 100) {
    await env.DB.prepare(
      "INSERT INTO media (id, filename, mime_type, size, alt, created_at, collection, created_by) " +
        "SELECT json_extract(value, '$.id'), 'f.pdf', 'application/pdf', 10, '', json_extract(value, '$.created'), json_extract(value, '$.collection'), json_extract(value, '$.by') FROM json_each(?)",
    ).bind(JSON.stringify(media.slice(i, i + 100))).run();
  }
  return userKey({ "*": "reader", inbox: "contributor" }, "con", "u_con");
}

// Measured locally (0.37.0 acceptance fix), a page of 100 files with `unheld` files private to inbox that the caller may not
// open: 300 entries and 28 files 8,492 rows before (the collection's entries scanned once per such file), 405 after (the
// held list made once per statement, heldOnce); 300 and 100: 30,236 before, 549 after; 1,000 and 100: 100,236 before,
// 1,249 after. The log page (50 rows, a media.upload row per file): 8,639, 39,120 and 229,153 before; 552, 1,005 and 2,038
// after. A reader's page of 100 entries, each holding a private file: 5,451 before (heldBy tried before the shown entries'
// own list), 400 after.
describe("rows read where many private files are checked (0.37.0)", () => {
  const read = (m: ReturnType<typeof rowsDb>, part: string) => m.trips.flat().filter((s) => s.sql.includes(part)).reduce((n, s) => n + s.read, 0);
  const as = async (key: string, path: string) => {
    const m = rowsDb(env.DB);
    const res = await app.request(`https://cms.test${path}`, { headers: { Authorization: `Bearer ${key}` } }, { ...env, DB: m.db }, exec());
    expect(res.status).toBe(200);
    return { m, body: (await res.json()) as { items: { data: { file?: { url?: string } } }[] } };
  };

  it("a contributor's media list reads the collection's entries once, not once per file it may not open", { timeout: 60_000 }, async () => {
    const key = await privateFilesSite({ entries: 1000, unheld: 100 });
    const { m, body } = await as(key, "/api/media?limit=100");
    expect(body.items).toHaveLength(30); // its own 10 and the 20 public files
    expect(read(m, "FROM media m"), JSON.stringify(m.trips)).toBeLessThanOrEqual(1_500);
  });

  it("the same list where published entries hold those files: each entry once, each id in it looked up once", { timeout: 60_000 }, async () => {
    const key = await privateFilesSite({ entries: 1000, unheld: 100, holding: true });
    const { m, body } = await as(key, "/api/media?limit=100&total=1");
    expect(body.items).toHaveLength(100);
    expect((body as unknown as { total: number }).total).toBe(130); // every file opens: 100 held, its own 10, 20 public
    // The page and the count each make the held list once (measured 1,517 and 1,546).
    expect(read(m, "FROM media m"), JSON.stringify(m.trips.flat().map((t) => t.read))).toBeLessThanOrEqual(3_400);
  });

  it("a contributor's log page reads the collection's entries once, not once per file row", { timeout: 60_000 }, async () => {
    const key = await privateFilesSite({ entries: 1000, unheld: 100 });
    await env.DB.prepare(
      "INSERT INTO activity (at, user_id, user_name, action, target_type, target_id, collection, label) " +
        "SELECT created_at, created_by, 'x', 'media.upload', 'media', id, collection, id FROM media ORDER BY created_at",
    ).run();
    const { m, body } = await as(key, "/api/activity?limit=50");
    expect((body.items as unknown as { targetType: string }[]).filter((r) => r.targetType === "media")).toHaveLength(30); // its own 10, the 20 public
    expect(read(m, "FROM activity"), JSON.stringify(m.trips)).toBeLessThanOrEqual(2_500);
  });

  it("a reader's page of entries holding private files opens them from the page, without a scan per file", { timeout: 60_000 }, async () => {
    await privateFilesSite({ entries: 1000, unheld: 100, holding: true });
    const reader = await userKey({ "*": "reader" }, "rea", "u_rea");
    const { m, body } = await as(reader, "/api/inbox?limit=100");
    expect(body.items.filter((e) => e.data.file?.url)).toHaveLength(100);
    expect(read(m, "FROM media m"), JSON.stringify(m.trips)).toBeLessThanOrEqual(500);
  });
});
