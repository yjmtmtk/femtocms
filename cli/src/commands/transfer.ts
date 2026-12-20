// `export` and `import`: a site's data.json and media/ written to a folder, and read back into an empty site (deploy's move uses both).
import { createWriteStream, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { Command } from "commander";
import { ApiError, FemtoClient } from "../client";
import { MEDIA_ID_RE } from "../../../worker/src/core/ids";
import { hashKey } from "../../../worker/src/core/key-format";
import { uploadFile } from "../media-upload";
import type { Connection } from "../config";
import { findLocalDir, localUrl, readLocalState } from "../deploy/local";
import { print } from "../output";
import { clientFor, connectionFor, guarded, isJson, messageOption } from "./shared";

/** Only what the CLI reads; the server writes and reads the rest (createdBy, formUpload and others) and import sends it back as is. */
interface ExportedMedia { id: string; filename?: string; mimeType?: string; url?: string; private?: false | string }
interface ExportFile { collections?: unknown[]; entries?: unknown[]; media?: ExportedMedia[]; dropped?: DroppedValue[] }

/** A stored value the server left out of the export because it fails its field's current definition. */
export interface DroppedValue { collection: string; entry: string; path: string; message: string }

const DROPPED_SHOWN = 10;

/**
 * A warning naming the values an export left out, or "" when there are none. Shows `max` of them (10 by default: `export`
 * keeps the full list in data.json); deploy shows all, because its export is a temporary folder.
 */
export function droppedNotice(dropped: DroppedValue[], max = DROPPED_SHOWN): string {
  if (dropped.length === 0) return "";
  const n = dropped.length;
  const lines = [
    `Left out ${n} value${n === 1 ? "" : "s"} that ${n === 1 ? "does" : "do"} not pass ${n === 1 ? "its field's" : "their fields'"} current definition:`,
    ...dropped.slice(0, max).map((d) => `  ${d.collection} ${d.entry} ${d.path}: ${d.message}`),
  ];
  if (n > max) lines.push(`  ... and ${n - max} more (all are listed under "dropped" in data.json)`);
  return lines.join("\n");
}

/** A file name that is safe to join onto a directory: basename only, no separators or control characters. */
export function safeFilename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "file" : cleaned.slice(0, 200);
}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export interface ExportOpts { out?: string; fetch?: typeof fetch }

export interface ExportResult { dir: string; collections: number; entries: number; media: number; dropped: DroppedValue[] }

