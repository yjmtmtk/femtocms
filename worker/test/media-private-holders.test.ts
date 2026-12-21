import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection, updateCollection } from "../src/core/collections";
import { createEntry, unpublishEntry, updateEntry } from "../src/core/entries";
import { bootstrapSql } from "../src/core/key-format";
import { hiddenMedia } from "../src/core/media-access";
import { createPreviewUrl } from "../src/core/preview";
import { trashEntry } from "../src/core/trash";
import { app } from "../src/index";
import { countingDb } from "./fixtures/count-db";
import { json } from "./fixtures/http";
import { api, K } from "./fixtures/ledger";
import { PDF, uploadAs } from "./fixtures/private";
import { ORIGIN, userCtx, userKey } from "./fixtures/users";

// 0.37.0: a file private to a collection opens for its editors (and above), for its uploader, and for those who read a live
// entry of that collection holding it. A reader reads published live entries, a contributor published entries and its own
// drafts. Trashed entries and revisions hold nothing; a submitter opens nothing; a signed link opens as issued.
const owner = () => userCtx("admin", "u_owner", "owner");
const ed = () => userCtx({ minutes: "editor" }, "u_ed", "ed");
const c1 = () => userCtx({ minutes: "contributor" }, "u_c1", "c1");
const DAY = 24 * 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * `minutes` (private: `title` text, `file` file, `body` markdown), the owner key `K` and the keys of a reader `r`
 * (`"*": reader`), contributors `c1` and `c2`, the editor `ed` and a submitter. Files (uploaded by the owner unless said):
 * `fPub` held by a published entry, `fDraft` only by ed's draft, `fSched` by a scheduled entry, `fExp` by an expired one,
 * `fRev` only by a revision, `fTrash` only by a trashed entry, `fC1` (c1's) by c1's draft, `fUp` (c2's) by nothing.
 */
async function site() {
  await env.DB.exec(await bootstrapSql(K, "2026-12-01T00:00:00.000Z"));
  await createCollection(owner(), {
    name: "minutes", public: false,
    fields: [{ name: "title", type: "text" }, { name: "file", type: "file" }, { name: "body", type: "markdown" }],
  });
  const keys = {
    r: await userKey({ "*": "reader" }, "r"),
    c1: await userKey({ minutes: "contributor" }, "c1"),
    c2: await userKey({ minutes: "contributor" }, "c2"),
    ed: await userKey({ minutes: "editor" }, "ed"),
    sub: await userKey("submitter", "sub", "u_sub", { collections: ["minutes"] }),
  };
  const up = (name: string, by = "u_owner") => uploadAs(by, { private: "minutes", bytes: PDF, filename: `${name}.pdf` });
  const f = {
    fPub: await up("pub"), fDraft: await up("draft"), fSched: await up("sched"), fExp: await up("exp"), fRev: await up("rev"),
    fTrash: await up("trash"), fC1: await up("c1", "u_c1"), fUp: await up("up", "u_c2"),
  };
  const entry = async (file: string, opts: { by?: () => ReturnType<typeof owner>; published?: boolean; publishedAt?: string; unpublishAt?: string } = {}) =>
    (await createEntry((opts.by ?? ed)(), "minutes", {
      data: { title: file, file }, ...(opts.published === false ? {} : { status: "published" as const }),
      ...(opts.publishedAt ? { publishedAt: opts.publishedAt } : {}), ...(opts.unpublishAt ? { unpublishAt: opts.unpublishAt } : {}),
    })).id;
  const now = Date.now();
  const e = {
    pub: await entry(f.fPub),
    draft: await entry(f.fDraft, { published: false }),
    sched: await entry(f.fSched, { publishedAt: iso(now + DAY) }),
    exp: await entry(f.fExp, { publishedAt: iso(now - 2 * DAY), unpublishAt: iso(now + DAY) }),
    rev: await entry(f.fRev),
    trash: await entry(f.fTrash),
    c1: await entry(f.fC1, { by: c1, published: false }),
  };
  // Expired: its unpublish date has passed (set in place: a write refuses a date in the past).
  await env.DB.prepare("UPDATE entries SET unpublish_at = ? WHERE id = ?").bind(iso(now - DAY), e.exp).run();
  await updateEntry(ed(), "minutes", e.rev, { data: { title: "rev", file: null } });
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_revisions WHERE instr(data, ?) > 0").bind(f.fRev).first<{ n: number }>())!.n)
    .toBeGreaterThan(0);
  await trashEntry(ed(), "minutes", e.trash);
  return { keys, f, e };
}

type Site = Awaited<ReturnType<typeof site>>;
const ALL = (s: Site) => Object.values(s.f);

/** The ids among `ids` whose media URL serves the file to `key` (a bearer GET), the others answering 404. */
async function served(key: string, ids: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    const res = await SELF.fetch(`${ORIGIN}/media/${id}/x.pdf`, { headers: { Authorization: `Bearer ${key}` } });
    if (res.status === 200) out.push(id);
    else expect(res.status).toBe(404);
    await res.arrayBuffer();
  }
  return out.sort();
}

/** The ids among `ids` that the staff media paths (versions, url and the list) give `key`; the others answer as missing. */
async function staffOpens(key: string, ids: string[]): Promise<string[]> {
  const listed = new Set(((await json(await api("GET", "/api/media?limit=100", { key }))).items as { id: string }[]).map((m) => m.id));
  const out: string[] = [];
  for (const id of ids) {
    const answers = [
      await api("GET", `/api/media/${id}/versions`, { key }),
      await api("POST", `/api/media/${id}/url`, { key }),
    ];
    const statuses = answers.map((r) => r.status);
    for (const r of answers) await r.arrayBuffer();
    if (statuses.every((x) => x === 200)) {
      expect(listed.has(id)).toBe(true);
      out.push(id);
    } else {
      expect(statuses).toEqual([404, 404]);
      expect(listed.has(id)).toBe(false);
    }
  }
  return out.sort();
}

const sorted = (...ids: string[]) => [...ids].sort();

// Each test builds the whole site and makes dozens of requests.
describe("private files open for those who read an entry holding them", { timeout: 30_000 }, () => {
  it("a reader opens only files held by a live published entry", async () => {
    const s = await site();
    expect(await served(s.keys.r, ALL(s))).toEqual([s.f.fPub]);
    // The entry answer carries the link; the staff paths stay closed to a reader.
    const file = (await json(await api("GET", `/api/minutes/${s.e.pub}`, { key: s.keys.r }))).data.file;
    expect(file).toMatchObject({ id: s.f.fPub, private: "minutes", url: expect.stringContaining("sig=") });
    expect((await api("GET", `/api/media/${s.f.fPub}/versions`, { key: s.keys.r })).status).toBe(403);
    // An editor's media paths give every file.
    expect(await staffOpens(s.keys.ed, ALL(s))).toEqual(sorted(...ALL(s)));
  });

  it("a contributor opens files of its own drafts and of published entries, and its own unheld upload", async () => {
    const s = await site();
    const { fPub, fSched, fExp, fC1, fUp } = s.f;
    // Published means the status (a contributor reads scheduled and expired entries too); drafts only its own.
    expect(await staffOpens(s.keys.c1, ALL(s))).toEqual(sorted(fPub, fSched, fExp, fC1));
    expect(await staffOpens(s.keys.c2, ALL(s))).toEqual(sorted(fPub, fSched, fExp, fUp));
    expect(await served(s.keys.c1, ALL(s))).toEqual(sorted(fPub, fSched, fExp, fC1));
    expect(await served(s.keys.c2, ALL(s))).toEqual(sorted(fPub, fSched, fExp, fUp));
  });

  it("an editor opens every file; a submitter none", async () => {
    const s = await site();
    expect(await served(s.keys.ed, ALL(s))).toEqual(sorted(...ALL(s)));
    expect(await served(K, ALL(s))).toEqual(sorted(...ALL(s)));
    expect(await served(s.keys.sub, ALL(s))).toEqual([]);
    // The submitter's own upload stays closed to it too.
    const own = await uploadAs("u_sub", { private: "minutes", bytes: PDF, filename: "own.pdf", form: true });
    expect(await served(s.keys.sub, [own])).toEqual([]);
  });

  it("the entry answer's url of a private file needs no extra statement", async () => {
    const s = await site();
    const two = await uploadAs("u_owner", { private: "minutes", bytes: PDF, filename: "two.pdf" });
    const id = (await createEntry(ed(), "minutes", {
      data: { title: "Two", file: s.f.fPub, body: `See [two](/media/${two}/two.pdf).` }, status: "published",
    })).id;
    await env.DB.prepare("UPDATE keys SET last_used_at = ?").bind(new Date().toISOString()).run();
    const exec = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const read = async (key: string) => {
      const counter = countingDb(env.DB);
      const res = await app.request(`${ORIGIN}/api/minutes/${id}?html=1`, { headers: { Authorization: `Bearer ${key}` } },
        { ...env, DB: counter.db }, exec);
      expect(res.status).toBe(200);
      return { body: await json(res), calls: counter.calls.length };
    };
    await read(K); // the first link of the site makes its signing secret
    const reader = await read(s.keys.r), editor = await read(s.keys.ed);
    expect(reader.body.data.file).toMatchObject({ id: s.f.fPub, url: expect.stringContaining("sig=") });
    expect(reader.body.html.body).toContain(`/media/${two}/two.pdf?v=1&amp;exp=`);
    expect(reader.calls).toBe(editor.calls);
  });

  it("a preview still opens its entry's files", async () => {
    const s = await site();
    const { token } = await createPreviewUrl(owner(), "minutes", s.e.draft);
    const file = (await json(await api("GET", `/api/minutes/${s.e.draft}?preview=${token}`))).data.file;
    expect(file).toMatchObject({ id: s.f.fDraft, private: "minutes", url: expect.stringContaining("sig=") });
    expect((await SELF.fetch(file.url)).status).toBe(200);
    // The public still reads the file as missing.
    expect((await SELF.fetch(`${ORIGIN}/media/${s.f.fDraft}/draft.pdf`)).status).toBe(404);
  });

  it("unpublishing the only holder closes the file for a reader; a link made before still opens", async () => {
    const s = await site();
    const link = (await json(await api("GET", `/api/minutes/${s.e.pub}`, { key: s.keys.r }))).data.file.url as string;
    await unpublishEntry(ed(), "minutes", s.e.pub);
    expect(await served(s.keys.r, [s.f.fPub])).toEqual([]);
    expect((await json(await api("GET", `/api/minutes/${s.e.pub}`, { key: s.keys.r }))).error.code).toBe("not_found");
    const res = await SELF.fetch(link);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect((await SELF.fetch(`${ORIGIN}/media/${s.f.fPub}/pub.pdf`)).status).toBe(404); // the public, as before
  });
});

// 0.37.0: learning an id must not open a file. A write may add a file private to the entry's collection only if the writer
// may open it (a submitter: only its own uploads). Ids the stored data already held, and ids a field default names, stay.
const NOT_FOUND = "media not found (missing, in the trash, private to another collection, or a file you may not open)";
const EXPECTED = "a public media id, or one private to this collection";
const MISSING = "m_000000000000";

/**
 * `minutes` (private: `title` text, `file` file, `files` file multiple, `body` markdown) and the single `memo` (private:
 * `file` file), the owner key `K` and the keys of `c1` (contributor in both), `ed` (editor in both) and a submitter `sub`
 * in minutes. Files: `fOwn` (the owner's, private to minutes, held by nothing), `fC1` (c1's), `fSub` (sub's form upload),
 * `mOwn` (the owner's, private to memo).
 */
async function writeSite() {
  await env.DB.exec(await bootstrapSql(K, "2026-12-01T00:00:00.000Z"));
  await createCollection(owner(), {
    name: "minutes", public: false,
    fields: [
      { name: "title", type: "text" }, { name: "file", type: "file" }, { name: "files", type: "file", multiple: true },
      { name: "body", type: "markdown" },
    ],
  });
  await createCollection(owner(), { name: "memo", kind: "single", public: false, fields: [{ name: "file", type: "file" }] });
  const keys = {
    c1: await userKey({ minutes: "contributor", memo: "contributor" }, "c1"),
    ed: await userKey({ minutes: "editor", memo: "editor" }, "ed"),
    sub: await userKey("submitter", "sub", "u_sub", { collections: ["minutes"] }),
  };
  const up = (name: string, by: string, to = "minutes", form = false) =>
    uploadAs(by, { private: to, bytes: PDF, filename: `${name}.pdf`, form });
  const f = {
    fOwn: await up("own", "u_owner"), fC1: await up("c1", "u_c1"), fSub: await up("sub", "u_sub", "minutes", true),
    mOwn: await up("memo", "u_owner", "memo"),
  };
  return { keys, f };
}

const link = (id: string) => `See [it](/media/${id}/it.pdf).`;
const issuesOf = async (res: Response) => {
  const body = await json(res);
  expect([res.status, body.error?.code]).toEqual([422, "validation_failed"]);
  return (body.error.issues as { path: string; message: string; received: unknown }[]).map((i) => [i.path, i.message, i.received]);
};
const created = async (res: Response) => {
  const body = await json(res);
  expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  return body as { id: string };
};
const fileOf = async (key: string, id: string) => (await json(await api("GET", `/api/minutes/${id}`, { key }))).data.file;

describe("a write adds a private file only if the writer may open it", { timeout: 30_000 }, () => {
  it("a contributor cannot put another's private file id into its own draft", async () => {
    const { keys, f } = await writeSite();
    const forms: [Record<string, unknown>, string][] = [
      [{ file: f.fOwn }, "data.file"], [{ files: [f.fC1, f.fOwn] }, "data.files[1]"], [{ body: link(f.fOwn) }, "data.body"],
    ];
    const own = (await created(await api("POST", "/api/minutes", { key: keys.c1, body: { data: { title: "mine" } } }))).id;
    for (const [data, path] of forms) {
      const one = [[path, NOT_FOUND, f.fOwn]];
      expect(await issuesOf(await api("POST", "/api/minutes", { key: keys.c1, body: { data: { title: "x", ...data } } }))).toEqual(one);
      expect(await issuesOf(await api("PATCH", `/api/minutes/${own}`, { key: keys.c1, body: { data } }))).toEqual(one);
      expect(await issuesOf(await api("POST", "/api/minutes/batch", {
        key: keys.c1, body: { items: [{ slug: "a", create: true, data: { title: "ok" } }, { slug: "b", create: true, data }, { id: own, data }] },
      }))).toEqual([[`items[1].${path}`, NOT_FOUND, f.fOwn], [`items[2].${path}`, NOT_FOUND, f.fOwn]]);
    }
    const res = await api("POST", "/api/minutes", { key: keys.c1, body: { data: { file: f.fOwn } } });
    expect((await json(res)).error.issues).toEqual([{ path: "data.file", message: NOT_FOUND, expected: EXPECTED, received: f.fOwn }]);
    // PUT on a single: creating it, then changing it.
    expect(await issuesOf(await api("PUT", "/api/memo", { key: keys.c1, body: { data: { file: f.mOwn } } }))).toEqual([["data.file", NOT_FOUND, f.mOwn]]);
    await created(await api("PUT", "/api/memo", { key: keys.c1, body: { data: {} } }));
    expect(await issuesOf(await api("PUT", "/api/memo", { key: keys.c1, body: { data: { file: f.mOwn } } }))).toEqual([["data.file", NOT_FOUND, f.mOwn]]);
    // Revision restore: an editor put fOwn into c1's draft and took it out again; c1 may not bring it back.
    await created(await api("PATCH", `/api/minutes/${own}`, { key: keys.ed, body: { data: { file: f.fOwn } } }));
    await created(await api("PATCH", `/api/minutes/${own}`, { key: keys.ed, body: { data: { file: null } } }));
    const rev = await env.DB.prepare("SELECT id FROM entry_revisions WHERE entry_id = ? AND instr(data, ?) > 0").bind(own, f.fOwn).first<{ id: string }>();
    const restore = await api("POST", `/api/minutes/${own}/revisions/${rev!.id}/restore`, { key: keys.c1 });
    expect(await issuesOf(restore)).toEqual([["data.file", NOT_FOUND, f.fOwn]]);
    // Nothing above was saved; its own upload goes in.
    expect(await fileOf(keys.c1, own)).toBeUndefined();
    const ok = (await created(await api("POST", "/api/minutes", { key: keys.c1, body: { data: { file: f.fC1, body: link(f.fC1) } } }))).id;
    expect((await fileOf(keys.c1, ok)).id).toBe(f.fC1);
    // The editor may restore it.
    await created(await api("POST", `/api/minutes/${own}/revisions/${rev!.id}/restore`, { key: keys.ed }));
  });

  it("the whole answer is the one a missing id gets: create, a list item, batch and restore", async () => {
    const { keys, f } = await writeSite();
    /** The error body of `send(id)`, the id written as <id>. */
    const body = async (res: Response, id: string) => {
      expect(res.status).toBe(422);
      return JSON.stringify((await json(res)).error).replaceAll(id, "<id>");
    };
    const same = async (send: (id: string) => Promise<Response>) =>
      expect(await body(await send(f.fOwn), f.fOwn)).toBe(await body(await send(MISSING), MISSING));
    await same((id) => api("POST", "/api/minutes", { key: keys.c1, body: { data: { title: "x", file: id } } }));
    await same((id) => api("POST", "/api/minutes", { key: keys.c1, body: { data: { files: [f.fC1, id] } } }));
    const own = (await created(await api("POST", "/api/minutes", { key: keys.c1, body: { data: { title: "mine" } } }))).id;
    await same((id) => api("POST", "/api/minutes/batch", {
      key: keys.c1, body: { items: [{ id: own, data: { title: "ok" } }, { slug: "b", create: true, data: { files: [id] } }] },
    }));
    // Restore: a revision holding fOwn, and one holding a file now in the trash (missing for everyone).
    const gone = await uploadAs("u_owner", { private: "minutes", bytes: PDF, filename: "gone.pdf" });
    const revOf = async (id: string) => {
      await created(await api("PATCH", `/api/minutes/${own}`, { key: keys.ed, body: { data: { file: id } } }));
      await created(await api("PATCH", `/api/minutes/${own}`, { key: keys.ed, body: { data: { file: null } } }));
      return (await env.DB.prepare("SELECT id FROM entry_revisions WHERE entry_id = ? AND instr(data, ?) > 0").bind(own, id).first<{ id: string }>())!.id;
    };
    const revs = { [f.fOwn]: await revOf(f.fOwn), [gone]: await revOf(gone) };
    await env.DB.prepare("UPDATE media SET deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), gone).run();
    const restore = (id: string) => api("POST", `/api/minutes/${own}/revisions/${revs[id]}/restore`, { key: keys.c1 });
    const hidden = await body(await restore(f.fOwn), f.fOwn);
    expect(hidden).toBe(await body(await restore(gone), gone));
    expect(JSON.parse(hidden).hint).toContain("The revision uses media or entries that are missing");
  });

  it("a private file with no uploader on record is not added by a contributor, and still opens only for an editor", async () => {
    const { keys } = await writeSite();
    const orphan = await uploadAs("u_owner", { private: "minutes", bytes: PDF, filename: "orphan.pdf" });
    await env.DB.prepare("UPDATE media SET created_by = NULL WHERE id = ?").bind(orphan).run();
    const own = (await created(await api("POST", "/api/minutes", { key: keys.c1, body: { data: { title: "mine" } } }))).id;
    expect(await issuesOf(await api("PATCH", `/api/minutes/${own}`, { key: keys.c1, body: { data: { file: orphan } } })))
      .toEqual([["data.file", NOT_FOUND, orphan]]);
    expect(await hiddenMedia(c1(), [orphan])).toEqual(new Set([orphan]));
    expect(await served(keys.c1, [orphan])).toEqual([]);
    expect(await served(keys.ed, [orphan])).toEqual([orphan]);
  });

  it("an id already stored is kept on update", async () => {
    const { keys, f } = await writeSite();
    const own = (await created(await api("POST", "/api/minutes", { key: keys.c1, body: { data: { title: "mine" } } }))).id;
    await created(await api("PATCH", `/api/minutes/${own}`, { key: keys.ed, body: { data: { file: f.fOwn, files: [f.fOwn] } } }));
    await created(await api("PATCH", `/api/minutes/${own}`, { key: keys.c1, body: { data: { title: "renamed" } } }));
    await created(await api("POST", "/api/minutes/batch", { key: keys.c1, body: { items: [{ id: own, data: { title: "again" } }] } }));
    expect((await fileOf(keys.c1, own)).id).toBe(f.fOwn);
  });

  it("an id moved from a field into a Markdown link of the same entry is kept", async () => {
    const { keys, f } = await writeSite();
    const own = (await created(await api("POST", "/api/minutes", { key: keys.c1, body: { data: { title: "mine" } } }))).id;
    await created(await api("PATCH", `/api/minutes/${own}`, { key: keys.ed, body: { data: { file: f.fOwn } } }));
    await created(await api("PATCH", `/api/minutes/${own}`, { key: keys.c1, body: { data: { file: null, body: link(f.fOwn) } } }));
    const back = await json(await api("GET", `/api/minutes/${own}`, { key: keys.c1 }));
    expect(back.data.body).toContain(f.fOwn);
  });

  it("an id from a field default is exempt", async () => {
    const { keys, f } = await writeSite();
    await updateCollection(owner(), "minutes", {
      fields: [
        { name: "title", type: "text" }, { name: "file", type: "file" }, { name: "files", type: "file", multiple: true },
        { name: "body", type: "markdown" }, { name: "seal", type: "file", default: f.fOwn },
      ],
    });
    const id = (await created(await api("POST", "/api/minutes", { key: keys.c1, body: { data: { title: "x" } } }))).id;
    expect((await json(await api("GET", `/api/minutes/${id}`, { key: keys.c1 }))).data.seal.id).toBe(f.fOwn);
  });

  it("a submitter's draft may name its own upload but not another's", async () => {
    const { keys, f } = await writeSite();
    expect(Object.keys(await created(await api("POST", "/api/minutes", { key: keys.sub, body: { data: { title: "a", file: f.fSub } } })))).toEqual(["id"]);
    expect(await issuesOf(await api("POST", "/api/minutes", { key: keys.sub, body: { data: { title: "b", file: f.fOwn } } })))
      .toEqual([["data.file", NOT_FOUND, f.fOwn]]);
  });

  it("an editor adds any file of its collection", async () => {
    const { keys, f } = await writeSite();
    const id = (await created(await api("POST", "/api/minutes", {
      key: keys.ed, body: { data: { file: f.fOwn, files: [f.fC1, f.fSub], body: link(f.fOwn) } },
    }))).id;
    expect((await fileOf(keys.ed, id)).id).toBe(f.fOwn);
    await created(await api("PUT", "/api/memo", { key: keys.ed, body: { data: { file: f.mOwn } } }));
  });
});
