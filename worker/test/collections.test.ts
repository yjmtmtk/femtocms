import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx, requireConfirm } from "../src/core/context";
import { createCollection, getCollection, listCollections, updateCollection } from "../src/core/collections";
import { RESERVED_COLLECTION_NAMES } from "../src/core/ids";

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
it("openapi.json is no longer a reserved collection name", () => {
  expect(RESERVED_COLLECTION_NAMES).not.toContain("openapi.json");
  expect(RESERVED_COLLECTION_NAMES).toContain("media");
});
it("usage is a reserved collection name: creating it gives validation_failed", async () => {
  expect(RESERVED_COLLECTION_NAMES).toContain("usage");
  await expect(createCollection(admin(), { name: "usage", fields: [{ name: "title", type: "text" }] }))
    .rejects.toMatchObject({ code: "validation_failed" });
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
      code: "conflict", hint: expect.stringContaining("restore_from_trash") });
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

describe("basics", () => {
  it("the read role cannot create and gets forbidden (403)", async () => {
    const ctx = createCtx(env, "https://cms.test", "reader");
    await expect(createCollection(ctx, news)).rejects.toMatchObject({ code: "forbidden", status: 403 });
    await expect(listCollections(ctx)).resolves.toEqual([]);
  });
  it("requireConfirm gives confirmation_required without the site name", () => {
    expect(() => requireConfirm(admin(), undefined)).toThrow(expect.objectContaining({
      code: "confirmation_required", hint: expect.stringContaining(`"${env.SITE_NAME}"`) }));
    expect(() => requireConfirm(admin(), env.SITE_NAME)).not.toThrow();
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
