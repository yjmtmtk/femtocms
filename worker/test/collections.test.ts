import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { createCollection, getCollection, listCollections, privateFilesGuard, renameStatements, updateCollection } from "../src/core/collections";
import { createEntry, getEntryRecord, updateEntry } from "../src/core/entries";
import { unavailable } from "../src/core/errors";
import { RESERVED_COLLECTION_NAMES } from "../src/core/ids";
import { exportData, importData } from "../src/core/transfer";
import { resetSite } from "../src/core/trash";
import { trashMediaMany } from "../src/core/media-delete";
import { emptyTrash, restoreFromTrash, trashCollection, trashEntry } from "../src/core/trash";
import { countingDb } from "./fixtures/count-db";
import { api, K } from "./fixtures/ledger";
import { ctxOf, privateSite } from "./fixtures/private";
import { seedUser } from "./fixtures/users";
import { json } from "./fixtures/http";

const admin = () => createCtx(env, "https://cms.test", "admin");
const pub = () => createCtx(env, "https://cms.test", "public");
const news = { name: "news", label: "お知らせ", kind: "list", fields: [
  { name: "title", type: "text", required: true, maxLength: 100 },
  { name: "body", type: "markdown" },
  { name: "category", type: "select", options: ["info", "event"] } ] };

it("can be created and fetched", async () => {
  const c = await createCollection(admin(), news);
  expect(c.id).toMatch(/^c_[0-9a-z]{12}$/);
  expect(c.public).toBe(true);
  expect((await getCollection(admin(), "news")).fields).toHaveLength(3);
});
it("createCollection with a unique field creates its index", async () => {
  await createCollection(admin(), { name: "products", fields: [{ name: "sku", type: "text", unique: true }] });
  const r = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'entries_unique_sku'").first();
  expect(r).not.toBeNull();
});
it("a reserved name gives validation_failed", async () => {
  await expect(createCollection(admin(), { ...news, name: "media" })).rejects.toMatchObject({ code: "validation_failed" });
});
it("true and false are reserved collection names (they are values of a media item's private)", async () => {
  for (const name of ["true", "false"]) {
    expect(RESERVED_COLLECTION_NAMES).toContain(name);
    await expect(createCollection(admin(), { name, fields: [{ name: "title", type: "text" }] })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "name", message: `"${name}" is a reserved name and cannot be used` })],
    });
  }
  // Names are lowercase only, so "True" is refused by the name rule itself.
  await expect(createCollection(admin(), { name: "True", fields: [{ name: "title", type: "text" }] })).rejects.toMatchObject({ code: "validation_failed" });
});
it("openapi.json is no longer a reserved collection name", () => {
  expect(RESERVED_COLLECTION_NAMES).not.toContain("openapi.json");
  expect(RESERVED_COLLECTION_NAMES).toContain("media");
});
it("usage is a reserved collection name: creating it gives validation_failed", async () => {
  expect(RESERVED_COLLECTION_NAMES).toContain("usage");
  await expect(createCollection(admin(), { name: "usage", fields: [{ name: "title", type: "text" }] }))
    .rejects.toMatchObject({ code: "validation_failed" });
});
it("activity is a reserved collection name (GET /api/activity is the log)", async () => {
  await expect(createCollection(admin(), { name: "activity", fields: [{ name: "title", type: "text" }] })).rejects.toMatchObject({
    code: "validation_failed", issues: [expect.objectContaining({ path: "name", message: '"activity" is a reserved name and cannot be used' })],
  });
});
it("select without options puts a path in issues", async () => {
  const bad = { ...news, fields: [{ name: "category", type: "select" }] };
  await expect(createCollection(admin(), bad)).rejects.toMatchObject({
    code: "validation_failed", issues: [expect.objectContaining({ path: "fields[0].options" })] });
});
it("the same name gives conflict", async () => {
  await createCollection(admin(), news);
  await expect(createCollection(admin(), news)).rejects.toMatchObject({ code: "conflict" });
});
it("the public role cannot create", async () => {
  await expect(createCollection(pub(), news)).rejects.toMatchObject({ code: "unauthorized" });
});
it("the public role can get a public collection; a private one gives not_found", async () => {
  await createCollection(admin(), news);
  await createCollection(admin(), { ...news, name: "secret", public: false });
  await expect(getCollection(pub(), "news")).resolves.toBeTruthy();
  await expect(getCollection(pub(), "secret")).rejects.toMatchObject({ code: "not_found" });
});

