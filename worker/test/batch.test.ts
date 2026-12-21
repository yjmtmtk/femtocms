import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { batchReads, saveEntries } from "../src/core/batch";
import { createCtx } from "../src/core/context";
import { createEntry, updateEntry } from "../src/core/entries";
import { FemtoError } from "../src/core/errors";
import type { Env } from "../src/env";
import { app } from "../src/index";
import { holdWrite } from "./fixtures/held-db";
import { rowsDb } from "./fixtures/rows-db";
import { paidEnv } from "./fixtures/plan";
import { userKey } from "./fixtures/users";
import { json } from "./fixtures/http";

// POST /api/<collection>/batch: all or nothing, the single writes' rules per item.

const exec = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

let admin: string;
let editor: string;
let contributor: string;
let reader: string;
let maker: string; // a published maker
let draftMaker: string;

function send(key: string | null, method: string, path: string, body?: unknown, e: Env = env as unknown as Env, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (key) h.Authorization = `Bearer ${key}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const init = { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) };
  return Promise.resolve(app.request(`https://cms.test${path}`, init, e, exec()));
}
const batch = (key: string | null, items: unknown, e?: Env) => send(key, "POST", "/api/products/batch", { items }, e);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ok = async (res: Response): Promise<any> => {
  const body = await json(res);
  expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
const create = async (data: Record<string, unknown>, extra: Record<string, unknown> = {}, key = admin, collection = "products") =>
  (await ok(await send(key, "POST", `/api/${collection}`, { data, ...extra }))) as { id: string; slug: string | null };
const row = (id: string) => env.DB.prepare("SELECT * FROM entries WHERE id = ?").bind(id).first<Record<string, unknown>>();
const revisions = async (id: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_revisions WHERE entry_id = ?").bind(id).first<{ n: number }>())!.n;
/** Everything a batch could write. */
const snapshot = async () => ({
  entries: (await env.DB.prepare("SELECT * FROM entries ORDER BY id").all()).results,
  revisions: (await env.DB.prepare("SELECT * FROM entry_revisions ORDER BY id").all()).results,
  former: (await env.DB.prepare("SELECT * FROM entry_former_slugs ORDER BY slug").all()).results,
  updated: (await env.DB.prepare("SELECT MAX(updated_at) AS m FROM entries").first<{ m: string }>())!.m,
});

const FIX_HINT = "Fix the items listed in error.items (index counts from 0) and send the whole batch again.";
const TRASH_HINT = "That slug is held by an entry in the trash. Use a different slug, or restore that entry (trash restore <id>, or restore_from_trash over MCP) and change its slug. Emptying the trash also frees it, but only a manager or admin can, and it deletes everything in the trash.";

beforeEach(async () => {
  admin = await userKey("admin", "boss");
  editor = await userKey("editor", "ed");
  contributor = await userKey("contributor", "co");
  reader = await userKey("reader", "re");
  await ok(await send(admin, "POST", "/api/collections", { name: "makers", fields: [{ name: "name", type: "text" }] }));
  await ok(await send(admin, "POST", "/api/collections", {
    name: "products",
    fields: [
      { name: "title", type: "text", required: true }, { name: "code", type: "text", unique: true },
      { name: "price", type: "number" }, { name: "body", type: "markdown" },
      { name: "maker", type: "reference", collection: "makers" },
    ],
  }));
  await ok(await send(admin, "POST", "/api/collections", { name: "site", kind: "single", fields: [{ name: "catch", type: "text" }] }));
  maker = (await create({ name: "live" }, { status: "published" }, admin, "makers")).id;
  draftMaker = (await create({ name: "draft" }, {}, admin, "makers")).id;
});

describe("batch writes", () => {
  it("creates and updates in one call", async () => {
    const a = await create({ title: "A", price: 1 }, { slug: "p-1" });
    const out = await ok(await batch(editor, [
      { id: a.id, data: { price: 2 } },
      { slug: "p-2", create: true, data: { title: "B", code: "B-1", price: 5 } },
    ]));
    expect(out.items).toEqual([
      { id: a.id, slug: "p-1", result: "updated", status: "draft" },
      { id: expect.stringMatching(/^e_/), slug: "p-2", result: "created", status: "draft" },
    ]);
    expect(out.warnings).toEqual([]);
    expect(JSON.parse(String((await row(a.id))!.data))).toEqual({ title: "A", price: 2 });
    const b = (await row(out.items[1].id))!;
    expect(JSON.parse(String(b.data))).toEqual({ title: "B", code: "B-1", price: 5 });
    expect(b.slug).toBe("p-2");
    expect(b.created_by).toBe("u_ed");
    const byGet = await ok(await send(admin, "GET", `/api/products/p-2`));
    expect(byGet.createdBy).toBe("ed");
  });

  it("slug without create is not_found, and nothing is written", async () => {
    const a = await create({ title: "A" }, { slug: "p-1" });
    const before = await snapshot();
    const res = await batch(admin, [{ id: a.id, data: { price: 1 } }, { slug: "p-2001", data: { price: 2 } }]);
    expect(res.status).toBe(422);
    const { error } = await json(res);
    expect(error).toMatchObject({
      code: "validation_failed", message: "1 of 2 items cannot be saved, so nothing was saved", hint: FIX_HINT,
    });
    expect(error.items).toEqual([{
      index: 1, code: "not_found", message: 'Entry "p-2001" not found in collection "products"',
      hint: 'No entry has the slug "p-2001". To create a new entry with it, add "create": true to the item.',
    }]);
    expect(error.issues).toEqual([{ path: "items[1]", message: error.items[0].hint }]);
    expect(await snapshot()).toEqual(before);

    // A former slug: the hint also names the entry that had it.
    await ok(await send(admin, "PATCH", `/api/products/${a.id}`, { slug: "p-1b" }));
    const former = await json(await batch(admin, [{ slug: "p-1", data: { price: 3 } }]));
    expect(former.error.items[0].code).toBe("not_found");
    expect(former.error.items[0].hint).toContain('No entry has the slug "p-1". To create a new entry with it, add "create": true to the item.');
    expect(former.error.items[0].hint).toContain(a.id);
  });

  it("create upserts by slug", async () => {
    const a = await create({ title: "A", price: 1 }, { slug: "held" });
    const moved = await create({ title: "M" }, { slug: "old" });
    await ok(await send(admin, "PATCH", `/api/products/${moved.id}`, { slug: "new" }));
    const out = await ok(await batch(admin, [
      { slug: "fresh", create: true, data: { title: "F" } },
      { slug: "held", create: true, data: { price: 9 } },
      { slug: "old", create: true, data: { title: "O" } },
    ]));
    expect(out.items.map((i: { result: string }) => i.result)).toEqual(["created", "updated", "created"]);
    expect(out.items[1].id).toBe(a.id);
    expect(out.items[2].id).not.toBe(moved.id);
    expect((await ok(await send(admin, "GET", "/api/products/old"))).id).toBe(out.items[2].id);
    expect(JSON.parse(String((await row(a.id))!.data))).toEqual({ title: "A", price: 9 });

    // A slug held by an entry in the trash.
    const t = await create({ title: "T" }, { slug: "binned" });
    expect((await send(admin, "DELETE", `/api/products/${t.id}`)).status).toBe(204);
    for (const item of [{ slug: "binned", create: true, data: { title: "X" } }, { slug: "binned", data: { title: "X" } }]) {
      const { error } = await json(await batch(admin, [item]));
      expect(error.items).toEqual([{
        index: 0, code: "conflict", message: 'slug "binned" is already in use in collection "products"', hint: TRASH_HINT,
      }]);
    }
  });

  it("create with id is refused; create must be a boolean", async () => {
    const a = await create({ title: "A" });
    const { error } = await json(await batch(admin, [{ id: a.id, create: true, data: { price: 1 } }]));
    expect(error.items).toEqual([{
      index: 0, code: "bad_request", message: "create cannot be used with id", hint: 'To create an entry, name it by slug with "create": true.',
    }]);
    const yes = await json(await batch(admin, [{ slug: "s", create: "yes", data: { title: "S" } }]));
    expect(yes.error.items[0]).toMatchObject({ index: 0, code: "validation_failed" });
    expect(yes.error.issues.map((i: { path: string }) => i.path)).toEqual(["items[0].create"]);
    // false is the same as leaving it out.
    const no = await json(await batch(admin, [{ slug: "s", create: false, data: { title: "S" } }]));
    expect(no.error.items[0].code).toBe("not_found");
  });

  it("resending the same batch changes nothing", async () => {
    const a = await create({ title: "A", price: 1 }, { slug: "a" });
    const items = [
      { id: a.id, data: { price: 2 }, status: "published" },
      { slug: "n", create: true, data: { title: "N", code: "N-1" } },
    ];
    await ok(await batch(admin, items));
    const before = await snapshot();
    const m = rowsDb(env.DB);
    const out = await ok(await batch(admin, items, { ...(env as unknown as Env), DB: m.db }));
    expect(out.items.map((i: { result: string }) => i.result)).toEqual(["unchanged", "unchanged"]);
    expect(out.items[0]).toMatchObject({ id: a.id, slug: "a", status: "published" });
    expect(await snapshot()).toEqual(before);
    expect(m.total().written).toBe(0);
    expect(m.trips.flat().some((s) => /^(INSERT|UPDATE|DELETE)/.test(s.sql))).toBe(false);
  });

  it("merge equals PATCH, create equals POST, status equals publish and unpublish", async () => {
    const twin = async () => create({ title: "T", price: 1, body: "x" });
    const [p, b] = [await twin(), await twin()];
    const patch = { data: { price: 3, body: null }, slug: "renamed" };
    await ok(await send(admin, "PATCH", `/api/products/${p.id}`, patch));
    await ok(await batch(admin, [{ id: b.id, ...patch, slug: "renamed-b" }]));
    const [rp, rb] = [(await row(p.id))!, (await row(b.id))!];
    expect(rb.data).toBe(rp.data);
    expect(await revisions(b.id)).toBe(await revisions(p.id));

    // Errors: the item's error is the single write's.
    for (const bad of [{ data: { price: "12,00" } }, { data: { maker: "e_000000000000" } }, { slug: "Bad Slug" }, { data: [1] }]) {
      const single = (await json(await send(admin, "PATCH", `/api/products/${p.id}`, bad))).error;
      const item = (await json(await batch(admin, [{ id: b.id, ...bad }]))).error.items[0];
      expect(item, JSON.stringify(bad)).toEqual({ index: 0, ...single });
    }

    // Create vs POST.
    const posted = await create({ title: "C", code: "C-1", maker });
    const made = (await ok(await batch(admin, [{ slug: "c-2", create: true, data: { title: "C", code: "C-2", maker } }]))).items[0];
    const [rpost, rmade] = [(await row(posted.id))!, (await row(made.id))!];
    expect(JSON.parse(String(rmade.data))).toEqual({ ...JSON.parse(String(rpost.data)), code: "C-2" });
    expect(rmade.status).toBe(rpost.status);

    // status "published" vs publish_entry, "draft" vs unpublish_entry.
    await ok(await send(admin, "POST", `/api/products/${p.id}/publish`));
    await ok(await batch(admin, [{ id: b.id, status: "published" }]));
    const [pp, pb] = [(await row(p.id))!, (await row(b.id))!];
    expect(pb.status).toBe("published");
    expect(pb.published_at).not.toBeNull();
    expect(await revisions(b.id)).toBe(await revisions(p.id));
    await ok(await send(admin, "POST", `/api/products/${p.id}/unpublish`));
    await ok(await batch(admin, [{ id: b.id, status: "draft" }]));
    const [up, ub] = [(await row(p.id))!, (await row(b.id))!];
    expect(ub.status).toBe("draft");
    expect(ub.published_at).toBe(pb.published_at);
    expect(up.published_at).toBe(pp.published_at);
    expect(await revisions(b.id)).toBe(await revisions(p.id));

    // A publish error is publish_entry's.
    const [q, r] = [await create({ price: 1 }), await create({ price: 1 })];
    const single = (await json(await send(admin, "POST", `/api/products/${q.id}/publish`))).error;
    const item = (await json(await batch(admin, [{ id: r.id, status: "published" }]))).error.items[0];
    expect(item).toEqual({ index: 0, ...single });
  });

  it("data and status in one item is one save", async () => {
    const [p, b] = [await create({ title: "T", price: 1 }), await create({ title: "T", price: 1 })];
    await ok(await send(admin, "POST", `/api/products/${p.id}/review`));
    await ok(await send(admin, "POST", `/api/products/${b.id}/review`));
    await ok(await send(admin, "PATCH", `/api/products/${p.id}`, { data: { price: 2 } }));
    await ok(await send(admin, "POST", `/api/products/${p.id}/publish`));
    await ok(await batch(admin, [{ id: b.id, data: { price: 2 }, status: "published" }]));
    const [rp, rb] = [(await row(p.id))!, (await row(b.id))!];
    expect(rb.data).toBe(rp.data);
    expect(rb.status).toBe("published");
    expect(rb.review_requested_at).toBeNull();
    expect(rp.review_requested_at).toBeNull();
    expect(await revisions(b.id)).toBe(1);
    expect(await revisions(p.id)).toBe(2);

    // A missing required field fails a combined publish item, not a combined draft item.
    const d = await create({ price: 1 });
    const failed = (await json(await batch(admin, [{ id: d.id, data: { price: 2 }, status: "published" }]))).error.items[0];
    expect(failed).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "data.title" })] });
    expect((await ok(await batch(admin, [{ id: d.id, data: { price: 2 }, status: "draft" }]))).items[0].result).toBe("updated");

    // "draft" with data on a published entry equals PATCH then unpublish, with one revision.
    const [x, y] = [await create({ title: "X" }, { status: "published" }), await create({ title: "X" }, { status: "published" })];
    await ok(await send(admin, "PATCH", `/api/products/${x.id}`, { data: { price: 7 } }));
    await ok(await send(admin, "POST", `/api/products/${x.id}/unpublish`));
    await ok(await batch(admin, [{ id: y.id, data: { price: 7 }, status: "draft" }]));
    const [rx, ry] = [(await row(x.id))!, (await row(y.id))!];
    expect(ry.data).toBe(rx.data);
    expect(ry.status).toBe("draft");
    expect(ry.published_at).not.toBeNull();
    expect(await revisions(y.id)).toBe(1);

    // Errors in PATCH order, then the publish checks.
    const e = await create({ title: "E" });
    const order = (await json(await batch(admin, [{
      id: e.id, data: { price: "x" }, status: "published", unpublishAt: "2020-01-01T00:00:00Z",
    }]))).error.items[0];
    expect(order.issues.map((i: { path: string }) => i.path)).toEqual(["data.price"]);
    const late = (await json(await batch(admin, [{
      id: e.id, status: "published", publishedAt: "2019-01-01T00:00:00Z", unpublishAt: "2020-01-01T00:00:00Z",
    }]))).error.items[0];
    expect(late.issues).toEqual([expect.objectContaining({ path: "unpublishAt", message: "has already passed (2020-01-01T00:00:00.000Z)" })]);
  });

  it("one invalid item saves nothing", async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await create({ title: `T${i}`, price: i }, { slug: `s-${i}` })).id);
    const before = await snapshot();
    const items = ids.map((id, i) => ({ id, data: { price: i + 10 }, ...(i === 1 ? { slug: "moved" } : {}) }));
    items[3] = { id: ids[3]!, data: { price: "12,00" } } as never;
    const res = await batch(admin, [...items, { slug: "new", create: true, data: { title: "N" } }]);
    expect(res.status).toBe(422);
    const { error } = await json(res);
    expect(error.message).toBe("1 of 6 items cannot be saved, so nothing was saved");
    expect(error.items.map((i: { index: number }) => i.index)).toEqual([3]);
    expect(error.issues.every((i: { path: string }) => i.path.startsWith("items[3]"))).toBe(true);
    expect(await snapshot()).toEqual(before);
  });

  it("permissions per item", async () => {
    const own = await create({ title: "Own" }, {}, contributor);
    const other = await create({ title: "Other" }, {}, editor);
    const live = await create({ title: "Live" }, { status: "published" });
    expect((await ok(await batch(contributor, [{ id: own.id, data: { price: 1 } }, { slug: "c-new", create: true, data: { title: "C" } }])))
      .items.map((i: { result: string }) => i.result)).toEqual(["updated", "created"]);
    // Another's draft is not there for a contributor (that item's not_found); the rest are refused.
    for (const [item, code] of [
      [{ id: other.id, data: { price: 1 } }, "not_found"], [{ id: live.id, data: { price: 1 } }, "forbidden"],
      [{ id: own.id, status: "published" }, "forbidden"],
      [{ slug: "c-pub", create: true, data: { title: "P" }, status: "published" }, "forbidden"],
    ] as const) {
      const before = await snapshot();
      const res = await batch(contributor, [{ slug: "c-other", create: true, data: { title: "O" } }, item]);
      expect(res.status, JSON.stringify(item)).toBe(422);
      const { error } = await json(res);
      expect(error.items).toEqual([expect.objectContaining({ index: 1, code })]);
      expect(await snapshot()).toEqual(before);
    }
    // The batch itself: readers 403, the public 401, before the collection is named.
    for (const path of ["/api/products/batch", "/api/nothing/batch"]) {
      const r = await send(reader, "POST", path, { items: [{ id: own.id, data: {} }] });
      expect(r.status).toBe(403);
      expect((await json(r)).error.code).toBe("forbidden");
      const p = await send(null, "POST", path, { items: [{ id: own.id, data: {} }] });
      expect(p.status).toBe(401);
    }
    const unknown = await send(admin, "POST", "/api/nothing/batch", { items: [{ id: own.id, data: {} }] });
    expect(unknown.status).toBe(404);
  });

  it("a request with no key is refused before its body is read", async () => {
    let pulled = false;
    const body = new ReadableStream({
      pull(c) {
        pulled = true;
        c.error(new Error("the body was read"));
      },
    }, { highWaterMark: 0 }); // pulled only when someone reads it
    const init = { method: "POST", headers: { "Content-Type": "application/json" }, body, duplex: "half" } as RequestInit;
    const res = await app.request("https://cms.test/api/products/batch", init, env, exec());
    expect(res.status).toBe(401);
    expect((await json(res)).error).toEqual({
      code: "unauthorized", message: "Authentication required", hint: "Send the header Authorization: Bearer <API key>.",
    });
    expect(pulled).toBe(false);
    // The same answer a keyless request with a body gets.
    const plain = await send(null, "POST", "/api/products/batch", { items: [{ slug: "a", create: true, data: {} }] });
    expect((await json(plain)).error).toEqual({
      code: "unauthorized", message: "Authentication required", hint: "Send the header Authorization: Bearer <API key>.",
    });
  });

  it("unique values", async () => {
    const a = await create({ title: "A", code: "A-1" }, { slug: "a" });
    const b = await create({ title: "B", code: "B-1" }, { slug: "b" });
    // Inside the batch: both items are flagged.
    const dup = (await json(await batch(admin, [
      { slug: "x1", create: true, data: { title: "1", code: "Z" } },
      { slug: "x2", create: true, data: { title: "2" } },
      { slug: "x3", create: true, data: { title: "3" } },
      { slug: "x4", create: true, data: { title: "4" } },
      { slug: "x5", create: true, data: { title: "5", code: "Z" } },
    ]))).error;
    expect(dup.items.map((i: { index: number }) => i.index)).toEqual([0, 4]);
    expect(dup.items[0].issues).toEqual([{
      path: "data.code", message: "already used by another item of this batch (items[4])", expected: "a value no other entry has", received: "Z",
    }]);
    expect(dup.items[1].issues[0].message).toBe("already used by another item of this batch (items[0])");
    // Held by another entry: today's message.
    const held = (await json(await batch(admin, [{ slug: "x", create: true, data: { title: "X", code: "A-1" } }]))).error.items[0];
    expect(held).toMatchObject({ code: "validation_failed", issues: [{ path: "data.code", message: "already used by another entry" }] });
    expect(held.hint).toContain(a.id);
    // A swap is refused with the two-batch hint.
    const swap = (await json(await batch(admin, [{ id: a.id, data: { code: "B-1" } }, { id: b.id, data: { code: "A-1" } }]))).error;
    expect(swap.items.map((i: { index: number }) => i.index)).toEqual([0, 1]);
    expect(swap.items[0].hint).toContain("two batches");
    const slugSwap = (await json(await batch(admin, [{ id: a.id, slug: "b" }, { id: b.id, slug: "a" }]))).error;
    expect(slugSwap.items.map((i: { code: string }) => i.code)).toEqual(["conflict", "conflict"]);
    expect(slugSwap.items[0].hint).toContain("two batches");
  });

  it("two items that end with the same slug are both refused", async () => {
    const a = await create({ title: "A" }, { slug: "x" });
    const b = await create({ title: "B" }, { slug: "y" });
    for (const items of [
      [{ slug: "x", data: { price: 1 } }, { id: b.id, slug: "x" }],
      [{ slug: "z", create: true, data: { title: "Z" } }, { id: b.id, slug: "z" }],
      [{ id: a.id, slug: "w" }, { id: b.id, slug: "w" }],
    ]) {
      const before = await snapshot();
      const { error } = await json(await batch(admin, items));
      expect(error.items.map((i: { index: number }) => i.index), JSON.stringify(items)).toEqual([0, 1]);
      expect(error.items[0].issues).toEqual([expect.objectContaining({ path: "slug", message: "already used by another item of this batch (items[1])" })]);
      expect(error.items[1].issues).toEqual([expect.objectContaining({ path: "slug", message: "already used by another item of this batch (items[0])" })]);
      expect(await snapshot()).toEqual(before);
    }
  });

  it("the batch size follows the plan", async () => {
    for (const n of [0, 26]) {
      const res = await batch(admin, Array.from({ length: n }, (_, i) => ({ slug: `s${i}`, create: true, data: { title: "t" } })));
      expect(res.status).toBe(400);
      expect((await json(res)).error).toEqual({
        code: "bad_request", message: `A batch takes 1 to 25 items (received ${n})`,
        hint: "This site takes up to 25 items per batch. Send them in batches of 25; the CLI's entries batch does this for you.",
      });
    }
    // 25 is fine on Workers Free.
    expect((await ok(await batch(admin, Array.from({ length: 25 }, (_, i) => ({ slug: `s${i}`, create: true, data: { title: "t" } }))))).items).toHaveLength(25);
    const cid = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'products'").first<{ id: string }>())!.id;
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999) " +
        "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at) " +
        "SELECT printf('e_bulk%07d', i), ?, NULL, 'draft', json_object('title', 't', 'price', i), '2026-12-01', '2026-12-01' FROM n",
    ).bind(cid).run();
    const ids = Array.from({ length: 1000 }, (_, i) => `e_bulk${String(i).padStart(7, "0")}`);
    const out = await ok(await batch(admin, ids.map((id, i) => ({ id, data: { price: i * 2 } })), paidEnv()));
    expect(out.items).toHaveLength(1000);
    const { results } = await env.DB.prepare("SELECT id, json_extract(data, '$.price') AS price FROM entries WHERE id LIKE 'e_bulk%' ORDER BY id")
      .all<{ id: string; price: number }>();
    expect(results.map((r) => r.price)).toEqual(ids.map((_, i) => i * 2));
    const over = await batch(admin, [...ids, "e_x"].map((id) => ({ id, data: {} })), paidEnv());
    expect(over.status).toBe(400);
    expect((await json(over)).error).toMatchObject({
      message: "A batch takes 1 to 1000 items (received 1001)",
      hint: "This site takes up to 1000 items per batch. Send them in batches of 1000; the CLI's entries batch does this for you.",
    });
  });

  it("item shape errors", async () => {
    const a = await create({ title: "A" }, { slug: "a" });
    const twice = (await json(await batch(admin, [
      { id: a.id, data: { price: 1 } }, { slug: "zz", create: true, data: { title: "z" } }, { slug: "a", data: { price: 2 } },
    ]))).error;
    expect(twice.items).toEqual([0, 2].map((index) => ({
      index, code: "bad_request", message: "The batch names this entry more than once (items[0], items[2])", hint: "Put the changes into one item.",
    })));
    const neither = (await json(await batch(admin, [{ data: { price: 1 } }]))).error.items[0];
    expect(neither).toMatchObject({ index: 0, code: "bad_request" });
    const stauts = (await json(await batch(admin, [
      { id: a.id }, { id: a.id + "x" }, { slug: "q", create: true, data: { title: "q" } }, { id: a.id, stauts: "published" },
    ]))).error;
    expect(stauts.issues.map((i: { path: string }) => i.path)).toContain("items[3].stauts");
    // A single collection.
    const single = await send(admin, "POST", "/api/site/batch", { items: [{ slug: "s", create: true, data: {} }] });
    expect(single.status).toBe(400);
    expect((await json(single)).error).toEqual({
      code: "bad_request", message: 'Collection "site" is a single collection, so batch cannot be used',
      hint: "For a single collection, use PUT /api/<name>.",
    });
  });

  it("a body over 10 MB is refused", async () => {
    const big = await send(admin, "POST", "/api/products/batch", "{}", undefined, { "Content-Length": String(10 * 1024 * 1024 + 1) });
    expect(big.status).toBe(413);
    const text = JSON.stringify({ items: [{ slug: "b", create: true, data: { title: "x".repeat(10 * 1024 * 1024) } }] });
    const real = await send(admin, "POST", "/api/products/batch", text);
    expect(real.status).toBe(413);
    expect((await json(real)).error.code).toBe("payload_too_large");
  });

  it("malformed items are item errors, not 500s", async () => {
    const a = await create({ title: "A" });
    for (const body of ["not json", "[]", '"x"', JSON.stringify({ items: {} }), JSON.stringify({ items: "x" }), JSON.stringify({})]) {
      const res = await send(admin, "POST", "/api/products/batch", body);
      expect(res.status, body).toBe(400);
      expect((await json(res)).error.code).toBe("bad_request");
    }
    const before = await snapshot();
    const res = await batch(admin, [
      "x", 5, null, [1], { id: a.id, data: [1] }, { id: a.id + "1", data: "s" }, { id: 5 }, { slug: 7, create: true },
      { slug: "ok", create: true, data: 3 }, { id: a.id + "2", status: "live" }, { id: a.id + "3", publishedAt: 5 },
    ]);
    expect(res.status).toBe(422);
    const { error } = await json(res);
    expect(error.items.map((i: { index: number }) => i.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(error.items.slice(0, 4).every((i: { code: string }) => i.code === "validation_failed")).toBe(true);
    expect(error.items[4]).toMatchObject({ code: "validation_failed", issues: [{ path: "data", message: "object required" }] });
    expect(await snapshot()).toEqual(before);
  });

  it("publish and schedule through status", async () => {
    const d = await create({ title: "D" });
    const later = "2030-01-01T00:00:00.000Z";
    await ok(await batch(admin, [{ id: d.id, status: "published", publishedAt: later }]));
    expect((await send(null, "GET", `/api/products/${d.id}`)).status).toBe(404);
    expect((await row(d.id))!.published_at).toBe(later);
    const e = await create({ title: "E" });
    const passed = (await json(await batch(admin, [{
      id: e.id, status: "published", publishedAt: "2019-01-01T00:00:00Z", unpublishAt: "2020-01-01T00:00:00Z",
    }]))).error;
    expect(passed.items[0].issues[0]).toMatchObject({ path: "unpublishAt", message: "has already passed (2020-01-01T00:00:00.000Z)" });
    await ok(await batch(admin, [{ id: e.id, status: "published" }]));
    const published = (await row(e.id))!.published_at;
    await ok(await batch(admin, [{ id: e.id, status: "draft" }]));
    expect((await row(e.id))!).toMatchObject({ status: "draft", published_at: published });
  });

  it("references", async () => {
    const out = await ok(await batch(admin, [
      { slug: "p-1", create: true, data: { title: "1", maker }, status: "published" },
      { slug: "p-2001", create: true, data: { title: "2", maker: draftMaker }, status: "published" },
    ]));
    expect(out.warnings).toEqual([
      `items[1] (p-2001): data.maker points at ${draftMaker}, which the public cannot see (draft), so public pages show nothing for it.`,
    ]);
    // A collection that is not public never warns.
    await ok(await send(admin, "POST", "/api/collections", { name: "inside", public: false, fields: [{ name: "title", type: "text" }, { name: "maker", type: "reference", collection: "makers" }] }));
    const quiet = await ok(await send(admin, "POST", "/api/inside/batch", { items: [{ slug: "i-1", create: true, data: { title: "1", maker: draftMaker }, status: "published" }] }));
    expect(quiet.warnings).toEqual([]);
    const missing = (await json(await batch(admin, [{ slug: "p-3", create: true, data: { title: "3", maker: "e_000000000000" } }]))).error;
    expect(missing.items[0].issues[0]).toMatchObject({ path: "data.maker", message: "referenced entry not found (missing or in trash)" });
    // A reference to an entry the same batch publishes does not warn.
    await ok(await send(admin, "POST", "/api/collections", { name: "lines", fields: [{ name: "of", type: "reference", collection: "lines" }] }));
    const base = await create({}, {}, admin, "lines");
    const same = await ok(await send(admin, "POST", "/api/lines/batch", { items: [
      { slug: "l-1", create: true, data: { of: base.id }, status: "published" }, { id: base.id, status: "published" },
    ] }));
    expect(same.warnings).toEqual([]);
  });
});

