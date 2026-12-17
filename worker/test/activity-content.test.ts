import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { uploadMedia } from "../src/core/media";
import { pruneMedia } from "../src/core/media-usage";
import { replaceMedia, restoreVersion } from "../src/core/media-versions";
import { emptyTrash, restoreFromTrash, trashCollection, trashEntry, trashMediaMany } from "../src/core/trash";
import { holdWrite } from "./fixtures/held-db";
import { fixtures } from "./fixtures/images";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";

// Trash, restore, empty trash, collection changes and media replace/restore/trash are logged in their own batch.

const KEY = { id: "k_owner", connection: "cli" };
const admin = (): Ctx => ({ ...createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" }), key: KEY });
const mika = (): Ctx => ({ ...userCtx("manager", "u_mika", "mika"), key: { id: "k_mika", connection: "claude.ai" } });
/** A clock 2 days back: what it uploads is old enough for prune. */
const old = (): Ctx => ({ ...admin(), now: () => new Date(Date.now() - 2 * 86400000) });

interface Row {
  id: number; at: string; user_id: string | null; user_name: string | null; key_id: string | null; connection: string | null;
  action: string; target_type: string; target_id: string | null; collection: string | null; label: string | null; detail: string | null;
}
const activity = async () => (await env.DB.prepare("SELECT * FROM activity ORDER BY id").all<Row>()).results;
const clear = () => env.DB.exec("DELETE FROM activity");
const upload = async (ctx: Ctx, filename: string, bytes: Uint8Array = fixtures.png) =>
  (await uploadMedia(ctx, { bytes, filename, mimeType: "image/png" })).id;

beforeEach(async () => {
  await seedUser("u_owner", "owner", "admin");
  await seedUser("u_mika", "mika", "manager");
  await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }, { name: "photo", type: "image" }] });
  await clear();
});

describe("entries in the trash", () => {
  it("trash and restore an entry", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "Hello" } });
    await clear();
    await trashEntry(mika(), "news", e.id);
    await restoreFromTrash(mika(), e.id);
    expect(await activity()).toEqual([
      expect.objectContaining({
        action: "entry.trash", target_type: "entry", target_id: e.id, collection: "news", label: "Hello", detail: null,
        user_id: "u_mika", user_name: "mika", key_id: "k_mika", connection: "claude.ai",
      }),
      expect.objectContaining({ action: "entry.restore", target_type: "entry", target_id: e.id, collection: "news", label: "Hello", detail: null }),
    ]);
  });

  it("a trash that lost a race logs nothing", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "Hello" } });
    await clear();
    const h = holdWrite(mika(), /^\s*UPDATE entries\b/i);
    const trashing = trashEntry(h.ctx, "news", e.id).then(() => null, (err: unknown) => err);
    await h.reached;
    await env.DB.prepare("UPDATE entries SET status = 'published' WHERE id = ?").bind(e.id).run();
    h.release();
    expect(await trashing).toMatchObject({ code: "conflict" });
    expect(await activity()).toEqual([]);
  });
});

describe("collections", () => {
  it("create, update, trash and restore a collection", async () => {
    await createCollection(admin(), { name: "pages", fields: [{ name: "title", type: "text" }] });
    const [created] = await activity().then((rows) => rows.filter((r) => r.collection === "pages"));
    expect(created).toMatchObject({
      action: "collection.create", target_type: "collection", collection: "pages", label: "pages", detail: null,
      user_id: "u_owner", key_id: "k_owner", connection: "cli",
    });
    expect(created!.target_id).toMatch(/^c_/);
    const id = created!.target_id!;
    await clear();

    await updateCollection(admin(), "pages", { fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }] });
    await updateCollection(admin(), "pages", {
      label: "Pages", fields: [{ name: "headline", type: "text", renamedFrom: "title" }, { name: "body", type: "markdown" }],
    });
    expect(await activity()).toEqual([
      expect.objectContaining({ action: "collection.update", target_id: id, collection: "pages", label: "pages", detail: '{"changed":["fields"]}' }),
      expect.objectContaining({
        action: "collection.update", target_id: id,
        detail: JSON.stringify({ changed: ["label", "fields"], renamed: [{ from: "title", to: "headline" }] }),
      }),
    ]);
    await clear();

    const keep = await createEntry(admin(), "pages", { data: { headline: "A" } });
    await createEntry(admin(), "pages", { data: { headline: "B" } });
    const gone = await createEntry(admin(), "pages", { data: { headline: "C" } });
    await trashEntry(admin(), "pages", gone.id);
    await clear();
    await trashCollection(admin(), "pages");
    expect(await activity()).toEqual([
      expect.objectContaining({ action: "collection.trash", target_type: "collection", target_id: id, collection: "pages", label: "pages", detail: '{"entries":2}' }),
    ]);
    await restoreFromTrash(admin(), id);
    expect((await activity())[1]).toMatchObject({
      action: "collection.restore", target_type: "collection", target_id: id, collection: "pages", label: "pages", detail: '{"entries":2}',
    });
    expect(await activity()).toHaveLength(2);
    expect(keep.id).toMatch(/^e_/);
  });

  it("an unchanged collection update logs nothing", async () => {
    await createCollection(admin(), {
      name: "pages", label: "Pages", description: "Static pages", href: "https://x.test/{slug}", fields: [{ name: "title", type: "text" }],
    });
    await clear();
    await updateCollection(admin(), "pages", { label: "Pages", fields: [{ name: "title", type: "text" }] });
    await updateCollection(admin(), "pages", { description: "Static pages", href: "https://x.test/{slug}", public: true, kind: "list" });
    await updateCollection(admin(), "pages", {});
    expect(await activity()).toEqual([]);
  });
});

