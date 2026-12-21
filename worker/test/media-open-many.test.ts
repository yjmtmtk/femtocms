import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx, type Ctx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { listMedia } from "../src/core/media";
import { findOpenMedia, HELD_SPLIT_MAX } from "../src/core/media-access";
import { listTrash, trashCollection, trashEntry } from "../src/core/trash";
import { trashMediaMany } from "../src/core/media-delete";
import { PDF, uploadAs } from "./fixtures/private";
import { userCtx } from "./fixtures/users";

// 0.37.0: a list of files (media list, the trash) asks the open rule once for every row (mediaOpenSql `many`, heldOnce),
// not a scan of the collection's entries per row. It must open exactly the files the per-row rule (findOpenMedia) opens.

const admin = () => createCtx(env, "https://cms.test", "admin");
const fields = [{ name: "title", type: "text" }, { name: "file", type: "file" }, { name: "body", type: "markdown" },
  { name: "docs", type: "list", fields: [{ name: "doc", type: "file" }] }];
const A = () => userCtx({ "*": "reader", inbox: "contributor" }, "u_a", "a");
const callers: [string, () => Ctx][] = [
  ["A", A],
  ["star contributor", () => userCtx({ "*": "contributor" }, "u_a", "a")],
  ["no star", () => userCtx({ inbox: "contributor", notes: "reader", big: "reader" }, "u_a", "a")],
  ["editor in inbox", () => userCtx({ "*": "reader", inbox: "editor" }, "u_a", "a")],
];

let f: Record<string, string>;

beforeEach(async () => {
  for (const name of ["inbox", "notes", "big", "gone"]) await createCollection(admin(), { name, public: false, fields });
  const up = async (c: string, by = "u_other") => uploadAs(by, { private: c, bytes: PDF, filename: "f.pdf" });
  f = {};
  for (const k of ["mine", "theirs", "md", "list", "unheld", "trashed", "x", "odd"]) f[k] = await up("inbox");
  f.own = await up("inbox", "u_a");
  for (const k of ["nLive", "nLater", "nOver", "nDraft", "nUnheld"]) f[k] = await up("notes");
  for (const k of ["bHeld", "bNot", "bSmall"]) f[k] = await up("big");
  f.gone = await up("gone");
  const pub = { status: "published" as const };
  // Drafts written for A and for another (an editor may put any file there), their creators set as theirs.
  const draftOf = async (by: string, file: string) => {
    const e = await createEntry(admin(), "inbox", { data: { title: by, file } });
    await env.DB.prepare("UPDATE entries SET created_by = ? WHERE id = ?").bind(by, e.id).run();
  };
  await draftOf("u_a", f.mine);
  await draftOf("u_other", f.theirs);
  await createEntry(admin(), "inbox", { data: { title: "md", body: `![](https://cms.test/media/${f.md}/f.pdf)` }, ...pub });
  await createEntry(admin(), "inbox", { data: { title: "list", docs: [{ doc: f.list }] }, ...pub });
  const t = await createEntry(admin(), "inbox", { data: { title: "trashed", file: f.trashed }, ...pub });
  await trashEntry(admin(), "inbox", t.id);
  await createEntry(admin(), "inbox", { data: { title: "x", body: `see x${f.x}y` }, ...pub }); // text that only contains the id counts
  await createEntry(admin(), "inbox", { data: { title: "m_m_", body: `m_m_ item_ m_${f.odd}m_` }, ...pub });
  await createEntry(admin(), "notes", { data: { title: "live", file: f.nLive }, ...pub });
  await createEntry(admin(), "notes", { data: { title: "later", file: f.nLater }, ...pub, publishedAt: "2999-01-01T00:00:00.000Z" });
  const over = await createEntry(admin(), "notes", { data: { title: "over", file: f.nOver }, ...pub });
  await env.DB.prepare("UPDATE entries SET unpublish_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(over.id).run();
  await createEntry(admin(), "notes", { data: { title: "draft", file: f.nDraft } });
  // An entry longer than HELD_SPLIT_MAX holds bHeld (checked against each file, not split).
  await createEntry(admin(), "big", { data: { title: "big", body: `${"word ".repeat(HELD_SPLIT_MAX / 5)} ${f.bHeld} m_ end` }, ...pub });
  await createEntry(admin(), "big", { data: { title: "small", file: f.bSmall }, ...pub });
  await createEntry(admin(), "gone", { data: { title: "g", file: f.gone }, ...pub });
  await trashCollection(admin(), "gone");
});

const opensOneByOne = async (ctx: Ctx, trashed = false) => {
  const out: string[] = [];
  for (const [k, id] of Object.entries(f)) if (await findOpenMedia(ctx, id, { trashed })) out.push(k);
  return out.sort();
};
const keysOf = (ids: string[]) => Object.entries(f).filter(([, id]) => ids.includes(id)).map(([k]) => k).sort();

describe("the open rule for many files at once", () => {
  it("the media list opens exactly what the per-file rule opens", async () => {
    expect(await opensOneByOne(A())).toEqual(["bHeld", "bSmall", "list", "md", "mine", "nLive", "odd", "own", "x"]);
    for (const [name, ctx] of callers) {
      const listed = (await listMedia(ctx(), { limit: 100, total: true }));
      expect(keysOf(listed.items.map((m) => m.id)), name).toEqual(await opensOneByOne(ctx()));
      expect(listed.total, name).toBe(listed.items.length);
    }
  });

  it("the trash list opens exactly what the per-file rule opens", async () => {
    await trashMediaMany(admin(), Object.values(f).filter((id) => id !== f.gone), { force: true });
    for (const [name, ctx] of callers) {
      const trashed = (await listTrash(ctx())).filter((i) => i.type === "media").map((i) => i.id);
      expect(keysOf(trashed), name).toEqual(await opensOneByOne(ctx(), true));
    }
    expect(await opensOneByOne(A(), true)).toEqual(["bHeld", "bSmall", "list", "md", "mine", "nLive", "odd", "own", "x"]);
  });
});