describe("batch work stays linear (Workers Free CPU)", () => {
  /** 1,000 draft products e_bulk0000000 … e_bulk0000999 with code K-<i> and price i, written straight into D1. */
  async function thousand() {
    const cid = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'products'").first<{ id: string }>())!.id;
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999) " +
        "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at) " +
        "SELECT printf('e_bulk%07d', i), ?, NULL, 'draft', json_object('title', 't', 'code', 'K-' || i, 'price', i), '2026-12-01', '2026-12-01' FROM n",
    ).bind(cid).run();
    return Array.from({ length: 1000 }, (_, i) => `e_bulk${String(i).padStart(7, "0")}`);
  }

  it("unique values held outside the batch and shared inside it are still found among 1,000 items", async () => {
    const ids = await thousand();
    await create({ title: "Held", code: "HELD" });
    const items = ids.map((id, i) => ({ id, data: { code: i === 10 ? "HELD" : i === 500 || i === 900 ? "DUP" : i === 700 ? "K-701" : `N-${i}` } }));
    const before = await snapshot();
    const res = await batch(admin, items, paidEnv());
    expect(res.status).toBe(422);
    const { error } = await json(res);
    // 700 takes K-701, which entry 701 gives up in the same batch: a swap, refused with the two-batch hint.
    expect(error.items.map((i: { index: number }) => i.index)).toEqual([10, 500, 700, 900]);
    expect(error.items[0].issues[0]).toMatchObject({ path: "data.code", message: "already used by another entry", received: "HELD" });
    expect(error.items[1].issues[0].message).toBe("already used by another item of this batch (items[900])");
    expect(error.items[3].issues[0].message).toBe("already used by another item of this batch (items[500])");
    expect(await snapshot()).toEqual(before);
    // Without those, all 1,000 are saved; 1 and "1" stay different values.
    const fine = ids.map((id, i) => ({ id, data: { code: `N-${i}` } }));
    expect((await ok(await batch(admin, fine, paidEnv()))).items.every((i: { result: string }) => i.result === "updated")).toBe(true);
  });

  it("unchanged items send no statements; a changed one sends its revision, update, assertion, the prune, the definition guard and the log", async () => {
    const ids = (await thousand()).slice(0, 100);
    const m = rowsDb(env.DB);
    const items = ids.map((id, i) => ({ id, data: { price: i === 42 ? 4242 : i } }));
    const out = await ok(await batch(admin, items, { ...paidEnv(), DB: m.db }));
    expect(out.items.filter((i: { result: string }) => i.result === "updated").map((i: { id: string }) => i.id)).toEqual([ids[42]]);
    const write = m.trips.at(-1)!;
    expect(write.map((s) => s.sql.split(" ").slice(0, 3).join(" "))).toEqual([
      "INSERT INTO entry_revisions", "UPDATE entries SET", "SELECT json(CASE WHEN", "WITH cut AS", // the prune (a DELETE)
      "SELECT json_extract('{}', CASE", // the definition guard
      "INSERT INTO activity", "DELETE FROM activity", // the log and its retention
    ]);
    expect(await revisions(ids[42]!)).toBe(1);
    const rev = await env.DB.prepare("SELECT data FROM entry_revisions WHERE entry_id = ?").bind(ids[42]).first<{ data: string }>();
    expect(JSON.parse(rev!.data)).toEqual({ title: "t", code: "K-42", price: 42 });
    // Key order and nesting do not make an item changed.
    expect((await ok(await batch(admin, [{ id: ids[42], data: { price: 4242, title: "t" } }]))).items[0].result).toBe("unchanged");
  });
});