describe("additional validation", () => {
  const bad = async (fields: unknown[], path?: string) => {
    const p = expect(createCollection(admin(), { name: "x", fields })).rejects;
    await p.toMatchObject({ code: "validation_failed" });
    if (path) await p.toMatchObject({ issues: expect.arrayContaining([expect.objectContaining({ path })]) });
  };
  it("duplicate field name", () => bad([{ name: "a", type: "text" }, { name: "a", type: "text" }], "fields[1].name"));
  it("reserved field names id/slug/status", async () => {
    for (const n of ["id", "slug", "status"]) await bad([{ name: n, type: "text" }], "fields[0].name");
  });
  it("reference requires collection", () => bad([{ name: "r", type: "reference" }], "fields[0].collection"));
  it("list requires fields", () => bad([{ name: "l", type: "list" }], "fields[0].fields"));
  it("a list cannot be nested inside a list", () =>
    bad([{ name: "l", type: "list", fields: [{ name: "m", type: "list", fields: [{ name: "t", type: "text" }] }] }], "fields[0].fields[0].type"));
  it("pattern on a non-text type is rejected", () => bad([{ name: "n", type: "number", pattern: "[0-9]+" }], "fields[0].pattern"));
  it("unique on a type other than text or number is rejected", async () => {
    for (const type of ["textarea", "markdown", "boolean", "datetime", "json"]) await bad([{ name: "u", type, unique: true }], "fields[0].unique");
    await bad([{ name: "s", type: "select", options: ["a"], unique: true }], "fields[0].unique");
  });
  it("unique inside a list is rejected; text and number at the top level are accepted", async () => {
    await bad([{ name: "l", type: "list", fields: [{ name: "code", type: "text", unique: true }] }], "fields[0].fields[0].unique");
    await expect(createCollection(admin(), {
      name: "items", fields: [{ name: "sku", type: "text", unique: true }, { name: "no", type: "number", unique: true }, { name: "x", type: "markdown", unique: false }],
    })).resolves.toMatchObject({ fields: [expect.objectContaining({ unique: true }), expect.objectContaining({ unique: true }), expect.anything()] });
  });
  describe("index", () => {
    const issueAt = async (fields: unknown[], path: string, match: Record<string, unknown> = {}) => {
      const p = expect(createCollection(admin(), { name: "x", fields })).rejects;
      await p.toMatchObject({ code: "validation_failed", issues: expect.arrayContaining([expect.objectContaining({ path, ...match })]) });
    };
    const sortFields = (index: unknown) => [{ name: "recommended", type: "boolean" }, { name: "category", type: "text", index }];
    it("true, false and { sort } are accepted and stored as given", async () => {
      await createCollection(admin(), { name: "shop", fields: [
        { name: "a", type: "text", index: true }, { name: "b", type: "text", index: false },
        { name: "recommended", type: "boolean" }, { name: "c", type: "select", options: ["x"], index: { sort: "-recommended,-publishedAt" } },
      ] });
      const f = (await getCollection(admin(), "shop")).fields;
      expect(f.map((x) => x.index)).toEqual([true, false, undefined, { sort: "-recommended,-publishedAt" }]);
    });
    it("a value that is not a boolean or { sort } is refused by the shape check", async () => {
      await issueAt([{ name: "a", type: "text", index: "yes" }], "fields[0].index");
      await issueAt([{ name: "a", type: "text", index: { sort: "x", extra: 1 } }], "fields[0].index");
    });
    it("inside a list is refused (false is not)", async () => {
      await issueAt([{ name: "l", type: "list", fields: [{ name: "t", type: "text", index: true }] }], "fields[0].fields[0].index", {
        message: "index applies only to top-level fields, not to fields inside a list",
      });
      await expect(createCollection(admin(), { name: "x", fields: [{ name: "l", type: "list", fields: [{ name: "t", type: "text", index: false }] }] })).resolves.toBeTruthy();
    });
    it("a type a list cannot filter with = is refused", async () => {
      const message = "index applies only to fields a list can filter with =: text, textarea, markdown, number, boolean, datetime, select, image, file, reference (not multiple)";
      await issueAt([{ name: "m", type: "select", options: ["a"], multiple: true, index: true }], "fields[0].index", { message });
      await issueAt([{ name: "r", type: "reference", collection: "x", multiple: true, index: true }], "fields[0].index", { message });
      await issueAt([{ name: "j", type: "json", index: true }], "fields[0].index", { message });
      await issueAt([{ name: "l", type: "list", fields: [], index: true }], "fields[0].index", { message });
      await expect(createCollection(admin(), { name: "x", fields: [{ name: "m", type: "select", options: ["a"], multiple: true, index: false }] })).resolves.toBeTruthy();
    });
    it("a field named like a built-in list key is refused", async () => {
      for (const name of ["createdAt", "updatedAt", "publishedAt", "unpublishAt"]) {
        await issueAt([{ name, type: "text", index: true }], "fields[0].index", {
          message: `"${name}" is also a built-in list key: filter[${name}] and sort=${name} read the entry's own ${name}, so an index on this field would never be used. Rename the field to index it`,
        });
      }
    });
    it("sort naming no keys is refused", async () => {
      for (const sort of ["", " , "]) {
        await issueAt(sortFields({ sort }), "fields[1].index.sort", {
          message: "index.sort names no keys", expected: 'a sort= value such as "-recommended,-publishedAt", or index: true for the default order',
        });
      }
    });
    it("an unknown or multi-select sort key is refused with the list's own message", async () => {
      await issueAt(sortFields({ sort: "nope" }), "fields[1].index.sort", { message: 'Field cannot be used in sort: "nope"', received: "nope" });
      await issueAt([{ name: "m", type: "select", options: ["a"], multiple: true }, { name: "c", type: "text", index: { sort: "m" } }], "fields[1].index.sort", {
        message: '"m" holds several values (a multiple field) and cannot be used in sort',
      });
    });
    it("more than 5 fields with an index is refused; false does not count", async () => {
      const f = (n: number, index: boolean) => ({ name: `f${n}`, type: "text", index });
      const five = [0, 1, 2, 3, 4].map((n) => f(n, true));
      await expect(createCollection(admin(), { name: "five", fields: [...five, f(5, false)] })).resolves.toBeTruthy();
      await issueAt([...five, f(5, true), f(6, true)], "fields", { message: "At most 5 fields may have an index (this definition has 7)", expected: "at most 5" });
    });
    it("an update that renames or removes a field named in another field's index.sort is refused at that index.sort", async () => {
      await createCollection(admin(), { name: "shop", fields: [{ name: "recommended", type: "boolean" }, { name: "category", type: "text", index: { sort: "-recommended" } }] });
      const sortIssue = { path: "fields[1].index.sort", message: 'Field cannot be used in sort: "recommended"' };
      await expect(updateCollection(admin(), "shop", { fields: [
        { name: "rec", type: "boolean", renamedFrom: "recommended" }, { name: "category", type: "text", index: { sort: "-recommended" } },
      ] })).rejects.toMatchObject({ code: "validation_failed", issues: expect.arrayContaining([expect.objectContaining(sortIssue)]) });
      await expect(updateCollection(admin(), "shop", { fields: [
        { name: "category", type: "text", index: { sort: "-recommended" } },
      ] })).rejects.toMatchObject({ code: "validation_failed", issues: expect.arrayContaining([expect.objectContaining({ ...sortIssue, path: "fields[0].index.sort" })]) });
    });
  });

  describe("balance", () => {
    const issueAt = async (fields: unknown[], path: string, match: Record<string, unknown> = {}) => {
      const p = expect(createCollection(admin(), { name: "x", fields })).rejects;
      await p.toMatchObject({ code: "validation_failed", issues: expect.arrayContaining([expect.objectContaining({ path, ...match })]) });
    };
    const qty = (balance: unknown, extra: object = {}) => ({ name: "qty", type: "number", integer: true, balance, ...extra });
    const item = { name: "item", type: "reference", collection: "items" };
    it("a balance by a reference or select field is accepted and stored as given", async () => {
      await createCollection(admin(), { name: "items", fields: [{ name: "title", type: "text" }] });
      const c = await createCollection(admin(), { name: "stock", fields: [item, qty({ by: "item", min: 0 })] });
      expect(c.fields[1]!.balance).toEqual({ by: "item", min: 0 });
      expect((await getCollection(admin(), "stock")).fields[1]!.balance).toEqual({ by: "item", min: 0 });
      await createCollection(admin(), { name: "points", fields: [qty({ max: 100 })] }); // no by: one group
      await createCollection(admin(), { name: "seats", fields: [{ name: "kind", type: "select", options: ["a"] }, qty({ by: "kind", min: 0, max: 30 })] });
    });
    it("refuses a balance that cannot hold", async () => {
      await issueAt([{ name: "qty", type: "text", balance: { min: 0 } }], "fields[0].balance", { message: "balance applies only to number fields" });
      await issueAt([{ name: "qty", type: "number", balance: { min: 0 } }], "fields[0].balance", { message: "balance needs integer: true (sums stay exact)" });
      await issueAt([qty({})], "fields[0].balance", { message: "balance needs min, max or both" });
      await issueAt([qty({ min: 5, max: 1 })], "fields[0].balance.max", { message: "must be at least balance.min (5)" });
      await issueAt([qty({ min: 0.5 })], "fields[0].balance.min");
      await issueAt([qty({ by: "nope", min: 0 })], "fields[0].balance.by", { message: 'There is no field "nope" in this collection' });
      await issueAt([qty({ by: "qty", min: 0 })], "fields[0].balance.by", { message: "balance.by cannot be the balance field itself" });
      const byMessage = "balance.by must name a reference or select field (not multiple)";
      await issueAt([{ name: "t", type: "text" }, qty({ by: "t", min: 0 })], "fields[1].balance.by", { message: byMessage });
      await issueAt([{ ...item, multiple: true }, qty({ by: "item", min: 0 })], "fields[1].balance.by", { message: byMessage });
      await issueAt([qty({ min: 0 }), { name: "b", type: "number", integer: true, balance: { min: 0 } }], "fields[1].balance",
        { message: "Only one field of a collection may have a balance (fields[0] has one)" });
      await issueAt([{ name: "l", type: "list", fields: [qty({ min: 0 })] }], "fields[0].fields[0].balance",
        { message: "balance applies only to top-level fields, not to fields inside a list" });
    });
    it("a single collection cannot hold a ledger", async () => {
      await expect(createCollection(admin(), { name: "x", kind: "single", fields: [qty({ min: 0 })] }))
        .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "kind", message: "A single collection cannot hold a ledger (fields[0] has a balance)" })] });
    });
    it("balance.by naming a field this update renames points at the new name", async () => {
      await createCollection(admin(), { name: "items", fields: [{ name: "title", type: "text" }] });
      await createCollection(admin(), { name: "stock", fields: [item, qty({ by: "item", min: 0 })] });
      await expect(updateCollection(admin(), "stock", { fields: [{ ...item, name: "product", renamedFrom: "item" }, qty({ by: "item", min: 0 })] }))
        .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "fields[1].balance.by", message: '"item" is renamed to "product" in this update: set balance.by to "product"' })] });
    });
  });
  it("href must be an absolute http(s) URL of at most 500 characters", async () => {
    const def = (href: unknown) => createCollection(admin(), { name: "h", href, fields: [] } as never);
    for (const href of ["/news/{slug}", "javascript:alert(1)", "ftp://x.test/{slug}", "https://", `https://x.test/${"a".repeat(490)}`, 3]) {
      await expect(def(href), String(href)).rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "href" })] });
    }
    expect((await def("http://x.test/news.html?slug={slug}")).href).toBe("http://x.test/news.html?slug={slug}");
  });
  it("href is kept on update unless given, and null clears it", async () => {
    await createCollection(admin(), { name: "h", href: "https://x.test/{slug}", fields: [] });
    expect((await updateCollection(admin(), "h", { label: "H" })).href).toBe("https://x.test/{slug}");
    expect((await updateCollection(admin(), "h", { href: "https://y.test/{id}" })).href).toBe("https://y.test/{id}");
    expect((await updateCollection(admin(), "h", { href: null })).href).toBeNull();
    expect((await createCollection(admin(), { name: "plain", fields: [] })).href).toBeNull();
  });
  it("every href placeholder names an entry property or a top-level field; a stray brace is refused", async () => {
    const unknown = (names: string) => `href names something the collection does not have: ${names}. ` +
      "href takes the collection's top-level field names and the entry properties id, slug, status, publishedAt, unpublishAt, createdAt, updatedAt";
    const def = (href: string) => createCollection(admin(), { name: "h", href, fields: [{ name: "code", type: "text" }] });
    const refused = async (href: string, message: string) => {
      await expect(def(href), href).rejects.toMatchObject({
        code: "validation_failed", message: "Invalid collection definition", issues: [{ path: "href", message, received: href }],
      });
    };
    await refused("https://x.test/{author.slug}/{nosuch}/{slug}/{nosuch}", unknown("{author.slug}, {nosuch}"));
    await refused("https://x.test/{}", unknown("{}"));
    await refused("https://x.test/{slug}}", 'href has a "{" or "}" outside a placeholder such as {slug}');
    await refused("https://x.test/{a{slug}", 'href has a "{" or "}" outside a placeholder such as {slug}');
    expect(await env.DB.prepare("SELECT 1 FROM collections WHERE name = 'h'").first()).toBeNull();
    const ok = "https://x.test/{publishedAt}/{code}/{slug}";
    expect((await def(ok)).href).toBe(ok);
  });
  it("a label-only update does not check the stored href", async () => {
    await createCollection(admin(), { name: "h", href: "https://x.test/{slug}", fields: [] });
    await env.DB.prepare("UPDATE collections SET href = 'https://x.test/{gone}' WHERE name = 'h'").run();
    expect((await updateCollection(admin(), "h", { label: "H" })).label).toBe("H");
    await expect(updateCollection(admin(), "h", { fields: [] })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "href", message: expect.stringContaining("{gone}") })],
    });
    await expect(updateCollection(admin(), "h", { href: "https://x.test/{nope}" })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "href", message: expect.stringContaining("{nope}") })],
    });
  });
  it("an invalid pattern is rejected", () => bad([{ name: "c", type: "text", pattern: "[" }], "fields[0].pattern"));
  it("an empty pattern is rejected", () => bad([{ name: "c", type: "text", pattern: "" }], "fields[0].pattern"));
  it("a pattern that only compiles inside the added anchors is rejected", async () => {
    for (const pattern of ["a)|(b", "[a-z]+)|(?:.*"]) await bad([{ name: "c", type: "text", pattern }], "fields[0].pattern");
  });
  it("a pattern over 200 characters is rejected; 200 is accepted", async () => {
    await bad([{ name: "c", type: "text", pattern: "a".repeat(201) }], "fields[0].pattern");
    await expect(createCollection(admin(), { name: "p200", fields: [{ name: "c", type: "text", pattern: "a".repeat(200) }] })).resolves.toBeTruthy();
  });
  it("a nested pattern is checked with its nested path", () =>
    bad([{ name: "l", type: "list", fields: [{ name: "s", type: "text", pattern: "(" }] }], "fields[0].fields[0].pattern"));
  it("invalid collection name", async () => {
    await expect(createCollection(admin(), { name: "Bad_Name", fields: [] })).rejects.toMatchObject({ code: "validation_failed" });
  });
});

