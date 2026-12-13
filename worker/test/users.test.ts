import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx } from "../src/core/context";
import { createKey, resolveCaller } from "../src/core/keys";
import { USER_ROLES } from "../src/core/roles";
import { cliArg } from "../src/core/key-format";
import { addUser, findUser, getMe, listUsers, removeUser, updateUser, userNames } from "../src/core/users";
import { ORIGIN, seedUser, userCtx } from "./fixtures/users";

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

  it("listUsers, addUser, updateUser and removeUser are admin only", async () => {
    await seedUser("u_hana", "hana", "reader");
    for (const role of ["editor", "contributor", "reader"] as const) {
      const ctx = userCtx(role, "u_x", "x");
      await expect(listUsers(ctx)).rejects.toMatchObject({ code: "forbidden", hint: "Ask an admin to do this." });
      await expect(addUser(ctx, { name: "y", role: "reader" })).rejects.toMatchObject({ code: "forbidden" });
      await expect(updateUser(ctx, "hana", { name: "z" })).rejects.toMatchObject({ code: "forbidden" });
      await expect(removeUser(ctx, "hana")).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(listUsers(pub())).rejects.toMatchObject({ code: "unauthorized" });
  });
});
