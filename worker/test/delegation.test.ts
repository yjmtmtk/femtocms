import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Ctx } from "../src/core/context";
import { inviteUser } from "../src/core/invitations";
import { createKey } from "../src/core/keys";
import { exportData, importData } from "../src/core/transfer";
import { addUser, removeUser, updateUser } from "../src/core/users";
import { holdWrite } from "./fixtures/held-db";
import { OWNER_KEY as K, api as request, withOwner } from "./fixtures/http";
import { appKey, type Out } from "./fixtures/mcp";
import { seedUser, userCtx, userKey } from "./fixtures/users";

// 0.36.0: a user with canInvite (a delegate) adds and manages only their own invitees, never wider than themselves, one
// level deep. A manager or admin gives and takes canInvite.

const api = (method: string, path: string, key: string, body?: unknown) => request(method, path, { key, body });
const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as Out });

const DEE = { news: "editor", column: "contributor" } as const;
const dee = () => userCtx(DEE, "u_dee", "dee", null, { canInvite: true });
const owner = () => userCtx("admin", "u_owner", "owner");

const CAN_INVITE_HINT =
  "Give canInvite to a user who works as a contributor or editor in some collection, or pass canInvite: false with the change (--no-can-invite).";
const PEOPLE_REFUSED = {
  code: "forbidden", message: "This operation requires the manager or admin role",
  hint: "Ask a manager or admin to do this, or to give you the invite permission.",
};
const notYours = (name: string) => ({
  code: "forbidden", message: "You manage only the users you invited", hint: `Ask a manager or admin to change "${name}".`,
});
/** A key named by its id only: the refusal does not name the key's user, whom the caller did not name. */
const NOT_YOUR_KEY = {
  code: "forbidden", message: "You manage only the users you invited", hint: "Ask a manager or admin to revoke this key.",
};
const KIND_REFUSED = {
  code: "forbidden", message: "You can give only reader, contributor and editor, with at least one contributor or editor",
  hint: "Ask a manager or admin for anything else.",
};
const NO_GIVING = { code: "forbidden", message: "Only a manager or admin gives the invite permission" };

let miaKey: string;
let deeKey: string;
let edKey: string;
beforeEach(async () => {
  await withOwner();
  miaKey = await userKey("manager", "mia");
  deeKey = await userKey(DEE, "dee", "u_dee", { canInvite: true });
  edKey = await userKey("editor", "ed");
  for (const name of ["news", "column", "payroll"]) {
    expect((await api("POST", "/api/collections", K, { name, public: name !== "payroll", fields: [{ name: "title", type: "text" }] })).status).toBe(201);
  }
});

const userRow = (name: string) => env.DB.prepare("SELECT * FROM users WHERE name = ?").bind(name).first<Record<string, unknown>>();
const lastLog = async (action: string, label: string) =>
  env.DB.prepare("SELECT user_name, detail FROM activity WHERE action = ? AND label = ? ORDER BY id DESC LIMIT 1").bind(action, label)
    .first<{ user_name: string; detail: string }>().then((r) => r && { user: r.user_name, detail: JSON.parse(r.detail) });
const invite = async (name: string, roles: Record<string, string>, key = deeKey) => {
  const got = await answer(await api("POST", "/api/users", key, { name, roles }));
  expect(got.status, JSON.stringify(got.body)).toBe(201);
  return got.body.user;
};

