import { Hono, type Context } from "hono";
import {
  assertStaff, requireChildKeyMaker, requireKeyManager, requireManager, requireOwnKeyCaller, requireUnrestrictedKey,
} from "../core/access";
import { assertInScope } from "../core/scope";
import { activityParams, listActivity } from "../core/activity";
import {
  createCollection, getCollection, listCollections, updateCollection,
} from "../core/collections";
import type { Ctx } from "../core/context";
import { assertKnownKeys, FemtoError, invalid } from "../core/errors";
import { isObject } from "../core/ids";
import {
  createEntry, getEntryRecord, publishEntry, putSingle, readTarget, requestReview, restoreRevision, targetReads, unpublishEntry,
  updateEntry, type EntryInput, type EntryPatch, type PublishOpts,
} from "../core/entries";
import { getRevision, listRevisions } from "../core/revisions";
import {
  createChildKey, createKey, listKeys, revokeKey, rotateKey, updateKeyWhere,
} from "../core/keys";
import { redeemInvitation } from "../core/invitations";
import {
  altOnReplace, changeableMedia, checkUploadSource, decodeBase64, listMedia, PRIVATE_SHAPE, REPLACE_ALT_HINT, updateMedia, uploadMediaBase64, type Base64Input, type UploadedMedia,
} from "../core/media";
import { copyMedia, importMediaFromUrl, putImportFile, replaceMedia, streamUpload, submitterUpload, type Stored, type StreamInput } from "../core/media-upload";
import { abortUpload, completeUpload, putPart, startUpload, uploadStatus } from "../core/media-sessions";
import { assertOnce, checkUploadFits, declaredFile, resolveUploadField, uploadCollection, type UploadField } from "../core/media-forms";
import { createMediaLink } from "../core/media-links";
import { listVersions, restoreVersion } from "../core/media-versions";
import { getUsage, pruneMedia } from "../core/media-usage";
import { entryOut, presentEntry, presentMedia, presentMediaList, readCollectionEntries } from "../core/present";
import { createPreviewUrl, readEntryWithPreview } from "../core/preview";
import { batchCollection, batchReads, batchTooLarge, MAX_BATCH_BYTES, parseBatchBody, saveEntries } from "../core/batch";
import { parseBalanceQuery, readBalance } from "../core/balance";
import { assertKnownParams, onOff, parseListParams } from "../core/query";
import { parseStatsQuery, readStats } from "../core/stats";
import { exportData, importData } from "../core/transfer";
import { clearWebhook, getWebhook, requireWebhookCaller, setWebhook } from "../core/webhook";
import { deleteMedia } from "../core/media-delete";
import { emptyTrash, listTrash, resetSite, restoreFromTrash, trashCollection, trashEntry } from "../core/trash";
import type { Status } from "../core/types";
import { capsOf, planOf } from "../core/plan";
import { addUser, getMe, listUsers, removeUser, updateUser } from "../core/users";
import { consumeWrites } from "../core/limits";
import { TICKET_RE } from "../core/key-format";
import { callerCtx, ctxOf, waitUntilOf, type AuthEnv } from "./auth";
import { withPublicCache } from "./cache";
import { errorResponse } from "./errors";
import { renderEndpoint } from "../site/render-endpoint";

type C = Context<AuthEnv>;

function parseJsonObject(text: string): Record<string, unknown> {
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

const jsonObject = async (c: C): Promise<Record<string, unknown>> => parseJsonObject(await c.req.text());

/** For routes whose body is optional: an empty or whitespace body is {}, anything else must be a JSON object. */
async function optionalJson(c: C): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  return text.trim() === "" ? {} : parseJsonObject(text);
}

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

/** The declared length of a raw body: streaming into R2 needs it up front. */
function requireContentLength(c: C): number {
  const raw = (c.req.header("Content-Length") ?? "").trim();
  if (!/^\d+$/.test(raw)) {
    throw new FemtoError("bad_request", "Content-Length is required", {
      hint: "Send the file with its length and type, e.g. curl --data-binary @photo.png -H 'Content-Type: image/png' (a chunked body without a length cannot be streamed into storage).",
    });
  }
  return Number(raw);
}

