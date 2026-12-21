import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { listMedia } from "../src/core/media";
import { findOpenMedia, HELD_SPLIT_MAX, mediaOpenSql } from "../src/core/media-access";
import { userCtx } from "./fixtures/users";

// 0.37.1: the held list (mediaOpenSql `many`) reads an entry past HELD_SPLIT_MAX in overlapping pieces instead of checking
// it against every file of its collection, and looks up only items shaped like a media id. It must still open exactly what
// the per-file rule (findOpenMedia, instr over each entry) opens.

const admin = () => createCtx(env, "https://cms.test", "admin");
const callers: [string, () => Ctx][] = [
  ["reader", () => userCtx({ "*": "reader" }, "u_a", "a")],
  ["contributor", () => userCtx({ "*": "reader", big: "contributor" }, "u_a", "a")],
];
const FILES = 300;
const idOf = (i: number) => `m_bulk${String(i).padStart(8, "0")}`;
const PREFIX = '{"body":"'; // the stored data of the crafted entries: PREFIX + body + '"}'

/** A published entry of `big` whose stored data is exactly PREFIX + body + '"}'. */
async function entryWithBody(body: string): Promise<void> {
  const e = await createEntry(admin(), "big", { data: { body: "x" }, status: "published" });
  await env.DB.prepare("UPDATE entries SET data = ? WHERE id = ?").bind(`${PREFIX}${body}"}`, e.id).run();
}

/** A body of `length` filler characters with `id` starting at `at` in the stored data (PREFIX counted). */
const bodyWith = (length: number, id: string, at: number): string => {
  const i = at - PREFIX.length;
  return "x".repeat(i) + id + "x".repeat(length - i - id.length);
};

beforeEach(async () => {
  await createCollection(admin(), { name: "big", public: false, fields: [{ name: "body", type: "markdown" }] });
  const rows = Array.from({ length: FILES }, (_, i) => i);
  for (let s = 0; s < rows.length; s += 50) {
    await env.DB.batch(rows.slice(s, s + 50).map((i) =>
      env.DB.prepare(
        "INSERT INTO media (id, filename, mime_type, size, created_at, collection, created_by) VALUES (?, 'f.pdf', 'application/pdf', 1, ?, 'big', 'u_other')",
      ).bind(idOf(i), `2026-12-01T00:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`),
    ));
  }
});

const opensOneByOne = async (ctx: Ctx) => {
  const out: string[] = [];
  for (let i = 0; i < FILES; i++) if (await findOpenMedia(ctx, idOf(i))) out.push(idOf(i));
  return out.sort();
};
/** The ids the open rule for many rows opens (what the media list and the trash list use). */
async function listed(ctx: Ctx): Promise<string[]> {
  const open = mediaOpenSql(ctx, { many: true });
  const r = await env.DB.prepare(`SELECT m.id FROM media m WHERE m.deleted_at IS NULL AND ${open.sql}`).bind(...open.binds).all<{ id: string }>();
  return r.results.map((x) => x.id).sort();
}

/** Rows read by a page of the media list with the open rule for many rows. */
async function pageRows(ctx: Ctx): Promise<number> {
  const open = mediaOpenSql(ctx, { many: true });
  const r = await env.DB.prepare(
    `SELECT m.id FROM media m WHERE m.deleted_at IS NULL AND ${open.sql} ORDER BY m.created_at DESC, m.rowid DESC LIMIT 11`,
  ).bind(...open.binds).all();
  return r.meta.rows_read ?? 0;
}

describe("the held list on entries past HELD_SPLIT_MAX", () => {
  it("opens an id at every place around the pieces' edges, as the per-file rule does", { timeout: 120_000 }, async () => {
    const step = HELD_SPLIT_MAX - 13;
    const places = [
      HELD_SPLIT_MAX - 15, HELD_SPLIT_MAX - 14, HELD_SPLIT_MAX - 13, HELD_SPLIT_MAX - 12, HELD_SPLIT_MAX - 1,
      step + HELD_SPLIT_MAX - 14, step + HELD_SPLIT_MAX - 13, 2 * step + 5,
    ];
    const length = 3 * HELD_SPLIT_MAX;
    for (const [n, at] of places.entries()) await entryWithBody(bodyWith(length, idOf(n), at));
    // The very end of the data, and an entry just past the limit.
    await entryWithBody(bodyWith(length, idOf(20), length + PREFIX.length - 14));
    await entryWithBody(bodyWith(HELD_SPLIT_MAX + 1, idOf(21), HELD_SPLIT_MAX - 8));
    const want = [...places.keys(), 20, 21].map(idOf).sort();
    for (const [name, ctx] of callers) {
      expect(await opensOneByOne(ctx()), name).toEqual(want);
      expect(await listed(ctx()), name).toEqual(want);
    }
    expect((await listMedia(callers[1]![1](), { limit: 1000 })).items.map((m) => m.id).sort()).toEqual(want);
  });

  it("reads rows for the ids the entries hold, not for every file of the collection per entry", { timeout: 120_000 }, async () => {
    await entryWithBody(bodyWith(100, idOf(0), 20));
    const before = await pageRows(callers[1]![1]());
    for (let n = 1; n <= 4; n++) await entryWithBody(bodyWith(HELD_SPLIT_MAX + 1000, idOf(n), 30));
    const after = await pageRows(callers[1]![1]());
    expect(after - before).toBeLessThan(100); // 4 entries x 300 files before 0.37.1
  });

  it("reads at most one row per \"m_\" in an entry full of them, and finds the ids among them", { timeout: 120_000 }, async () => {
    await entryWithBody(bodyWith(100, idOf(0), 20));
    const before = await pageRows(callers[0]![1]());
    const noise = "item_name ".repeat(25_000); // 250,000 characters: two pieces
    await entryWithBody(`${noise.slice(0, HELD_SPLIT_MAX - 20)}${idOf(1)}${noise.slice(HELD_SPLIT_MAX - 20)}${idOf(2)}`);
    const after = await pageRows(callers[0]![1]());
    expect(after - before).toBeLessThan(25_000 + 100);
    expect(await listed(callers[0]![1]())).toEqual([idOf(0), idOf(1), idOf(2)]);
  });
});
