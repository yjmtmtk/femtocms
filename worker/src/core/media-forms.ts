// Uploads for a form field (0.28.0): `for=<collection>.<field>` names the file or image field a file is meant for, so its
// size, type and accept list are checked before a byte is stored, and a submitter key (a form on a public page) may upload
// a file for such a field when the field says how large a file may be (maxSize).
import { assertStaff } from "./access";
import { getCollectionRow } from "./collections";
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { acceptMatches, mimeFromFilename, normalizeMime, PRIVATE_SHAPE, sanitizeFilename } from "./media";
import { privateTargetProblem, PUBLIC_COLLECTION, PUBLIC_UPLOAD_HINT, UPLOAD_HINT } from "./media-access";
import { streamUpload, type StreamInput } from "./media-upload";
import { assertInScope } from "./scope";
import { sweepOrphanUploads } from "./media-delete";
import type { FieldDef } from "./types";

export interface UploadField { collection: string; public: boolean; field: FieldDef }

const FOR_RE = /^([^.]+)\.([^.]+)$/;

/** The top-level file or image field `<collection>.<field>` names. Judged by the caller's scope first, and by no visibility filter. */
export async function resolveUploadField(ctx: Ctx, value: string): Promise<UploadField> {
  const m = FOR_RE.exec(value);
  if (!m) {
    throw new FemtoError("bad_request", `for must be <collection>.<field> (received "${value}")`, {
      hint: "Name a file or image field of a collection, for example for=applications.cv.",
    });
  }
  const [, collection, name] = m;
  assertInScope(ctx, collection);
  const row = await getCollectionRow(ctx, collection);
  const field = row.fields.find((f) => f.name === name);
  if (!field) {
    throw new FemtoError("bad_request", `There is no field "${name}" in ${collection}`, {
      hint: `Call get_collection ${collection} to see its fields. for names a top-level field.`,
    });
  }
  if (field.type !== "file" && field.type !== "image") {
    throw new FemtoError("bad_request", `"${collection}.${name}" is not a file or image field`, {
      hint: "for names a field of type file or image.",
    });
  }
  return { collection, public: row.public, field };
}

/** The size, type and cleaned name a stored upload will have, as streamUpload derives them. */
export const declaredFile = (input: { size: number; filename: string; mimeType?: string }) => {
  const filename = sanitizeFilename(input.filename);
  return { size: input.size, filename, mimeType: normalizeMime(input.mimeType) ?? mimeFromFilename(filename) };
};

/** Whether a file of this size and type may go into the field: the three limits the write itself applies. */
export function checkUploadFits(f: UploadField, file: { size: number; mimeType: string; filename: string }): void {
  const at = `${f.collection}.${f.field.name}`;
  if (f.field.maxSize !== undefined && file.size > f.field.maxSize) {
    throw new FemtoError("payload_too_large", `The file is larger than ${at} allows (maxSize ${f.field.maxSize} bytes)`, {
      hint: "Upload a smaller file, or ask an admin to raise maxSize.",
    });
  }
  if (f.field.type === "image" && !file.mimeType.startsWith("image/")) {
    throw new FemtoError("bad_request", `${at} takes images only`, { hint: `The file is ${file.mimeType}.` });
  }
  if (f.field.type === "file" && f.field.accept && !acceptMatches(f.field.accept, file.mimeType, file.filename)) {
    throw new FemtoError("bad_request", `The file does not match ${at}'s accept list (${f.field.accept.join(", ")})`, {
      hint: `The file is ${file.mimeType} (${file.filename}).`,
    });
  }
}

/**
 * The collection a new upload belongs to (null: public), from `private` and `for` (`field`, resolved by resolveUploadField). A field of
 * a public collection makes a public file and refuses `private`; a field of any other collection makes the file private to it, and
 * `private` may only name that collection. Without a field, `private` names the collection (in the caller's scope, live, not
 * public); without it the file is public. Refuses with bad_request or forbidden before anything is stored.
 */