const rawBody = (c: C): ReadableStream<Uint8Array> =>
  c.req.raw.body ?? new ReadableStream<Uint8Array>({ start(ctl) { ctl.close(); } });

const query = (c: C) => new URL(c.req.url).searchParams;
const noContent = (c: C) => c.body(null, 204);

type UploadBody =
  | { kind: "stream"; input: StreamInput }
  | { kind: "url"; input: { url: string; filename?: string; alt?: string } }
  | { kind: "base64"; input: Base64Input };

/** The properties of a JSON upload and of a JSON replace (a replace keeps the item's alt), as MCP upload_media and replace_media take them. */
const UPLOAD_KEYS = ["url", "base64", "filename", "mimeType", "alt"] as const;
const REPLACE_KEYS = ["url", "base64", "filename", "mimeType"] as const;

/**
 * The file of an upload or a replace (`path` is the route, for the hints). With ?filename= the body is the raw file,
 * whatever its Content-Type (a .json or .html file is sent as itself), streamed into R2 without a cap of our own.
 * Without it, the body is JSON: exactly one of {url} and {base64, filename}; any other property is refused.
 */
async function readUpload(c: C, path: string, replacing = false): Promise<UploadBody> {
  const type = c.req.header("Content-Type") ?? "";
  const filename = query(c).get("filename");
  if (filename) {
    return {
      kind: "stream",
      input: { body: rawBody(c), size: requireContentLength(c), filename, mimeType: type || undefined, alt: query(c).get("alt") ?? undefined },
    };
  }
  if (type !== "" && !/^application\/json/i.test(type)) {
    throw new FemtoError("bad_request", "A raw file upload needs the filename query parameter", {
      hint: `Use POST ${path}?filename=photo.png with the file as the body (e.g. curl --data-binary @photo.png -H 'Content-Type: image/png').`,
    });
  }
  const body = await jsonObject(c);
  if (body.private !== undefined) {
    throw replacing
      ? new FemtoError("bad_request", "private cannot be set on a replace", {
        hint: "The collection is set when a file is first uploaded; a replace keeps the item's collection. Leave private out.",
      })
      : new FemtoError("bad_request", "Pass private=<collection> in the query, not in the body", {
        hint: `Use POST ${path}?private=<collection>. The collection is set when a file is first uploaded.`,
      });
  }
  // A replace takes neither new nor for (the route refuses them in the query too), so only an upload points to the query.
  const hint = replacing
    ? ("alt" in body ? REPLACE_ALT_HINT : undefined)
    : "new" in body || "for" in body ? `new and for go in the query: POST ${path}?new=1 or ?filename=<name>&for=<collection>.<field>.` : undefined;
  assertKnownKeys(body, replacing ? REPLACE_KEYS : UPLOAD_KEYS, hint);
  if (body.url === undefined && body.base64 === undefined) {
    throw new FemtoError("bad_request", "No media was provided", {
      hint: `Send the raw file to POST ${path}?filename=<name>, or JSON {"url"}, or JSON {"base64","filename"}.`,
    });
  }
  checkUploadSource(body, replacing ? "the new file" : "the file", replacing ? "menu.pdf" : "photo.png");
  const alt = optionalString(body, "alt");
  const name = optionalString(body, "filename");
  if (body.url !== undefined) return { kind: "url", input: { url: requireString(body, "url"), filename: name, alt } };
  return {
    kind: "base64",
    input: { base64: requireString(body, "base64"), filename: requireString(body, "filename"), mimeType: optionalString(body, "mimeType"), alt },
  };
}

/** A submitter's upload: the raw file when there is a filename, else null (submitterUpload refuses it). */
const submitterBody = (c: C): StreamInput | null => {
  const filename = query(c).get("filename");
  if (!filename) return null;
  return { body: rawBody(c), size: requireContentLength(c), filename, mimeType: c.req.header("Content-Type") || undefined };
};

/** The item of a new upload, marked `existing` when it is an item the site already had. */
const stored = ({ media, existing }: Stored): UploadedMedia => (existing ? { ...media, existing } : media);