describe("canInvite", () => {
  it("a manager gives and takes canInvite; a manager's and an admin's child key may too", async () => {
    let got = await answer(await api("PATCH", "/api/users/ed", miaKey, { canInvite: true }));
    expect(got).toMatchObject({ status: 200, body: { user: { name: "ed", canInvite: true, invitedBy: null } } });
    expect(await lastLog("user.update", "ed")).toEqual({ user: "mia", detail: { canInvite: { from: false, to: true } } });
    got = await answer(await api("PATCH", "/api/users/ed", miaKey, { canInvite: false }));
    expect(got.body.user.canInvite).toBe(false);
    got = await answer(await api("POST", "/api/users", miaKey, { name: "neo", roles: { news: "editor" }, canInvite: true }));
    expect(got).toMatchObject({ status: 201, body: { user: { name: "neo", canInvite: true, invitedBy: null } } });
    expect(await lastLog("user.add", "neo")).toEqual({ user: "mia", detail: { roles: { news: "editor" }, canInvite: true } });
    // Without canInvite, user.add says nothing of it.
    await invite("plain", { news: "editor" }, miaKey);
    expect((await lastLog("user.add", "plain"))!.detail).toEqual({ roles: { news: "editor" } });
    for (const child of [await appKey(miaKey), await appKey(K)]) {
      expect((await answer(await api("PATCH", "/api/users/ed", child, { canInvite: true }))).body.user.canInvite).toBe(true);
      expect((await answer(await api("PATCH", "/api/users/ed", child, { canInvite: false }))).body.user.canInvite).toBe(false);
    }
    // canInvite is a boolean.
    got = await answer(await api("PATCH", "/api/users/ed", miaKey, { canInvite: "yes" }));
    expect(got).toMatchObject({ status: 422, body: { error: { code: "validation_failed", issues: [{ path: "canInvite" }] } } });
  });

  it("canInvite is refused on the owner, a manager, an admin, a submitter and a readers-only table", async () => {
    await seedUser("u_adm", "adm", "admin");
    await seedUser("u_form", "form", { inquiries: "submitter" });
    await seedUser("u_web", "web", "reader");
    for (const name of ["owner", "mia", "adm", "form", "web"]) {
      const got = await answer(await api("PATCH", `/api/users/${name}`, K, { canInvite: true }));
      expect(got.status, name).toBe(422);
      expect(got.body.error, name).toMatchObject({ code: "validation_failed", hint: CAN_INVITE_HINT, issues: [{ path: "canInvite" }] });
      expect((await userRow(name))!.can_invite, name).toBe(0);
    }
    for (const roles of [{ "*": "manager" }, { "*": "admin" }, { "*": "reader" }, { inquiries: "submitter" }]) {
      const got = await answer(await api("POST", "/api/users", K, { name: "x", roles, canInvite: true }));
      expect(got.status, JSON.stringify(roles)).toBe(422);
      expect(got.body.error.issues, JSON.stringify(roles)).toMatchObject([{ path: "canInvite" }]);
    }
    expect(await userRow("x")).toBeNull();
  });

  it("a table change that makes a delegate a manager must clear canInvite in the same request", async () => {
    let got = await answer(await api("PATCH", "/api/users/dee", K, { roles: { "*": "manager" } }));
    expect(got).toMatchObject({ status: 422, body: { error: { code: "validation_failed", issues: [{ path: "canInvite" }] } } });
    got = await answer(await api("PATCH", "/api/users/dee", K, { roles: { news: "reader" } }));
    expect(got.status).toBe(422);
    got = await answer(await api("PATCH", "/api/users/dee", K, { roles: { "*": "manager" }, canInvite: false }));
    expect(got).toMatchObject({ status: 200, body: { user: { roles: { "*": "manager" }, canInvite: false } } });
    expect(await lastLog("user.update", "dee")).toMatchObject({ detail: { roles: { to: { "*": "manager" } }, canInvite: { from: true, to: false } } });
  });
});

