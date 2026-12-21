import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { inviteUser } from "../src/core/invitations";
import { uploadMedia } from "../src/core/media";
import { pruneMedia } from "../src/core/media-usage";
import { restrictedNames } from "../src/core/role-table";
import { rolesJson, type RoleTable } from "../src/core/roles";
import { listTrash, restoreFromTrash, trashCollection } from "../src/core/trash";
import { UPLOAD_HINT } from "../src/core/media-access";
import { instructions, mcpRights } from "../src/mcp/instructions";
import { fixtures } from "./fixtures/images";
import { OWNER_KEY as K, api, json, withOwner } from "./fixtures/http";
import { call, connect, errorOf } from "./fixtures/mcp";
import { ORIGIN, userCtx, userKey } from "./fixtures/users";

// 0.37.0: a restricted collection is closed to "*": only a table that names it, a manager and an admin reach it. The caller's
// table is expanded at authentication (and met with a child key's own table), so every access check follows.

const admin = () => createCtx(env, ORIGIN, "admin");
const title = { name: "title", type: "text" };

let hrId: string;
let newsId: string;

const created = async (method: string, path: string, body: unknown, key = K) => {
  const res = await api(method, path, { key, body });
  expect(res.status, `${method} ${path}: ${JSON.stringify(await res.clone().json())}`).toBeLessThan(300);
  return json(res);
};

beforeEach(async () => {
  await withOwner();
  await created("POST", "/api/collections", {
    name: "hr-files", public: false, restricted: true, fields: [title, { name: "amount", type: "number" }],
  });
  await created("POST", "/api/collections", { name: "news", fields: [title, { name: "file", type: "reference", collection: "hr-files" }] });
  await created("POST", "/api/collections", { name: "memo", public: false, fields: [title] });
  hrId = (await created("POST", "/api/hr-files", { data: { title: "h", amount: 3 }, status: "published" })).id;
  newsId = (await created("POST", "/api/news", { data: { title: "n", file: hrId }, status: "published" })).id;
});

const names = async (key: string) => (await json(await api("GET", "/api/collections", { key }))).items.map((c: { name: string }) => c.name);
const NOT_FOUND = { code: "not_found", message: 'Collection "hr-files" not found' };
const NOT_FOUND_HINT = "See the existing collections with collections list, or list_collections over MCP.";

/** A child key of `root` made over the HTTP API, then given its own table with SQL (Task 10 adds the creation surface). */
async function childWithTable(root: string, roles: RoleTable): Promise<string> {
  const made = await created("POST", "/api/keys", { label: "script" }, root);
  await env.DB.prepare("UPDATE keys SET roles = ? WHERE id = ?").bind(rolesJson(roles), made.info.id).run();
  return made.key;
}

/** /mcp refuses a key whose effective strongest role is reader as it refuses any reader key. */
const READER_MCP = {
  code: "forbidden", message: "This operation requires the contributor, editor, manager or admin role",
  hint: "A reader can only read published entries. Ask a contributor or editor there to do this, or whoever manages you (a manager or admin, or the delegate who invited you) to change your roles.",
};
const keyHint = (own: string, c: string) =>
  `This key's own table (${own}) gives no role in "${c}", though your roles do: use another key, or make a child key whose roles name "${c}".`;

const mcp = (key: string) =>
  api("POST", "/mcp", {
    key, body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { Accept: "application/json, text/event-stream" },
  });

