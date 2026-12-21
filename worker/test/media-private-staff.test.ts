import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listActivity } from "../src/core/activity";
import { createEntry } from "../src/core/entries";
import { createKey } from "../src/core/keys";
import { getMediaRecord, listMedia } from "../src/core/media";
import { findOpenMedia } from "../src/core/media-access";
import { listVersions, restoreVersion } from "../src/core/media-versions";
import { replaceMedia } from "../src/core/media-upload";
import { deleteMedia, trashMediaMany } from "../src/core/media-delete";
import { emptyTrash, listTrash, restoreFromTrash } from "../src/core/trash";
import { api, K } from "./fixtures/ledger";
import { seedUser } from "./fixtures/users";
import { ctxOf, key, PDF2, PNG, privateSite, snapshot, submitterKey, unchanged, uploadAs } from "./fixtures/private";
import { pinClock } from "./fixtures/clock";
import { json } from "./fixtures/http";

afterEach(() => vi.useRealTimers());

// The staff media paths for a caller who may not open a private file (0.28.0): the list, the item routes, versions, trash,
// restore and delete answer as if the file did not exist, and never sign a link for it.
const MISSING = "m_000000000000";
const PATCH_PRIVATE = "private can only be false here (make a private file public)";
const idOf = (m: { id: string }) => m.id;
const owner = () => ctxOf("owner");
const rawPost = (path: string, key: string, bytes: Uint8Array) =>
  SELF.fetch(`https://cms.test${path}`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: bytes });

