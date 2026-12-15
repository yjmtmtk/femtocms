import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ApiError, type FemtoClient } from "./client";

/** A file up to this size goes up in one request (streamed from disk); a larger one goes up in parts. */
export const STREAM_UPLOAD_MAX = 67108864;
/** A part that fails is sent again this many times (so up to 4 requests) before the upload stops. */
const PART_RETRIES = 3;

export interface UploadFileOpts {
  /** The name to store (default: the file's name). */
  filename?: string;
  alt?: string;
  /** The media type to store. Without it the server decides from the extension of the stored file name (the CLI has no table of its own). */
  mimeType?: string;
  /** Make the file a new version of this media item instead of a new item. */
  replace?: string;
  /** `femtocms import`: store the file under this id (admin, empty site). The row is written by POST /api/import. */
  importId?: string;
  /** Continue this upload session: the parts the server already has are skipped. The file must be the same one. */
  resume?: string;
  /** Upload a new item even when the site already has the same file (no question first, and the server does not check either). */
  new?: boolean;
  onProgress?: (sent: number, total: number) => void;
  /** Wait before a part is sent again, times the number of the retry (default 500 ms). */
  retryDelayMs?: number;
}

interface SessionInfo { uploadId: string; partSize: number; partCount: number; parts?: number[]; size?: number; filename?: string }

/**
 * Uploads a local file and returns the media record. Up to STREAM_UPLOAD_MAX it is one streamed request; a larger
 * file (or a `resume`) goes through an upload session, read one part at a time so memory stays at one part.
 */
export async function uploadFile(client: FemtoClient, path: string, opts: UploadFileOpts = {}): Promise<unknown> {
  const size = fileSize(path);
  const filename = opts.filename ?? basename(path);
  if (opts.resume === undefined && size <= STREAM_UPLOAD_MAX) {
    // A new item sent in one request: ask first, so a file the site has is not sent at all.
    if (opts.replace === undefined && opts.importId === undefined && opts.new !== true) {
      const found = await existingMedia(client, path, size);
      if (found !== undefined) return found;
    }
    return uploadStreamed(client, path, size, filename, opts);
  }
  return uploadInParts(client, path, size, filename, opts);
}

