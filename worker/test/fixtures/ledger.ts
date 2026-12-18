import { SELF, env } from "cloudflare:test";
import { expect } from "vitest";
import { bootstrapSql } from "../../src/core/key-format";

/** The owner's key, and the test ledger: `items` (the groups) and `stock` (the lines, a `qty` with a balance by `item`). */
export const K = "fcms_" + "a".repeat(32);
const NOW = "2026-12-19T00:00:00.000Z";

interface Opts { key?: string | null; body?: unknown }

export const api = (method: string, path: string, { key, body }: Opts = {}): Promise<Response> =>
  SELF.fetch(`https://cms.test${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/**
 * Bootstraps the owner key `K`, the public collection `items` (two entries) and the collection `stock` with a ledger on
 * `qty` (by `item` unless `by` is false). Returns the ids of the two items, `a` below `b` in order.
 */
export async function ledgerSite(
  opts: { min?: number; max?: number; public?: boolean; by?: boolean } = {},
): Promise<{ a: string; b: string }> {
  await env.DB.exec(await bootstrapSql(K, NOW));
  const create = async (body: unknown) => expect((await api("POST", "/api/collections", { key: K, body })).status).toBe(201);
  await create({ name: "items", fields: [{ name: "title", type: "text" }] });
  const ids: string[] = [];
  for (const title of ["a", "b"]) {
    const res = await api("POST", "/api/items", { key: K, body: { data: { title }, status: "published" } });
    expect(res.status).toBe(201);
    ids.push(((await res.json()) as { id: string }).id);
  }
  const balance = { ...(opts.by === false ? {} : { by: "item" }), min: opts.min ?? 0, ...(opts.max === undefined ? {} : { max: opts.max }) };
  await create({
    name: "stock", public: opts.public ?? false,
    fields: [
      { name: "item", type: "reference", collection: "items" },
      { name: "qty", type: "number", integer: true, balance },
      { name: "note", type: "text" },
    ],
  });
  const [a, b] = ids.sort();
  return { a, b };
}

/** One line in `stock` (a null `item` leaves the field out). */
export const line = (item: string | null, qty: number, opts: { key?: string; status?: "draft" | "published" } = {}): Promise<Response> =>
  api("POST", "/api/stock", {
    key: opts.key ?? K,
    body: { data: { ...(item === null ? {} : { item }), qty }, ...(opts.status ? { status: opts.status } : {}) },
  });

/** The sum of the live lines (any status, none in the trash) of `item` in `stock`; of the whole collection when null. */
export async function sumOf(item: string | null): Promise<number> {
  const where = "e.collection_id = (SELECT id FROM collections WHERE name = 'stock') AND e.deleted_at IS NULL";
  const row = item === null
    ? await env.DB.prepare(`SELECT COALESCE(SUM(json_extract(e.data, '$.qty')), 0) AS s FROM entries e WHERE ${where}`).first<{ s: number }>()
    : await env.DB.prepare(`SELECT COALESCE(SUM(json_extract(e.data, '$.qty')), 0) AS s FROM entries e WHERE ${where} AND json_extract(e.data, '$.item') = ?`)
      .bind(item).first<{ s: number }>();
  return row!.s;
}

/** A user of `role` limited to `collections`, and a key of it (a submitter's key gets a limit of 1000 a minute). */
export async function scopedKey(role: "reader" | "submitter", name: string, collections: string[]): Promise<string> {
  expect((await api("POST", "/api/users", { key: K, body: { name, role, collections } })).status).toBe(201);
  const res = await api("POST", `/api/users/${name}/keys`, { key: K, body: role === "submitter" ? { limits: ["1000/minute"] } : {} });
  expect(res.status).toBe(201);
  return ((await res.json()) as { key: string }).key;
}