describe("staff paths for a scoped editor", () => {
  it("the media list holds every file of its collection and public files, and pages count right", async () => {
    const s = await privateSite();
    expect((await listMedia(ctxOf("sae"), { total: true })).total).toBe(3); // cv, photo, pub; not the quote's pdf
    expect((await listMedia(ctxOf("sae"), { limit: 2 })).hasMore).toBe(true);
    expect((await listMedia(ctxOf("sae"), {})).items.map(idOf).sort()).toEqual([s.cv, s.photo, s.pub].sort());
    expect((await listMedia(owner(), { total: true })).total).toBe(4);
    // A contributor: public files and those a published entry holds (the quote's pdf), not a draft's or an unheld one.
    expect((await listMedia(ctxOf("hanako"), {})).items.map(idOf).sort()).toEqual([s.pub, s.quotePdf].sort());
  });

  it("an upload no longer opens for its uploader outside the collections it reads", async () => {
    await privateSite();
    const id = await uploadAs("u_sae", { private: "quotes" });
    expect((await listMedia(ctxOf("sae"), {})).items.map(idOf)).not.toContain(id);
    expect((await listMedia(ctxOf("sae"), { total: true })).total).toBe(3);
  });

  it("over HTTP, the list shows a link for a file it may open and none for any other", async () => {
    const s = await privateSite();
    const res = await api("GET", "/api/media?total=1", { key: await key("sae") });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.total).toBe(3);
    const byId = new Map<string, { url: string; stableUrl: string | null }>(body.items.map((m: { id: string }) => [m.id, m]));
    expect([...byId.keys()].sort()).toEqual([s.cv, s.photo, s.pub].sort());
    expect(byId.get(s.cv)!.url).toContain("sig=");
    expect(byId.get(s.cv)!.stableUrl).toBeNull();
    expect(byId.get(s.pub)!.url).not.toContain("sig=");
    const text = JSON.stringify(body);
    expect(text).not.toContain(s.quotePdf);
    expect(text).not.toContain("quote.pdf");
    // The owner sees all four, each private one with its link.
    const all = await json(await api("GET", "/api/media?total=1", { key: K }));
    expect(all.total).toBe(4);
    expect(all.items.filter((m: { url: string }) => m.url.includes("sig=")).length).toBe(3);
  });

  it("versions of a file it may open come as links; of any other file not_found", async () => {
    const s = await privateSite();
    const versions = await listVersions(ctxOf("sae"), s.cv);
    expect(versions[0]!.url).toContain("sig=");
    expect(versions[0]!.urlExpiresAt).toBeTypeOf("string");
    const publicVersions = await listVersions(ctxOf("sae"), s.pub);
    expect(publicVersions[0]!.url).not.toContain("sig=");
    expect(publicVersions[0]!.urlExpiresAt).toBeUndefined();
    await expect(listVersions(ctxOf("sae"), s.quotePdf)).rejects.toMatchObject({ code: "not_found", message: `Media "${s.quotePdf}" not found` });
    await expect(listVersions(ctxOf("sae"), MISSING)).rejects.toMatchObject({ code: "not_found", message: `Media "${MISSING}" not found` });
  });

  it("over HTTP, every item route answers a hidden file as it answers a missing id, with no link", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    const send = async (id: string) => [
      await api("GET", `/api/media/${id}/versions`, { key: sae }),
      await api("PATCH", `/api/media/${id}`, { key: sae, body: { alt: "hi" } }),
      await api("POST", `/api/media/${id}/versions/1/restore`, { key: sae }),
      await rawPost(`/api/media/${id}/replace?filename=x.pdf`, sae, PDF2),
    ];
    const hidden = await send(s.quotePdf);
    const missing = await send(MISSING);
    // Every route reads the item before any rights check, so each answers not_found, for a hidden file and a missing id alike.
    for (const res of hidden) {
      expect(res.status).toBe(404);
      expect((await res.clone().json<{ error: { code: string } }>()).error.code).toBe("not_found");
    }
    for (let i = 0; i < hidden.length; i++) {
      expect(hidden[i]!.status).toBe(missing[i]!.status);
      const h = JSON.stringify(await json(hidden[i]!));
      expect(h.replaceAll(s.quotePdf, "ID")).toBe(JSON.stringify(await json(missing[i]!)).replaceAll(MISSING, "ID"));
      expect(h).not.toContain("sig=");
    }
    // Nothing was written: no alt, no new version.
    const row = await env.DB.prepare("SELECT alt, version FROM media WHERE id = ?").bind(s.quotePdf).first<{ alt: string; version: number }>();
    expect(row).toEqual({ alt: "", version: 1 });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id = ?").bind(s.quotePdf).first<{ n: number }>())!.n).toBe(1);
  });

  it("over HTTP, the versions of a file it may open come with links, and the owner's item routes answer with links", async () => {
    const s = await privateSite();
    const versions = await json(await api("GET", `/api/media/${s.cv}/versions`, { key: await key("sae") }));
    expect(versions.items.length).toBe(1);
    expect(versions.items[0].url).toContain("sig=");
    const patched = await api("PATCH", `/api/media/${s.cv}`, { key: K, body: { alt: "my cv" } });
    expect(patched.status).toBe(200);
    const p = await json(patched);
    expect(p.alt).toBe("my cv");
    expect(p.url).toContain("sig=");
    expect(p.stableUrl).toBeNull();
    const replaced = await rawPost(`/api/media/${s.cv}/replace?filename=cv.pdf`, K, PDF2);
    expect(replaced.status).toBe(200);
    expect((await json(replaced)).url).toContain("sig=");
    const all = await json(await api("GET", `/api/media/${s.cv}/versions`, { key: K }));
    expect(all.items.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    for (const v of all.items) expect(v.url).toContain("sig=");
    const restored = await api("POST", `/api/media/${s.cv}/versions/1/restore`, { key: K });
    expect(restored.status).toBe(200);
    expect((await json(restored)).url).toContain("sig=");
  });

  it("the record lookup is not_found for a hidden file, as for a missing id", async () => {
    const s = await privateSite();
    await expect(getMediaRecord(ctxOf("sae"), s.quotePdf)).rejects.toMatchObject({ code: "not_found", message: `Media "${s.quotePdf}" not found` });
    await expect(getMediaRecord(ctxOf("sae"), MISSING)).rejects.toMatchObject({ code: "not_found", message: `Media "${MISSING}" not found` });
    expect((await getMediaRecord(ctxOf("sae"), s.cv)).id).toBe(s.cv);
    expect((await getMediaRecord(ctxOf("hanako"), s.quotePdf)).id).toBe(s.quotePdf);
  });

  it("the trash, restore and delete treat a hidden file as missing", async () => {
    await privateSite();
    const gone = await uploadAs("u_owner", { private: "quotes", filename: "gone.png" });
    await trashMediaMany(owner(), [gone]);
    const live = await uploadAs("u_owner", { private: "quotes" });
    expect((await listTrash(ctxOf("sae"))).map((i) => i.id)).not.toContain(gone);
    expect((await listTrash(owner())).map((i) => i.id)).toContain(gone);
    await expect(restoreFromTrash(ctxOf("sae"), gone)).rejects.toMatchObject({ code: "not_found", message: `"${gone}" not found in the trash` });
    await expect(restoreFromTrash(ctxOf("sae"), MISSING)).rejects.toMatchObject({ code: "not_found", message: `"${MISSING}" not found in the trash` });
    const still = await env.DB.prepare("SELECT deleted_at FROM media WHERE id = ?").bind(gone).first<{ deleted_at: string | null }>();
    expect(still!.deleted_at).not.toBeNull();
    // A live hidden file: the same not_found as a nonexistent id, never "forbidden ... not yours".
    for (const opts of [{}, { permanent: true }]) {
      const moved = deleteMedia(ctxOf("sae"), [live], opts);
      await expect(moved).rejects.toMatchObject({ code: "not_found" });
      const message = await moved.catch((e: Error) => e.message);
      expect(message).toContain(live);
      expect(message).not.toMatch(/not yours|forbidden|only the person/i);
      const missing = await deleteMedia(ctxOf("sae"), [MISSING], opts).catch((e: Error) => e.message);
      expect(String(message).replaceAll(live, "ID")).toBe(String(missing).replaceAll(MISSING, "ID"));
    }
    // Nothing was trashed or deleted by those refusals.
    const quote = await env.DB.prepare("SELECT deleted_at FROM media WHERE id = ?").bind(live).first<{ deleted_at: string | null }>();
    expect(quote).toEqual({ deleted_at: null });
  });

  it("a list that mixes its own file and a hidden one moves nothing and names only the hidden one as missing", async () => {
    const s = await privateSite();
    const mine = await uploadAs("u_sae", { private: "applications", filename: "mine.png" });
    const text = (ids: string[]) => trashMediaMany(ctxOf("sae"), ids).then(() => "moved", (e: Error) => e.message);
    const hidden = await text([mine, s.quotePdf]);
    expect(hidden).toBe(`Media not found (or already in the trash): ${s.quotePdf}`);
    expect(hidden).toBe((await text([mine, MISSING])).replaceAll(MISSING, s.quotePdf));
    // A hidden file next to one that is not its own: the same refusal as for a missing id, never naming the hidden file.
    const other = await text([s.pub, s.quotePdf]);
    expect(other).toBe((await text([s.pub, MISSING])).replaceAll(MISSING, s.quotePdf));
    expect(other).toContain(s.pub);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM media WHERE deleted_at IS NOT NULL").first<{ n: number }>();
    expect(rows!.n).toBe(0);
    // Its own file goes to the trash, and then it lists and restores it.
    expect((await trashMediaMany(ctxOf("sae"), [mine])).trashed).toEqual([mine]);
    expect((await listTrash(ctxOf("sae"))).map((i) => i.id)).toContain(mine);
    expect((await restoreFromTrash(ctxOf("sae"), mine)).id).toBe(mine);
  });

  it("over HTTP, the trash list and restore never name a hidden file", async () => {
    await privateSite();
    const gone = await uploadAs("u_owner", { private: "quotes", filename: "gone.png" });
    await trashMediaMany(owner(), [gone]);
    const live = await uploadAs("u_owner", { private: "quotes" });
    const sae = await key("sae");
    const list = await json(await api("GET", "/api/trash", { key: sae }));
    expect(JSON.stringify(list)).not.toContain(gone);
    expect(JSON.stringify(list)).not.toContain("gone.png");
    const restore = await api("POST", `/api/trash/${gone}/restore`, { key: sae });
    expect(restore.status).toBe(404);
    const del = await api("POST", "/api/media/delete", { key: sae, body: { ids: [live], permanent: true } });
    expect(del.status).toBe(404);
    expect(JSON.stringify(await json(del))).not.toMatch(/not yours|only the person/i);
    // The owner still sees and restores it.
    expect((await json(await api("GET", "/api/trash", { key: K }))).items.map(idOf)).toContain(gone);
    expect((await api("POST", `/api/trash/${gone}/restore`, { key: K })).status).toBe(200);
  });

  it("a contributor opens what a published entry holds, and a scoped editor lists every file of its collection", async () => {
    const s = await privateSite();
    // A contributor opens the file of a published entry, not one that no entry holds.
    expect((await listVersions(ctxOf("hanako"), s.quotePdf))[0]!.url).toContain("sig=");
    await expect(listVersions(ctxOf("hanako"), s.photo)).rejects.toMatchObject({ code: "not_found" });
    // A scoped editor lists the file of its collection though no entry holds it.
    expect((await listMedia(ctxOf("sae"), {})).items.map(idOf)).toContain(s.photo);
  });
});

