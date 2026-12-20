import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { inviteUser } from "../src/core/invitations";
import { bootstrapSql } from "../src/core/key-format";
import { createKey, issueChildKey } from "../src/core/keys";
import { addUser } from "../src/core/users";
import { app } from "../src/index";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";

// Making and changing keys within the caller's where rule: create with where, inheritance, never wider than the caller,
// no self-lockout, PATCH /api/keys/:id, unknown properties refused on the key routes, invite with where.

const K = "fcms_" + "a".repeat(32);
const NOW = "2026-12-20T00:00:00.000Z";
const owner = () => userCtx("admin", "u_owner", "owner");
const IN = "203.0.113.7";
const OUT = "198.51.100.1";
const WIDER = "A key limited to some places can only make keys limited to the same places or fewer";
const WIDER_HINT = "Leave where out to copy your key's rule, or give IP ranges and host names inside it. A key without a rule can give any.";
const SHUT_OUT = "This would shut out the request you are making now";
const shutOutHint = (ip: string, host: string) =>
  `This request comes from IP ${ip} on host ${host}, which the new rule does not allow. Include them, or make the change from a place the rule allows.`;
const OWNER_ONLY = "Only the owner can create, change or revoke the owner's keys";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;

interface Call { key?: string; ip?: string | null; host?: string; method?: string; body?: unknown }

async function call(path: string, o: Call = {}): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${o.key ?? K}` };
  if (o.ip !== null) headers["CF-Connecting-IP"] = o.ip ?? IN;
  let body: string | undefined;
  if (o.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(o.body);
  }
  return app.fetch(new Request(`https://${o.host ?? "cms.test"}${path}`, { method: o.method ?? "GET", headers, body }), env);
}
const create = (user: string, body: unknown, o: Call = {}) => call(`/api/users/${user}/keys`, { ...o, method: "POST", body });
const patch = (id: string, body: unknown, o: Call = {}) => call(`/api/keys/${id}`, { ...o, method: "PATCH", body });
const errorOf = async (res: Response): Promise<Out> => ({ status: res.status, ...((await res.json()) as Out).error });

const setWhere = (keyId: string, rule: unknown) =>
  env.DB.prepare("UPDATE keys SET where_rule = ? WHERE id = ?").bind(rule === null ? null : JSON.stringify(rule), keyId).run();
const whereRule = async (id: string) =>
  (await env.DB.prepare("SELECT where_rule FROM keys WHERE id = ?").bind(id).first<{ where_rule: string | null }>())!.where_rule;
const keyCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first<{ n: number }>())!.n;
const activeKeys = async (userId: string) =>
  (await env.DB.prepare("SELECT id FROM keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY id").bind(userId).all<{ id: string }>()).results.map((r) => r.id);
const logRows = async (action: string) =>
  (await env.DB.prepare("SELECT * FROM activity WHERE action = ? ORDER BY id").bind(action).all<Record<string, unknown>>()).results;
const ownerKeyId = async () => (await env.DB.prepare("SELECT id FROM keys WHERE user_id = 'u_owner'").first<{ id: string }>())!.id;
const userCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>())!.n;

let ed: { key: string; id: string };
let mgr: { key: string; id: string };

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, NOW));
  await seedUser("u_ed", "ed", "editor");
  await seedUser("u_mgr", "mgr", "manager");
  const e = await createKey(owner(), "ed", { label: "site-server" });
  ed = { key: e.key, id: e.info.id };
  const m = await createKey(owner(), "mgr");
  mgr = { key: m.key, id: m.info.id };
  await env.DB.prepare("DELETE FROM activity").run();
});

