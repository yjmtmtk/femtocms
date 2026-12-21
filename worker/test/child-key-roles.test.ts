import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { RoleTable } from "../src/core/roles";
import { OWNER_KEY as K, api, json, withOwner } from "./fixtures/http";
import { call, connect, errorOf } from "./fixtures/mcp";
import { userKey } from "./fixtures/users";

// 0.37.0: a child key may carry a narrower role table of its own (keys create --child --roles, POST /api/keys roles, MCP
// create_child_key roles), never wider than its parent's when it is made; every request meets it with the user's table.

const title = { name: "title", type: "text" };
const KEY_ROLES_HINT = "roles narrow only a child key (keys create --child --roles); a user's table is set with users update.";
const wider = (list: string) => ({
  code: "forbidden", message: "A child key gets no more than you have",
  hint: `Wider than yours in: ${list}. Give a lower role there, or leave roles out for your own rights.`,
});

const created = async (method: string, path: string, body: unknown, key = K) => {
  const res = await api(method, path, { key, body });
  expect(res.status, `${method} ${path}: ${JSON.stringify(await res.clone().json())}`).toBeLessThan(300);
  return json(res);
};
const child = (root: string, body: unknown) => api("POST", "/api/keys", { key: root, body });
const errorOfRes = async (res: Response) => ({ status: res.status, ...(await json(res)).error });
const keyCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n;
const logDetail = async (id: string) =>
  JSON.parse((await env.DB.prepare("SELECT detail FROM activity WHERE action = 'key.create' AND target_id = ?").bind(id).first<{ detail: string }>())!.detail);

beforeEach(async () => {
  await withOwner();
  await created("POST", "/api/collections", { name: "news", fields: [title] });
  await created("POST", "/api/collections", { name: "payroll", public: false, fields: [title] });
  await created("POST", "/api/collections", { name: "hr-files", public: false, restricted: true, fields: [title] });
  await created("POST", "/api/news", { data: { title: "n" }, status: "published" });
});

