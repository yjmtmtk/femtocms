import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { createKey, revokeKey } from "../src/core/keys";
import { resolveCaller } from "./fixtures/caller";
import { USER_ROLES, type RoleTable } from "../src/core/roles";
import { cliArg } from "../src/core/key-format";
import { addUser, findUser, getMe, listUsers, removeUser, updateUser, userNames } from "../src/core/users";
import { holdWrite } from "./fixtures/held-db";
import { api, json, OWNER_KEY, withOwner } from "./fixtures/http";
import { childKey, ORIGIN, seedUser, tableOf, testKey, userCtx } from "./fixtures/users";

const admin = () => userCtx("admin", "u_owner", "owner");
const pub = () => createCtx(env, ORIGIN, "public");
const all = (role: string) => ({ "*": role }) as RoleTable;

describe("users", () => {
  it("addUser creates; a second add of the same name in any case is a conflict with a users update hint", async () => {
    const { user, restored } = await addUser(admin(), { name: "  hana ", roles: all("contributor") });
    expect(restored).toBe(false);
    expect(user).toMatchObject({ name: "hana", roles: { "*": "contributor" }, canInvite: false, invitedBy: null, removedAt: null });
    expect(user.id).toMatch(/^u_[0-9a-z]{12}$/);

    for (const name of ["hana", "Hana", "HANA"]) {
      const err = await addUser(admin(), { name, roles: all("editor") }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "conflict" });
      expect((err as { hint: string }).hint).toBe("To change their roles, run users update hana --roles <table>. Names are unique in any case.");
    }
    expect((await listUsers(admin())).map((u) => u.name)).toEqual(["hana"]);
  });

  it("addUser validates the name and the roles", async () => {
    for (const name of ["", "  ", "a\nb", "x".repeat(101), 7]) {
      await expect(addUser(admin(), { name, roles: all("reader") })).rejects.toMatchObject({ code: "validation_failed" });
    }
    for (const roles of ["editor", all("member"), all("owner"), undefined, {}, []]) {
      await expect(addUser(admin(), { name: "hana", roles })).rejects.toMatchObject({ code: "validation_failed" });
    }
    expect(await listUsers(admin())).toEqual([]);
  });

  it("a name that starts with u_ (in any case) is validation_failed with a hint, on add and on rename: it would look like a user id", async () => {
    for (const name of ["u_owner", "u_0123456789ab", "U_x", " u_hana"]) {
      const err = await addUser(admin(), { name, roles: all("editor") }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "name" })], hint: expect.stringContaining("u_") });
    }
    await addUser(admin(), { name: "hana", roles: all("editor") });
    await expect(updateUser(admin(), "hana", { name: "u_owner" })).rejects.toMatchObject({ code: "validation_failed" });
    for (const ok of ["u", "uu_x", "user_1", "_u_x"]) expect((await addUser(admin(), { name: ok, roles: all("reader") })).user.name).toBe(ok);
    expect((await listUsers(admin())).map((u) => u.name).sort()).toEqual(["_u_x", "hana", "u", "user_1", "uu_x"]);
  });

  it("a name that starts with - is validation_failed with a hint, on add and on rename: commands would read it as an option", async () => {
    for (const name of ["-x", "--help", " -hana"]) {
      const err = await addUser(admin(), { name, roles: all("editor") }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "name", message: expect.stringContaining('"-"') })], hint: expect.stringContaining('"-"') });
    }
    await addUser(admin(), { name: "hana", roles: all("editor") });
    await expect(updateUser(admin(), "hana", { name: "-hana" })).rejects.toMatchObject({ code: "validation_failed" });
    for (const ok of ["a-b", "hana-"]) expect((await addUser(admin(), { name: ok, roles: all("reader") })).user.name).toBe(ok);
  });

  it("rename to a case variant of the own name is allowed; to another user's name in any case is a conflict", async () => {
    const { user: hana } = await addUser(admin(), { name: "hana", roles: all("contributor") });
    await addUser(admin(), { name: "taro", roles: all("editor") });
    expect(await updateUser(admin(), "hana", { name: "Hana" })).toEqual({ user: { ...hana, name: "Hana" } });
    await expect(updateUser(admin(), "Hana", { name: "TARO" })).rejects.toMatchObject({ code: "conflict" });
    expect((await findUser(admin(), hana.id))!.name).toBe("Hana");
    // Roles and name together; the ref may be the id.
    expect((await updateUser(admin(), hana.id, { name: "hanako", roles: all("editor") })).user).toMatchObject({ name: "hanako", roles: { "*": "editor" } });
    await expect(updateUser(admin(), "nobody", { roles: all("reader") })).rejects.toMatchObject({ code: "not_found" });
    await expect(updateUser(admin(), "hanako", {})).rejects.toMatchObject({ code: "bad_request", hint: "Pass at least one of name, roles, canInvite and invitedBy." });
  });

  it("updateUser on a removed user is not_found, with a hint that users add restores them", async () => {
    const { user } = await addUser(admin(), { name: "Hana Sato", roles: all("contributor") });
    await removeUser(admin(), user.id);
    for (const [ref, input] of [["Hana Sato", { name: "x" }], [user.id, { roles: all("editor") }]] as const) {
      await expect(updateUser(admin(), ref, input)).rejects.toMatchObject({
        code: "not_found", message: 'User "Hana Sato" was removed',
        hint: 'To restore them, run users add "Hana Sato" --roles <table>.',
      });
    }
    expect(await findUser(admin(), user.id)).toMatchObject({ name: "Hana Sato", roles: { "*": "contributor" }, removedAt: expect.any(String) });
  });

  it("cliArg leaves plain names bare and quotes the rest, so a suggested command still works", () => {
    for (const plain of ["hana", "Hana", "花子", "site-bot", "a.b@c", "u_1"]) expect(cliArg(plain)).toBe(plain);
    expect(cliArg("Hana Sato")).toBe('"Hana Sato"');
    expect(cliArg("it's")).toBe(`"it's"`);
    expect(cliArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(cliArg("$HOME`x`\\")).toBe('"\\$HOME\\`x\\`\\\\"');
    expect(cliArg("a;b|c&d")).toBe('"a;b|c&d"');
    // A leading "-" would read as an option.
    expect(cliArg("-hana")).toBe('"-hana"');
    expect(cliArg("--replace")).toBe('"--replace"');
    expect(cliArg("a-b")).toBe("a-b");
  });

  it("hints that suggest a command quote a name with spaces", async () => {
    await addUser(admin(), { name: "Hana Sato", roles: all("contributor") });
    await expect(addUser(admin(), { name: "hana sato", roles: all("editor") }))
      .rejects.toMatchObject({ code: "conflict", hint: expect.stringContaining('run users update "Hana Sato" --roles <table>.') });
    await seedUser("u_owner", "Big Boss", "admin");
    await expect(removeUser(admin(), "u_owner"))
      .rejects.toMatchObject({ code: "conflict", hint: expect.stringContaining('run keys create "Big Boss" --replace.') });
  });

  it("findUser looks up the id first, then the name in any case", async () => {
    await seedUser("u_aaaaaaaaaaaa", "hana", "reader");
    await seedUser("u_bbbbbbbbbbbb", "u_aaaaaaaaaaaa", "editor"); // a name that looks like another user's id
    expect((await findUser(admin(), "u_aaaaaaaaaaaa"))!.name).toBe("hana");
    expect((await findUser(admin(), "HANA"))!.id).toBe("u_aaaaaaaaaaaa");
    expect(await findUser(admin(), "nobody")).toBeNull();
  });

  it("removeUser revokes every key at once; history keeps the name", async () => {
    const { user } = await addUser(admin(), { name: "hana", roles: all("contributor") });
    const k1 = await createKey(admin(), "hana");
    const k2 = await createKey(admin(), "hana");
    const removed = await removeUser(admin(), "hana");
    expect(removed.removedAt).not.toBeNull();
    const keys = await env.DB.prepare("SELECT revoked_at FROM keys WHERE user_id = ?").bind(user.id).all<{ revoked_at: string | null }>();
    expect(keys.results.map((k) => k.revoked_at)).toEqual([removed.removedAt, removed.removedAt]);
    for (const { key } of [k1, k2]) await expect(resolveCaller(env, `Bearer ${key}`)).rejects.toMatchObject({ code: "unauthorized" });
    // The row stays, so stored ids still resolve to the name; removing again is a no-op.
    expect(await userNames(admin(), [user.id])).toEqual(new Map([[user.id, "hana"]]));
    expect(await removeUser(admin(), user.id)).toEqual(removed);
    expect((await listUsers(admin())).map((u) => [u.name, u.removedAt !== null])).toEqual([["hana", true]]);
  });

  it("addUser with a removed name restores it with the table given and restored: true; old keys stay revoked", async () => {
    const { user } = await addUser(admin(), { name: "hana", roles: { news: "contributor" } });
    const old = await createKey(admin(), "hana");
    await removeUser(admin(), "hana");

    const back = await addUser(admin(), { name: "HANA", roles: all("editor") });
    expect(back).toEqual({ user: { ...user, roles: { "*": "editor" }, removedAt: null }, restored: true });
    await expect(resolveCaller(env, `Bearer ${old.key}`)).rejects.toMatchObject({ code: "unauthorized" });
    const fresh = await createKey(admin(), "hana");
    expect(await resolveCaller(env, `Bearer ${fresh.key}`)).toEqual({ role: "editor", user: { id: user.id, name: "hana" } });
  });

  it("the owner's table cannot change", async () => {
    await seedUser("u_owner", "owner", "admin");
    for (const roles of [all("manager"), all("editor"), { news: "editor" }]) {
      await expect(updateUser(admin(), "owner", { roles })).rejects.toMatchObject({ code: "conflict", message: "The owner's role cannot change" });
    }
    await expect(removeUser(admin(), "u_owner")).rejects.toMatchObject({ code: "conflict" });
    // "Changing" its table to {"*": "admin"} succeeds and logs nothing; renaming is fine.
    expect((await updateUser(admin(), "owner", { roles: all("admin") })).user).toMatchObject({ id: "u_owner", name: "owner", roles: { "*": "admin" } });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE action = 'user.update'").first()).toEqual({ n: 0 });
    expect((await updateUser(admin(), "owner", { name: "boss", roles: all("admin") })).user).toMatchObject({ id: "u_owner", name: "boss", roles: { "*": "admin" } });
    expect(await findUser(admin(), "u_owner")).toMatchObject({ roles: { "*": "admin" }, removedAt: null });

    // Other admins are ordinary.
    await addUser(admin(), { name: "second", roles: all("admin") });
    expect((await updateUser(admin(), "second", { roles: all("reader") })).user).toMatchObject({ roles: { "*": "reader" } });
    expect((await removeUser(admin(), "second")).removedAt).not.toBeNull();
  });

  it("roles replaces the whole table, and the answer and log show it", async () => {
    await addUser(admin(), { name: "ed", roles: all("editor") });
    expect((await updateUser(admin(), "ed", { roles: { news: "editor" } })).user.roles).toEqual({ news: "editor" });
    expect(await env.DB.prepare("SELECT roles FROM users WHERE name = 'ed'").first()).toEqual({ roles: '{"news":"editor"}' });
    const rows = await env.DB.prepare("SELECT detail FROM activity WHERE action = 'user.update'").all<{ detail: string }>();
    expect(rows.results.map((r) => JSON.parse(r.detail))).toEqual([{ roles: { from: { "*": "editor" }, to: { news: "editor" } } }]);
  });

  it("a table is stored canonically: \"*\" first, then collection names sorted", async () => {
    const { user } = await addUser(admin(), { name: "ed", roles: { news: "editor", column: "contributor", "*": "reader" } });
    expect(Object.keys(user.roles)).toEqual(["*", "column", "news"]);
    expect(await env.DB.prepare("SELECT roles FROM users WHERE name = 'ed'").first()).toEqual({ roles: '{"*":"reader","column":"contributor","news":"editor"}' });
    // The same table in another order is no change: nothing is logged.
    await updateUser(admin(), "ed", { roles: { column: "contributor", news: "editor", "*": "reader" } });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE action = 'user.update'").first()).toEqual({ n: 0 });
  });

  it("getMe answers id, name, roles, canInvite and the strongest role for every role; public gets unauthorized", () => {
    for (const role of USER_ROLES) {
      const roles = tableOf(role, role === "submitter" ? ["inquiries"] : null);
      expect(getMe(userCtx(role, "u_x", "hana", role === "submitter" ? ["inquiries"] : null))).toEqual({ id: "u_x", name: "hana", roles, canInvite: false, role });
    }
    expect(getMe(userCtx({ "*": "reader", news: "editor" }, "u_x", "hana", null, { canInvite: true }))).toEqual({
      id: "u_x", name: "hana", roles: { "*": "reader", news: "editor" }, canInvite: true, role: "editor",
    });
    expect(() => getMe(pub())).toThrow(expect.objectContaining({ code: "unauthorized" }));
  });

  it("people operations need a manager, an admin or a delegate", async () => {
    await seedUser("u_hana", "hana", "reader");
    const refused = {
      code: "forbidden", message: "This operation requires the manager or admin role",
      hint: "Ask a manager or admin to do this, or to give you the invite permission.",
    };
    for (const role of ["editor", "contributor", "reader"] as const) {
      const ctx = userCtx(role, "u_x", "x");
      await expect(listUsers(ctx)).rejects.toMatchObject(refused);
      await expect(addUser(ctx, { name: "y", roles: all("reader") })).rejects.toMatchObject(refused);
      await expect(updateUser(ctx, "hana", { name: "z" })).rejects.toMatchObject(refused);
      await expect(removeUser(ctx, "hana")).rejects.toMatchObject(refused);
    }
    for (const run of [
      () => listUsers(pub()), () => addUser(pub(), { name: "y", roles: all("reader") }),
      () => updateUser(pub(), "hana", { name: "z" }), () => removeUser(pub(), "hana"),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: "unauthorized" });
    }
  });
});

