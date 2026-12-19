import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { api, K } from "./fixtures/ledger";
import { ctxOf, key, privateSite, uploadAs, PDF } from "./fixtures/private";
import { userKey } from "./fixtures/users";

// Putting private files into entries (0.28.0): only a caller who may open a file can put it into an entry, a submitter
// only its own unused private uploads, and a private file in a public collection warns.
const json = async (res: Response) => (await res.json()) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const MISSING = "m_000000000000";
const issues = async (res: Response) => JSON.stringify((await json(res)).error.issues.map((i: { path: string; message: string }) => [i.path, i.message]));

describe("putting private files into entries", () => {
  it("a scoped writer cannot grant itself a file it learned, on any write path", async () => {
    const s = await privateSite();
    const sae = await key("sae");
    // A single collection in the scope of a second scoped editor.
    await createCollection(ctxOf("owner"), { name: "profile", kind: "single", public: false, fields: [{ name: "pic", type: "image" }] });
    const tom = await userKey("editor", "tom", "u_tom", { collections: ["profile"] });

    // Each path with the learned id and with a nonexistent one: the refusal is identical.
    const same = async (send: (id: string) => Promise<Response>) => {
      const learned = await send(s.photo);
      const missing = await send(MISSING);
      expect(learned.status).toBe(422);
      expect(missing.status).toBe(422);
      const text = await issues(learned);
      expect(text).toContain("media not found (missing or in trash)");
      expect(text).toBe(await issues(missing));
    };
    await same((id) => api("POST", "/api/applications", { key: sae, body: { data: { name: "x", photos: [id] } } }));
    await same((id) => api("PATCH", `/api/applications/${s.app}`, { key: sae, body: { data: { photos: [id] } } }));
    await same((id) => api("POST", "/api/applications/batch", { key: sae, body: { items: [{ id: s.app, data: { photos: [id] } }] } }));
    await same((id) => api("PUT", "/api/profile", { key: tom, body: { data: { pic: id } } }));

    // A revision that brings back a file the caller cannot open is refused the same way.
    await api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { photos: [s.photo] } } });
    await api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { photos: null } } });
    const rev = await env.DB.prepare("SELECT id FROM entry_revisions WHERE entry_id = ? AND data LIKE ?").bind(s.app, `%${s.photo}%`).first<{ id: string }>();
    const restore = await api("POST", `/api/applications/${s.app}/revisions/${rev!.id}/restore`, { key: sae });
    expect(restore.status).toBe(422);
    expect(await issues(restore)).toContain("media not found (missing or in trash)");
    expect((await json(await api("GET", `/api/applications/${s.app}`, { key: K }))).data.photos ?? []).toEqual([]);

    // An entry of its scope holds cv, so it may put cv.
    expect((await api("POST", "/api/applications", { key: sae, body: { data: { name: "y", cv: s.cv } } })).status).toBe(201);
    // Once an entry of its scope holds photo, it may open it too.
    await api("PATCH", `/api/applications/${s.app}`, { key: K, body: { data: { photos: [s.photo] } } });
    expect((await api("POST", "/api/applications", { key: sae, body: { data: { name: "z", photos: [s.photo] } } })).status).toBe(201);
  });

  it("unscoped staff may put any private file anywhere", async () => {
    const s = await privateSite();
    const hanako = await key("hanako");
    expect((await api("POST", "/api/applications", { key: hanako, body: { data: { name: "h", photos: [s.photo], cv: s.cv } } })).status).toBe(201);
    expect((await api("POST", "/api/news", { key: hanako, body: { data: { title: "t", image: s.photo } } })).status).toBe(201);
  });

  it("a submitter learns nothing about other files, and may put only its own unused private upload", async () => {
    const s = await privateSite();
    // Each refusal counts against the key's limit: a generous one.
    const sam = (await json(await api("POST", "/api/users/sam/keys", { key: K, body: { limits: ["1000/minute"] } }))).key as string;
    const own = await uploadAs("u_sam", { private: "applications", bytes: PDF, filename: "cv.pdf" });
    const texts: string[] = [];
    // Another user's private file, a public file, a file an entry uses and a missing one.
    for (const id of [s.photo, s.pub, s.cv, MISSING]) {
      const res = await api("POST", "/api/applications", { key: sam, body: { data: { name: "n", cv: id } } });
      expect(res.status).toBe(422);
      texts.push(await issues(res));
    }
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toContain("media not found (missing or in trash)");
    const made = await api("POST", "/api/applications", { key: sam, body: { data: { name: "n", cv: own } } });
    expect(made.status).toBe(201);
    expect(Object.keys(await json(made))).toEqual(["id"]);
    // Now an entry uses it.
    expect((await api("POST", "/api/applications", { key: sam, body: { data: { name: "m", cv: own } } })).status).toBe(422);
  });

  it("a private file in a public collection warns, naming the field path", async () => {
    const s = await privateSite();
    const warning = (path: string) =>
      `${path} holds private media ${s.photo}: visitors will not see it. If it belongs on the page, make it public (femtocms media update ${s.photo} --public).`;
    const res = await api("POST", "/api/news", { key: K, body: { data: { title: "t", image: s.photo } } });
    expect(res.status).toBe(201);
    const made = await json(res);
    expect(made.warnings).toEqual([warning("data.image")]);
    const id = made.id as string;
    // A save that leaves the file out warns no more; a public file never warns.
    expect((await json(await api("PATCH", `/api/news/${id}`, { key: K, body: { data: { image: s.pub } } }))).warnings).toBeUndefined();
    // A private collection never warns.
    expect((await json(await api("POST", "/api/applications", { key: K, body: { data: { name: "a", photos: [s.photo] } } }))).warnings).toBeUndefined();
    // A batch names the item.
    const batch = await json(await api("POST", "/api/news/batch", {
      key: K, body: { items: [{ create: true, slug: "from-batch", data: { title: "b", image: s.photo } }, { create: true, slug: "plain", data: { title: "p", image: s.pub } }] },
    }));
    expect(batch.warnings).toEqual([`items[0] (from-batch): ${warning("data.image")}`]);
  });

  it("a collection's own media defaults open for any writer, and nothing else does", async () => {
    const s = await privateSite();
    await createCollection(ctxOf("owner"), {
      name: "contact", public: false,
      fields: [
        { name: "name", type: "text" },
        { name: "cover", type: "image", default: s.pub },
        { name: "attach", type: "file", default: s.quotePdf },
        { name: "extra", type: "image" },
      ],
    });
    const form = await api("POST", "/api/users", { key: K, body: { name: "form", role: "submitter", collections: ["contact"] } });
    expect(form.status).toBe(201);
    const sub = (await json(await api("POST", "/api/users/form/keys", { key: K, body: { limits: ["1000/minute"] } }))).key as string;
    const tom = await userKey("editor", "tom", "u_tom", { collections: ["contact"] });

    // A submitter creates without sending the defaults: a public default and a private one nobody in scope may open.
    const made = await api("POST", "/api/contact", { key: sub, body: { data: { name: "x" } } });
    expect(made.status).toBe(201);
    const stored = (await json(await api("GET", `/api/contact/${(await json(made)).id}`, { key: K }))).data;
    expect(stored.cover.id).toBe(s.pub);
    expect(stored.attach.id).toBe(s.quotePdf);
    // A scoped editor, through a create and a batch.
    expect((await api("POST", "/api/contact", { key: tom, body: { data: { name: "y" } } })).status).toBe(201);
    expect((await api("POST", "/api/contact/batch", { key: tom, body: { items: [{ create: true, slug: "z", data: { name: "z" } }] } })).status).toBe(200);
    // The default opens only itself: another file in another field is still refused.
    for (const k of [sub, tom]) {
      const res = await api("POST", "/api/contact", { key: k, body: { data: { name: "w", extra: s.photo } } });
      expect(res.status).toBe(422);
      expect(await issues(res)).toBe(JSON.stringify([["data.extra", "media not found (missing or in trash)"]]));
    }
  });
});
