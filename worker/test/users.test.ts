import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { createKey, revokeKey } from "../src/core/keys";
import { resolveCaller } from "./fixtures/caller";
import { USER_ROLES } from "../src/core/roles";
import { cliArg } from "../src/core/key-format";
import { addUser, findUser, getMe, listUsers, removeUser, updateUser, userNames } from "../src/core/users";
import { holdWrite } from "./fixtures/held-db";
import { childKey, ORIGIN, seedUser, testKey, userCtx } from "./fixtures/users";

const admin = () => userCtx("admin", "u_owner", "owner");
const pub = () => createCtx(env, ORIGIN, "public");

describe("users", () => {
  it("addUser creates; a second add of the same name in any case is a conflict with a set-role hint", async () => {
    const { user, restored } = await addUser(admin(), { name: "  hana ", role: "contributor" });
    expect(restored).toBe(false);
    expect(user).toMatchObject({ name: "hana", role: "contributor", removedAt: null });
    expect(user.id).toMatch(/^u_[0-9a-z]{12}$/);

    for (const name of ["hana", "Hana", "HANA"]) {
      const err = await addUser(admin(), { name, role: "editor" }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "conflict" });
      expect((err as { hint: string }).hint).toContain("users set-role hana");
    }
    expect((await listUsers(admin())).map((u) => u.name)).toEqual(["hana"]);
  });

  it("addUser validates the name and the role", async () => {
    for (const name of ["", "  ", "a\nb", "x".repeat(101), 7]) {
      await expect(addUser(admin(), { name, role: "reader" })).rejects.toMatchObject({ code: "validation_failed" });
    }
    for (const role of ["member", "read", "owner", undefined]) {
      await expect(addUser(admin(), { name: "hana", role })).rejects.toMatchObject({ code: "validation_failed" });
    }
    expect(await listUsers(admin())).toEqual([]);
  });

  it("a name that starts with u_ (in any case) is validation_failed with a hint, on add and on rename: it would look like a user id", async () => {
    for (const name of ["u_owner", "u_0123456789ab", "U_x", " u_hana"]) {
      const err = await addUser(admin(), { name, role: "editor" }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "name" })], hint: expect.stringContaining("u_") });
    }
    await addUser(admin(), { name: "hana", role: "editor" });
    await expect(updateUser(admin(), "hana", { name: "u_owner" })).rejects.toMatchObject({ code: "validation_failed" });
    for (const ok of ["u", "uu_x", "user_1", "_u_x"]) expect((await addUser(admin(), { name: ok, role: "reader" })).user.name).toBe(ok);
    expect((await listUsers(admin())).map((u) => u.name).sort()).toEqual(["_u_x", "hana", "u", "user_1", "uu_x"]);
  });

  it("a name that starts with - is validation_failed with a hint, on add and on rename: commands would read it as an option", async () => {
    for (const name of ["-x", "--help", " -hana"]) {
      const err = await addUser(admin(), { name, role: "editor" }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "name", message: expect.stringContaining('"-"') })], hint: expect.stringContaining('"-"') });
    }
    await addUser(admin(), { name: "hana", role: "editor" });
    await expect(updateUser(admin(), "hana", { name: "-hana" })).rejects.toMatchObject({ code: "validation_failed" });
    for (const ok of ["a-b", "hana-"]) expect((await addUser(admin(), { name: ok, role: "reader" })).user.name).toBe(ok);
  });

  it("rename to a case variant of the own name is allowed; to another user's name in any case is a conflict", async () => {
    const { user: hana } = await addUser(admin(), { name: "hana", role: "contributor" });
    await addUser(admin(), { name: "taro", role: "editor" });
    expect(await updateUser(admin(), "hana", { name: "Hana" })).toMatchObject({ id: hana.id, name: "Hana" });
    await expect(updateUser(admin(), "Hana", { name: "TARO" })).rejects.toMatchObject({ code: "conflict" });
    expect((await findUser(admin(), hana.id))!.name).toBe("Hana");
    // Role and name together; the ref may be the id.
    expect(await updateUser(admin(), hana.id, { name: "hanako", role: "editor" })).toMatchObject({ name: "hanako", role: "editor" });
    await expect(updateUser(admin(), "nobody", { role: "reader" })).rejects.toMatchObject({ code: "not_found" });
    await expect(updateUser(admin(), "hanako", {})).rejects.toMatchObject({ code: "bad_request" });
  });

  it("updateUser on a removed user is not_found, with a hint that users add restores them", async () => {
    const { user } = await addUser(admin(), { name: "Hana Sato", role: "contributor" });
    await removeUser(admin(), user.id);
    for (const [ref, input] of [["Hana Sato", { name: "x" }], [user.id, { role: "editor" }]] as const) {
      await expect(updateUser(admin(), ref, input)).rejects.toMatchObject({
        code: "not_found", message: 'User "Hana Sato" was removed',
        hint: 'To restore them, run users add "Hana Sato" --role <role>.',
      });
    }
    expect(await findUser(admin(), user.id)).toMatchObject({ name: "Hana Sato", role: "contributor", removedAt: expect.any(String) });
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
    await addUser(admin(), { name: "Hana Sato", role: "contributor" });
    await expect(addUser(admin(), { name: "hana sato", role: "editor" }))
      .rejects.toMatchObject({ code: "conflict", hint: expect.stringContaining('run users set-role "Hana Sato" <role>.') });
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
    const { user } = await addUser(admin(), { name: "hana", role: "contributor" });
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

  it("addUser with a removed name restores it with the new role and restored: true; old keys stay revoked", async () => {
    const { user } = await addUser(admin(), { name: "hana", role: "contributor" });
    const old = await createKey(admin(), "hana");
    await removeUser(admin(), "hana");

    const back = await addUser(admin(), { name: "HANA", role: "editor" });
    expect(back).toEqual({ user: { ...user, role: "editor", removedAt: null }, restored: true });
    await expect(resolveCaller(env, `Bearer ${old.key}`)).rejects.toMatchObject({ code: "unauthorized" });
    const fresh = await createKey(admin(), "hana");
    expect(await resolveCaller(env, `Bearer ${fresh.key}`)).toEqual({ role: "editor", user: { id: user.id, name: "hana" } });
  });

  it("the owner cannot be demoted or removed", async () => {
    await seedUser("u_owner", "owner", "admin");
    for (const role of ["editor", "contributor", "reader"]) {
      await expect(updateUser(admin(), "owner", { role })).rejects.toMatchObject({ code: "conflict" });
    }
    await expect(removeUser(admin(), "u_owner")).rejects.toMatchObject({ code: "conflict" });
    // Renaming is fine, and so is "changing" its role to admin.
    expect(await updateUser(admin(), "owner", { name: "boss", role: "admin" })).toMatchObject({ id: "u_owner", name: "boss", role: "admin" });
    expect(await findUser(admin(), "u_owner")).toMatchObject({ role: "admin", removedAt: null });

    // Other admins are ordinary.
    await addUser(admin(), { name: "second", role: "admin" });
    expect(await updateUser(admin(), "second", { role: "reader" })).toMatchObject({ role: "reader" });
    expect((await removeUser(admin(), "second")).removedAt).not.toBeNull();
  });

  it("getMe returns id, name and role for every role; public gets unauthorized", () => {
    for (const role of USER_ROLES) {
      expect(getMe(userCtx(role, "u_x", "hana"))).toEqual({ id: "u_x", name: "hana", role });
    }
    expect(() => getMe(pub())).toThrow(expect.objectContaining({ code: "unauthorized" }));
  });

  it("people operations need a manager or admin", async () => {
    await seedUser("u_hana", "hana", "reader");
    const refused = { code: "forbidden", message: "This operation requires the manager or admin role", hint: "Ask a manager or admin to do this." };
    for (const role of ["editor", "contributor", "reader"] as const) {
      const ctx = userCtx(role, "u_x", "x");
      await expect(listUsers(ctx)).rejects.toMatchObject(refused);
      await expect(addUser(ctx, { name: "y", role: "reader" })).rejects.toMatchObject(refused);
      await expect(updateUser(ctx, "hana", { name: "z" })).rejects.toMatchObject(refused);
      await expect(removeUser(ctx, "hana")).rejects.toMatchObject(refused);
    }
    for (const run of [
      () => listUsers(pub()), () => addUser(pub(), { name: "y", role: "reader" }),
      () => updateUser(pub(), "hana", { name: "z" }), () => removeUser(pub(), "hana"),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: "unauthorized" });
    }
  });
});

