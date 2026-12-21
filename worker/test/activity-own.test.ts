import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { listActivity, logRows, type ActivityItem } from "../src/core/activity";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx, type CallerKey, type Ctx } from "../src/core/context";
import { createEntry, publishEntry } from "../src/core/entries";
import { createKey, createChildKey, rotateKey } from "../src/core/keys";
import { assertKeyPlace } from "../src/core/key-auth";
import { hashKey } from "../src/core/key-format";
import { redeemInvitation } from "../src/core/invitations";
import { uploadMedia } from "../src/core/media";
import type { RoleTable } from "../src/core/roles";
import { emptyTrash, trashEntry } from "../src/core/trash";
import { addUser, updateUser } from "../src/core/users";
import { PDF, PDF2 } from "./fixtures/private";
import { childKey, ORIGIN, seedUser, testKey, userCtx } from "./fixtures/users";

// 0.37.0: every caller with a key but a submitter reads the log rows about itself (its keys' key.* rows and the user.* rows
// about it), and a contributor reads a row of a collection where it is a contributor only when it can read the row's target.

const OWNER_KEY = testKey("k_owner", "cli");
const admin = (): Ctx => ({ ...createCtx(env, ORIGIN, "admin", { id: "u_owner", name: "owner" }), key: OWNER_KEY });
const visitor = () => ({ ...createCtx(env, ORIGIN, "public"), from: { ip: "198.51.100.7", host: "cms.test" } });
/** The context of `id`'s real key `keyId` (its secret `key`, for a rotation). */
const withKey = async (ctx: Ctx, keyId: string, key: string, rootId = keyId): Promise<Ctx> =>
  ({ ...ctx, key: { id: keyId, connection: "cli", rootId, limits: null, where: null, expiresAt: null, hash: await hashKey(key) } satisfies CallerKey });
const shown = (items: ActivityItem[]) => items.map((i) => [i.action, i.targetId, i.keyId, i.connection]);
const actions = async (ctx: Ctx) => (await listActivity(ctx, {})).items.map((i) => `${i.action} ${i.targetId}`);

beforeEach(async () => {
  await seedUser("u_owner", "owner", "admin");
  await seedUser("u_mia", "mia", "manager");
});

describe("own rows", () => {
  it("a reader reads its own key.redeem, key.rotate and user.update rows (200) and nothing else", async () => {
    await seedUser("u_rita", "rita", { "*": "contributor" });
    await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
    await createEntry(admin(), "news", { data: { title: "a" }, status: "published" });
    await createKey(admin(), "u_mia");
    await addUser(admin(), { name: "kim", roles: { news: "editor" } });
    const { invitation, info } = await createKey(admin(), "u_rita", { invitation: true });
    const { key } = await redeemInvitation(visitor(), invitation);
    await updateUser(admin(), "rita", { roles: { "*": "reader" } });
    const rita = await withKey(userCtx({ "*": "reader" }, "u_rita", "rita"), info.id, key);
    expect(rita.role).toBe("reader");
    await rotateKey(rita, {});

    const items = (await listActivity(rita, {})).items;
    expect(shown(items)).toEqual([
      ["key.rotate", info.id, info.id, "cli"],
      ["user.update", "u_rita", null, null], // the admin's key is not hers
      ["key.redeem", info.id, info.id, expect.any(String)],
      ["key.create", info.id, null, null],
    ]);
    // The rows themselves name the admin's key.
    expect((await env.DB.prepare("SELECT key_id FROM activity WHERE action = 'user.update'").first())).toEqual({ key_id: "k_owner" });
    // Filters apply to them; nothing else is found by any filter.
    expect(shown((await listActivity(rita, { action: "user." })).items)).toEqual([["user.update", "u_rita", null, null]]);
    expect(shown((await listActivity(rita, { target: info.id, limit: 1 })).items)).toEqual([["key.rotate", info.id, info.id, "cli"]]);
    expect((await listActivity(rita, { action: "entry." })).items).toEqual([]);
    expect((await listActivity(rita, { action: "collection." })).items).toEqual([]);
    expect((await listActivity(rita, { collection: "news" })).items).toEqual([]);
    const news = (await env.DB.prepare("SELECT target_id FROM activity WHERE action = 'entry.create'").first<{ target_id: string }>())!;
    expect((await listActivity(rita, { target: news.target_id })).items).toEqual([]);
  });

  it("a submitter is 403; no key is 401", async () => {
    await expect(listActivity(createCtx(env, ORIGIN, "public"), {})).rejects.toMatchObject({ code: "unauthorized", message: "Authentication required" });
    await expect(listActivity(userCtx("submitter", "u_sub", "sub", ["news"]), {})).rejects.toMatchObject({
      code: "forbidden", message: "This operation requires the contributor, editor, manager or admin role",
      hint: "A submitter key can only create drafts in its collections (POST /api/<collection>).",
    });
  });

  it("a delegate reads its child key's key.refuse with keyId", async () => {
    await seedUser("u_dee", "dee", { news: "editor" }, { canInvite: true });
    const { key, info: root } = await createKey(admin(), "u_dee");
    const dee = await withKey(userCtx({ news: "editor" }, "u_dee", "dee", null, { canInvite: true }), root.id, key);
    const { info: child } = await createChildKey(dee, { label: "app", where: { ip: ["203.0.113.0/24"] } });
    const pending: Promise<unknown>[] = [];
    expect(() => assertKeyPlace(env.DB, { keyId: child.id, where: null, ownWhere: { ip: ["203.0.113.0/24"] }, refusedAt: null },
      { ip: "198.51.100.7", host: "cms.test" }, (p) => pending.push(p))).toThrow(expect.objectContaining({ code: "key_where" }));
    await Promise.all(pending);
    // A key of someone else (out of a delegate's invitees) stays out.
    await createKey(admin(), "u_mia");

    expect(shown((await listActivity(dee, {})).items)).toEqual([
      ["key.refuse", child.id, child.id, "app"],
      ["key.create", child.id, root.id, "cli"], // made with her own root key
      ["key.create", root.id, null, null], // made by the admin
    ]);
  });

  it("an admin's app key reads rows about the admin's own keys", async () => {
    const { key, info: root } = await createKey(admin(), "u_owner");
    const second = (await createKey(await withKey(admin(), root.id, key), "u_owner")).info;
    const { info: mias } = await createKey(admin(), "u_mia");
    const app: Ctx = { ...admin(), key: childKey("k_app", root.id) };
    expect(shown((await listActivity(app, { action: "key." })).items)).toEqual([
      ["key.create", mias.id, null, null],
      ["key.create", second.id, root.id, "cli"],
      ["key.create", root.id, null, null], // by the fake key k_owner: not one of the admin's keys
    ]);
    // A manager still sees no row about the admin's keys.
    expect(shown((await listActivity(userCtx("manager", "u_mia", "mia"), { action: "key." })).items)).toEqual([
      ["key.create", mias.id, null, null],
    ]);
  });

  it("a manager reads own key rows of its own keys beyond its reach rule", async () => {
    const { info: own } = await createKey(admin(), "u_mia");
    await createKey(admin(), "u_owner");
    const mia = userCtx("manager", "u_mia", "mia");
    // Her own keys were in her reach already: unchanged. The admin's keys stay hidden.
    expect(shown((await listActivity(mia, { action: "key." })).items)).toEqual([["key.create", own.id, null, null]]);
  });
});

