import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createEntry, unpublishEntry, updateEntry } from "../src/core/entries";
import { bootstrapSql } from "../src/core/key-format";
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