describe("making a file public", () => {
  it("PATCH private takes only false; a collection name or true is refused with the copy hint, and nothing changes", async () => {
    const s = await privateSite();
    for (const value of ["staff", true, "applications"]) {
      const r = await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: value } });
      expect(r.status).toBe(422);
      const { error } = await json(r);
      expect(error.issues).toEqual([{ path: "private", message: PATCH_PRIVATE, expected: "false", received: value }]);
      expect(error.hint).toContain("POST /api/media/<id>/copy");
    }
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.photo).first()).toEqual({ collection: "applications" });
  });
  it("private: false makes a file public for good, logged by id; its collection is gone", async () => {
    const s = await privateSite();
    expect((await json(await api("PATCH", `/api/media/${s.cv}`, { key: K, body: { private: false } }))).private).toBe(false);
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.cv).first()).toEqual({ collection: null });
    expect((await SELF.fetch(`https://cms.test/media/${s.cv}/cv.pdf`)).status).toBe(200);
  });

  it("one way: private → public is logged by id; public → private is refused", async () => {
    const s = await privateSite();
    const res = await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: false } });
    expect(await json(res)).toMatchObject({ private: false, stableUrl: expect.stringContaining(`/media/${s.photo}/`) });
    expect((await listActivity(owner(), {})).items[0]).toMatchObject({ action: "media.update", targetId: s.photo, label: s.photo, detail: { public: true } });
    const back = await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: true } });
    expect(back.status).toBe(422);
    const err = (await json(back)).error;
    expect(err).toMatchObject({ issues: [{ path: "private", message: PATCH_PRIVATE }] });
    expect(err.hint).toBe(
      "A file keeps its collection. To put it into another collection, or to make a public file private, copy it: " +
        'POST /api/media/<id>/copy {"private": "<collection>"} (femtocms media copy <id> --private <collection>), then delete the old one for good if it must go.',
    );
    // A contributor may not make a file public (a scoped editor may, for its collections: media-private-rights.test.ts).
    expect((await api("PATCH", `/api/media/${s.quotePdf}`, { key: await key("hanako"), body: { private: false } })).status).toBe(403);
  });

  it("refuses a property it does not take, naming it, and changes nothing", async () => {
    const s = await privateSite();
    for (const body of [{ privte: false }, { private: false, extra: 1 }, { alt: "x", url: "https://example.com" }]) {
      const res = await api("PATCH", `/api/media/${s.photo}`, { key: K, body });
      expect(res.status, JSON.stringify(body)).toBe(422);
      const err = (await json(res)).error;
      expect(err.code).toBe("validation_failed");
      expect(err.issues[0]).toMatchObject({ message: "unknown property", expected: "alt, private" });
    }
    expect((await json(await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { privte: false } }))).error.issues[0].path).toBe("privte");
    const row = await env.DB.prepare("SELECT alt, collection FROM media WHERE id = ?").bind(s.photo).first();
    expect(row).toEqual({ alt: "", collection: "applications" });
    expect((await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { alt: "ok", private: false } })).status).toBe(200);
  });

  it("a hidden file is not found, anything but false is refused, and a repeat changes and logs nothing", async () => {
    const s = await privateSite();
    expect((await api("PATCH", `/api/media/${MISSING}`, { key: K, body: { private: false } })).status).toBe(404);
    for (const value of ["no", 0, null, "true", true]) { // the string "false" is false, see "the string false is a public copy"
      const res = await api("PATCH", `/api/media/${s.cv}`, { key: K, body: { private: value } });
      expect(res.status, String(value)).toBe(422);
      expect((await json(res)).error.issues[0]).toMatchObject({ path: "private", message: PATCH_PRIVATE });
    }
    const before = (await listActivity(owner(), {})).items.length;
    // false on a public one changes nothing.
    expect((await json(await api("PATCH", `/api/media/${s.pub}`, { key: K, body: { private: false } }))).private).toBe(false);
    expect((await listActivity(owner(), {})).items.length).toBe(before);
    // Making it public twice logs once; alt travels with the change in one write.
    const first = await json(await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: false, alt: "A photo" } }));
    expect(first).toMatchObject({ private: false, alt: "A photo" });
    await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: false } });
    const rows = (await listActivity(owner(), { action: "media.update" })).items;
    expect(rows.map((r) => r.targetId)).toEqual([s.photo]);
    // A refused change writes nothing: alt stays as it was.
    const refused = await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: true, alt: "Other" } });
    expect(refused.status).toBe(422);
    expect((await getMediaRecord(owner(), s.photo)).alt).toBe("A photo");
  });

  it("log rows name a private file by its id and a public one by its filename", async () => {
    const s = await privateSite();
    const o = owner();
    const run = async (id: string, replacement: { filename: string; bytes: Uint8Array; mimeType: string }) => {
      await trashMediaMany(o, [id], { force: true });
      await restoreFromTrash(o, id);
      await replaceMedia(o, id, replacement);
      await restoreVersion(o, id, 1);
      await trashMediaMany(o, [id], { force: true });
      await emptyTrash(o);
    };
    await run(s.cv, { filename: "cv2.pdf", bytes: PDF2, mimeType: "application/pdf" });
    await run(s.pub, { filename: "pub2.png", bytes: PNG, mimeType: "image/png" });
    const rowsOf = async (id: string) => (await env.DB.prepare("SELECT action, label FROM activity WHERE target_id = ?").bind(id).all<{ action: string; label: string }>()).results;
    const cv = await rowsOf(s.cv);
    expect(cv.map((r) => r.action).sort()).toEqual(
      ["media.replace", "media.restore", "media.restore_version", "media.trash", "media.trash", "media.upload", "trash.empty"], // the upload row too
    );
    expect(cv.map((r) => r.label)).toEqual(Array(cv.length).fill(s.cv));
    const pub = await rowsOf(s.pub);
    expect(pub.length).toBe(7);
    expect(pub.map((r) => r.label).sort()).toEqual(["pub.png", "pub.png", "pub.png", "pub.png", "pub.png", "pub.png", "pub2.png"]);
    expect(JSON.stringify(cv)).not.toContain("cv.pdf");
    expect(JSON.stringify(cv)).not.toContain("cv2.pdf");
  });
});