describe("a contributor's rows follow their target", () => {
  const c1 = () => userCtx({ inbox: "contributor" }, "u_c1", "c1");
  const c2 = () => userCtx({ inbox: "contributor" }, "u_c2", "c2");

  it("a contributor sees rows of its own drafts and published entries, not another's draft or its file", async () => {
    await createCollection(admin(), { name: "inbox", public: false, fields: [{ name: "title", type: "text" }, { name: "file", type: "file" }] });
    const fA = (await uploadMedia(c2(), { bytes: PDF, filename: "a.pdf" }, { private: "inbox" })).id;
    const fB = (await uploadMedia(c2(), { bytes: PDF2, filename: "b.pdf" }, { private: "inbox" })).id;
    const eA = (await createEntry(c2(), "inbox", { data: { title: "a", file: fA } })).id;
    const eB = (await createEntry(c2(), "inbox", { data: { title: "b", file: fB } })).id;

    expect(await actions(c1())).toEqual([expect.stringMatching(/^collection\.create /)]);
    expect(await actions(c2())).toEqual([
      `entry.create ${eB}`, `entry.create ${eA}`, `media.upload ${fB}`, `media.upload ${fA}`, expect.stringMatching(/^collection\.create /),
    ]);

    await publishEntry(admin(), "inbox", eA);
    await updateCollection(admin(), "inbox", { label: "Inbox", fields: [{ name: "title", type: "text" }, { name: "file", type: "file" }] });
    const seenByC1 = [
      expect.stringMatching(/^collection\.update /), `entry.publish ${eA}`, `entry.create ${eA}`, `media.upload ${fA}`,
      expect.stringMatching(/^collection\.create /),
    ];
    expect(await actions(c1())).toEqual(seenByC1);

    // An entry deleted for good: its rows show only to the user who wrote them.
    const eC = (await createEntry(c1(), "inbox", { data: { title: "c" } })).id;
    await publishEntry(admin(), "inbox", eC);
    expect(await actions(c2())).toContain(`entry.create ${eC}`);
    await trashEntry(admin(), "inbox", eC);
    await emptyTrash(admin());
    expect(await actions(c1())).toEqual([`entry.create ${eC}`, ...seenByC1]);
    expect(await actions(c2())).not.toContain(`entry.create ${eC}`);
    expect((await actions(c2())).filter((a) => a.includes(eC))).toEqual([]);

    // The same rule by a target filter (the walk) and with "*" (the walk too).
    expect(await listActivity(c1(), { target: eB })).toMatchObject({ items: [] });
    expect(await listActivity(c1(), { target: fB })).toMatchObject({ items: [] });
    expect((await listActivity(c1(), { target: eA })).items.map((i) => i.action)).toEqual(["entry.publish", "entry.create"]);
    const star = userCtx({ "*": "contributor" }, "u_c1", "c1");
    expect(await actions(star)).toEqual([`entry.create ${eC}`, ...seenByC1]);
    // An editor of the collection reads every row.
    expect(await actions(userCtx({ inbox: "editor" }, "u_ed", "ed"))).toContain(`media.upload ${fB}`);
  });
});