describe("list, update and trash", () => {
  it("creating a collection whose name is in the trash says how to free the name, and who empties the trash", async () => {
    await createCollection(admin(), { name: "gone", fields: [{ name: "title", type: "text" }] });
    await trashCollection(admin(), "gone");
    await expect(createCollection(admin(), { name: "gone", fields: [{ name: "title", type: "text" }] })).rejects.toMatchObject({
      code: "conflict",
      hint: "It is in the trash. Bring it back with trash restore <id> (restore_from_trash over MCP), or use a different name. Emptying the trash also frees the name, but it deletes everything in the trash (a manager or admin).",
    });
  });

  it("listCollections needs read or higher; public sees only public collections", async () => {
    await createCollection(admin(), news);
    await createCollection(admin(), { ...news, name: "secret", public: false });
    expect((await listCollections(admin())).map((c) => c.name).sort()).toEqual(["news", "secret"]);
    expect((await listCollections(pub())).map((c) => c.name)).toEqual(["news"]);
  });
  it("the same name as a trashed collection gives conflict with a hint; get gives not_found", async () => {
    const c = await createCollection(admin(), news);
    await env.DB.prepare("UPDATE collections SET deleted_at = ? WHERE id = ?").bind(new Date().toISOString(), c.id).run();
    await expect(getCollection(admin(), "news")).rejects.toMatchObject({ code: "not_found" });
    expect(await listCollections(admin())).toEqual([]);
    await expect(createCollection(admin(), news)).rejects.toMatchObject({
      code: "conflict", hint: expect.stringContaining("trash restore <id>") });
  });
  it("updateCollection can update fields and label; name cannot be changed", async () => {
    await createCollection(admin(), news);
    const u = await updateCollection(admin(), "news", { label: "ニュース", fields: [{ name: "title", type: "text" }] });
    expect(u.label).toBe("ニュース");
    expect(u.fields).toHaveLength(1);
    await expect(updateCollection(admin(), "news", { name: "other" })).rejects.toMatchObject({ code: "validation_failed" });
  });
  it("changing to single gives conflict when 2 or more active entries exist", async () => {
    const c = await createCollection(admin(), news);
    const ins = (id: string) => env.DB.prepare(
      "INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) VALUES (?, ?, 'draft', '{}', 'x', 'x')").bind(id, c.id).run();
    await ins("e_aaaaaaaaaaaa"); await ins("e_bbbbbbbbbbbb");
    await expect(updateCollection(admin(), "news", { kind: "single" })).rejects.toMatchObject({ code: "conflict" });
  });
  it("a reference to a missing collection gives validation_failed", async () => {
    await createCollection(admin(), news);
    await expect(updateCollection(admin(), "news", { fields: [{ name: "r", type: "reference", collection: "nope" }] }))
      .rejects.toMatchObject({ code: "validation_failed" });
  });
});

