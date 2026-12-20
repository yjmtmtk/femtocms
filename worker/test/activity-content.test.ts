import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { updateMedia, uploadMedia, uploadMediaBase64 } from "../src/core/media";
import { copyMedia } from "../src/core/media-upload";
import { pruneMedia } from "../src/core/media-usage";
import { restoreVersion } from "../src/core/media-versions";
import { replaceMedia } from "../src/core/media-upload";
import { deleteMediaForGood, trashMediaMany } from "../src/core/media-delete";
import { emptyTrash, restoreFromTrash, trashCollection, trashEntry } from "../src/core/trash";
import { holdWrite } from "./fixtures/held-db";
import { fixtures } from "./fixtures/images";
import { ORIGIN, seedUser, testKey, userCtx } from "./fixtures/users";

// Trash, restore, empty trash, collection changes and media replace/restore/trash are logged in their own batch.

const KEY = testKey("k_owner", "cli");
const admin = (): Ctx => ({ ...createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" }), key: KEY });
const mika = (): Ctx => ({ ...userCtx("manager", "u_mika", "mika"), key: testKey("k_mika", "claude.ai") });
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
    expect((await activity()).map((r) => [r.action, r.target_id])).toEqual([["media.upload", m], ["media.upload", m2], ["media.upload", unused]]);
    await clear();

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

  it("every media row records the file's collection (NULL for a public file)", async () => {
    await createCollection(admin(), { name: "intake", public: false, fields: [{ name: "doc", type: "file" }] });
    const priv = async (ctx: Ctx, filename: string) =>
      (await uploadMedia(ctx, { bytes: fixtures.png, filename, mimeType: "image/png" }, { private: "intake" })).id;
    const pub = await upload(admin(), "pub.png");
    const p1 = await priv(admin(), "p1.png");
    const p2 = await priv(admin(), "p2.png");
    const p3 = await priv(admin(), "p3.png");
    const unused = await priv(old(), "old.png");
    await clear();
    const logged = async () => (await activity()).map((r) => [r.action, r.target_id, r.collection]);

    const copy = (await copyMedia(admin(), pub, { private: "intake" })).id;
    const publicCopy = (await copyMedia(admin(), p3, { private: false })).id;
    await replaceMedia(admin(), p1, { bytes: fixtures.gif, filename: "b.gif" });
    await restoreVersion(admin(), p1, 1);
    await updateMedia(admin(), p3, { private: false }); // the collection it leaves
    expect(await logged()).toEqual([
      ["media.copy", copy, "intake"], ["media.copy", publicCopy, null], ["media.replace", p1, "intake"],
      ["media.restore_version", p1, "intake"], ["media.update", p3, "intake"],
    ]);
    await clear();

    await trashMediaMany(admin(), [p1]);
    await restoreFromTrash(admin(), p1);
    expect((await pruneMedia(admin(), { apply: true })).items.map((i) => i.id)).toEqual([unused]);
    await trashMediaMany(admin(), [p2]);
    expect(await logged()).toEqual([
      ["media.trash", p1, "intake"], ["media.restore", p1, "intake"], ["media.trash", unused, "intake"], ["media.trash", p2, "intake"],
    ]);
    await clear();

    await emptyTrash(admin());
    expect((await logged()).sort()).toEqual([["trash.empty", p2, "intake"], ["trash.empty", unused, "intake"]].sort());
    await clear();

    await deleteMediaForGood(admin(), [copy]); // the collection is read before the row goes
    await trashMediaMany(admin(), [pub]);
    await restoreFromTrash(admin(), pub);
    expect(await logged()).toEqual([["media.delete", copy, "intake"], ["media.trash", pub, null], ["media.restore", pub, null]]);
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
    expect(labels).toEqual([200, 200, 200, 200, 200, 200]); // upload, trash, restore, replace, trash, empty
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

describe("uploads and alt text", () => {
  const logged = async () => (await activity()).map((r) => [r.action, r.target_id, r.collection, r.label, r.detail]);
  const bytes = (n: number) => new Uint8Array([...fixtures.png, n]); // a different file each time, so none is a duplicate

  it("a raw and a base64 upload log media.upload with the file's collection (public: by file name; private: by id)", async () => {
    await createCollection(admin(), { name: "intake", public: false, fields: [{ name: "doc", type: "file" }] });
    await clear();
    const raw = await upload(admin(), "raw.png", bytes(1));
    const b64 = (await uploadMediaBase64(admin(), { base64: btoa(String.fromCharCode(...bytes(2))), filename: "b64.png", mimeType: "image/png" })).id;
    const priv = (await uploadMedia(admin(), { bytes: bytes(3), filename: "secret-name.png", mimeType: "image/png" }, { private: "intake" })).id;
    expect(await logged()).toEqual([
      ["media.upload", raw, null, "raw.png", null], ["media.upload", b64, null, "b64.png", null], ["media.upload", priv, "intake", priv, null],
    ]);
    expect((await activity())[0]).toMatchObject({ user_id: "u_owner", key_id: "k_owner", connection: "cli", message: null, target_type: "media" });
  });

  it("the message of the request is stored on the media.upload row", async () => {
    const m = (await uploadMedia({ ...admin(), message: "hero photo" }, { bytes: bytes(1), filename: "a.png", mimeType: "image/png" })).id;
    expect(await activity()).toEqual([expect.objectContaining({ action: "media.upload", target_id: m, message: "hero photo" })]);
  });

  it("a deduped upload logs nothing, and a new: true upload of the same bytes logs its own row", async () => {
    const first = await upload(admin(), "a.png");
    await clear();
    const again = await uploadMedia(admin(), { bytes: fixtures.png, filename: "b.png", mimeType: "image/png" }, { dedupe: true });
    expect(again).toMatchObject({ id: first, existing: true });
    expect(await activity()).toEqual([]);
    const second = (await uploadMedia(admin(), { bytes: fixtures.png, filename: "c.png", mimeType: "image/png" }, { dedupe: false })).id;
    expect(await logged()).toEqual([["media.upload", second, null, "c.png", null]]);
  });

  it("an upload that was refused logs nothing", async () => {
    await expect(uploadMedia(admin(), { bytes: bytes(1), filename: "a.png", mimeType: "image/png" }, { private: "nope" })).rejects.toBeDefined();
    expect(await activity()).toEqual([]);
  });

  it("an alt edit logs {alt: true}, without the text; the same alt, or an empty patch, logs nothing", async () => {
    const m = await upload(admin(), "a.png");
    await clear();
    await updateMedia(admin(), m, { alt: "A red dot" });
    expect(await logged()).toEqual([["media.update", m, null, "a.png", '{"alt":true}']]);
    expect(JSON.stringify(await activity())).not.toContain("A red dot");
    await clear();
    await updateMedia(admin(), m, { alt: "A red dot" });
    await updateMedia(admin(), m, {});
    expect(await activity()).toEqual([]);
    await updateMedia({ ...admin(), message: "clearer" }, m, { alt: "" });
    expect(await activity()).toEqual([expect.objectContaining({ action: "media.update", detail: '{"alt":true}', message: "clearer" })]);
  });

  it("an alt edit of a private file carries its collection; alt and public together give one row", async () => {
    await createCollection(admin(), { name: "intake", public: false, fields: [{ name: "doc", type: "file" }] });
    const a = (await uploadMedia(admin(), { bytes: bytes(1), filename: "a.png", mimeType: "image/png" }, { private: "intake" })).id;
    const b = (await uploadMedia(admin(), { bytes: bytes(2), filename: "b.png", mimeType: "image/png" }, { private: "intake" })).id;
    await clear();
    await updateMedia(admin(), a, { alt: "x" });
    await updateMedia(admin(), b, { alt: "y", private: false });
    expect(await logged()).toEqual([
      ["media.update", a, "intake", a, '{"alt":true}'], ["media.update", b, "intake", b, '{"alt":true,"public":true}'],
    ]);
    await clear();
    await updateMedia(admin(), b, { alt: "y", private: false }); // already public and the same alt: nothing changed
    expect(await activity()).toEqual([]);
  });

  it("an alt edit that lost a race with a trash logs nothing", async () => {
    const m = await upload(admin(), "a.png");
    await clear();
    const h = holdWrite(admin(), /^\s*UPDATE media SET alt\b/i);
    const editing = updateMedia(h.ctx, m, { alt: "late" }).then(() => null, (err: unknown) => err);
    await h.reached;
    await env.DB.prepare("UPDATE media SET deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), m).run();
    h.release();
    await editing;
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
