import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { listActivity } from "../src/core/activity";
import { batchReads, saveEntries } from "../src/core/batch";
import { createCollection, updateCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry, publishEntry, restoreRevision, updateEntry } from "../src/core/entries";
import { FemtoError } from "../src/core/errors";
import { inviteUser } from "../src/core/invitations";
import { createKey, issueChildKey } from "../src/core/keys";
import { checkMessage, MESSAGE_MAX } from "../src/core/message";
import { getRevision, listRevisions } from "../src/core/revisions";
import { seedUser, testKey, userCtx } from "./fixtures/users";

const withMessage = (ctx: Ctx, message: string | null | undefined): Ctx => ({ ...ctx, message });
const admin = () => ({ ...userCtx("admin", "u_owner", "owner"), key: testKey("k_owner", "cli") });

const EMPTY = { message: "message is empty", hint: "Say why in one line (up to 500 characters), or leave message out." };
const ONE_LINE = {
  message: "message must be one line without control characters",
  hint: "Put the reason on one line; a longer account belongs in an entry.",
};
const tooLong = (n: number) => ({
  message: `message is too long (${n} characters; at most 500)`,
  hint: "Say why in one line of up to 500 characters; a longer account belongs in an entry.",
});

function refusal(value: string): FemtoError {
  try {
    checkMessage(value);
  } catch (e) {
    if (e instanceof FemtoError) return e;
    throw e;
  }
  throw new Error(`checkMessage accepted ${JSON.stringify(value)}`);
}

describe("checkMessage", () => {
  it("returns the trimmed text", () => {
    expect(MESSAGE_MAX).toBe(500);
    expect(checkMessage("fix typo")).toBe("fix typo");
    expect(checkMessage("  fix typo \t ")).toBe("fix typo");
    expect(checkMessage("価格を修正")).toBe("価格を修正");
    expect(checkMessage("a".repeat(500))).toBe("a".repeat(500));
    expect(checkMessage("あ".repeat(500))).toBe("あ".repeat(500)); // counted in characters (.length)
    expect(checkMessage(` ${"a".repeat(500)} `)).toBe("a".repeat(500)); // the limit applies after trimming
  });

  it("refuses an empty message, after trimming", () => {
    for (const value of ["", "   ", "\t 　"]) {
      expect(refusal(value)).toMatchObject({ code: "bad_request", status: 400, ...EMPTY });
    }
  });

  it("refuses more than 500 characters and never cuts", () => {
    expect(refusal("a".repeat(501))).toMatchObject({ code: "bad_request", ...tooLong(501) });
    expect(refusal("あ".repeat(501))).toMatchObject({ code: "bad_request", ...tooLong(501) });
    expect(refusal(`${"a".repeat(600)}\n`)).toMatchObject(tooLong(600)); // trimmed first, length is checked before control characters
  });

  it("refuses control characters, newlines and line separators", () => {
    for (const value of ["a\nb", "a\r\nb", "a\tb", "a\u0000b", "a\u001bb", "a\u007fb", "a\u0085b", "a\u009fb", "a b", "a b"]) {
      expect(refusal(value), JSON.stringify(value)).toMatchObject({ code: "bad_request", ...ONE_LINE });
    }
    expect(refusal("")).toMatchObject(EMPTY); // checks run in order: empty first
  });
});

