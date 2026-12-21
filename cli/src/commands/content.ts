// `collections`, `usage`, `preview` and `trash`, and the registration of every content command (collections, entries, media,
// usage, preview, trash), in that order.
import { extname } from "node:path";
import type { Command } from "commander";
import type { FemtoClient } from "../client";
import { humanList, items, str, table, type Obj } from "../output";
import { sizeLabel } from "../../../worker/src/render/core.js";
import { isObject } from "../../../worker/src/core/ids";
import { DEFAULT_PREVIEW_TTL_SECONDS, MAX_PREVIEW_TTL_SECONDS, previewSiteHint } from "../../../worker/src/core/preview-hint";
import { entryPath, readText, registerEntries, type EntryRef } from "./entries";
import { files, registerMedia } from "./media";
import { clientFor, collect, guarded, messageOption, out } from "./shared";

// --- collections --------------------------------------------------------------------------------

/** A collection definition file: JSON only (a `.yaml` / `.yml` file is refused before it is read). */
function readDefinition(path: string): Obj {
  if ([".yaml", ".yml"].includes(extname(path).toLowerCase())) {
    throw new Error(`${path} is YAML. Collection definitions are JSON only: write the same keys as JSON (femtocms guide news prints an example)`);
  }
  const text = readText(path, "definition file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${path} is not valid JSON (collection definitions are JSON only): ${(e as Error).message}`);
  }
  if (!isObject(parsed)) throw new Error(`${path} must contain a collection definition object`);
  return parsed;
}

export async function collectionsList(client: FemtoClient): Promise<unknown> {
  return client.request("GET", "/api/collections");
}

export async function collectionsGet(client: FemtoClient, name: string): Promise<unknown> {
  return client.request("GET", `/api/collections/${encodeURIComponent(name)}`);
}

export async function collectionsCreate(client: FemtoClient, opts: { file?: string }): Promise<unknown> {
  if (!opts.file) throw new Error("Pass --file with the collection definition (JSON) to create");
  return client.request("POST", "/api/collections", { json: readDefinition(opts.file) });
}

export async function collectionsUpdate(
  client: FemtoClient, name: string, opts: { file?: string; allowRemove?: string[] },
): Promise<unknown> {
  if (!opts.file) throw new Error("Pass --file with the collection definition (JSON) to update with");
  const def = readDefinition(opts.file);
  const json = opts.allowRemove?.length ? { ...def, allowRemove: opts.allowRemove } : def;
  return client.request("PATCH", `/api/collections/${encodeURIComponent(name)}`, { json });
}

export async function collectionsDelete(client: FemtoClient, name: string): Promise<unknown> {
  await client.request("DELETE", `/api/collections/${encodeURIComponent(name)}`);
  return { trashed: name };
}

export async function usageCmd(client: FemtoClient): Promise<unknown> {
  return client.request("GET", "/api/usage");
}

/** What `collections update` prints: the name, then one line per removed field that held a value (the answer's `removed`). */
export function collectionUpdatedText(name: string): (r: unknown) => string {
  return r => {
    const removed = (r as Obj).removed;
    const lines = [`Updated: ${name}`];
    for (const x of Array.isArray(removed) ? (removed as Obj[]) : []) {
      const n = typeof x.entries === "number" ? x.entries : 0;
      lines.push(`Removed "${str(x.field)}" from ${n.toLocaleString("en-US")} ${n === 1 ? "entry" : "entries"} (kept in revisions)`);
    }
    return lines.join("\n");
  };
}

/** What `preview` prints: the link, the token, and how to see the draft in the website's own design (the MCP tool's
 *  previewSiteHint): the entry's page from the collection's href (pageUrl) when it has one. */
export function previewText(r: unknown): string {
  const token = str((r as Obj).token);
  return [str((r as Obj).url), `Token: ${token}`, previewSiteHint(token, str((r as Obj).pageUrl))].join("\n");
}

/** --ttl goes to the server as typed (a whole number as a number); the server checks the range and answers with its own error. */
export async function previewCmd(client: FemtoClient, [collection, id]: EntryRef, opts: { ttl?: string }): Promise<unknown> {
  if (opts.ttl === undefined) return client.request("POST", entryPath(collection, id, "/preview"));
  return client.request("POST", entryPath(collection, id, "/preview"), { json: { ttlSeconds: /^\d+$/.test(opts.ttl) ? Number(opts.ttl) : opts.ttl } });
}

// --- trash --------------------------------------------------------------------------------------

export async function trashList(client: FemtoClient): Promise<unknown> {
  return client.request("GET", "/api/trash");
}

export async function trashRestore(client: FemtoClient, id: string, _opts: object): Promise<unknown> {
  return client.request("POST", `/api/trash/${encodeURIComponent(id)}/restore`);
}

export async function trashEmpty(client: FemtoClient): Promise<unknown> {
  return client.request("DELETE", "/api/trash");
}