export async function uploadCollection(ctx: Ctx, opts: { private?: string; field?: UploadField }): Promise<string | null> {
  const { private: named, field } = opts;
  // `true` and `false` are reserved collection names, so the strings are never a collection: "false" is a public file (a query
  // string and a session body can only send strings), "true" is refused (a file is private to a collection, not "private").
  if (named === "" || named === "true") throw new FemtoError("bad_request", PRIVATE_SHAPE, { hint: UPLOAD_HINT });
  if (named === "false") {
    if (field && !field.public) {
      throw new FemtoError("bad_request", `for names a field of ${field.collection}, so private must be ${field.collection} or left out`, {
        hint: `Leave private out, or send private=${field.collection}.`,
      });
    }
    return null;
  }
  if (field) {
    if (field.public) {
      if (named !== undefined) throw new FemtoError("bad_request", PUBLIC_COLLECTION(field.collection), { hint: PUBLIC_UPLOAD_HINT });
      return null;
    }
    if (named !== undefined && named !== field.collection) {
      throw new FemtoError("bad_request", `for names a field of ${field.collection}, so private must be ${field.collection} or left out`, {
        hint: `Leave private out, or send private=${field.collection}.`,
      });
    }
    return field.collection;
  }
  if (named === undefined) return null;
  assertStaff(ctx);
  assertInScope(ctx, named);
  const problem = await privateTargetProblem(ctx, named);
  if (problem !== null) {
    throw new FemtoError("bad_request", problem, { hint: problem === PUBLIC_COLLECTION(named) ? PUBLIC_UPLOAD_HINT : UPLOAD_HINT });
  }
  return named;
}

const SUBMITTER_QUERY = ["filename", "for", "private"];

const refuseQuery = (name: string) =>
  new FemtoError("bad_request", `"${name}" cannot be used by a submitter key`, {
    hint: "A submitter key sends only filename and for (private, if sent, names the same collection).",
  });

/** A query parameter given more than once is refused, never read as its first value. */
export function assertOnce(query: URLSearchParams, name: string): void {
  if (query.getAll(name).length > 1) {
    throw new FemtoError("bad_request", `"${name}" is given more than once`, { hint: "Send each parameter once." });
  }
}

/**
 * A submitter key's upload: the raw file for a form field (`input` is null for any other body). Always private and the
 * submitter's own, never deduped, and the answer is its id and nothing else. A field without maxSize refuses it, and a file
 * over maxSize is refused by its declared length before a byte is stored. Once stored, it sweeps the form uploads no entry
 * uses (sweepOrphanUploads); the sweep is best effort, so a failure there never fails the upload.
 */
export async function submitterUpload(ctx: Ctx, query: URLSearchParams, input: StreamInput | null): Promise<{ id: string }> {
  if (!input) {
    throw new FemtoError("forbidden", "A submitter key uploads only the file itself as the body", {
      hint: "POST /api/media?filename=<name>&for=<collection>.<field> with the file as the body.",
    });
  }
  const target = query.get("for");
  if (target === null) {
    throw new FemtoError("forbidden", "A submitter key uploads a file only for a field: add for=<collection>.<field>", {
      hint: "POST /api/media?filename=<name>&for=<collection>.<field> with the file as the body.",
    });
  }
  for (const name of new Set(query.keys())) {
    if (name.startsWith("_")) continue;
    if (!SUBMITTER_QUERY.includes(name)) throw refuseQuery(name);
    assertOnce(query, name);
  }
  const f = await resolveUploadField(ctx, target);
  const at = `${f.collection}.${f.field.name}`;
  if (f.public) {
    throw new FemtoError("forbidden", "A form uploads only into a collection that is not public", {
      hint: `Make ${f.collection} private (public: false): a form's files are private.`,
    });
  }
  const collection = await uploadCollection(ctx, { private: query.get("private") ?? undefined, field: f });
  if (f.field.maxSize === undefined) {
    throw new FemtoError("forbidden", `"${at}" has no maxSize, so a form cannot upload into it`, {
      hint: "Set maxSize (bytes) on the field, so a form cannot fill the storage.",
    });
  }
  checkUploadFits(f, declaredFile(input));
  const { media } = await streamUpload(
    ctx, { body: input.body, size: input.size, filename: input.filename, mimeType: input.mimeType }, undefined, { private: collection ?? undefined, field: at },
  );
  try {
    await sweepOrphanUploads(ctx);
  } catch (e) {
    // The next upload or `media prune --apply` sweeps again; the file is stored, so the upload stands.
    console.error("orphan sweep failed", e instanceof Error ? e.message : e);
  }
  return { id: media.id };
}