describe("restricted collections", () => {
  it('a "*" reader does not list, read, expand into, stat, or write a restricted collection; a named entry, a manager and an admin do', async () => {
    const reader = await userKey({ "*": "reader" }, "rea");
    expect(await names(reader)).toEqual(["memo", "news"]);
    let res = await api("GET", "/api/hr-files", { key: reader });
    expect(res.status).toBe(404);
    expect((await json(res)).error).toMatchObject(NOT_FOUND);
    expect((await api("GET", `/api/hr-files/${hrId}`, { key: reader })).status).toBe(404);
    expect((await json(await api("GET", `/api/news/${newsId}?expand=file`, { key: reader }))).data.file).toBeNull();
    res = await api("GET", "/api/hr-files?stats=amount", { key: reader });
    expect(res.status).toBe(404);
    expect((await json(res)).error).toMatchObject(NOT_FOUND);
    expect((await api("POST", "/api/hr-files", { key: reader, body: { data: { title: "x" } } })).status).toBe(403);

    const named = await userKey({ "*": "reader", "hr-files": "reader" }, "named");
    const manager = await userKey({ "*": "manager" }, "mia");
    for (const key of [named, manager, K]) {
      expect(await names(key)).toEqual(["hr-files", "memo", "news"]);
      expect((await json(await api("GET", "/api/hr-files", { key }))).items.map((e: { id: string }) => e.id)).toEqual([hrId]);
      expect((await json(await api("GET", `/api/news/${newsId}?expand=file`, { key }))).data.file).toMatchObject({ id: hrId });
      expect((await json(await api("GET", "/api/hr-files?stats=amount", { key }))).entries).toBe(1);
    }
  });

  it('a "*" editor\'s write in a hidden collection answers as for an unknown name, on every route', async () => {
    const ed = await userKey({ "*": "editor" }, "ed");
    const media = (await created("POST", "/api/media?new=1", { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "p.png" })).id;
    const writes: [string, (c: string) => string, unknown?][] = [
      ["POST", (c) => `/api/${c}`, { data: { title: "x" } }],
      ["PUT", (c) => `/api/${c}`, { data: { title: "x" } }],
      ["PATCH", (c) => `/api/${c}/${hrId}`, { data: { title: "x" } }],
      ["DELETE", (c) => `/api/${c}/${hrId}`],
      ["POST", (c) => `/api/${c}/${hrId}/publish`],
      ["POST", (c) => `/api/${c}/${hrId}/unpublish`],
      ["POST", (c) => `/api/${c}/${hrId}/review`],
      ["POST", (c) => `/api/${c}/batch`, { items: [{ data: { title: "x" } }] }],
      ["POST", (c) => `/api/${c}/${hrId}/preview`, {}],
      ["POST", (c) => `/api/${c}/${hrId}/revisions/r_x/restore`],
      ["GET", (c) => `/api/${c}/${hrId}/revisions`],
      ["GET", (c) => `/api/${c}/${hrId}`],
      ["GET", (c) => `/api/${c}?stats=amount`],
    ];
    for (const [method, path, body] of writes) {
      const hidden = await api(method, path("hr-files"), { key: ed, body });
      const unknown = await api(method, path("nope"), { key: ed, body });
      expect(hidden.status, `${method} ${path("hr-files")}`).toBe(404);
      expect((await json(hidden)).error, `${method} ${path("hr-files")}`).toEqual({ ...NOT_FOUND, hint: NOT_FOUND_HINT });
      expect(unknown.status).toBe(404);
      expect((await json(unknown)).error, `${method} ${path("nope")}`).toEqual({ ...NOT_FOUND, message: 'Collection "nope" not found', hint: NOT_FOUND_HINT });
    }
    // Files: an upload and a copy into its private files answer as for a missing collection.
    for (const c of ["hr-files", "nope"]) {
      const missing = { code: "bad_request", message: `There is no collection "${c}"`, hint: UPLOAD_HINT };
      const up = await api("POST", `/api/media?new=1&private=${c}`, { key: ed, body: { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "h.png" } });
      expect(up.status, c).toBe(400);
      expect((await json(up)).error, c).toEqual(missing);
      const copy = await api("POST", `/api/media/${media}/copy`, { key: ed, body: { private: c } });
      expect(copy.status, c).toBe(400);
      expect((await json(copy)).error, c).toEqual(missing);
    }
    // MCP: the same answer.
    const client = await connect(ed);
    for (const c of ["hr-files", "nope"]) {
      expect(errorOf(await call(client, "create_entry", { collection: c, data: { title: "x" } })), c)
        .toMatchObject({ code: "not_found", message: `Collection "${c}" not found`, hint: NOT_FOUND_HINT });
    }
    // Trash: a restore by the id of one of its entries is an unknown id.
    expect((await api("DELETE", `/api/hr-files/${hrId}`, { key: K })).status).toBe(204);
    for (const id of [hrId, "e_nope"]) {
      const res = await api("POST", `/api/trash/${id}/restore`, { key: ed });
      expect(res.status, id).toBe(404);
      expect((await json(res)).error.message, id).toBe(`"${id}" not found in the trash`);
    }
    // A manager and the admin still write there.
    const manager = await userKey({ "*": "manager" }, "mia");
    for (const key of [manager, K]) expect((await api("POST", "/api/hr-files", { key, body: { data: { title: "y" } } })).status).toBe(201);
  });

  it('every check before the lookup answers a hidden name as an unknown one: a "*" contributor\'s publish, a preview\'s body', async () => {
    const con = await userKey({ "*": "contributor" }, "con");
    const ed = await userKey({ "*": "editor" }, "ed");
    const cases: [string, string, (c: string) => string, unknown?][] = [
      [con, "POST", (c) => `/api/${c}/${hrId}/publish`],
      [con, "POST", (c) => `/api/${c}/${hrId}/unpublish`],
      [con, "POST", (c) => `/api/${c}`, { data: { title: "x" }, status: "published" }],
      [con, "POST", (c) => `/api/${c}/batch`, { items: [{ data: { title: "x" }, status: "published" }] }],
      [ed, "POST", (c) => `/api/${c}/${hrId}/preview`, { ttlSeconds: 0 }],
      [ed, "POST", (c) => `/api/${c}/${hrId}/preview`, { bogus: 1 }],
      [ed, "PATCH", (c) => `/api/${c}/${hrId}`, { data: { title: "x" }, bogus: 1 }],
    ];
    const asFor = (text: string, c: string) => JSON.parse(text.replaceAll(c, "<c>"));
    for (const [key, method, path, body] of cases) {
      const hidden = await api(method, path("hr-files"), { key, body });
      const unknown = await api(method, path("nope"), { key, body });
      const at = `${method} ${path("hr-files")} ${JSON.stringify(body)}`;
      expect(hidden.status, at).toBe(unknown.status);
      expect(asFor(await hidden.text(), "hr-files"), at).toEqual(asFor(await unknown.text(), "nope"));
    }
    // MCP: a contributor's batch that publishes, and an editor's publish_entry.
    const mcpCases: [string, string, (c: string) => Record<string, unknown>][] = [
      [con, "save_entries", (c) => ({ collection: c, items: [{ data: { title: "x" }, status: "published" }] })],
      [ed, "publish_entry", (c) => ({ collection: c, id: hrId })],
    ];
    for (const [key, tool, args] of mcpCases) {
      const client = await connect(key);
      const hidden = errorOf(await call(client, tool, args("hr-files")));
      const unknown = errorOf(await call(client, tool, args("nope")));
      expect(asFor(JSON.stringify(hidden), "hr-files"), tool).toEqual(asFor(JSON.stringify(unknown), "nope"));
    }
  });

  it('a hidden name is refused as an unknown one by a reader\'s "*" and by a table without "*"', async () => {
    const reader = await userKey({ "*": "reader" }, "rea");
    const news = await userKey({ news: "editor" }, "nws");
    const staff = { code: "forbidden", message: "This operation requires the contributor, editor, manager or admin role", hint: READER_MCP.hint };
    for (const c of ["hr-files", "nope"]) {
      let res = await api("POST", `/api/${c}`, { key: reader, body: { data: { title: "x" } } });
      expect(res.status, c).toBe(403);
      expect((await json(res)).error, c).toEqual(staff);
      res = await api("POST", `/api/${c}`, { key: news, body: { data: { title: "x" } } });
      expect(res.status, c).toBe(403);
      expect((await json(res)).error, c).toEqual({
        code: "forbidden", message: `This key has no role in "${c}"`, hint: `Your roles: editor in news. Ask a manager or admin to give you a role in "${c}".`,
      });
    }
  });

  it('"Your roles" lines leave hidden names out; a name the table writes, visitor included, is described and refused as written', async () => {
    const vis = await userKey({ "*": "editor", memo: "visitor" }, "vis");
    expect((await json(await api("POST", "/api/memo", { key: vis, body: { data: { title: "x" } } }))).error.hint)
      .toBe('Your roles: editor in every other collection; none in memo. Ask a manager or admin to give you a role in "memo".');
    const named = await userKey({ "*": "editor", "hr-files": "visitor" }, "nam");
    const res = await api("POST", "/api/hr-files", { key: named, body: { data: { title: "x" } } });
    expect(res.status).toBe(403);
    expect((await json(res)).error).toEqual({
      code: "forbidden", message: 'This key has no role in "hr-files"',
      hint: 'Your roles: editor in every other collection; none in hr-files. Ask a manager or admin to give you a role in "hr-files".',
    });
    // An invitation without roles names the delegate's roles, hidden ones left out.
    const del = userCtx({ "*": "editor" }, "u_del", "del", undefined, { canInvite: true, restricted: ["hr-files"] });
    await expect(inviteUser(del, { user: "z" })).rejects.toMatchObject({
      issues: [{ path: "roles", message: "roles is required: give the new user's roles, within yours (editor)" }],
    });
  });

  it("a restricted public collection reads as public to everyone; a write by a \"*\" it does not reach answers as an unknown name", async () => {
    await created("POST", "/api/collections", { name: "site", restricted: true, fields: [title] });
    const liveId = (await created("POST", "/api/site", { data: { title: "live" }, status: "published" })).id;
    await created("POST", "/api/site", { data: { title: "draft" } });
    const reader = await userKey({ "*": "reader" }, "rea");
    const con = await userKey({ "*": "contributor" }, "con");
    const ed = await userKey({ "*": "editor" }, "ed");
    const news = await userKey({ news: "editor" }, "nws");
    const siteEd = await userKey({ "*": "editor", site: "editor" }, "sed");
    for (const key of [null, reader, ed]) {
      const items = (await json(await api("GET", "/api/site", { key }))).items.map((e: { data: { title: string } }) => e.data.title);
      expect(items, String(key)).toEqual(["live"]);
      expect((await api("GET", `/api/site/${liveId}`, { key })).status, String(key)).toBe(200);
    }
    expect(await names(reader)).not.toContain("site"); // a user lists the collections it reads as a reader or above
    // The owner hides a restricted collection from those it does not reach: a write answers exactly as for an unknown name.
    const media = (await created("POST", "/api/media?new=1", { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "p.png" })).id;
    const writes: [string, (c: string) => string, unknown?][] = [
      ["POST", (c) => `/api/${c}`, { data: { title: "x" } }],
      ["POST", (c) => `/api/${c}`, { data: { title: "x" }, status: "published" }],
      ["PUT", (c) => `/api/${c}`, { data: { title: "x" } }],
      ["PATCH", (c) => `/api/${c}/${liveId}`, { data: { title: "x" } }],
      ["DELETE", (c) => `/api/${c}/${liveId}`],
      ["POST", (c) => `/api/${c}/${liveId}/publish`],
      ["POST", (c) => `/api/${c}/${liveId}/unpublish`],
      ["POST", (c) => `/api/${c}/${liveId}/review`],
      ["POST", (c) => `/api/${c}/batch`, { items: [{ data: { title: "x" } }] }],
      ["POST", (c) => `/api/${c}/${liveId}/preview`, {}],
      ["GET", (c) => `/api/${c}/${liveId}/revisions`],
      ["POST", (c) => `/api/${c}/${liveId}/revisions/r_x/restore`],
      ["POST", (c) => `/api/media?new=1&private=${c}`, { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "h.png" }],
      ["POST", (c) => `/api/media/${media}/copy`, (c: string) => ({ private: c })],
    ];
    const asFor = (text: string, c: string) => JSON.parse(text.replaceAll(c, "<c>"));
    for (const key of [reader, con, ed, news]) {
      for (const [method, path, body] of writes) {
        const bodyOf = (c: string) => (typeof body === "function" ? (body as (c: string) => unknown)(c) : body);
        const hidden = await api(method, path("site"), { key, body: bodyOf("site") });
        const unknown = await api(method, path("nope"), { key, body: bodyOf("nope") });
        const at = `${key.slice(0, 9)} ${method} ${path("site")} ${JSON.stringify(bodyOf("site"))}`;
        expect(hidden.status, at).toBe(unknown.status);
        expect(asFor(await hidden.text(), "site"), at).toEqual(asFor(await unknown.text(), "nope"));
      }
    }
    for (const key of [con, ed, news]) {
      const client = await connect(key);
      const hidden = errorOf(await call(client, "create_entry", { collection: "site", data: { title: "x" } }));
      const unknown = errorOf(await call(client, "create_entry", { collection: "nope", data: { title: "x" } }));
      expect(asFor(JSON.stringify(hidden), "site")).toEqual(asFor(JSON.stringify(unknown), "nope"));
    }
    expect((await json(await api("POST", "/api/site", { key: ed, body: { data: { title: "x" } } }))).error)
      .toEqual({ code: "not_found", message: 'Collection "site" not found', hint: NOT_FOUND_HINT });
    // Trash: a restore by the id of one of its entries is an unknown id.
    expect((await api("DELETE", `/api/site/${liveId}`, { key: K })).status).toBe(204);
    expect((await json(await api("POST", `/api/trash/${liveId}/restore`, { key: ed }))).error.message).toBe(`"${liveId}" not found in the trash`);
    expect((await api("POST", `/api/trash/${liveId}/restore`, { key: K })).status).toBe(200);
    // A table that names it, even as visitor, is refused as written; one that gives a role writes.
    const vis = await userKey({ "*": "editor", site: "visitor" }, "svis");
    expect((await json(await api("POST", "/api/site", { key: vis, body: { data: { title: "x" } } }))).error).toEqual({
      code: "forbidden", message: 'This key has no role in "site"',
      hint: 'Your roles: editor in every other collection; none in site. Ask a manager or admin to give you a role in "site".',
    });
    expect((await api("POST", "/api/site", { key: siteEd, body: { data: { title: "x" } } })).status).toBe(201);
    expect((await json(await api("GET", "/api/site?status=all", { key: siteEd }))).items).toHaveLength(3);
  });

  it("a restricted collection created after the key, and one restored from the trash, are closed at the next request", async () => {
    const reader = await userKey({ "*": "reader" }, "rea");
    expect((await api("GET", "/api/later", { key: reader })).status).toBe(404);
    await created("POST", "/api/collections", { name: "later", public: false, restricted: true, fields: [title] });
    expect((await api("GET", "/api/later", { key: reader })).status).toBe(404);
    expect((await api("GET", "/api/later", { key: K })).status).toBe(200);

    await trashCollection(admin(), "hr-files");
    expect(await restrictedNames(admin())).toEqual(["hr-files", "later"]); // a trashed restricted collection stays restricted
    const trashed = (await listTrash(admin())).find((t) => t.type === "collection")!;
    await restoreFromTrash(admin(), trashed.id);
    expect(await restrictedNames(admin())).toEqual(["hr-files", "later"]);
    expect((await api("GET", "/api/hr-files", { key: reader })).status).toBe(404);
    expect((await api("GET", "/api/hr-files", { key: K })).status).toBe(200);
    expect(await names(reader)).toEqual(["memo", "news"]);
  });

  it('a restricted collection in the trash stays hidden from "*" staff: no trash item, no entry item, no log row; restored, still hidden', async () => {
    const ed = await userKey({ "*": "editor" }, "ed");
    const co = await userKey({ "*": "contributor" }, "co");
    const gone = (await created("POST", "/api/hr-files", { data: { title: "salary review" }, status: "published" })).id;
    expect((await api("DELETE", `/api/hr-files/${gone}`, { key: K })).status).toBe(204);
    expect((await api("DELETE", "/api/collections/hr-files", { key: K })).status).toBeLessThan(300);

    const trash = async (key: string) => (await json(await api("GET", "/api/trash", { key }))).items as { type: string; id: string; title: string }[];
    const log = async (key: string) => (await json(await api("GET", "/api/activity?limit=200", { key }))).items as { collection: string | null; targetId: string | null }[];
    const hrRows = (rows: { collection: string | null; targetId: string | null }[]) =>
      rows.filter((r) => r.collection === "hr-files" || r.targetId === hrId || r.targetId === gone);
    const seesNothing = async () => {
      for (const key of [ed, co]) {
        const items = await trash(key);
        expect(items.filter((t) => t.title === "hr-files" || t.id === gone || t.id === hrId)).toEqual([]);
        expect(hrRows(await log(key))).toEqual([]);
      }
    };
    await seesNothing();
    const all = await trash(K);
    const hr = all.find((t) => t.type === "collection" && t.title === "hr-files")!;
    expect(hr).toBeDefined();
    expect(all.some((t) => t.id === gone)).toBe(true);
    expect(hrRows(await log(K)).length).toBeGreaterThan(0);

    expect((await api("POST", `/api/trash/${hr.id}/restore`, { key: K })).status).toBe(200);
    expect((await api("GET", "/api/hr-files", { key: ed })).status).toBe(404);
    expect((await api("GET", "/api/hr-files", { key: co })).status).toBe(404);
    await seesNothing();
  });

  it('"*" staff read no log row of a collection deleted for good, restricted or not; a table that names it, a manager and an admin do', async () => {
    const ed = await userKey({ "*": "editor" }, "ed");
    const co = await userKey({ "*": "contributor" }, "co");
    const named = await userKey({ "*": "editor", "hr-files": "editor", memo: "editor" }, "named");
    const scoped = await userKey({ "hr-files": "editor", memo: "contributor" }, "scoped");
    const manager = await userKey({ "*": "manager" }, "mia");
    await created("POST", "/api/memo", { data: { title: "m" }, status: "published" });
    await created("POST", "/api/collections", { name: "kept", fields: [title] });
    await created("POST", "/api/kept", { data: { title: "k" }, status: "published" });
    // hr-files (restricted) and memo (ordinary) are deleted for good; kept only goes to the trash.
    for (const name of ["hr-files", "memo"]) expect((await api("DELETE", `/api/collections/${name}`, { key: K })).status).toBeLessThan(300);
    expect((await api("DELETE", "/api/trash", { key: K })).status).toBe(200);
    expect((await api("DELETE", "/api/collections/kept", { key: K })).status).toBeLessThan(300);

    type Row = { collection: string | null; targetType: string; targetId: string | null };
    const log = async (key: string, query = "") => (await json(await api("GET", `/api/activity?limit=200${query}`, { key }))).items as Row[];
    const of = (rows: Row[], name: string) => rows.filter((r) => r.collection === name);
    for (const key of [ed, co]) {
      const rows = await log(key);
      expect(of(rows, "hr-files")).toEqual([]);
      expect(of(rows, "memo")).toEqual([]);
      expect(rows.some((r) => r.targetId === hrId)).toBe(false);
      // A collection in the trash and a live one keep the current rules; rows about users and keys too (the caller's own key).
      expect(of(rows, "kept").length).toBeGreaterThan(0);
      expect(of(rows, "news").length).toBeGreaterThan(0);
      expect(rows.some((r) => r.targetType === "key")).toBe(true);
      // Every filter reads the same rule: a collection filter, a target filter.
      expect(await log(key, "&collection=hr-files")).toEqual([]);
      expect(await log(key, "&collection=memo")).toEqual([]);
      expect(await log(key, `&target=${hrId}`)).toEqual([]);
      expect((await log(key, "&collection=kept")).length).toBeGreaterThan(0);
    }
    // A table that names the collection keeps what the current rules give for it, "*" or not; a manager and an admin see everything.
    for (const key of [named, scoped, manager, K]) {
      const rows = await log(key);
      expect(of(rows, "hr-files").some((r) => r.targetId === hrId), key).toBe(true);
      expect(of(rows, "memo").length, key).toBeGreaterThan(0);
      expect((await log(key, `&target=${hrId}`)).length, key).toBeGreaterThan(0);
    }
    expect(of(await log(named), "kept").length).toBeGreaterThan(0);
  });

  it('switching restricted off opens it to "*" at the next request', async () => {
    const reader = await userKey({ "*": "reader" }, "rea");
    expect((await api("GET", "/api/hr-files", { key: reader })).status).toBe(404);
    await created("PATCH", "/api/collections/hr-files", { restricted: false });
    expect((await json(await api("GET", "/api/hr-files", { key: reader }))).items).toHaveLength(1);
    await created("PATCH", "/api/collections/hr-files", { restricted: true });
    expect((await api("GET", "/api/hr-files", { key: reader })).status).toBe(404);
  });

  it("prune leaves the files of a restricted collection to its named editors", async () => {
    const at = (hoursAgo: number): Ctx => ({ ...admin(), now: () => new Date(Date.now() - hoursAgo * 3600_000) });
    const oldPublic = (await uploadMedia(at(2), { bytes: fixtures.png, filename: "p.png" })).id;
    const hrFile = (await uploadMedia(at(2), { bytes: fixtures.png, filename: "h.png" }, { private: "hr-files" })).id;
    const restricted = await restrictedNames(admin());
    expect(restricted).toEqual(["hr-files"]);
    const ids = async (t: Ctx, apply = false) => (await pruneMedia(t, { apply })).items.map((i) => i.id).sort();
    // Without the restriction a "*" editor's prune would take the file; with it, only named editors' prune does.
    expect(await ids(userCtx({ "*": "editor" }, "u_e", "e"))).toEqual([oldPublic, hrFile].sort());
    expect(await ids(userCtx({ "*": "editor", "hr-files": "editor" }, "u_n", "n", undefined, { restricted }))).toEqual([oldPublic, hrFile].sort());
    expect(await ids(userCtx({ "*": "editor" }, "u_e", "e", undefined, { restricted }), true)).toEqual([oldPublic]);
    const live = await env.DB.prepare("SELECT deleted_at FROM media WHERE id = ?").bind(hrFile).first<{ deleted_at: string | null }>();
    expect(live!.deleted_at).toBeNull();
  });

  it('MCP rights, the tool-list key and the "Your roles" line follow the effective table', async () => {
    const plain = userCtx({ "*": "editor" }, "u_e", "e");
    const closed = userCtx({ "*": "editor" }, "u_e", "e", undefined, { restricted: ["hr-files"] });
    const narrowed = userCtx({ "*": "editor" }, "u_e", "e", undefined, { keyRoles: { "*": "contributor" } });
    expect(mcpRights(narrowed)).toMatchObject({ top: "contributor", publish: false, anyMedia: false });
    expect(JSON.stringify(mcpRights(narrowed))).not.toBe(JSON.stringify(mcpRights(plain)));
    expect(instructions(plain, mcpRights(plain))).not.toContain("Your roles:");
    expect(instructions(closed, mcpRights(closed))).not.toContain("Your roles:");
    expect(instructions(closed, mcpRights(closed))).not.toContain("hr-files");
    const vis = userCtx({ "*": "editor", memo: "visitor" }, "u_v", "v", undefined, { restricted: ["hr-files"] });
    expect(instructions(vis, mcpRights(vis))).toContain("Your roles: editor in every other collection; none in memo.");
  });
});