describe("a delegate's people", () => {
  it("a delegate adds a user within the bound; invitedBy is the delegate", async () => {
    for (const [name, roles] of [
      ["a1", { news: "editor" }], ["a2", { news: "contributor", column: "contributor" }], ["a3", { news: "editor", column: "reader" }],
    ] as const) {
      const user = await invite(name, roles);
      expect(user).toMatchObject({ name, roles, canInvite: false, invitedBy: "u_dee" });
      expect((await userRow(name))!.invited_by).toBe("u_dee");
      expect(await lastLog("user.add", name)).toEqual({ user: "dee", detail: { roles } });
    }
  });

  it("a delegate is refused wider tables, other kinds, canInvite and non-invitees", async () => {
    let got = await answer(await api("POST", "/api/users", deeKey, { name: "x", roles: { news: "editor", column: "editor" } }));
    expect(got).toEqual({
      status: 403, body: { error: {
        code: "forbidden", message: "A user you invite gets no more than you have",
        hint: "Wider than yours in: column (editor; you are contributor). Give a lower role there, or ask a manager or admin.",
      } },
    });
    got = await answer(await api("POST", "/api/users", deeKey, { name: "x", roles: { "*": "reader", news: "editor" } }));
    expect(got.body.error.hint).toBe("Wider than yours in: * (reader; you are visitor). Give a lower role there, or ask a manager or admin.");
    got = await answer(await api("POST", "/api/users", deeKey, { name: "x", roles: { news: "editor", payroll: "reader", column: "editor" } }));
    expect(got.body.error.hint).toBe(
      "Wider than yours in: column (editor; you are contributor), payroll (reader; you are visitor). Give a lower role there, or ask a manager or admin.",
    );
    for (const roles of [{ "*": "manager" }, { inquiries: "submitter" }, { news: "reader" }, { "*": "admin" }]) {
      expect(await answer(await api("POST", "/api/users", deeKey, { name: "x", roles })), JSON.stringify(roles)).toEqual({ status: 403, body: { error: KIND_REFUSED } });
    }
    expect(await answer(await api("POST", "/api/users", deeKey, { name: "x", roles: { news: "editor" }, canInvite: true })))
      .toEqual({ status: 403, body: { error: NO_GIVING } });
    expect(await answer(await api("POST", "/api/users", deeKey, { name: "x", roles: { news: "editor" }, canInvite: false })))
      .toEqual({ status: 403, body: { error: NO_GIVING } });
    expect(await userRow("x")).toBeNull();
    expect(await answer(await api("PATCH", "/api/users/ed", deeKey, { name: "ed2" }))).toEqual({ status: 403, body: { error: notYours("ed") } });
    expect(await answer(await api("PATCH", "/api/users/mia", deeKey, { roles: { news: "editor" } }))).toEqual({ status: 403, body: { error: notYours("mia") } });
    expect(await answer(await api("DELETE", "/api/users/ed", deeKey))).toEqual({ status: 403, body: { error: notYours("ed") } });
    expect(await answer(await api("DELETE", "/api/users/dee", deeKey))).toEqual({ status: 403, body: { error: notYours("dee") } });
    // Their own invitee: canInvite and wider tables refused too.
    await invite("a1", { news: "editor" });
    expect(await answer(await api("PATCH", "/api/users/a1", deeKey, { canInvite: true }))).toEqual({ status: 403, body: { error: NO_GIVING } });
    got = await answer(await api("PATCH", "/api/users/a1", deeKey, { roles: { column: "editor" } }));
    expect(got.body.error.message).toBe("A user you invite gets no more than you have");
    expect((await userRow("a1"))!.roles).toBe('{"news":"editor"}');
  });

  it("an invitee cannot get canInvite", async () => {
    await invite("hana", { news: "editor" });
    for (const key of [miaKey, K]) {
      expect(await answer(await api("PATCH", "/api/users/hana", key, { canInvite: true }))).toEqual({
        status: 403, body: { error: {
          code: "forbidden", message: '"hana" was invited by dee, so they cannot invite others',
          hint: "Delegation goes one level only. An admin can make them independent first: femtocms users update hana --independent.",
        } },
      });
    }
    // Restoring a removed invitee with canInvite is refused the same way.
    await api("DELETE", "/api/users/hana", miaKey);
    const got = await answer(await api("POST", "/api/users", miaKey, { name: "hana", roles: { news: "editor" }, canInvite: true }));
    expect(got.body.error.message).toBe('"hana" was invited by dee, so they cannot invite others');
    expect((await userRow("hana"))!.removed_at).not.toBeNull();
  });

  it("a delegate lists only their invitees, removed ones too", async () => {
    await invite("a1", { news: "editor" });
    await invite("a2", { news: "contributor" });
    await invite("other", { news: "editor" }, miaKey);
    await api("DELETE", "/api/users/a2", deeKey);
    const got = await answer(await api("GET", "/api/users", deeKey));
    expect(got.status).toBe(200);
    expect(got.body.items.map((u: Out) => [u.name, u.removedAt !== null, u.invitedBy])).toEqual([["a2", true, "u_dee"], ["a1", false, "u_dee"]]);
    // Others still see everyone.
    expect((await answer(await api("GET", "/api/users", miaKey))).body.items).toHaveLength(7);
    expect((await api("GET", "/api/users", edKey)).status).toBe(403);
  });

  it("a delegate changes, removes and restores only their invitees", async () => {
    await invite("a1", { news: "editor" });
    let got = await answer(await api("PATCH", "/api/users/a1", deeKey, { roles: { news: "contributor", column: "reader" } }));
    expect(got).toMatchObject({ status: 200, body: { user: { roles: { column: "reader", news: "contributor" }, invitedBy: "u_dee" } } });
    got = await answer(await api("PATCH", "/api/users/a1", deeKey, { name: "a1b" }));
    expect(got.body.user.name).toBe("a1b");
    got = await answer(await api("DELETE", "/api/users/a1b", deeKey));
    expect(got).toMatchObject({ status: 200, body: { user: { name: "a1b", removedAt: expect.any(String) } } });
    got = await answer(await api("POST", "/api/users", deeKey, { name: "a1b", roles: { news: "editor" } }));
    expect(got).toMatchObject({ status: 200, body: { restored: true, user: { roles: { news: "editor" }, invitedBy: "u_dee", removedAt: null } } });
    // A removed user someone else added is not theirs to restore.
    await invite("old", { news: "editor" }, miaKey);
    await api("DELETE", "/api/users/old", miaKey);
    expect(await answer(await api("POST", "/api/users", deeKey, { name: "old", roles: { news: "editor" } }))).toEqual({ status: 403, body: { error: notYours("old") } });
    expect((await userRow("old"))!.removed_at).not.toBeNull();
    // A manager restoring an invitee keeps invitedBy.
    await api("DELETE", "/api/users/a1b", deeKey);
    got = await answer(await api("POST", "/api/users", miaKey, { name: "a1b", roles: { news: "contributor" } }));
    expect(got.body.user).toMatchObject({ invitedBy: "u_dee", roles: { news: "contributor" } });
  });

  it("when a delegate is removed or loses canInvite, a manager manages the invitees and the delegate no longer does", async () => {
    await invite("a1", { news: "editor" });
    await invite("a2", { news: "editor" });
    expect((await api("PATCH", "/api/users/dee", miaKey, { canInvite: false })).status).toBe(200);
    expect(await answer(await api("POST", "/api/users", deeKey, { name: "a3", roles: { news: "editor" } }))).toEqual({ status: 403, body: { error: PEOPLE_REFUSED } });
    expect(await answer(await api("PATCH", "/api/users/a1", deeKey, { name: "a1b" }))).toEqual({ status: 403, body: { error: PEOPLE_REFUSED } });
    expect((await api("GET", "/api/users", deeKey)).status).toBe(403);
    expect((await answer(await api("PATCH", "/api/users/a1", miaKey, { roles: { news: "contributor" } }))).body.user)
      .toMatchObject({ roles: { news: "contributor" }, invitedBy: "u_dee" });
    expect((await api("PATCH", "/api/users/dee", miaKey, { canInvite: true })).status).toBe(200);
    expect((await api("PATCH", "/api/users/a1", deeKey, { roles: { news: "editor" } })).status).toBe(200);
    expect((await api("DELETE", "/api/users/dee", miaKey)).status).toBe(200);
    expect((await api("GET", "/api/users", deeKey)).status).toBe(401);
    expect((await api("DELETE", "/api/users/a2", miaKey)).status).toBe(200);
    expect(await userRow("a1")).toMatchObject({ removed_at: null, invited_by: "u_dee" });
  });

  it("a delegate's write is refused when the delegate was narrowed between auth and write", async () => {
    await invite("a1", { news: "editor" });
    const narrow = () => env.DB.prepare("UPDATE users SET roles = '{\"news\":\"contributor\"}' WHERE id = 'u_dee'").run();
    const restore = () => env.DB.prepare("UPDATE users SET roles = ? WHERE id = 'u_dee'").bind(JSON.stringify({ column: "contributor", news: "editor" })).run();
    const changed = { code: "conflict", message: 'User "dee" changed while this ran' };
    type Run = (c: Ctx) => Promise<unknown>;
    const cases: [RegExp, Run, () => Promise<void>][] = [
      [/^\s*INSERT INTO users/, (c) => addUser(c, { name: "z", roles: { news: "editor" } }), async () => expect(await userRow("z")).toBeNull()],
      [/^\s*UPDATE users SET name/, (c) => updateUser(c, "a1", { roles: { news: "contributor" } }),
        async () => expect((await userRow("a1"))!.roles).toBe('{"news":"editor"}')],
      [/^\s*UPDATE users SET removed_at/, (c) => removeUser(c, "a1"), async () => expect((await userRow("a1"))!.removed_at).toBeNull()],
    ];
    for (const [match, run, check] of cases) {
      const held = holdWrite(dee(), match);
      const running = run(held.ctx).then(() => null, (e: unknown) => e);
      await held.reached;
      await narrow();
      held.release();
      expect(await running, String(match)).toMatchObject(changed);
      await check();
      await restore();
    }
  });

  it("a delegate whose own table was stored by import invites", async () => {
    const dump = await exportData(owner());
    await env.DB.exec("DELETE FROM collections");
    for (const u of dump.users!) if (u.id === "u_dee") (u as { roles: unknown }).roles = { news: "editor", column: "contributor" };
    await importData(owner(), { data: dump });
    expect((await userRow("dee"))!.roles).toBe('{"column":"contributor","news":"editor"}');
    expect((await userRow("dee"))!.can_invite).toBe(1);
    const user = await invite("a1", { news: "editor" });
    expect(user.invitedBy).toBe("u_dee");
  });

  it("POST /api/users from a plain editor is 403 before the body is read", async () => {
    for (const [method, path] of [["POST", "/api/users"], ["PATCH", "/api/users/dee"], ["POST", "/api/users/dee/keys"]] as const) {
      const got = await answer(await request(method, path, { key: edKey, body: "{not json" }));
      expect(got, `${method} ${path}`).toEqual({ status: 403, body: { error: PEOPLE_REFUSED } });
    }
    expect(await answer(await request("POST", "/api/users", { body: "{not json" }))).toMatchObject({ status: 401 });
  });

});

