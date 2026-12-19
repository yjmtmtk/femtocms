// Who may open a file (0.28.0): public files for anyone; a file private to a collection for the keys that read that
// collection (live, in the key's scope), whatever entries hold or do not hold it; a preview opens its named ids.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { unpublishEntry } from "../src/core/entries";
import { findOpenMedia, hiddenMedia, mediaOfCollectionSql, mediaOpenSql } from "../src/core/media-access";
import { trashCollection, trashEntry, restoreFromTrash } from "../src/core/trash";
import { ctxOf, privateSite, uploadAs } from "./fixtures/private";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");

/** The ids among `ids` that `ctx` may open per mediaOpenSql (with `opts`), live or trashed. */
async function opens(ctx: Ctx, ids: string[], opts?: Parameters<typeof mediaOpenSql>[1]): Promise<Set<string>> {
  const a = opts?.alias ?? "m";
  const open = mediaOpenSql(ctx, opts);
  const { results } = await env.DB.prepare(`SELECT ${a}.id AS id FROM media ${a} WHERE ${a}.id IN (SELECT value FROM json_each(?)) AND (${open.sql})`)
    .bind(JSON.stringify(ids), ...open.binds).all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

describe("who may open a file", () => {
  it("each caller opens public files and the private files of the live collections it reads", async () => {
    const s = await privateSite();
    const all = [s.cv, s.photo, s.pub, s.quotePdf];
    for (const who of ["owner", "hanako", "ria"]) expect(await opens(ctxOf(who), all)).toEqual(new Set(all)); // admin, contributor, reader: no scope
    expect(await opens(admin(), all)).toEqual(new Set(all));
    expect(await opens(ctxOf("sae"), all)).toEqual(new Set([s.cv, s.photo, s.pub])); // editor [applications]
    expect(await opens(ctxOf("rui"), all)).toEqual(new Set([s.pub, s.quotePdf])); // reader [quotes]
    expect(await opens(ctxOf("sam"), all)).toEqual(new Set([s.pub])); // submitter [applications]
    expect(await opens(pub(), all)).toEqual(new Set([s.pub]));
  });

  it("no entry is needed and none counts: drafts, unpublished and trashed entries change nothing", async () => {
    const s = await privateSite();
    expect(await opens(ctxOf("sae"), [s.photo])).toEqual(new Set([s.photo])); // no entry holds photo
    await unpublishEntry(ctxOf("owner"), "quotes", s.quote);
    await trashEntry(ctxOf("owner"), "quotes", s.quote);
    expect(await opens(ctxOf("rui"), [s.quotePdf])).toEqual(new Set([s.quotePdf]));
  });

  it("an upload no longer opens for its uploader outside the collections it reads", async () => {
    await privateSite();
    const id = await uploadAs("u_sae", { private: "quotes" });
    expect(await opens(ctxOf("sae"), [id])).toEqual(new Set());
    expect(await findOpenMedia(ctxOf("sae"), id)).toBeNull();
  });

  it("a trashed collection's files open for nobody, and open again when it is restored", async () => {
    const s = await privateSite();
    const { id } = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'quotes'").first<{ id: string }>())!;
    await trashCollection(ctxOf("owner"), "quotes");
    expect(await opens(ctxOf("owner"), [s.quotePdf])).toEqual(new Set());
    expect(await opens(ctxOf("rui"), [s.quotePdf])).toEqual(new Set());
    await restoreFromTrash(ctxOf("owner"), id);
    expect(await opens(ctxOf("rui"), [s.quotePdf])).toEqual(new Set([s.quotePdf]));
  });

  it("a preview opens the named ids private to the named collection, nothing else", async () => {
    const s = await privateSite();
    const preview = { collection: "applications", ids: [s.cv, s.quotePdf] };
    expect(await opens(pub(), [s.cv, s.photo, s.pub, s.quotePdf], { preview })).toEqual(new Set([s.cv, s.pub]));
  });

  it("builds its SQL without the database, and refuses an unsafe alias", () => {
    expect(mediaOpenSql(pub())).toEqual({ sql: "(m.collection IS NULL)", binds: [] });
    expect(mediaOpenSql(ctxOf("sam"))).toEqual({ sql: "(m.collection IS NULL)", binds: [] });
    expect(mediaOpenSql(ctxOf("sae"), { alias: "x" }).binds).toEqual([JSON.stringify(["applications"])]);
    expect(mediaOpenSql(ctxOf("sae"), { alias: "x" }).sql).toContain("x.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL AND name IN");
    expect(mediaOfCollectionSql("quotes")).toEqual({ sql: "(m.collection IS NULL OR m.collection = ?)", binds: ["quotes"] });
    expect(() => mediaOpenSql(pub(), { alias: "m; DROP" })).toThrow();
  });

  it("hiddenMedia names what exists and may not be opened, nothing else", async () => {
    const s = await privateSite();
    expect(await hiddenMedia(ctxOf("sae"), [s.cv, s.quotePdf, s.pub, "m_000000000000"])).toEqual(new Set([s.quotePdf]));
    expect(await hiddenMedia(ctxOf("owner"), [s.cv, s.quotePdf])).toEqual(new Set());
    expect(await hiddenMedia(ctxOf("sae"), [])).toEqual(new Set());
  });
});