describe("the batch under races", () => {
  const ctxOf = () => createCtx(env, "https://cms.test", "admin");
  const CHANGED = {
    code: "conflict", message: "An entry changed while the batch was being saved, so nothing was saved",
    hint: "Read the entries again and send the batch again.",
  };
  /** 100 entries p-0 … p-99 and a batch that changes every price. */
  async function hundred() {
    const out = await ok(await batch(admin, Array.from({ length: 100 }, (_, i) => ({ slug: `p-${i}`, create: true, data: { title: `T${i}`, price: i } })), paidEnv()));
    return (out.items as { id: string }[]).map((i) => i.id);
  }
  /** Runs `items` through saveEntries with its write batch held until `between` has run. */
  async function race(items: unknown[], between: () => Promise<unknown>) {
    const ctx = ctxOf();
    const reads = await ctx.db.batch(batchReads(ctx.db, "products", items));
    const held = holdWrite(ctx, /^\s*(INSERT INTO entry_revisions|INSERT INTO entries|UPDATE entries)\b/i);
    const saving = saveEntries(held.ctx, "products", items, reads).catch((e: unknown) => e);
    await held.reached;
    await between();
    held.release();
    return saving;
  }

  it("a change between check and write saves nothing", async () => {
    const ids = await hundred();
    const items = ids.map((id, i) => ({ id, data: { price: i + 1000 } }));

    let before = await snapshot();
    const a = await race(items, async () => {
      await updateEntry(ctxOf(), "products", ids[99]!, { data: { title: "theirs" } });
      before = await snapshot();
    });
    expect(a).toBeInstanceOf(FemtoError);
    expect(a).toMatchObject({ ...CHANGED, status: 409 });
    expect((a as FemtoError).items).toEqual([expect.objectContaining({ index: 99, code: "conflict" })]);
    expect(await snapshot()).toEqual(before);

    const withCreate = [...items.slice(0, 99), { slug: "taken", create: true, data: { title: "mine" } }];
    const b = await race(withCreate, async () => {
      await createEntry(ctxOf(), "products", { data: { title: "theirs" }, slug: "taken" });
      before = await snapshot();
    });
    expect(b).toMatchObject({ ...CHANGED, status: 409 });
    expect(await snapshot()).toEqual(before);

    const withCode = [...items.slice(0, 99), { id: ids[99], data: { code: "U-1" } }];
    const c = await race(withCode, async () => {
      await updateEntry(ctxOf(), "products", ids[0]!, { data: { code: "U-1" } });
      before = await snapshot();
    });
    expect(c).toMatchObject({ ...CHANGED, status: 409 });
    expect(await snapshot()).toEqual(before);
  });
});