describe("users over HTTP", () => {
  beforeEach(async () => {
    await withOwner();
  });

  it("invalid tables are validation_failed on roles.<key>", async () => {
    const cases: [unknown, string][] = [
      ["editor", "roles"],
      [{}, "roles"],
      [{ "*": "owner" }, "roles.*"],
      [{ "News Room": "editor" }, "roles.News Room"],
      [{ "*": "admin", news: "editor" }, "roles.news"],
      [{ news: "manager" }, "roles.news"],
      [{ "*": "reader", inquiries: "submitter" }, "roles.*"],
      [{ inquiries: "submitter", news: "editor" }, "roles.news"],
      [{ "*": "visitor" }, "roles.*"],
      [{ news: "visitor" }, "roles.news"],
      [Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`c${i}`, "editor"])), "roles"],
    ];
    for (const [roles, path] of cases) {
      const res = await api("POST", "/api/users", { key: OWNER_KEY, body: { name: "ed", roles } });
      expect(res.status, JSON.stringify(roles)).toBe(422);
      const body = await json(res);
      expect(body.error.code).toBe("validation_failed");
      expect(body.error.issues.map((i: { path: string }) => i.path), JSON.stringify(roles)).toContain(path);
    }
    const res = await api("PATCH", "/api/users/owner", { key: OWNER_KEY, body: { roles: { "*": "visitor" } } });
    expect(res.status).toBe(422);
    expect((await json(res)).error.issues[0].path).toBe("roles.*");
    expect((await json(await api("GET", "/api/users", { key: OWNER_KEY }))).items.map((u: { name: string }) => u.name)).toEqual(["owner"]);
  });

  it("GET /api/me answers roles, canInvite and the strongest role", async () => {
    await seedUser("u_ed", "ed", { "*": "reader", news: "editor" });
    const { key } = await createKey(admin(), "ed");
    const res = await api("GET", "/api/me", { key });
    expect(res.status).toBe(200);
    expect((await json(res)).user).toEqual({ id: "u_ed", name: "ed", roles: { "*": "reader", news: "editor" }, canInvite: false, role: "editor" });
  });

  it("PATCH /api/users answers { user } as updateUser does", async () => {
    await seedUser("u_ed", "ed", "editor");
    const res = await api("PATCH", "/api/users/ed", { key: OWNER_KEY, body: { roles: { news: "editor" } } });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ user: expect.objectContaining({ id: "u_ed", roles: { news: "editor" } }) });
  });
});