describe("media", () => {
  it("media replace, restore version, trash, prune and restore", async () => {
    const m = await upload(admin(), "a.png");
    const m2 = await upload(admin(), "two.png");
    const unused = await upload(old(), "old.png");
    expect(await activity()).toEqual([]); // uploads are not logged

    await replaceMedia(admin(), m, { bytes: fixtures.gif, filename: "b.gif" });
    expect((await activity())[0]).toMatchObject({
      action: "media.replace", target_type: "media", target_id: m, collection: null, label: "b.gif", detail: '{"version":2}',
      user_id: "u_owner", key_id: "k_owner",
    });
    await restoreVersion(admin(), m, 1);
    expect((await activity())[1]).toMatchObject({
      action: "media.restore_version", target_id: m, label: "a.png", detail: '{"version":3,"from":1}',
    });
    await clear();

    await trashMediaMany(admin(), [m, m2]);
    expect((await activity()).map((r) => [r.action, r.target_type, r.target_id, r.label, r.detail]).sort()).toEqual([
      ["media.trash", "media", m, "a.png", null], ["media.trash", "media", m2, "two.png", null],
    ].sort());
    await clear();

    expect((await pruneMedia(admin(), {})).count).toBe(1);
    expect(await activity()).toEqual([]);
    expect((await pruneMedia(admin(), { apply: true })).count).toBe(1);
    expect(await activity()).toEqual([
      expect.objectContaining({ action: "media.trash", target_type: "media", target_id: unused, label: "old.png", detail: '{"prune":true}' }),
    ]);
    await clear();

    await restoreFromTrash(admin(), m);
    expect(await activity()).toEqual([
      expect.objectContaining({ action: "media.restore", target_type: "media", target_id: m, collection: null, label: "a.png", detail: null }),
    ]);
  });

  it("a long filename is logged as its first 200 characters", async () => {
    const name = `${"f".repeat(250)}.png`;
    const m = await upload(admin(), name);
    await trashMediaMany(admin(), [m]);
    await restoreFromTrash(admin(), m);
    await replaceMedia(admin(), m, { bytes: fixtures.gif, filename: `${"g".repeat(250)}.gif` });
    await trashMediaMany(admin(), [m]);
    await emptyTrash(admin());
    const labels = (await activity()).map((r) => r.label!.length);
    expect(labels).toEqual([200, 200, 200, 200, 200]);
  });

  it("a refused media move logs nothing", async () => {
    const used = await upload(admin(), "used.png");
    const free = await upload(admin(), "free.png");
    await createEntry(admin(), "news", { data: { title: "x", photo: used } });
    await clear();
    await expect(trashMediaMany(admin(), [used, free])).rejects.toMatchObject({ code: "conflict" });
    await expect(replaceMedia(admin(), used, { bytes: new TextEncoder().encode("pdf"), filename: "a.pdf" }))
      .rejects.toMatchObject({ code: "bad_request" });
    expect(await activity()).toEqual([]);
  });
});

describe("empty trash", () => {
  it("emptying the trash logs every item it deletes, entries of a trashed collection too", async () => {
    await createCollection(admin(), { name: "pages", fields: [{ name: "title", type: "text" }] });
    const x = await createEntry(admin(), "news", { data: { title: "X" } });
    const p1 = await createEntry(admin(), "pages", { data: { title: "About" } });
    const p2 = await createEntry(admin(), "pages", { slug: "contact", data: {} });
    const m = await upload(admin(), "m.png");
    await trashEntry(admin(), "news", x.id);
    await trashCollection(admin(), "pages");
    await trashMediaMany(admin(), [m]);
    const pages = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'pages'").first<{ id: string }>())!.id;
    await clear();

    expect(await emptyTrash(mika())).toEqual({ deleted: 3 });
    const rows = await activity();
    expect(rows.map((r) => [r.target_type, r.target_id, r.collection, r.label]).sort()).toEqual([
      ["collection", pages, "pages", "pages"],
      ["entry", p1.id, "pages", "About"],
      ["entry", p2.id, "pages", "contact"],
      ["entry", x.id, "news", "X"],
      ["media", m, null, "m.png"],
    ].sort());
    expect(rows.every((r) => r.action === "trash.empty" && r.user_id === "u_mika" && r.user_name === "mika" &&
      r.key_id === "k_mika" && r.detail === null)).toBe(true);
    expect(await env.DB.prepare("SELECT 1 FROM entries WHERE id = ?").bind(x.id).first()).toBeNull();
  });

  it("an entry's history is still found by its id after the trash is emptied", async () => {
    const x = await createEntry(admin(), "news", { data: { title: "X" } });
    await clear();
    await trashEntry(admin(), "news", x.id);
    await emptyTrash(mika());
    const { results } = await env.DB.prepare("SELECT action FROM activity WHERE target_id = ? ORDER BY id").bind(x.id).all<{ action: string }>();
    expect(results.map((r) => r.action)).toEqual(["entry.trash", "trash.empty"]);
  });

  it("emptying an empty trash logs nothing", async () => {
    await clear();
    expect(await emptyTrash(mika())).toEqual({ deleted: 0 });
    expect(await activity()).toEqual([]);
  });
});