/** What `usage` prints: sizes next to the Cloudflare limits (D1 500 MB on Workers Free, 10 GB on Workers Paid; R2 10 GB free storage on both), and a warning when the database or media is near its limit. */
export function usageText(r: unknown): string {
  const o = r as { database?: Obj; media?: Obj; entries?: Obj; storageWarning?: boolean; databaseWarning?: boolean };
  const db = o.database?.bytes;
  const media = (o.media ?? {}) as Obj;
  const part = (k: string, label: string) => {
    const b = (media[k] ?? {}) as Obj;
    return ["  " + label, files(Number(b.count) || 0), sizeLabel(Number(b.bytes) || 0)];
  };
  const e = (o.entries ?? {}) as Obj;
  return [
    `D1 database: ${typeof db === "number" ? sizeLabel(db) : "unknown"} (Workers Free: 500 MB, Workers Paid: 10 GB)`,
    ...(o.databaseWarning === true ? ["Warning: the database is at 80 % or more of the Workers Free limit (500 MB); Workers Paid allows 10 GB."] : []),
    `Media (R2): ${files(Number(media.count) || 0)}, ${sizeLabel(Number(media.bytes) || 0)} with every kept version and unfinished upload (free tier: 10 GB)`,
    table([part("inUse", "in use"), part("unused", "unused"), part("recent", "recent"), part("trashed", "trashed"), part("orphans", "form uploads"), part("uploads", "uploads")]),
    ...(o.storageWarning === true ? [
      "Warning: media storage is at 80 % or more of the 10 GB free storage. Check with the owner before uploading more large files; " +
      "femtocms media prune lists unused media, and old versions go on their own (the newest 10 of each file are kept).",
    ] : []),
    `Entries: ${Number(e.count) || 0} entries, ${Number(e.drafts) || 0} drafts, ${Number(e.trashed) || 0} in the trash, ${Number(e.revisions) || 0} revisions`,
  ].join("\n");
}

// --- commander wiring ---------------------------------------------------------------------------

export function registerContent(program: Command): void {
  const collections = program.command("collections").description("Manage collections (schemas)");
  collections
    .command("list")
    .description("List collections")
    .action(guarded(async (_o: object, cmd: Command) => {
      out(cmd, await collectionsList(clientFor(cmd)), (r) =>
        humanList(["name", "kind", "fields", "restricted", "label"], items(r).map((c) => [
          str(c.name), str(c.kind), String(Array.isArray(c.fields) ? c.fields.length : 0), c.restricted === true ? "yes" : "-", str(c.label),
        ])));
    }));
  collections
    .command("get <name>")
    .description("Show a collection definition")
    .action(guarded(async (name: string, _o: object, cmd: Command) => {
      out(cmd, await collectionsGet(clientFor(cmd), name));
    }));
  messageOption(
    collections
      .command("create")
      .description("Create a collection from a definition file (POSTs the content of --file)")
      .option("--file <path>", "Definition file (JSON)")
  )
    .action(guarded(async (o: { file?: string }, cmd: Command) => {
      out(cmd, await collectionsCreate(clientFor(cmd), o), (r) => `Created: ${str((r as Obj).name)}`);
    }));
  messageOption(
    collections
      .command("update <name>")
      .description("Update a collection definition (PATCHes the content of --file)")
      .option("--file <path>", "Definition file (JSON)")
      .option("--allow-remove <field>", "Remove this field although entries hold values in it (repeatable; list.sub for a field inside a list); its values are deleted (each entry keeps them in a revision)", collect, [])
  )
    .action(guarded(async (name: string, o: { file?: string; allowRemove?: string[] }, cmd: Command) => {
      out(cmd, await collectionsUpdate(clientFor(cmd), name, o), collectionUpdatedText(name));
    }));
  messageOption(
    collections
      .command("delete <name>")
      .description("Move a collection to the trash")
  )
    .action(guarded(async (name: string, _o: object, cmd: Command) => {
      out(cmd, await collectionsDelete(clientFor(cmd), name), () => `Moved to the trash: ${name}`);
    }));

  registerEntries(program);
  registerMedia(program);

  program
    .command("usage")
    .description("Show how much of the free storage the database and media use")
    .action(guarded(async (_o: object, cmd: Command) => {
      out(cmd, await usageCmd(clientFor(cmd)), usageText);
    }));

  program
    .command("preview <collection> <id>")
    .description("Print a preview URL for a draft")
    .option("--ttl <seconds>", `Lifetime in seconds (1 to ${MAX_PREVIEW_TTL_SECONDS}; default ${DEFAULT_PREVIEW_TTL_SECONDS} = 24 hours)`)
    .action(guarded(async (c: string, id: string, o: { ttl?: string }, cmd: Command) => {
      out(cmd, await previewCmd(clientFor(cmd), [c, id], o), previewText);
    }));

  const trash = program.command("trash").description("Manage the trash");
  trash
    .command("list")
    .description("List what is in the trash")
    .action(guarded(async (_o: object, cmd: Command) => {
      out(cmd, await trashList(clientFor(cmd)), (r) =>
        humanList(["type", "id", "title", "deletedAt"], items(r).map((t) => [str(t.type), str(t.id), str(t.title), str(t.deletedAt)])));
    }));
  messageOption(
    trash
      .command("restore <id>")
      .description("Restore an item from the trash")
  )
    .action(guarded(async (id: string, o: object, cmd: Command) => {
      out(cmd, await trashRestore(clientFor(cmd), id, o), () => `Restored: ${id}`);
    }));
  messageOption(
    trash
      .command("empty")
      .description("Empty the trash: delete everything in it for good (manager or admin)")
  )
    .action(guarded(async (_o: object, cmd: Command) => {
      out(cmd, await trashEmpty(clientFor(cmd)), (r) => `Trash emptied (${str((r as Obj).deleted)} items)`);
    }));
}