describe("the per-request collection memo", () => {
  const counted = () => {
    const c = countingDb(env.DB);
    return { ...c, ctx: createCtx({ ...env, DB: c.db }, "https://cms.test", "admin") };
  };
  const names = (cs: { name: string }[]) => cs.map((c) => c.name);

  it("a collection read twice on one context is read once", async () => {
    await createCollection(admin(), news);
    const { ctx, calls } = counted();
    await listCollections(ctx);
    await getCollection(ctx, "news");
    await listCollections(ctx);
    expect(calls).toHaveLength(1);
  });

  // Review Focus 5: an MCP request runs its calls on one context.
  it("a collection write clears the memo", async () => {
    const { ctx, calls } = counted();
    await createCollection(ctx, news);
    expect(names((await getCollection(ctx, "news")).fields)).not.toContain("lead");
    await updateCollection(ctx, "news", { fields: [...news.fields, { name: "lead", type: "text" }] });
    expect(names((await getCollection(ctx, "news")).fields)).toContain("lead");

    const dump = await exportData(ctx);
    // After each collection write, listCollections reads D1 again and sees the write.
    const after = async (write: () => Promise<unknown>, expected: string[]) => {
      await listCollections(ctx);
      await write();
      calls.length = 0;
      expect(names(await listCollections(ctx))).toEqual(expected);
      expect(calls).toHaveLength(1);
    };
    await after(() => createCollection(ctx, { name: "pages", fields: [{ name: "title", type: "text" }] }), ["news", "pages"]);
    await after(() => trashCollection(ctx, "pages"), ["news"]);
    const pagesId = (await env.DB.prepare("SELECT id FROM collections WHERE name = 'pages'").first<{ id: string }>())!.id;
    await after(() => restoreFromTrash(ctx, pagesId), ["news", "pages"]);
    await trashCollection(ctx, "pages");
    await after(() => emptyTrash(ctx), ["news"]);
    await after(() => resetSite(ctx), []);
    await emptyTrash(ctx);
    await after(() => importData(ctx, { data: dump }), ["news"]);
    expect(names((await getCollection(ctx, "news")).fields)).toContain("lead");
  });

  /** `ctx` on a D1 whose first read of the collections table answers only after `release()`; `reached`: D1 has answered. */
  const holdCollectionRead = (ctx: Ctx) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let arrive!: () => void;
    const reached = new Promise<void>((r) => { arrive = r; });
    let held = false;
    const hold = (stmt: D1PreparedStatement): D1PreparedStatement => new Proxy(stmt, { get(t, p) {
      if (p === "bind") return (...args: unknown[]) => hold(t.bind(...args));
      if (p === "first" || p === "all") {
        return async (...args: unknown[]) => {
          const r = await (t[p] as (...a: unknown[]) => Promise<unknown>)(...args);
          arrive();
          await gate;
          return r;
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    } });
    const db = new Proxy(ctx.db, { get(t, p) {
      if (p === "prepare") return (sql: string) => {
        if (held || !sql.startsWith("SELECT * FROM collections")) return t.prepare(sql);
        held = true;
        return hold(t.prepare(sql));
      };
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    } });
    return { ctx: { ...ctx, db } as Ctx, reached, release };
  };

  it.each([
    ["getCollection", (ctx: Ctx) => getCollection(ctx, "news")],
    ["listCollections", (ctx: Ctx) => listCollections(ctx).then((cs) => cs[0]!)],
  ] as const)("%s that was on its way when a write cleared the memo does not store what it read", async (_, read) => {
    const ctx = admin();
    await createCollection(ctx, { ...news, label: "old" });
    const held = holdCollectionRead(ctx); // shares ctx's memo
    const reading = read(held.ctx);
    await held.reached; // D1 answered with label "old"
    await updateCollection(ctx, "news", { label: "new" }); // commits and clears the memo
    held.release();
    expect((await reading).label).toBe("old"); // the read keeps what it read for itself
    expect(ctx.memo!.byName.has("news")).toBe(false);
    expect(ctx.memo!.all).toBeNull();
    expect((await getCollection(ctx, "news")).label).toBe("new");
  });

  it("a collection write that fails after it saved still clears the memo", async () => {
    const ctx = admin();
    await createCollection(ctx, news);
    await getCollection(ctx, "news");
    const failing = { ...ctx, db: new Proxy(ctx.db, { get(t, p) {
      // syncIndexes runs after the definition is saved.
      if (p === "prepare") return (sql: string) => {
        if (sql.startsWith("SELECT 'f' AS k")) throw new Error("boom");
        return t.prepare(sql);
      };
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    } }) } as typeof ctx;
    await expect(updateCollection(failing, "news", { fields: [...news.fields, { name: "lead", type: "text" }] })).rejects.toThrow();
    expect(names((await getCollection(ctx, "news")).fields)).toContain("lead");
  });
});

describe("basics", () => {
  it("the read role cannot create and gets forbidden (403)", async () => {
    const ctx = createCtx(env, "https://cms.test", "reader");
    await expect(createCollection(ctx, news)).rejects.toMatchObject({ code: "forbidden", status: 403 });
    await expect(listCollections(ctx)).resolves.toEqual([]);
  });
});

describe("default must pass the field's own validation (path is fields[i].default)", () => {
  const issuesOf = async (fields: unknown[]) => {
    const e = await createCollection(admin(), { name: "d", fields }).then(() => null, (x) => x);
    expect(e).toMatchObject({ code: "validation_failed" });
    return (e as { issues: { path: string }[] }).issues.map((i) => i.path);
  };

  it("a default that does not fit the type, options, length or range is rejected on create", async () => {
    expect(await issuesOf([
      { name: "title", type: "text", maxLength: 3, default: "toolong" },
      { name: "n", type: "number", min: 0, default: -1 },
      { name: "kind", type: "select", options: ["a", "b"], default: "c" },
      { name: "tags", type: "select", options: ["a"], multiple: true, default: ["a", "z"] },
      { name: "on", type: "boolean", default: "yes" },
      { name: "at", type: "datetime", default: "someday" },
      { name: "pic", type: "image", default: "not-an-id" },
    ])).toEqual([
      "fields[0].default", "fields[1].default", "fields[2].default", "fields[3].default[1]",
      "fields[4].default", "fields[5].default", "fields[6].default",
    ]);
  });

  it("a default must match the pattern; an invalid pattern with a default reports only the pattern", async () => {
    expect(await issuesOf([{ name: "c", type: "text", pattern: "[a-z]+", default: "ABC" }])).toEqual(["fields[0].default"]);
    expect(await issuesOf([{ name: "c", type: "text", pattern: "[", default: "x" }])).toEqual(["fields[0].pattern"]);
  });

  it("defaults of fields inside a list, and the default of the list itself, are also validated", async () => {
    expect(await issuesOf([{ name: "rows", type: "list", default: [{ q: 1 }], fields: [
      { name: "q", type: "text" }, { name: "n", type: "number", default: "x" },
    ] }])).toEqual(["fields[0].fields[1].default", "fields[0].default[0].q"]);
  });

  it("a valid default passes and is also validated on update", async () => {
    await createCollection(admin(), { name: "ok", fields: [
      { name: "kind", type: "select", options: ["a", "b"], default: "a" }, { name: "at", type: "datetime", default: "2026-01-01T00:00:00Z" },
      { name: "extra", type: "json", default: { any: ["thing"] } },
    ] });
    await expect(updateCollection(admin(), "ok", { fields: [{ name: "kind", type: "select", options: ["a"], default: "b" }] }))
      .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "fields[0].default" })] });
  });
});

describe("file fields", () => {
  const issuesOf = (fields: unknown[]) =>
    createCollection(admin(), { name: "docs", fields }).then(() => [], (e) => (e.issues as { path: string }[]).map((i) => i.path));

  it("file field with accept is accepted", async () => {
    const c = await createCollection(admin(), { name: "docs", fields: [
      { name: "manual", type: "file", accept: ["application/pdf", "image/*", ".ZIP"] },
      { name: "all", type: "file", multiple: true },
    ] });
    expect(c.fields[0]).toMatchObject({ type: "file", accept: ["application/pdf", "image/*", ".ZIP"] });
  });
  it("accept on a non-file field is rejected", async () => {
    expect(await issuesOf([{ name: "pic", type: "image", accept: ["image/png"] }])).toEqual(["fields[0].accept"]);
  });
  it("maxSize is a whole number of bytes on file and image fields only", async () => {
    const issueAt = async (fields: unknown[], path: string, match: Record<string, unknown> = {}) => {
      const p = expect(createCollection(admin(), { name: "x", fields })).rejects;
      await p.toMatchObject({ code: "validation_failed", issues: expect.arrayContaining([expect.objectContaining({ path, ...match })]) });
    };
    const c = await createCollection(admin(), { name: "a", fields: [
      { name: "cv", type: "file", maxSize: 1000 }, { name: "p", type: "image", maxSize: 5 },
      { name: "l", type: "list", fields: [{ name: "doc", type: "file", maxSize: 7 }] },
    ] });
    expect(c.fields[0]).toMatchObject({ maxSize: 1000 });
    expect(c.fields[1]).toMatchObject({ maxSize: 5 });
    expect(c.fields[2]!.fields![0]).toMatchObject({ maxSize: 7 });
    await issueAt([{ name: "t", type: "text", maxSize: 10 }], "fields[0].maxSize", { message: "maxSize applies only to file and image fields" });
    await issueAt([{ name: "l", type: "list", fields: [{ name: "t", type: "text", maxSize: 10 }] }], "fields[0].fields[0].maxSize", { message: "maxSize applies only to file and image fields" });
    await issueAt([{ name: "f", type: "file", maxSize: 0 }], "fields[0].maxSize");
    await issueAt([{ name: "f", type: "file", maxSize: 1.5 }], "fields[0].maxSize");
  });
  it("accept entries must be type/subtype, type/* or .ext", async () => {
    expect(await issuesOf([{ name: "f", type: "file", accept: ["application/pdf", "pdf", "*/*", ".", "a/b/c"] }]))
      .toEqual(["fields[0].accept[1]", "fields[0].accept[2]", "fields[0].accept[3]", "fields[0].accept[4]"]);
  });
  it("changing an image field to file is allowed", async () => {
    await createCollection(admin(), { name: "docs", fields: [{ name: "f", type: "image" }] });
    const c = await updateCollection(admin(), "docs", { fields: [{ name: "f", type: "file" }] });
    expect(c.fields[0]!.type).toBe("file");
  });
});

