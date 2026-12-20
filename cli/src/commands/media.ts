// `media`: upload, replace, versions, restore, update, copy, url, list, delete and prune.
import type { Command } from "commander";
import type { FemtoClient } from "../client";
import { uploadFile, type UploadFileOpts } from "../media-upload";
import { humanList, items, str, totalLine, type Obj } from "../output";
import { sizeLabel } from "../../../worker/src/render/core.js";
import { clientFor, guarded, isJson, messageOption, out } from "./shared";

type FileOpts = Pick<UploadFileOpts, "filename" | "resume" | "onProgress" | "retryDelayMs">;
export interface MediaUploadOpts extends FileOpts { alt?: string; url?: string; new?: boolean; private?: string }

/** Exactly one source: the path of a local file (`what`) or --url; --resume only with a file. */
function checkSource(path: string | undefined, opts: { url?: string; resume?: string }, what: string): void {
  if ((path === undefined) === (opts.url === undefined)) throw new Error(`Give either the path of ${what} or --url <url>, not both`);
  if (opts.url !== undefined && opts.resume !== undefined) throw new Error("--resume continues the upload of a file: give the file, not --url");
}

/** A local file (any size: one request, or parts with --resume) or, with --url, a remote file the server downloads (JSON { url }). Exactly one of the two. */
export async function mediaUpload(client: FemtoClient, path: string | undefined, opts: MediaUploadOpts): Promise<unknown> {
  checkSource(path, opts, "a file to upload");
  if (opts.resume !== undefined && opts.private !== undefined) {
    throw new Error("--private cannot be used with --resume: the collection is set when the upload starts (a resumed upload keeps the one it started with)");
  }
  if (opts.url !== undefined) {
    return client.request("POST", "/api/media", {
      query: { new: opts.new === true ? "1" : undefined, private: opts.private },
      json: {
        url: opts.url, ...(opts.alt !== undefined && { alt: opts.alt }), ...(opts.filename !== undefined && { filename: opts.filename }),
      },
    });
  }
  return uploadFile(client, path!, opts);
}

export interface MediaReplaceOpts extends FileOpts { url?: string }

/** The file of an item changes and its id stays (a new version). A local file or, with --url, a remote one. Editor, manager or admin. */
export async function mediaReplace(client: FemtoClient, id: string, path: string | undefined, opts: MediaReplaceOpts): Promise<unknown> {
  checkSource(path, opts, "the new file");
  if (opts.url !== undefined) {
    return client.request("POST", `/api/media/${encodeURIComponent(id)}/replace`, {
      json: { url: opts.url, ...(opts.filename !== undefined && { filename: opts.filename }) },
    });
  }
  return uploadFile(client, path!, { ...opts, replace: id });
}

export async function mediaVersions(client: FemtoClient, id: string): Promise<unknown> {
  return client.request("GET", `/api/media/${encodeURIComponent(id)}/versions`);
}

/** Makes an earlier version current again, as a new version (so a restore can be undone). Editor, manager or admin. */
export async function mediaRestore(client: FemtoClient, id: string, opts: { version: string }): Promise<unknown> {
  return client.request("POST", `/api/media/${encodeURIComponent(id)}/versions/${encodeURIComponent(opts.version)}/restore`);
}

/** `public` makes a private file public (editor, manager or admin); a file never moves to another collection (`media copy` does that). */
export async function mediaUpdate(client: FemtoClient, id: string, opts: { alt?: string; public?: boolean }): Promise<unknown> {
  if (opts.alt === undefined && opts.public !== true) throw new Error("Nothing to change. Pass --alt <text> or --public");
  return client.request("PATCH", `/api/media/${encodeURIComponent(id)}`, {
    json: { ...(opts.alt !== undefined && { alt: opts.alt }), ...(opts.public === true && { private: false }) },
  });
}