export async function exportCmd(client: FemtoClient, opts: ExportOpts): Promise<ExportResult> {
  const dir = opts.out ?? `./femtocms-export-${timestamp()}`;
  const data = await client.request<ExportFile>("GET", "/api/export");
  const download = opts.fetch ?? globalThis.fetch;
  const mediaDir = join(dir, "media");
  mkdirSync(mediaDir, { recursive: true });

  // Media first, data.json last: a half-finished export never looks complete. A file on this site is downloaded with the profile's headers, a private one also with the key; a file elsewhere gets nothing (a private one fails).
  for (const m of data.media ?? []) {
    const fail = (why: string) => new Error(`Could not download media ${m.id}: ${why}`);
    if (!m.url) throw fail("it has no url");
    let res: Response;
    try {
      res = await download(m.url, client.downloadInit(m.url, typeof m.private === "string"));
    } catch (e) {
      throw fail((e as Error).message);
    }
    if (!res.ok) throw fail(`HTTP ${res.status} (${m.url})`);
    if (!res.body) throw fail("the response has no body");
    // Streamed to disk, so a file of any size never sits in memory. A broken download leaves no half file behind.
    const target = join(mediaDir, `${safeFilename(m.id)}-${safeFilename(m.filename ?? "file")}`);
    try {
      await pipeline(Readable.fromWeb(res.body as unknown as NodeReadableStream), createWriteStream(target));
    } catch (e) {
      rmSync(target, { force: true });
      throw fail((e as Error).message);
    }
  }
  // Drafts, user names and key hashes: readable by this user only.
  writeFileSync(join(dir, "data.json"), JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  return {
    dir, collections: data.collections?.length ?? 0, entries: data.entries?.length ?? 0, media: data.media?.length ?? 0,
    dropped: Array.isArray(data.dropped) ? data.dropped : [],
  };
}

export const LOCAL_KEY_LEFT_OUT = "Left out the local owner key: it is printed by femtocms dev and must not work in production.";

/**
 * Removes the key with this hash from an export's data.json; true when there was one. The local owner key is printed on
 * every `dev` start and sits in `.femtocms/local.json`, so an export of the local site must not carry it into production
 * (production has its own owner key from deploy). Used by `export` from the local site and by deploy's move.
 */
export async function dropKey(exportDir: string, plainKey: string): Promise<boolean> {
  const path = join(exportDir, "data.json");
  const data = JSON.parse(readFileSync(path, "utf8")) as { keys?: { hash?: unknown }[] };
  if (!Array.isArray(data.keys)) return false;
  const hash = await hashKey(plainKey);
  const kept = data.keys.filter((k) => k?.hash !== hash);
  if (kept.length === data.keys.length) return false;
  data.keys = kept;
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  return true;
}

/**
 * True when the connection is the local site: resolved from `.femtocms/local.json`, or (through the environment or a saved
 * profile) with the local site's URL and key. Its export must not carry the local owner key.
 */
function isLocalSite(c: Connection): boolean {
  if (c.local) return true;
  try {
    const dir = findLocalDir(process.cwd());
    const state = dir ? readLocalState(dir) : undefined;
    return state !== undefined && c.profile.key === state.key && c.profile.url.replace(/\/+$/, "") === localUrl(state);
  } catch {
    return false; // an unreadable local.json: not known to be the local site
  }
}

/** True when the request never reached a Worker: the platform's own 404 page, with no femtocms JSON error in it. */
export function notReachedWorker(e: unknown): boolean {
  return e instanceof ApiError && e.status === 404 && e.code === "http_404";
}

/**
 * Runs one step of an import; deploy's move passes one that repeats a step a Worker deployed a moment ago did not answer.
 * `retryIf` narrows which failures may be repeated for this step.
 */
export type ImportStep = <T>(step: () => Promise<T>, retryIf?: (e: unknown) => boolean) => Promise<T>;

export async function importCmd(client: FemtoClient, dir: string, opts: { step?: ImportStep } = {}): Promise<unknown> {
  const step: ImportStep = opts.step ?? ((s) => s());
  const dataPath = join(dir, "data.json");
  let text: string;
  try {
    text = readFileSync(dataPath, "utf8");
  } catch (e) {
    throw new Error(`Could not read ${dataPath}: ${(e as Error).message}`);
  }
  let data: ExportFile;
  try {
    data = JSON.parse(text) as ExportFile;
  } catch {
    throw new Error(`Could not parse ${dataPath} as JSON`);
  }
  let localFiles: string[];
  try {
    localFiles = readdirSync(join(dir, "media")).sort();
  } catch {
    localFiles = [];
  }
  for (const m of data.media ?? []) {
    const local = MEDIA_ID_RE.test(m.id) ? localFiles.find((f) => f.startsWith(`${m.id}-`)) : undefined;
    if (!local) continue; // no local file: the server refuses it unless the file is already uploaded
    // Streamed from disk in one request up to 64 MiB, in an importId session above (the same helper as `media upload`).
    // Sent again as a whole when a step is repeated: an importId upload overwrites the same staged file.
    await step(() => uploadFile(client, join(dir, "media", local), {
      filename: m.filename ?? local.slice(m.id.length + 1), mimeType: m.mimeType || undefined, importId: m.id,
    }));
  }
  // Repeated only when it never reached the Worker. A lost connection may hide an import that is still running, and a
  // second one could then fail and remove the media files the first one points at; the caller checks production instead.
  return step(() => client.request("POST", "/api/import", { json: { data } }), notReachedWorker);
}

export function registerTransfer(program: Command): void {
  program
    .command("export")
    .description("Write data.json and media/ to a folder. The file holds user names, roles and key hashes: keep it private")
    .option("--out <dir>", "Output folder (default: ./femtocms-export-YYYYMMDD-HHmmss)")
    .action(
      guarded(async (o: { out?: string }, cmd: Command) => {
        const connection = connectionFor(cmd);
        const result = await exportCmd(new FemtoClient(connection.profile), o);
        const keyLeftOut = isLocalSite(connection) && (await dropKey(result.dir, connection.profile.key));
        print(keyLeftOut ? { ...result, leftOutLocalOwnerKey: true } : result, {
          json: isJson(cmd),
          human: (r) => {
            const x = r as ExportResult;
            return `Exported to ${x.dir} (collections ${x.collections}, entries ${x.entries}, media ${x.media})`;
          },
        });
        const notice = droppedNotice(result.dropped);
        if (notice) process.stderr.write(`${notice}\n`);
        if (keyLeftOut) process.stderr.write(`${LOCAL_KEY_LEFT_OUT}\n`);
        process.stderr.write("This export contains user names, roles and key hashes. Keep it private.\n");
      }),
    );

  messageOption(
    program
      .command("import <dir>")
      .description(
        "Import from a folder written by export, into an empty site only. Files in media/ are sent with PUT /api/media/<id> before the data is validated" +
          " (if the import fails, the server removes them again; running the import again sends them again)",
      ),
  ).action(
      guarded(async (dir: string, _o: object, cmd: Command) => {
        print(await importCmd(clientFor(cmd), dir), {
          json: isJson(cmd),
          human: (r) => {
            const x = r as { collections: number; entries: number; media: number };
            return `Imported (collections ${x.collections}, entries ${x.entries}, media ${x.media})`;
          },
        });
      }),
    );
}