describe("renaming a field (renamedFrom)", () => {
  const raw = async (id: string) =>
    JSON.parse((await env.DB.prepare("SELECT data FROM entries WHERE id = ?").bind(id).first<{ data: string }>())!.data) as unknown;
  const revisionData = async (entryId: string) => (await env.DB
    .prepare("SELECT data FROM entry_revisions WHERE entry_id = ? ORDER BY replaced_at, rowid").bind(entryId)
    .all<{ data: string }>()).results.map((r) => JSON.parse(r.data) as unknown);
  const storedFields = async (name: string) =>
    JSON.parse((await env.DB.prepare("SELECT fields FROM collections WHERE name = ?").bind(name).first<{ fields: string }>())!.fields) as unknown;
  const setRaw = (id: string, path: string, jsonValue: string) =>
    env.DB.prepare("UPDATE entries SET data = json_set(data, ?, json(?)) WHERE id = ?").bind(path, jsonValue, id).run();

  it("rename moves values in entries, trash and revisions", async () => {
    await createCollection(admin(), { name: "products", fields: [{ name: "name", type: "text" }] });
    const e1 = await createEntry(admin(), "products", { data: { name: "A0" } });
    await updateEntry(admin(), "products", e1.id, { data: { name: "A" } });
    const e2 = await createEntry(admin(), "products", { data: {} });
    const e3 = await createEntry(admin(), "products", { data: { name: "C" } });
    await trashEntry(admin(), "products", e3.id);

    const u = await updateCollection(admin(), "products", { fields: [{ name: "title", type: "text", renamedFrom: "name" }] });
    expect(await raw(e1.id)).toStrictEqual({ title: "A" });
    expect(await raw(e2.id)).toStrictEqual({});
    expect(await raw(e3.id)).toStrictEqual({ title: "C" });
    expect(await revisionData(e1.id)).toStrictEqual([{ title: "A0" }]);
    expect(u.fields).toStrictEqual([{ name: "title", type: "text" }]);
    expect(await storedFields("products")).toStrictEqual([{ name: "title", type: "text" }]);
    expect(u.renamed).toStrictEqual([{ from: "name", to: "title", entries: 2 }]);
    expect(u.warnings).toBeUndefined();
    expect((await getCollection(admin(), "products")).fields).toStrictEqual([{ name: "title", type: "text" }]);
  });

  it("a rename replaces a value stored under the new name in a revision", async () => {
    await createCollection(admin(), { name: "products", fields: [{ name: "name", type: "text" }] });
    const e = await createEntry(admin(), "products", { data: { name: "A" } });
    await updateEntry(admin(), "products", e.id, { data: { name: "B" } });
    await env.DB.prepare("UPDATE entry_revisions SET data = json_set(data, '$.title', 'old') WHERE entry_id = ?").bind(e.id).run();
    expect(await raw(e.id)).toStrictEqual({ name: "B" });
    expect(await revisionData(e.id)).toStrictEqual([{ name: "A", title: "old" }]);
    const u = await updateCollection(admin(), "products", { fields: [{ name: "title", type: "text", renamedFrom: "name" }] });
    expect(u.renamed).toStrictEqual([{ from: "name", to: "title", entries: 1 }]);
    expect(await revisionData(e.id)).toStrictEqual([{ title: "A" }]);
  });

  it("rename keeps every JSON value type", async () => {
    await createCollection(admin(), { name: "things", fields: [{ name: "v", type: "json" }] });
    const values: unknown[] = ["42", 42, 1.5, true, null, [1, "a", { x: 1 }], { k: [1] }, 'say "hi"', "日本語"];
    const ids: string[] = [];
    for (const v of values) {
      const e = await createEntry(admin(), "things", { data: v === null ? {} : { v } });
      if (v === null) await setRaw(e.id, "$.v", "null");
      ids.push(e.id);
    }
    expect(await raw(ids[4]!)).toStrictEqual({ v: null });
    const u = await updateCollection(admin(), "things", { fields: [{ name: "w", type: "json", renamedFrom: "v" }] });
    expect(u.renamed).toStrictEqual([{ from: "v", to: "w", entries: values.length }]);
    for (const [i, v] of values.entries()) expect(await raw(ids[i]!)).toStrictEqual({ w: v });
    const text = async (id: string) => (await env.DB.prepare("SELECT data FROM entries WHERE id = ?").bind(id).first<{ data: string }>())!.data;
    expect(await text(ids[0]!)).toBe('{"w":"42"}');
    expect(await text(ids[7]!)).toBe('{"w":"say \\"hi\\""}');
    expect(await text(ids[8]!)).toBe('{"w":"日本語"}');
  });

  it("running the same definition twice is safe", async () => {
    await createCollection(admin(), { name: "products", fields: [{ name: "name", type: "text" }] });
    const e = await createEntry(admin(), "products", { data: { name: "A" } });
    const def = { fields: [{ name: "title", type: "text", renamedFrom: "name" }] };
    expect((await updateCollection(admin(), "products", def)).renamed).toHaveLength(1);
    const again = await updateCollection(admin(), "products", def);
    expect(again.renamed).toBeUndefined();
    expect(again.fields).toStrictEqual([{ name: "title", type: "text" }]);
    expect(await raw(e.id)).toStrictEqual({ title: "A" });
  });

  it("a rename with no values to move is still listed, with 0 entries", async () => {
    await createCollection(admin(), { name: "products", fields: [{ name: "name", type: "text" }] });
    const u = await updateCollection(admin(), "products", { fields: [{ name: "title", type: "text", renamedFrom: "name" }] });
    expect(u.renamed).toStrictEqual([{ from: "name", to: "title", entries: 0 }]);
    expect(u.fields).toStrictEqual([{ name: "title", type: "text" }]);
  });

  it("renames that collide are refused and change nothing", async () => {
    await createCollection(admin(), { name: "p", fields: [{ name: "a", type: "text" }, { name: "b", type: "text" }] });
    const e = await createEntry(admin(), "p", { data: { a: "1", b: "2" } });
    const before = await storedFields("p");
    const refused = async (fields: unknown[], path: string) => {
      await expect(updateCollection(admin(), "p", { fields })).rejects.toMatchObject({
        code: "validation_failed", issues: expect.arrayContaining([expect.objectContaining({ path })]),
      });
      expect(await storedFields("p")).toStrictEqual(before);
      expect(await raw(e.id)).toStrictEqual({ a: "1", b: "2" });
    };
    // Neither the old nor the new name exists.
    await refused([{ name: "x", type: "text", renamedFrom: "nope" }, { name: "b", type: "text" }], "fields[0].renamedFrom");
    // A swap a <-> b.
    await refused([{ name: "b", type: "text", renamedFrom: "a" }, { name: "a", type: "text", renamedFrom: "b" }], "fields[0].renamedFrom");
    // A chain a -> b, b -> c.
    await refused([{ name: "b", type: "text", renamedFrom: "a" }, { name: "c", type: "text", renamedFrom: "b" }], "fields[0].renamedFrom");
    // Two fields renamed from the same old name.
    await refused([{ name: "x", type: "text", renamedFrom: "a" }, { name: "y", type: "text", renamedFrom: "a" }, { name: "b", type: "text" }], "fields[1].renamedFrom");
    // The old name kept next to the field renamed from it.
    await refused([{ name: "x", type: "text", renamedFrom: "a" }, { name: "a", type: "text" }, { name: "b", type: "text" }], "fields[0].renamedFrom");
  });

  it("renamedFrom inside a list is refused", async () => {
    await createCollection(admin(), { name: "p", fields: [{ name: "l", type: "list", fields: [{ name: "a", type: "text" }] }] });
    await expect(updateCollection(admin(), "p", {
      fields: [{ name: "l", type: "list", fields: [{ name: "b", type: "text", renamedFrom: "a" }] }],
    })).rejects.toMatchObject({
      code: "validation_failed",
      issues: [expect.objectContaining({ path: "fields[0].fields[0].renamedFrom" })],
      hint: expect.stringMatching(/rewrite the entries.*\(entries update, or update_entry over MCP\)/),
    });
  });

  it("renamedFrom must be a field name", async () => {
    await createCollection(admin(), { name: "p", fields: [{ name: "a", type: "text" }] });
    await expect(updateCollection(admin(), "p", { fields: [{ name: "b", type: "text", renamedFrom: "a') --" }] }))
      .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "fields[0].renamedFrom" })] });
  });

  it("create drops renamedFrom silently", async () => {
    const c = await createCollection(admin(), { name: "p", fields: [{ name: "a", type: "text", renamedFrom: "old" }] });
    expect(c.fields).toStrictEqual([{ name: "a", type: "text" }]);
    expect(await storedFields("p")).toStrictEqual([{ name: "a", type: "text" }]);
  });

  it("rename onto a unique field keeps the unique check working", async () => {
    await createCollection(admin(), { name: "products", fields: [{ name: "code", type: "text", unique: true }] });
    await createEntry(admin(), "products", { data: { code: "X1" } });
    await updateCollection(admin(), "products", { fields: [{ name: "sku", type: "text", unique: true, renamedFrom: "code" }] });
    await expect(createEntry(admin(), "products", { data: { sku: "X1" } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.sku" })],
    });
    const indexes = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'entries_unique_%'")
      .all<{ name: string }>()).results.map((r) => r.name);
    expect(indexes).toEqual(["entries_unique_sku"]);
  });

  it("renaming a field href uses is refused unless href changes in the same update; nothing is written", async () => {
    const href = "https://x.test/p/{name}";
    await createCollection(admin(), { name: "products", href, fields: [{ name: "name", type: "text" }, { name: "code", type: "text" }] });
    const e = await createEntry(admin(), "products", { data: { name: "A", code: "c" } });
    const renamed = [{ name: "title", type: "text", renamedFrom: "name" }, { name: "sku", type: "text", renamedFrom: "code" }];
    const renameMessage = 'href uses {name}, and this update renames that field to "title": change href in the same update to use {title}';
    for (const patch of [{ fields: renamed }, { href, fields: renamed }]) {
      await expect(updateCollection(admin(), "products", patch)).rejects.toMatchObject({
        code: "validation_failed", message: "Invalid collection definition", issues: [{ path: "href", message: renameMessage, received: href }],
      });
    }
    // Nothing written: the definition, the entry and the activity log are as they were.
    expect(await storedFields("products")).toStrictEqual([{ name: "name", type: "text" }, { name: "code", type: "text" }]);
    expect(await raw(e.id)).toStrictEqual({ name: "A", code: "c" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE action = 'collection.update'").first<{ n: number }>())!.n).toBe(0);
    // A different href that still names the old field gets the generic message.
    await expect(updateCollection(admin(), "products", { href: "https://x.test/q/{name}", fields: renamed })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "href", message: expect.stringMatching(/^href names something the collection does not have: \{name\}\./) })],
    });
    const fixed = await updateCollection(admin(), "products", { href: "https://x.test/p/{title}", fields: renamed });
    expect(fixed.href).toBe("https://x.test/p/{title}");
    expect(fixed.warnings).toBeUndefined();
    expect(await raw(e.id)).toStrictEqual({ title: "A", sku: "c" });
  });

  it("a rename D1 refuses changes nothing and says so", async () => {
    await createCollection(admin(), { name: "products", fields: [{ name: "name", type: "text" }] });
    const e = await createEntry(admin(), "products", { data: { name: "A" } });
    const failing = (err: unknown) => {
      const ctx = admin();
      const db = ctx.db;
      ctx.db = new Proxy(db, {
        get(t, p) {
          if (p === "batch") return () => Promise.reject(err);
          const v = Reflect.get(t, p) as unknown;
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
      return ctx;
    };
    const def = { fields: [{ name: "title", type: "text", renamedFrom: "name" }] };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const p = expect(updateCollection(failing(new Error("D1_ERROR: exceeded the time limit")), "products", def)).rejects;
    await p.toMatchObject({ code: "payload_too_large", message: "The update did not finish in one database batch, so nothing was changed" });
    await p.toMatchObject({ hint: expect.stringContaining("allowRemove") });
    await p.toMatchObject({ hint: expect.stringContaining("update_entry") });
    // The original error stays diagnosable in the logs.
    expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: "D1_ERROR: exceeded the time limit" }));
    logged.mockRestore();
    await expect(updateCollection(failing(unavailable(false)), "products", def)).rejects.toMatchObject({ code: "unavailable" });
    expect(await storedFields("products")).toStrictEqual([{ name: "name", type: "text" }]);
    expect(await raw(e.id)).toStrictEqual({ name: "A" });
  });
});