/** A media record as the API shows it, with the warning of a replace when there is one. */
const storedOut = async (ctx: Ctx, { media, warning }: Stored) => ({ ...(await presentMedia(ctx, media)), ...(warning ? { warning } : {}) });

export const api = new Hono<AuthEnv>();

// --- collections -------------------------------------------------------------------------------

api.get("/collections", async (c) => c.json({ items: await listCollections(await ctxOf(c)) }));
api.post("/collections", async (c) => c.json(await createCollection(await ctxOf(c), await jsonObject(c)), 201));
api.get("/collections/:name", async (c) => {
  const ctx = await ctxOf(c);
  return withPublicCache(c, ctx, () => getCollection(ctx, c.req.param("name")));
});
api.patch("/collections/:name", async (c) =>
  c.json(await updateCollection(await ctxOf(c), c.req.param("name"), await jsonObject(c))));
api.delete("/collections/:name", async (c) => {
  await trashCollection(await ctxOf(c), c.req.param("name"));
  return noContent(c);
});

// --- media -------------------------------------------------------------------------------------

// ?total=1 also counts every item.
api.get("/media", async (c) => {
  const ctx = await ctxOf(c);
  const q = query(c);
  assertKnownParams(q, "media");
  const page = await listMedia(ctx, parseListParams(q));
  return c.json({ ...page, items: await presentMediaList(ctx, page.items) });
});

// The same bytes as a live item's current version answer 200 with that item and `existing: true` (its alt is kept);
// ?new=1 always makes a new item (201).
api.post("/media", async (c) => {
  const ctx = await ctxOf(c);
  if (ctx.role === "submitter") return c.json(await submitterUpload(ctx, query(c), submitterBody(c)), 201);
  assertStaff(ctx); // before the body and before `for` names a collection
  for (const name of ["for", "private"]) assertOnce(query(c), name);
  const upload = await readUpload(c, "/api/media");
  const target = query(c).get("for");
  let field: UploadField | undefined;
  if (target !== null) {
    if (upload.kind !== "stream") {
      throw new FemtoError("bad_request", "for works with a raw body or an upload session", {
        hint: "Send the file as the body: POST /api/media?filename=<name>&for=<collection>.<field>, or start an upload session with for.",
      });
    }
    field = await resolveUploadField(ctx, target);
    checkUploadFits(field, declaredFile(upload.input)); // before a byte is stored
  }
  const collection = await uploadCollection(ctx, { private: query(c).get("private") ?? undefined, field });
  const opts = { dedupe: !onOff(query(c), "new"), ...(collection === null ? {} : { private: collection }) };
  const { existing, ...media } = upload.kind === "stream" ? stored(await streamUpload(ctx, upload.input, undefined, opts))
    : upload.kind === "url" ? stored(await importMediaFromUrl(ctx, upload.input, undefined, opts))
    : await uploadMediaBase64(ctx, upload.input, opts);
  const shown = await presentMedia(ctx, media);
  return existing ? c.json({ ...shown, existing }, 200) : c.json(shown, 201);
});

// Multipart upload sessions, for files too large for one request. Registered before the /media/:id routes; the paths
// have a different shape anyway, so "uploads" is never read as a media id.
api.post("/media/uploads", async (c) => {
  const ctx = await ctxOf(c);
  assertStaff(ctx); // before the body, so a submitter or a reader always gets 403
  const body = await jsonObject(c);
  assertKnownKeys(body, ["filename", "size", "mimeType", "alt", "replace", "importId", "private", "for"]);
  if (body.private !== undefined && (typeof body.private !== "string" || body.private === "")) {
    throw invalid([{ path: "private", message: PRIVATE_SHAPE, expected: "collection name", received: body.private }]);
  }
  const session = await startUpload(ctx, {
    filename: requireString(body, "filename"), size: body.size as number, mimeType: optionalString(body, "mimeType"),
    alt: optionalString(body, "alt"), replace: optionalString(body, "replace"), importId: optionalString(body, "importId"),
    private: body.private as string | undefined, for: optionalString(body, "for"),
  });
  return c.json(session, 201);
});
api.get("/media/uploads/:uploadId", async (c) => c.json(await uploadStatus(await ctxOf(c), c.req.param("uploadId"))));
api.put("/media/uploads/:uploadId/parts/:n", async (c) => {
  const raw = c.req.param("n");
  const n = /^[1-9][0-9]{0,5}$/.test(raw) ? Number(raw) : NaN;
  return c.json(await putPart(await ctxOf(c), c.req.param("uploadId"), n, rawBody(c), requireContentLength(c)));
});
api.post("/media/uploads/:uploadId/complete", async (c) => {
  const ctx = await ctxOf(c);
  return c.json(await storedOut(ctx, await completeUpload(ctx, c.req.param("uploadId"))));
});
api.delete("/media/uploads/:uploadId", async (c) => {
  await abortUpload(await ctxOf(c), c.req.param("uploadId"));
  return noContent(c);
});

