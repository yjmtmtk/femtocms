import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { createCollection, getCollection } from "../src/core/collections";
import { listEntryRecords } from "../src/core/entries";
import { buildListQuery, visibleWhere, type ListParams } from "../src/core/query";
import type { Role } from "../src/core/roles";

// The ORDER BY of 0.15.0 wrapped every key as `x IS NULL, x DIR`. 0.16.0 drops the wrapper where it cannot move a NULL, so
// the order indexes can serve it. Every sort must still return the 0.15.0 order.

const NOW = "2026-12-16T00:00:00.000Z";
const admin = () => createCtx(env, "https://cms.test", "admin");

/** The 0.15.0 rule, written out again: every key gets `x IS NULL, x DIR`, then `id ASC`. */
function legacyOrderBy(sort: string | undefined, fieldExpr: Record<string, string>): string {
  const exprs: Record<string, string> = {
    publishedAt: "published_at", createdAt: "created_at", updatedAt: "updated_at", unpublishAt: "unpublish_at", slug: "slug", ...fieldExpr,
  };
  const keys = sort
    ? sort.split(",").map((k) => (k.startsWith("-") ? { x: exprs[k.slice(1)]!, dir: "DESC" } : { x: exprs[k]!, dir: "ASC" }))
    : [{ x: "published_at", dir: "DESC" }, { x: "created_at", dir: "DESC" }];
  return [...keys, { x: "id", dir: "ASC" }].map((k) => `${k.x} IS NULL, ${k.x} ${k.dir}`).join(", ");
}

const iso = (day: number, hour = 0) => new Date(Date.UTC(2026, 0, 1 + day, hour)).toISOString();

const SLUGS = "abcdefghijklmnopqrstuvwxyz0123";
let collection: Awaited<ReturnType<typeof getCollection>>;

beforeEach(async () => {
  await createCollection(admin(), { name: "notes", kind: "list", fields: [{ name: "title", type: "text" }] });
  collection = await getCollection(admin(), "notes");
  const rows: unknown[][] = [];
  for (let i = 0; i < 30; i++) {
    const draft = i % 5 === 4; // 6 drafts: null publishedAt
    const published = draft ? null : iso(i % 7, i % 3); // ties on publishedAt, and on created_at below
    rows.push([
      `e_${String(i).padStart(12, "0")}`, collection.id,
      i % 4 === 3 ? null : SLUGS[(i * 7) % 30], // a null slug on every 4th; the others are single characters (unique per collection), shuffled
      draft ? "draft" : "published",
      i % 6 === 5 ? "{}" : JSON.stringify({ title: String.fromCharCode(65 + (i % 8)) }), // some entries have no title
      iso(i % 9), iso(i % 11), published,
      !draft && i % 3 === 0 ? iso(400 + (i % 4)) : null, // some unpublishAt, all after NOW: still visible
      i === 4 || i === 19 ? iso(i) : null, // two drafts with a review request: status=pending
    ]);
  }
  await env.DB.batch(rows.map((r) => env.DB.prepare(
    "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at, unpublish_at, review_requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(...r)));
});

const idsOf = async (sql: string, binds: unknown[]) =>
  (await env.DB.prepare(sql).bind(...binds).all<{ id: string }>()).results.map((r) => r.id);

describe("list order", () => {
  it("every sort keeps the 0.15.0 order", async () => {
    const sorts = [undefined, "publishedAt", "-publishedAt", "title", "-title", "slug", "-slug", "createdAt", "-updatedAt", "unpublishAt", "-unpublishAt", "title,-publishedAt"];
    const statuses: ListParams["status"][] = ["published", "all", "draft", "pending"];
    let checked = 0;
    for (const role of ["public", "admin"] as Role[]) {
      for (const status of statuses) {
        for (const sort of sorts) {
          const q = buildListQuery(collection, { status, sort, limit: 100 }, role, NOW);
          // The 0.15.0 statement: the same WHERE, every key wrapped. The page statement's window orders the rows it returns.
          const { where } = visibleWhere(collection, role, status ?? "published", NOW);
          const legacy = `SELECT id FROM entries WHERE ${where.join(" AND ")} ORDER BY ${legacyOrderBy(sort, { title: "json_extract(data, '$.title')" })} LIMIT 101`;
          const got = await idsOf(q.sql, q.binds);
          expect(got, `${role} ${status} ${sort}`).toEqual(await idsOf(legacy, q.binds));
          expect(got.length).toBeGreaterThan(0);
          checked++;
        }
      }
    }
    expect(checked).toBe(96);
  });

  it("drafts still come last in status=all", async () => {
    const q = buildListQuery(collection, { status: "all", limit: 100 }, "admin", NOW);
    const ids = await idsOf(q.sql, q.binds);
    // The 24 published entries first, then the 6 drafts (null publishedAt) by createdAt DESC, id ASC.
    expect(ids.slice(-6)).toEqual(["e_000000000024", "e_000000000014", "e_000000000004", "e_000000000029", "e_000000000019", "e_000000000009"]);
    expect(ids.slice(0, 24).every((id) => Number(id.slice(2)) % 5 !== 4)).toBe(true);
    expect(ids).toHaveLength(30);
  });
});

describe("pages that follow nextOffset", () => {
  it("pages that follow nextOffset equal pages of 100", { timeout: 120_000 }, async () => {
    await createCollection(admin(), {
      name: "items", kind: "list",
      fields: [{ name: "title", type: "text" }, { name: "price", type: "number" }, { name: "body", type: "text" }],
    });
    const items = await getCollection(admin(), "items");
    // 2,500 entries: 600 share one publishedAt; every 10th has a 20 KB body (the budget shortens those pages); a third have
    // no price; titles repeat, so sort=price,-title has ties that only id breaks.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2499)
       INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at)
       SELECT printf('e_x%011d', (i * 7919) % 2500), ?, NULL, 'published',
              json_patch(json_object('title', printf('T%d', i % 37), 'body', CASE WHEN i % 10 = 0 THEN substr(replace(hex(zeroblob(10000)), '0', 'x'), 1, 20000) ELSE 'b' END),
                         CASE WHEN i % 3 = 0 THEN '{}' ELSE json_object('price', i % 50) END),
              strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', printf('+%d minutes', i % 400)), ?,
              CASE WHEN i < 600 THEN '2026-06-01T00:00:00.000Z' ELSE strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', printf('+%d minutes', i)) END
       FROM n`,
    ).bind(items.id, NOW).run();
    const pub = createCtx(env, "https://cms.test", "public");
    for (const sort of [undefined, "-publishedAt", "price,-title"]) {
      const big: string[] = [];
      let shortened = false;
      for (let offset = 0; ;) {
        const page = await listEntryRecords(pub, "items", { limit: 1000, offset, sort }, items);
        big.push(...page.items.map((e) => e.id));
        if (page.hasMore && page.items.length < 1000) shortened = true;
        if (!page.hasMore) break;
        expect(page.nextOffset).toBe(offset + page.items.length);
        offset = page.nextOffset!;
      }
      const small: string[] = [];
      for (let p = 0; p < 25; p++) {
        const q = buildListQuery(items, { limit: 100, offset: p * 100, sort }, "public", NOW, { budget: null });
        small.push(...(await idsOf(q.sql, q.binds)).slice(0, 100));
      }
      expect(shortened, String(sort)).toBe(true);
      expect(new Set(big).size).toBe(2500);
      expect(big, String(sort)).toEqual(small);
    }
  });
});