describe("message on log rows and revisions", () => {
  beforeEach(async () => {
    await seedUser("u_owner", "owner", "admin");
    await seedUser("u_mia", "mia", "manager");
    await createCollection(admin(), { name: "news", fields: [{ name: "title", type: "text" }, { name: "body", type: "text" }] });
    await env.DB.exec("DELETE FROM activity");
  });
  const messages = async () =>
    (await env.DB.prepare("SELECT action, message FROM activity ORDER BY id").all<{ action: string; message: string | null }>()).results;

  it("a write's log row carries the message; none given is NULL", async () => {
    await createEntry(withMessage(admin(), "first draft"), "news", { data: { title: "a" } });
    await createEntry(admin(), "news", { data: { title: "b" } });
    await createEntry(withMessage(admin(), null), "news", { data: { title: "c" } });
    expect(await messages()).toEqual([
      { action: "entry.create", message: "first draft" },
      { action: "entry.create", message: null },
      { action: "entry.create", message: null },
    ]);
  });

  it("every row of one batch shares the message", async () => {
    const ctx = withMessage(admin(), "import prices");
    const items = [{ slug: "a", create: true, data: { title: "A" } }, { slug: "b", create: true, data: { title: "B" } }];
    const reads = await ctx.db.batch(batchReads(ctx.db, "news", items));
    await saveEntries(ctx, "news", items, reads);
    expect(await messages()).toEqual([
      { action: "entry.create", message: "import prices" },
      { action: "entry.create", message: "import prices" },
    ]);
  });

  it("invite_user's user and key rows share the message", async () => {
    await inviteUser(withMessage({ ...userCtx("manager", "u_mia", "mia"), key: testKey("k_mia", "cli") }, "new hire"), { user: "Tanaka" });
    const rows = await messages();
    expect(rows.map((r) => r.action)).toEqual(["user.add", "key.create"]);
    expect(rows.every((r) => r.message === "new hire")).toBe(true);
  });

  it("an OAuth key.connect row has no message, even for a ctx that carries one", async () => {
    await seedUser("u_ed", "ed", "editor");
    const { info } = await createKey(admin(), "ed");
    await env.DB.exec("DELETE FROM activity");
    await issueChildKey(withMessage(admin(), "should not land"), { parentKeyId: info.id, clientId: "c", label: "App" });
    expect(await messages()).toEqual([{ action: "key.connect", message: null }]);
  });

  it("a revision carries the message of the save that replaced that version", async () => {
    const e = await createEntry(withMessage(admin(), "created"), "news", { data: { title: "v1" }, slug: "a" });
    await updateEntry(withMessage(admin(), "fix title"), "news", e.id, { data: { title: "v2" } });
    await updateEntry(admin(), "news", e.id, { data: { title: "v3" } });
    const revisions = (await env.DB.prepare("SELECT data, message FROM entry_revisions WHERE entry_id = ? ORDER BY rowid").bind(e.id)
      .all<{ data: string; message: string | null }>()).results;
    expect(revisions).toEqual([
      { data: '{"title":"v1"}', message: "fix title" },
      { data: '{"title":"v2"}', message: null },
    ]);
    const list = await listRevisions(admin(), "news", e.id);
    expect(list.map((r) => [r.title, r.message])).toEqual([["v2", null], ["v1", "fix title"]]);
    expect(await getRevision(admin(), "news", e.id, list[1]!.id)).toMatchObject({ title: "v1", message: "fix title" });
  });

  it("a publish and a restore store their own message on the revision they make", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "v1" }, slug: "a" });
    await publishEntry(withMessage(admin(), "go live"), "news", e.id);
    await updateEntry(admin(), "news", e.id, { data: { title: "v2" } });
    const [first] = await listRevisions(admin(), "news", e.id);
    await restoreRevision(withMessage(admin(), "back to the old one"), "news", e.id, first!.id);
    const list = await listRevisions(admin(), "news", e.id);
    expect(list.map((r) => r.message)).toEqual(["back to the old one", null, "go live"]);
    expect((await messages()).filter((r) => r.message).map((r) => [r.action, r.message]))
      .toEqual([["entry.publish", "go live"], ["entry.restore_revision", "back to the old one"]]);
  });

  it("a field removal's revisions carry the collection update's message, and so does its log row", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "t", body: "b" } });
    await env.DB.exec("DELETE FROM activity");
    await updateCollection(withMessage(admin(), "drop body"), "news", { fields: [{ name: "title", type: "text" }], allowRemove: ["body"] });
    expect((await env.DB.prepare("SELECT message FROM entry_revisions WHERE entry_id = ?").bind(e.id).all()).results).toEqual([{ message: "drop body" }]);
    expect(await messages()).toEqual([{ action: "collection.update", message: "drop body" }]);
  });

  it("a save that changes nothing stores nothing, message or not", async () => {
    const e = await createEntry(admin(), "news", { data: { title: "same" } });
    await env.DB.exec("DELETE FROM activity");
    await updateEntry(withMessage(admin(), "no change"), "news", e.id, { data: { title: "same" } });
    expect(await messages()).toEqual([]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_revisions").first<{ n: number }>())!.n).toBe(0);
  });

  it("listActivity shows the message, null when none", async () => {
    await createEntry(withMessage(admin(), "with why"), "news", { data: { title: "a" } });
    await createEntry(admin(), "news", { data: { title: "b" } });
    const { items } = await listActivity(createCtx(env, "https://cms.test", "admin"), {});
    expect(items.map((i) => i.message)).toEqual([null, "with why"]);
  });
});