// Raw-body upload under a caller-chosen id: femtocms import sends the files first, then POST /api/import writes the rows.
// Streamed into R2 with no cap of our own (a larger file goes up in an importId session). Only an empty site accepts it
// (the same rule as import), so nothing can overwrite a file that a row points at.
api.put("/media/:id", async (c) => {
  const ctx = await ctxOf(c);
  const filename = query(c).get("filename");
  if (!filename) throw new FemtoError("bad_request", "filename query parameter is required", { hint: "Use PUT /api/media/<id>?filename=photo.png." });
  await putImportFile(ctx, c.req.param("id"), {
    body: rawBody(c), size: requireContentLength(c), filename, mimeType: c.req.header("Content-Type") ?? undefined,
  });
  return c.json({ id: c.req.param("id") });
});

// Registered before the /media/:id routes below it, and a different method, so the path is never read as a media id.
api.post("/media/prune", async (c) => {
  const ctx = await ctxOf(c);
  const body = await optionalJson(c);
  assertKnownKeys(body, ["apply"], "ignoreTrashed" in body
    ? "ignoreTrashed is sent by a femtocms CLI older than 0.21.0: update it (npx femtocms@latest media prune). To prune the media of trashed entries too, empty the trash first."
    : undefined);
  const { apply } = body;
  if (apply !== undefined && typeof apply !== "boolean") throw invalid([{ path: "apply", message: "apply must be true or false", expected: "boolean", received: apply }]);
  return c.json(await pruneMedia(ctx, { apply }));
});

// Registered before the /media/:id routes, like prune: several ids at once, all or nothing.
api.post("/media/delete", async (c) => {
  const ctx = await ctxOf(c);
  assertStaff(ctx); // before the body, so a reader always gets 403; the core decides what each staff role may delete
  const body = await jsonObject(c);
  assertKnownKeys(body, ["ids", "force", "permanent"]);
  for (const flag of ["force", "permanent"] as const) {
    const v = body[flag];
    if (v !== undefined && typeof v !== "boolean") {
      throw invalid([{ path: flag, message: `${flag} must be true or false`, expected: "boolean", received: v }]);
    }
  }
  return c.json(await deleteMedia(ctx, body.ids, { force: body.force as boolean | undefined, permanent: body.permanent as boolean | undefined }));
});

// Replace the file of an item, keeping its id: the same bodies as POST /api/media (a larger file goes up in a session
// started with { replace: "<id>" }). Alt text stays as it is.
api.post("/media/:id/url", async (c) => {
  const ctx = await ctxOf(c);
  const body = await optionalJson(c);
  assertKnownKeys(body, ["expires"]);
  return c.json(await createMediaLink(ctx, c.req.param("id"), body.expires));
});
api.post("/media/:id/replace", async (c) => {
  const id = c.req.param("id");
  const ctx = await ctxOf(c);
  await changeableMedia(ctx, id); // before the body: a file the caller may not change is never taken in
  // A replace keeps the item's collection and has no field: refused, never ignored.
  if (query(c).has("private")) {
    throw new FemtoError("bad_request", "private cannot be set on a replace", {
      hint: "The collection is set when a file is first uploaded; a replace keeps the item's collection. Leave private out.",
    });
  }
  if (query(c).has("for")) {
    throw new FemtoError("bad_request", "for cannot be used with a replace", { hint: "for names the field of a new upload." });
  }
  if (query(c).has("alt")) throw altOnReplace();
  const upload = await readUpload(c, `/api/media/${id}/replace`, true);
  const input = upload.kind === "base64" ? decodeBase64(upload.input) : upload.input;
  return c.json(await storedOut(ctx, await replaceMedia(ctx, id, input)));
});
// A copy inside R2 into a new item: { "private": "<collection>" } or { "private": false } (a public copy).
api.post("/media/:id/copy", async (c) => {
  const ctx = await ctxOf(c);
  assertStaff(ctx); // before the body, so a submitter or a reader always gets 403
  const body = await jsonObject(c);
  assertKnownKeys(body, ["private"]);
  return c.json(await presentMedia(ctx, await copyMedia(ctx, c.req.param("id"), { private: body.private })), 201);
});
api.get("/media/:id/versions", async (c) => c.json({ items: await listVersions(await ctxOf(c), c.req.param("id")) }));
api.post("/media/:id/versions/:n/restore", async (c) => {
  const ctx = await ctxOf(c);
  const raw = c.req.param("n");
  const n = /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : NaN;
  return c.json(await presentMedia(ctx, await restoreVersion(ctx, c.req.param("id"), n)));
});