describe("managers", () => {
  const mgr = () => userCtx("manager", "u_mia", "mia");
  const ADMIN_TARGET = {
    code: "forbidden", message: "A manager cannot change an admin", hint: "Only an admin can change an admin. Ask the site's administrator.",
  };
  const READER_TARGET = {
    code: "forbidden", message: "A manager cannot change a reader",
    hint: "A table of readers only (a person who reads, such as an auditor, or a service such as a website's server) is invited and looked after only by an admin. Ask the site's administrator.",
  };
  const cannotGive = (role: string) => ({
    code: "forbidden", message: `A manager cannot give the ${role} role`,
    hint: "A manager gives the manager role, or tables with at least one contributor or editor entry and otherwise reader or visitor entries. Ask the site's administrator for anything else.",
  });
  const row = (id: string) => env.DB.prepare("SELECT name, roles, removed_at FROM users WHERE id = ?").bind(id).first();
  const setRoles = (id: string, roles: RoleTable) => env.DB.prepare("UPDATE users SET roles = ? WHERE id = ?").bind(JSON.stringify(roles), id).run();
  const activeKeys = async (userId: string) =>
    (await env.DB.prepare("SELECT id FROM keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY rowid").bind(userId).all<{ id: string }>())
      .results.map((r) => r.id);

  beforeEach(async () => {
    await seedUser("u_owner", "owner", "admin");
    await seedUser("u_mia", "mia", "manager");
  });

  it("a manager adds, renames, changes and removes managers, editors and contributors", async () => {
    const { user: ed } = await addUser(mgr(), { name: "ed", roles: all("editor") });
    const { user: m2 } = await addUser(mgr(), { name: "m2", roles: all("manager") });
    const { user: cc } = await addUser(mgr(), { name: "cc", roles: all("contributor") });
    expect([ed.roles, m2.roles, cc.roles]).toEqual([all("editor"), all("manager"), all("contributor")]);

    expect((await updateUser(mgr(), "ed", { roles: all("manager") })).user).toMatchObject({ id: ed.id, roles: all("manager") });
    expect((await updateUser(mgr(), "cc", { name: "cc2" })).user).toMatchObject({ id: cc.id, name: "cc2", roles: all("contributor") });

    const k = await createKey(mgr(), "m2");
    const removed = await removeUser(mgr(), "m2");
    expect(removed.removedAt).not.toBeNull();
    await expect(resolveCaller(env, `Bearer ${k.key}`)).rejects.toMatchObject({ code: "unauthorized" });
    expect(await activeKeys(m2.id)).toEqual([]);

    const { user: ed2 } = await addUser(mgr(), { name: "ed2", roles: all("editor") });
    await removeUser(mgr(), "ed2");
    expect(await addUser(mgr(), { name: "ed2", roles: all("contributor") })).toEqual({
      user: { ...ed2, roles: all("contributor"), removedAt: null }, restored: true,
    });
  });

  it("a manager reaches tables with a contributor or editor entry and gives only those", async () => {
    await seedUser("u_mixed", "mixed", { "*": "reader", news: "editor" });
    await seedUser("u_web", "web", "reader");
    expect((await updateUser(mgr(), "mixed", { roles: { "*": "reader", news: "contributor", column: "visitor" } })).user.roles)
      .toEqual({ "*": "reader", column: "visitor", news: "contributor" });
    expect((await updateUser(mgr(), "mixed", { name: "mixed2" })).user.name).toBe("mixed2");
    await expect(updateUser(mgr(), "web", { name: "x" })).rejects.toMatchObject(READER_TARGET);
    await expect(updateUser(mgr(), "mixed2", { roles: all("reader") })).rejects.toMatchObject(cannotGive("reader"));
    await expect(updateUser(mgr(), "mixed2", { roles: all("admin") })).rejects.toMatchObject(cannotGive("admin"));
    await expect(addUser(mgr(), { name: "n", roles: { news: "reader", column: "reader" } })).rejects.toMatchObject(cannotGive("reader"));
    expect((await addUser(mgr(), { name: "n", roles: { news: "editor", column: "reader" } })).user.roles).toEqual({ column: "reader", news: "editor" });
  });

  it("a manager cannot give admin or reader", async () => {
    await addUser(mgr(), { name: "ed", roles: all("editor") });
    const before = await listUsers(admin());
    for (const role of ["admin", "reader"]) {
      await expect(addUser(mgr(), { name: "newbie", roles: all(role) })).rejects.toMatchObject(cannotGive(role));
      await expect(addUser(mgr(), { name: "ed", roles: all(role) })).rejects.toMatchObject(cannotGive(role));
      await expect(updateUser(mgr(), "ed", { roles: all(role) })).rejects.toMatchObject(cannotGive(role));
    }
    await expect(updateUser(mgr(), "mia", { roles: all("admin") })).rejects.toMatchObject(cannotGive("admin"));
    expect(await listUsers(admin())).toEqual(before);
    expect(await row((await findUser(admin(), "ed"))!.id)).toEqual({ name: "ed", roles: '{"*":"editor"}', removed_at: null });
  });

  it("a manager cannot rename an admin, the owner or a reader", async () => {
    await seedUser("u_adm", "adm", "admin");
    await seedUser("u_web", "web", "reader");
    const keys = new Map<string, string>();
    for (const id of ["u_owner", "u_adm", "u_web"]) keys.set(id, (await createKey(admin(), id)).info.id);
    const rowsBefore = await Promise.all(["u_owner", "u_adm", "u_web"].map(row));

    for (const [ref, id, refusal] of [
      ["owner", "u_owner", ADMIN_TARGET], ["u_owner", "u_owner", ADMIN_TARGET],
      ["adm", "u_adm", ADMIN_TARGET], ["web", "u_web", READER_TARGET], ["u_web", "u_web", READER_TARGET],
    ] as const) {
      await expect(updateUser(mgr(), ref, { name: "x" }), `${ref} rename`).rejects.toMatchObject(refusal);
      await expect(updateUser(mgr(), ref, { roles: all("editor") }), `${ref} roles`).rejects.toMatchObject(refusal);
      await expect(removeUser(mgr(), ref), `${ref} remove`).rejects.toMatchObject(refusal);
      expect(await activeKeys(id)).toEqual([keys.get(id)]);
    }
    expect(await Promise.all(["u_owner", "u_adm", "u_web"].map(row))).toEqual(rowsBefore);
  });

  it("a manager cannot restore a removed admin or reader", async () => {
    await addUser(admin(), { name: "oldadm", roles: all("admin") });
    await addUser(admin(), { name: "oldweb", roles: all("reader") });
    await removeUser(admin(), "oldadm");
    await removeUser(admin(), "oldweb");
    await expect(addUser(mgr(), { name: "oldadm", roles: all("editor") })).rejects.toMatchObject(ADMIN_TARGET);
    await expect(addUser(mgr(), { name: "OLDWEB", roles: all("editor") })).rejects.toMatchObject(READER_TARGET);
    expect(await findUser(admin(), "oldadm")).toMatchObject({ roles: all("admin"), removedAt: expect.any(String) });
    expect(await findUser(admin(), "oldweb")).toMatchObject({ roles: all("reader"), removedAt: expect.any(String) });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first())).toEqual({ n: 0 });
  });

  it("a manager may act on themselves", async () => {
    expect((await updateUser(mgr(), "mia", { roles: all("editor") })).user).toMatchObject({ id: "u_mia", roles: all("editor") });
    await seedUser("u_mia2", "mia2", "manager");
    const mia2 = userCtx("manager", "u_mia2", "mia2");
    const k = await createKey(mia2, "mia2");
    expect((await removeUser(mia2, "mia2")).removedAt).not.toBeNull();
    expect(await activeKeys("u_mia2")).toEqual([]);
    await expect(resolveCaller(env, `Bearer ${k.key}`)).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("listUsers for a manager shows everyone", async () => {
    await seedUser("u_adm", "adm", "admin");
    await seedUser("u_web", "web", "reader");
    await addUser(admin(), { name: "gone", roles: all("admin") });
    await removeUser(admin(), "gone");
    const listed = await listUsers(mgr());
    expect(listed).toEqual(await listUsers(admin()));
    expect(listed.map((u) => u.name).sort()).toEqual(["adm", "gone", "mia", "owner", "web"]);
  });

  it("a promotion between a manager's read and write changes nothing", async () => {
    const { user: ed } = await addUser(admin(), { name: "ed", roles: all("editor") });
    const k = await createKey(admin(), "ed");
    for (const run of [
      (ctx: ReturnType<typeof mgr>) => updateUser(ctx, "ed", { name: "x" }),
      (ctx: ReturnType<typeof mgr>) => removeUser(ctx, "ed"),
    ]) {
      await setRoles(ed.id, all("editor"));
      const h = holdWrite(mgr(), /^\s*UPDATE users\b/i);
      const call = run(h.ctx);
      await h.reached;
      await setRoles(ed.id, all("admin"));
      h.release();
      await expect(call).rejects.toMatchObject(ADMIN_TARGET);
      expect(await row(ed.id)).toEqual({ name: "ed", roles: '{"*":"admin"}', removed_at: null });
      expect(await activeKeys(ed.id)).toEqual([k.info.id]);
    }
  });

  it("an admin on a child key reaches like a manager, also when a promotion lands between read and write; on its root key an admin reaches everyone", async () => {
    const OUT_OF_REACH = {
      code: "forbidden", message: "A child key reaches only managers, editors and contributors",
      hint: "Use your own key, not an app's: an admin's own key reaches admins, readers and submitters too (femtocms users and femtocms keys in a terminal, the HTTP API, or MCP with the key in a header). An app connected through an MCP sign-in page holds a child key.",
    };
    const childAdmin = () => ({ ...admin(), key: childKey("k_app", "k_root") });
    const { user: ed } = await addUser(admin(), { name: "ed", roles: all("editor") });
    const k = await createKey(admin(), "ed");
    for (const run of [
      (ctx: ReturnType<typeof admin>) => updateUser(ctx, "ed", { name: "x" }),
      (ctx: ReturnType<typeof admin>) => removeUser(ctx, "ed"),
      (ctx: ReturnType<typeof admin>) => createKey(ctx, "ed", { replace: true, invitation: true }),
    ]) {
      await setRoles(ed.id, all("editor"));
      const h = holdWrite(childAdmin(), /^\s*(UPDATE users|INSERT INTO keys)\b/i);
      const call = run(h.ctx);
      await h.reached;
      await setRoles(ed.id, all("admin"));
      h.release();
      await expect(call).rejects.toMatchObject(OUT_OF_REACH);
      expect(await row(ed.id)).toEqual({ name: "ed", roles: '{"*":"admin"}', removed_at: null });
      expect(await activeKeys(ed.id)).toEqual([k.info.id]);
    }
    // The same admin on its root key, on any channel, still changes an admin.
    expect((await updateUser({ ...admin(), key: testKey("k_root", "cli") }, "ed", { name: "x" })).user).toMatchObject({ name: "x", roles: all("admin") });
  });

  it("a promotion and demotion around a manager's write is a conflict, not a success that wrote nothing", async () => {
    const { user: ed } = await addUser(admin(), { name: "ed", roles: all("editor") });
    const k = await createKey(admin(), "ed");
    for (const run of [
      (ctx: ReturnType<typeof mgr>) => updateUser(ctx, "ed", { name: "x" }),
      (ctx: ReturnType<typeof mgr>) => removeUser(ctx, "ed"),
    ]) {
      // Promoted before the write (so it changes nothing), demoted back before the re-read.
      const before = holdWrite(mgr(), /^\s*UPDATE users\b/i);
      const after = holdWrite(before.ctx, /^\s*UPDATE users\b/i, { after: true });
      const call = run(after.ctx);
      await before.reached;
      await setRoles(ed.id, all("admin"));
      before.release();
      await after.reached;
      await setRoles(ed.id, all("editor"));
      after.release();
      await expect(call).rejects.toMatchObject({ code: "conflict", message: 'User "ed" changed while this ran', hint: "Try again." });
      expect(await row(ed.id)).toEqual({ name: "ed", roles: '{"*":"editor"}', removed_at: null });
      expect(await activeKeys(ed.id)).toEqual([k.info.id]);
    }
  });
});

