import { Hono, type Context } from "hono";
import { assertStaff } from "../core/access";
import { createCollection, getCollection, listCollections, updateCollection } from "../core/collections";
import { FemtoError, type Issue } from "../core/errors";
import {
  createEntry, getEntryRecord, getSingle, listEntryRecords, publishEntry, putSingle, requestReview, restoreRevision, unpublishEntry,
  updateEntry, withdrawReview,
} from "../core/entries";
import { getRevision, listRevisions } from "../core/revisions";
import { createKey, listKeys, revokeKey } from "../core/keys";
import { requireRole } from "../core/context";
import {
  importMediaFromUrl, listMedia, MAX_MEDIA_BYTES, putMediaObject, updateMedia, uploadMedia, uploadMediaBase64,
} from "../core/media";
import { getUsage, pruneMedia } from "../core/media-usage";
import { presentEntries, presentEntry, presentMedia } from "../core/present";
import { createPreviewUrl, MAX_PREVIEW_TTL_SECONDS, readEntryWithPreview } from "../core/preview";
import { parseListParams } from "../core/query";
import { assertEmptySite, exportData, importData, resetSite, type ExportData } from "../core/transfer";
import { emptyTrash, listTrash, restoreFromTrash, trashCollection, trashEntry, trashMedia } from "../core/trash";
import type { Status } from "../core/types";
import { addUser, getMe, listUsers, removeUser, updateUser } from "../core/users";
import type { AuthEnv } from "./auth";
import { withPublicCache } from "./cache";
import { errorResponse } from "./errors";

type C = Context<AuthEnv>;

const MEDIA_ID_RE = /^m_[0-9a-z]{12}$/;
// Multipart framing adds a little on top of the file itself.
const MULTIPART_OVERHEAD = 1024 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function jsonObject(c: C): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new FemtoError("bad_request", "Request body is not valid JSON", {
      hint: 'Send a JSON object (example: {"data":{...}}) with the header Content-Type: application/json.',
    });
  }
  if (!isObject(body)) {
    throw new FemtoError("bad_request", "Request body must be a JSON object", {
      hint: 'The top level must be a JSON object, not an array or a string.',
    });
  }
  return body;
}

const invalid = (issues: Issue[]) => new FemtoError("validation_failed", "Invalid input", { issues });

function optionalStatus(body: Record<string, unknown>): Status | undefined {
  const s = body.status;
  if (s === undefined) return undefined;
  if (s === "draft" || s === "published") return s;
  throw invalid([{ path: "status", message: 'status must be "draft" or "published"', expected: "draft | published", received: s }]);
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v === "string") return v;
  throw invalid([{ path: key, message: `${key} must be a string`, expected: "string", received: v }]);
}

function requireString(body: Record<string, unknown>, key: string): string {
  const v = optionalString(body, key);
  if (v === undefined) throw invalid([{ path: key, message: `${key} is required`, expected: "string" }]);
  return v;
}

function checkContentLength(c: C, extra = 0): void {
  const declared = Number(c.req.header("Content-Length"));
  if (Number.isFinite(declared) && declared > MAX_MEDIA_BYTES + extra) {
    throw new FemtoError("payload_too_large", `File is too large (limit ${MAX_MEDIA_BYTES / 1024 / 1024}MB)`);
  }
}

const query = (c: C) => new URL(c.req.url).searchParams;
const noContent = (c: C) => c.body(null, 204);

export const api = new Hono<AuthEnv>();

// --- collections -------------------------------------------------------------------------------

api.get("/collections", async (c) => c.json({ items: await listCollections(c.get("ctx")) }));
api.post("/collections", async (c) => c.json(await createCollection(c.get("ctx"), await jsonObject(c)), 201));
api.get("/collections/:name", (c) =>
  withPublicCache(c, c.get("ctx"), () => getCollection(c.get("ctx"), c.req.param("name"))));
api.patch("/collections/:name", async (c) =>
  c.json(await updateCollection(c.get("ctx"), c.req.param("name"), await jsonObject(c))));
api.delete("/collections/:name", async (c) => {
  await trashCollection(c.get("ctx"), c.req.param("name"));
  return noContent(c);
});