api.patch("/media/:id", async (c) => {
  const ctx = await ctxOf(c);
  const body = await jsonObject(c);
  assertKnownKeys(body, ["alt", "private"]);
  return c.json(await presentMedia(ctx, await updateMedia(ctx, c.req.param("id"), { alt: optionalString(body, "alt"), private: body.private })));
});

api.get("/usage", async (c) => c.json(await getUsage(await ctxOf(c))));

// --- trash -------------------------------------------------------------------------------------

api.get("/trash", async (c) => c.json({ items: await listTrash(await ctxOf(c)) }));
api.post("/trash/:id/restore", async (c) => c.json(await restoreFromTrash(await ctxOf(c), c.req.param("id"))));
api.delete("/trash", async (c) => c.json(await emptyTrash(await ctxOf(c))));

// --- me, users and keys (manager or admin, except /me and the caller's own keys: rotate, list, revoke) --------------------------------------------

// The caller and the site's plan with the caps a caller works within (any key; the public GET /api does not show the plan).
api.get("/me", async (c) => {
  const ctx = await ctxOf(c);
  const { list, batch } = capsOf(ctx.env);
  return c.json({ user: getMe(ctx), plan: planOf(ctx.env), caps: { list, batch } });
});

api.get("/users", async (c) => c.json({ items: await listUsers(await ctxOf(c)) }));
// The role check comes before the body, as on the keys route below: a caller who may not always gets 403.
api.post("/users", async (c) => {
  const ctx = await ctxOf(c);
  requireManager(ctx);
  const body = await jsonObject(c);
  assertKnownKeys(body, ["name", "role", "collections"]);
  const result = await addUser(ctx, { name: body.name, role: body.role, collections: body.collections });
  return c.json(result, result.restored ? 200 : 201);
});
api.patch("/users/:user", async (c) => {
  const ctx = await ctxOf(c);
  requireManager(ctx);
  const body = await jsonObject(c);
  assertKnownKeys(body, ["name", "role", "collections"]);
  return c.json({ user: await updateUser(ctx, c.req.param("user"), { name: body.name, role: body.role, collections: body.collections }) });
});
api.delete("/users/:user", async (c) => c.json({ user: await removeUser(await ctxOf(c), c.req.param("user")) }));
api.post("/users/:user/keys", async (c) => {
  const ctx = await ctxOf(c);
  requireManager(ctx); // before the body, as on PATCH: a caller who may not always gets 403
  const body = await optionalJson(c);
  assertKnownKeys(body, ["replace", "label", "expiresAt", "limits", "where", "invitation"]);
  if (body.replace !== undefined && typeof body.replace !== "boolean") {
    throw invalid([{ path: "replace", message: "replace must be true or false", expected: "boolean", received: body.replace }]);
  }
  const { replace, label, expiresAt, limits, where, invitation } = body;
  return c.json(await createKey(ctx, c.req.param("user"), { replace, label, expiresAt, limits, where, invitation }), 201);
});