/** The MD5 of a file as 32 lowercase hex digits, read as a stream so the file is never held in memory. */
export async function fileMd5(path: string): Promise<string> {
  const hash = createHash("md5");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * A live media item that is this very file (same MD5 and size), marked `existing: true`, or undefined. The answer counts
 * only when it echoes this file's md5 and size: a server that ignores the filter lists the newest media, and an item of
 * the same size must not be taken for the file.
 */
async function existingMedia(client: FemtoClient, path: string, size: number): Promise<unknown> {
  const md5 = await fileMd5(path);
  const answer = await client.request<{ items: { size?: number }[]; md5?: string; size?: number }>(
    "GET", "/api/media", { query: { md5, size: String(size), limit: "1" } },
  );
  if (answer.md5 !== md5 || answer.size !== size) return undefined;
  const match = answer.items.find((m) => m.size === size);
  return match && { ...match, existing: true };
}

function fileSize(path: string): number {
  let stat;
  try {
    stat = statSync(path);
  } catch (e) {
    throw new Error(`Could not read ${path}: ${(e as Error).message}`);
  }
  if (!stat.isFile()) throw new Error(`${path} is not a file`);
  return stat.size;
}

async function uploadStreamed(client: FemtoClient, path: string, size: number, filename: string, opts: UploadFileOpts): Promise<unknown> {
  const [method, url] =
    opts.importId !== undefined ? ["PUT", `/api/media/${encodeURIComponent(opts.importId)}`]
      : opts.replace !== undefined ? ["POST", `/api/media/${encodeURIComponent(opts.replace)}/replace`]
        : ["POST", "/api/media"];
  async function* chunks() {
    let sent = 0;
    for await (const chunk of createReadStream(path)) {
      sent += (chunk as Buffer).length;
      yield chunk as Uint8Array;
      opts.onProgress?.(sent, size);
    }
  }
  try {
    return await client.request(method, url, {
      query: {
        filename, alt: opts.importId === undefined ? opts.alt : undefined,
        new: opts.new === true && opts.importId === undefined && opts.replace === undefined ? "1" : undefined,
      },
      headers: opts.mimeType === undefined ? undefined : { "Content-Type": opts.mimeType },
      body: chunks(),
      contentLength: size,
    });
  } catch (e) {
    // Cloudflare answers a body over the plan's limit before the Worker runs, so there is no femtocms error in it.
    if (e instanceof ApiError && e.status === 413 && e.code === "http_413") {
      throw new ApiError(413, "payload_too_large", "The server refused the file as too large for one request (HTTP 413)", {
        hint: "The request body limit of the site's Cloudflare zone plan (100 MB on Free and Pro) is smaller than this file. Upload it in parts: the CLI does that for files over 64 MiB.",
      });
    }
    throw e;
  }
}

async function uploadInParts(client: FemtoClient, path: string, size: number, filename: string, opts: UploadFileOpts): Promise<unknown> {
  const retryDelay = opts.retryDelayMs ?? 500;
  // The current version before anything is sent: after a lost complete, only a newer one can be this replace.
  const before = opts.replace === undefined ? 0 : ((await versionsOf(client, opts.replace))[0]?.version ?? 0);
  let session: SessionInfo;
  if (opts.resume !== undefined) {
    session = await client.request<SessionInfo>("GET", `/api/media/uploads/${encodeURIComponent(opts.resume)}`);
    // Parts of another file would be joined with the stored ones into a corrupt item, so the file must be the same one.
    if (session.size !== undefined && session.size !== size) {
      throw new Error(
        `${path} is not the file of upload ${opts.resume}: it is ${size} bytes and the upload is ${session.size} bytes. ` +
        "To upload this file anyway, start it again without --resume",
      );
    }
    if (session.filename !== undefined && session.filename !== filename) {
      throw new Error(
        `${path} would be stored as "${filename}" but upload ${opts.resume} is for "${session.filename}". ` +
        `Use the same file, give --filename "${session.filename}" if it is the same file under another name, or start again without --resume`,
      );
    }
  } else {
    session = await client.request<SessionInfo>("POST", "/api/media/uploads", {
      json: {
        filename, size,
        ...(opts.mimeType !== undefined && { mimeType: opts.mimeType }),
        ...(opts.alt !== undefined && { alt: opts.alt }),
        ...(opts.replace !== undefined && { replace: opts.replace }),
        ...(opts.importId !== undefined && { importId: opts.importId }),
      },
    });
  }
  const { uploadId, partSize, partCount } = session;
  // Printed at once, not only when the upload fails: a killed process (Ctrl-C, a timeout) never gets to print an error.
  if (opts.resume === undefined) {
    const command = resumeCommand(uploadId, path, opts);
    if (command) process.stderr.write(`Upload ${uploadId} started. If it is interrupted, continue it with: ${command}\n`);
  }
  const base = `/api/media/uploads/${encodeURIComponent(uploadId)}`;
  const have = new Set(session.parts ?? []);

  try {
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(Math.min(partSize, size));
      let sent = 0;
      for (let n = 1; n <= partCount; n++) {
        const offset = (n - 1) * partSize;
        const length = Math.min(partSize, size - offset);
        if (!have.has(n)) {
          let filled = 0;
          while (filled < length) {
            const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
            if (bytesRead === 0) throw new Error(`${path} changed while it was being uploaded (it ended at byte ${offset + filled} of ${size})`);
            filled += bytesRead;
          }
          await sendPart(client, `${base}/parts/${n}`, buffer.subarray(0, length), retryDelay);
        }
        sent += length;
        opts.onProgress?.(sent, size);
      }
    } finally {
      await handle.close();
    }
    return await complete(client, base, { size, filename, opts, retryDelay, before });
  } catch (e) {
    throw stopped(e, uploadId, path, opts);
  }
}

