// Who may open a file (0.37.0): public files for anyone; a file private to a live collection for its editors (and above),
// its uploader, and those who read a live entry of that collection holding it; `held` opens its named ids.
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
  it("each caller opens public files, every file where it edits, and the files of entries it reads", async () => {
    const s = await privateSite();
    const all = [s.cv, s.photo, s.pub, s.quotePdf];
    expect(await opens(ctxOf("owner"), all)).toEqual(new Set(all));
    expect(await opens(admin(), all)).toEqual(new Set(all));
    // A contributor and a reader without scope: the quote's pdf (a published entry), not cv (the owner's draft) or photo (unheld).
    for (const who of ["hanako", "ria"]) expect(await opens(ctxOf(who), all)).toEqual(new Set([s.pub, s.quotePdf]));
    expect(await opens(ctxOf("sae"), all)).toEqual(new Set([s.cv, s.photo, s.pub])); // editor [applications]
    expect(await opens(ctxOf("rui"), all)).toEqual(new Set([s.pub, s.quotePdf])); // reader [quotes]
    expect(await opens(ctxOf("sam"), all)).toEqual(new Set([s.pub])); // submitter [applications]
    expect(await opens(pub(), all)).toEqual(new Set([s.pub]));
  });

  it("an editor needs no entry; a reader opens a file while a live published entry holds it, its own upload always", async () => {
    const s = await privateSite();
    expect(await opens(ctxOf("sae"), [s.photo])).toEqual(new Set([s.photo])); // no entry holds photo
    await unpublishEntry(ctxOf("owner"), "quotes", s.quote);
    expect(await opens(ctxOf("rui"), [s.quotePdf])).toEqual(new Set());
    await env.DB.prepare("UPDATE media SET created_by = 'u_rui' WHERE id = ?").bind(s.quotePdf).run();
    expect(await opens(ctxOf("rui"), [s.quotePdf])).toEqual(new Set([s.quotePdf]));
    await trashEntry(ctxOf("owner"), "quotes", s.quote);
    expect(await opens(ctxOf("sae"), [s.quotePdf])).toEqual(new Set()); // sae has no role in quotes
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

  it("held opens the named ids private to the named collection, nothing else", async () => {
    const s = await privateSite();
    const held = { collection: "applications", ids: [s.cv, s.quotePdf] };
    expect(await opens(pub(), [s.cv, s.photo, s.pub, s.quotePdf], { held })).toEqual(new Set([s.cv, s.pub]));
  });

  it("builds its SQL without the database, and refuses an unsafe alias", () => {
    expect(mediaOpenSql(pub())).toEqual({ sql: "(m.collection IS NULL)", binds: [] });
    expect(mediaOpenSql(ctxOf("sam"))).toEqual({ sql: "(m.collection IS NULL)", binds: [] });
    expect(mediaOpenSql(ctxOf("sae"), { alias: "x", min: "editor" })).toEqual({
      sql: "(x.collection IS NULL OR x.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL AND name IN (SELECT value FROM json_each(?))))",
      binds: [JSON.stringify(["applications"])],
    });
    // A reader everywhere: only the reader band (its uploads and the files of live published entries), bound to its id and now.
    const ria = mediaOpenSql(ctxOf("ria"), { alias: "x" });
    expect(ria.sql.startsWith("(x.collection IS NULL OR (x.collection IN (SELECT name FROM collections WHERE deleted_at IS NULL) AND (IFNULL(x.created_by = ?, 0) OR EXISTS")).toBe(true);
    expect(ria.sql).toContain("instr(e.data, x.id) > 0");
    expect(ria.binds).toEqual(["u_ria", expect.any(String), expect.any(String)]);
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