describe("removing a field that holds values (allowRemove)", () => {
  const stored = async (id: string) =>
    JSON.parse((await env.DB.prepare("SELECT data FROM entries WHERE id = ?").bind(id).first<{ data: string }>())!.data) as unknown;
  const storedFields = async (name: string) =>
    JSON.parse((await env.DB.prepare("SELECT fields FROM collections WHERE name = ?").bind(name).first<{ fields: string }>())!.fields) as unknown;
  const title = { name: "title", type: "text" };
  const body = { name: "body", type: "text" };
  const setup = async () => {
    await createCollection(admin(), { name: "posts", fields: [title, body] });
    const a = await createEntry(admin(), "posts", { data: { title: "A", body: "x" } });
    const b = await createEntry(admin(), "posts", { data: { title: "B", body: "y" } });
    await trashEntry(admin(), "posts", b.id);
    await createEntry(admin(), "posts", { data: { title: "C" } });
    return { a, b };
  };

  it("removing a field that holds values is refused", async () => {
    await setup();
    await expect(updateCollection(admin(), "posts", { fields: [title] })).rejects.toMatchObject({
      code: "conflict", status: 409,
      message: "Removing fields that hold values: body (2 entries)",
      hint: expect.stringMatching(/renamedFrom[\s\S]*allowRemove/),
    });
    expect(await storedFields("posts")).toStrictEqual([title, body]);
  });

  it("one entry is counted as 1 entry, and several fields are listed together", async () => {
    await createCollection(admin(), { name: "posts", fields: [title, body, { name: "note", type: "text" }] });
    await createEntry(admin(), "posts", { data: { title: "A", body: "x", note: "n" } });
    await expect(updateCollection(admin(), "posts", { fields: [title] })).rejects.toMatchObject({
      message: "Removing fields that hold values: body (1 entry), note (1 entry)",
      hint: expect.stringContaining('allowRemove: ["body","note"]'),
    });
  });

  it("the count of entries is written with thousands separators, as in the warnings", async () => {
    const c = await createCollection(admin(), { name: "posts", fields: [title, body] });
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1233) " +
      "INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) " +
      "SELECT printf('e_%012d', i), ?, 'draft', json_object('title', 'T', 'body', 'b'), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z' FROM n",
    ).bind(c.id).run();
    await expect(updateCollection(admin(), "posts", { fields: [title] })).rejects.toMatchObject({
      message: "Removing fields that hold values: body (1,234 entries)",
    });
  });

  it("allowRemove confirms; the values are deleted and do not come back with a field of the same name", async () => {
    const { a } = await setup();
    const c = await updateCollection(admin(), "posts", { fields: [title], allowRemove: ["body"] });
    expect(c.fields).toStrictEqual([title]);
    expect(await storedFields("posts")).toStrictEqual([title]);
    expect(c).not.toHaveProperty("allowRemove");
    expect(await stored(a.id)).toStrictEqual({ title: "A" });
    await updateCollection(admin(), "posts", { fields: [title, body] });
    expect((await getEntryRecord(admin(), "posts", a.id)).data).toStrictEqual({ title: "A" });
  });

  it("a field without values is removed without allowRemove; a stored JSON null counts as no value and is cleared", async () => {
    await createCollection(admin(), { name: "posts", fields: [title, body, { name: "note", type: "json" }] });
    const e = await createEntry(admin(), "posts", { data: { title: "A" } });
    await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.note', json('null')) WHERE id = ?").bind(e.id).run();
    const c = await updateCollection(admin(), "posts", { fields: [title] });
    expect(c.fields).toStrictEqual([title]);
    expect(c.removed).toBeUndefined();
    expect(await stored(e.id)).toStrictEqual({ title: "A" });
    const { n } = (await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_revisions WHERE entry_id = ?").bind(e.id).first<{ n: number }>())!;
    expect(n).toBe(0);
  });

  it("a field renamed away is not a removal", async () => {
    await setup();
    const c = await updateCollection(admin(), "posts", { fields: [title, { name: "text", type: "text", renamedFrom: "body" }] });
    expect(c.renamed).toStrictEqual([{ from: "body", to: "text", entries: 2 }]);
  });

  it("nested: a list's removed sub-field", async () => {
    const items = (...subs: string[]) => ({ name: "items", type: "list", fields: subs.map((n) => ({ name: n, type: "text" })) });
    await createCollection(admin(), { name: "shop", fields: [title, items("name", "sku")] });
    const e = await createEntry(admin(), "shop", { data: { title: "A", items: [{ name: "n1" }, { name: "n2", sku: "S" }] } });
    await createEntry(admin(), "shop", { data: { title: "B", items: [{ name: "n3" }] } });
    const empty = await createEntry(admin(), "shop", { data: { title: "C", items: [{ name: "n4" }] } });
    await env.DB.prepare("UPDATE entries SET data = json_set(data, '$.items[0].sku', json('null')) WHERE id = ?").bind(empty.id).run();
    await expect(updateCollection(admin(), "shop", { fields: [title, items("name")] })).rejects.toMatchObject({
      code: "conflict", message: "Removing fields that hold values: items.sku (1 entry)",
      hint: expect.stringContaining("allowRemove"),
    });
    // Naming the list is not naming the sub-field.
    await expect(updateCollection(admin(), "shop", { fields: [title, items("name")], allowRemove: ["items"] }))
      .rejects.toMatchObject({ code: "conflict" });
    const c = await updateCollection(admin(), "shop", { fields: [title, items("name")], allowRemove: ["items.sku"] });
    expect((c.fields[1] as { fields: unknown[] }).fields).toHaveLength(1);
    expect(await stored(e.id)).toStrictEqual({ title: "A", items: [{ name: "n1" }, { name: "n2" }] });
    expect(await stored(empty.id)).toStrictEqual({ title: "C", items: [{ name: "n4" }] });
  });

  it("a list renamed in the same update still checks its removed sub-fields, and a removed list counts as a field", async () => {
    const items = (name: string, ...subs: string[]) => ({ name, type: "list", fields: subs.map((n) => ({ name: n, type: "text" })) });
    await createCollection(admin(), { name: "shop", fields: [title, items("items", "name", "sku")] });
    await createEntry(admin(), "shop", { data: { title: "A", items: [{ name: "n", sku: "S" }] } });
    await expect(updateCollection(admin(), "shop", { fields: [title, { ...items("lines", "name"), renamedFrom: "items" }] }))
      .rejects.toMatchObject({ message: "Removing fields that hold values: items.sku (1 entry)" });
    await expect(updateCollection(admin(), "shop", { fields: [title] }))
      .rejects.toMatchObject({ message: "Removing fields that hold values: items (1 entry)" });
  });

  it("allowRemove naming a field that is not removed is ignored; a field that is not an array is refused", async () => {
    await setup();
    const c = await updateCollection(admin(), "posts", { label: "L", allowRemove: ["body", "nope", "a.b"] });
    expect(c.fields).toStrictEqual([title, body]);
    expect(c.label).toBe("L");
    // Naming one field does not confirm another.
    await expect(updateCollection(admin(), "posts", { fields: [], allowRemove: ["nope"] })).rejects.toMatchObject({ code: "conflict" });
    for (const bad of ["body", { body: true }, [1], null]) {
      await expect(updateCollection(admin(), "posts", { fields: [title], allowRemove: bad })).rejects.toMatchObject({
        code: "validation_failed", issues: [expect.objectContaining({ path: "allowRemove" })],
      });
    }
    expect(await storedFields("posts")).toStrictEqual([title, body]);
  });

  it("removing a field href uses is refused unless href changes in the same update", async () => {
    const href = "https://x.test/p/{body}";
    await createCollection(admin(), { name: "posts", href, fields: [title, body] });
    const a = await createEntry(admin(), "posts", { data: { title: "A", body: "x" } });
    const message = "href uses {body}, and this update removes that field: change or clear href in the same update";
    await expect(updateCollection(admin(), "posts", { fields: [title], allowRemove: ["body"] })).rejects.toMatchObject({
      code: "validation_failed", message: "Invalid collection definition", issues: [{ path: "href", message, received: href }],
    });
    expect(await storedFields("posts")).toStrictEqual([title, body]);
    expect(await stored(a.id)).toStrictEqual({ title: "A", body: "x" });
    const cleared = await updateCollection(admin(), "posts", { href: null, fields: [title], allowRemove: ["body"] });
    expect(cleared.href).toBeNull();
    expect(await stored(a.id)).toStrictEqual({ title: "A" });
    await createCollection(admin(), { name: "other", href: "https://x.test/o/{slug}", fields: [title, body] });
    expect((await updateCollection(admin(), "other", { fields: [title] })).warnings).toBeUndefined();
  });

  it("renameStatements refuses names that are not field names", () => {
    expect(() => renameStatements(env.DB, "c_x", "a", "b'); --")).toThrow("Unsafe field name");
    expect(() => renameStatements(env.DB, "c_x", "a b", "c")).toThrow("Unsafe field name");
  });
});