describe("submitters and role tables", () => {
  const mgr = () => userCtx("manager", "u_mia", "mia");
  const childAdmin = () => ({ ...admin(), key: childKey("k_app", "k_root") });
  const form = () => addUser(admin(), { name: "form", roles: { inquiries: "submitter" } });
  const activeKeys = async (userId: string) =>
    (await env.DB.prepare("SELECT id FROM keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY rowid").bind(userId).all<{ id: string }>())
      .results.map((r) => r.id);
  const stored = async (name: string) =>
    (await env.DB.prepare("SELECT roles FROM users WHERE name = ?").bind(name).first<{ roles: string }>())?.roles;
  const logged = async (action: string) =>
    (await env.DB.prepare("SELECT label, detail FROM activity WHERE action = ? ORDER BY id").bind(action).all<{ label: string; detail: string }>())
      .results.map((r) => ({ label: r.label, detail: JSON.parse(r.detail) as unknown }));
  const needsKeysRevoked = {
    code: "conflict", hint: "Revoke its keys first (keys revoke), then change the roles.",
  };

  beforeEach(async () => {
    await seedUser("u_owner", "owner", "admin");
    await seedUser("u_mia", "mia", "manager");
  });

  it("a submitter's collections change with active keys; a change to or from submitter is refused while it has keys", async () => {
    await form();
    await addUser(admin(), { name: "ed", roles: all("editor") });
    const formKey = await createKey(admin(), "form");
    const edKey = await createKey(admin(), "ed");
    await expect(updateUser(admin(), "form", { roles: all("contributor") })).rejects.toMatchObject({
      ...needsKeysRevoked, message: 'User "form" has active keys, so the roles cannot change to or from submitter',
    });
    await expect(updateUser(admin(), "ed", { roles: { inquiries: "submitter" } })).rejects.toMatchObject(needsKeysRevoked);
    expect(await stored("form")).toBe('{"inquiries":"submitter"}');
    expect(await stored("ed")).toBe('{"*":"editor"}');
    // Any other change is not affected: another table that is not a submitter's, a rename, other collections of the submitter.
    expect((await updateUser(admin(), "ed", { roles: { news: "contributor" } })).user.roles).toEqual({ news: "contributor" });
    expect((await updateUser(admin(), "form", { name: "form2", roles: { orders: "submitter", inquiries: "submitter" } })).user.roles)
      .toEqual({ inquiries: "submitter", orders: "submitter" });

    await revokeKey(admin(), formKey.info.id);
    await revokeKey(admin(), edKey.info.id);
    expect((await updateUser(admin(), "form2", { roles: { inquiries: "contributor" } })).user.roles).toEqual({ inquiries: "contributor" });
    expect((await updateUser(admin(), "ed", { roles: { inquiries: "submitter" } })).user.roles).toEqual({ inquiries: "submitter" });
    expect(await activeKeys("u_owner")).toEqual([]);
  });

  it("a change to submitter is refused when a key is created between the check and the write", async () => {
    await addUser(admin(), { name: "ed", roles: all("editor") });
    const h = holdWrite(admin(), /^\s*UPDATE users\b/i);
    const call = updateUser(h.ctx, "ed", { roles: { inquiries: "submitter" } });
    await h.reached;
    const k = await createKey(admin(), "ed");
    h.release();
    await expect(call).rejects.toMatchObject(needsKeysRevoked);
    expect(await stored("ed")).toBe('{"*":"editor"}');
    expect(await activeKeys((await findUser(admin(), "ed"))!.id)).toEqual([k.info.id]);
  });

  it("a table change between the read and the write is a conflict", async () => {
    const { user } = await addUser(admin(), { name: "ed", roles: all("editor") });
    const h = holdWrite(admin(), /^\s*UPDATE users\b/i);
    const call = updateUser(h.ctx, "ed", { name: "ed2" });
    await h.reached;
    await env.DB.prepare("UPDATE users SET roles = '{\"news\":\"editor\"}' WHERE id = ?").bind(user.id).run();
    h.release();
    await expect(call).rejects.toMatchObject({ code: "conflict", message: 'User "ed" changed while this ran' });
    expect(await findUser(admin(), user.id)).toMatchObject({ name: "ed", roles: { news: "editor" } });
  });

  it("a key created while the table moves to submitter never lacks the submitter's limits", async () => {
    await addUser(admin(), { name: "ed", roles: all("editor") });
    const h = holdWrite(admin(), /^\s*INSERT INTO keys\b/i);
    const call = createKey(h.ctx, "ed");
    await h.reached;
    // The user is an editor as createKey read it, and a submitter by the time the key would be inserted.
    expect((await updateUser(admin(), "ed", { roles: { inquiries: "submitter" } })).user.roles).toEqual({ inquiries: "submitter" });
    h.release();
    await expect(call).rejects.toMatchObject({ code: "conflict", hint: "Try again." });
    expect(await activeKeys((await findUser(admin(), "ed"))!.id)).toEqual([]);
    // Tried again, the key is a submitter's: it gets the default limits.
    expect((await createKey(admin(), "ed")).info.limits).not.toBeNull();
  });

  it("a key created while a submitter becomes another role does not keep the submitter's limits", async () => {
    await form();
    const h = holdWrite(admin(), /^\s*INSERT INTO keys\b/i);
    const call = createKey(h.ctx, "form");
    await h.reached;
    await updateUser(admin(), "form", { roles: all("editor") });
    h.release();
    await expect(call).rejects.toMatchObject({ code: "conflict", hint: "Try again." });
    expect(await activeKeys((await findUser(admin(), "form"))!.id)).toEqual([]);
  });

  it("a key with explicit limits created while a submitter becomes an editor is refused, not an editor's key", async () => {
    await form();
    const h = holdWrite(admin(), /^\s*INSERT INTO keys\b/i);
    const call = createKey(h.ctx, "form", { limits: ["5/minute"] });
    await h.reached;
    // A submitter as createKey read it, an editor by the time the key would be inserted.
    await updateUser(admin(), "form", { roles: { inquiries: "editor" } });
    h.release();
    await expect(call).rejects.toMatchObject({ code: "conflict", hint: "Try again." });
    expect(await activeKeys((await findUser(admin(), "form"))!.id)).toEqual([]);
  });

  it("restoring a removed user writes the table given", async () => {
    await addUser(admin(), { name: "ed", roles: { news: "editor" } });
    await removeUser(admin(), "ed");
    const back = await addUser(admin(), { name: "ED", roles: { events: "contributor" } });
    expect(back).toMatchObject({ restored: true, user: { roles: { events: "contributor" } } });
    expect(await stored("ed")).toBe('{"events":"contributor"}');
    await removeUser(admin(), "ed");
    expect((await addUser(admin(), { name: "ed", roles: all("editor") })).user.roles).toEqual(all("editor"));
    // users add always needs roles, restoring too.
    await removeUser(admin(), "ed");
    await expect(addUser(admin(), { name: "ed", roles: undefined })).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("a manager neither reaches nor gives submitter, nor does an admin on a child key", async () => {
    await form();
    await createKey(admin(), "form");
    const before = await stored("form");
    const cannotChange = {
      code: "forbidden", message: "A manager cannot change a submitter",
      hint: "A submitter is the key of a public form that the site's administrator sets up. Ask the site's administrator.",
    };
    const formId = (await findUser(admin(), "form"))!.id;
    await expect(updateUser(mgr(), formId, { name: "x" })).rejects.toMatchObject(cannotChange);
    await expect(updateUser(mgr(), "form", { roles: all("editor") })).rejects.toMatchObject(cannotChange);
    await expect(removeUser(mgr(), "form")).rejects.toMatchObject(cannotChange);
    await expect(createKey(mgr(), "form")).rejects.toMatchObject(cannotChange);
    await expect(addUser(mgr(), { name: "newform", roles: { inquiries: "submitter" } })).rejects.toMatchObject({
      code: "forbidden", message: "A manager cannot give the submitter role",
    });
    await addUser(admin(), { name: "ed", roles: all("editor") });
    await expect(updateUser(mgr(), "ed", { roles: { inquiries: "submitter" } })).rejects.toMatchObject({
      code: "forbidden", message: "A manager cannot give the submitter role",
    });
    await removeUser(admin(), "form");
    await expect(addUser(mgr(), { name: "form", roles: all("editor") })).rejects.toMatchObject(cannotChange);
    // An admin on a child key reaches what a manager does, so not a submitter either.
    await addUser(admin(), { name: "form", roles: { inquiries: "submitter" } });
    await expect(addUser(childAdmin(), { name: "newform", roles: { inquiries: "submitter" } })).rejects.toMatchObject({ code: "forbidden" });
    await expect(updateUser(childAdmin(), "ed", { roles: { inquiries: "submitter" } })).rejects.toMatchObject({ code: "forbidden" });
    await expect(updateUser(childAdmin(), "form", { name: "x" })).rejects.toMatchObject({ code: "forbidden" });
    expect(await stored("form")).toBe(before);
  });

  it("the activity rows of user.add and user.update carry the table", async () => {
    await addUser(admin(), { name: "ed", roles: { news: "editor" } });
    await addUser(admin(), { name: "plain", roles: all("editor") });
    await removeUser(admin(), "ed");
    await addUser(admin(), { name: "ed", roles: { events: "reader" } });
    await updateUser(admin(), "ed", { roles: { events: "reader", news: "reader" } });
    await updateUser(admin(), "ed", { roles: all("contributor") });
    await updateUser(admin(), "ed", { name: "ed2" });
    expect(await logged("user.add")).toEqual([
      { label: "ed", detail: { roles: { news: "editor" } } },
      { label: "plain", detail: { roles: { "*": "editor" } } },
      { label: "ed", detail: { roles: { events: "reader" }, restored: true } },
    ]);
    expect(await logged("user.update")).toEqual([
      { label: "ed", detail: { roles: { from: { events: "reader" }, to: { events: "reader", news: "reader" } } } },
      { label: "ed", detail: { roles: { from: { events: "reader", news: "reader" }, to: all("contributor") } } },
      { label: "ed2", detail: { name: { from: "ed", to: "ed2" } } },
    ]);
  });
});
