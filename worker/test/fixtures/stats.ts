import { env } from "cloudflare:test";
import { expect } from "vitest";
import { bootstrapSql } from "../../src/core/key-format";
import { api, K } from "./ledger";

const NOW = "2026-12-19T00:00:00.000Z";

type Slug = "s1" | "s2" | "s3" | "s4" | "s5" | "s6";

/**
 * Bootstraps the owner key `K`, the collection `sales` (`title`, `amount` and `qty` numbers, `day` a datetime) and the
 * single collection `about`, with six sales: s1, s2, s3, s5 published; s4 a draft; s6 published, then trashed. s3 has no
 * qty and s5's qty is the text "4" (raw SQL), as left from before the field was a number. Returns the ids by slug.
 */
export async function salesSite(opts: { public?: boolean } = {}): Promise<Record<Slug, string>> {
  await env.DB.exec(await bootstrapSql(K, NOW));
  const create = async (body: unknown) => expect((await api("POST", "/api/collections", { key: K, body })).status).toBe(201);
  await create({
    name: "sales", public: opts.public ?? true,
    fields: [
      { name: "title", type: "text" },
      { name: "amount", type: "number" },
      { name: "qty", type: "number" },
      { name: "day", type: "datetime" },
    ],
  });
  await create({ name: "about", kind: "single", fields: [{ name: "title", type: "text" }] });
  const rows: [Slug, "published" | "draft", number, number | null, string][] = [
    ["s1", "published", 500, 1, "2026-12-01T00:00:00Z"],
    ["s2", "published", 28000, 9, "2026-12-05T00:00:00Z"],
    ["s3", "published", 1500.5, null, "2026-12-10T00:00:00Z"],
    ["s4", "draft", 6999.5, 2, "2026-12-02T00:00:00Z"],
    ["s5", "published", 3000, null, "2026-11-20T00:00:00Z"],
    ["s6", "published", 99999, 1, "2026-12-03T00:00:00Z"],
  ];
  const ids = {} as Record<Slug, string>;
  for (const [slug, status, amount, qty, day] of rows) {
    const data = { title: slug, amount, ...(qty === null ? {} : { qty }), day };
    const res = await api("POST", "/api/sales", { key: K, body: { slug, data, status } });
    expect(res.status).toBe(201);
    ids[slug] = ((await res.json()) as { id: string }).id;
  }
  await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.qty', '4') WHERE id = ?").bind(ids.s5).run();
  expect((await api("DELETE", `/api/sales/${ids.s6}`, { key: K })).status).toBe(204);
  return ids;
}

/** The stats of amount and qty over the published sales (s1, s2, s3, s5). */
export const PUBLISHED = {
  entries: 4,
  stats: {
    amount: { count: 4, sum: 33000.5, avg: 8250.125, min: 500, max: 28000 },
    qty: { count: 2, sum: 10, avg: 5, min: 1, max: 9 },
  },
};

/** The stats of amount and qty over every live sale (status all: s1 to s5). */
export const ALL = {
  entries: 5,
  stats: {
    amount: { count: 5, sum: 40000, avg: 8000, min: 500, max: 28000 },
    qty: { count: 3, sum: 12, avg: 4, min: 1, max: 9 },
  },
};