describe("POST /api/users/:user/keys with where", () => {
  it("stores the rule in canonical form, answers it, lists it, and logs it in key.create's detail (only when there is one)", async () => {
    const res = await create("ed", { label: "office", where: { ip: ["203.0.113.0/24", "2001:DB8::1"], host: ["Admin.Example.com"] } });
    expect(res.status).toBe(201);
    const made = (await res.json()) as Out;
    const rule = { ip: ["203.0.113.0/24", "2001:db8::1"], host: ["admin.example.com"] };
    expect(made.info).toMatchObject({ where: rule, refusedAt: null });
    expect(JSON.parse((await whereRule(made.info.id))!)).toEqual(rule);
    const listed = ((await (await call("/api/keys?user=ed")).json()) as Out).items;
    expect(listed.find((k: Out) => k.id === made.info.id)).toMatchObject({ where: rule, refusedAt: null });
    expect(listed.find((k: Out) => k.id === ed.id)).toMatchObject({ where: null });

    const plain = (await (await create("ed", { label: "plain" })).json()) as Out;
    expect(plain.info.where).toBeNull();
    expect(await whereRule(plain.info.id)).toBeNull();
    const rows = await logRows("key.create");
    expect(rows.map((r) => JSON.parse(r.detail as string))).toEqual([{ user: "ed", where: rule }, { user: "ed" }]);

    // With replace, the detail keeps revoked and gains where.
    await create("ed", { replace: true, where: { host: ["admin.example.com"] } });
    expect(JSON.parse((await logRows("key.create"))[2]!.detail as string)).toEqual({ user: "ed", revoked: 3, where: { host: ["admin.example.com"] } });
  });

  it("an owner key may have a rule", async () => {
    const res = await create("owner", { where: { host: ["admin.example.com"] } });
    expect(res.status).toBe(201);
    expect(((await res.json()) as Out).info.where).toEqual({ host: ["admin.example.com"] });
  });

  it("an invalid where is refused with parseWhere's issues, and nothing is written", async () => {
    const before = await keyCount();
    const e = await errorOf(await create("ed", { where: { ip: ["nope"], host: [] } }));
    expect(e).toMatchObject({ status: 422, code: "validation_failed", message: "Invalid where" });
    expect(e.issues.map((i: Out) => i.path)).toEqual(["where.ip[0]", "where.host"]);
    expect(await keyCount()).toBe(before);
  });

  it("refuses unknown properties (422), naming each and the accepted ones", async () => {
    const before = await keyCount();
    const e = await errorOf(await create("ed", { label: "x", lable: "y", ip: ["203.0.113.7"] }));
    expect(e).toMatchObject({ status: 422, code: "validation_failed" });
    expect(e.issues).toEqual([
      { path: "lable", message: "unknown property", expected: "replace, label, expiresAt, limits, where, invitation" },
      { path: "ip", message: "unknown property", expected: "replace, label, expiresAt, limits, where, invitation" },
    ]);
    expect(await keyCount()).toBe(before);
  });

  it("checks the role before the body: an editor with an unknown property gets 403, not 422", async () => {
    const before = await keyCount();
    const e = await errorOf(await create("ed", { lable: "y" }, { key: ed.key }));
    expect(e).toMatchObject({ status: 403, code: "forbidden", message: "This operation requires the manager or admin role" });
    expect(await keyCount()).toBe(before);
  });
});

describe("a key with a rule makes keys within it", () => {
  beforeEach(async () => {
    await setWhere(mgr.id, { ip: ["203.0.113.0/24"] });
  });

  it("without where the new key copies the caller's rule", async () => {
    const res = await create("ed", {}, { key: mgr.key });
    expect(res.status).toBe(201);
    const made = (await res.json()) as Out;
    expect(made.info.where).toEqual({ ip: ["203.0.113.0/24"] });
    expect(JSON.parse((await whereRule(made.info.id))!)).toEqual({ ip: ["203.0.113.0/24"] });
    // A body-less request too.
    const bare = (await (await call("/api/users/ed/keys", { key: mgr.key, method: "POST" })).json()) as Out;
    expect(bare.info.where).toEqual({ ip: ["203.0.113.0/24"] });
  });

  it("a narrower rule is accepted, extra kinds included", async () => {
    for (const where of [{ ip: ["203.0.113.0/28"] }, { ip: ["203.0.113.7"], host: ["admin.example.com"] }, { ip: ["203.0.113.0/24"] }]) {
      const res = await create("ed", { where }, { key: mgr.key });
      expect(res.status, JSON.stringify(where)).toBe(201);
      expect(((await res.json()) as Out).info.where).toEqual(where);
    }
  });

  it("a wider rule, null (anywhere), or one without the caller's kinds is 403, and nothing is written", async () => {
    const before = await keyCount();
    for (const where of [null, { ip: ["203.0.0.0/16"] }, { ip: ["198.51.100.0/24"] }, { host: ["admin.example.com"] }, { ip: ["2001:db8::/32"] }]) {
      expect(await errorOf(await create("ed", { where }, { key: mgr.key })), JSON.stringify(where))
        .toEqual({ status: 403, code: "forbidden", message: WIDER, hint: WIDER_HINT });
    }
    expect(await keyCount()).toBe(before);
    expect(await logRows("key.create")).toEqual([]);
  });

  it("a connection key with its parent's rule makes invitations within that rule too (and no other key: 0.34.0)", async () => {
    const child = (await issueChildKey(owner(), { parentKeyId: mgr.id, clientId: "https://app.example/client.json", label: "Claude" }))!;
    expect(((await (await create("ed", { invitation: true }, { key: child.key })).json()) as Out).info.where).toEqual({ ip: ["203.0.113.0/24"] });
    expect((await errorOf(await create("ed", { invitation: true, where: null }, { key: child.key }))).message).toBe(WIDER);
    expect((await errorOf(await create("ed", {}, { key: child.key }))).message).toBe("A child key cannot manage keys");
  });
});