// Exchanges an invitation for a key. It has no key of its own (so it counts no write) and takes no Authorization header: a
// ticket as the bearer is refused by the middleware first. Registered before the /keys/:id routes.
api.post("/keys/redeem", async (c) => {
  if (c.req.header("Authorization") !== undefined) {
    throw new FemtoError("bad_request", "Send the invitation without an Authorization header", {
      hint: 'POST /api/keys/redeem takes only {"invitation": "fcmsi_..."} and answers a new key.',
    });
  }
  const ctx = await ctxOf(c); // a public context with `from`; refuses Femtocms-Message (NO_RECORD_WRITES)
  const body = await jsonObject(c);
  assertKnownKeys(body, ["invitation"]);
  const ticket = body.invitation;
  if (typeof ticket !== "string" || !TICKET_RE.test(ticket)) {
    throw invalid([{
      path: "invitation", message: "invitation must be the fcmsi_… text of an invitation note", expected: "fcmsi_ and 32 letters and digits",
    }]); // never echoes what was sent: it may be a key
  }
  const redeemed = await redeemInvitation(ctx, ticket, waitUntilOf(c));
  c.header("Cache-Control", "no-store");
  return c.json(redeemed, 201);
});

// The caller's own key: a new secret in place, its children kept unless revokeChildren. A root key of anyone but a submitter; the role
// check comes before the body, so a caller who may not always gets 403.
api.post("/keys/rotate", async (c) => {
  const ctx = await ctxOf(c);
  requireOwnKeyCaller(ctx);
  const body = await optionalJson(c);
  assertKnownKeys(body, ["revokeChildren"]);
  const rotated = await rotateKey(ctx, { revokeChildren: body.revokeChildren });
  c.header("Cache-Control", "no-store"); // the answer holds a key
  return c.json(rotated);
});

// A child key of the caller's own key, for an app or a script: shares its limits, ends no later, may carry a narrower rule of its own. The role
// checks come before the body, so a caller who may not always gets 403. A counted write.
api.post("/keys", async (c) => {
  const ctx = await ctxOf(c);
  requireChildKeyMaker(ctx);
  const body = await jsonObject(c);
  assertKnownKeys(body, ["label", "expiresAt", "where", "limits"]); // limits is taken only to be refused with its own text
  const created = await createChildKey(ctx, body);
  c.header("Cache-Control", "no-store"); // the answer holds a key
  return c.json(created, 201);
});

// A manager or admin lists everyone in reach (with a root key: a child key manages no keys); anyone else (not a submitter) their own keys.
api.get("/keys", async (c) => c.json({ items: await listKeys(await ctxOf(c), query(c).get("user") ?? undefined) }));
// Only the where rule changes on a key. The role checks come before the body, so a caller who may not always gets 403.
api.patch("/keys/:id", async (c) => {
  const ctx = await ctxOf(c);
  requireKeyManager(ctx);
  requireUnrestrictedKey(ctx);
  return c.json(await updateKeyWhere(ctx, c.req.param("id"), await jsonObject(c)));
});
api.delete("/keys/:id", async (c) => c.json(await revokeKey(await ctxOf(c), c.req.param("id"))));

// --- rebuild webhook (admin only, with a root key; no MCP tool) -----------------------------------------------------

api.get("/webhook", async (c) => c.json(await getWebhook(await ctxOf(c))));
api.put("/webhook", async (c) => {
  const ctx = await ctxOf(c);
  requireWebhookCaller(ctx); // before the body, so a caller who may not always gets 403
  const body = await jsonObject(c);
  assertKnownKeys(body, ["url"]);
  return c.json(await setWebhook(ctx, body.url));
});
api.delete("/webhook", async (c) => c.json(await clearWebhook(await ctxOf(c))));

// --- server rendering for femtocms.php (any key; renders the public view) ----------------------

api.post("/render", async (c) => {
  await ctxOf(c); // an unknown key is told so before anything about the body
  return renderEndpoint(c, await jsonObject(c));
});

// --- export / import / reset -------------------------------------------------------------------

