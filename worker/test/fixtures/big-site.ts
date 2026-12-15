import { env } from "cloudflare:test";
import { bootstrapSql } from "../../src/core/key-format";
import { app } from "../../src/index";

/** `${prefix}_` and `n` in base 36, padded to 12 digits: an id of the shape the Worker writes. */
export const id36 = (prefix: string, n: number): string => `${prefix}_${n.toString(36).padStart(12, "0")}`;

const exec = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

async function post(key: string, path: string, body: unknown): Promise<void> {
  const res = await app.request(`https://cms.test${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }, env, exec());
  if (res.status >= 300) throw new Error(`POST ${path}: ${res.status} ${await res.text()}`);
}

/** Inserts `rows` (objects) with `sql`, which reads them through json_each in chunks of 100. */
async function insertChunks(sql: string, rows: unknown[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 100) await env.DB.prepare(sql).bind(JSON.stringify(rows.slice(i, i + 100))).run();
}

const T0 = Date.UTC(2025, 0, 1);
const HOUR = 3_600_000;

/**
 * A site the size of the one the audit measured: 3,000 entries (20 categories, 2,900 posts, 79 pages, 1 single), 1,000
 * media, 5,000 revisions and 100 former slugs, written by SQL. Call it after the setup's table reset. The owner key `key`
 * is bootstrapped and fresh (its last-used touch is not due). Posts i in 2750..2849 are drafts, i >= 2850 are trashed, the
 * rest published; created = updated = published = 2025-01-01 + i x 3 h. `tie`: posts 0..999 share one `published_at`, the
 * newest of all, and keep their distinct `created_at`.
 */
export async function seedBigSite(key: string, opts?: { tie?: boolean }): Promise<{ posts: string; categories: string; pages: string }> {
  await env.DB.exec(await bootstrapSql(key, "2026-12-01T00:00:00.000Z"));
  await env.DB.prepare("UPDATE keys SET last_used_at = ?").bind(new Date().toISOString()).run();
  await post(key, "/api/collections", { name: "categories", fields: [{ name: "title", type: "text" }] });
  await post(key, "/api/collections", {
    name: "posts", href: "https://example.com/news/{slug}",
    fields: [
      { name: "title", type: "text", required: true }, { name: "sku", type: "text", unique: true },
      { name: "body", type: "markdown" }, { name: "image", type: "image" }, { name: "gallery", type: "image", multiple: true },
      { name: "category", type: "reference", collection: "categories" },
      { name: "tags", type: "select", multiple: true, options: ["a", "b", "c", "d"] },
      { name: "legacy", type: "text" },
    ],
  });
  await post(key, "/api/collections", { name: "pages", href: "https://example.com/{slug}", fields: [{ name: "title", type: "text" }, { name: "body", type: "markdown" }] });
  await post(key, "/api/collections", { name: "site", kind: "single", fields: [{ name: "title", type: "text" }] });
  const cid = async (name: string) => (await env.DB.prepare("SELECT id FROM collections WHERE name = ?").bind(name).first<{ id: string }>())!.id;
  const [categories, posts, pages, site] = [await cid("categories"), await cid("posts"), await cid("pages"), await cid("site")];

  // 1,000 media, hourly from 2026-01-01, one version each with its own md5.
  const media = Array.from({ length: 1000 }, (_, i) => ({
    id: id36("m", i), filename: `f${i}.png`, size: 1000 + i, created: new Date(Date.UTC(2026, 0, 1) + i * HOUR).toISOString(),
    md5: (i * 7919).toString(16).padStart(32, "0"),
  }));
  for (let i = 0; i < media.length; i += 200) {
    const chunk = JSON.stringify(media.slice(i, i + 200));
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO media (id, filename, mime_type, size, width, height, alt, created_at) SELECT json_extract(value, '$.id'), json_extract(value, '$.filename'), 'image/png', json_extract(value, '$.size'), 10, 10, '', json_extract(value, '$.created') FROM json_each(?)",
      ).bind(chunk),
      env.DB.prepare(
        "INSERT INTO media_versions (media_id, version, r2_key, filename, mime_type, size, width, height, created_at, md5) SELECT json_extract(value, '$.id'), 1, 'media/' || json_extract(value, '$.id'), json_extract(value, '$.filename'), 'image/png', json_extract(value, '$.size'), 10, 10, json_extract(value, '$.created'), json_extract(value, '$.md5') FROM json_each(?)",
      ).bind(chunk),
    ]);
  }

  // ~1.6 KB of Markdown with one media link.
  const body = (i: number) =>
    `# Post ${i}\n\n` + "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(20) +
    `\n\n![pic](/media/${id36("m", (i * 3) % 1000)}/a.png)\n\nMore text. ` + "Sed do eiusmod tempor incididunt ut labore. ".repeat(10);
  const at = (i: number) => new Date(T0 + i * 3 * HOUR).toISOString();
  const TIED = "2026-01-01T00:00:00.000Z"; // later than the newest post (2025-12-23)
  interface Row { id: string; c: string; slug: string | null; status: string; data: string; created: string; published: string | null; deleted: string | null }
  const rows: Row[] = [];
  for (let i = 0; i < 20; i++) {
    const t = new Date(T0 + i * 1000).toISOString();
    rows.push({ id: id36("e", 900000 + i), c: categories, slug: `cat-${i}`, status: "published", data: JSON.stringify({ title: `Cat ${i}` }), created: t, published: t, deleted: null });
  }
  for (let i = 0; i < 2900; i++) {
    const status = i >= 2750 && i < 2850 ? "draft" : "published";
    rows.push({
      id: id36("e", i), c: posts, slug: `post-${i}`, status,
      data: JSON.stringify({
        title: `Post ${i}`, sku: `SKU-${i}`, body: body(i), image: id36("m", i % 1000),
        gallery: [id36("m", (i + 1) % 1000), id36("m", (i + 2) % 1000)], category: id36("e", 900000 + (i % 20)),
        tags: [["a", "b", "c", "d"][i % 4]], legacy: i % 10 === 0 ? "old" : undefined,
      }),
      created: at(i), published: status === "draft" ? null : opts?.tie && i < 1000 ? TIED : at(i),
      deleted: i >= 2850 ? new Date().toISOString() : null,
    });
  }
  for (let i = 0; i < 79; i++) {
    const t = new Date(T0 + i * 1000).toISOString();
    rows.push({ id: id36("e", 800000 + i), c: pages, slug: `page-${i}`, status: "published", data: JSON.stringify({ title: `Page ${i}`, body: body(i) }), created: t, published: t, deleted: null });
  }
  rows.push({ id: id36("e", 700000), c: site, slug: null, status: "published", data: JSON.stringify({ title: "Site" }), created: new Date(T0).toISOString(), published: new Date(T0).toISOString(), deleted: null });
  await insertChunks(
    "INSERT INTO entries (id, collection_id, slug, status, data, created_at, updated_at, published_at, deleted_at, created_by, updated_by) " +
      "SELECT json_extract(value, '$.id'), json_extract(value, '$.c'), json_extract(value, '$.slug'), json_extract(value, '$.status'), json_extract(value, '$.data'), json_extract(value, '$.created'), json_extract(value, '$.created'), json_extract(value, '$.published'), json_extract(value, '$.deleted'), 'u_owner', 'u_owner' FROM json_each(?)",
    rows,
  );

  // 5,000 revisions: 5 for each of the first 1,000 posts.
  const revisions = [];
  for (let i = 0; i < 1000; i++) {
    for (let j = 0; j < 5; j++) revisions.push({ id: id36("r", i * 10 + j), e: id36("e", i), data: rows[20 + i]!.data, at: new Date(T0 + j * 1000).toISOString() });
  }
  await insertChunks(
    "INSERT INTO entry_revisions (id, entry_id, slug, status, data, authored_by, replaced_by, replaced_at) " +
      "SELECT json_extract(value, '$.id'), json_extract(value, '$.e'), NULL, 'published', json_extract(value, '$.data'), 'u_owner', 'u_owner', json_extract(value, '$.at') FROM json_each(?)",
    revisions,
  );

  // 100 former slugs.
  await insertChunks(
    "INSERT INTO entry_former_slugs (collection_id, slug, entry_id, replaced_at) " +
      "SELECT json_extract(value, '$.c'), json_extract(value, '$.slug'), json_extract(value, '$.e'), json_extract(value, '$.at') FROM json_each(?)",
    Array.from({ length: 100 }, (_, i) => ({ c: posts, slug: `old-post-${i}`, e: id36("e", i), at: new Date().toISOString() })),
  );

  return { posts, categories, pages };
}
