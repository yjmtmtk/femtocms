import { SELF, env } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as collectionsModule from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { bootstrapSql } from "../src/core/key-format";
import { createKey } from "../src/core/keys";
import { PRESETS, type Permission } from "../src/core/permissions";
import { fixtures } from "./fixtures/images";

const K = "fcms_admin_" + "a".repeat(32);
const NOW = "2026-11-26T00:00:00.000Z";
const SITE = "dev-site";

const news = {
  name: "news",
  fields: [{ name: "title", type: "text", required: true, description: "見出し" }, { name: "body", type: "markdown" }],
};
const site = { name: "site", kind: "single", fields: [{ name: "title", type: "text" }] };

const clients: Client[] = [];
async function connect(key: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://cms.test/mcp"), {
    fetch: (input, init) => SELF.fetch(input as string, init),
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = any;
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as Out;
const errorOf = (r: Out) => JSON.parse(r.content[0].text).error;

const post = (key: string | undefined, body: unknown = {}) =>
  SELF.fetch("https://cms.test/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify(body),
  });

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, "test", NOW));
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  vi.restoreAllMocks();
});

describe("authentication", () => {
  it("no key gives 401 (WWW-Authenticate: Bearer)", async () => {
    const res = await SELF.fetch("https://cms.test/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect((await res.json() as Out).error.code).toBe("unauthorized");
  });
  it("an invalid key also gives 401", async () => {
    const res = await post("fcms_admin_" + "z".repeat(32));
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });
  it("a read key gives 403 (no tools are shown)", async () => {
    const { key } = await createKey(createCtx(env, "https://cms.test", "admin"), { name: "reader", role: "read" });
    const res = await post(key, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
    expect((await res.json() as Out).error.code).toBe("forbidden");
  });
  it("GET / DELETE give 405 (stateless, so there is no SSE and no session end)", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await SELF.fetch("https://cms.test/mcp", {
        method, headers: { Authorization: `Bearer ${K}`, Accept: "text/event-stream" },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
    // Unauthenticated callers learn nothing about the method handling.
    expect((await SELF.fetch("https://cms.test/mcp")).status).toBe(401);
  });
});

describe("tool list", () => {
  it("all tools exist, destructive ones have destructiveHint, and the site name is in the description", async () => {
    const client = await connect(K);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names.sort()).toEqual([
      "create_collection", "create_entry", "create_key", "delete_collection", "delete_entry", "delete_media",
      "delete_permanently", "empty_trash", "export_data", "get_collection", "get_entry", "get_preview_url", "get_revision",
      "import_data", "list_collections", "list_entries", "list_keys", "list_media", "list_revisions", "list_trash", "publish_entry",
      "request_review", "reset_site", "restore_from_trash", "restore_revision", "revoke_key", "unpublish_entry", "update_collection", "update_entry",
      "update_media", "upload_media", "withdraw_review",
    ]);
    const tool = (n: string) => tools.find((t) => t.name === n)!;
    for (const n of ["empty_trash", "delete_permanently", "reset_site", "import_data", "delete_entry", "delete_collection", "delete_media", "revoke_key"]) {
      expect(tool(n).annotations?.destructiveHint, n).toBe(true);
    }
    for (const n of ["create_collection", "update_collection", "create_entry", "update_entry", "publish_entry", "unpublish_entry", "upload_media", "update_media", "get_preview_url", "restore_from_trash", "restore_revision", "create_key"]) {
      expect(tool(n).annotations?.destructiveHint, n).toBe(false);
    }
    for (const n of ["list_collections", "get_collection", "list_entries", "get_entry", "list_media", "list_trash", "list_keys", "export_data"]) {
      expect(tool(n).annotations?.readOnlyHint, n).toBe(true);
    }
    for (const n of ["empty_trash", "delete_permanently", "reset_site", "import_data"]) {
      expect(tool(n).description, n).toContain(`Set confirm to the site name: "${SITE}"`);
    }
    for (const n of ["delete_entry", "delete_collection", "delete_media"]) {
      expect(tool(n).description, n).toContain("This moves the item to the trash. It can be restored with restore_from_trash.");
    }
    expect(tool("create_entry").description).toContain(
      'Before calling, call get_collection to see the fields and their descriptions. Entries are created as drafts unless status is "published". Required fields are only enforced when publishing.',
    );
    expect(tool("list_entries").description).toMatch(/default.*"published"/s);
    expect(tool("list_entries").description).toContain('"all" or "draft"');
    expect(Object.keys(tool("list_entries").inputSchema.properties ?? {})).not.toContain("expand");
    expect(tool("create_collection").description).not.toMatch(/reference/i);
  });

  it("every parameter has a description, and the server has instructions", async () => {
    const client = await connect(K);
    const { tools } = await client.listTools();
    for (const t of tools) {
      const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [p, schema] of Object.entries(props)) expect(schema.description, `${t.name}.${p}`).toBeTruthy();
      expect(t.description, t.name).toBeTruthy();
    }
    const instructions = client.getInstructions()!;
    expect(instructions).toMatch(/publishedAt,title.*data-fields/s);
    const desc = (tool: string, p?: string) => {
      const t = tools.find((x) => x.name === tool)!;
      return p ? ((t.inputSchema.properties as Record<string, { description: string }>)[p]!.description) : t.description!;
    };
    // read keys: published entries of every collection (non-public included), never drafts
    for (const d of [desc("create_key"), desc("create_key", "role")]) {
      expect(d).toMatch(/published entries of any collection/);
      expect(d).not.toMatch(/read drafts/);
    }
    expect(desc("upload_media", "mimeType")).toMatch(/base64 uploads only/);
    expect(instructions).toContain("list_collections");
    expect(instructions).toContain("get_preview_url");
    expect(instructions).toContain(`confirm = "${SITE}"`);
    expect(instructions).toContain("Production is created and updated by a person with `femtocms deploy`");
  });
});

describe("flow", () => {
  it("typical AI flow: create collection → create entry → preview → publish → list", async () => {
    const client = await connect(K);
    expect((await call(client, "create_collection", news)).structuredContent).toMatchObject({ name: "news" });
    const created = await call(client, "create_entry", { collection: "news", data: { title: "冬" } });
    expect(created.structuredContent).toMatchObject({ status: "draft" });
    const id = created.structuredContent.id;

    const hidden = await call(client, "list_entries", { collection: "news" });
    expect(hidden.structuredContent.total).toBe(0);
    expect((await call(client, "list_entries", { collection: "news", status: "draft" })).structuredContent.total).toBe(1);
    await call(client, "create_entry", { collection: "news", data: { title: "春" } });
    const ids = (r: { structuredContent: { items: { id: string }[] } }) => r.structuredContent.items.map((e) => e.id);
    const all = ids(await call(client, "list_entries", { collection: "news", status: "draft" }));
    expect(ids(await call(client, "list_entries", { collection: "news", status: "draft", after: all[0] }))).toEqual([all[1]]);
    expect(ids(await call(client, "list_entries", { collection: "news", status: "draft", before: all[1] }))).toEqual([all[0]]);

    const preview = await call(client, "get_preview_url", { collection: "news", id });
    expect(preview.structuredContent.url).toMatch(/^https:\/\/cms\.test\/preview\//);

    await call(client, "publish_entry", { collection: "news", id });
    const list = await call(client, "list_entries", { collection: "news" });
    expect(list.structuredContent.total).toBe(1);
    expect(JSON.parse(list.content[0].text)).toEqual(list.structuredContent);
    expect((await call(client, "unpublish_entry", { collection: "news", id })).structuredContent.status).toBe("draft");
  });

  it("a validation error is isError and issues can be read", async () => {
    const client = await connect(K);
    await call(client, "create_collection", news);
    const r = await call(client, "create_entry", { collection: "news", data: { titel: "x" } });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("data.titel");
    expect(errorOf(r)).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "data.titel" })] });
  });

  it("not_found and confirmation_required are isError with a hint", async () => {
    const client = await connect(K);
    expect(errorOf(await call(client, "get_collection", { name: "nope" }))).toMatchObject({ code: "not_found" });
    const r = await call(client, "empty_trash", { confirm: "wrong" });
    expect(r.isError).toBe(true);
    expect(errorOf(r)).toMatchObject({ code: "confirmation_required", hint: expect.stringContaining(SITE) });
  });

  it("an unexpected exception has code internal and does not leak details", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(collectionsModule, "listCollections").mockRejectedValue(new Error("secret db password"));
    const client = await connect(K);
    const r = await call(client, "list_collections");
    expect(r.isError).toBe(true);
    expect(errorOf(r)).toEqual({ code: "internal", message: "Internal error" });
    expect(r.content[0].text).not.toContain("secret");
    expect(spy).toHaveBeenCalled();
  });

  it("input that does not match the schema is isError (the tool is not run)", async () => {
    const client = await connect(K);
    const r = await call(client, "list_entries", { collection: "news", status: "bogus" });
    expect(r.isError).toBe(true);
  });

  it("single collection: create_entry acts as putSingle, and get_entry works without an id", async () => {
    const client = await connect(K);
    await call(client, "create_collection", site);
    const first = await call(client, "create_entry", { collection: "site", data: { title: "a" } });
    expect(first.structuredContent).toMatchObject({ data: { title: "a" }, status: "draft" });
    const second = await call(client, "create_entry", { collection: "site", data: { title: "b" }, status: "published" });
    expect(second.isError).toBeUndefined();
    expect(second.structuredContent).toMatchObject({ id: first.structuredContent.id, data: { title: "b" }, status: "published" });
    const got = await call(client, "get_entry", { collection: "site" });
    expect(got.structuredContent).toMatchObject({ id: first.structuredContent.id, data: { title: "b" } });
    expect((await call(client, "list_entries", { collection: "site" })).structuredContent.id).toBe(first.structuredContent.id);
  });

  it("create_entry accepts publishedAt (same as HTTP POST)", async () => {
    const client = await connect(K);
    await call(client, "create_collection", news);
    const r = await call(client, "create_entry", { collection: "news", data: { title: "t" }, status: "published", publishedAt: "2026-01-02T03:04:05Z" });
    expect(r.structuredContent.publishedAt).toBe("2026-01-02T03:04:05.000Z");
    const bad = await call(client, "create_entry", { collection: "news", data: { title: "t" }, publishedAt: "yesterday" });
    expect(errorOf(bad).issues[0].path).toBe("publishedAt");
  });

  it("get_entry without an id on a list collection gives bad_request", async () => {
    const client = await connect(K);
    await call(client, "create_collection", news);
    expect(errorOf(await call(client, "get_entry", { collection: "news" }))).toMatchObject({ code: "bad_request" });
  });

  it("update_entry merges data, and delete_entry sends the entry to the trash, from where restore_from_trash brings it back", async () => {
    const client = await connect(K);
    await call(client, "create_collection", news);
    const { id } = (await call(client, "create_entry", { collection: "news", data: { title: "a", body: "x" } })).structuredContent;
    const updated = await call(client, "update_entry", { collection: "news", id, data: { title: "b" }, slug: "bee" });
    expect(updated.structuredContent).toMatchObject({ slug: "bee", data: { title: "b", body: "x" } });
    expect((await call(client, "delete_entry", { collection: "news", id })).structuredContent).toEqual({ deleted: true, id });
    expect(errorOf(await call(client, "get_entry", { collection: "news", id }))).toMatchObject({ code: "not_found" });
    const trash = await call(client, "list_trash");
    expect(trash.structuredContent.items).toMatchObject([{ id, type: "entry" }]);
    await call(client, "restore_from_trash", { id });
    expect((await call(client, "get_entry", { collection: "news", id })).structuredContent.slug).toBe("bee");
  });

  it("permanent delete from the trash, emptying the trash and reset need confirm", async () => {
    const client = await connect(K);
    await call(client, "create_collection", news);
    const { id } = (await call(client, "create_entry", { collection: "news", data: { title: "a" } })).structuredContent;
    await call(client, "delete_entry", { collection: "news", id });
    expect((await call(client, "delete_permanently", { id, confirm: "x" })).isError).toBe(true);
    expect((await call(client, "delete_permanently", { id, confirm: SITE })).structuredContent).toEqual({ deleted: true, id });
    expect((await call(client, "empty_trash", { confirm: SITE })).structuredContent).toEqual({ deleted: 0 });
    expect((await call(client, "reset_site", { confirm: "x" })).isError).toBe(true);
    expect((await call(client, "reset_site", { confirm: SITE })).structuredContent).toMatchObject({ trashed: expect.any(Number) });
  });

  it("update_collection / delete_collection / list_collections", async () => {
    const client = await connect(K);
    await call(client, "create_collection", news);
    expect((await call(client, "update_collection", { name: "news", patch: { label: "お知らせ" } })).structuredContent)
      .toMatchObject({ name: "news", label: "お知らせ" });
    expect((await call(client, "list_collections")).structuredContent.items).toMatchObject([{ name: "news" }]);
    expect((await call(client, "get_collection", { name: "news" })).structuredContent.fields[0]).toMatchObject({ description: "見出し" });
    expect((await call(client, "delete_collection", { name: "news" })).structuredContent).toEqual({ deleted: true, name: "news" });
    expect((await call(client, "list_collections")).structuredContent.items).toEqual([]);
  });

  it("keys: create (the plain key is shown only once), list and revoke; the last admin key cannot be revoked", async () => {
    const client = await connect(K);
    const created = (await call(client, "create_key", { name: "web", role: "read" })).structuredContent;
    expect(created.key).toMatch(/^fcms_read_/);
    const listed = (await call(client, "list_keys")).structuredContent.items;
    expect(listed).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain(created.key);
    expect((await call(client, "revoke_key", { id: created.info.id })).structuredContent).toMatchObject({ id: created.info.id });
    const admin = listed.find((k: Out) => k.role === "admin");
    expect((await call(client, "revoke_key", { id: admin.id })).isError).toBe(true);
  });

  it("export_data and import_data (merge / replace need confirm)", async () => {
    const client = await connect(K);
    await call(client, "create_collection", news);
    await call(client, "create_entry", { collection: "news", data: { title: "冬" }, slug: "winter", status: "published" });
    const exported = await call(client, "export_data");
    expect(exported.structuredContent.collections).toHaveLength(1);
    await call(client, "reset_site", { confirm: SITE });
    expect((await call(client, "import_data", { data: exported.structuredContent, mode: "replace" })).isError).toBe(true);
    const merged = await call(client, "import_data", { data: exported.structuredContent, mode: "merge" });
    expect(merged.structuredContent).toEqual({ collections: 1, entries: 1, media: 0 });
    expect((await call(client, "import_data", { data: exported.structuredContent, mode: "replace", confirm: SITE })).isError).toBeUndefined();
    expect((await call(client, "list_entries", { collection: "news" })).structuredContent.total).toBe(1);
  });
});

