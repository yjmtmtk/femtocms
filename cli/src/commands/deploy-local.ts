import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative } from "node:path";
import { ApiError, FemtoClient } from "../client";
import { loadConfig } from "../config";
import { LOCAL_DIR, findLocalDir, localUrl, readLocalState, stateDir, writeLocalState, type LocalState } from "../deploy/local";
import { runnerConfig, type LocalRun, type LocalStarter } from "../deploy/local-server";
import { droppedNotice, dropKey, exportCmd, importCmd, notReachedWorker, type ImportStep } from "./admin";
import { assertLocalSchema, embedLines, provision, servedKey, type ProvisionOpts } from "./deploy";
import { chooseSite, collectionsAt, prepareStatic } from "../site/attach";
import type { ScanCollection } from "../site/scan";
import type { SiteRoutes } from "../../../worker/src/site/routes";
import { actionNeededLines } from "../deploy/upgrade-notes";
import { VERSION } from "../../../worker/src/version";

export interface DeployOpts extends Omit<ProvisionOpts, "name"> {
  /** Production name; default: the production recorded in `.femtocms/local.json`, else "femtocms". */
  name?: string;
  /** Where to look for `.femtocms/` (walking up the parent folders). */
  cwd: string;
  /** Starts the local runner: for the local schema check, and to serve the local site for the transfer when it is not running. */
  local: LocalStarter;
  /** Print the URL, key and snippets through `log` (default true; --json turns it off). */
  showSummary?: boolean;
  /** `--site <dir|none>`: a static site folder to serve with the Worker (remembered); default: the remembered one. */
  site?: string;
}

export interface Deployed {
  /** Profile name of the production site. */
  name: string;
  url: string;
  key: string;
  mcpUrl: string;
  keyIsNew: boolean;
  /** True only when this run moved the local content into production. */
  transferred: boolean;
  /** The site folder served with the Worker, relative to the project folder; null without one. */
  site: string | null;
  /** Files of the project that still point at the local server (relative to the project folder). */
  localUrlFiles: string[];
  /** True when the search for those files hit its limits, so other files may still point at the local server. */
  localUrlScanStoppedEarly: boolean;
  /** The local site, which `--local` still reaches from this folder. */
  localUrl: string;
  /** How to reach the local site from this folder. */
  localHint: string;
}

const DEFAULT_NAME = "femtocms";

// deploy stops the local server it started, and export --local needs one running: hence "femtocms dev in another terminal".
const BY_HAND = "with femtocms dev running in another terminal, run femtocms export --local --out <folder>, then femtocms import <folder>";

const NOT_MOVED_RETRY = `To retry, run femtocms deploy again, or move the content by hand: ${BY_HAND}`;

// The import writes all of D1 in one batch, but a lost answer can still hide that it went through. Import works only into
// an empty site, so a production that may hold some of the content has to be started over.
const START_OVER = "run femtocms destroy, then femtocms deploy again";
const FINISH_BY_HAND =
  "Production may now hold part of the local content, so femtocms deploy will not move it again. " +
  `To start over, ${START_OVER}`;

// Content right after an empty check: this import wrote it, in one batch, so it is most likely all there. No transfer mark
// is written, and a deploy again prints the summary this one did not reach (it sees content and moves nothing).
const HOLDS_CONTENT =
  "Production already holds content: the import most likely went through and only its answer was lost. " +
  "Run femtocms deploy again to finish: it moves nothing and prints the summary. " +
  `Only if entries are missing (check with femtocms entries list <collection>), ${START_OVER}`;

/** The failure happened while writing to production, so production may hold some of the content: it is looked at again. */
class PartialImportError extends Error {}

// Import works only into an empty site, so content already in production cannot be merged with the local content.
const MANUAL_MOVE = `To move the local content into production again, ${START_OVER} (destroy deletes what production holds)`;

// --- finding local URLs in the project ----------------------------------------------------------