describe("a delegate's invitations and keys", () => {
  const keyRow = (id: string) =>
    env.DB.prepare("SELECT user_id, expires_at, limits, where_rule, ticket_hash IS NOT NULL AS ticketed, revoked_at FROM keys WHERE id = ?").bind(id).first();
  const keyIdOf = async (name: string) =>
    (await env.DB.prepare("SELECT k.id FROM keys k JOIN users u ON u.id = k.user_id WHERE u.name = ? ORDER BY k.rowid DESC LIMIT 1").bind(name)
      .first<{ id: string }>())!.id;

  it("a delegate invites within the bound with expiry, limits, where and replace", async () => {
    const first = await inviteUser(dee(), {
      user: "hana", roles: { news: "editor" }, expiresAt: "2999-01-01", limits: ["5/minute"], where: { host: ["cms.test"] },
    });
    expect(first.user).toMatchObject({ name: "hana", roles: { news: "editor" }, invitedBy: "u_dee" });
    expect(first.invitation).toContain("as hana (editor in news)");
    expect(await keyRow(first.keyId)).toEqual({
      user_id: first.user.id, expires_at: "2999-01-02T00:00:00.000Z", limits: '[{"count":5,"per":"minute"}]', where_rule: '{"host":["cms.test"]}',
      ticketed: 1, revoked_at: null,
    });
    const second = await inviteUser(dee(), { user: "hana", replace: true });
    expect(second.user.id).toBe(first.user.id);
    expect((await keyRow(first.keyId))!.revoked_at).not.toBeNull();
    expect(await keyRow(second.keyId)).toMatchObject({ ticketed: 1, revoked_at: null });
    // A wider table, or a user they did not invite, is refused before anything is written.
    await expect(inviteUser(dee(), { user: "wide", roles: { column: "editor" } })).rejects.toMatchObject({ message: "A user you invite gets no more than you have" });
    await expect(inviteUser(dee(), { user: "ed" })).rejects.toMatchObject(notYours("ed"));
    expect(await userRow("wide")).toBeNull();
  });

  it("a delegate makes only invitations", async () => {
    await invite("hana", { news: "editor" });
    for (const body of [{}, { replace: true }, { invitation: false }, { label: "x" }]) {
      expect(await answer(await api("POST", "/api/users/hana/keys", deeKey, body)), JSON.stringify(body)).toEqual({
        status: 403, body: { error: { code: "forbidden", message: "You can make only invitations", hint: "femtocms keys create <user> --invite (MCP invite_user)." } },
      });
    }
    await expect(createKey(dee(), "hana")).rejects.toMatchObject({ message: "You can make only invitations" });
    const got = await answer(await api("POST", "/api/users/hana/keys", deeKey, { invitation: true }));
    expect(got).toMatchObject({ status: 201, body: { invitation: expect.stringMatching(/^fcmsi_/), info: { user: { name: "hana" } } } });
    expect((await api("POST", "/api/users/ed/keys", deeKey, { invitation: true })).status).toBe(403);
  });

  it("a delegate must give roles for a new user", async () => {
    await expect(inviteUser(dee(), { user: "newbie" })).rejects.toMatchObject({
      code: "validation_failed",
      issues: [{ path: "roles", message: "roles is required: give the new user's roles, within yours (editor in news; contributor in column)" }],
    });
    expect(await userRow("newbie")).toBeNull();
    // A removed invitee comes back with their stored table; an active one keeps theirs.
    await invite("hana", { news: "contributor" });
    await api("DELETE", "/api/users/hana", deeKey);
    expect((await inviteUser(dee(), { user: "hana" })).user).toMatchObject({ roles: { news: "contributor" }, removedAt: null });
    expect((await inviteUser(dee(), { user: "hana" })).user).toMatchObject({ roles: { news: "contributor" } });
  });

  it("a delegate's child key may invite but cannot list or revoke keys", async () => {
    await invite("hana", { news: "editor" });
    const child = await appKey(deeKey);
    const got = await answer(await api("POST", "/api/users/hana/keys", child, { invitation: true }));
    expect(got.status).toBe(201);
    const noKeys = { code: "forbidden", message: "A child key cannot manage keys" };
    expect((await answer(await api("DELETE", `/api/keys/${got.body.info.id}`, child))).body.error).toMatchObject(noKeys);
    expect((await answer(await api("GET", "/api/keys", child))).body.error).toMatchObject(noKeys);
    expect((await answer(await api("GET", "/api/keys?user=hana", child))).body.error).toMatchObject(noKeys);
    expect((await answer(await api("POST", "/api/users/hana/keys", child, {}))).body.error).toMatchObject({ message: "You can make only invitations" });
    expect((await keyRow(got.body.info.id))!.revoked_at).toBeNull();
  });

  it("a delegate's root key lists and revokes an invitee's key, and lists own and invitee keys together", async () => {
    const hana = await inviteUser(dee(), { user: "hana", roles: { news: "editor" } });
    await invite("other", { news: "editor" }, miaKey);
    const deeKeyId = await keyIdOf("dee");
    const listed = await answer(await api("GET", "/api/keys", deeKey));
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((k: Out) => k.id).sort()).toEqual([deeKeyId, hana.keyId].sort());
    expect((await answer(await api("GET", "/api/keys?user=hana", deeKey))).body.items.map((k: Out) => k.id)).toEqual([hana.keyId]);
    expect((await answer(await api("GET", "/api/keys?user=dee", deeKey))).body.items.map((k: Out) => k.id)).toEqual([deeKeyId]);
    for (const name of ["ed", "other", "ghost"]) {
      expect(await answer(await api("GET", `/api/keys?user=${name}`, deeKey))).toEqual({ status: 403, body: { error: notYours(name) } });
    }
    const revoked = await answer(await api("DELETE", `/api/keys/${hana.keyId}`, deeKey));
    expect(revoked).toMatchObject({ status: 200, body: { id: hana.keyId, revokedAt: expect.any(String) } });
    const edRefused = await answer(await api("DELETE", `/api/keys/${await keyIdOf("ed")}`, deeKey));
    expect(edRefused).toEqual({ status: 403, body: { error: NOT_YOUR_KEY } });
    expect((await keyRow(await keyIdOf("ed")))!.revoked_at).toBeNull();
    expect((await api("DELETE", "/api/keys/k_nothing", deeKey)).status).toBe(404);
  });

  it("after a delegate is narrowed, they may still remove the invitee and revoke their keys, but not invite them again", async () => {
    const hana = await inviteUser(dee(), { user: "hana", roles: { news: "editor" } });
    expect((await api("PATCH", "/api/users/dee", miaKey, { roles: { news: "contributor" } })).status).toBe(200);
    const again = {
      code: "forbidden", message: '"hana" now has more than you have, so you cannot invite them again',
      hint: "Narrow their roles first (users update), or ask a manager or admin.",
    };
    expect(await answer(await api("POST", "/api/users/hana/keys", deeKey, { invitation: true }))).toEqual({ status: 403, body: { error: again } });
    const narrowed = userCtx({ news: "contributor" }, "u_dee", "dee", null, { canInvite: true });
    await expect(inviteUser(narrowed, { user: "hana" })).rejects.toMatchObject(again);
    expect((await answer(await api("DELETE", `/api/keys/${hana.keyId}`, deeKey))).body.revokedAt).toEqual(expect.any(String));
    expect((await answer(await api("DELETE", "/api/users/hana", deeKey))).body.user.removedAt).toEqual(expect.any(String));
  });
});