describe("media", () => {
  it("can be uploaded as base64, listed and deleted", async () => {
    const client = await connect(K);
    const base64 = btoa(String.fromCharCode(...fixtures.png));
    const m = (await call(client, "upload_media", { base64, filename: "p.png", alt: "x" })).structuredContent;
    expect(m).toMatchObject({ filename: "p.png", alt: "x", width: 1, url: expect.stringContaining("https://cms.test/media/") });
    expect((await call(client, "list_media")).structuredContent).toMatchObject({ total: 1, items: [{ id: m.id }] });
    expect((await call(client, "delete_media", { id: m.id })).structuredContent).toEqual({ deleted: true, id: m.id });
    expect((await call(client, "list_media")).structuredContent.total).toBe(0);
  });

  it("update_media can change alt (same as HTTP PATCH /api/media/:id)", async () => {
    const client = await connect(K);
    const m = (await call(client, "upload_media", { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "p.png" })).structuredContent;
    const r = await call(client, "update_media", { id: m.id, alt: "新しい説明" });
    expect(r.structuredContent).toMatchObject({ id: m.id, alt: "新しい説明", url: m.url });
    expect((await call(client, "list_media")).structuredContent.items[0].alt).toBe("新しい説明");
    expect(errorOf(await call(client, "update_media", { id: "m_000000000000", alt: "x" })).code).toBe("not_found");
  });

  it("upload_media and list_media do not fail even with a filename containing an unpaired surrogate", async () => {
    const client = await connect(K);
    const r = await call(client, "upload_media", { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "\ud800.png" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.url).toMatch(/\/%EF%BF%BD\.png$/);
    const list = await call(client, "list_media");
    expect(list.isError).toBeUndefined();
    expect(list.structuredContent.items[0].filename).toBe("\ufffd.png");
  });

  it("can be imported from a url (the external fetch is mocked)", async () => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      String(input).startsWith("https://img.test/")
        ? new Response(fixtures.png, { headers: { "Content-Type": "image/png" } })
        : real(input, init));
    const client = await connect(K);
    const r = await call(client, "upload_media", { url: "https://img.test/a/pic.png" });
    expect(r.structuredContent).toMatchObject({ filename: "pic.png", mimeType: "image/png" });
  });

  it("both url and base64, neither, or base64 without filename give bad_request", async () => {
    const client = await connect(K);
    for (const args of [{}, { url: "https://img.test/a.png", base64: "AA==", filename: "a.png" }, { base64: "AA==" }]) {
      const r = await call(client, "upload_media", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(errorOf(r).code).toBe("bad_request");
    }
  });

  it("a media id can be put into an image field and read back", async () => {
    const client = await connect(K);
    await call(client, "create_collection", { name: "pages", fields: [{ name: "hero", type: "image" }] });
    const m = (await call(client, "upload_media", { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "h.png" })).structuredContent;
    const e = await call(client, "create_entry", { collection: "pages", data: { hero: m.id } });
    expect(e.structuredContent.data.hero).toMatchObject({ id: m.id, url: m.url });
  });
});

