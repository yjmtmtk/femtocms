import { createWriteStream, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { Command } from "commander";
import { ApiError, FemtoClient, isSameWorker } from "../client";
import { MEDIA_ID_RE } from "../../../worker/src/core/ids";
import { hashKey, noSuchUserHint, parseDuration } from "../../../worker/src/core/key-format";
import { uploadFile } from "../media-upload";
import { PROFILE_NAME_RE, loadConfig, resolveProfile, saveConfig, type Connection, type Profile } from "../config";
import { parseHeaderFlag } from "../headers";
import { findLocalDir, localUrl, readLocalState } from "../deploy/local";
import { print, printError, table } from "../output";
import { VERSION } from "../../../worker/src/version";
import { handoverMessage, isWebsiteUrl, type HandoverRole } from "../../../worker/src/core/handover";

const KEY_SHOWN = 16;

const IP_HELP = "Allow the key only from this IP address or range (as Cloudflare's CF-Connecting-IP shows it), such as 203.0.113.0/24. Repeat for up to 20";
const HOST_HELP = "Allow the key only on this host name, such as admin.example.com. Repeat for up to 20";

/** Default profile name: the URL's hostname reduced to [a-z0-9-]. */
function profileNameFromUrl(url: URL): string {
  const name = url.hostname.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return name.slice(0, 64) || "default";
}

/** Run a command body, routing any failure through printError (never prints keys). */
export function guarded<A extends unknown[]>(
  fn: (...args: A) => Promise<void> | void,
): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      const cmd = args[args.length - 1] as Command;
      printError(e, { json: Boolean(cmd.optsWithGlobals().json) });
    }
  };
}

export const isJson = (cmd: Command): boolean => Boolean(cmd.optsWithGlobals().json);

/** The connection that --profile, the environment, .femtocms/ or the current profile selects. */
function connectionFor(cmd: Command): Connection {
  return resolveProfile({
    profile: cmd.optsWithGlobals().profile as string | undefined,
    local: cmd.optsWithGlobals().local as boolean | undefined,
    cwd: process.cwd(),
    env: process.env,
  });
}

/** The API client for the profile that --profile, the environment, .femtocms/ or the current profile selects. */
export function clientFor(cmd: Command): FemtoClient {
  return new FemtoClient(connectionFor(cmd).profile, undefined, { message: messageOf(cmd) });
}

/** The help text of `-m`, and the option itself: added to write commands only, so Commander refuses it on a read. */
export function messageOption(cmd: Command): Command {
  return cmd.option("-m, --message <text>", "Why you make this change, in one line (up to 500 characters); shown in femtocms activity and entries revisions");
}

/** The `-m/--message` the command was given (never checked here: the server is the one place that does). */
export const messageOf = (cmd: Command): string | undefined => cmd.opts().message as string | undefined;

// --- keys ---------------------------------------------------------------------------------------

export interface KeysCreateOpts {
  invite?: boolean; replace?: boolean; label?: string; website?: string; expires?: string; limit?: string[]; ip?: string[]; host?: string[];
}
/** A new key (`{ key, info }`), or with `--invite` the invitation note (`{ info, invitation }`): the ticket is never printed by itself and there is no key. */
export type KeysCreateResult = { key: string; info: KeyInfo } | { info: KeyInfo; invitation: string };

export interface KeyInfo {
  id: string; user: { id: string; name: string }; label: string | null; prefix: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null;
  parentKeyId: string | null; clientId: string | null;
  expiresAt: string | null; expired: boolean; limits: string[] | null; usage: { limit: string; count: number }[] | null;
  /** Where the key may be used from: the key's own rule (a child key also follows its parent's). Absent from an older Worker's answer. */
  where?: { ip?: string[]; host?: string[] } | null;
  /** When the key was last refused for its place. */
  refusedAt?: string | null;
  /** null for a key not made by an invitation; `{ until, used: false }` while the invitation is unused, `{ until: null, used: true }` once exchanged. Absent from an older Worker's answer. */
  invitation?: { until: string | null; used: boolean } | null;
}

/** The `expires` column of `keys list`: the time (UTC), with `expired` once it has passed; `-` for a key that never expires. */
const expiresOf = (k: KeyInfo): string => (k.expiresAt ? (k.expired ? `${k.expiresAt} expired` : k.expiresAt) : "-");

/** The `limits` column: each limit with the writes counted in its current window, `5/minute 2/5, 100/day 40/100`. */
function limitsOf(k: KeyInfo): string {
  if (!k.limits) return "-";
  return k.limits.map((limit, i) => `${limit} ${k.usage?.[i]?.count ?? 0}/${limit.split("/")[0]}`).join(", ");
}