api.get("/export", async (c) => c.json(await exportData(await ctxOf(c))));
api.post("/import", async (c) => {
  const ctx = await ctxOf(c);
  // The body as it came: importData refuses a property it does not take after its role checks, removing the files sent ahead.
  return c.json(await importData(ctx, await jsonObject(c)));
});
// Not documented: `femtocms destroy` uses it to empty the site before deleting it.
api.post("/reset", async (c) => c.json(await resetSite(await ctxOf(c))));

// --- activity log (staff; rows by role) ----------------------------------------------------------

api.get("/activity", async (c) => {
  const ctx = await ctxOf(c);
  const q = query(c);
  assertKnownParams(q, "activity");
  return c.json(await listActivity(ctx, activityParams(q)));
});

// --- entries (/:c must stay after every fixed route above) --------------------------------------

/** The caller and what an entry route acts on, read in one D1 batch (see callerCtx and targetReads). */
async function withTarget(c: C, name: string, idOrSlug: string | null, opts?: { formerSlug?: boolean }) {
  const { ctx, results } = await callerCtx(c, (db) => targetReads(db, name, idOrSlug, opts));
  return { ctx, target: readTarget(results) };
}

// Batch writes (before the other /:c routes). The size is checked before the body is read, and so is a request with no
// key (its 401, with no D1 call: nobody parses 10 MB for the public); a body that cannot be parsed waits until the
// caller and the collection are checked.
api.post("/:c/batch", async (c) => {
  const name = c.req.param("c");
  const declared = Number(c.req.header("Content-Length"));
  if (Number.isFinite(declared) && declared > MAX_BATCH_BYTES) throw batchTooLarge();
  if (c.get("keyHash") == null && !c.get("ctx")) assertStaff((await callerCtx(c)).ctx);
  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BATCH_BYTES) throw batchTooLarge();
  let items: unknown[] = [];
  let held: unknown = null;
  try {
    items = parseBatchBody(text, capsOf(c.env).batch).items;
  } catch (e) {
    held = e;
  }
  const { ctx, results } = await callerCtx(c, (db) => batchReads(db, name, items));
  if (held) {
    batchCollection(ctx, name, results);
    throw held;
  }
  await consumeWrites(ctx, items.length);
  return c.json(await saveEntries(ctx, name, items, results));
});

api.get("/:c", async (c) => {
  const name = c.req.param("c");
  // The target of (name, null): the collection, and a single collection's one entry.
  const { ctx, target } = await withTarget(c, name, null);
  // Any stats name picks the stats read, before balance: stats with balance is refused there, whatever its value.
  if (query(c).has("stats")) {
    const asked = parseStatsQuery(query(c));
    return withPublicCache(c, ctx, () => readStats(ctx, name, asked, target.collection));
  }
  if (onOff(query(c), "balance")) {
    const asked = parseBalanceQuery(query(c));
    return withPublicCache(c, ctx, () => readBalance(ctx, name, asked, target.collection));
  }
  assertKnownParams(query(c), "list");
  const params = parseListParams(query(c));
  return withPublicCache(c, ctx, () => readCollectionEntries(ctx, name, params, target));
});

api.post("/:c", async (c) => {
  const name = c.req.param("c");
  const { ctx, target } = await withTarget(c, name, null);
  const body = await jsonObject(c);
  const status = optionalStatus(body);
  // The body as it came: createEntry refuses properties it does not take (after the caller and the collection are checked).
  const record = await createEntry(ctx, name, { ...body, status } as EntryInput, target);
  // A submitter's key sits in a public page, and it reads as a visitor: it gets the new entry's id and nothing else.
  if (ctx.role === "submitter") return c.json({ id: record.id }, 201);
  return c.json(await entryOut(ctx, name, record), 201);
});

api.put("/:c", async (c) => {
  const name = c.req.param("c");
  const { ctx, target } = await withTarget(c, name, null);
  const body = await jsonObject(c);
  const status = optionalStatus(body);
  // putSingle checks the permissions, that the collection is single (list -> bad_request), then the body's properties.
  const record = await putSingle(ctx, name, { ...body, data: body.data, status }, target);
  return c.json(await entryOut(ctx, name, record));
});

