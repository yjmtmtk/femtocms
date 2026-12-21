import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { uploadMedia } from "../src/core/media";
import { pruneMedia } from "../src/core/media-usage";
import { restrictedNames } from "../src/core/role-table";
import { rolesJson, type RoleTable } from "../src/core/roles";
import { listTrash, restoreFromTrash, trashCollection } from "../src/core/trash";
import { instructions, mcpRights } from "../src/mcp/instructions";
import { fixtures } from "./fixtures/images";
import { OWNER_KEY as K, api, json, withOwner } from "./fixtures/http";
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

/** A child key of `root` made over the HTTP API, then given its own table with SQL (Task 10 adds the creation surface). */
async function childWithTable(root: string, roles: RoleTable): Promise<string> {
  const made = await created("POST", "/api/keys", { label: "script" }, root);
  await env.DB.prepare("UPDATE keys SET roles = ? WHERE id = ?").bind(rolesJson(roles), made.info.id).run();
  return made.key;
}

/** /mcp refuses a key whose effective strongest role is reader as it refuses any reader key. */
const READER_MCP = {
  code: "forbidden", message: "This operation requires the contributor, editor, manager or admin role",
  hint: "A reader can only read published entries. Ask an admin to do this, or to change your role.",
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

  it('a "*" editor\'s write in a restricted collection is refused with the restricted hint', async () => {
    const ed = await userKey({ "*": "editor" }, "ed");
    const res = await api("POST", "/api/hr-files", { key: ed, body: { data: { title: "x" } } });
    expect(res.status).toBe(403);
    expect((await json(res)).error).toEqual({
      code: "forbidden", message: 'This key has no role in "hr-files"',
      hint: '"hr-files" is restricted: "*" does not reach it. Ask a manager or admin to name it in your roles (users update ed --roles ...,hr-files=<role>).',
    });
    // A collection the user's table takes out with visitor keeps the usual hint.
    const vis = await userKey({ "*": "editor", memo: "visitor" }, "vis");
    expect((await json(await api("POST", "/api/memo", { key: vis, body: { data: { title: "x" } } }))).error.hint)
      .toBe('Your roles: editor in every other collection; none in hr-files and memo. Ask a manager or admin to give you a role in "memo".');
  });

  it("a restricted public collection reads as public to everyone and is written only by named users", async () => {
    await created("POST", "/api/collections", { name: "site", restricted: true, fields: [title] });
    await created("POST", "/api/site", { data: { title: "live" }, status: "published" });
    await created("POST", "/api/site", { data: { title: "draft" } });
    const reader = await userKey({ "*": "reader" }, "rea");
    const ed = await userKey({ "*": "editor" }, "ed");
    const siteEd = await userKey({ "*": "editor", site: "editor" }, "sed");
    for (const key of [null, reader, ed]) {
      const items = (await json(await api("GET", "/api/site", { key }))).items.map((e: { data: { title: string } }) => e.data.title);
      expect(items, String(key)).toEqual(["live"]);
    }
    expect(await names(reader)).not.toContain("site"); // a user lists the collections it reads as a reader or above
    expect((await api("POST", "/api/site", { key: ed, body: { data: { title: "x" } } })).status).toBe(403);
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
    expect(await restrictedNames(admin())).toEqual(["later"]); // only live collections are restricted
    const trashed = (await listTrash(admin())).find((t) => t.type === "collection")!;
    await restoreFromTrash(admin(), trashed.id);
    expect(await restrictedNames(admin())).toEqual(["hr-files", "later"]);
    expect((await api("GET", "/api/hr-files", { key: reader })).status).toBe(404);
    expect((await api("GET", "/api/hr-files", { key: K })).status).toBe(200);
    expect(await names(reader)).toEqual(["memo", "news"]);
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
    expect(instructions(closed, mcpRights(closed))).toContain("Your roles: editor in every other collection; none in hr-files.");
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

  it("a write the key's own table refuses, though the user's table reaches it, says so; the restriction still says its own", async () => {
    const ed = await userKey({ "*": "editor" }, "ed");
    const child = await childWithTable(ed, { news: "editor" });
    expect((await api("POST", "/api/news", { key: child, body: { data: { title: "x" } } })).status).toBe(201);
    let res = await api("POST", "/api/memo", { key: child, body: { data: { title: "x" } } });
    expect(res.status).toBe(403);
    expect((await json(res)).error).toEqual({ code: "forbidden", message: 'This key has no role in "memo"', hint: keyHint("editor in news", "memo") });
    // The user's own "*" does not reach hr-files either: the restriction is the cause, not the key.
    res = await api("POST", "/api/hr-files", { key: child, body: { data: { title: "x" } } });
    expect((await json(res)).error.hint).toBe(
      '"hr-files" is restricted: "*" does not reach it. Ask a manager or admin to name it in your roles (users update ed --roles ...,hr-files=<role>).',
    );
  });

  it("a delegate's child key with a table cannot invite; the root key still invites under the stored-table guard", async () => {
    const del = await userKey({ "*": "editor" }, "del", "u_del", { canInvite: true });
    const child = await childWithTable(del, { "*": "editor" });
    const refused = await api("POST", "/api/users", { key: child, body: { name: "z", roles: { "*": "reader", news: "editor" } } });
    expect(refused.status).toBe(403);
    expect((await json(refused)).error).toMatchObject({ code: "forbidden", message: "This operation requires the manager or admin role" });
    expect((await json(await api("GET", "/api/me", { key: child }))).user.canInvite).toBe(false);
    // The root key's effective table holds hr-files: visitor, but its guard compares the stored text.
    const res = await api("POST", "/api/users", { key: del, body: { name: "z", roles: { "*": "reader", news: "editor" } } });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect((await json(res)).user).toMatchObject({ name: "z", invitedBy: "u_del" });
    expect((await api("PATCH", "/api/users/z", { key: del, body: { roles: { "*": "reader", news: "contributor" } } })).status).toBe(200);
    expect((await api("DELETE", "/api/users/z", { key: del })).status).toBe(200);
  });
});