/** A copy of a file made inside Cloudflare (no download): private to a collection, or public. Exactly one of the two. */
export async function mediaCopy(client: FemtoClient, id: string, opts: { private?: string; public?: boolean }): Promise<unknown> {
  if ((opts.private === undefined) === (opts.public !== true)) throw new Error("Pass --private <collection> or --public (exactly one)");
  return client.request("POST", `/api/media/${encodeURIComponent(id)}/copy`, { json: { private: opts.public === true ? false : opts.private } });
}

/** A link to a private file that works without a key. `expires` goes as typed (`12h`, `7d`), a whole number as seconds. */
export async function mediaUrl(client: FemtoClient, id: string, opts: { expires?: string }): Promise<unknown> {
  const e = opts.expires;
  const json = e === undefined ? {} : { expires: /^\d+$/.test(e) ? Number(e) : e };
  return client.request("POST", `/api/media/${encodeURIComponent(id)}/url`, { json });
}

export async function mediaList(client: FemtoClient, opts: { limit?: string | number; offset?: string | number }): Promise<unknown> {
  return client.request("GET", "/api/media", {
    query: {
      limit: opts.limit === undefined ? undefined : String(opts.limit),
      offset: opts.offset === undefined ? undefined : String(opts.offset),
      total: "1",
    },
  });
}

/**
 * All or nothing: media an entry uses is refused (the error names the entries) unless `force`.
 * `permanent` deletes the caller's own unused uploads for good instead (the server refuses it with `force`).
 */
export async function mediaDelete(client: FemtoClient, ids: string[], opts: { force?: boolean; permanent?: boolean }): Promise<unknown> {
  const json = opts.permanent ? { ids, permanent: true, ...(opts.force ? { force: true } : {}) } : { ids, force: !!opts.force };
  return client.request("POST", "/api/media/delete", { json });
}

export async function mediaPrune(client: FemtoClient, opts: { apply?: boolean }): Promise<unknown> {
  return client.request("POST", "/api/media/prune", { json: { apply: !!opts.apply } });
}

/** "1 file", "2 files". */
export const files = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

/** What `media prune` prints: the candidates and the next step (dry run), or what moved and how to undo or finish it. */
export function pruneText(r: unknown): string {
  const o = r as Obj;
  const list = items(r);
  const bytes = sizeLabel(Number(o.bytes) || 0);
  const swept = Array.isArray(o.swept) ? o.swept.length : 0;
  const sweptLine = swept === 0 ? "" : `Deleted for good ${swept} form upload${swept === 1 ? "" : "s"} no entry used.`;
  const withSwept = (text: string) => (sweptLine === "" ? text : text + "\n" + sweptLine);
  if (list.length === 0) {
    return withSwept(o.applied === true ? "Nothing was moved to the trash." : "Nothing to prune: no unused media (or it is all less than 1 hour old).");
  }
  const rows = humanList(["id", "filename", "size"], list.map((m) => [str(m.id), str(m.filename), sizeLabel(Number(m.size) || 0)]));
  if (o.applied === true) {
    return withSwept([
      `Moved ${files(list.length)} (${bytes}) to the trash:`, rows, "",
      "To undo: femtocms trash restore <id>",
      "To free the space for good, a manager or admin runs: femtocms trash empty (this permanently deletes everything in the trash, not only these files)",
    ].join("\n"));
  }
  return [
    `${files(list.length)} (${bytes}) ${list.length === 1 ? "is" : "are"} not used by any entry and ${list.length === 1 ? "is" : "are"} at least 1 hour old:`, rows, "",
    "Media used only in the website's own HTML (not in an entry) is listed too, so check the list before applying.",
    "Applying checks again when it runs and moves what is unused then, which can differ from this list.",
    "To move them to the trash: femtocms media prune --apply",
  ].join("\n");
}

/** What `media url` prints: the link, then when it ends. */
export function mediaUrlText(r: unknown): string {
  const o = r as Obj;
  return `${str(o.url)}\nWorks until ${str(o.expiresAt)}.`;
}

/** What `media list` prints: a `private` column (the file's collection, or `-`) after the size. */
export function mediaListText(r: unknown): string {
  return humanList(["id", "filename", "mimeType", "size", "private", "createdBy", "alt"], items(r).map((m) => [
    str(m.id), str(m.filename), str(m.mimeType), str(m.size), typeof m.private === "string" ? m.private : "-", m.createdBy == null ? "-" : str(m.createdBy), str(m.alt),
  ])) + totalLine(r);
}