describe("narrowing and independence", () => {
  const CHILD_INDEPENDENCE = {
    code: "forbidden", message: "A child key cannot make an invitee independent",
    hint: "Use your own admin key, not an app's: femtocms users update <name> --independent in a terminal, the HTTP API, or MCP with the key in a header.",
  };
  const ADMIN_ONLY = { code: "forbidden", message: "Only an admin makes an invitee independent", hint: "Ask an admin." };
  const updates = async (label: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE action = 'user.update' AND label = ?").bind(label).first<{ n: number }>())!.n;

  it("narrowing a delegate names the wider invitees in the answer and the log, and changes no invitee", async () => {
    await invite("hana", { news: "editor" });
    await invite("kim", { news: "contributor", column: "reader" });
    await invite("gone", { news: "editor", column: "contributor" });
    await api("DELETE", "/api/users/gone", deeKey);
    // Column down to reader: nobody is wider (removed invitees never count).
    let got = await answer(await api("PATCH", "/api/users/dee", miaKey, { roles: { news: "editor", column: "reader" } }));
    expect(got).toEqual({ status: 200, body: { user: expect.objectContaining({ roles: { column: "reader", news: "editor" } }) } });
    expect((await lastLog("user.update", "dee"))!.detail).not.toHaveProperty("widerInvitees");
    got = await answer(await api("PATCH", "/api/users/dee", miaKey, { roles: { news: "contributor" } }));
    expect(got).toMatchObject({ status: 200, body: { widerInvitees: ["hana", "kim"] } });
    expect((await lastLog("user.update", "dee"))!.detail).toEqual({
      roles: { from: { column: "reader", news: "editor" }, to: { news: "contributor" } }, widerInvitees: ["hana", "kim"],
    });
    expect((await userRow("hana"))!.roles).toBe('{"news":"editor"}');
    expect((await userRow("kim"))!.roles).toBe('{"column":"reader","news":"contributor"}');
    // A rename alone reads no invitees and names none.
    got = await answer(await api("PATCH", "/api/users/dee", miaKey, { name: "dee2" }));
    expect(got.body).not.toHaveProperty("widerInvitees");
  });

  it("an admin makes an invitee independent, alone or with canInvite", async () => {
    await invite("hana", { news: "editor" });
    await invite("kim", { news: "contributor" });
    let got = await answer(await api("PATCH", "/api/users/hana", K, { invitedBy: null }));
    expect(got).toMatchObject({ status: 200, body: { user: { name: "hana", invitedBy: null, canInvite: false } } });
    expect(await lastLog("user.update", "hana")).toEqual({ user: "owner", detail: { invitedBy: { from: "u_dee", to: null } } });
    expect((await userRow("hana"))!.invited_by).toBeNull();
    got = await answer(await api("PATCH", "/api/users/kim", K, { invitedBy: null, canInvite: true }));
    expect(got).toMatchObject({ status: 200, body: { user: { name: "kim", invitedBy: null, canInvite: true } } });
    expect((await lastLog("user.update", "kim"))!.detail).toEqual({ canInvite: { from: false, to: true }, invitedBy: { from: "u_dee", to: null } });
    // Afterwards a manager gives canInvite as to anyone.
    expect((await answer(await api("PATCH", "/api/users/hana", miaKey, { canInvite: true }))).body.user.canInvite).toBe(true);
  });

  it("only an admin's root key makes an invitee independent", async () => {
    await invite("hana", { news: "editor" });
    expect(await answer(await api("PATCH", "/api/users/hana", miaKey, { invitedBy: null }))).toEqual({ status: 403, body: { error: ADMIN_ONLY } });
    expect(await answer(await api("PATCH", "/api/users/hana", deeKey, { invitedBy: null }))).toEqual({ status: 403, body: { error: ADMIN_ONLY } });
    expect(await answer(await api("PATCH", "/api/users/hana", await appKey(K), { invitedBy: null }))).toEqual({ status: 403, body: { error: CHILD_INDEPENDENCE } });
    expect((await userRow("hana"))!.invited_by).toBe("u_dee");
    expect(await updates("hana")).toBe(0);
  });

  it("invitedBy takes only null", async () => {
    await invite("hana", { news: "editor" });
    for (const value of ["u_mia", "u_dee", false, 0]) {
      expect(await answer(await api("PATCH", "/api/users/hana", K, { invitedBy: value })), JSON.stringify(value)).toMatchObject({
        status: 422, body: { error: {
          code: "validation_failed", hint: "A user's invitedBy is set only when a delegate invites them.",
          issues: [{ path: "invitedBy", message: "invitedBy can only be cleared (null)" }],
        } },
      });
    }
    expect((await api("POST", "/api/users", K, { name: "x", roles: { news: "editor" }, invitedBy: null })).status).toBe(422);
    expect((await userRow("hana"))!.invited_by).toBe("u_dee");
  });

  it("invitedBy null on a user without one changes and logs nothing", async () => {
    for (const name of ["owner", "ed"]) {
      const before = await userRow(name);
      const got = await answer(await api("PATCH", `/api/users/${name}`, K, { invitedBy: null }));
      expect(got).toMatchObject({ status: 200, body: { user: { name, invitedBy: null } } });
      expect(await userRow(name)).toEqual(before);
      expect(await updates(name)).toBe(0);
    }
  });

  it("after independence the former delegate cannot list, change, remove, invite or revoke for the user", async () => {
    const hana = await inviteUser(dee(), { user: "hana", roles: { news: "editor" } });
    expect((await api("PATCH", "/api/users/hana", K, { invitedBy: null })).status).toBe(200);
    expect((await answer(await api("GET", "/api/users", deeKey))).body.items).toEqual([]);
    expect((await answer(await api("GET", "/api/keys", deeKey))).body.items.map((k: Out) => k.user.name)).toEqual(["dee"]);
    for (const [method, path, body] of [
      ["PATCH", "/api/users/hana", { name: "h2" }],
      ["DELETE", "/api/users/hana", undefined],
      ["POST", "/api/users/hana/keys", { invitation: true }],
      ["GET", "/api/keys?user=hana", undefined],
    ] as const) {
      expect(await answer(await api(method, path, deeKey, body)), `${method} ${path}`).toEqual({ status: 403, body: { error: notYours("hana") } });
    }
    expect(await answer(await api("DELETE", `/api/keys/${hana.keyId}`, deeKey))).toEqual({ status: 403, body: { error: NOT_YOUR_KEY } });
    await expect(inviteUser(dee(), { user: "hana" })).rejects.toMatchObject(notYours("hana"));
    expect(await userRow("hana")).toMatchObject({ name: "hana", removed_at: null });
  });

  it("a delegate write racing independence is refused", async () => {
    await invite("hana", { news: "editor" });
    const cases: [RegExp, (c: Ctx) => Promise<unknown>][] = [
      [/^\s*UPDATE users SET name/, (c) => updateUser(c, "hana", { roles: { news: "contributor" } })],
      [/^\s*UPDATE users SET removed_at/, (c) => removeUser(c, "hana")],
    ];
    for (const [match, run] of cases) {
      const held = holdWrite(dee(), match);
      const running = run(held.ctx).then(() => null, (e: unknown) => e);
      await held.reached;
      await env.DB.prepare("UPDATE users SET invited_by = NULL WHERE name = 'hana'").run();
      held.release();
      expect(await running, String(match)).toMatchObject(notYours("hana"));
      expect(await userRow("hana"), String(match)).toMatchObject({ roles: '{"news":"editor"}', removed_at: null });
      await env.DB.prepare("UPDATE users SET invited_by = 'u_dee' WHERE name = 'hana'").run();
    }
  });
});

describe("restricted collections (0.37.0)", () => {
  // hr-files is closed to "*": a delegate with {"*": "editor"} has none there, and an invitee's "*" never reaches it either.
  let delKey: string;
  beforeEach(async () => {
    const hr = { name: "hr-files", public: false, restricted: true, fields: [{ name: "title", type: "text" }] };
    expect((await api("POST", "/api/collections", K, hr)).status).toBe(201);
    delKey = await userKey({ "*": "editor" }, "del", "u_del", { canInvite: true });
  });

  it('a delegate cannot give a restricted collection it does not name, and an invitee\'s "*" passes against it', async () => {
    const got = await answer(await api("POST", "/api/users", delKey, { name: "x", roles: { "*": "reader", news: "editor", "hr-files": "reader" } }));
    expect(got).toEqual({
      status: 403, body: { error: {
        code: "forbidden", message: "A user you invite gets no more than you have",
        hint: "Wider than yours in: hr-files (reader; you are visitor). Give a lower role there, or ask a manager or admin.",
      } },
    });
    expect(await userRow("x")).toBeNull();
    expect((await invite("y", { "*": "reader", news: "editor" }, delKey)).invitedBy).toBe("u_del");
  });

  it("widerInvitees after narrowing compares expanded tables", async () => {
    await seedUser("u_i1", "i1", { "*": "reader" }, { invitedBy: "u_del" });
    await seedUser("u_i2", "i2", { "*": "reader", "hr-files": "reader" }, { invitedBy: "u_del" });
    const got = await answer(await api("PATCH", "/api/users/del", K, { roles: { "*": "reader", news: "editor" } }));
    expect(got).toMatchObject({ status: 200, body: { widerInvitees: ["i2"] } });
    expect((await lastLog("user.update", "del"))!.detail.widerInvitees).toEqual(["i2"]);
  });
});
