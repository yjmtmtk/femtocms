import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { getEntryRecord } from "../src/core/entries";
import { fixtures } from "./fixtures/images";
import { ORIGIN } from "./fixtures/users";
import { OWNER_KEY as K, json, withOwner } from "./fixtures/http";

// A submitter key sits in a public web page: everything it gets back is public. The owner (K) sets the site up; "form" is
// `users add form --roles inquiries=submitter`, with a generous limit so the refusals below (each counted,
// like any write) never run into rate_limited.
const NOW = "2026-12-18T00:00:00.000Z";
const CREATE_HINT = "A submitter key only creates drafts in a list collection.";
const STAFF_ERROR = {
  code: "forbidden", message: "This operation requires the contributor, editor, manager or admin role",
  hint: "A submitter key can only create drafts in its collections (POST /api/<collection>).",
};

interface Opts { body?: unknown; key?: string | null; headers?: Record<string, string>; raw?: BodyInit }
const api = (method: string, path: string, { body, key, headers, raw }: Opts = {}) =>
  SELF.fetch(`https://cms.test${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
const bodyOf = async (path: string, key: string | null) => json(await api("GET", path, { key }));
const mcpCall = (key: string, method: string) =>
  SELF.fetch("https://cms.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  });
const owner = () => createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" });

/** A submitter user with these collections and a key of it with a generous limit. */
async function submitterKey(name: string, collections: string[]): Promise<string> {
  expect((await api("POST", "/api/users", { key: K, body: { name, roles: Object.fromEntries(collections.map((c: string) => [c, "submitter"])) } })).status).toBe(201);
  const res = await api("POST", `/api/users/${name}/keys`, { key: K, body: { limits: ["1000/minute"] } });
  expect(res.status).toBe(201);
  return (await json(res)).key;
}
const create = async (collection: string, body: unknown, key = K): Promise<string> => {
  const res = await api("POST", `/api/${collection}`, { key, body });
  expect(res.status).toBe(201);
  return (await json(res)).id;
};

let form: string;
let held: string; // a published inquiry (slug "held", email "taken@x"): published, yet private
let trashed: string; // an inquiry in the trash (slug "gone", email "gone@x")

beforeEach(async () => {
  await withOwner(NOW);
  const collections = [
    { name: "inquiries", public: false, fields: [{ name: "email", type: "text", unique: true }, { name: "body", type: "text" }] },
    { name: "news", fields: [{ name: "title", type: "text" }, { name: "author", type: "reference", collection: "inquiries" }] },
    { name: "about", kind: "single", fields: [{ name: "title", type: "text" }] },
  ];
  for (const body of collections) expect((await api("POST", "/api/collections", { key: K, body })).status).toBe(201);
  held = await create("inquiries", { slug: "held", status: "published", data: { email: "taken@x", body: "first" } });
  trashed = await create("inquiries", { slug: "gone", data: { email: "gone@x", body: "old" } });
  expect((await api("DELETE", `/api/inquiries/${trashed}`, { key: K })).status).toBe(204);
  await create("news", { data: { title: "live", author: held }, status: "published" });
  await create("news", { data: { title: "draft", author: held } });
  form = await submitterKey("form", ["inquiries"]);
});

describe("a submitter key", () => {
  it("a submitter creates a draft in its private collection and gets only the id", async () => {
    const res = await api("POST", "/api/inquiries", { key: form, body: { data: { email: "a@x", body: "hi" } } });
    expect(res.status).toBe(201);
    const { id } = await json(res);
    expect({ id }).toEqual({ id: expect.stringMatching(/^e_/) });
    expect(await json(await api("POST", "/api/inquiries", { key: form, body: { data: { email: "b@x" } } }))).toEqual({ id: expect.stringMatching(/^e_/) });
    const stored = await getEntryRecord(owner(), "inquiries", id);
    const formId = (await env.DB.prepare("SELECT id FROM users WHERE name = 'form'").first<{ id: string }>())!.id;
    expect(stored).toMatchObject({ status: "draft", data: { email: "a@x", body: "hi" }, createdBy: formId, publishedAt: null });
    // A slug and an explicit draft status are taken; the answer is still the id alone.
    const slugged = await api("POST", "/api/inquiries", { key: form, body: { slug: "mine", status: "draft", data: { email: "c@x" } } });
    expect(slugged.status).toBe(201);
    expect(Object.keys(await json(slugged))).toEqual(["id"]);
    expect((await getEntryRecord(owner(), "inquiries", "mine")).status).toBe("draft");
    // The schema validates the data as for anyone else.
    const bad = await api("POST", "/api/inquiries", { key: form, body: { data: { email: 5 } } });
    expect(bad.status).toBe(422);
  });

  it("submitter reads nothing beyond the public", async () => {
    const id = await create("inquiries", { data: { email: "mine@x" } }, form);
    const expected: [string, number][] = [
      ["/api/inquiries", 404], [`/api/inquiries/${id}`, 404], [`/api/inquiries/${held}`, 404], ["/api/collections/inquiries", 404],
      ["/api/media", 403], ["/api/usage", 403], ["/api/trash", 403], [`/api/inquiries/${id}/revisions`, 403],
      [`/api/inquiries/${id}/revisions/r_000000000000`, 403], ["/api/media/m_000000000000/versions", 403],
      ["/api/users", 403], ["/api/keys", 403], ["/api/activity", 403], ["/api/export", 403], ["/api/webhook", 403],
    ];
    for (const [path, status] of expected) expect((await api("GET", path, { key: form })).status, path).toBe(status);
    // what a visitor reads, a submitter reads the same: expand included; asking for drafts is refused (401 without a key, 403 with this one)
    expect((await api("GET", "/api/news?status=draft", { key: null })).status).toBe(401);
    expect((await api("GET", "/api/news?status=draft", { key: form })).status).toBe(403);
    for (const path of ["/api/news?status=published", "/api/news?expand=author", "/api/news?status=published&expand=author", "/api/collections", "/api/about"])
      expect(await bodyOf(path, form), path).toEqual(await bodyOf(path, null));
    expect((await bodyOf("/api/collections", form)).items.map((c: { name: string }) => c.name)).not.toContain("inquiries");
    const refused = await mcpCall(form, "tools/list");
    expect(refused.status).toBe(403);
    expect((await json(refused)).error.code).toBe("forbidden");
  });

  it("a submitter cannot publish, edit, trash, upload, batch or write outside its scope", async () => {
    const mine = await create("inquiries", { data: { email: "mine@x", body: "hi" } }, form);
    const about = await submitterKey("aboutform", ["about"]);
    const code = async (res: Response) => [res.status, (await json(res)).error];
    const createRefused = { code: "forbidden", hint: CREATE_HINT };
    const draft = { email: "new@x" };

    // Creating anything but a draft in a list collection of its scope.
    for (const body of [
      { data: draft, status: "published" }, { data: draft, publishedAt: "2027-01-01T00:00:00Z" },
      { data: draft, unpublishAt: "2027-01-01T00:00:00Z" }, { data: draft, publishedAt: null }, { data: draft, unpublishAt: null },
    ]) {
      const [status, error] = await code(await api("POST", "/api/inquiries", { key: form, body }));
      expect(status, JSON.stringify(body)).toBe(403);
      expect(error).toMatchObject(createRefused);
    }
    expect(await code(await api("POST", "/api/about", { key: about, body: { data: { title: "x" } } }))).toEqual([403, expect.objectContaining(createRefused)]);
    expect(await code(await api("PUT", "/api/about", { key: about, body: { data: { title: "x" } } }))).toEqual([403, expect.objectContaining(STAFF_ERROR)]);
    // Where its table gives no role.
    for (const [path, key] of [["/api/news", form], ["/api/about", form], ["/api/inquiries", about], ["/api/nothing", form]] as const) {
      const [status, error] = await code(await api("POST", path, { key, body: { data: { title: "x" } } }));
      expect(status, path).toBe(403);
      expect(error.message).toBe(`This key has no role in "${path.slice(5)}"`);
    }

    // Every other write, its own draft included.
    const writes: [string, string, unknown?, BodyInit?][] = [
      ["PATCH", `/api/inquiries/${mine}`, { data: { body: "changed" } }],
      ["POST", `/api/inquiries/${mine}/publish`], ["POST", `/api/inquiries/${held}/unpublish`],
      ["POST", `/api/inquiries/${mine}/unpublish`], ["POST", `/api/inquiries/${mine}/review`],
      ["DELETE", `/api/inquiries/${mine}`], ["DELETE", `/api/inquiries/${held}`],
      ["POST", `/api/inquiries/${mine}/revisions/r_000000000000/restore`], ["POST", `/api/inquiries/${mine}/preview`],
      ["POST", "/api/inquiries/batch", { items: [{ slug: "b1", create: true, data: { email: "b1@x" } }] }],
      ["POST", `/api/trash/${trashed}/restore`], ["DELETE", "/api/trash"],
      ["POST", "/api/media?filename=a.png", undefined, fixtures.png], ["POST", "/api/media/uploads", { filename: "a.png", size: 10 }],
      ["POST", "/api/media/delete", { ids: ["m_000000000000"] }], ["POST", "/api/media/prune", {}],
      ["PATCH", "/api/media/m_000000000000", { alt: "x" }],
      ["POST", "/api/collections", { name: "x", fields: [] }], ["PATCH", "/api/collections/inquiries", { label: "x" }],
      ["DELETE", "/api/collections/inquiries"],
      ["POST", "/api/users", { name: "x", roles: { "*": "editor" } }], ["POST", "/api/users/form/keys", {}], ["DELETE", "/api/users/form"],
      ["PUT", "/api/webhook", { url: "https://hook.example" }], ["POST", "/api/import", { data: {} }], ["POST", "/api/reset"],
    ];
    for (const [method, path, body, raw] of writes) {
      const res = await api(method, path, { key: form, body, raw });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await json(res)).error.code, `${method} ${path}`).toBe("forbidden");
    }
    // The staff routes say what a submitter key is for.
    expect((await json(await api("PATCH", `/api/inquiries/${mine}`, { key: form, body: { data: {} } }))).error).toMatchObject(STAFF_ERROR);
    expect((await json(await api("POST", "/api/inquiries/batch", { key: form, body: { items: [{ slug: "b", create: true, data: {} }] } }))).error)
      .toMatchObject(STAFF_ERROR);

    // Nothing changed.
    const a = owner();
    expect(await getEntryRecord(a, "inquiries", mine)).toMatchObject({ status: "draft", data: { email: "mine@x", body: "hi" } });
    expect(await getEntryRecord(a, "inquiries", held)).toMatchObject({ status: "published", data: { email: "taken@x", body: "first" } });
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM entries e JOIN collections c ON c.id = e.collection_id WHERE c.name = ?")
      .bind("inquiries").first<{ n: number }>();
    expect(count!.n).toBe(3); // held, trashed and mine
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM entries e JOIN collections c ON c.id = e.collection_id WHERE c.name = 'about'").first<{ n: number }>())!.n).toBe(0);
  });

  it("submitter conflicts name no other entry", async () => {
    const res = await api("POST", "/api/inquiries", { key: form, body: { data: { email: "taken@x", body: "again" } } });
    expect(res.status).toBe(422);
    const err = (await json(res)).error;
    expect(err.code).toBe("validation_failed");
    expect(err.hint).toBe("Use another value.");
    expect(err.issues).toEqual([expect.objectContaining({ path: "data.email", received: "taken@x" })]);
    // A value held by an entry in the trash: the same answer, nothing about the trash.
    const gone = (await json(await api("POST", "/api/inquiries", { key: form, body: { data: { email: "gone@x" } } }))).error;
    expect(gone).toMatchObject({ code: "validation_failed", hint: "Use another value." });
    // A slug another entry holds, live or in the trash.
    const slugErrors = [];
    for (const slug of ["held", "gone"]) {
      const r = await api("POST", "/api/inquiries", { key: form, body: { slug, data: { email: `${slug}-new@x` } } });
      expect(r.status).toBe(409);
      const e = (await json(r)).error;
      expect(e).toMatchObject({ code: "conflict", hint: "Use a different slug." });
      slugErrors.push(e);
    }
    for (const e of [err, gone, ...slugErrors]) {
      const text = JSON.stringify(e);
      expect(text).not.toContain(held);
      expect(text).not.toContain(trashed);
      expect(text).not.toMatch(/trash/i);
    }
    // Every other role keeps today's hints, which name the holder.
    const ownerErr = (await json(await api("POST", "/api/inquiries", { key: K, body: { data: { email: "taken@x" } } }))).error;
    expect(ownerErr.hint).toBe(`email is used by ${held} (slug "held"). Use another value.`);
    const ownerGone = (await json(await api("POST", "/api/inquiries", { key: K, body: { data: { email: "gone@x" } } }))).error;
    expect(ownerGone.hint).toContain(`${trashed} (slug "gone"), which is in the trash`);
    const ownerSlug = (await json(await api("POST", "/api/inquiries", { key: K, body: { slug: "gone", data: {} } }))).error;
    expect(ownerSlug.hint).toMatch(/^That slug is held by an entry in the trash/);
  });

  it("a page can post with the key from another origin (CORS preflight allows Authorization)", async () => {
    const preflight = await SELF.fetch("https://cms.test/api/inquiries", {
      method: "OPTIONS",
      headers: {
        Origin: "https://shop.example", "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")?.split(",")).toContain("POST");
    expect(preflight.headers.get("access-control-allow-headers")?.toLowerCase().split(",")).toEqual(expect.arrayContaining(["authorization", "content-type"]));
    const res = await api("POST", "/api/inquiries", { key: form, body: { data: { email: "cors@x" } }, headers: { Origin: "https://shop.example" } });
    expect(res.status).toBe(201);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});