/** What `media versions` prints: newest first, the one that is live marked. */
export function versionsText(r: unknown): string {
  return humanList(
    ["version", "filename", "size", "createdAt", "createdBy", ""],
    items(r).map((v) => [str(v.version), str(v.filename), sizeLabel(Number(v.size) || 0), str(v.createdAt), str(v.createdBy) || "-", v.current === true ? "current" : ""]),
  );
}

/** One line for an uploaded or replaced item, then the server's warning (a replace that changes the type) if there is one. */
export function storedText(verb: string): (r: unknown) => string {
  return (r) => {
    const o = r as Obj;
    if (o.existing === true) return `Already uploaded: ${str(o.id)} (same file)  ${str(o.url)}`;
    const collection = typeof o.private === "string" ? o.private : undefined;
    const line = `${verb}: ${str(o.id)} (version ${str(o.version)}${collection === undefined ? "" : `, private to ${collection}`})  ${str(o.url)}`;
    const text = collection !== undefined
      ? `${line}\nThe link works until ${str(o.urlExpiresAt)}; femtocms media url ${str(o.id)} makes a new one.`
      : line;
    return typeof o.warning === "string" ? `${text}\nWarning: ${o.warning}` : text;
  };
}

/** Progress on stderr: only on a terminal and never with --json, so scripts and AI tools read clean output. */
function progressFor(cmd: Command): { onProgress?: (sent: number, total: number) => void; done: () => void } {
  if (isJson(cmd) || process.stderr.isTTY !== true) return { done() {} };
  let shown = false;
  return {
    onProgress(sent, total) {
      shown = true;
      process.stderr.write(`\r${sizeLabel(sent)} / ${sizeLabel(total)} (${total === 0 ? 100 : Math.floor((sent / total) * 100)} %)`);
    },
    done() {
      if (shown) process.stderr.write("\n");
    },
  };
}