// --- media -------------------------------------------------------------------------------------

api.get("/media", async (c) => {
  const ctx = c.get("ctx");
  const { limit, offset } = parseListParams(query(c));
  const page = await listMedia(ctx, { limit, offset });
  return c.json({ ...page, items: page.items.map((m) => presentMedia(ctx, m)) });
});

api.post("/media", async (c) => {
  const ctx = c.get("ctx");
  const type = c.req.header("Content-Type") ?? "";
  if (/^multipart\/form-data/i.test(type)) {
    checkContentLength(c, MULTIPART_OVERHEAD);
    const form = await c.req.formData();
    const file = form.get("file");
    if (typeof file === "string" || file === null) {
      throw new FemtoError("bad_request", 'The multipart "file" field must contain a file', {
        hint: "Send it like this: curl -F file=@image.png -F alt=description.",
      });
    }
    const alt = form.get("alt");
    const media = await uploadMedia(ctx, {
      bytes: new Uint8Array(await file.arrayBuffer()),
      filename: file.name || "upload",
      mimeType: file.type || undefined,
      alt: typeof alt === "string" ? alt : undefined,
    });
    return c.json(presentMedia(ctx, media), 201);
  }

  const body = await jsonObject(c);
  const alt = optionalString(body, "alt");
  const filename = optionalString(body, "filename");
  if (body.url !== undefined) {
    return c.json(presentMedia(ctx, await importMediaFromUrl(ctx, { url: requireString(body, "url"), filename, alt })), 201);
  }
  if (body.base64 !== undefined) {
    const media = await uploadMediaBase64(ctx, {
      base64: requireString(body, "base64"), filename: requireString(body, "filename"),
      mimeType: optionalString(body, "mimeType"), alt,
    });
    return c.json(presentMedia(ctx, media), 201);
  }
  throw new FemtoError("bad_request", "No media was provided", {
    hint: 'Send multipart (file), JSON {"url"}, or JSON {"base64","filename"}.',
  });
});

// Raw-body upload under a caller-chosen id: femtocms import sends the files first, then POST /api/import writes the rows.
// Only an empty site accepts it (the same rule as import), so nothing can overwrite a file that a row points at.
api.put("/media/:id", async (c) => {
  const ctx = c.get("ctx");
  requireRole(ctx, "admin");
  const id = c.req.param("id");
  if (!MEDIA_ID_RE.test(id)) {
    throw new FemtoError("bad_request", `Invalid media id format: "${id}"`, { hint: "Use m_ followed by 12 lowercase letters or digits (example: m_0123456789ab)." });
  }
  const filename = query(c).get("filename");
  if (!filename) throw new FemtoError("bad_request", "filename query parameter is required", { hint: "Use PUT /api/media/<id>?filename=photo.png." });
  checkContentLength(c);
  await assertEmptySite(ctx);
  await putMediaObject(ctx, { bytes: new Uint8Array(await c.req.arrayBuffer()), filename, mimeType: c.req.header("Content-Type") ?? undefined }, id);
  return c.json({ id });
});

// Registered before the /media/:id routes below it, and a different method, so the path is never read as a media id.
api.post("/media/prune", async (c) => {
  const text = await c.req.text();
  const body = text.trim() === "" ? {} : await jsonObject(c);
  const opts: { apply?: boolean; ignoreTrashed?: boolean } = {};
  for (const key of ["apply", "ignoreTrashed"] as const) {
    const v = body[key];
    if (v !== undefined && typeof v !== "boolean") throw invalid([{ path: key, message: `${key} must be true or false`, expected: "boolean", received: v }]);
    opts[key] = v;
  }
  return c.json(await pruneMedia(c.get("ctx"), opts));
});

api.patch("/media/:id", async (c) => {
  const ctx = c.get("ctx");
  const body = await jsonObject(c);
  return c.json(presentMedia(ctx, await updateMedia(ctx, c.req.param("id"), { alt: optionalString(body, "alt") })));
});
api.delete("/media/:id", async (c) => {
  await trashMedia(c.get("ctx"), c.req.param("id"));
  return noContent(c);
});

api.get("/usage", async (c) => c.json(await getUsage(c.get("ctx"))));