describe("title field warning", () => {
  const warning = (name: string) =>
    `Collection "${name}" has no field named "title": the page title (data-document-title), og:title, the built-in markup's heading, feed item titles and the names in the trash, revisions and activity log use "title" (without it, the slug or the id). ` +
    `To use them, rename the headline field in collections update: { "name": "title", "renamedFrom": "<its name>", … }.`;

  it("a collection without a title field gets a warning", async () => {
    const list = await createCollection(admin(), { name: "products", fields: [{ name: "name", type: "text" }] });
    expect(list.warnings).toStrictEqual([warning("products")]);
    const single = await createCollection(admin(), { name: "site", kind: "single", fields: [{ name: "heading", type: "text" }] });
    expect(single.warnings).toStrictEqual([warning("site")]);
    // An update warns only when it changes the fields.
    const u = await updateCollection(admin(), "products", { label: "Products" });
    expect(u).not.toHaveProperty("warnings");
    const added = await updateCollection(admin(), "site", { fields: [{ name: "heading", type: "text" }, { name: "lead", type: "text" }] });
    expect(added.warnings).toStrictEqual([warning("site")]);
  });

  it("a private collection gets no warning: no page shows it", async () => {
    const inbox = await createCollection(admin(), { name: "inquiries", public: false, fields: [{ name: "email", type: "text" }] });
    expect(inbox).not.toHaveProperty("warnings");
    const u = await updateCollection(admin(), "inquiries", { fields: [{ name: "email", type: "text" }, { name: "note", type: "text" }] });
    expect(u).not.toHaveProperty("warnings");    // Made public, it can be on a page: now it is told.
    const opened = await updateCollection(admin(), "inquiries", { public: true });
    expect(opened.warnings).toStrictEqual([warning("inquiries")]);
  });

  it("a title field of any type, or one renamed to title, clears the warning", async () => {
    const c = await createCollection(admin(), { name: "pages", fields: [{ name: "title", type: "textarea" }] });
    expect(c).not.toHaveProperty("warnings");
    await createCollection(admin(), { name: "products", fields: [{ name: "name", type: "text" }] });
    const u = await updateCollection(admin(), "products", { fields: [{ name: "title", type: "text", renamedFrom: "name" }] });
    expect(u).not.toHaveProperty("warnings");
  });

  it("only top-level fields count: a title inside a list does not", async () => {
    const c = await createCollection(admin(), {
      name: "menus", fields: [{ name: "items", type: "list", fields: [{ name: "title", type: "text" }] }],
    });
    expect(c.warnings).toStrictEqual([warning("menus")]);
  });
});

describe("markdown inside a list (0.24.0)", () => {
  const faq = (answer = "markdown") => [{ name: "items", type: "list", fields: [{ name: "q", type: "text" }, { name: "a", type: answer }] }];

  it("a new definition is refused at the child's type: lists do not render Markdown to HTML", async () => {
    await expect(createCollection(admin(), { name: "faq", kind: "single", fields: faq() })).rejects.toMatchObject({
      code: "validation_failed",
      issues: [expect.objectContaining({ path: "fields[0].fields[1].type", expected: expect.stringContaining("textarea") })],
    });
    await expect(createCollection(admin(), { name: "faq", kind: "single", fields: faq("textarea") })).resolves.toBeTruthy();
  });

  it("a definition made before 0.24.0 keeps working: imported as it is, updated while it keeps the field, refused only for a new one", async () => {
    const dump = { format: "femtocms-export", version: 1, exportedAt: "2026-12-01T00:00:00.000Z", site: "old",
      collections: [{ name: "faq", kind: "single", fields: faq() }], entries: [], media: [], users: [], keys: [] };
    await importData(admin(), { data: dump as never });
    expect((await getCollection(admin(), "faq")).fields).toEqual(faq());
    await expect(updateCollection(admin(), "faq", { description: "Questions" })).resolves.toBeTruthy();
    const kept = [{ ...faq()[0], fields: [...faq()[0]!.fields, { name: "note", type: "text" }] }];
    await expect(updateCollection(admin(), "faq", { fields: kept })).resolves.toBeTruthy();
    const added = [{ ...kept[0], fields: [...kept[0]!.fields, { name: "more", type: "markdown" }] }];
    await expect(updateCollection(admin(), "faq", { fields: added })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "fields[0].fields[3].type" })],
    });
  });
});