describe("no self-lockout on create with replace", () => {
  it("replacing the caller's own keys with a rule that refuses this request is 409, and nothing changes", async () => {
    const before = await activeKeys("u_mgr");
    const e = await errorOf(await create("mgr", { replace: true, where: { ip: ["198.51.100.0/24"] } }, { key: mgr.key }));
    expect(e).toEqual({ status: 409, code: "conflict", message: SHUT_OUT, hint: shutOutHint(IN, "cms.test") });
    expect(await activeKeys("u_mgr")).toEqual(before);
    // An unknown IP is named as such.
    expect((await errorOf(await create("mgr", { replace: true, where: { ip: ["198.51.100.0/24"] } }, { key: mgr.key, ip: null }))).hint)
      .toBe(shutOutHint("(unknown)", "cms.test"));
    // A restricted caller narrowing its own rule past this request is refused the same way.
    await setWhere(mgr.id, { ip: ["203.0.113.0/24"] });
    expect((await errorOf(await create("mgr", { replace: true, where: { ip: ["203.0.113.128/25"] } }, { key: mgr.key }))).message).toBe(SHUT_OUT);
    expect(await activeKeys("u_mgr")).toEqual(before);
  });

  it("is allowed when the new rule allows this request, or without replace, or for another user", async () => {
    expect((await create("mgr", { where: { ip: ["198.51.100.0/24"] } }, { key: mgr.key })).status).toBe(201);
    expect((await create("ed", { replace: true, where: { ip: ["198.51.100.0/24"] } }, { key: mgr.key })).status).toBe(201);
    const res = await create("mgr", { replace: true, where: { ip: ["203.0.113.0/24"] } }, { key: mgr.key });
    expect(res.status).toBe(201);
    expect(await activeKeys("u_mgr")).toEqual([((await res.json()) as Out).info.id]);
  });

  it("a caller without a key or without a place (internal) is not checked", async () => {
    expect((await createKey(userCtx("manager", "u_mgr", "mgr"), "mgr", { replace: true, where: { ip: ["198.51.100.0/24"] } })).info.where)
      .toEqual({ ip: ["198.51.100.0/24"] });
  });
});

