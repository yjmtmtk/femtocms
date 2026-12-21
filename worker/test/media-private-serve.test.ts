import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createKey } from "../src/core/keys";
import { createMediaLink, MEDIA_LINK_DEFAULT_SECONDS, MEDIA_LINK_MAX_SECONDS, mediaLinks, verifyMediaLink } from "../src/core/media-links";
import { MEDIA_VERSIONS_KEPT } from "../src/core/media-versions";
import { replaceMedia } from "../src/core/media-upload";
import { hmacSign, hmacVerify } from "../src/core/preview";
import { getUsage, pruneMedia } from "../src/core/media-usage";
import { listActivity } from "../src/core/activity";
import { trashMediaMany } from "../src/core/media-delete";
import { emptyTrash, listTrash, restoreFromTrash, trashCollection } from "../src/core/trash";
import { ctxOf, key, PDF, PDF2, privateSite, uploadAs } from "./fixtures/private";
import { ORIGIN } from "./fixtures/users";

const bearer = async (name: string) => ({ Authorization: `Bearer ${await key(name)}` });
const bytes = async (res: Response) => new Uint8Array(await res.arrayBuffer());
const MISSING = `${ORIGIN}/media/m_000000000000/x.pdf`;

describe("serving a private file", () => {
  it("is 404 without a key, with a bad key and for a key that may not open it, like a missing file", async () => {
    const s = await privateSite();
    const missing = await SELF.fetch(MISSING);
    expect(missing.status).toBe(404);
    const missingText = await missing.text();
    for (const headers of [{}, { Authorization: "Bearer nonsense" }, { Authorization: "Bearer" }, await bearer("sam"), await bearer("rui")]) {
      for (const method of ["GET", "HEAD"]) {
        const res = await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers, method });
        expect(res.status).toBe(404);
        if (method === "GET") expect(await res.text()).toBe(missingText);
        for (const h of ["Content-Type", "Cache-Control", "ETag", "Content-Disposition", "Content-Length"]) {
          expect(res.headers.get(h), h).toBe(missing.headers.get(h));
        }
      }
    }
  });

  it("is 404 for a revoked key and an expired key", async () => {
    const s = await privateSite();
    const headers = await bearer("sae");
    expect((await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers })).status).toBe(200);
    await env.DB.prepare("UPDATE keys SET expires_at = ? WHERE user_id = 'u_sae'").bind("2020-01-01T00:00:00.000Z").run();
    expect((await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers })).status).toBe(404);
    await env.DB.prepare("UPDATE keys SET expires_at = NULL, revoked_at = ? WHERE user_id = 'u_sae'").bind("2026-12-02T00:00:00.000Z").run();
    expect((await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers })).status).toBe(404);
  });

  it("an own child key opens a private file as its parent may, and only from inside its own where rule (outside it is a missing file)", async () => {
    const s = await privateSite();
    const made = await SELF.fetch(`${ORIGIN}/api/keys`, {
      method: "POST", headers: { ...(await bearer("sae")), "Content-Type": "application/json" },
      body: JSON.stringify({ label: "app", where: { ip: ["203.0.113.0/24"] } }),
    });
    expect(made.status).toBe(201);
    const child = ((await made.json()) as { key: string }).key;
    const open = (ip: string | null) =>
      SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers: { Authorization: `Bearer ${child}`, ...(ip ? { "CF-Connecting-IP": ip } : {}) } });
    expect((await open("203.0.113.9")).status).toBe(200);
    for (const ip of ["198.51.100.9", null]) {
      const res = await open(ip);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(await (await SELF.fetch(MISSING)).text());
    }
    // The parent has no rule of its own and opens from anywhere.
    const parent = await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers: { ...(await bearer("sae")), "CF-Connecting-IP": "198.51.100.9" } });
    expect(parent.status).toBe(200);
  });

  it("opens with a key that may open it, private and never cached by others", async () => {
    const s = await privateSite();
    for (const [name, id, file] of [["sae", s.cv, "cv.pdf"], ["owner", s.cv, "cv.pdf"], ["hanako", s.quotePdf, "quote.pdf"], ["rui", s.quotePdf, "quote.pdf"], ["ria", s.quotePdf, "quote.pdf"]] as const) {
      const res = await SELF.fetch(`${ORIGIN}/media/${id}/${file}?v=1`, { headers: name === "owner" ? { Authorization: "Bearer fcms_" + "a".repeat(32) } : await bearer(name) });
      expect(res.status, name).toBe(200);
      expect(res.headers.get("Cache-Control"), name).toBe("private, no-store");
      expect(res.headers.get("Content-Type")).toBe("application/pdf");
      expect(res.headers.get("Content-Disposition")).toBe(`inline; filename*=UTF-8''${file}`);
    }
    const res = await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers: await bearer("sae") });
    expect(await bytes(res)).toEqual(PDF);
    // The stable URL (no ?v=) is the latest and just as private.
    const stable = await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf`, { headers: await bearer("sae") });
    expect(stable.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("reads count against no write limit of the key", async () => {
    const s = await privateSite();
    const limited = (await createKey(ctxOf("owner"), "u_sae", { limits: ["1/day"] })).key;
    for (let i = 0; i < 3; i++) {
      const res = await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers: { Authorization: `Bearer ${limited}` } });
      expect(res.status).toBe(200);
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM key_counts").first<{ n: number }>())!.n).toBe(0);
  });

  it("private answers are never cacheable by others", async () => {
    const s = await privateSite();
    const url = `${ORIGIN}/media/${s.cv}/cv.pdf?v=1`;
    const headers = await bearer("sae");
    const full = await SELF.fetch(url, { headers });
    const etag = full.headers.get("ETag")!;
    expect(etag).toBe(`"${s.cv}-v1"`);
    await full.arrayBuffer();

    const range = await SELF.fetch(url, { headers: { ...headers, Range: "bytes=0-3" } });
    expect(range.status).toBe(206);
    expect(range.headers.get("Cache-Control")).toBe("private, no-store");
    expect(range.headers.get("Content-Range")).toBe(`bytes 0-3/${PDF.length}`);
    expect(await bytes(range)).toEqual(PDF.slice(0, 4));

    const unsatisfiable = await SELF.fetch(url, { headers: { ...headers, Range: `bytes=${PDF.length + 5}-` } });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("Cache-Control")).toBe("private, no-store");

    const head = await SELF.fetch(url, { headers, method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Cache-Control")).toBe("private, no-store");
    expect(head.headers.get("Content-Length")).toBe(String(PDF.length));
    expect(await head.text()).toBe("");

    const notModified = await SELF.fetch(url, { headers: { ...headers, "If-None-Match": etag } });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await notModified.text()).toBe("");

    // A 304 is decided after access: without a key, or with a key that may not open the file, it is the missing-file 404.
    const missing = await SELF.fetch(MISSING, { headers: { "If-None-Match": etag } });
    for (const h of [{}, await bearer("sam"), await bearer("rui")]) {
      const res = await SELF.fetch(url, { headers: { ...h, "If-None-Match": etag } });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(await missing.clone().text());
    }
    // Neither does an If-None-Match of `*`.
    expect((await SELF.fetch(url, { headers: { "If-None-Match": "*" } })).status).toBe(404);
  });

  it("a signed link opens exactly what it was signed for, until it ends", async () => {
    const s = await privateSite();
    const [link] = await mediaLinks(ctxOf("owner"), [{ id: s.cv, filename: "cv.pdf", version: 1 }]);
    expect(link.url).toMatch(new RegExp(`^${ORIGIN}/media/${s.cv}/cv\\.pdf\\?v=1&exp=\\d+&sig=[A-Za-z0-9_-]{43}$`));
    const ok = await SELF.fetch(link.url);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toMatch(/^private, max-age=(359\d|3600)$/);
    expect(await bytes(ok)).toEqual(PDF);

    // A link carries its credential: Range, HEAD and 304 work on it, each private.
    const range = await SELF.fetch(link.url, { headers: { Range: "bytes=0-3" } });
    expect(range.status).toBe(206);
    expect(range.headers.get("Cache-Control")).toMatch(/^private, max-age=\d+$/);
    const head = await SELF.fetch(link.url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Cache-Control")).toMatch(/^private, max-age=\d+$/);
    const notModified = await SELF.fetch(link.url, { headers: { "If-None-Match": `"${s.cv}-v1"` } });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("Cache-Control")).toMatch(/^private, max-age=\d+$/);

    await replaceMedia(ctxOf("owner"), s.cv, { bytes: PDF2, filename: "cv.pdf" });
    expect(await bytes(await SELF.fetch(link.url))).toEqual(PDF); // still version 1
    // The replaced item is still private: the new version needs a key or a link of its own.
    expect((await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=2`)).status).toBe(404);

    const missing = await SELF.fetch(MISSING);
    for (const bad of [
      link.url.replace(/sig=(.)/, (_, c: string) => `sig=${c === "A" ? "B" : "A"}`), // a first character that surely differs
      link.url.replace(/exp=(\d+)/, (_, n) => `exp=${Number(n) + 1}`),
      link.url.replace("v=1", "v=2"),
      link.url.replace(/&exp=\d+/, ""),
      link.url.replace(/&sig=[^&]+/, ""),
      link.url.replace(/&sig=[^&]+/, "&sig="),
      link.url.replace(/&sig=[^&]+/, (m) => `${m}=`), // padding is not base64url
      link.url.replace(/&sig=[^&]+/, (m) => m.replace(/.$/, "+")), // another alphabet
      link.url.replace(`/media/${s.cv}/`, `/media/${s.quotePdf}/`), // another file
      link.url.replace("v=1", "v=01"),
      link.url.replace("v=1", "v=1.0"),
    ]) {
      const res = await SELF.fetch(bad);
      expect(res.status, bad).toBe(404);
      expect(await res.text()).toBe(await missing.clone().text());
    }
    // The filename segment is cosmetic: any name opens the link.
    expect((await SELF.fetch(link.url.replace("/cv.pdf?", "/other.pdf?"))).status).toBe(200);
  });

  it("a non-canonical signature (same bytes, other last character) is refused", async () => {
    const s = await privateSite();
    const [link] = await mediaLinks(ctxOf("owner"), [{ id: s.cv, filename: "cv.pdf", version: 1 }]);
    const sig = /sig=([^&]+)/.exec(link.url)![1]!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // 43 characters carry 32 bytes: the last character has 2 spare low bits that must be 0; flipping one decodes to the same bytes.
    const last = alphabet.indexOf(sig.at(-1)!);
    const other = alphabet[last ^ 1]!;
    expect(await hmacVerify(ctxOf("owner"), `media:${s.cv}:1:0:${/exp=(\d+)/.exec(link.url)![1]}`, sig)).toBe(true);
    const res = await SELF.fetch(link.url.replace(/sig=[^&]+/, `sig=${sig.slice(0, -1)}${other}`));
    expect(res.status).toBe(404);
  });

  it("a link ends when it runs out, when the item is trashed and when its version is dropped", async () => {
    const s = await privateSite();
    const owner = ctxOf("owner");
    // One fixed clock for the 1-second link, so a slow run never crosses a second between issuing and checking it.
    const t0 = Math.floor(Date.now() / 1000) * 1000;
    const still = (seconds: number) => ({ ...owner, now: () => new Date(t0 + seconds * 1000) });
    const [short] = await mediaLinks(still(0), [{ id: s.cv, filename: "cv.pdf", version: 1 }], 1);
    const exp = /exp=(\d+)/.exec(short.url)![1]!;
    const sig = /sig=([^&]+)/.exec(short.url)![1]!;
    expect(await verifyMediaLink(still(0), s.cv, "1", exp, sig)).toBe(1);
    expect(await verifyMediaLink(still(1), s.cv, "1", exp, sig)).toBeNull(); // a link of 1 s ends at its second
    expect(await verifyMediaLink(still(2), s.cv, "1", exp, sig)).toBeNull();
    expect(await verifyMediaLink(still(0), s.cv, "1", exp, sig.slice(0, -1))).toBeNull();
    expect(await verifyMediaLink(still(0), s.cv, "2", exp, sig)).toBeNull();
    expect(await verifyMediaLink(still(0), s.quotePdf, "1", exp, sig)).toBeNull();
    for (const bad of ["", "1.5", "-1", "1e9", " 1", "0x10", "1".repeat(13)]) expect(await verifyMediaLink(still(0), s.cv, "1", bad, sig), bad).toBeNull();
    expect(await verifyMediaLink(still(0), s.cv, null, exp, sig)).toBeNull();
    expect(await verifyMediaLink(still(0), s.cv, "1", null, sig)).toBeNull();
    expect(await verifyMediaLink(still(0), s.cv, "1", exp, null)).toBeNull();

    const [link] = await mediaLinks(owner, [{ id: s.cv, filename: "cv.pdf", version: 1 }]);
    const [other] = await mediaLinks(owner, [{ id: s.quotePdf, filename: "quote.pdf", version: 1 }]);
    expect((await SELF.fetch(link.url)).status).toBe(200);

    // Version 1 dropped past 10 versions: the link is a 404, never the latest.
    for (let i = 0; i < MEDIA_VERSIONS_KEPT; i++) await replaceMedia(owner, s.cv, { bytes: new TextEncoder().encode(`%PDF-${i}`), filename: "cv.pdf" });
    const dropped = await SELF.fetch(link.url);
    expect(dropped.status).toBe(404);
    const [latest] = await mediaLinks(owner, [{ id: s.cv, filename: "cv.pdf", version: MEDIA_VERSIONS_KEPT + 1 }]);
    expect((await SELF.fetch(latest.url)).status).toBe(200);

    // The item trashed: every link to it ends, links to other files stay.
    await trashMediaMany(owner, [s.cv], { force: true });
    expect((await SELF.fetch(latest.url)).status).toBe(404);
    expect((await SELF.fetch(other.url)).status).toBe(200);
  });

  it("restoring a trashed file does not bring its old links back; a new link opens", async () => {
    const s = await privateSite();
    const owner = ctxOf("owner");
    const [old] = await mediaLinks(owner, [{ id: s.cv, filename: "cv.pdf", version: 1 }]);
    const [other] = await mediaLinks(owner, [{ id: s.quotePdf, filename: "quote.pdf", version: 1 }]);
    expect((await SELF.fetch(old.url)).status).toBe(200);
    await trashMediaMany(owner, [s.cv], { force: true });
    expect((await SELF.fetch(old.url)).status).toBe(404);
    await restoreFromTrash(owner, s.cv);
    // The file is back (a key opens it) but every link made before the trash stays dead.
    expect((await SELF.fetch(`${ORIGIN}/media/${s.cv}/cv.pdf?v=1`, { headers: await bearer("sae") })).status).toBe(200);
    expect((await SELF.fetch(old.url)).status).toBe(404);
    const [fresh] = await mediaLinks(owner, [{ id: s.cv, filename: "cv.pdf", version: 1 }]);
    expect((await SELF.fetch(fresh.url)).status).toBe(200);
    expect((await SELF.fetch(other.url)).status).toBe(200); // other files' links are untouched
    // A second round ends the new link too.
    await trashMediaMany(owner, [s.cv], { force: true });
    await restoreFromTrash(owner, s.cv);
    expect((await SELF.fetch(fresh.url)).status).toBe(404);
  });

  it("pruning a private file to the trash ends its links for good, though a restore brings the file back", async () => {
    await privateSite();
    const owner = ctxOf("owner");
    const id = await uploadAs("u_owner", { private: "applications", hoursAgo: 3 });
    const [old] = await mediaLinks(owner, [{ id, filename: "upload.png", version: 1 }]);
    expect((await SELF.fetch(old.url)).status).toBe(200);
    expect((await pruneMedia(owner, { apply: true })).items.map((i) => i.id)).toContain(id);
    expect((await SELF.fetch(old.url)).status).toBe(404);
    await restoreFromTrash(owner, id);
    expect((await SELF.fetch(old.url)).status).toBe(404);
    const [fresh] = await mediaLinks(owner, [{ id, filename: "upload.png", version: 1 }]);
    expect((await SELF.fetch(fresh.url)).status).toBe(200);
  });

  it("links are made in input order, from one second to seven days", async () => {
    const s = await privateSite();
    const owner = ctxOf("owner");
    const links = await mediaLinks(owner, [
      { id: s.cv, filename: "cv.pdf", version: 1 }, { id: s.quotePdf, filename: "quote.pdf", version: 1 }, { id: s.photo, filename: "my photo.png", version: 1 },
    ]);
    expect(links.map((l) => l.url.split("?")[0])).toEqual([`${ORIGIN}/media/${s.cv}/cv.pdf`, `${ORIGIN}/media/${s.quotePdf}/quote.pdf`, `${ORIGIN}/media/${s.photo}/my%20photo.png`]);
    for (const l of links) expect((await SELF.fetch(l.url)).status).toBe(200);
    const left = (Date.parse(links[0]!.expiresAt) - Date.now()) / 1000;
    expect(left).toBeGreaterThan(MEDIA_LINK_DEFAULT_SECONDS - 5);
    expect(left).toBeLessThanOrEqual(MEDIA_LINK_DEFAULT_SECONDS);
    expect(await mediaLinks(owner, [])).toEqual([]);
    for (const bad of [0, -1, 1.5, MEDIA_LINK_MAX_SECONDS + 1, Number.NaN]) {
      await expect(mediaLinks(owner, [{ id: s.cv, filename: "cv.pdf", version: 1 }], bad)).rejects.toMatchObject({ code: "validation_failed" });
    }
    await expect(mediaLinks(owner, [{ id: s.cv, filename: "cv.pdf", version: 1 }], MEDIA_LINK_MAX_SECONDS)).resolves.toHaveLength(1);
  });

  it("a good link opens without a key and is not undone by a bad one", async () => {
    const s = await privateSite();
    const [link] = await mediaLinks(ctxOf("owner"), [{ id: s.cv, filename: "cv.pdf", version: 1 }]);
    // A bad key next to a good link: the link decides (no key needed).
    const res = await SELF.fetch(link.url, { headers: { Authorization: "Bearer nonsense" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toMatch(/^private, max-age=/);
  });

  it("public media is served as before, whatever key or signature is sent", async () => {
    const s = await privateSite();
    for (const [headers, query] of [
      [{}, ""], [{ Authorization: "Bearer nonsense" }, ""], [await bearer("sam"), ""], [{}, "&exp=1&sig=zzz"],
    ] as const) {
      const res = await SELF.fetch(`${ORIGIN}/media/${s.pub}/pub.png?v=1${query}`, { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    }
    const stable = await SELF.fetch(`${ORIGIN}/media/${s.pub}/pub.png`);
    expect(stable.headers.get("Cache-Control")).toBe("public, max-age=60");
    const notModified = await SELF.fetch(`${ORIGIN}/media/${s.pub}/pub.png?v=1`, { headers: { "If-None-Match": `"${s.pub}-v1"` } });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
  });

  it("hmacSign and hmacVerify agree, and refuse padding and other alphabets", async () => {
    await privateSite();
    const owner = ctxOf("owner");
    const sig = await hmacSign(owner, "hello");
    expect(sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await hmacVerify(owner, "hello", sig)).toBe(true);
    expect(await hmacVerify(owner, "hello!", sig)).toBe(false);
    expect(await hmacVerify(owner, "hello", `${sig}=`)).toBe(false);
    expect(await hmacVerify(owner, "hello", "")).toBe(false);
    expect(await hmacVerify(owner, "hello", `${sig}+`)).toBe(false);
  });
});

describe("a collection's private files through its trash", () => {
  it("trashing a collection closes its files and ends their links; restoring opens them but not old links; emptying deletes them", async () => {
    const s = await privateSite();
    const owner = ctxOf("owner");
    const { url } = await createMediaLink(owner, s.quotePdf);
    const withKey = async () => SELF.fetch(`https://cms.test/media/${s.quotePdf}/quote.pdf`, { headers: { Authorization: `Bearer ${await key("owner")}` } });
    const { id } = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'quotes'").first<{ id: string }>())!;
    await trashCollection(owner, "quotes");
    expect((await SELF.fetch(url)).status).toBe(404);
    expect((await withKey()).status).toBe(404);
    expect((await listTrash(owner)).filter((i) => i.type === "media")).toEqual([]);
    await restoreFromTrash(owner, id);
    expect((await SELF.fetch(url)).status).toBe(404);
    expect((await withKey()).status).toBe(200);
    await trashCollection(owner, "quotes");
    await emptyTrash(owner);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM media WHERE id = ?").bind(s.quotePdf).first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id = ?").bind(s.quotePdf).first()).toEqual({ n: 0 });
    expect(await env.MEDIA.head(`media/${s.quotePdf}`)).toBeNull();
    expect((await listActivity(owner, {})).items.filter((r) => r.action === "trash.empty").map((r) => r.label)).toContain(s.quotePdf);
  });

  it("emptying the trash keeps the rows of a collection's files when the collection is restored while their objects go", async () => {
    const s = await privateSite();
    const owner = ctxOf("owner");
    const { id } = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'quotes'").first<{ id: string }>())!;
    await trashCollection(owner, "quotes");
    // The restore lands between the read of the files and the batch that deletes rows (here: as the objects are deleted).
    const racing = {
      ...owner,
      bucket: Object.assign(Object.create(owner.bucket), {
        delete: async (keys: string | string[]) => {
          await restoreFromTrash(owner, id);
          return owner.bucket.delete(keys);
        },
      }),
    };
    await emptyTrash(racing);
    expect(await env.DB.prepare("SELECT collection FROM media WHERE id = ?").bind(s.quotePdf).first()).toEqual({ collection: "quotes" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM media_versions WHERE media_id = ?").bind(s.quotePdf).first()).toEqual({ n: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM collections WHERE name = 'quotes'").first()).toEqual({ n: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM entries WHERE id = ?").bind(s.quote).first()).toEqual({ n: 1 });
    expect((await listActivity(owner, {})).items.filter((r) => r.action === "trash.empty")).toEqual([]);
  });

  it("prune neither lists nor moves the unused files of a trashed collection; usage counts them as trashed", async () => {
    await privateSite();
    const owner = ctxOf("owner");
    const id = await uploadAs("u_owner", { private: "quotes", hoursAgo: 3, filename: "secret.png" });
    expect((await pruneMedia(owner, {})).items.map((i) => i.id)).toContain(id);
    await trashCollection(owner, "quotes");
    expect((await pruneMedia(owner, {})).items.map((i) => i.id)).not.toContain(id);
    const applied = await pruneMedia(owner, { apply: true });
    expect(applied.items.map((i) => i.id)).not.toContain(id);
    expect(JSON.stringify(applied)).not.toContain("secret.png");
    expect(await env.DB.prepare("SELECT deleted_at AS d FROM media WHERE id = ?").bind(id).first()).toEqual({ d: null });
    expect((await listActivity(owner, {})).items.filter((r) => r.action === "media.trash" && r.targetId === id)).toEqual([]);
    const u = await getUsage(owner);
    expect(u.media.unused.count).toBe((await pruneMedia(owner, {})).count);
    expect(u.media.trashed.count).toBeGreaterThanOrEqual(2); // the new file and quote.pdf, with their collection
  });

  it("prune --apply checks the open rule again when it moves: a collection trashed after the read keeps its files", async () => {
    await privateSite();
    const owner = ctxOf("owner");
    const id = await uploadAs("u_owner", { private: "quotes", hoursAgo: 3, filename: "late.png" });
    let trashed = false;
    // The collection goes to the trash between prune's read and its move (the first batch is the move).
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!trashed) {
              trashed = true;
              await env.DB.prepare("UPDATE collections SET deleted_at = ? WHERE name = 'quotes'").bind(new Date().toISOString()).run();
            }
            return target.batch(stmts);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const applied = await pruneMedia({ ...owner, db }, { apply: true });
    expect(trashed).toBe(true);
    expect(applied.items.map((i) => i.id)).not.toContain(id);
    expect(await env.DB.prepare("SELECT deleted_at AS d FROM media WHERE id = ?").bind(id).first()).toEqual({ d: null });
    expect((await listActivity(owner, {})).items.filter((r) => r.action === "media.trash" && r.targetId === id)).toEqual([]);
  });
});