describe("an index 0.23 allowed on a multiple field (0.24.0)", () => {
  const tag = { name: "tag", fields: [{ name: "title", type: "text" }] };
  const stale = [
    { name: "title", type: "text" },
    { name: "tags", type: "reference", collection: "tag", multiple: true, index: true },
    { name: "code", type: "text", index: { sort: "tags" } },
  ];
  const cleaned = [{ name: "title", type: "text" }, { name: "tags", type: "reference", collection: "tag", multiple: true }, { name: "code", type: "text" }];
  /** A definition as 0.23 stored it (create refuses it now). */
  const store023 = async () => {
    await createCollection(admin(), tag);
    await createCollection(admin(), { name: "post", fields: cleaned });
    await env.DB.prepare("UPDATE collections SET fields = ? WHERE name = 'post'").bind(JSON.stringify(stale)).run();
  };

  it("a new definition is still refused", async () => {
    await createCollection(admin(), tag);
    await expect(createCollection(admin(), { name: "post", fields: stale })).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("an update that sends the fields back drops the dead indexes; adding one is refused", async () => {
    await store023();
    await updateCollection(admin(), "post", { fields: stale });
    expect((await getCollection(admin(), "post")).fields).toEqual(cleaned);
    await env.DB.prepare("UPDATE collections SET fields = ? WHERE name = 'post'").bind(JSON.stringify(stale)).run();
    await expect(updateCollection(admin(), "post", { description: "Posts" })).resolves.toBeTruthy();
    await expect(updateCollection(admin(), "post", { fields: [...cleaned.slice(0, 2), { name: "code", type: "text" }, { name: "more", type: "image", multiple: true, index: true }] }))
      .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "fields[3].index" })] });
  });

  it("an update that changes an index to name a multiple field is refused, not dropped; resending the stored one is accepted", async () => {
    await createCollection(admin(), tag);
    const base = [
      { name: "tags", type: "reference", collection: "tag", multiple: true },
      { name: "cat", type: "text", index: true },
    ];
    await createCollection(admin(), { name: "post", fields: base });
    await expect(updateCollection(admin(), "post", { fields: [base[0], { name: "cat", type: "text", index: { sort: "tags" } }] }))
      .rejects.toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "fields[1].index.sort" })] });
    const stored023 = [base[0], { name: "cat", type: "text", index: { sort: "tags" } }];
    await env.DB.prepare("UPDATE collections SET fields = ? WHERE name = 'post'").bind(JSON.stringify(stored023)).run();
    await updateCollection(admin(), "post", { fields: stored023 });
    expect((await getCollection(admin(), "post")).fields).toEqual([base[0], { name: "cat", type: "text" }]);
  });

  it("export then import (what deploy does with local content) goes through and drops them", async () => {
    await store023();
    const dump = await exportData(admin());
    await resetSite(admin());
    await emptyTrash(admin());
    await importData(admin(), { data: dump });
    expect((await getCollection(admin(), "post")).fields).toEqual(cleaned);
  });
});

describe("a collection that owns private files", () => {
  it("a collection that owns private files, live or in the trash, cannot be made public", async () => {
    const s = await privateSite();
    const res = await api("PATCH", "/api/collections/quotes", { key: K, body: { public: true } });
    expect(res.status).toBe(409);
    expect((await json(res)).error.message).toBe('Collection "quotes" owns 1 private file, so it cannot be made public');
    await trashMediaMany(ctxOf("owner"), [s.quotePdf], { force: true });
    expect((await api("PATCH", "/api/collections/quotes", { key: K, body: { public: true } })).status).toBe(409);
    await restoreFromTrash(ctxOf("owner"), s.quotePdf);
    await api("PATCH", `/api/media/${s.quotePdf}`, { key: K, body: { private: false } });
    expect((await api("PATCH", "/api/collections/quotes", { key: K, body: { public: true } })).status).toBe(200);
  });

  it("the guard refuses the switch when a private file lands after the count", async () => {
    await privateSite();
    await expect(env.DB.batch([privateFilesGuard(env.DB, "quotes")])).rejects.toThrow(/owns_private_files/);
    await expect(env.DB.batch([privateFilesGuard(env.DB, "staff")])).resolves.toBeDefined();
  });
});

describe("restricted collections", () => {
  const def = { name: "hr-files", fields: [{ name: "title", type: "text" }] };
  const logged = async () =>
    (await env.DB.prepare("SELECT detail FROM activity WHERE action = 'collection.update' ORDER BY id").all<{ detail: string }>()).results.map((r) => JSON.parse(r.detail));

  it("restricted is stored, answered and logged", async () => {
    expect((await createCollection(admin(), { ...def, restricted: true })).restricted).toBe(true);
    expect((await getCollection(admin(), "hr-files")).restricted).toBe(true);
    expect((await createCollection(admin(), { name: "plain", fields: [] })).restricted).toBe(false);
    expect((await listCollections(admin())).map((c) => [c.name, c.restricted]).sort()).toEqual([["hr-files", true], ["plain", false]]);
    await expect(createCollection(admin(), { name: "bad", restricted: "yes", fields: [] })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "restricted" })],
    });
    await expect(updateCollection(admin(), "plain", { restricted: 1 })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "restricted" })],
    });
    expect((await updateCollection(admin(), "plain", { restricted: true })).restricted).toBe(true);
    expect((await getCollection(admin(), "plain")).restricted).toBe(true);
    await updateCollection(admin(), "plain", { restricted: true }); // the same value again changes and logs nothing
    await updateCollection(admin(), "plain", { restricted: false });
    expect(await logged()).toEqual([{ changed: ["restricted"] }, { changed: ["restricted"] }]);
  });

  describe("switching it warns with the users that lose or gain \"*\"", () => {
    const seed = async () => {
      await seedUser("u_sato", "sato", { "*": "reader" });
      await seedUser("u_ito", "ito", { "*": "editor" });
      await seedUser("u_mgr", "mgr", { "*": "manager" });
      await seedUser("u_hr", "hr", { "*": "reader", "hr-files": "editor" });
      await seedUser("u_form", "form", { inquiries: "submitter" });
      await seedUser("u_gone", "gone", { "*": "reader" });
      await env.DB.prepare("UPDATE users SET removed_at = ? WHERE id = 'u_gone'").bind("2026-12-02T00:00:00.000Z").run();
    };

    it("names them sorted, and says nothing when nothing changes", async () => {
      await createCollection(admin(), def);
      await seed();
      const on = await updateCollection(admin(), "hr-files", { restricted: true });
      expect(on.warnings).toEqual([
        'restricted: 2 users read "hr-files" only through "*" and no longer reach it: ito, sato. Give them an entry (users update <name> --roles ...,hr-files=<role>) if they should.',
      ]);
      const off = await updateCollection(admin(), "hr-files", { restricted: false });
      expect(off.warnings).toEqual(['restricted off: 2 users now reach "hr-files" through "*": ito, sato.']);
      // An update that does not change restricted never warns.
      expect((await updateCollection(admin(), "hr-files", { label: "HR" })).warnings).toBeUndefined();
      await updateCollection(admin(), "hr-files", { restricted: true });
      expect((await updateCollection(admin(), "hr-files", { restricted: true, label: "HR files" })).warnings).toBeUndefined();
    });

    it("says one user in the singular", async () => {
      await createCollection(admin(), def);
      await seedUser("u_sato", "sato", { "*": "reader" });
      expect((await updateCollection(admin(), "hr-files", { restricted: true })).warnings).toEqual([
        'restricted: 1 user reads "hr-files" only through "*" and no longer reaches it: sato. Give them an entry (users update <name> --roles ...,hr-files=<role>) if they should.',
      ]);
      expect((await updateCollection(admin(), "hr-files", { restricted: false })).warnings).toEqual(['restricted off: 1 user now reaches "hr-files" through "*": sato.']);
    });

    it("names at most 20, then how many more", async () => {
      await createCollection(admin(), def);
      const names = Array.from({ length: 23 }, (_, i) => `user${String(i).padStart(2, "0")}`);
      for (const [i, n] of names.entries()) await seedUser(`u_${n}`, n, { "*": (["reader", "contributor", "editor"] as const)[i % 3]! });
      const first20 = names.slice(0, 20).join(", ");
      expect((await updateCollection(admin(), "hr-files", { restricted: true })).warnings).toEqual([
        `restricted: 23 users read "hr-files" only through "*" and no longer reach it: ${first20} and 3 more. Give them an entry (users update <name> --roles ...,hr-files=<role>) if they should.`,
      ]);
      expect((await updateCollection(admin(), "hr-files", { restricted: false })).warnings).toEqual([
        `restricted off: 23 users now reach "hr-files" through "*": ${first20} and 3 more.`,
      ]);
    });

    it("has no warning when only users with an entry, managers and submitters are around", async () => {
      await createCollection(admin(), def);
      await seedUser("u_mgr", "mgr", { "*": "manager" });
      await seedUser("u_hr", "hr", { "*": "reader", "hr-files": "editor" });
      await seedUser("u_form", "form", { inquiries: "submitter" });
      expect((await updateCollection(admin(), "hr-files", { restricted: true })).warnings).toBeUndefined();
      expect((await updateCollection(admin(), "hr-files", { restricted: false })).warnings).toBeUndefined();
    });
  });
});