describe("PATCH /api/keys/:id", () => {
  it("replaces the rule (never merges), answers the KeyInfo, and logs key.update", async () => {
    const first = await patch(ed.id, { where: { ip: ["203.0.113.0/24"], host: ["admin.example.com"] } });
    expect(first.status).toBe(200);
    expect((await first.json()) as Out).toMatchObject({ id: ed.id, label: "site-server", where: { ip: ["203.0.113.0/24"], host: ["admin.example.com"] } });
    const second = (await (await patch(ed.id, { where: { host: ["ops.example.com"] } })).json()) as Out;
    expect(second.where).toEqual({ host: ["ops.example.com"] });
    expect(JSON.parse((await whereRule(ed.id))!)).toEqual({ host: ["ops.example.com"] });
    const ownerId = await ownerKeyId();
    expect(await logRows("key.update")).toEqual([
      expect.objectContaining({
        user_id: "u_owner", key_id: ownerId, action: "key.update", target_type: "key", target_id: ed.id, label: "site-server",
        detail: JSON.stringify({ user: "ed", where: { ip: ["203.0.113.0/24"], host: ["admin.example.com"] } }),
      }),
      expect.objectContaining({ detail: JSON.stringify({ user: "ed", where: { host: ["ops.example.com"] } }) }),
    ]);
    // The key now works only on that host.
    expect((await call("/api/me", { key: ed.key, host: "ops.example.com" })).status).toBe(200);
    expect((await call("/api/me", { key: ed.key })).status).toBe(403);
  });

  it("null removes the rule; a key without a label is named by its prefix", async () => {
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    await env.DB.prepare("UPDATE keys SET label = NULL WHERE id = ?").bind(ed.id).run();
    const res = (await (await patch(ed.id, { where: null })).json()) as Out;
    expect(res.where).toBeNull();
    expect(await whereRule(ed.id)).toBeNull();
    expect(await logRows("key.update")).toEqual([expect.objectContaining({ label: res.prefix, detail: JSON.stringify({ user: "ed", where: null }) })]);
  });

  it("frees a connection key refused by its parent's rule", async () => {
    const child = (await issueChildKey(owner(), { parentKeyId: ed.id, clientId: "https://app.example/client.json", label: "Claude" }))!;
    await setWhere(ed.id, { ip: ["203.0.113.0/24"] });
    expect((await call("/api/me", { key: child.key, ip: OUT })).status).toBe(403);
    expect((await patch(ed.id, { where: { ip: ["198.51.100.0/24"] } })).status).toBe(200);
    expect((await call("/api/me", { key: child.key, ip: OUT })).status).toBe(200);
    expect((await call("/api/me", { key: child.key, ip: IN })).status).toBe(403);
  });

  it("the body takes only where, and where is required", async () => {
    const unknown = await errorOf(await patch(ed.id, { where: null, label: "x" }));
    expect(unknown).toMatchObject({
      status: 422, code: "validation_failed",
      hint: "Only where changes on a key. For another label, expiry or limits, make a new key (keys create --replace) and revoke this one.",
    });
    expect(unknown.issues).toEqual([{ path: "label", message: "unknown property", expected: "where" }]);
    const missing = await errorOf(await patch(ed.id, {}));
    expect(missing).toMatchObject({ status: 422, code: "validation_failed" });
    expect(missing.issues).toEqual([expect.objectContaining({ path: "where", message: "where is required: an object with ip and/or host, or null for anywhere" })]);
    const bad = await errorOf(await patch(ed.id, { where: {} }));
    expect(bad).toMatchObject({ status: 422, message: "Invalid where", issues: [expect.objectContaining({ path: "where", message: "where needs ip or host (or null for anywhere)" })] });
    expect(await whereRule(ed.id)).toBeNull();
    expect(await logRows("key.update")).toEqual([]);
  });

  it("not found, a connection key and a revoked key are refused with their own answers", async () => {
    expect(await errorOf(await patch("k_nope", { where: null })))
      .toEqual({ status: 404, code: "not_found", message: 'Key "k_nope" not found', hint: "List the keys with keys list (GET /api/keys); MCP list_keys shows only your own." });
    const child = (await issueChildKey(owner(), { parentKeyId: ed.id, clientId: "https://app.example/client.json", label: "Claude" }))!;
    expect(await errorOf(await patch(child.info.id, { where: { host: ["admin.example.com"] } }))).toEqual({
      status: 400, code: "bad_request", message: "A connection key follows its parent's rule",
      hint: `Change its parent's rule: femtocms keys update ${ed.id} (HTTP: PATCH /api/keys/${ed.id}).`,
    });
    await env.DB.prepare("UPDATE keys SET revoked_at = ? WHERE id = ?").bind(NOW, ed.id).run();
    expect(await errorOf(await patch(ed.id, { where: null }))).toEqual({
      status: 409, code: "conflict", message: `Key "${ed.id}" is revoked`, hint: "A revoked key is never used again, so it needs no rule.",
    });
    expect(await logRows("key.update")).toEqual([]);
  });

  it("needs a manager or admin, in reach; only the owner changes the owner's keys; a limited key cannot", async () => {
    expect(await errorOf(await patch(mgr.id, { where: null }, { key: ed.key }))).toMatchObject({ status: 403, message: "This operation requires the manager or admin role" });
    const ownerId = await ownerKeyId();
    expect(await errorOf(await patch(ownerId, { where: null }, { key: mgr.key }))).toMatchObject({ status: 403, message: "A manager cannot change an admin" });
    await addUser(owner(), { name: "boss", role: "admin" });
    const boss = await createKey(owner(), "boss");
    expect(await errorOf(await patch(ownerId, { where: { host: ["cms.test"] } }, { key: boss.key }))).toMatchObject({ status: 403, code: "forbidden", message: OWNER_ONLY });
    await env.DB.prepare("UPDATE keys SET limits = ? WHERE id = ?").bind('[{"count":5,"per":"minute"}]', mgr.id).run();
    expect(await errorOf(await patch(ed.id, { where: null }, { key: mgr.key }))).toMatchObject({ status: 403, message: "This key cannot create or change keys" });
    expect(await whereRule(ownerId)).toBeNull();
    expect(await logRows("key.update")).toEqual([]);
  });

  it("a caller with a rule cannot set a wider rule or null", async () => {
    await setWhere(mgr.id, { ip: ["203.0.113.0/24"] });
    for (const where of [null, { ip: ["198.51.100.0/24"] }, { host: ["admin.example.com"] }]) {
      expect(await errorOf(await patch(ed.id, { where }, { key: mgr.key }))).toEqual({ status: 403, code: "forbidden", message: WIDER, hint: WIDER_HINT });
    }
    expect((await patch(ed.id, { where: { ip: ["203.0.113.0/25"] } }, { key: mgr.key })).status).toBe(200);
  });

  it("no self-lockout: the caller's own key; a connection key changes no rule at all (0.34.0)", async () => {
    const ownerId = await ownerKeyId();
    expect(await errorOf(await patch(ownerId, { where: { ip: ["198.51.100.0/24"] } })))
      .toEqual({ status: 409, code: "conflict", message: SHUT_OUT, hint: shutOutHint(IN, "cms.test") });
    expect(await errorOf(await patch(ownerId, { where: { host: ["admin.example.com"] } })))
      .toMatchObject({ status: 409, message: SHUT_OUT });
    expect(await whereRule(ownerId)).toBeNull();
    expect((await patch(ownerId, { where: { ip: ["203.0.113.0/24"], host: ["cms.test"] } })).status).toBe(200);

    const child = (await issueChildKey(owner(), { parentKeyId: mgr.id, clientId: "https://app.example/client.json", label: "Claude" }))!;
    expect(await errorOf(await patch(mgr.id, { where: { ip: ["198.51.100.0/24"] } }, { key: child.key }))).toMatchObject({ status: 403, message: "A child key cannot manage keys" });
    expect(await whereRule(mgr.id)).toBeNull();
    // Another user's key from the same place is not a self-lockout.
    expect((await patch(ed.id, { where: { ip: ["198.51.100.0/24"] } }, { key: mgr.key })).status).toBe(200);
  });
});