describe("child keys with their own table", () => {
  it("a child key's own table narrows it at every request", async () => {
    const ed = await userKey({ "*": "editor" }, "ed");
    const child = await childWithTable(ed, { "*": "reader" });
    expect((await api("GET", "/api/memo", { key: child })).status).toBe(200);
    expect((await api("GET", "/api/news", { key: child })).status).toBe(200);
    expect((await api("POST", "/api/news", { key: child, body: { data: { title: "x" } } })).status).toBe(403);
    expect((await api("POST", "/api/news", { key: ed, body: { data: { title: "x" } } })).status).toBe(201);
    const refused = await mcp(child);
    expect(refused.status).toBe(403);
    expect((await json(refused)).error).toEqual(READER_MCP);

    // Narrowing the user narrows the child at its next request.
    await created("PATCH", "/api/users/ed", { roles: { news: "editor" } });
    expect(await names(child)).toEqual(["news"]);
    expect((await api("GET", "/api/memo", { key: child })).status).toBe(404);
    expect((await api("POST", "/api/news", { key: child, body: { data: { title: "x" } } })).status).toBe(403);

    // Widening the user never widens the child beyond its own table.
    await created("PATCH", "/api/users/ed", { roles: { "*": "manager" } });
    expect((await api("POST", "/api/news", { key: child, body: { data: { title: "x" } } })).status).toBe(403);
    expect((await api("GET", "/api/users", { key: child })).status).toBe(403);
    expect((await json(await mcp(child))).error).toEqual(READER_MCP);
    expect((await json(await api("GET", "/api/me", { key: child }))).user).toMatchObject({ role: "reader", roles: { "*": "manager" } });
    expect(await names(child)).toEqual(["memo", "news"]); // a restricted collection: "*" reader, not the manager's reach
  });

  it("an empty effective table reads as a visitor everywhere", async () => {
    await created("POST", "/api/collections", { name: "blog", public: false, fields: [title] });
    await created("POST", "/api/news", { data: { title: "draft" } });
    const ed = await userKey({ news: "editor" }, "ed");
    const child = await childWithTable(ed, { blog: "editor" });
    expect(await names(child)).toEqual([]);
    expect((await json(await api("GET", "/api/news", { key: child }))).items.map((e: { id: string }) => e.id)).toEqual([newsId]);
    expect((await json(await api("GET", "/api/news?status=all", { key: ed }))).items).toHaveLength(2);
    for (const c of ["blog", "memo", "hr-files"]) expect((await api("GET", `/api/${c}`, { key: child })).status, c).toBe(404);
    const hints: Record<string, string> = {
      news: keyHint("editor in blog", "news"), // the user is an editor there: the key's own table takes it away
      blog: 'Your roles: none. Ask a manager or admin to give you a role in "blog".',
      memo: 'Your roles: none. Ask a manager or admin to give you a role in "memo".',
    };
    for (const [c, hint] of Object.entries(hints)) {
      const res = await api("POST", `/api/${c}`, { key: child, body: { data: { title: "x" } } });
      expect(res.status, c).toBe(403);
      expect((await json(res)).error, c).toEqual({ code: "forbidden", message: `This key has no role in "${c}"`, hint });
    }
    expect((await api("GET", "/api/media", { key: child })).status).toBe(403);
    expect((await json(await mcp(child))).error).toEqual(READER_MCP);
    expect((await json(await api("GET", "/api/me", { key: child }))).user).toEqual({
      id: "u_ed", name: "ed", roles: { news: "editor" }, keyRoles: { blog: "editor" }, canInvite: false, role: "reader",
    });
  });

  it("a write the key's own table refuses, though the user's table reaches it, says so; a hidden name as an unknown one", async () => {
    const ed = await userKey({ "*": "editor" }, "ed");
    const child = await childWithTable(ed, { news: "editor" });
    expect((await api("POST", "/api/news", { key: child, body: { data: { title: "x" } } })).status).toBe(201);
    let res = await api("POST", "/api/memo", { key: child, body: { data: { title: "x" } } });
    expect(res.status).toBe(403);
    expect((await json(res)).error).toEqual({ code: "forbidden", message: 'This key has no role in "memo"', hint: keyHint("editor in news", "memo") });
    // hr-files is hidden from this key: it answers as an unknown name does.
    for (const c of ["hr-files", "nope"]) {
      res = await api("POST", `/api/${c}`, { key: child, body: { data: { title: "x" } } });
      expect((await json(res)).error, c).toEqual({ code: "forbidden", message: `This key has no role in "${c}"`, hint: keyHint("editor in news", c) });
    }
    // A user whose own table names it, with a key whose table does not: the key is the cause.
    const hr = await userKey({ "*": "editor", "hr-files": "editor" }, "hr");
    const hrChild = await childWithTable(hr, { news: "editor" });
    res = await api("POST", "/api/hr-files", { key: hrChild, body: { data: { title: "x" } } });
    expect((await json(res)).error).toEqual({ code: "forbidden", message: 'This key has no role in "hr-files"', hint: keyHint("editor in news", "hr-files") });
  });

  it("a delegate's child key with a table cannot invite; the root key still invites under the stored-table guard", async () => {
    const del = await userKey({ "*": "editor" }, "del", "u_del", { canInvite: true });
    const child = await childWithTable(del, { "*": "editor" });
    const refused = await api("POST", "/api/users", { key: child, body: { name: "z", roles: { "*": "reader", news: "editor" } } });
    expect(refused.status).toBe(403);
    expect((await json(refused)).error).toMatchObject({ code: "forbidden", message: "A child key with its own roles never invites or manages people" });
    expect((await json(await api("GET", "/api/me", { key: child }))).user.canInvite).toBe(false);
    // The root key's effective table holds hr-files: visitor, but its guard compares the stored text.
    const res = await api("POST", "/api/users", { key: del, body: { name: "z", roles: { "*": "reader", news: "editor" } } });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect((await json(res)).user).toMatchObject({ name: "z", invitedBy: "u_del" });
    expect((await api("PATCH", "/api/users/z", { key: del, body: { roles: { "*": "reader", news: "contributor" } } })).status).toBe(200);
    expect((await api("DELETE", "/api/users/z", { key: del })).status).toBe(200);
  });
});