// --- trash -------------------------------------------------------------------------------------

api.get("/trash", async (c) => c.json({ items: await listTrash(c.get("ctx")) }));
api.post("/trash/:id/restore", async (c) => c.json(await restoreFromTrash(c.get("ctx"), c.req.param("id"))));
api.delete("/trash", async (c) => c.json(await emptyTrash(c.get("ctx"), query(c).get("confirm") ?? undefined)));

// --- me, users and keys (admin only, except /me) ---------------------------------------------------

api.get("/me", (c) => c.json({ user: getMe(c.get("ctx")) }));

api.get("/users", async (c) => c.json({ items: await listUsers(c.get("ctx")) }));
api.post("/users", async (c) => {
  const body = await jsonObject(c);
  const result = await addUser(c.get("ctx"), { name: body.name, role: body.role });
  return c.json(result, result.restored ? 200 : 201);
});
api.patch("/users/:user", async (c) => {
  const body = await jsonObject(c);
  return c.json({ user: await updateUser(c.get("ctx"), c.req.param("user"), { name: body.name, role: body.role }) });
});
api.delete("/users/:user", async (c) => c.json({ user: await removeUser(c.get("ctx"), c.req.param("user")) }));
api.post("/users/:user/keys", async (c) => {
  const text = await c.req.text();
  const body = text.trim() === "" ? {} : await jsonObject(c);
  if (body.replace !== undefined && typeof body.replace !== "boolean") {
    throw invalid([{ path: "replace", message: "replace must be true or false", expected: "boolean", received: body.replace }]);
  }
  return c.json(await createKey(c.get("ctx"), c.req.param("user"), { replace: body.replace, label: body.label }), 201);
});

api.get("/keys", async (c) => c.json({ items: await listKeys(c.get("ctx"), query(c).get("user") ?? undefined) }));
api.delete("/keys/:id", async (c) => c.json(await revokeKey(c.get("ctx"), c.req.param("id"))));

// --- export / import / reset -------------------------------------------------------------------

api.get("/export", async (c) => c.json(await exportData(c.get("ctx"))));
api.post("/import", async (c) => {
  const body = await jsonObject(c);
  return c.json(await importData(c.get("ctx"), { data: body.data as ExportData }));
});
// Not documented: `femtocms destroy` uses it to empty the site before deleting it.
api.post("/reset", async (c) => {
  const text = await c.req.text();
  const body = text.trim() === "" ? {} : await jsonObject(c);
  return c.json(await resetSite(c.get("ctx"), optionalString(body, "confirm")));
});

// --- entries (/:c must stay after every fixed route above) --------------------------------------

api.get("/:c", async (c) => {
  const ctx = c.get("ctx");
  const name = c.req.param("c");
  const params = parseListParams(query(c));
  return withPublicCache(c, ctx, async () => {
    const collection = await getCollection(ctx, name);
    const opts = { fields: params.fields, expand: params.expand };
    if (collection.kind === "single") {
      return presentEntry(ctx, collection, await getSingle(ctx, name), opts);
    }
    const page = await listEntryRecords(ctx, name, params);
    return { ...page, items: await presentEntries(ctx, collection, page.items, opts) };
  });
});

api.post("/:c", async (c) => {
  const ctx = c.get("ctx");
  const name = c.req.param("c");
  const body = await jsonObject(c);
  const status = optionalStatus(body);
  const record = await createEntry(ctx, name, {
    data: body.data, slug: body.slug as string | null | undefined, status, publishedAt: body.publishedAt as string | undefined,
  });
  return c.json(await presentEntry(ctx, await getCollection(ctx, name), record, {}), 201);
});

api.put("/:c", async (c) => {
  const ctx = c.get("ctx");
  const name = c.req.param("c");
  const body = await jsonObject(c);
  const status = optionalStatus(body);
  // putSingle checks the permissions and that the collection is single (list -> bad_request).
  const record = await putSingle(ctx, name, { data: body.data, status });
  return c.json(await presentEntry(ctx, await getCollection(ctx, name), record, {}));
});