/** One part, sent again when the connection failed or the server had a problem; a refusal (4xx) will not change. */
async function sendPart(client: FemtoClient, url: string, chunk: Buffer, retryDelay: number): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await client.request("PUT", url, { body: chunk });
      return;
    } catch (e) {
      const retryable = !(e instanceof ApiError) || e.status >= 500 || e.status === 408 || e.status === 429;
      if (!retryable || attempt >= PART_RETRIES) throw e;
      await sleep(retryDelay * (attempt + 1));
    }
  }
}

/**
 * Completes the session. A second complete is not_found, so when the answer never came (a network error) the session
 * is looked at before the upload is called failed: still there means complete again, gone means the first one worked.
 */
async function complete(
  client: FemtoClient, base: string, c: { size: number; filename: string; opts: UploadFileOpts; retryDelay: number; before: number },
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.request("POST", `${base}/complete`);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      const state = await client.request("GET", base).then(
        () => "open",
        (g) => (g instanceof ApiError && g.status === 404 ? "gone" : "unknown"),
      );
      if (state === "unknown" || (state === "open" && attempt >= PART_RETRIES)) throw e;
      if (state === "gone") {
        const found = await findFinished(client, c);
        if (found === undefined) throw e;
        return found;
      }
      await sleep(c.retryDelay * (attempt + 1));
    }
  }
}

interface VersionInfo { version: number; filename: string; size: number }
const versionsOf = async (client: FemtoClient, id: string) =>
  (await client.request<{ items: VersionInfo[] }>("GET", `/api/media/${encodeURIComponent(id)}/versions`)).items;

/**
 * The record that a complete whose answer was lost made, or undefined when it cannot be told. For a replace that is the
 * current version only when it is newer than `before` (the version when the upload started) and has this name and size.
 */
async function findFinished(
  client: FemtoClient, { size, filename, opts, before }: { size: number; filename: string; opts: UploadFileOpts; before: number },
): Promise<unknown> {
  if (opts.importId !== undefined) return { id: opts.importId };
  if (opts.replace !== undefined) {
    const [top] = await versionsOf(client, opts.replace);
    return top && top.version > before && top.size === size && top.filename === filename ? { id: opts.replace, ...top } : undefined;
  }
  const { items } = await client.request<{ items: { filename: string; size: number }[] }>("GET", "/api/media", { query: { limit: "20" } });
  return items.find((m) => m.size === size && m.filename === filename);
}

/** The command that continues a session, or "" when it cannot be resumed from the command line (an import). */
function resumeCommand(uploadId: string, path: string, opts: UploadFileOpts): string {
  if (opts.importId !== undefined) return "";
  const shown = /\s/.test(path) ? JSON.stringify(path) : path;
  return opts.replace !== undefined
    ? `femtocms media replace ${opts.replace} ${shown} --resume ${uploadId}`
    : `femtocms media upload ${shown} --resume ${uploadId}`;
}

/** The error of a session that stopped, with how to continue it. The session stays on the server for 24 hours. */
function stopped(e: unknown, uploadId: string, path: string, opts: UploadFileOpts): Error {
  if (e instanceof ApiError && e.code === "not_found") return e; // the session is gone: there is nothing to resume
  const command = resumeCommand(uploadId, path, opts);
  const note = `Upload ${uploadId} is not finished (the parts that were sent are kept for 24 hours).${command && ` Continue it with: ${command}`}`;
  const reason = e instanceof Error ? e.message : String(e);
  return e instanceof ApiError
    ? new ApiError(e.status, e.code, `${reason}\n${note}`, { issues: e.issues, hint: e.hint })
    : new Error(`${reason}\n${note}`);
}