describe("managers", () => {
  const mgr = () => userCtx("manager", "u_mia", "mia");
  const ADMIN_TARGET = {
    code: "forbidden", message: "A manager cannot change an admin", hint: "Only an admin can change an admin. Ask the site's administrator.",
  };
  const READER_TARGET = {
    code: "forbidden", message: "A manager cannot change a reader",
    hint: "A reader is a service account (such as a website's server) that the site's administrator sets up. Ask the site's administrator.",
  };
  const cannotGive = (role: string) => ({
    code: "forbidden", message: `A manager cannot give the ${role} role`,
    hint: "A manager can give the roles manager, editor and contributor. Ask the site's administrator for anything else.",
  });
  const row = (id: string) => env.DB.prepare("SELECT name, role, removed_at FROM users WHERE id = ?").bind(id).first();
  const activeKeys = async (userId: string) =>
    (await env.DB.prepare("SELECT id FROM keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY rowid").bind(userId).all<{ id: string }>())
      .results.map((r) => r.id);

  beforeEach(async () => {
    await seedUser("u_owner", "owner", "admin");
    await seedUser("u_mia", "mia", "manager");
  });

  it("a manager adds, renames, re-roles and removes managers, editors and contributors", async () => {
    const { user: ed } = await addUser(mgr(), { name: "ed", role: "editor" });
    const { user: m2 } = await addUser(mgr(), { name: "m2", role: "manager" });
    const { user: cc } = await addUser(mgr(), { name: "cc", role: "contributor" });
    expect([ed.role, m2.role, cc.role]).toEqual(["editor", "manager", "contributor"]);

    expect(await updateUser(mgr(), "ed", { role: "manager" })).toMatchObject({ id: ed.id, role: "manager" });
    expect(await updateUser(mgr(), "cc", { name: "cc2" })).toMatchObject({ id: cc.id, name: "cc2", role: "contributor" });

    const k = await createKey(mgr(), "m2");
    const removed = await removeUser(mgr(), "m2");
    expect(removed.removedAt).not.toBeNull();
    await expect(resolveCaller(env, `Bearer ${k.key}`)).rejects.toMatchObject({ code: "unauthorized" });
    expect(await activeKeys(m2.id)).toEqual([]);

    const { user: ed2 } = await addUser(mgr(), { name: "ed2", role: "editor" });
    await removeUser(mgr(), "ed2");
    expect(await addUser(mgr(), { name: "ed2", role: "contributor" })).toEqual({
      user: { ...ed2, role: "contributor", removedAt: null }, restored: true,
    });
  });

  it("a manager cannot give admin or reader", async () => {
    await addUser(mgr(), { name: "ed", role: "editor" });
    const before = await listUsers(admin());
    for (const role of ["admin", "reader"]) {
      await expect(addUser(mgr(), { name: "newbie", role })).rejects.toMatchObject(cannotGive(role));
      await expect(addUser(mgr(), { name: "ed", role })).rejects.toMatchObject(cannotGive(role));
      await expect(updateUser(mgr(), "ed", { role })).rejects.toMatchObject(cannotGive(role));
    }
    await expect(updateUser(mgr(), "mia", { role: "admin" })).rejects.toMatchObject(cannotGive("admin"));
    expect(await listUsers(admin())).toEqual(before);
    expect(await row((await findUser(admin(), "ed"))!.id)).toEqual({ name: "ed", role: "editor", removed_at: null });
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
      await expect(updateUser(mgr(), ref, { role: "editor" }), `${ref} role`).rejects.toMatchObject(refusal);
      await expect(removeUser(mgr(), ref), `${ref} remove`).rejects.toMatchObject(refusal);
      expect(await activeKeys(id)).toEqual([keys.get(id)]);
    }
    expect(await Promise.all(["u_owner", "u_adm", "u_web"].map(row))).toEqual(rowsBefore);
  });

  it("a manager cannot restore a removed admin or reader", async () => {
    await addUser(admin(), { name: "oldadm", role: "admin" });
    await addUser(admin(), { name: "oldweb", role: "reader" });
    await removeUser(admin(), "oldadm");
    await removeUser(admin(), "oldweb");
    await expect(addUser(mgr(), { name: "oldadm", role: "editor" })).rejects.toMatchObject(ADMIN_TARGET);
    await expect(addUser(mgr(), { name: "OLDWEB", role: "editor" })).rejects.toMatchObject(READER_TARGET);
    expect(await findUser(admin(), "oldadm")).toMatchObject({ role: "admin", removedAt: expect.any(String) });
    expect(await findUser(admin(), "oldweb")).toMatchObject({ role: "reader", removedAt: expect.any(String) });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM keys").first())).toEqual({ n: 0 });
  });

  it("a manager may act on themselves", async () => {
    expect(await updateUser(mgr(), "mia", { role: "editor" })).toMatchObject({ id: "u_mia", role: "editor" });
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
    await addUser(admin(), { name: "gone", role: "admin" });
    await removeUser(admin(), "gone");
    const listed = await listUsers(mgr());
    expect(listed).toEqual(await listUsers(admin()));
    expect(listed.map((u) => u.name).sort()).toEqual(["adm", "gone", "mia", "owner", "web"]);
  });

  it("a promotion between a manager's read and write changes nothing", async () => {
    const { user: ed } = await addUser(admin(), { name: "ed", role: "editor" });
    const k = await createKey(admin(), "ed");
    for (const run of [
      (ctx: ReturnType<typeof mgr>) => updateUser(ctx, "ed", { name: "x" }),
      (ctx: ReturnType<typeof mgr>) => removeUser(ctx, "ed"),
    ]) {
      await env.DB.prepare("UPDATE users SET role = 'editor' WHERE id = ?").bind(ed.id).run();
      const h = holdWrite(mgr(), /^\s*UPDATE users\b/i);
      const call = run(h.ctx);
      await h.reached;
      await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(ed.id).run();
      h.release();
      await expect(call).rejects.toMatchObject(ADMIN_TARGET);
      expect(await row(ed.id)).toEqual({ name: "ed", role: "admin", removed_at: null });
      expect(await activeKeys(ed.id)).toEqual([k.info.id]);
    }
  });

  it("an admin on a child key reaches like a manager, also when a promotion lands between read and write; on its root key an admin reaches everyone", async () => {
    const OUT_OF_REACH = {
      code: "forbidden", message: "A child key reaches only managers, editors and contributors",
      hint: "Use your own key, not an app's: an admin's own key reaches admins, readers and submitters too (femtocms users and femtocms keys in a terminal, the HTTP API, or MCP with the key in a header). An app connected through an MCP sign-in page holds a child key.",
    };
    const childAdmin = () => ({ ...admin(), key: childKey("k_app", "k_root") });
    const { user: ed } = await addUser(admin(), { name: "ed", role: "editor" });
    const k = await createKey(admin(), "ed");
    for (const run of [
      (ctx: ReturnType<typeof admin>) => updateUser(ctx, "ed", { name: "x" }),
      (ctx: ReturnType<typeof admin>) => removeUser(ctx, "ed"),
      (ctx: ReturnType<typeof admin>) => createKey(ctx, "ed", { replace: true, invitation: true }),
    ]) {
      await env.DB.prepare("UPDATE users SET role = 'editor' WHERE id = ?").bind(ed.id).run();
      const h = holdWrite(childAdmin(), /^\s*(UPDATE users|INSERT INTO keys)\b/i);
      const call = run(h.ctx);
      await h.reached;
      await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(ed.id).run();
      h.release();
      await expect(call).rejects.toMatchObject(OUT_OF_REACH);
      expect(await row(ed.id)).toEqual({ name: "ed", role: "admin", removed_at: null });
      expect(await activeKeys(ed.id)).toEqual([k.info.id]);
    }
    // The same admin on its root key, on any channel, still changes an admin.
    expect(await updateUser({ ...admin(), key: testKey("k_root", "cli") }, "ed", { name: "x" })).toMatchObject({ name: "x", role: "admin" });
  });

  it("a promotion and demotion around a manager's write is a conflict, not a success that wrote nothing", async () => {
    const { user: ed } = await addUser(admin(), { name: "ed", role: "editor" });
    const k = await createKey(admin(), "ed");
    const setRole = (role: string) => env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(role, ed.id).run();
    for (const run of [
      (ctx: ReturnType<typeof mgr>) => updateUser(ctx, "ed", { name: "x" }),
      (ctx: ReturnType<typeof mgr>) => removeUser(ctx, "ed"),
    ]) {
      // Promoted before the write (so it changes nothing), demoted back before the re-read.
      const before = holdWrite(mgr(), /^\s*UPDATE users\b/i);
      const after = holdWrite(before.ctx, /^\s*UPDATE users\b/i, { after: true });
      const call = run(after.ctx);
      await before.reached;
      await setRole("admin");
      before.release();
      await after.reached;
      await setRole("editor");
      after.release();
      await expect(call).rejects.toMatchObject({ code: "conflict", message: 'User "ed" changed while this ran', hint: "Try again." });
      expect(await row(ed.id)).toEqual({ name: "ed", role: "editor", removed_at: null });
      expect(await activeKeys(ed.id)).toEqual([k.info.id]);
    }
  });
});