const SKIP_DIRS = new Set(["node_modules", ".git", LOCAL_DIR, "dist"]);
const TEXT_EXTS = new Set([".html", ".htm", ".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".vue", ".svelte", ".astro", ".md", ".json"]);
const MAX_FILE_BYTES = 1024 * 1024;

/** How far the search goes: a `.femtocms` in a big folder (the home folder, say) must not make deploy read all of it. */
export interface ScanLimits { maxDepth: number; maxEntries: number }
const SCAN_LIMITS: ScanLimits = { maxDepth: 8, maxEntries: 5000 };

/**
 * Relative paths of the text files under `cwd` that mention `127.0.0.1:<port>` or `localhost:<port>`, sorted.
 * Skips node_modules, .git, .femtocms and dist, symbolic links, and files over 1 MB. Only reads; never rewrites.
 * Looks at most `maxEntries` files and folders, `maxDepth` folders deep; `stoppedEarly` says a limit was hit.
 */
export function findLocalUrlFiles(cwd: string, port: number, limits: ScanLimits = SCAN_LIMITS): { files: string[]; stoppedEarly: boolean } {
  const pattern = new RegExp(`(?:127\\.0\\.0\\.1|localhost):${port}(?!\\d)`);
  const found: string[] = [];
  let seen = 0;
  let stoppedEarly = false;
  const walk = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable folder: nothing to report
    }
    for (const e of entries) {
      if (++seen > limits.maxEntries) {
        stoppedEarly = true;
        return;
      }
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (depth >= limits.maxDepth) stoppedEarly = true;
        else walk(path, depth + 1);
        continue;
      }
      if (!e.isFile() || !TEXT_EXTS.has(extname(e.name).toLowerCase())) continue;
      try {
        if (statSync(path).size > MAX_FILE_BYTES) continue;
        if (pattern.test(readFileSync(path, "utf8"))) found.push(relative(cwd, path));
      } catch {
        // unreadable file: skip it
      }
    }
  };
  walk(cwd, 0);
  return { files: found.sort(), stoppedEarly };
}

// --- the local server ----------------------------------------------------------------------------