describe("inviteUser with where", () => {
  const limitedMgr = (): Ctx => ({
    ...createCtx(env, ORIGIN, "manager", { id: "u_mgr", name: "mgr" }, { id: "k_x", connection: "x", rootId: "k_x", limits: null, where: { host: ["cms.test"] } }),
    from: { ip: IN, host: "cms.test" },
  });

  it("passes the rule to the new key; without where it copies the caller's", async () => {
    const a = await inviteUser(owner(), { user: "aki", where: { ip: ["203.0.113.0/24"] } });
    expect(JSON.parse((await whereRule(a.keyId))!)).toEqual({ ip: ["203.0.113.0/24"] });
    const b = await inviteUser(limitedMgr(), { user: "bo" });
    expect(JSON.parse((await whereRule(b.keyId))!)).toEqual({ host: ["cms.test"] });
    const c = await inviteUser(limitedMgr(), { user: "cy", where: { host: ["cms.test"], ip: ["203.0.113.7"] } });
    expect(JSON.parse((await whereRule(c.keyId))!)).toEqual({ ip: ["203.0.113.7"], host: ["cms.test"] });
  });

  it("an invalid or wider rule is refused before anything is written", async () => {
    const users = await userCount();
    const keys = await keyCount();
    await expect(inviteUser(owner(), { user: "dee", where: { ip: ["nope"] } })).rejects.toMatchObject({ code: "validation_failed", message: "Invalid where" });
    await expect(inviteUser(limitedMgr(), { user: "dee", where: { ip: ["203.0.113.0/24"] } })).rejects.toMatchObject({ code: "forbidden", message: WIDER });
    await expect(inviteUser(limitedMgr(), { user: "dee", where: null })).rejects.toMatchObject({ code: "forbidden", message: WIDER });
    // A removed user is not restored either.
    await addUser(owner(), { name: "gone", role: "editor" });
    await env.DB.prepare("UPDATE users SET removed_at = ? WHERE name = 'gone'").bind(NOW).run();
    await expect(inviteUser(limitedMgr(), { user: "gone", where: null })).rejects.toMatchObject({ code: "forbidden" });
    expect((await env.DB.prepare("SELECT removed_at FROM users WHERE name = 'gone'").first<{ removed_at: string | null }>())!.removed_at).toBe(NOW);
    expect(await userCount()).toBe(users + 1);
    expect(await keyCount()).toBe(keys);
  });
});
