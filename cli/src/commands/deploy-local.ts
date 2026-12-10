import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative } from "node:path";
import { FemtoClient } from "../client";
import { loadConfig, resolveProfile } from "../config";
import { LOCAL_DIR, findLocalDir, localUrl, readLocalState, writeLocalState, type LocalState } from "../deploy/local";
import { resolveTool, type Runner, type ToolSpec } from "../deploy/tools";
import { exportCmd, importCmd } from "./admin";
import { provision, runDev, wranglerDevArgs, type InitOpts } from "./deploy";

/** The local server for the duration of the transfer. */
export type StartLocal = (dir: string, s: LocalState) => Promise<{ stop(): Promise<void> }>;

export interface DeployOpts extends Omit<InitOpts, "name"> {
  /** Production name; default: the production recorded in `.femtocms/local.json`, else "femtocms" (as init). */
  name?: string;
  /** Where to look for `.femtocms/` (walking up, like femtocms.json). */
  cwd: string;
  startLocal: StartLocal;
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
  /** Files of the project that still point at the local server (relative to the project folder). */
  localUrlFiles: string[];
  /** True when the search for those files hit its limits, so other files may still point at the local server. */
  localUrlScanStoppedEarly: boolean;
  /** The site that femtocms commands run in this folder now talk to (without --profile, --local or environment variables). */
  thisFolderUses: string;
  /** The local site, which `--local` still reaches from this folder. */
  localUrl: string;
  /** How to reach the local site from this folder. */
  localHint: string;
}

const DEFAULT_NAME = "femtocms"; // the same default as `init --name`

// deploy stops the local server it started, and export --local needs one running: hence "femtocms dev in another terminal".
const BY_HAND = "with femtocms dev running in another terminal, run femtocms export --local --out <folder>, then femtocms import <folder>";

const NOT_MOVED_RETRY = `To retry, run femtocms deploy again, or move the content by hand: ${BY_HAND}`;

// After the first media upload production is no longer empty, so deploy would refuse to move the content again.
// Media uploads and a merge import overwrite rows with the same ids, so importing the same export again finishes the job.
const FINISH_BY_HAND =
  "Production may now hold part of the local content, so femtocms deploy will not move it again. " +
  `To finish, ${BY_HAND} in this folder ` +
  "(a merge into production: what already arrived is overwritten with the same content)";

/** The failure happened while writing to production, so production may hold part of the content. */
class PartialImportError extends Error {}

const MANUAL_MOVE = `To move local content by hand: ${BY_HAND} (add --replace --confirm <site> to replace what production has)`;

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

const START_TIMEOUT_MS = 60_000;
const POLL_MS = 500;