export function registerMedia(program: Command): void {
  const media = program.command("media").description("Manage media");
  messageOption(
    media
      .command("upload [file]")
      .description("Upload a file of any size (a local file or --url, not both). Large files go up in parts; an interrupted upload can be resumed")
      .option("--url <url>", "http(s) URL for the server to download (instead of a file)")
      .option("--alt <text>", "Alt text")
      .option("--filename <name>", "File name to store (default: the file name, or the end of the URL)")
      .option("--resume <uploadId>", "Continue an interrupted upload of the same file (the id is in the error it ended with)")
      .option("--new", "Upload a new item even when the site already has this file")
      .option("--private <collection>", "Store the file as private to this collection (one with public: false): it opens only for keys that can read that collection, or with a link that ends (media url)")
  )
    .action(guarded(async (file: string | undefined, o: MediaUploadOpts, cmd: Command) => {
      const progress = progressFor(cmd);
      try {
        out(cmd, await mediaUpload(clientFor(cmd), file, { ...o, onProgress: progress.onProgress }), storedText("Uploaded"));
      } finally {
        progress.done();
      }
    }));
  messageOption(
    media
      .command("replace <id> [file]")
      .description("Replace the file of media and keep its id: a new version, and the address that follows the newest one stays the same (editor, manager or admin)")
      .option("--url <url>", "http(s) URL for the server to download (instead of a file)")
      .option("--filename <name>", "File name to store (default: the file name, or the end of the URL)")
      .option("--resume <uploadId>", "Continue an interrupted upload of the same file")
  )
    .action(guarded(async (id: string, file: string | undefined, o: MediaReplaceOpts, cmd: Command) => {
      const progress = progressFor(cmd);
      try {
        out(cmd, await mediaReplace(clientFor(cmd), id, file, { ...o, onProgress: progress.onProgress }), storedText("Replaced"));
      } finally {
        progress.done();
      }
    }));
  media
    .command("versions <id>")
    .description("List the kept versions of media (the newest 10), newest first")
    .action(guarded(async (id: string, _o: object, cmd: Command) => {
      out(cmd, await mediaVersions(clientFor(cmd), id), versionsText);
    }));
  messageOption(
    media
      .command("restore <id>")
      .description("Make an earlier version current again, as a new version (editor, manager or admin)")
      .requiredOption("--version <n>", "The version to bring back (see media versions)")
  )
    .action(guarded(async (id: string, o: { version: string }, cmd: Command) => {
      out(cmd, await mediaRestore(clientFor(cmd), id, o), (r) => `Restored: ${id} is now version ${str((r as Obj).version)} (the file of version ${o.version})`);
    }));
  messageOption(
    media
      .command("update <id>")
      .description("Change the alt text of media, or make a private file public (editor, manager or admin; the file and URL stay as they are)")
      .option("--alt <text>", "New alt text (an empty string clears it)")
      .option("--public", "Make a private file public for good: anyone with its address can open it. To make it private again, copy it (media copy)")
  )
    .action(guarded(async (id: string, o: { alt?: string; public?: boolean }, cmd: Command) => {
      out(cmd, await mediaUpdate(clientFor(cmd), id, o), () => `Updated: ${id}`);
    }));
  messageOption(
    media
      .command("copy <id>")
      .description("Copy a file into a new item inside Cloudflare (nothing is downloaded): into a collection with --private, or public with --public. The source stays as it is.")
      .option("--private <collection>", "The collection the copy belongs to (one with public: false)")
      .option("--public", "Make the copy public (of a private file: needs the same rights as media update --public)")
  )
    .action(guarded(async (id: string, o: { private?: string; public?: boolean }, cmd: Command) => {
      out(cmd, await mediaCopy(clientFor(cmd), id, o), storedText("Copied"));
    }));
  media
    .command("url <id>")
    .description("A link to a private file that works without a key until it ends (default 1 hour, at most 7 days)")
    .option("--expires <12h|7d|seconds>", "How long the link works (default 1 hour, at most 7 days)")
    .action(guarded(async (id: string, o: { expires?: string }, cmd: Command) => {
      out(cmd, await mediaUrl(clientFor(cmd), id, o), mediaUrlText);
    }));
  media
    .command("list")
    .description("List media")
    .option("--limit <n>", "Number of items (default 10, max 100)")
    .option("--offset <n>", "Start position")
    .action(guarded(async (o: { limit?: string; offset?: string }, cmd: Command) => {
      out(cmd, await mediaList(clientFor(cmd), o), mediaListText);
    }));
  messageOption(
    media
      .command("delete <id...>")
      .description("Move media to the trash (an editor, manager or admin any media; a contributor only media it uploaded that no entry uses; up to 100 ids; media prune clears unused files in bulk). Nothing moves if an entry uses any of them, unless --force")
      .option("--force", "Also move media that entries use (their pages show a missing file until it is restored; editor, manager or admin)")
      .option("--permanent", "Delete for good instead, skipping the trash: only media you uploaded that no entry, trashed entry, revision or collection field default mentions (any role that uploads)")
  )
    .action(guarded(async (ids: string[], o: { force?: boolean; permanent?: boolean }, cmd: Command) => {
      out(cmd, await mediaDelete(clientFor(cmd), ids, o), (r) => {
        const deleted = (r as Obj).deleted as string[] | undefined;
        if (deleted) return `Deleted for good: ${deleted.join(", ")}`;
        return `Moved to the trash: ${(((r as Obj).trashed as string[] | undefined) ?? ids).join(", ")}`;
      });
    }));

  messageOption(
    media
      .command("prune")
      .description("Find media no entry uses (at least 1 hour old) and, with --apply, move it to the trash (editor, manager or admin)")
      .option("--apply", "Move them to the trash (without it, only list them)")
  )
    .action(guarded(async (o: { apply?: boolean }, cmd: Command) => {
      out(cmd, await mediaPrune(clientFor(cmd), o), (r) => pruneText(r));
    }));
}