describe("copying", () => {
  const copy = (id: string, body: unknown, k = K) => api("POST", `/api/media/${id}/copy`, { key: k, body });
  const bytesOf = async (id: string) => new Uint8Array(await (await env.MEDIA.get(`media/${id}`))!.arrayBuffer());

  it("copies a private file into another collection: a new item, the same bytes, the source untouched", async () => {
    const s = await privateSite();
    const r = await copy(s.cv, { private: "staff" });
    expect(r.status).toBe(201);
    const c = await json(r);
    expect(c).toMatchObject({ private: "staff", filename: "cv.pdf", version: 1 });
    expect(c.id).not.toBe(s.cv);
    expect(await bytesOf(c.id)).toEqual(await bytesOf(s.cv));
    const md5Of = async (id: string) => (await env.DB.prepare("SELECT md5 FROM media_versions WHERE media_id = ?").bind(id).first<{ md5: string }>())!.md5;
    expect(await md5Of(c.id)).toMatch(/^[0-9a-f]{32}$/); // one put: R2's MD5 is kept
    expect(await md5Of(c.id)).toBe(await md5Of(s.cv));
    expect(await env.DB.prepare("SELECT collection, form_upload, created_by FROM media WHERE id = ?").bind(c.id).first())
      .toEqual({ collection: "staff", form_upload: 0, created_by: "u_owner" });
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.cv).first()).toEqual({ collection: "applications" });
    expect((await api("POST", "/api/staff", { key: K, body: { data: { name: "A", cv: c.id } } })).status).toBe(201);
    expect(await findOpenMedia(ctxOf("sae"), c.id)).toBeNull(); // sae reads applications only
    const row = (await listActivity(ctxOf("owner"), {})).items.find((i) => i.action === "media.copy");
    expect(row).toMatchObject({ targetId: c.id, label: c.id, detail: { from: s.cv } });
  });
  it("copies a public file private, and a private file public", async () => {
    const s = await privateSite();
    const hidden = await json(await copy(s.pub, { private: "applications" }));
    expect(hidden.private).toBe("applications");
    expect((await SELF.fetch(`https://cms.test/media/${hidden.id}/${hidden.filename}`)).status).toBe(404);
    const open = await json(await copy(s.photo, { private: false }));
    expect(open.private).toBe(false);
    expect((await SELF.fetch(`https://cms.test/media/${open.id}/${open.filename}`)).status).toBe(200);
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.photo).first()).toEqual({ collection: "applications" });
    // A public copy is logged by its filename.
    const row = (await listActivity(ctxOf("owner"), { action: "media.copy" })).items.find((i) => i.targetId === open.id);
    expect(row).toMatchObject({ label: "photo.png", detail: { from: s.photo } });
  });
  it("the string false is a public copy and a public update, like false; the string true is refused", async () => {
    const s = await privateSite();
    const open = await json(await copy(s.photo, { private: "false" }));
    expect(open.private).toBe(false);
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(open.id).first()).toEqual({ collection: null });
    const made = await json(await api("PATCH", `/api/media/${s.cv}`, { key: K, body: { private: "false" } }));
    expect(made.private).toBe(false);
    expect((await api("PATCH", `/api/media/${s.photo}`, { key: K, body: { private: "true" } })).status).toBe(422);
  });
  it("refuses, storing nothing: a source it may not open (like a missing id), a public target collection, true, a missing private, a submitter", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    const before = await snapshot(); // D1 media rows and R2 objects, as in media-forms.test.ts
    const hidden = await copy(s.quotePdf, { private: "applications" }, sae);
    const missing = await copy("m_000000000000", { private: "applications" }, sae);
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    const errOf = async (res: Response, id: string) => JSON.parse(JSON.stringify((await json(res)).error).replaceAll(id, "<id>"));
    expect(await errOf(hidden, s.quotePdf)).toEqual(await errOf(missing, "m_000000000000"));
    const issue = async (res: Response) => { expect(res.status).toBe(422); return (await json(res)).error.issues[0].message; };
    // A bad target answers 400 bad_request with the message an upload gives (the media API's status for a target that cannot own files).
    const target = async (res: Response) => { expect(res.status).toBe(400); const e = (await json(res)).error; expect(e.code).toBe("bad_request"); return e.message; };
    expect(await target(await copy(s.cv, { private: "news" }))).toBe('Collection "news" is public, so it cannot own private files');
    expect(await target(await copy(s.cv, { private: "nope" }))).toBe('There is no collection "nope"');
    expect(await issue(await copy(s.cv, { private: "true" }))).toBe("private is false (a public file) or the name of the collection the file belongs to");
    expect(await issue(await copy(s.cv, { private: true }))).toBe("private is false (a public file) or the name of the collection the file belongs to");
    expect(await issue(await copy(s.cv, {}))).toBe("private is false (a public file) or the name of the collection the file belongs to");
    expect(await issue(await copy(s.cv, { private: "" }))).toBe("private is false (a public file) or the name of the collection the file belongs to");
    expect(await issue(await copy(s.cv, { private: false, alt: "x" }))).toBe("unknown property");
    expect((await copy(s.cv, { private: "quotes" }, sae)).status).toBe(403); // outside its scope
    expect((await copy(s.pub, { private: "applications" }, await submitterKey())).status).toBe(403);
    expect((await copy(s.pub, { private: false }, await key("ria"))).status).toBe(403); // a reader
    await unchanged(before);
  });

  // Copying a private file into public media needs the rights of making it public in place (an editor's rights on it).
  it("a contributor may not copy a private file it opens into public media (403 with a hint), but may copy it into another collection", async () => {
    const s = await privateSite();
    await createEntry(owner(), "applications", { data: { name: "B", photos: [s.photo] }, status: "published" }); // so contributors open it
    await seedUser("u_kei", "kei", "contributor", { collections: ["applications", "staff"] });
    for (const k of [await key("hanako"), (await createKey(ctxOf("owner"), "u_kei")).key]) {
      const before = await snapshot();
      const refused = await copy(s.photo, { private: false }, k);
      expect(refused.status).toBe(403);
      const { error } = await json(refused);
      expect(error.code).toBe("forbidden");
      expect(error.message).toContain("public");
      expect(error.hint).toContain('"private": "<collection>"');
      await unchanged(before);
      const ok = await copy(s.photo, { private: "staff" }, k);
      expect(ok.status).toBe(201);
      expect((await json(ok)).private).toBe("staff");
      expect((await copy(s.pub, { private: false }, k)).status).toBe(201); // public → public is unchanged
    }
  });
  it("an editor whose scope holds the file's collection, and an unscoped editor, copy it into public media", async () => {
    const s = await privateSite();
    const scoped = await copy(s.photo, { private: false }, await key("sae"));
    expect(scoped.status).toBe(201);
    expect((await json(scoped)).private).toBe(false);
    await seedUser("u_ed", "ed", "editor");
    const unscoped = await copy(s.quotePdf, { private: false }, (await createKey(ctxOf("owner"), "u_ed")).key);
    expect(unscoped.status).toBe(201);
    expect((await json(unscoped)).private).toBe(false);
  });
});