/** True when something answers HTTP at the local URL (any status). */
async function answers(url: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    await fetchImpl(`${url}/`, { signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  }
}

/**
 * The default StartLocal: runs `wrangler dev` in the background (no shell) and waits until `GET <localUrl>/` answers
 * (60 s at most). `stop()` ends it. The wrangler command is resolved only when a server is actually needed.
 */
export function wranglerStarter(deps: { spec?: () => Promise<ToolSpec>; fetch?: typeof fetch } = {}): StartLocal {
  return async (dir, s) => {
    const spec = await (deps.spec ?? (() => resolveTool("wrangler")))();
    const fetchImpl = deps.fetch ?? fetch;
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
    delete env.FORCE_COLOR;
    const child = spawn(spec.command, [...spec.args, ...wranglerDevArgs(dir, s)], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (d: Buffer) => void (output = (output + d.toString("utf8")).slice(-4000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let exited: number | null | undefined;
    const exit = new Promise<void>((resolve) => {
      child.on("error", (e) => {
        output += `\n${e.message}`;
        exited = exited ?? 1;
        resolve();
      });
      child.on("close", (code) => {
        exited = code ?? 1;
        resolve();
      });
    });
    const stop = async () => {
      if (exited !== undefined) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exit;
      clearTimeout(timer);
    };

    const url = localUrl(s);
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      if (exited !== undefined) {
        throw new Error(`The local server stopped before it was ready (exit code ${exited}). End of its output:\n${output.trim().split("\n").slice(-15).join("\n")}`);
      }
      if (await answers(url, fetchImpl)) return { stop };
      if (Date.now() > deadline) {
        await stop();
        throw new Error(`The local server did not answer at ${url} within ${START_TIMEOUT_MS / 1000} seconds`);
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  };
}

// --- deploy --------------------------------------------------------------------------------------

type Page = { items?: unknown };

/** Empty means no collection, no media and nothing in the trash. Any failed or odd answer throws: we never guess "empty". */
async function productionIsEmpty(client: FemtoClient): Promise<boolean> {
  for (const path of ["/api/collections", "/api/media", "/api/trash"]) {
    const page = await client.request<Page>("GET", path);
    if (!Array.isArray(page?.items)) throw new Error(`GET ${path} did not return a list`);
    if (page.items.length > 0) return false;
  }
  return true;
}

/** Copies the local content (collections, entries, media) into production, starting the local server if needed. */
async function transfer(
  projectDir: string, dir: string, state: LocalState, prod: FemtoClient,
  opts: { cf: Runner; log: (s: string) => void; fetch?: typeof fetch; startLocal: StartLocal },
): Promise<void> {
  const fetchImpl = opts.fetch ?? fetch;
  const url = localUrl(state);
  const work = mkdtempSync(join(tmpdir(), "femtocms-transfer-"));
  try {
    let server: { stop(): Promise<void> } | undefined;
    if (!(await answers(url, fetchImpl))) {
      // Bring the local database up to date (migrations, key) before serving it.
      await runDev({
        cwd: projectDir, cf: opts.cf, log: opts.log, serve: false, showSummary: false,
        wrangler: async () => { throw new Error("wrangler is not run here"); },
      });
      opts.log("Starting the local server to read its content");
      server = await opts.startLocal(dir, state);
    }
    const out = join(work, "export");
    try {
      opts.log("Exporting the local content");
      await exportCmd(new FemtoClient({ url, key: state.key }, fetchImpl), { out, fetch: fetchImpl });
    } finally {
      await server?.stop();
    }
    opts.log("Importing it into production");
    try {
      await importCmd(prod, out, {}); // merge, which on an empty site is the same as a replace
    } catch (e) {
      throw new PartialImportError((e as Error).message);
    }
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
  if (!dir || !state) throw new Error("No local site here. Run femtocms dev first, or femtocms init to create production directly");
  const projectDir = dirname(dir);
  const name = opts.name ?? state.production ?? DEFAULT_NAME;
  // Read before provision saves the profile: a production destroyed since the transfer comes back empty.
  const existedBefore = Object.hasOwn(loadConfig().profiles, name);

  const { startLocal: _s, cwd: _c, showSummary: _v, ...provisionOpts } = opts;
  const prod = await provision({ ...provisionOpts, name, makeCurrent: false });

  // The transfer mark belongs to the production it was made for: deploying under another name checks again, and so does
  // a production that was not saved before this run (destroyed, then created anew). The emptiness check is the real guard.
  const alreadyMoved = existedBefore && state.production === name && state.transferredAt !== undefined;
  const linked: LocalState = { ...state, production: name };
  if (!alreadyMoved) delete linked.transferredAt;
  writeLocalState(dir, linked);

  let transferred = false;
  if (alreadyMoved) {
    log(`The local content was already moved to production (${state.transferredAt}). It is not moved again. ${MANUAL_MOVE}`);
  } else {
    const client = new FemtoClient({ url: prod.url, key: prod.key }, opts.fetch);
    let empty: boolean;
    try {
      empty = await productionIsEmpty(client);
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
      try {
        await transfer(projectDir, dir, state, client, { cf: opts.cf, log, fetch: opts.fetch, startLocal: opts.startLocal });
      } catch (e) {
        if (e instanceof PartialImportError) {
          throw new Error(`Production "${name}" was created at ${prod.url}, but moving the local content failed part way (${e.message}). ${FINISH_BY_HAND}`);
        }
        throw new Error(`Production "${name}" was created at ${prod.url}, but the local content was not moved (${(e as Error).message}). ${NOT_MOVED_RETRY}`);
      }
      writeLocalState(dir, { ...linked, transferredAt: new Date().toISOString() });
      transferred = true;
      log("Moved the local content (collections, entries and media) to production");
    }
  }

  const scan = findLocalUrlFiles(projectDir, state.port);
  let thisFolderUses = name;
  try {
    thisFolderUses = resolveProfile({ cwd: opts.cwd, env: {} }).name; // femtocms.json, if there is one, still wins
  } catch {
    // an unreadable femtocms.json is reported by the next command that needs it
  }
  const out: Deployed = {
    name, url: prod.url, key: prod.key, mcpUrl: prod.mcpUrl, keyIsNew: prod.keyIsNew, transferred,
    localUrlFiles: scan.files, localUrlScanStoppedEarly: scan.stoppedEarly, thisFolderUses,
    localUrl: localUrl(state),
    localHint: `Add --local to commands run in this folder to reach the local site (${localUrl(state)}) instead`,
  };
  if (opts.showSummary !== false) for (const line of deploySummaryLines(out)) log(line);
  return out;
}

export function deploySummaryLines(out: Deployed): string[] {
  const local = out.localUrl;
  const folder = out.thisFolderUses === out.name
    ? [
      `Commands run in this folder now use the production site "${out.name}".`,
      `  ${out.localHint} (femtocms dev still runs it).`,
    ]
    : [
      `Commands run in this folder use "${out.thisFolderUses}" (femtocms.json here picks it), not production.`,
      `  Add --profile ${out.name} to reach production, or --local for the local site.`,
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
    `Site name (used for --confirm in trash empty, reset and import --replace): ${out.name}`,
    `API URL:   ${out.url}`,
    `Admin key: ${out.key}`,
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
    "",
    "Code to embed in your landing page:",
    '  <div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>',
    `  <script src="${out.url}/embed.js" defer></script>`,
    "",
  ];
}
