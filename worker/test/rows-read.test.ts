import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { seedBigSite } from "./fixtures/big-site";
import { rowsDb } from "./fixtures/rows-db";

// Rows read (meta.rows_read) by the statements of a request on a site the size of the audit's: 3,000 entries, 1,000 media.
// The bounds are local miniflare numbers; real D1 reads about as many or fewer.
const K = "fcms_" + "w".repeat(32);
const exec = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

/** A public GET with its D1 calls measured. */
async function get(path: string) {
  const m = rowsDb(env.DB);
  const res = await app.request(`https://cms.test${path}`, {}, { ...env, DB: m.db }, exec());
  await res.arrayBuffer();
  return { res, m };
}

/** What the page statement of a list read (the trip statement that starts `SELECT * FROM entries WHERE collection_id`). */
function pageRead(m: ReturnType<typeof rowsDb>): number {
  const page = m.trips.flat().filter((s) => s.sql.startsWith("SELECT * FROM entries WHERE collection_id"));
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