describe("mixed tables", () => {
  /** `news` (public) and `inbox` (private), each with a draft by someone else (c2) and a published entry. */
  const site = async () => {
    await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }] });
    await createCollection(admin(), { name: "inbox", public: false, fields: [{ name: "title", type: "text" }] });
    const c2 = userCtx({ "*": "contributor" }, "u_c2", "c2");
    return {
      newsDraft: (await createEntry(c2, "news", { data: { title: "n draft" } })).id,
      newsPub: (await createEntry(admin(), "news", { data: { title: "n pub" }, status: "published" })).id,
      inboxDraft: (await createEntry(c2, "inbox", { data: { title: "i draft" } })).id,
      inboxPub: (await createEntry(admin(), "inbox", { data: { title: "i pub" }, status: "published" })).id,
    };
  };

  it("an editor of news and a contributor of inbox (branches; \"*\" contributor and news editor: the walk) see every news row and not another's inbox draft", async () => {
    const e = await site();
    for (const table of [{ news: "editor", inbox: "contributor" }, { "*": "contributor", news: "editor" }] as RoleTable[]) {
      const seen = await actions(userCtx(table, "u_c1", "c1"));
      expect(seen, JSON.stringify(table)).toEqual(expect.arrayContaining([
        `entry.create ${e.newsDraft}`, `entry.create ${e.newsPub}`, `entry.create ${e.inboxPub}`,
      ]));
      expect(seen, JSON.stringify(table)).not.toContain(`entry.create ${e.inboxDraft}`);
      // A target filter (the walk with a list) says the same.
      expect((await listActivity(userCtx(table, "u_c1", "c1"), { target: e.newsDraft })).items).toHaveLength(1);
      expect((await listActivity(userCtx(table, "u_c1", "c1"), { target: e.inboxDraft })).items).toEqual([]);
    }
  });
});

describe("the statement", () => {
  /** The page statement listActivity runs as `ctx`, and its bound values. */
  async function pageOf(ctx: Ctx): Promise<{ sql: string; binds: unknown[] }> {
    let page: { sql: string; binds: unknown[] } | undefined;
    const db = new Proxy(ctx.db, {
      get(t, p) {
        if (p === "prepare") {
          return (sql: string) => {
            const stmt = t.prepare(sql);
            if (!sql.includes("FROM activity a")) return stmt;
            return { bind: (...binds: unknown[]) => ((page = { sql, binds }), stmt.bind(...binds)) };
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    await listActivity({ ...ctx, db }, { since: "2026-01-01", action: "entry." });
    return page!;
  }

  it("stays under D1's 100,000 bytes and 100 bound values for 100 contributor collections, or 50 and 50 editor ones, with delegate and own branches", async () => {
    const names = Array.from({ length: 100 }, (_, i) => `n${String(i).padStart(3, "0")}`);
    const tables: RoleTable[] = [
      Object.fromEntries(names.map((n) => [n, "contributor"])),
      Object.fromEntries(names.map((n, i) => [n, i % 2 ? "editor" : "contributor"])),
    ];
    for (const table of tables) {
      const { sql, binds } = await pageOf(userCtx(table, "u_dee", "dee", null, { canInvite: true }));
      expect(new TextEncoder().encode(sql).length).toBeLessThan(100_000);
      expect(binds.length).toBeLessThanOrEqual(100);
      expect(sql).toContain("invited_by");
    }
  });
});

describe("the branches", () => {
  it("the branches stay within the compound limit", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `c${String(i).padStart(2, "0")}`);
    const table: RoleTable = Object.fromEntries(names.map((n) => [n, "contributor"]));
    await seedUser("u_dee", "dee", table, { canInvite: true });
    const { info } = await createKey(admin(), "u_dee");
    const { user: hana } = await addUser(userCtx(table, "u_dee", "dee", null, { canInvite: true }), { name: "hana", roles: { c00: "contributor" } });
    const by = admin();
    for (const n of names) await by.db.batch(logRows(by, [{ action: "collection.update", targetType: "collection", targetId: `c_${n}`, collection: n }]));
    const dee = userCtx(table, "u_dee", "dee", null, { canInvite: true });
    const items = (await listActivity(dee, { since: "2000-01-01" })).items;
    expect(items).toHaveLength(14);
    expect(items.map((i) => i.targetId)).toEqual(expect.arrayContaining([info.id, hana.id, ...names.map((n) => `c_${n}`)]));
  });
});