api.get("/:c/:id", async (c) => {
  const ctx = c.get("ctx");
  const name = c.req.param("c");
  const params = parseListParams(query(c));
  const token = query(c).get("preview");
  if (token !== null) {
    // Anything that used a preview token is per-caller: never let a shared cache keep it.
    try {
      const entry = await readEntryWithPreview(ctx, name, c.req.param("id"), token, { fields: params.fields, expand: params.expand });
      c.header("Cache-Control", "private, no-store");
      return c.json(entry);
    } catch (err) {
      const res = errorResponse(err);
      res.headers.set("Cache-Control", "no-store");
      return res;
    }
  }
  return withPublicCache(c, ctx, async () => {
    const record = await getEntryRecord(ctx, name, c.req.param("id"));
    return presentEntry(ctx, await getCollection(ctx, name), record, { fields: params.fields, expand: params.expand });
  });
});

api.patch("/:c/:id", async (c) => {
  const ctx = c.get("ctx");
  const name = c.req.param("c");
  const body = await jsonObject(c);
  const record = await updateEntry(ctx, name, c.req.param("id"), {
    data: body.data, slug: body.slug as string | null | undefined, publishedAt: body.publishedAt as string | undefined,
  });
  return c.json(await presentEntry(ctx, await getCollection(ctx, name), record, {}));
});

api.delete("/:c/:id", async (c) => {
  await trashEntry(c.get("ctx"), c.req.param("c"), c.req.param("id"));
  return noContent(c);
});

api.post("/:c/:id/publish", async (c) => {
  const ctx = c.get("ctx");
  const name = c.req.param("c");
  // The body is optional: an empty body publishes with the stored date (or now).
  const text = await c.req.text();
  const body = text.trim() === "" ? {} : await jsonObject(c);
  const record = await publishEntry(ctx, name, c.req.param("id"), { publishedAt: body.publishedAt as string | undefined });
  return c.json(await presentEntry(ctx, await getCollection(ctx, name), record, {}));
});

api.post("/:c/:id/unpublish", async (c) => {
  const ctx = c.get("ctx");
  const name = c.req.param("c");
  const record = await unpublishEntry(ctx, name, c.req.param("id"));
  return c.json(await presentEntry(ctx, await getCollection(ctx, name), record, {}));
});

for (const [method, run] of [["post", requestReview], ["delete", withdrawReview]] as const) {
  api[method]("/:c/:id/review", async (c) => {
    const ctx = c.get("ctx");
    const name = c.req.param("c");
    const record = await run(ctx, name, c.req.param("id"));
    return c.json(await presentEntry(ctx, await getCollection(ctx, name), record, {}));
  });
}

// --- revisions (staff only; restore is an edit, checked by the core) ------------------------------

api.get("/:c/:id/revisions", async (c) =>
  c.json({ items: await listRevisions(c.get("ctx"), c.req.param("c"), c.req.param("id")) }));
api.get("/:c/:id/revisions/:rid", async (c) =>
  c.json(await getRevision(c.get("ctx"), c.req.param("c"), c.req.param("id"), c.req.param("rid"))));
api.post("/:c/:id/revisions/:rid/restore", async (c) => {
  const ctx = c.get("ctx");
  const name = c.req.param("c");
  const record = await restoreRevision(ctx, name, c.req.param("id"), c.req.param("rid"));
  return c.json(await presentEntry(ctx, await getCollection(ctx, name), record, {}));
});

api.post("/:c/:id/preview", async (c) => {
  const ctx = c.get("ctx");
  assertStaff(ctx);
  const text = await c.req.text();
  const body = text.trim() === "" ? {} : await jsonObject(c);
  const ttl = body.ttlSeconds;
  if (ttl !== undefined && !(Number.isInteger(ttl) && (ttl as number) >= 1 && (ttl as number) <= MAX_PREVIEW_TTL_SECONDS)) {
    throw invalid([{
      path: "ttlSeconds", message: `ttlSeconds must be an integer from 1 to ${MAX_PREVIEW_TTL_SECONDS} (seconds)`,
      expected: `integer 1..${MAX_PREVIEW_TTL_SECONDS}`, received: ttl,
    }]);
  }
  return c.json(await createPreviewUrl(ctx, c.req.param("c"), c.req.param("id"), { ttlSeconds: ttl as number | undefined }));
});