/** The `where` column: `-` for none, `(parent)` for a connection key, else each kind present as its first value and `+N` for the rest. */
function whereOf(k: KeyInfo): string {
  if (k.parentKeyId) return "(parent)";
  if (!k.where) return "-";
  const kinds = (["ip", "host"] as const).flatMap((kind) => {
    const values = k.where?.[kind];
    return values && values.length > 0 ? [`${kind} ${values[0]}${values.length > 1 ? ` +${values.length - 1}` : ""}`] : [];
  });
  return kinds.length > 0 ? kinds.join("; ") : "-";
}

/** The `via` column of `keys list`: the parent key, then the host of the app's client_id (the name an app gives itself is not proof of who it is). */
function viaOf(k: KeyInfo): string {
  let host = "";
  if (k.clientId) {
    try {
      host = new URL(k.clientId).host;
    } catch {
      host = k.clientId;
    }
  }
  return `${k.parentKeyId ?? "-"}${host ? ` (${host})` : ""}`;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

/** ASCII-only case folding, like the server's name matching. */
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

interface WhereBody { ip?: string[]; host?: string[] }

/** The `where` of a request from `--ip` and `--host`; undefined when neither was given. */
function whereBody(opts: { ip?: string[]; host?: string[] }): WhereBody | undefined {
  const where: WhereBody = {};
  if (opts.ip && opts.ip.length > 0) where.ip = opts.ip;
  if (opts.host && opts.host.length > 0) where.host = opts.host;
  return Object.keys(where).length > 0 ? where : undefined;
}

/** The key an older Worker made without its rule is revoked at once, and the person is told to upgrade. Always throws. */
async function revokeUnruled(client: FemtoClient, id: string): Promise<never> {
  const older = "This site's Worker is older than 0.32.0 and made the key without the --ip/--host rule";
  try {
    await keysRevoke(client, id, {});
  } catch (e) {
    throw new Error(`${older}, and revoking it failed (${(e as Error).message}). Run femtocms keys revoke ${id} now, then femtocms upgrade`);
  }
  throw new Error(`${older}, so the key was revoked at once. Run femtocms upgrade, then create the key again`);
}

/**
 * Creates a key for an existing user and prints it once; the server never shows it again.
 * With `invite` it makes an invitation instead (`{ info, invitation }`, no key): the person exchanges its one-time ticket once for
 * their own key, and `invitation` is the handover message that holds it; `website` (only with `invite`) adds its Website line.
 * The user's role and the site name are read first, so a reader, an unknown user or a failed read leaves no unused invitation behind.
 */
export async function keysCreate(client: FemtoClient, user: string, opts: KeysCreateOpts = {}): Promise<KeysCreateResult> {
  if (opts.website !== undefined && !opts.invite) throw new Error("--website is only used with --invite");
  if (opts.website !== undefined && !isWebsiteUrl(opts.website)) {
    throw new Error(`--website must be an absolute http:// or https:// URL, got "${opts.website}"`);
  }
  const body: { invitation?: true; label?: string; replace?: true; expiresAt?: string; limits?: string[]; where?: WhereBody } = {};
  if (opts.invite) body.invitation = true;
  if (opts.label !== undefined) body.label = opts.label;
  if (opts.replace) body.replace = true;
  // `7d` and `12h` count from now; anything else (a date or a date-time) is for the server to read and check.
  if (opts.expires !== undefined) body.expiresAt = parseDuration(opts.expires, new Date()) ?? opts.expires;
  if (opts.limit && opts.limit.length > 0) body.limits = opts.limit;
  const where = whereBody(opts);
  if (where) body.where = where;
  const path = `/api/users/${encodeURIComponent(user)}/keys`;
  if (!opts.invite) {
    const made = await client.request<{ key: string; info: KeyInfo }>("POST", path, { json: Object.keys(body).length > 0 ? body : undefined });
    // An older Worker ignores the rule and makes a key that works from anywhere: never keep that.
    if (where && made.info.where === undefined) await revokeUnruled(client, made.info.id);
    return made;
  }

  const { items: users } = await client.request<{ items: { id: string; name: string; role: string; removedAt: string | null }[] }>("GET", "/api/users");
  const found = users.find((u) => u.id === user) ?? users.find((u) => fold(u.name) === fold(user));
  if (!found || found.removedAt) {
    throw new ApiError(404, "not_found", `User "${user}" not found`, {
      hint: noSuchUserHint(user, found ? found.name : null),
    });
  }
  if (found.role === "reader") {
    throw new ApiError(400, "bad_request", `${found.name} is a reader, and readers cannot use MCP, so there is no handover message`, {
      hint: "Use this key on a server and read through the HTTP API.",
    });
  }
  if (found.role === "submitter") {
    throw new ApiError(400, "bad_request", `${found.name} is a submitter, and submitters cannot use MCP, so there is no handover message`, {
      hint: "Use this key on a server and write through the HTTP API.",
    });
  }
  const role = found.role as HandoverRole;

  if (LOCAL_HOSTS.has(new URL(client.url).hostname)) {
    process.stderr.write("Warning: this site is local, so your teammate cannot reach it. Run this against your deployed site.\n");
  }
  // GET /api, not GET /: on a site deployed with --site, / is the site's page.
  const root = await client.request<{ site?: unknown }>("GET", "/api");
  // A Worker older than 0.33.0 refuses `invitation` as an unknown property, so no ticket is ever made without the rule.
  const { invitation: ticket, info } = await client.request<{ invitation: string; info: KeyInfo }>("POST", path, { json: body });
  const invitation = handoverMessage({
    siteName: typeof root?.site === "string" && root.site !== "" ? root.site : new URL(client.url).host,
    url: client.url,
    invitation: ticket,
    until: info.invitation!.until!,
    userName: found.name,
    role,
    version: VERSION,
    website: opts.website,
  });
  return { info, invitation };
}

/** Every key (revoked ones too), or only those of one user. */
export async function keysList(client: FemtoClient, user?: string): Promise<{ items: KeyInfo[] }> {
  return client.request("GET", "/api/keys", { query: { user } });
}

export interface KeysUpdateOpts { ip?: string[]; host?: string[]; anywhere?: boolean }

/** Changes where a key may be used from: the rule given replaces the old one, `--anywhere` removes it. Answers the key. */
export async function keysUpdate(client: FemtoClient, id: string, opts: KeysUpdateOpts = {}): Promise<KeyInfo> {
  const where = whereBody(opts);
  if (opts.anywhere && where) throw new Error("--anywhere cannot be combined with --ip or --host");
  if (!opts.anywhere && !where) throw new Error("Give --ip and/or --host, or --anywhere");
  return client.request<KeyInfo>("PATCH", `/api/keys/${encodeURIComponent(id)}`, { json: { where: where ?? null } });
}

export async function keysRevoke(client: FemtoClient, id: string, _opts: object): Promise<unknown> {
  return client.request("DELETE", `/api/keys/${encodeURIComponent(id)}`);
}

// --- export / import ----------------------------------------------------------------------------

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

export function registerAdmin(program: Command): void {
  program
    .command("login")
    .description("Save a site connection. The key is checked with GET /api/me before it is saved, and any role can log in")
    .requiredOption("--url <url>", "URL of the site")
    .requiredOption("--key <key>", "API key (fcms_...)")
    .option("--name <profile>", "Profile name (default: the host name of the URL)")
    .option(
      "--header <header>",
      'Send this header on every request to this site, such as an Access service token (CF-Access-Client-Id: ...). Repeat for more. Only header names are ever printed',
      (v: string, all: string[] = []) => [...all, v],
    )
    .action(
      guarded(async (o: { url: string; key: string; name?: string; header?: string[] }, cmd: Command) => {
        let parsed: URL;
        try {
          parsed = new URL(o.url);
        } catch {
          throw new Error(`Not a valid URL: ${o.url}`);
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new Error("The URL must start with http:// or https://");
        }
        if (parsed.protocol === "http:" && !LOCAL_HOSTS.has(parsed.hostname)) {
          throw new Error("Use https://: over http:// the key and the profile's headers travel in cleartext. Only a local site (127.0.0.1, localhost) may use http://");
        }
        const name = o.name ?? profileNameFromUrl(parsed);
        if (!PROFILE_NAME_RE.test(name)) {
          throw new Error(`The profile name "${name}" is not allowed. Use lowercase letters, digits and hyphens, starting with a letter or digit`);
        }
        const url = o.url.replace(/\/+$/, "");
        const given = o.header ? parseHeaderFlag(o.header) : {};
        const headers = Object.keys(given).length > 0 ? given : undefined;

        const client = new FemtoClient({ url, key: o.key, headers });
        const { user } = await client.request<{ user: { name: string; role: string } }>("GET", "/api/me");

        const config = loadConfig();
        const profile: Profile = { url, key: o.key, ...(headers ? { headers } : {}) };
        // A deployed profile that moves behind another URL (Access) keeps its Cloudflare details, but only when that URL
        // answers as the same Worker: a login to another site under the same name never inherits them.
        const before = Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined;
        if (before?.site && (await isSameWorker(client, before.site.workerName))) profile.site = before.site;
        config.profiles[name] = profile;
        config.current = name;
        saveConfig(config);

        const keyPrefix = o.key.slice(0, KEY_SHOWN);
        print(
          { profile: name, url, keyPrefix, user: { name: user.name, role: user.role }, headers: Object.keys(headers ?? {}) },
          {
            json: Boolean(cmd.optsWithGlobals().json),
            human: () =>
              `Logged in as ${user.name} (${user.role})\nProfile: ${name} (${url}) key: ${keyPrefix}...` +
              (headers ? `\nHeaders: ${Object.keys(headers).join(", ")}` : ""),
          },
        );
      }),
    );

  program
    .command("logout")
    .description("Remove a saved profile")
    .option("--name <profile>", "Profile to remove (default: the current profile)")
    .action(
      guarded(async (o: { name?: string }, cmd: Command) => {
        const config = loadConfig();
        const name = o.name ?? config.current;
        if (!name) throw new Error("There is no profile to remove. Pass --name");
        if (!Object.hasOwn(config.profiles, name)) {
          throw new Error(`The profile "${name}" is not saved`);
        }
        delete config.profiles[name];
        if (config.current === name) delete config.current;
        saveConfig(config);
        print(
          { removed: name },
          { json: Boolean(cmd.optsWithGlobals().json), human: () => `Logged out: ${name}` },
        );
      }),
    );

  const repeat = (v: string, all: string[] = []) => [...all, v];
  const keys = program.command("keys").description("Manage API keys (manager or admin). One user may have many keys");
  messageOption(
    keys
      .command("create <user>")
      .description("Create a key for an existing user (the key is shown only once). Add the user first with users add"),
  )
    .option("--invite", "Print a short invitation for the person (CMS URL, a one-time invitation they exchange for their own key within 7 days, a link to the docs, role) instead of a key")
    .option("--website <url>", "With --invite: the public website whose pages show the CMS content, added to the invitation")
    .option("--label <text>", "Name what uses this key (for example claude-code), so you can tell your keys apart")
    .option("--replace", "Revoke the user's other keys")
    .option("--expires <date|7d|12h>", "The key stops working then: a date (2026-12-31, ends that day in UTC), a date-time with Z or an offset, or a duration from now")
    .option("--limit <n/per>", "At most n writes per minute, hour, day, month or year (UTC), such as 5/minute. Repeat for up to three. A submitter's key gets 5/minute and 100/day when none is given", (v: string, all: string[] = []) => [...all, v])
    .option("--ip <range>", IP_HELP, repeat)
    .option("--host <name>", HOST_HELP, repeat)
    .action(
      guarded(async (user: string, o: KeysCreateOpts, cmd: Command) => {
        print(await keysCreate(clientFor(cmd), user, o), {
          json: isJson(cmd),
          human: (r) => {
            if ("invitation" in (r as KeysCreateResult)) return (r as { invitation: string }).invitation;
            const { key, info } = r as { key: string; info: KeyInfo };
            return `${key}\nid: ${info.id}  user: ${info.user.name}\nThis key will not be shown again. Save it now`;
          },
        });
      }),
    );
  messageOption(
    keys
      .command("update <id>")
      .description("Change where a key may be used from: the rule given replaces the old one (connection keys follow their parent)"),
  )
    .option("--ip <range>", IP_HELP, repeat)
    .option("--host <name>", HOST_HELP, repeat)
    .option("--anywhere", "Remove the rule: the key works from anywhere")
    .action(
      guarded(async (id: string, o: KeysUpdateOpts, cmd: Command) => {
        print(await keysUpdate(clientFor(cmd), id, o), {
          json: isJson(cmd),
          human: (r) => `Updated: ${id} (where: ${whereOf(r as KeyInfo)})`,
        });
      }),
    );
  keys
    .command("list [user]")
    .description("List API keys, or the keys of one user")
    .action(
      guarded(async (user: string | undefined, _o: object, cmd: Command) => {
        print(await keysList(clientFor(cmd), user), {
          json: isJson(cmd),
          human: (r) => {
            const rows = (r as { items: KeyInfo[] }).items.map((k) => [
              k.id, k.user.name, k.label ?? "-", k.prefix, viaOf(k), k.createdAt, k.lastUsedAt ?? "-", expiresOf(k), limitsOf(k), whereOf(k), k.refusedAt ?? "-",
              k.revokedAt ? "revoked" : "active",
            ]);
            return rows.length === 0 ? "(none)" : table([["id", "user", "label", "prefix", "via", "created", "last used", "expires", "limits", "where", "refused", "state"], ...rows]);
          },
        });
      }),
    );
  messageOption(keys.command("revoke <id>").description("Revoke an API key (the owner's last active key cannot be revoked)")).action(
      guarded(async (id: string, o: object, cmd: Command) => {
        print(await keysRevoke(clientFor(cmd), id, o), { json: isJson(cmd), human: () => `Revoked: ${id}` });
      }),
    );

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
