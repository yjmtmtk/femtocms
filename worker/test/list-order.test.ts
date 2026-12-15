import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { createCollection, getCollection } from "../src/core/collections";
import { buildListQuery, type ListParams } from "../src/core/query";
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
          const legacy = q.sql.replace(/ORDER BY .* LIMIT/, `ORDER BY ${legacyOrderBy(sort, { title: "json_extract(data, '$.title')" })} LIMIT`);
          expect(legacy, `${role} ${status} ${sort}`).not.toBe(q.sql); // the 0.15.0 rule really is a different statement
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