describe("preview URL", () => {
  it("ttlSeconds must be an integer from 1 to 2592000 (same validation as HTTP)", async () => {
    const client = await connect(K);
    await call(client, "create_collection", news);
    const { id } = (await call(client, "create_entry", { collection: "news", data: { title: "a" } })).structuredContent;
    for (const ttlSeconds of [0, 2_592_001, 1.5, -1]) {
      const r = await call(client, "get_preview_url", { collection: "news", id, ttlSeconds });
      expect(r.isError, String(ttlSeconds)).toBe(true);
      expect(errorOf(r)).toMatchObject({ code: "validation_failed", issues: [expect.objectContaining({ path: "ttlSeconds" })] });
    }
    const ok = await call(client, "get_preview_url", { collection: "news", id, ttlSeconds: 60 });
    const secs = (Date.parse(ok.structuredContent.expiresAt) - Date.now()) / 1000;
    expect(secs).toBeGreaterThan(55);
    expect(secs).toBeLessThanOrEqual(60);
  });
});

describe("parity with HTTP", () => {
  const http = (path: string) =>
    SELF.fetch(`https://cms.test${path}`, { headers: { Authorization: `Bearer ${K}` } }).then((r) => r.json() as Promise<Out>);

  it("the same entry fetched through the API and get_entry matches exactly (including data and html)", async () => {
    const client = await connect(K);
    await call(client, "create_collection", {
      name: "posts",
      fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }, { name: "cover", type: "image" }],
    });
    const m = (await call(client, "upload_media", { base64: btoa(String.fromCharCode(...fixtures.png)), filename: "c.png", alt: "表紙" })).structuredContent;
    const { id } = (await call(client, "create_entry", {
      collection: "posts", slug: "hello", status: "published", data: { title: "やあ", body: "**太字** <script>x</script>", cover: m.id },
    })).structuredContent;
    const viaMcp = (await call(client, "get_entry", { collection: "posts", id })).structuredContent;
    const viaHttp = await http(`/api/posts/${id}`);
    expect(viaHttp.html.body).toContain("<strong>太字</strong>");
    expect(viaMcp).toEqual(viaHttp);
    expect((await call(client, "get_entry", { collection: "posts", id: "hello" })).structuredContent).toEqual(viaHttp);
  });

  it("list_entries matches the HTTP list (sort / filter / fields / limit / offset / status)", async () => {
    const client = await connect(K);
    await call(client, "create_collection", {
      name: "items", fields: [{ name: "title", type: "text" }, { name: "n", type: "number" }],
    });
    for (let i = 1; i <= 5; i++) {
      await call(client, "create_entry", { collection: "items", data: { title: `t${i}`, n: i }, status: i % 2 ? "published" : "draft" });
    }
    const viaMcp = (await call(client, "list_entries", {
      collection: "items", status: "all", sort: "-n", filter: { n: { gte: "2" } }, fields: ["title"], limit: 2, offset: 1,
    })).structuredContent;
    const viaHttp = await http("/api/items?status=all&sort=-n&filter[n][gte]=2&fields=title&limit=2&offset=1");
    expect(viaMcp).toEqual(viaHttp);
    expect(viaMcp).toMatchObject({ total: 4, limit: 2, offset: 1 });
    const defaults = (await call(client, "list_entries", { collection: "items" })).structuredContent;
    expect(defaults).toEqual(await http("/api/items"));
    expect(defaults.total).toBe(3);
  });
});