describe("POST /api/media/<id>/url", () => {
  it("makes a link up to 7 days for a file the caller may open", async () => {
    const s = await privateSite();
    const r = await json(await api("POST", `/api/media/${s.cv}/url`, { key: K, body: { expires: "7d" } }));
    expect(r.id).toBe(s.cv);
    expect(Date.parse(r.expiresAt) - Date.now()).toBeGreaterThan(7 * 86400_000 - 5000);
    expect((await SELF.fetch(r.url)).status).toBe(200);
    for (const expires of ["8d", 604801, 0, "1w", "soon", 1.5, -1, "", "0h", "170h", null, true]) {
      const res = await api("POST", `/api/media/${s.cv}/url`, { key: K, body: { expires } });
      expect(res.status, String(expires)).toBe(422);
      expect((await json(res)).error.issues[0]).toMatchObject({
        path: "expires", message: "expires must be a duration such as 1h or 7d, or a number of seconds, from 1 second to 7 days",
      });
    }
    expect((await api("POST", `/api/media/${s.pub}/url`, { key: K })).status).toBe(400);
    expect((await api("POST", `/api/media/${s.quotePdf}/url`, { key: await key("sae") })).status).toBe(404);
    expect((await api("POST", `/api/media/${s.quotePdf}/url`, { key: await key("rui") })).status).toBe(403);
  });

  it("is no write against a key's limit: a key at its limit still makes links", async () => {
    pinClock(); // both writes in one UTC minute
    const s = await privateSite();
    const sae = await key("sae");
    await env.DB.prepare("UPDATE keys SET limits = ? WHERE user_id = 'u_sae'").bind(JSON.stringify([{ count: 1, per: "minute" }])).run();
    expect((await api("POST", "/api/applications", { key: sae, body: { data: { name: "one" } } })).status).toBe(201);
    expect((await api("POST", "/api/applications", { key: sae, body: { data: { name: "two" } } })).status).toBe(429);
    for (let i = 0; i < 3; i++) {
      const res = await api("POST", `/api/media/${s.cv}/url`, { key: sae });
      expect(res.status).toBe(200);
      expect((await SELF.fetch((await json(res)).url)).status).toBe(200);
    }
  });

  it("takes hours, days and seconds, defaults to 1 hour, and refuses other properties", async () => {
    const s = await privateSite();
    const seconds = async (body?: unknown) => {
      const r = await json(await api("POST", `/api/media/${s.cv}/url`, { key: K, body: body as Record<string, unknown> | undefined }));
      return Math.round((Date.parse(r.expiresAt) - Date.now()) / 1000);
    };
    expect(await seconds()).toBeGreaterThan(3590);
    expect(await seconds()).toBeLessThanOrEqual(3600);
    expect(await seconds({ expires: "2h" })).toBeGreaterThan(7190);
    expect(await seconds({ expires: 90 })).toBeLessThanOrEqual(90);
    expect(await seconds({ expires: 604800 })).toBeGreaterThan(604790);
    const unknown = await api("POST", `/api/media/${s.cv}/url`, { key: K, body: { expire: "1h" } });
    expect(unknown.status).toBe(422);
    expect((await json(unknown)).error.issues[0]).toMatchObject({ path: "expire", message: "unknown property" });
    expect((await api("POST", `/api/media/${MISSING}/url`, { key: K })).status).toBe(404);
    // A trashed file has no link, and an owner's link works until then.
    await trashMediaMany(owner(), [s.photo]);
    expect((await api("POST", `/api/media/${s.photo}/url`, { key: K })).status).toBe(404);
  });
});
