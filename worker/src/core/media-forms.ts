// Uploads for a form field (0.28.0): `for=<collection>.<field>` names the file or image field a file is meant for, so its
// size, type and accept list are checked before a byte is stored, and a submitter key (a form on a public page) may upload
// a file for such a field when the field says how large a file may be (maxSize).
import { getCollectionRow } from "./collections";
import type { Ctx } from "./context";
import { FemtoError } from "./errors";
import { acceptMatches, mimeFromFilename, normalizeMime, sanitizeFilename } from "./media";
import { streamUpload, type StreamInput } from "./media-upload";
import { assertInScope } from "./scope";
import { sweepOrphanUploads } from "./trash";
import type { FieldDef } from "./types";

export interface UploadField { collection: string; field: FieldDef }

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
  const field = (await getCollectionRow(ctx, collection)).fields.find((f) => f.name === name);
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
  return { collection, field };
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

const SUBMITTER_QUERY = ["filename", "for", "private"];

const refuseQuery = (name: string) =>
  new FemtoError("bad_request", `"${name}" cannot be used by a submitter key`, {
    hint: "A submitter key sends only filename, for and private=1 (a name starting with _ is ignored).",
  });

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
    if (query.getAll(name).length > 1) {
      throw new FemtoError("bad_request", `"${name}" is given more than once`, { hint: "Send each parameter once." });
    }
  }
  const mark = query.get("private");
  if (mark !== null && mark !== "1" && mark !== "true") {
    throw new FemtoError("bad_request", `A submitter's upload is always private: "private" cannot be ${mark}`, {
      hint: "Leave private out, or send private=1.",
    });
  }
  const f = await resolveUploadField(ctx, target);
  const at = `${f.collection}.${f.field.name}`;
  if (f.field.maxSize === undefined) {
    throw new FemtoError("forbidden", `"${at}" has no maxSize, so a form cannot upload into it`, {
      hint: "Set maxSize (bytes) on the field, so a form cannot fill the storage.",
    });
  }
  checkUploadFits(f, declaredFile(input));
  const { media } = await streamUpload(
    ctx, { body: input.body, size: input.size, filename: input.filename, mimeType: input.mimeType }, undefined, { private: f.collection, field: at },
  );
  try {
    await sweepOrphanUploads(ctx);
  } catch (e) {
    // The next upload or `media prune --apply` sweeps again; the file is stored, so the upload stands.
    console.error("orphan sweep failed", e instanceof Error ? e.message : e);
  }
  return { id: media.id };
}