describe("member keys", () => {
  const origin = "https://cms.test";
  const memberKey = async (name: string, permissions: readonly Permission[]) =>
    (await createKey(createCtx(env, origin, "admin"), { name, role: "member", permissions })).key;
  const toolNames = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();

  const readTools = ["get_collection", "get_entry", "get_preview_url", "get_revision", "list_collections", "list_entries", "list_media", "list_revisions", "list_trash"];
  const adminOnly = [
    "create_collection", "create_key", "delete_collection", "delete_media", "delete_permanently", "empty_trash", "export_data",
    "import_data", "list_keys", "reset_site", "revoke_key", "update_collection",
  ];
  const contributorTools = [
    ...readTools, "create_entry", "delete_entry", "restore_from_trash", "update_entry", "request_review", "withdraw_review",
    "update_media", "upload_media", "restore_revision",
  ].sort();
  const editorTools = [...contributorTools, "publish_entry", "unpublish_entry"].sort();

  it("a contributor sees exactly its tools", async () => {
    const client = await connect(await memberKey("hanako", PRESETS.contributor));
    expect(await toolNames(client)).toEqual(contributorTools);
  });

  it("an editor sees exactly its tools, and an admin sees all of them", async () => {
    expect(await toolNames(await connect(await memberKey("ed", PRESETS.editor)))).toEqual(editorTools);
    expect(await toolNames(await connect(K))).toEqual([...editorTools, ...adminOnly].sort());
  });

  it("tools follow single permissions", async () => {
    const only = async (p: Permission) => toolNames(await connect(await memberKey(`k-${p}`, [p])));
    expect(await only("publish")).toEqual([
      ...readTools, "create_entry", "publish_entry", "unpublish_entry",
    ].sort());
    expect(await only("edit_published")).toEqual([
      ...readTools, "delete_entry", "restore_from_trash", "update_entry", "restore_revision",
    ].sort());
    expect(await only("edit_others")).toEqual([
      ...readTools, "delete_entry", "restore_from_trash", "update_entry", "request_review", "withdraw_review", "restore_revision",
    ].sort());
    expect(await only("upload_media")).toEqual([...readTools, "update_media", "upload_media"].sort());
  });

  it("a member with only upload_media can read revisions but has no restore_revision", async () => {
    const names = await toolNames(await connect(await memberKey("up", ["upload_media"])));
    expect(names).toContain("list_revisions");
    expect(names).toContain("get_revision");
    expect(names).not.toContain("restore_revision");
  });

  it("an editor lists, reads and restores a revision; a contributor cannot restore a published entry", async () => {
    const admin = await connect(K);
    await call(admin, "create_collection", news);
    const created = (await call(admin, "create_entry", { collection: "news", data: { title: "first" } })).structuredContent;
    await call(admin, "publish_entry", { collection: "news", id: created.id });
    await call(admin, "update_entry", { collection: "news", id: created.id, data: { title: "second" } });

    const editor = await connect(await memberKey("ed", PRESETS.editor));
    const listed = await call(editor, "list_revisions", { collection: "news", id: created.id });
    expect(listed.isError).toBeUndefined();
    expect(listed.structuredContent.items).toHaveLength(2); // the publish and the update each kept one
    const revisionId = listed.structuredContent.items[0].id;
    const got = await call(editor, "get_revision", { collection: "news", id: created.id, revisionId });
    expect(got.structuredContent).toMatchObject({ id: revisionId, entryId: created.id, data: { title: "first" } });

    const contributor = await connect(await memberKey("hanako", PRESETS.contributor));
    const denied = await call(contributor, "restore_revision", { collection: "news", id: created.id, revisionId });
    expect(denied.isError).toBe(true);
    expect(errorOf(denied).code).toBe("forbidden");

    const restored = await call(editor, "restore_revision", { collection: "news", id: created.id, revisionId });
    expect(restored.isError).toBeUndefined();
    expect(restored.structuredContent).toMatchObject({ id: created.id, status: "published", data: { title: "first" }, updatedBy: "ed" });
    expect((await call(editor, "list_revisions", { collection: "news", id: created.id })).structuredContent.items).toHaveLength(3);
  });

  it("instructions mention restore_revision only for keys that have it", async () => {
    const SENTENCE = "If an entry was overwritten by mistake, list_revisions and restore_revision bring back an earlier version. Restoring never changes whether the entry is published.";
    const READ_ONLY_NOTE = "list_revisions and get_revision show earlier versions of an entry; ask someone whose key can edit it to restore one.";
    const keys = [K, await memberKey("hanako", PRESETS.contributor), await memberKey("ed", PRESETS.editor),
      await memberKey("o", ["edit_others"]), await memberKey("fix", ["edit_published"])];
    for (const key of keys) {
      const text = (await connect(key)).getInstructions()!;
      expect(text).toContain(SENTENCE);
      expect(text).not.toContain(READ_ONLY_NOTE);
    }
    // publish alone cannot edit, so restore_revision is not registered for it and the instructions do not name it.
    const pub = await connect(await memberKey("pub", ["publish"]));
    expect(await toolNames(pub)).not.toContain("restore_revision");
    expect(pub.getInstructions()!).toContain(READ_ONLY_NOTE);
  });

  it("an upload_media-only member's instructions do not mention restore_revision", async () => {
    const text = (await connect(await memberKey("up", ["upload_media"]))).getInstructions()!;
    expect(text).not.toContain("restore_revision");
    expect(text).toContain("list_revisions and get_revision show earlier versions of an entry; ask someone whose key can edit it to restore one.");
  });

  it("a contributor's workflow: create, request review, shows up as pending; it cannot publish or edit others' drafts", async () => {
    const admin = await connect(K);
    await call(admin, "create_collection", news);
    const adminDraft = (await call(admin, "create_entry", { collection: "news", data: { title: "Boss draft" } })).structuredContent;

    const client = await connect(await memberKey("hanako", PRESETS.contributor));
    const created = await call(client, "create_entry", { collection: "news", data: { title: "Mine" } });
    expect(created.isError).toBeUndefined();
    const id = created.structuredContent.id;
    expect(created.structuredContent.reviewRequested).toBe(false);

    const requested = await call(client, "request_review", { collection: "news", id });
    expect(requested.structuredContent).toMatchObject({ id, status: "draft", reviewRequested: true });

    const pending = (await call(client, "list_entries", { collection: "news", status: "pending" })).structuredContent;
    expect(pending.items.map((e: Out) => e.id)).toEqual([id]);

    expect(await toolNames(client)).not.toContain("publish_entry");

    const foreign = await call(client, "update_entry", { collection: "news", id: adminDraft.id, data: { title: "Hijack" } });
    expect(foreign.isError).toBe(true);
    expect(errorOf(foreign).code).toBe("forbidden");

    const withdrawn = await call(client, "withdraw_review", { collection: "news", id });
    expect(withdrawn.structuredContent.reviewRequested).toBe(false);
    expect((await call(client, "list_entries", { collection: "news", status: "pending" })).structuredContent.items).toEqual([]);
  });

  it("an editor publishes a pending entry and the flag is cleared", async () => {
    const admin = await connect(K);
    await call(admin, "create_collection", news);
    const contributor = await connect(await memberKey("hanako", PRESETS.contributor));
    const id = (await call(contributor, "create_entry", { collection: "news", data: { title: "T" } })).structuredContent.id;
    await call(contributor, "request_review", { collection: "news", id });

    const editor = await connect(await memberKey("ed", PRESETS.editor));
    expect((await call(editor, "list_entries", { collection: "news", status: "pending" })).structuredContent.items).toHaveLength(1);
    const published = await call(editor, "publish_entry", { collection: "news", id });
    expect(published.structuredContent).toMatchObject({ status: "published", reviewRequested: false });
    expect((await call(editor, "list_entries", { collection: "news", status: "pending" })).structuredContent.items).toEqual([]);
  });

  it("a tool the key lacks is not found when called by name", async () => {
    const client = await connect(await memberKey("hanako", PRESETS.contributor));
    for (const [name, args] of [["create_key", { name: "x", role: "read" }], ["publish_entry", { collection: "news", id: "x" }]] as const) {
      const r = await call(client, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text, name).toMatch(/not found/i);
    }
  });

  it("member instructions: a contributor cannot publish, an editor reviews pending, the admin sees status \"pending\"", async () => {
    const contributor = (await connect(await memberKey("hanako", PRESETS.contributor))).getInstructions()!;
    expect(contributor).toContain("request_review");
    expect(contributor).toContain("get_preview_url");
    expect(contributor).toMatch(/cannot publish/i);
    expect(contributor).not.toContain("create_collection");
    expect(contributor).not.toContain("delete_permanently");
    expect(contributor).toContain("Production is created and updated by a person with `femtocms deploy`");

    const editor = (await connect(await memberKey("ed", PRESETS.editor))).getInstructions()!;
    expect(editor).toMatch(/status "pending"/);
    expect(editor).toContain("publish_entry");
    expect(editor).not.toMatch(/cannot publish/i);

    const admin = (await connect(K)).getInstructions()!;
    expect(admin).toMatch(/status "pending"/);
    expect(admin).toContain("create_collection");
  });

  it("tool descriptions point only keys that can publish at publish_entry", async () => {
    const descOf = async (key: string) => {
      const { tools } = await (await connect(key)).listTools();
      return (tool: string, p?: string) => {
        const t = tools.find((x) => x.name === tool)!;
        return p ? (t.inputSchema.properties as Record<string, { description: string }>)[p]!.description : t.description!;
      };
    };
    const admin = await descOf(K);
    expect(admin("create_entry", "status")).toContain("Prefer draft, then get_preview_url, then publish_entry.");
    expect(admin("get_preview_url")).toContain("before you publish it");
    expect(admin("get_entry")).toMatch(/reviewRequested.*createdBy/s);
    expect(admin("list_keys")).toContain("permissions");

    const contributor = await descOf(await memberKey("hanako", PRESETS.contributor));
    expect(contributor("create_entry")).not.toMatch(/"published"|when publishing/);
    expect(contributor("create_entry")).toContain("Required fields are checked when the entry is published.");
    expect(admin("create_entry")).toContain("Required fields are only enforced when publishing.");
    expect(contributor("get_preview_url")).not.toMatch(/publish it/);
    expect(contributor("get_preview_url")).toContain("request_review");

    const editor = await descOf(await memberKey("ed", PRESETS.editor));
    expect(editor("create_entry", "status")).toContain("publish_entry");
    expect(editor("get_preview_url")).toContain("before you publish it");

    const fixer = await descOf(await memberKey("fixer", ["edit_published"]));
    expect(fixer("get_preview_url")).not.toMatch(/publish it|request_review/);
  });

  it("create_entry offers status \"published\" only to keys that can publish", async () => {
    const schemaOf = async (key: string) => {
      const { tools } = await (await connect(key)).listTools();
      return tools.find((x) => x.name === "create_entry")!.inputSchema.properties as Record<string, { enum?: string[] }>;
    };
    expect((await schemaOf(K)).status!.enum).toEqual(["draft", "published"]);
    expect((await schemaOf(await memberKey("ed", PRESETS.editor))).status!.enum).toEqual(["draft", "published"]);
    expect((await schemaOf(await memberKey("hanako", PRESETS.contributor))).status).toBeUndefined();
  });

  it("member instructions: preview and human approval come before request_review, like the invite", async () => {
    const contributor = (await connect(await memberKey("hanako", PRESETS.contributor))).getInstructions()!;
    const steps = contributor.split("\n").filter((l) => /^\d+\. /.test(l));
    const preview = steps.findIndex((l) => l.includes("get_preview_url"));
    const review = steps.findIndex((l) => l.includes("request_review"));
    expect(preview).toBeGreaterThan(-1);
    expect(review).toBeGreaterThan(preview);
    expect(steps[preview]).toMatch(/ask what to change/);
    expect(steps[review]).toMatch(/happy/);
    expect(steps[review]).toMatch(/publish/);
  });

  it("member instructions: steps are numbered without gaps, trash lines follow the permissions, published edits go live", async () => {
    const instructionsOf = async (name: string, permissions: readonly Permission[]) =>
      (await connect(await memberKey(name, permissions))).getInstructions()!;
    const stepNumbers = (text: string) => text.split("\n").filter((l) => /^\d+\. /.test(l)).map((l) => parseInt(l, 10));

    const contributor = await instructionsOf("hanako", PRESETS.contributor);
    const editor = await instructionsOf("ed", PRESETS.editor);
    const others = await instructionsOf("other", ["edit_others"]);
    const fixer = await instructionsOf("fixer", ["edit_published"]);
    const publisher = await instructionsOf("pub", ["edit_published", "publish"]);
    for (const text of [contributor, editor, others, fixer, publisher, (await connect(K)).getInstructions()!]) {
      const n = stepNumbers(text);
      expect(n).toEqual(n.map((_, i) => i + 1));
    }

    expect(contributor).toContain("- delete published entries or restore them from the trash");
    expect(contributor).toContain("delete_entry moves the drafts this key created to the trash");
    expect(contributor).not.toMatch(/Deleting an entry \(delete_entry\)/);
    expect(editor).not.toContain("delete published entries or restore them");
    expect(editor).toContain("delete_entry moves drafts and published entries to the trash");
    expect(fixer).toContain("- delete entries or restore them from the trash");
    expect(fixer).not.toContain("delete_entry moves");

    const LIVE = "Edits to published entries go live immediately, so check them carefully before saving.";
    expect(fixer).toContain(LIVE);
    expect(publisher).not.toContain(LIVE);
    expect(editor).not.toContain(LIVE);
  });

  it("a read key is still rejected at /mcp", async () => {
    const { key } = await createKey(createCtx(env, origin, "admin"), { name: "reader", role: "read" });
    const res = await post(key, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(403);
  });

  it("create_key makes a member key", async () => {
    const admin = await connect(K);
    const created = (await call(admin, "create_key", { name: "hanako", role: "member", permissions: ["write_drafts"] })).structuredContent;
    expect(created.key).toMatch(/^fcms_member_/);
    expect(created.info.permissions).toEqual(["write_drafts"]);
    const bad = await call(admin, "create_key", { name: "x", role: "member" });
    expect(bad.isError).toBe(true);
    expect(errorOf(bad).code).toBe("validation_failed");
    const member = await connect(created.key);
    expect(await toolNames(member)).toContain("create_entry");
  });
});