api.get("/:c/:id", async (c) => {
  const name = c.req.param("c");
  const id = c.req.param("id");
  const token = query(c).get("preview");
  if (token !== null) {
    // Anything that used a preview token is per-caller: never let a shared cache keep it.
    try {
      const ctx = await ctxOf(c);
      assertKnownParams(query(c), "entry");
      const params = parseListParams(query(c));
      const entry = await readEntryWithPreview(ctx, name, id, token, { fields: params.fields, expand: params.expand, html: params.html });
      c.header("Cache-Control", "private, no-store");
      return c.json(entry);
    } catch (err) {
      const res = errorResponse(err);
      res.headers.set("Cache-Control", "no-store");
      return res;
    }
  }
  const { ctx, target } = await withTarget(c, name, id, { formerSlug: true });
  assertKnownParams(query(c), "entry");
  const params = parseListParams(query(c));
  return withPublicCache(c, ctx, async () => {
    const record = await getEntryRecord(ctx, name, id, target);
    return presentEntry(ctx, await getCollection(ctx, name, target.collection), record, {
      fields: params.fields, expand: params.expand, html: params.html,
    });
  });
});

api.patch("/:c/:id", async (c) => {
  const name = c.req.param("c");
  const id = c.req.param("id");
  const { ctx, target } = await withTarget(c, name, id);
  const body = await jsonObject(c);
  const record = await updateEntry(ctx, name, id, body as EntryPatch, target);
  return c.json(await entryOut(ctx, name, record));
});

api.delete("/:c/:id", async (c) => {
  // The single-media DELETE was removed in 0.21.0; without this it would read as a missing collection "media".
  if (c.req.param("c") === "media") {
    throw new FemtoError("not_found", "DELETE /api/media/<id> is not a route", {
      hint: `Media is deleted with POST /api/media/delete {"ids": ["${c.req.param("id")}"]} (MCP delete_media with ids).`,
    });
  }
  await trashEntry(await ctxOf(c), c.req.param("c"), c.req.param("id"));
  return noContent(c);
});

api.post("/:c/:id/publish", async (c) => {
  const name = c.req.param("c");
  const id = c.req.param("id");
  const { ctx, target } = await withTarget(c, name, id);
  // The body is optional: an empty body publishes with the stored date (or now).
  const body = await optionalJson(c);
  const record = await publishEntry(ctx, name, id, body as PublishOpts, target);
  return c.json(await entryOut(ctx, name, record));
});

api.post("/:c/:id/unpublish", async (c) => {
  const name = c.req.param("c");
  const id = c.req.param("id");
  const { ctx, target } = await withTarget(c, name, id);
  const record = await unpublishEntry(ctx, name, id, target);
  return c.json(await entryOut(ctx, name, record));
});

api.post("/:c/:id/review", async (c) => {
  const name = c.req.param("c");
  const id = c.req.param("id");
  const { ctx, target } = await withTarget(c, name, id);
  const record = await requestReview(ctx, name, id, target);
  return c.json(await entryOut(ctx, name, record));
});

// --- revisions (staff only; restore is an edit, checked by the core) ------------------------------

api.get("/:c/:id/revisions", async (c) =>
  c.json({ items: await listRevisions(await ctxOf(c), c.req.param("c"), c.req.param("id")) }));
api.get("/:c/:id/revisions/:rid", async (c) =>
  c.json(await getRevision(await ctxOf(c), c.req.param("c"), c.req.param("id"), c.req.param("rid"))));
api.post("/:c/:id/revisions/:rid/restore", async (c) => {
  const name = c.req.param("c");
  const id = c.req.param("id");
  const { ctx, target } = await withTarget(c, name, id);
  const record = await restoreRevision(ctx, name, id, c.req.param("rid"), target);
  return c.json(await entryOut(ctx, name, record));
});

api.post("/:c/:id/preview", async (c) => {
  const ctx = await ctxOf(c);
  // Before the body, in the core's order (createPreviewUrl): the scope, then the role.
  assertInScope(ctx, c.req.param("c"));
  assertStaff(ctx);
  const body = await optionalJson(c);
  assertKnownKeys(body, ["ttlSeconds"]);
  return c.json(await createPreviewUrl(ctx, c.req.param("c"), c.req.param("id"), { ttlSeconds: body.ttlSeconds }));
});