describe("the submitter role and user scopes", () => {
  const mgr = () => userCtx("manager", "u_mia", "mia");
  const childAdmin = () => ({ ...admin(), key: childKey("k_app", "k_root") });
  const form = () => addUser(admin(), { name: "form", role: "submitter", collections: ["inquiries"] });
  const activeKeys = async (userId: string) =>
    (await env.DB.prepare("SELECT id FROM keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY rowid").bind(userId).all<{ id: string }>())
      .results.map((r) => r.id);
  const stored = (name: string) =>
    env.DB.prepare("SELECT role, collections FROM users WHERE name = ?").bind(name).first<{ role: string; collections: string | null }>();
  const logged = async (action: string) =>
    (await env.DB.prepare("SELECT label, detail FROM activity WHERE action = ? ORDER BY id").bind(action).all<{ label: string; detail: string }>())
      .results.map((r) => ({ label: r.label, detail: JSON.parse(r.detail) as unknown }));
  const needsKeysRevoked = {
    code: "conflict", hint: "Revoke its keys first (keys revoke), then change the role.",
  };

  beforeEach(async () => {
    await seedUser("u_owner", "owner", "admin");
    await seedUser("u_mia", "mia", "manager");
  });

  it("a scope is a non-empty list of up to 100 collection names, de-duplicated in order, or null", async () => {
    for (const bad of [[], "inquiries", ["Inquiries"], ["a b"], [""], [7], ["x".repeat(41)], [null], {}, Array.from({ length: 101 }, (_, i) => `c${i}`)]) {
      const err = await addUser(admin(), { name: "ed", role: "editor", collections: bad }).catch((e: unknown) => e);
      expect(err, JSON.stringify(bad)).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "collections" })] });
    }
    expect((await listUsers(admin())).map((u) => u.name).sort()).toEqual(["mia", "owner"]);
    const { user } = await addUser(admin(), { name: "ed", role: "editor", collections: ["news", "events", "news"] });
    expect(user.collections).toEqual(["news", "events"]);
    expect((await addUser(admin(), { name: "hundred", role: "reader", collections: Array.from({ length: 100 }, (_, i) => `c${i}`) })).user.collections).toHaveLength(100);
    expect((await addUser(admin(), { name: "free", role: "contributor" })).user.collections).toBeNull();
    expect((await addUser(admin(), { name: "free2", role: "contributor", collections: null })).user.collections).toBeNull();
    expect(await stored("ed")).toEqual({ role: "editor", collections: '["news","events"]' });
    expect((await findUser(admin(), "ed"))!.collections).toEqual(["news", "events"]);
    expect((await listUsers(admin())).find((u) => u.name === "free")!.collections).toBeNull();
  });

  it("a submitter needs a non-empty scope", async () => {
    for (const collections of [undefined, null, []]) {
      await expect(addUser(admin(), { name: "form", role: "submitter", collections })).rejects.toMatchObject({
        code: "validation_failed", issues: [expect.objectContaining({ path: "collections" })],
      });
    }
    expect(await findUser(admin(), "form")).toBeNull();
    expect((await form()).user).toMatchObject({ role: "submitter", collections: ["inquiries"] });
  });

  it("a manager or admin cannot have a scope", async () => {
    for (const role of ["manager", "admin"]) {
      await expect(addUser(admin(), { name: "boss", role, collections: ["news"] })).rejects.toMatchObject({
        code: "validation_failed", issues: [expect.objectContaining({ path: "collections" })],
        hint: "managers and admins work on the whole site; give collections: null with the role",
      });
      expect((await addUser(admin(), { name: `${role}-ok`, role, collections: null })).user.collections).toBeNull();
    }
    expect(await findUser(admin(), "boss")).toBeNull();
  });

  it("changing a user with active keys to or from submitter is refused", async () => {
    await form();
    await addUser(admin(), { name: "ed", role: "editor" });
    const formKey = await createKey(admin(), "form");
    const edKey = await createKey(admin(), "ed");
    await expect(updateUser(admin(), "form", { role: "contributor" })).rejects.toMatchObject(needsKeysRevoked);
    await expect(updateUser(admin(), "ed", { role: "submitter", collections: ["inquiries"] })).rejects.toMatchObject(needsKeysRevoked);
    expect(await stored("form")).toEqual({ role: "submitter", collections: '["inquiries"]' });
    expect(await stored("ed")).toEqual({ role: "editor", collections: null });
    // Any other change is not affected: a role between the other five, a rename, a scope change on the submitter.
    expect(await updateUser(admin(), "ed", { role: "contributor" })).toMatchObject({ role: "contributor" });
    expect(await updateUser(admin(), "form", { name: "form2", collections: ["inquiries", "orders"] })).toMatchObject({ role: "submitter", collections: ["inquiries", "orders"] });

    await revokeKey(admin(), formKey.info.id);
    await revokeKey(admin(), edKey.info.id);
    expect(await updateUser(admin(), "form2", { role: "contributor" })).toMatchObject({ role: "contributor", collections: ["inquiries", "orders"] });
    expect(await updateUser(admin(), "ed", { role: "submitter", collections: ["inquiries"] })).toMatchObject({ role: "submitter", collections: ["inquiries"] });
    expect(await activeKeys("u_owner")).toEqual([]);
  });

  it("a role change is refused when a key is created between the check and the write", async () => {
    await addUser(admin(), { name: "ed", role: "editor" });
    const h = holdWrite(admin(), /^\s*UPDATE users\b/i);
    const call = updateUser(h.ctx, "ed", { role: "submitter", collections: ["inquiries"] });
    await h.reached;
    const k = await createKey(admin(), "ed");
    h.release();
    await expect(call).rejects.toMatchObject(needsKeysRevoked);
    expect(await stored("ed")).toEqual({ role: "editor", collections: null });
    expect(await activeKeys((await findUser(admin(), "ed"))!.id)).toEqual([k.info.id]);
  });

  it("a key created while the role moves to submitter never lacks the submitter's limits", async () => {
    await addUser(admin(), { name: "ed", role: "editor" });
    const h = holdWrite(admin(), /^\s*INSERT INTO keys\b/i);
    const call = createKey(h.ctx, "ed");
    await h.reached;
    // The user is an editor as createKey read it, and a submitter by the time the key would be inserted.
    expect(await updateUser(admin(), "ed", { role: "submitter", collections: ["inquiries"] })).toMatchObject({ role: "submitter" });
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
    await updateUser(admin(), "form", { role: "editor" });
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
    await updateUser(admin(), "form", { role: "editor", collections: ["inquiries"] });
    h.release();
    await expect(call).rejects.toMatchObject({ code: "conflict", hint: "Try again." });
    expect(await activeKeys((await findUser(admin(), "form"))!.id)).toEqual([]);
  });

  it("restoring a removed user: a scope given replaces the stored one", async () => {
    await addUser(admin(), { name: "ed", role: "editor", collections: ["news"] });
    await removeUser(admin(), "ed");
    const back = await addUser(admin(), { name: "ED", role: "contributor", collections: ["events"] });
    expect(back).toMatchObject({ restored: true, user: { role: "contributor", collections: ["events"] } });
    expect(await stored("ed")).toEqual({ role: "contributor", collections: '["events"]' });
    await removeUser(admin(), "ed");
    expect((await addUser(admin(), { name: "ed", role: "editor", collections: null })).user.collections).toBeNull();
    expect(await stored("ed")).toEqual({ role: "editor", collections: null });
  });

  it("restoring with no scope given keeps the stored one when the role allows it, and clears it for a manager or admin", async () => {
    await addUser(admin(), { name: "ed", role: "editor", collections: ["news"] });
    await removeUser(admin(), "ed");
    expect((await addUser(admin(), { name: "ed", role: "reader" })).user.collections).toEqual(["news"]);
    await removeUser(admin(), "ed");
    expect((await addUser(admin(), { name: "ed", role: "manager" })).user.collections).toBeNull();
    expect(await stored("ed")).toEqual({ role: "manager", collections: null });
    // A submitter with a stored scope restores as one without giving it again.
    await form();
    await removeUser(admin(), "form");
    expect((await addUser(admin(), { name: "form", role: "submitter" })).user).toMatchObject({ role: "submitter", collections: ["inquiries"] });
  });

  it("restoring as a submitter with no scope stored and none given is refused", async () => {
    await addUser(admin(), { name: "ed", role: "editor" });
    await removeUser(admin(), "ed");
    await expect(addUser(admin(), { name: "ed", role: "submitter" })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "collections" })],
    });
    await expect(addUser(admin(), { name: "ed", role: "submitter", collections: null })).rejects.toMatchObject({ code: "validation_failed" });
    expect(await findUser(admin(), "ed")).toMatchObject({ role: "editor", removedAt: expect.any(String) });
    expect((await addUser(admin(), { name: "ed", role: "submitter", collections: ["inquiries"] })).user).toMatchObject({ role: "submitter", collections: ["inquiries"] });
    // A manager or admin cannot be restored with a scope either.
    await addUser(admin(), { name: "boss", role: "admin" });
    await removeUser(admin(), "boss");
    await expect(addUser(admin(), { name: "boss", role: "admin", collections: ["news"] })).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("updateUser sets, changes and clears a scope; the role and the scope must fit", async () => {
    await addUser(admin(), { name: "ed", role: "editor" });
    expect(await updateUser(admin(), "ed", { collections: ["news"] })).toMatchObject({ role: "editor", collections: ["news"] });
    expect(await updateUser(admin(), "ed", { name: "ed2" })).toMatchObject({ name: "ed2", collections: ["news"] });
    expect(await updateUser(admin(), "ed2", { collections: ["news", "events"] })).toMatchObject({ collections: ["news", "events"] });
    await expect(updateUser(admin(), "ed2", { collections: [] })).rejects.toMatchObject({ code: "validation_failed" });
    // To a manager (or admin) the scope has to go with the role.
    await expect(updateUser(admin(), "ed2", { role: "manager" })).rejects.toMatchObject({
      code: "validation_failed", hint: "managers and admins work on the whole site; give collections: null with the role",
    });
    await expect(updateUser(admin(), "ed2", { collections: ["news"], role: "admin" })).rejects.toMatchObject({ code: "validation_failed" });
    expect(await updateUser(admin(), "ed2", { role: "manager", collections: null })).toMatchObject({ role: "manager", collections: null });
    expect(await stored("ed2")).toEqual({ role: "manager", collections: null });
    await expect(updateUser(admin(), "ed2", { collections: ["news"] })).rejects.toMatchObject({ code: "validation_failed" });
    // To a submitter the scope has to be there.
    await expect(updateUser(admin(), "ed2", { role: "submitter" })).rejects.toMatchObject({ code: "validation_failed" });
    await form();
    await expect(updateUser(admin(), "form", { collections: null })).rejects.toMatchObject({ code: "validation_failed" });
    expect(await updateUser(admin(), "form", { role: "reader", collections: null })).toMatchObject({ role: "reader", collections: null });
    await expect(updateUser(admin(), "form", {})).rejects.toMatchObject({ code: "bad_request" });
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
    await expect(updateUser(mgr(), "form", { role: "editor" })).rejects.toMatchObject(cannotChange);
    await expect(removeUser(mgr(), "form")).rejects.toMatchObject(cannotChange);
    await expect(createKey(mgr(), "form")).rejects.toMatchObject(cannotChange);
    await expect(addUser(mgr(), { name: "newform", role: "submitter", collections: ["inquiries"] })).rejects.toMatchObject({
      code: "forbidden", message: "A manager cannot give the submitter role",
    });
    await addUser(admin(), { name: "ed", role: "editor" });
    await expect(updateUser(mgr(), "ed", { role: "submitter", collections: ["inquiries"] })).rejects.toMatchObject({
      code: "forbidden", message: "A manager cannot give the submitter role",
    });
    await removeUser(admin(), "form");
    await expect(addUser(mgr(), { name: "form", role: "editor" })).rejects.toMatchObject(cannotChange);
    // An admin on a child key reaches what a manager does, so not a submitter either.
    await addUser(admin(), { name: "form", role: "submitter" });
    await expect(addUser(childAdmin(), { name: "newform", role: "submitter", collections: ["inquiries"] })).rejects.toMatchObject({ code: "forbidden" });
    await expect(updateUser(childAdmin(), "ed", { role: "submitter", collections: ["inquiries"] })).rejects.toMatchObject({ code: "forbidden" });
    await expect(updateUser(childAdmin(), "form", { name: "x" })).rejects.toMatchObject({ code: "forbidden" });
    expect(await stored("form")).toEqual(before);
  });

  it("a manager scopes the editors and contributors it reaches", async () => {
    expect((await addUser(mgr(), { name: "ed", role: "editor", collections: ["news"] })).user.collections).toEqual(["news"]);
    expect(await updateUser(mgr(), "ed", { collections: ["events"] })).toMatchObject({ collections: ["events"] });
    expect(await updateUser(mgr(), "ed", { collections: null })).toMatchObject({ collections: null });
  });

  it("the activity rows of user.add and user.update carry the scope", async () => {
    await addUser(admin(), { name: "ed", role: "editor", collections: ["news"] });
    await addUser(admin(), { name: "plain", role: "editor" });
    await removeUser(admin(), "ed");
    await addUser(admin(), { name: "ed", role: "reader", collections: ["events"] });
    await updateUser(admin(), "ed", { collections: ["events", "news"] });
    await updateUser(admin(), "ed", { collections: null, role: "contributor" });
    await updateUser(admin(), "ed", { name: "ed2" });
    expect(await logged("user.add")).toEqual([
      { label: "ed", detail: { role: "editor", collections: ["news"] } },
      { label: "plain", detail: { role: "editor" } },
      { label: "ed", detail: { role: "reader", restored: true, collections: ["events"] } },
    ]);
    expect(await logged("user.update")).toEqual([
      { label: "ed", detail: { collections: { from: ["events"], to: ["events", "news"] } } },
      { label: "ed", detail: { role: { from: "reader", to: "contributor" }, collections: { from: ["events", "news"], to: null } } },
      { label: "ed2", detail: { name: { from: "ed", to: "ed2" } } },
    ]);
  });
});
