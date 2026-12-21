import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { readStats } from "../src/core/stats";
import { api, K, scopedKey } from "./fixtures/ledger";
import { ALL, PUBLISHED, salesSite } from "./fixtures/stats";
import { json } from "./fixtures/http";

const admin = () => createCtx(env, "https://cms.test", "admin");

describe("readStats", () => {
  it("adds up the published entries by default, and every live entry with status all", async () => {
    await salesSite();
    expect(await readStats(admin(), "sales", { fields: ["amount", "qty"] })).toEqual(PUBLISHED);
    expect(await readStats(admin(), "sales", { fields: ["amount", "qty"], status: "all" })).toEqual(ALL);
    expect(await readStats(admin(), "sales", { fields: ["qty", "amount"] }).then((r) => Object.keys(r.stats))).toEqual(["qty", "amount"]);
  });

  it("only JSON numbers count", async () => {
    // s3 has no qty, s5's qty is the text "4": neither counts, and "4" is not the max. s1's qty becomes a boolean.
    const { s1 } = await salesSite();
    await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.qty', json('true')) WHERE id = ?").bind(s1).run();
    expect((await readStats(admin(), "sales", { fields: ["qty"] })).stats.qty).toEqual({ count: 1, sum: 9, avg: 9, min: 9, max: 9 });
  });

  it("filters like a list", async () => {
    await salesSite();
    const filter = { day: { gte: "2026-12-01", lt: "2026-12-06" } };
    expect(await readStats(admin(), "sales", { fields: ["amount", "qty"], filter })).toEqual({ entries: 2, stats: {
      amount: { count: 2, sum: 28500, avg: 14250, min: 500, max: 28000 }, qty: { count: 2, sum: 10, avg: 5, min: 1, max: 9 } } });
    expect(await readStats(admin(), "sales", { fields: ["amount"], filter: { day: { gte: "2030-01-01" } } }))
      .toEqual({ entries: 0, stats: { amount: { count: 0, sum: 0, avg: null, min: null, max: null } } });
    expect(await readStats(admin(), "sales", { fields: ["amount"], status: "draft" }))
      .toEqual({ entries: 1, stats: { amount: { count: 1, sum: 6999.5, avg: 6999.5, min: 6999.5, max: 6999.5 } } });
  });

  it("a sum past 64-bit integers is still answered", async () => {
    await salesSite();
    expect((await api("POST", "/api/collections", { key: K, body: { name: "big", fields: [{ name: "n", type: "number" }] } })).status).toBe(201);
    for (let i = 0; i < 2; i++) {
      expect((await api("POST", "/api/big", { key: K, body: { data: { n: 9e18 }, status: "published" } })).status).toBe(201);
    }
    expect((await readStats(admin(), "big", { fields: ["n"] })).stats.n).toEqual({ count: 2, sum: 1.8e19, avg: 9e18, min: 9e18, max: 9e18 });
  });

  it("refuses fields it cannot add up", async () => {
    await salesSite();
    const refused = async (fields: string[], message: string, hint?: string) => {
      const e = await readStats(admin(), "sales", { fields }).catch((x) => x);
      expect(e).toMatchObject({ code: "bad_request", message, ...(hint && { hint }) });
    };
    const numbers = "This collection's number fields: amount, qty.";
    await refused([], "stats needs at least one number field", numbers);
    await refused(Array.from({ length: 11 }, () => "amount"), "stats takes at most 10 fields (received 11)", "Ask for the rest in a second read.");
    await refused(["amount", "amount"], '"amount" is named twice in stats', "Name each field once, for example stats=amount,qty.");
    await refused(["nope"], 'There is no field "nope" in sales', numbers);
    await refused(["createdAt"], 'There is no field "createdAt" in sales', numbers);
    await refused(["title"], '"title" is a text field: stats add up number fields only', numbers);
    const single = await readStats(admin(), "about", { fields: ["title"] }).catch((x) => x);
    expect(single).toMatchObject({ code: "bad_request", message: '"about" is a single collection: stats are for lists' });
  });
});

describe("GET ?stats=", () => {
  const get = (q: string, key?: string | null) => api("GET", `/api/sales?${q}`, { key });

  it("answers the stats of what the list would match", async () => {
    await salesSite();
    expect(await json(await get("stats=amount,qty", K))).toEqual(PUBLISHED);
    expect(await json(await get("stats=amount,qty&status=all", K))).toEqual(ALL);
    expect((await json(await get("stats=amount&filter[day][gte]=2026-12-01&filter[day][lt]=2026-12-06", K))).entries).toBe(2);
    expect((await get("stats=amount&_=1", K)).status).toBe(200);
  });

  it("trims the field list", async () => {
    await salesSite();
    expect(await json(await get("stats=amount,%20qty,", K))).toEqual(PUBLISHED);
  });

  it("every other list parameter is refused, naming it", async () => {
    await salesSite();
    for (const q of ["limit=5", "offset=1", "sort=amount", "fields=amount", "expand=x", "total=1", "html=1", "balance=1", "balance=0", "foo=1"]) {
      const name = q.split("=")[0];
      for (const url of [`stats=amount&${q}`, `${q}&stats=amount`]) {
        const res = await get(url, K);
        expect(res.status, url).toBe(400);
        expect((await json(res)).error, url).toMatchObject({ code: "bad_request", message: `"${name}" cannot be used with stats` });
      }
    }
    for (const [q, message] of [["stats=amount&stats=qty", "stats is given twice"], ["stats=", "stats needs at least one number field"],
      ["stats=amount&status=nope", 'Invalid status (received "nope")'], ["stats=amount&filter[nope]=1", 'Field cannot be used in filter: "nope"']]) {
      const res = await get(q!, K);
      expect(res.status, q).toBe(400);
      expect((await json(res)).error.message, q).toBe(message);
    }
    expect((await api("GET", "/api/about?stats=title", { key: K })).status).toBe(400);
  });

  it("visibility is the list's", async () => {
    const { s1, s2 } = await salesSite();
    await env.DB.prepare("UPDATE entries SET published_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").bind(s1).run(); // scheduled
    const visitor = await get("stats=amount&status=published");
    expect(visitor.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect((await json(visitor)).entries).toBe(3); // s2, s3, s5
    expect((await get("stats=amount&status=all")).status).toBe(401); // drafts are for staff: asking is refused
    expect((await json(await get("stats=amount", K))).entries).toBe(4); // staff see the scheduled s1
    expect((await get("stats=amount", K)).headers.get("Cache-Control")).toBe("private, no-store");
    const reader = await scopedKey("reader", "rita", ["sales"]);
    expect((await json(await get("stats=amount", reader))).entries).toBe(3);
    expect((await get("stats=amount&status=all", reader)).status).toBe(403);
    await env.DB.prepare("UPDATE entries SET unpublish_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(s2).run(); // expired
    expect((await json(await get("stats=amount"))).entries).toBe(2); // s3, s5
  });

  it("a private collection is 404 to a visitor, a submitter and a key scoped elsewhere", async () => {
    await salesSite({ public: false });
    expect((await get("stats=amount")).status).toBe(404);
    expect((await get("stats=amount", await scopedKey("submitter", "sam", ["sales"]))).status).toBe(404);
    expect((await get("stats=amount", await scopedKey("reader", "rob", ["about"]))).status).toBe(404);
    expect((await get("stats=amount", await scopedKey("reader", "rita", ["sales"]))).status).toBe(200);
  });
});