/** True when something answers HTTP at the local URL (any status). */
async function answers(url: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    await fetchImpl(`${url}/`, { signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  }
}

// --- deploy --------------------------------------------------------------------------------------

type Page = { items?: unknown };

/** Empty means no collection, no media and nothing in the trash. Any failed or odd answer throws: we never guess "empty". */
/**
 * The collections the route table is built from: production's once it has content; the local ones when production is empty
 * (they are moved there by this deploy) or cannot be read with the saved key (provision makes a new one).
 */
async function collectionsForSite(saved: { url: string; key: string }, fetchImpl: typeof fetch, local: ScanCollection[]): Promise<ScanCollection[]> {
  try {
    if (await productionIsEmpty(new FemtoClient(saved, fetchImpl))) return local;
  } catch {
    return local;
  }
  return collectionsAt(saved, fetchImpl);
}

async function productionIsEmpty(client: FemtoClient): Promise<boolean> {
  for (const path of ["/api/collections", "/api/media", "/api/trash"]) {
    const page = await client.request<Page>("GET", path);
    if (!Array.isArray(page?.items)) throw new Error(`GET ${path} did not return a list`);
    if (page.items.length > 0) return false;
  }
  return true;
}

const WORKER_UP_INTERVAL_MS = 2000;
const WORKER_UP_TIMEOUT_MS = 60_000;

/**
 * True for an answer from an edge that does not run a Worker deployed a moment ago yet: the platform's own 404 page (no
 * femtocms JSON error in it) or no connection at all. A 404 that femtocms answered is a real answer.
 */
export function isColdEdge(e: unknown): boolean {
  if (e instanceof ApiError) return notReachedWorker(e);
  return e instanceof Error && e.message.startsWith("Could not connect");
}

/**
 * Runs each step it is given again while the new Worker is not up yet (isColdEdge, or the step's own narrower `retryIf`),
 * every 2 s, for up to a minute shared by all its steps. Any other failure, and the last one, is thrown as it is.
 */
function waitForWorker(url: string, sleep: (ms: number) => Promise<void>, log: (s: string) => void): ImportStep {
  let waited = 0;
  return async (step, retryIf = isColdEdge) => {
    for (;;) {
      try {
        return await step();
      } catch (e) {
        if (!retryIf(e) || waited >= WORKER_UP_TIMEOUT_MS) throw e;
        if (waited === 0) log(`Waiting for the new Worker to answer at ${url}`);
        await sleep(WORKER_UP_INTERVAL_MS);
        waited += WORKER_UP_INTERVAL_MS;
      }
    }
  };
}

/**
 * Copies the local content (collections, entries, media), users and keys into production, starting the local server in
 * the background if it is not running (no time limit: the first npx fetch of miniflare can take minutes; a runner that
 * exits early rejects with its output). The local owner key is left out. Returns that key: a runner that had to renew it
 * has already saved the new one to local.json (`state` is what local.json holds now).
 */
async function transfer(
  dir: string, state: LocalState, prod: FemtoClient,
  opts: { log: (s: string) => void; fetch?: typeof fetch; local: LocalStarter; step: ImportStep },
): Promise<string> {
  const fetchImpl = opts.fetch ?? fetch;
  const url = localUrl(state);
  const work = mkdtempSync(join(tmpdir(), "femtocms-transfer-"));
  try {
    let key = state.key;
    let server: LocalRun | undefined;
    const out = join(work, "export");
    try {
      if (!(await answers(url, fetchImpl))) {
        opts.log("Starting the local server to read its content");
        // The runner brings the local database up to date (migrations, key) before it serves it.
        server = await opts.local(runnerConfig(dir, state, "serve"), { cwd: dir, foreground: false });
        const served = await servedKey(server);
        if (served.key !== key) {
          key = served.key;
          writeLocalState(dir, { ...state, key });
          if (served.keyIsNew) opts.log("Issued a new owner key (the saved one no longer works).");
        }
      }
      opts.log("Exporting the local content");
      const exported = await exportCmd(new FemtoClient({ url, key }, fetchImpl), { out, fetch: fetchImpl });
      const notice = droppedNotice(exported.dropped, Infinity); // all: this export folder is deleted afterwards
      if (notice) opts.log(notice);
    } finally {
      await server?.stop();
    }
    await dropKey(out, key);
    opts.log("Importing it into production");
    try {
      await importCmd(prod, out, { step: opts.step });
    } catch (e) {
      throw new PartialImportError((e as Error).message);
    }
    return key;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Creates (or updates) production with cf and, the first time only, moves the local content there. The content moves
 * only into a production that is truly empty, so old local content can never overwrite a live site. Never changes
 * `config.current`; `.femtocms/local.json` records the production name, so commands in this folder reach production.
 */
export async function runDeploy(opts: DeployOpts): Promise<Deployed> {
  const { log } = opts;
  const dir = findLocalDir(opts.cwd);
  const state = dir ? readLocalState(dir) : undefined;
  if (!dir || !state) throw new Error("No local site here. Run femtocms dev first, then femtocms deploy");
  const projectDir = dirname(dir);
  const name = opts.name ?? state.production ?? DEFAULT_NAME;
  const siteChoice = chooseSite({ flag: opts.site, cwd: opts.cwd, projectDir, remembered: state.site });
  let localCollections: ScanCollection[] = [];
  // Before any call to Cloudflare: an outdated local database would otherwise be moved into a production that is created for it.
  // With no local database yet there is nothing to check, and starting the runner would only create one.
  if (existsSync(join(stateDir(dir), "v3"))) {
    const check = await opts.local(runnerConfig(dir, state, "check"), { cwd: dir, foreground: false });
    await check.exited; // a check run exits after its result: the database is free again before the transfer opens it
    assertLocalSchema(check.result);
    if ("collections" in check.result && check.result.collections) localCollections = check.result.collections;
  }
  // Read before provision saves the profile: a production destroyed since the transfer comes back empty.
  const existedBefore = Object.hasOwn(loadConfig().profiles, name);
  const saved = existedBefore ? loadConfig().profiles[name] : undefined;
  const fetchImpl = opts.fetch ?? fetch;
  // Still before any call to Cloudflare: a bad folder changes nothing. (Whether production has a site attached that this
  // deploy would take down is read from its database in provision, before migrations and the Worker deploy.)
  const staticSite = siteChoice.dir
    ? prepareStatic(siteChoice.dir, saved ? await collectionsForSite(saved, fetchImpl, localCollections) : localCollections, log)
    : undefined;

  const { local: _l, cwd: _c, showSummary: _v, site: _s, ...provisionOpts } = opts;
  const prod = await provision({ ...provisionOpts, name, staticSite, detachSite: siteChoice.detach });

  // The transfer mark belongs to the production it was made for: deploying under another name checks again, and so does
  // a production that was not saved before this run (destroyed, then created anew). The emptiness check is the real guard.
  const alreadyMoved = existedBefore && state.production === name && state.transferredAt !== undefined;
  const linked: LocalState = { ...state, production: name };
  if (!alreadyMoved) delete linked.transferredAt;
  if (siteChoice.remember === null) delete linked.site;
  else if (siteChoice.remember !== undefined) linked.site = siteChoice.remember;
  writeLocalState(dir, linked);

  let transferred = false;
  if (alreadyMoved) {
    log(`The local content was already moved to production (${state.transferredAt}). It is not moved again. ${MANUAL_MOVE}`);
  } else {
    const client = new FemtoClient({ url: prod.url, key: prod.key }, opts.fetch);
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    // A Worker deployed a moment ago may not answer everywhere yet: the check, the move and the check after a failed move
    // each wait up to a minute for it.
    const isEmpty = () => waitForWorker(prod.url, sleep, log)(() => productionIsEmpty(client));
    let empty: boolean;
    try {
      empty = await isEmpty();
    } catch (e) {
      throw new Error(
        `Production "${name}" was created at ${prod.url}, but checking whether it is empty failed (${(e as Error).message}), ` +
          `so the local content was not moved. ${NOT_MOVED_RETRY}`,
      );
    }
    if (!empty) {
      log(`Production "${name}" already has content (collections, media or items in the trash), so the local content was not moved.`);
      log(MANUAL_MOVE);
    } else {
      let key: string;
      try {
        key = await transfer(dir, linked, client, { log, fetch: opts.fetch, local: opts.local, step: waitForWorker(prod.url, sleep, log) });
      } catch (e) {
        if (e instanceof PartialImportError) {
          // What production holds now tells what happened. Unknown when it cannot be read.
          const nowEmpty = await isEmpty().catch(() => undefined);
          const failed = `Production "${name}" was created at ${prod.url}, but moving the local content failed`;
          if (nowEmpty === true) throw new Error(`${failed} (${e.message}). Production is still empty, so nothing was moved. ${NOT_MOVED_RETRY}`);
          if (nowEmpty === false) throw new Error(`${failed} (${e.message}). ${HOLDS_CONTENT}`);
          throw new Error(`${failed} part way (${e.message}). ${FINISH_BY_HAND}`);
        }
        throw new Error(`Production "${name}" was created at ${prod.url}, but the local content was not moved (${(e as Error).message}). ${NOT_MOVED_RETRY}`);
      }
      writeLocalState(dir, { ...linked, key, transferredAt: new Date().toISOString() });
      transferred = true;
      log("Moved the local content (collections, entries and media) to production");
    }
  }

  const scan = findLocalUrlFiles(projectDir, state.port);
  const out: Deployed = {
    name, url: prod.url, key: prod.key, mcpUrl: prod.mcpUrl, keyIsNew: prod.keyIsNew, transferred,
    localUrlFiles: scan.files, localUrlScanStoppedEarly: scan.stoppedEarly,
    localUrl: localUrl(state),
    localHint: `Add --local to commands run in this folder to reach the local site (${localUrl(state)}) instead`,
    site: staticSite ? linked.site ?? null : null,
  };
  if (staticSite) log(`The site in ${linked.site ?? siteChoice.dir} is served at ${prod.url}/ (${staticSite.routes.length} article URL pattern(s)).`);
  if (opts.showSummary !== false) for (const line of deploySummaryLines(out, staticSite?.routes)) log(line);
  // Only when the saved production answered a version before this deploy: a first deploy has nothing to change.
  if (prod.previousVersion !== null) {
    try {
      for (const line of actionNeededLines(prod.previousVersion, VERSION)) log(line);
    } catch {
      // advice only
    }
  }
  return out;
}

/** routes: the article routes of the site folder served with it (`--site`). */
export function deploySummaryLines(out: Deployed, routes: SiteRoutes = []): string[] {
  const local = out.localUrl;
  const folder = [
    `Commands run in this folder now use the production site "${out.name}".`,
    `  ${out.localHint} (femtocms dev still runs it).`,
  ];
  const files = out.localUrlFiles.length > 0
    ? [
      `These files still point at the local server (${local}). Change it to ${out.url} (femtocms does not edit your files):`,
      ...out.localUrlFiles.map((f) => `  ${f}`),
    ]
    : out.localUrlScanStoppedEarly
      ? [`No file found that points at the local server (${local}) in the part of the project searched.`]
      : [`No file in this project points at the local server (${local}).`];
  if (out.localUrlScanStoppedEarly) {
    files.push(
      `  The search stopped early (it looks at ${SCAN_LIMITS.maxEntries} files and folders, ${SCAN_LIMITS.maxDepth} folders deep at most), ` +
        "so other files may still point at the local server.",
    );
  }
  return [
    "",
    "femtocms is deployed.",
    "",
    `Site name: ${out.name}`,
    `API URL:   ${out.url}`,
    `Owner key: ${out.key}`,
    out.keyIsNew
      ? "  This key is shown only this once. Save it somewhere safe, such as a password manager (the server stores only a hash)."
      : "  The saved key still works, so it was reused.",
    `MCP URL:   ${out.mcpUrl}`,
    "",
    ...folder,
    "",
    ...files,
    "",
    "To point the MCP server in Claude Code at production (remove the local one first if it uses the same name: claude mcp remove femtocms):",
    `  claude mcp add --transport http femtocms ${out.mcpUrl} --header "Authorization: Bearer ${out.key}"`,
    `claude.ai / ChatGPT: add ${out.mcpUrl} as a custom connector and paste your key when asked.`,
    "",
    ...embedLines(out.url, out.site !== null, routes),
    "",
  ];
}