describe("child keys with a narrower table", () => {
  it("a child key with --roles reader reads, cannot write, cannot use /mcp and cannot invite", async () => {
    const root = await userKey({ "*": "editor" }, "hana", "u_hana", { canInvite: true });
    const res = await child(root, { label: "report", roles: { "*": "reader" } });
    expect(res.status).toBe(201);
    const { key, info } = await json(res);
    expect(info.roles).toEqual({ "*": "reader" });
    expect((await api("GET", "/api/news", { key })).status).toBe(200);
    expect((await api("GET", "/api/payroll", { key })).status).toBe(200);
    const write = await api("POST", "/api/news", { key, body: { data: { title: "x" } } });
    expect(write.status).toBe(403);
    const mcp = await api("POST", "/mcp", {
      key, body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { Accept: "application/json, text/event-stream" },
    });
    expect(mcp.status).toBe(403);
    expect((await api("POST", "/api/users", { key, body: { name: "kai", roles: { news: "contributor" } } })).status).toBe(403);
    // The parent itself still invites.
    expect((await api("POST", "/api/users", { key: root, body: { name: "kai", roles: { news: "contributor" } } })).status).toBe(201);
    expect((await api("POST", "/api/users/kai/keys", { key, body: { invitation: true } })).status).toBe(403);
    const me = await json(await api("GET", "/api/me", { key }));
    expect(me.user).toMatchObject({ roles: { "*": "editor" }, keyRoles: { "*": "reader" }, role: "reader", canInvite: false });
  });

  it("a wider child table is refused with the hint, and nothing is written", async () => {
    const hana = await userKey({ "*": "editor", payroll: "visitor" }, "hana");
    const ken = await userKey({ news: "editor" }, "ken");
    const ed = await userKey({ "*": "editor" }, "ed");
    const before = await keyCount();
    const cases: [string, RoleTable, string][] = [
      [hana, { "*": "reader", payroll: "reader" }, "payroll (reader; you are visitor)"],
      [hana, { "*": "reader" }, "payroll (reader; you are visitor)"],
      [ken, { "*": "reader" }, "* (reader; you are visitor)"],
      [ed, { "*": "reader", "hr-files": "reader" }, "hr-files (reader; you are visitor)"],
      [ed, { "*": "editor", "hr-files": "contributor" }, "hr-files (contributor; you are visitor)"],
    ];
    for (const [root, roles, list] of cases) {
      expect(await errorOfRes(await child(root, { label: "app", roles })), JSON.stringify(roles)).toEqual({ status: 403, ...wider(list) });
    }
    expect(await keyCount()).toBe(before);
    // Within the parent's table: allowed.
    expect((await child(hana, { label: "app", roles: { "*": "reader", payroll: "visitor" } })).status).toBe(201);
    expect((await child(ken, { label: "app", roles: { news: "contributor" } })).status).toBe(201);
    expect((await child(ed, { label: "app", roles: { "*": "editor" } })).status).toBe(201);
  });

  it("a manager's child key may take {\"*\":\"editor\"}", async () => {
    const mia = await userKey("manager", "mia");
    const res = await child(mia, { label: "app", roles: { "*": "editor" } });
    expect(res.status).toBe(201);
    const { key } = await json(res);
    expect((await json(await api("GET", "/api/me", { key }))).user).toMatchObject({ role: "editor", keyRoles: { "*": "editor" } });
    expect((await child(K, { label: "app", roles: { "*": "editor", "hr-files": "reader" } })).status).toBe(201);
  });

  it("invalid child tables are 422", async () => {
    const mia = await userKey("manager", "mia");
    const before = await keyCount();
    for (const roles of [{ "*": "manager" }, { "*": "admin" }, { news: "submitter" }]) {
      const key = Object.keys(roles)[0];
      expect(await errorOfRes(await child(mia, { label: "app", roles })), JSON.stringify(roles)).toMatchObject({
        status: 422, code: "validation_failed",
        issues: [{ path: `roles.${key}`, message: "a child key's table takes reader, contributor, editor and visitor" }],
      });
    }
    expect(await errorOfRes(await child(mia, { label: "app", roles: { news: "editor", payroll: "owner" } }))).toMatchObject({ status: 422 });
    expect(await errorOfRes(await child(mia, { label: "app", roles: "reader" }))).toMatchObject({ status: 422, code: "validation_failed" });
    expect(await keyCount()).toBe(before);
    // null: no table of its own, as when left out.
    const none = await json(await child(mia, { label: "app", roles: null }));
    expect(none.info.roles).toBeNull();
  });

  it("an invalid child table's hint lists only what a child key takes", async () => {
    const mia = await userKey("manager", "mia");
    const hint = 'A child key\'s table names collections and an optional "*" set to reader, contributor or editor (visitor takes one collection out of "*"), no wider than yours: {"*": "reader"} or {"*": "reader", "payroll": "visitor"}. Leave roles out for your own rights.';
    for (const roles of [{ "*": "manager" }, { "*": "admin" }, { news: "submitter" }, { payroll: "visitor" }, {}, { news: "owner" }]) {
      const e = await errorOfRes(await child(mia, { label: "app", roles }));
      expect(e, JSON.stringify(roles)).toMatchObject({ status: 422, code: "validation_failed", hint });
    }
  });

  it("a child key with its own table is told it never invites; a plain child key may still invite", async () => {
    const root = await userKey({ "*": "editor" }, "hana", "u_hana", { canInvite: true });
    const { key } = await json(await child(root, { label: "report", roles: { "*": "reader" } }));
    const narrowedPeople = {
      code: "forbidden", message: "A child key with its own roles never invites or manages people",
      hint: "A child key made with roles never invites, whatever your own rights. If you may invite, use your own key or a child key made without roles.",
    };
    expect(await errorOfRes(await api("POST", "/api/users", { key, body: { name: "kai", roles: { news: "contributor" } } })))
      .toEqual({ status: 403, ...narrowedPeople });
    await created("POST", "/api/users", { name: "kai", roles: { news: "contributor" } }, root);
    expect(await errorOfRes(await api("POST", "/api/users/kai/keys", { key, body: { invitation: true } })))
      .toEqual({ status: 403, ...narrowedPeople });
    const keys = await errorOfRes(await child(key, { label: "sub" }));
    expect(keys).toMatchObject({ status: 403, message: "A child key cannot manage keys" });
    expect(keys.hint).not.toMatch(/may still invite/);
    expect(keys.hint).toMatch(/A child key made with roles never invites people either/);
    // A plain child key of the same user: the old hint, and it invites.
    const { key: plain } = await json(await child(root, { label: "app" }));
    const plainKeys = await errorOfRes(await child(plain, { label: "sub" }));
    expect(plainKeys).toMatchObject({ status: 403, message: "A child key cannot manage keys" });
    expect(plainKeys.hint).toMatch(/a child key may still invite people/);
    expect((await api("POST", "/api/users", { key: plain, body: { name: "lea", roles: { news: "contributor" } } })).status).toBe(201);
  });

  it("roles on a plain key or an invitation is refused", async () => {
    await userKey({ news: "editor" }, "hana");
    const before = await keyCount();
    for (const body of [{ roles: { "*": "reader" } }, { invitation: true, roles: { news: "contributor" } }, { roles: null }]) {
      expect(await errorOfRes(await api("POST", "/api/users/hana/keys", { key: K, body })), JSON.stringify(body)).toMatchObject({
        status: 422, code: "validation_failed", hint: KEY_ROLES_HINT,
        issues: [expect.objectContaining({ path: "roles", message: "unknown property" })],
      });
    }
    expect(await keyCount()).toBe(before);
  });

  it("keys list and KeyInfo show roles; key.create detail has roles", async () => {
    const root = await userKey({ "*": "editor" }, "hana");
    const narrowed = (await json(await child(root, { label: "report", roles: { "*": "reader", news: "contributor" } }))).info;
    const plain = (await json(await child(root, { label: "plain" }))).info;
    expect(plain.roles).toBeNull();
    const items = (await json(await api("GET", "/api/keys", { key: root }))).items as { id: string; roles: unknown }[];
    expect(items.find((k) => k.id === narrowed.id)!.roles).toEqual({ "*": "reader", news: "contributor" });
    expect(items.find((k) => k.id === plain.id)!.roles).toBeNull();
    expect(items.every((k) => k.roles === null || k.id === narrowed.id)).toBe(true);
    expect(await env.DB.prepare("SELECT roles FROM keys WHERE id = ?").bind(narrowed.id).first()).toEqual({ roles: '{"*":"reader","news":"contributor"}' });
    expect(await logDetail(narrowed.id)).toEqual({ user: "hana", parent: expect.any(String), roles: { "*": "reader", news: "contributor" } });
    expect(await logDetail(plain.id)).not.toHaveProperty("roles");
  });

  it("MCP create_child_key with roles creates the narrowed key; a wider one is refused with the same text", async () => {
    const root = await userKey({ "*": "editor", payroll: "visitor" }, "hana");
    const client = await connect(root);
    const r = await call(client, "create_child_key", { label: "report", roles: { "*": "reader", payroll: "visitor" } });
    expect(r.isError).toBeFalsy();
    const out = JSON.parse(r.content[0].text);
    expect(out.info.roles).toEqual({ "*": "reader", payroll: "visitor" });
    expect((await json(await api("GET", "/api/me", { key: out.key }))).user.keyRoles).toEqual({ "*": "reader", payroll: "visitor" });
    const refused = await call(client, "create_child_key", { label: "x", roles: { payroll: "reader" } });
    expect(refused.isError).toBe(true);
    expect(errorOf(refused)).toMatchObject(wider("payroll (reader; you are visitor)"));
  });

  it("MCP create_child_key with roles null makes a plain child key, as the HTTP API does", async () => {
    const root = await userKey({ "*": "editor" }, "hana");
    const r = await call(await connect(root), "create_child_key", { label: "plain", roles: null });
    expect(r.isError, r.content[0].text).toBeFalsy();
    const out = JSON.parse(r.content[0].text);
    expect(out.info.roles).toBeNull();
    expect(await env.DB.prepare("SELECT roles FROM keys WHERE id = ?").bind(out.info.id).first()).toEqual({ roles: null });
    expect((await json(await api("GET", "/api/me", { key: out.key }))).user).not.toHaveProperty("keyRoles");
  });
});
