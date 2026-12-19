// The private-files test site (0.28.0): three collections, five users and four media items, shared by the tests of who may
// open a private file, serving, answers, writes, staff paths, uploads and the sweep.
import { env } from "cloudflare:test";
import { expect } from "vitest";
import { createCollection } from "../../src/core/collections";
import { createCtx, type Ctx } from "../../src/core/context";
import { createEntry } from "../../src/core/entries";
import { bootstrapSql } from "../../src/core/key-format";
import { createKey } from "../../src/core/keys";
import { uploadMedia } from "../../src/core/media";
import type { UserRole } from "../../src/core/roles";
import { fixtures } from "./images";
import { api, K } from "./ledger";
import { ORIGIN, seedUser, userCtx } from "./users";

const pdf = (text: string): Uint8Array => new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF\n`);
/** Two different small PDFs (both start with `%PDF-`). */
export const PDF = pdf("1 0 obj << /Type /Catalog >> endobj");
export const PDF2 = pdf("1 0 obj << /Type /Catalog /Lang (en) >> endobj");
/** A 1x1 PNG. */
export const PNG = fixtures.png;

const NOW = "2026-12-01T00:00:00.000Z";

/** The seeded users by name (id `u_<name>`), and the owner. */
const USERS: Record<string, { role: UserRole; collections: string[] | null }> = {
  owner: { role: "admin", collections: null },
  sae: { role: "editor", collections: ["applications"] },
  rui: { role: "reader", collections: ["quotes"] },
  ria: { role: "reader", collections: null },
  sam: { role: "submitter", collections: ["applications"] },
  hanako: { role: "contributor", collections: null },
};

/** The context of a seeded user (or of the owner), with its role and scope. */
export function ctxOf(name: string): Ctx {
  const u = USERS[name];
  if (!u) throw new Error(`No seeded user named ${name}`);
  return userCtx(u.role, `u_${name}`, name, u.collections);
}

/** A new key of a seeded user (or of the owner); privateSite must have run. */
export async function key(name: string): Promise<string> {
  if (!USERS[name]) throw new Error(`No seeded user named ${name}`);
  return (await createKey(ctxOf("owner"), `u_${name}`)).key;
}

/**
 * Uploads a file as admin (a PNG unless `bytes` is given; public unless `private`, the name of the collection it belongs to) with the clock `hoursAgo` hours back
 * (its created_at), then records `userId` as its uploader: for files a submitter or another user owns. `form` marks it a
 * form upload (`form_upload = 1`, as submitterUpload does); the mark is set at upload, whoever the uploader is today.
 */
export async function uploadAs(
  userId: string, opts: { private?: string; hoursAgo?: number; bytes?: Uint8Array; filename?: string; form?: boolean } = {},
): Promise<string> {
  const at = Date.now() - (opts.hoursAgo ?? 0) * 3600_000;
  const ctx: Ctx = { ...createCtx(env, ORIGIN, "admin"), now: () => new Date(at) };
  const m = await uploadMedia(ctx, { bytes: opts.bytes ?? PNG, filename: opts.filename ?? "upload.png" }, { private: opts.private });
  await env.DB.batch([
    env.DB.prepare("UPDATE media SET created_by = ?, form_upload = ? WHERE id = ?").bind(userId, opts.form === true ? 1 : 0, m.id),
    env.DB.prepare("UPDATE media_versions SET created_by = ? WHERE media_id = ?").bind(userId, m.id),
  ]);
  return m.id;
}

/** Creates a collection that is not public, with one `file` field, as an admin, and returns its name: the collection a private file belongs to. */
export async function privateCollection(name = "files"): Promise<string> {
  await createCollection(createCtx(env, ORIGIN, "admin"), { name, public: false, fields: [{ name: "file", type: "file" }] });
  return name;
}

/**
 * Bootstraps the owner key `K` (from ledger.ts) and, as the owner, creates:
 * - `applications` (private): `name` text, `cv` file (PDF only), `photos` image multiple, `docs` list of `{ doc: file }`;
 * - `quotes` (private): `title` text, `pdf` file;
 * - `news` (public): `title` text, `image` image, `body` markdown;
 * - `staff` (private): `name` text, `cv` file.
 * Users: `u_sae` editor [applications], `u_rui` reader [quotes], `u_ria` reader (no scope), `u_sam` submitter
 * [applications], `u_hanako` contributor. Media, all uploaded by the owner: `cv` (cv.pdf, private to `applications`) in the draft `app`,
 * `photo` (photo.png, private to `applications`) that nothing uses, public `pub` (pub.png) in the published `news` entry, and `quotePdf`
 * (quote.pdf, private to `quotes`) in the published `quote`.
 */
export async function privateSite(): Promise<{
  cv: string; photo: string; pub: string; quotePdf: string; app: string; quote: string; news: string;
}> {
  await env.DB.exec(await bootstrapSql(K, NOW));
  const owner = ctxOf("owner");
  await createCollection(owner, {
    name: "applications", public: false,
    fields: [
      { name: "name", type: "text" },
      { name: "cv", type: "file", accept: ["application/pdf"], maxSize: 100000 },
      { name: "photos", type: "image", multiple: true },
      { name: "docs", type: "list", fields: [{ name: "doc", type: "file" }] },
    ],
  });
  await createCollection(owner, {
    name: "quotes", public: false, fields: [{ name: "title", type: "text" }, { name: "pdf", type: "file" }],
  });
  await createCollection(owner, {
    name: "news", public: true,
    fields: [{ name: "title", type: "text" }, { name: "image", type: "image" }, { name: "body", type: "markdown" }],
  });
  await createCollection(owner, {
    name: "staff", public: false, fields: [{ name: "name", type: "text" }, { name: "cv", type: "file" }],
  });
  for (const [name, u] of Object.entries(USERS)) {
    if (name !== "owner") await seedUser(`u_${name}`, name, u.role, u.collections ? { collections: u.collections } : undefined);
  }
  const cv = (await uploadMedia(owner, { bytes: PDF, filename: "cv.pdf" }, { private: "applications" })).id;
  const photo = (await uploadMedia(owner, { bytes: PNG, filename: "photo.png" }, { private: "applications" })).id;
  const pub = (await uploadMedia(owner, { bytes: PNG, filename: "pub.png" })).id;
  const quotePdf = (await uploadMedia(owner, { bytes: PDF2, filename: "quote.pdf" }, { private: "quotes" })).id;
  const app = (await createEntry(owner, "applications", { data: { name: "Aiko", cv } })).id;
  const quote = (await createEntry(owner, "quotes", { data: { title: "Quote 1", pdf: quotePdf }, status: "published" })).id;
  const news = (await createEntry(owner, "news", { data: { title: "Hello", image: pub, body: "Hello." }, status: "published" })).id;
  return { cv, photo, pub, quotePdf, app, quote, news };
}

const mediaCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM media").first<{ n: number }>())!.n;
const objectCount = async () => (await env.MEDIA.list()).objects.length;
/** How many media rows and R2 objects there are now. */
export const snapshot = async () => ({ rows: await mediaCount(), objects: await objectCount() });
/** Nothing new in D1 or R2 since `before` (a `snapshot`). */
export const unchanged = async (before: { rows: number; objects: number }) => {
  expect(await mediaCount()).toBe(before.rows);
  expect(await objectCount()).toBe(before.objects);
};
/** A key of the seeded submitter `sam`, with room for many writes (the default is 5 a minute). */
export const submitterKey = async (limits: string[] = ["1000/minute"]): Promise<string> =>
  ((await (await api("POST", "/api/users/sam/keys", { key: K, body: { limits } })).json()) as { key: string }).key;
