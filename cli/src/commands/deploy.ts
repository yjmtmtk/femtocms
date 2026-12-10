import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { InvalidArgumentError, type Command } from "commander";
import { ApiError, FemtoClient } from "../client";
import { PROFILE_NAME_RE, loadConfig, resolveProfile, saveConfig, type Profile } from "../config";
import {
  applyMigrations, boundCf, cfFailure, deleteResources, deployWorker, ensureBucket, ensureDatabase, loggedInAccounts, runSql,
  withWorkDir,
} from "../deploy/cloudflare";
import {
  ensureLocalDir, findLocalDir, localUrl, readLocalState, stateDir, writeDevConfig, writeLocalState, type LocalState,
} from "../deploy/local";
import { assertSchemaCurrent, readSchemaState } from "../deploy/schema-check";
import { bundledPaths, sitesDir } from "../deploy/site-config";
import { commandLabel, npxFailureHint, resolveTool, toolRunner, type Runner } from "../deploy/tools";
import { print } from "../output";
import { KEY_RE, generateKey, bootstrapSql } from "../../../worker/src/core/key-format";
import { guarded, isJson } from "./admin";
import { runDeploy, wranglerStarter } from "./deploy-local";

type Site = NonNullable<Profile["site"]>;

/** Interactive questions. Production uses @clack/prompts; tests pass a fake. A cancel (Ctrl-C) throws. */
export type Prompter = {
  confirm(msg: string): Promise<boolean>;
  text(msg: string): Promise<string>;
  select<T>(msg: string, options: { value: T; label: string }[]): Promise<T>;
  waitEnter(msg: string): Promise<void>;
};

const CANCELLED = "Cancelled";

async function clack() {
  if (!process.stdin.isTTY) throw new Error("This operation needs an interactive terminal. Run it in a terminal");
  return import("@clack/prompts");
}

export const clackPrompter: Prompter = {
  async confirm(msg) {
    const c = await clack();
    const v = await c.confirm({ message: msg });
    if (c.isCancel(v)) throw new Error(CANCELLED);
    return v;
  },
  async text(msg) {
    const c = await clack();
    const v = await c.text({ message: msg });
    if (c.isCancel(v)) throw new Error(CANCELLED);
    return v ?? "";
  },
  async select<T>(msg: string, options: { value: T; label: string }[]) {
    const c = await clack();
    const v = await c.select({ message: msg, options: options as { value: string; label: string }[] });
    if (c.isCancel(v)) throw new Error(CANCELLED);
    return v as T;
  },
  async waitEnter(msg) {
    const c = await clack();
    const v = await c.text({ message: msg });
    if (c.isCancel(v)) throw new Error(CANCELLED);
  },
};

// --- helpers -----------------------------------------------------------------------------------

function checkName(name: string): void {
  if (!PROFILE_NAME_RE.test(name)) {
    throw new Error(`The name "${name}" is not allowed. Use lowercase letters, digits and hyphens, starting with a letter or digit, up to 64 characters`);
  }
}

/**
 * `wanted` (--account or CLOUDFLARE_ACCOUNT_ID) skips the question, so init also runs without a terminal (AI agents, CI).
 * Without it, a site saved earlier stays on its own account (`savedId`) when this login can still use it, so a repeat
 * run never re-points the profile and orphans the old site. Only a real choice asks, and only at a terminal.
 */
async function pickAccount(
  run: Runner, prompt: Prompter, o: { terminal: boolean; cfCommand: string; log: (s: string) => void }, wanted?: string, savedId?: string,
): Promise<string> {
  const accounts = await loggedInAccounts(run, o);
  if (accounts.length === 0) throw new Error("This Cloudflare login has no usable account");
  const list = () => accounts.map((a) => `  ${a.id}${a.name ? `  ${a.name}` : ""}`).join("\n");
  if (wanted) {
    if (accounts.some((a) => a.id === wanted)) return wanted;
    throw new Error(`The account "${wanted}" is not available to this Cloudflare login. Available accounts:\n${list()}`);
  }
  if (savedId && accounts.some((a) => a.id === savedId)) return savedId;
  if (accounts.length === 1) return accounts[0]!.id;
  if (!o.terminal) throw new Error(`Several Cloudflare accounts are available. Pass --account <id> (or set CLOUDFLARE_ACCOUNT_ID).\n${list()}`);
  return prompt.select("Choose the Cloudflare account to use", accounts.map((a) => ({ value: a.id, label: a.name ? `${a.name} (${a.id})` : a.id })));
}

/** What `cf deploy --prebuilt` needs from a saved site record. */
function buildSite(site: Site) {
  return {
    workerName: site.workerName, d1Id: site.d1Id, bucket: site.bucket,
  };
}

/** True only when the saved key still works as an admin key on the deployed site. */
async function savedKeyWorks(profile: Profile | undefined, url: string, fetchImpl: typeof fetch | undefined): Promise<boolean> {
  if (!profile?.key) return false;
  try {
    await new FemtoClient({ url, key: profile.key }, fetchImpl).request("GET", "/api/keys");
    return true;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return false;
    throw new Error(`Could not verify the saved key at ${url} (${(e as Error).message}). Wait a moment, then run the command again`);
  }
}

export function summaryLines(out: { url: string; key: string; mcpUrl: string }, keyIsNew: boolean, siteName: string): string[] {
  return [
    "",
    "femtocms is ready.",
    "",
    `Site name (used for --confirm in trash empty): ${siteName}`,
    `API URL:   ${out.url}`,
    `Admin key: ${out.key}`,
    keyIsNew
      ? "  This key is shown only this once. Save it somewhere safe, such as a password manager (the server stores only a hash)."
      : "  The saved key still works, so it was reused.",
    `MCP URL:   ${out.mcpUrl}`,
    "",
    "To add the MCP server to Claude Code:",
    `  claude mcp add --transport http femtocms ${out.mcpUrl} --header "Authorization: Bearer ${out.key}"`,
    "",
    "Code to embed in your landing page:",
    '  <div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>',
    `  <script src="${out.url}/embed.js" defer></script>`,
    "",
  ];
}

// --- provision / init ---------------------------------------------------------------------------

export interface ProvisionOpts {
  /** Names the Worker, the profile, and (as `femtocms-<name>`) the D1 database and R2 bucket. */
  name: string;
  /** Cloudflare account id; without it the saved site's account is kept, else a login with several accounts is asked which one to use. */
  account?: string;
  cf: Runner;
  /** cf as the user would type it, for the login hint (default "cf"; e.g. "npx cf@1"). */
  cfCommand?: string;
  /** A person is at a terminal, so `cf auth login` can run when nobody is logged in (default false: stop with the hint). */
  terminal?: boolean;
  prompt: Prompter;
  log: (s: string) => void;
  /** Make the saved profile the global `current` one (init does; deploy does not). Default false. */
  makeCurrent?: boolean;
  /** The project folder with `.femtocms/`, named in the rebuild steps when production turns out to be outdated. */
  folder?: string;
  fetch?: typeof fetch;
}

export interface Provisioned {
  url: string;
  key: string;
  mcpUrl: string;
  /** False when the saved key still worked and was reused. */
  keyIsNew: boolean;
  /** The saved site record (the 0.1.0 shape). */
  site: Site;
}

/**
 * Creates or updates the production site and saves its profile: account → D1 → R2 → migrations → Worker → key → profile.
 * Safe to run again: D1 and R2 are reused by name, and a saved key that still works is reused
 * (a new one would break the MCP setup, and keys would pile up).
 */
export async function provision(opts: ProvisionOpts): Promise<Provisioned> {
  const { name, log, prompt } = opts;
  checkName(name);
  const savedProfile = Object.hasOwn(loadConfig().profiles, name) ? loadConfig().profiles[name] : undefined;
  const saved = savedProfile?.site;

  return withWorkDir(async (dir) => {
    const accountId = await pickAccount(
      boundCf(opts.cf, dir), prompt, { terminal: opts.terminal ?? false, cfCommand: opts.cfCommand ?? "cf", log }, opts.account, saved?.accountId,
    );
    const run = boundCf(opts.cf, dir, accountId);
    const d1Name = `femtocms-${name}`;
    const bucket = `femtocms-${name}`;

    const d1Id = await ensureDatabase(run, d1Name, log);
    // Before anything else is created: a database from an older femtocms stops the command with nothing changed (init and deploy).
    assertSchemaCurrent(await readSchemaState(run, d1Id, "remote"), "production", { profile: name, folder: opts.folder });
    await ensureBucket(run, bucket, accountId, async (m) => {
      // Without a terminal (AI agent, CI) nobody can press Enter: waiting would hang, so stop with the URL instead.
      if (!opts.terminal) {
        throw new Error(
          `R2 is not enabled on this Cloudflare account. Enable it at https://dash.cloudflare.com/${accountId}/r2/overview, then run the command again`,
        );
      }
      await prompt.waitEnter(m);
    }, log);

    const site: Site = { workerName: name, d1Name, d1Id, bucket, accountId };

    // The schema first, as in upgrade: the Worker must never run on a database it does not know yet.
    log("Applying database migrations");
    await applyMigrations(run, d1Id);
    log("Deploying the Worker (this takes a moment)");
    const deployed = await deployWorker(run, dir, buildSite(site), log, { terminal: opts.terminal ?? false, accountId });
    if (!deployed.url) throw new Error(`Could not find the URL in the deploy output. End of the output:\n${deployed.tail}`);
    const url = deployed.url;

    let key: string;
    let keyIsNew = false;
    if (await savedKeyWorks(savedProfile, url, opts.fetch)) {
      key = savedProfile!.key;
    } else {
      log("Creating the admin key");
      key = generateKey();
      await runSql(run, d1Id, await bootstrapSql(key, new Date().toISOString()), "register the admin key");
      keyIsNew = true;
    }

    const config = loadConfig();
    config.profiles[name] = { url, key, site };
    if (opts.makeCurrent) config.current = name;
    saveConfig(config);
    return { url, key, mcpUrl: `${url}/mcp`, keyIsNew, site };
  });
}

export interface InitOpts extends Omit<ProvisionOpts, "makeCurrent"> {
  /** Print the URL, key and snippets through `log` (default true; --json turns it off). */
  showSummary?: boolean;
}

/** Creates the production site directly (no local step) and makes it the current profile, as 0.1.0 did. */
export async function runInit(opts: InitOpts): Promise<{ url: string; key: string; mcpUrl: string }> {
  const { keyIsNew, url, key, mcpUrl } = await provision({ ...opts, makeCurrent: true });
  const out = { url, key, mcpUrl };
  if (opts.showSummary !== false) for (const line of summaryLines(out, keyIsNew, opts.name)) opts.log(line);
  return out;
}

// --- upgrade -----------------------------------------------------------------------------------

function siteOf(profile: string): { profile: Profile; site: Site } {
  const config = loadConfig();
  const p = Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
  if (!p) throw new Error(`The profile "${profile}" is not saved`);
  if (!p.site) throw new Error(`The profile "${profile}" was not created by femtocms init, so it has no Cloudflare details. Run femtocms init to recreate it`);
  // workerName names a directory under sites/ that destroy removes: never trust what the config file says.
  checkName(String(p.site.workerName));
  if (!p.site.d1Id) throw new Error(`The profile "${profile}" has no D1 database ID. Run femtocms init --name ${p.site.workerName} to repair it`);
  // Every cf call is pinned to this account: without it a delete on another account could read as "already gone".
  if (!p.site.accountId) {
    throw new Error(`The profile "${profile}" has no Cloudflare account ID. Run femtocms init --name ${p.site.workerName} --account <id> to repair it`);
  }
  return { profile: p, site: p.site };
}

/** The project folder whose `.femtocms/` is linked to production `profile`, found from `cwd`; undefined when there is none. */
function linkedFolder(cwd: string | undefined, profile: string): string | undefined {
  const dir = cwd ? findLocalDir(cwd) : undefined;
  try {
    return dir && readLocalState(dir)?.production === profile ? dirname(dir) : undefined;
  } catch {
    return undefined; // an unreadable local.json is reported by the next dev or deploy
  }
}

/** Works on sites saved by 0.1.0 too: the record names the D1 database by id, which is all the Build Output needs. */
export async function runUpgrade(opts: {
  profile: string; cf: Runner; log: (s: string) => void;
  /** Where to look for the `.femtocms/` linked to this profile (walking up), so the rebuild steps can name the folder. */
  cwd?: string;
  /** A person is at a terminal, so cf may ask to register a workers.dev subdomain (default false: stop with where to do it). */
  terminal?: boolean;
}): Promise<{ url: string }> {
  const { profile, site } = siteOf(opts.profile);
  await withWorkDir(async (dir) => {
    const run = boundCf(opts.cf, dir, site.accountId);
    assertSchemaCurrent(await readSchemaState(run, site.d1Id, "remote"), "production", { profile: opts.profile, folder: linkedFolder(opts.cwd, opts.profile) });
    // Migrations first: a new Worker may need the new schema, while the old one keeps working on an added table or column.
    opts.log("Applying database migrations");
    await applyMigrations(run, site.d1Id);
    opts.log("Updating the Worker (this takes a moment)");
    // the URL is already saved; cf's output is not needed
    await deployWorker(run, dir, buildSite(site), opts.log, { terminal: opts.terminal ?? false, accountId: site.accountId });
  });
  opts.log(`Updated: ${profile.url}`);
  return { url: profile.url };
}

// --- destroy -----------------------------------------------------------------------------------

/**
 * Empties the site through its API so the R2 bucket can be deleted. Returns normally when done or when the site is
 * clearly absent: the connection fails (no such host, refused, timeout) or the host itself answers 404 with a non-femtocms
 * body (a deleted Worker's workers.dev URL). Any other HTTP answer (401/403 for a revoked key, 5xx, a JSON error from the
 * site) means the Worker may be alive with data in R2, so it throws and nothing has been deleted yet.
 */
async function emptySite(client: FemtoClient, siteName: string, log: (s: string) => void): Promise<void> {
  try {
    await client.request("POST", "/api/reset", { json: { confirm: siteName } });
    await client.request("DELETE", "/api/trash", { query: { confirm: siteName } });
  } catch (e) {
    if (!(e instanceof ApiError)) {
      log(`Could not connect to the site (${(e as Error).message}). Continuing as if the Worker is already gone`);
      return;
    }
    if (e.status === 404 && e.code.startsWith("http_")) {
      log("The site URL returned 404. Continuing as if the Worker is already gone");
      return;
    }
    throw new Error(
      `Could not empty the site (HTTP ${e.status}: ${e.message}). Nothing was deleted: deleting the Worker while data remains in R2 would leave files that can no longer be removed.` +
        "Save a valid admin key with femtocms login, then run destroy again",
    );
  }
}

export async function runDestroy(opts: {
  profile: string;
  /** The Worker name, given up front (--confirm) instead of typed at the prompt, so destroy runs without a terminal. */
  confirm?: string;
  cf: Runner; prompt: Prompter; log: (s: string) => void; fetch?: typeof fetch;
  /** cf as the user would type it, for the hint on leftover R2 objects (default "cf"). */
  cfCommand?: string;
  /** Where to look for `.femtocms/` (walking up): a local site linked to the destroyed production is unlinked. */
  cwd?: string;
}): Promise<boolean> {
  const { log } = opts;
  const { profile, site } = siteOf(opts.profile);
  const typed = (opts.confirm ?? await opts.prompt.text(
    `This deletes the Worker, D1 database and R2 bucket on Cloudflare, including all entries and media. It cannot be undone.\nTo continue, type the Worker name "${site.workerName}"`,
  )).trim();
  if (typed !== site.workerName) {
    log("The input did not match. Nothing was deleted");
    return false;
  }

  // R2 buckets must be empty to be deleted: POST /api/reset moves everything to the trash, emptying the trash deletes the media objects.
  log("Emptying the site");
  await emptySite(new FemtoClient(profile, opts.fetch), site.workerName, log);

  await withWorkDir((dir) => deleteResources(boundCf(opts.cf, dir, site.accountId), site, log, opts.cfCommand));

  const config = loadConfig();
  delete config.profiles[opts.profile];
  if (config.current === opts.profile) delete config.current;
  saveConfig(config);
  rmSync(join(sitesDir(), site.workerName), { recursive: true, force: true }); // the wrangler config 0.1.0 generated, if any
  if (opts.cwd) unlinkLocal(opts.cwd, opts.profile);
  log(`Deleted: ${site.workerName}`);
  return true;
}

/**
 * Forgets that the local site found from `cwd` was linked to (and moved into) production `name`, which no longer exists:
 * commands here reach the local site again, and the next deploy checks a new production for emptiness instead of
 * trusting the old transfer mark.
 */
function unlinkLocal(cwd: string, name: string): void {
  const dir = findLocalDir(cwd);
  let state: LocalState | undefined;
  try {
    state = dir ? readLocalState(dir) : undefined;
  } catch {
    return; // an unreadable local.json is reported by the next dev or deploy
  }
  if (!dir || state?.production !== name) return;
  const { production: _p, transferredAt: _t, ...rest } = state;
  writeLocalState(dir, rest);
}

// --- dev ---------------------------------------------------------------------------------------

const DEFAULT_PORT = 8787;

export interface DevOut { url: string; key: string; mcpUrl: string; /** The `.femtocms/` folder in use. */ localDir: string }

export function devSummaryLines(out: DevOut): string[] {
  return [
    "",
    "femtocms is running locally.",
    "",
    `Local site: ${out.localDir}`,
    `API URL:   ${out.url}`,
    `Admin key: ${out.key}`,
    `MCP URL:   ${out.mcpUrl}`,
    "",
    "To add the MCP server to Claude Code:",
    `  claude mcp add --transport http femtocms ${out.mcpUrl} --header "Authorization: Bearer ${out.key}"`,
    "",
    "Code to embed in your landing page:",
    '  <div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>',
    `  <script src="${out.url}/embed.js" defer></script>`,
    "",
    "Next: femtocms guide news shows the steps to add news to a page.",
    "",
    "When you are ready to publish the site, run: femtocms deploy",
    "",
  ];
}

/** The `wrangler dev` arguments that serve the local site of `.femtocms/` folder `dir` (config written by writeDevConfig). */
export function wranglerDevArgs(dir: string, state: LocalState): string[] {
  return ["dev", "--config", join(dir, "wrangler.json"), "--persist-to", stateDir(dir), "--port", String(state.port), "--ip", "127.0.0.1"];
}

export interface DevOpts {
  /** Where to look for `.femtocms/` (walking up, like deploy); when there is none above, it is created here. */
  cwd: string;
  /** Replaces the saved port (and is saved); default is the saved port, else 8787. */
  port?: number;
  cf: Runner;
  wrangler: Runner;
  log: (s: string) => void;
  /** Start wrangler dev and wait for it (default true). false: prepare everything, write the config and return. */
  serve?: boolean;
  /** Print the URL, key and snippets through `log` (default true; --json turns it off). */
  showSummary?: boolean;
  /** Called with the connection details just before the server starts (after everything is prepared). */
  onReady?: (out: DevOut) => void;
  /** Send wrangler's own output to stderr, so stdout holds only what onReady prints (--json). Default false. */
  serverOutputToStderr?: boolean;
  /**
   * Start the local site over (`dev --reset`): delete the state folder and make a new database. The port, the production
   * link and the key stay; the transfer mark goes, because the next deploy must copy the content again. Refuses while a
   * femtocms server answers on the saved port.
   */
  reset?: boolean;
  /** Only for the check that a local server is running (--reset). */
  fetch?: typeof fetch;
}

/** True when `GET /` at the local URL answers as a femtocms site. Anything else (nothing, another program) is false. */
async function femtocmsAnswers(url: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${url}/`, { signal: AbortSignal.timeout(2_000) });
    const body: unknown = await res.json();
    return typeof body === "object" && body !== null && (body as { name?: unknown }).name === "femtocms";
  } catch {
    return false;
  }
}

/**
 * Runs the site on this machine with no Cloudflare account: cf prepares the local D1 (migrations, admin key),
 * wrangler dev serves the bundled Worker from the same state folder. Safe to run again: the id, key and port are kept.
 */
export async function runDev(opts: DevOpts): Promise<DevOut> {
  const { log } = opts;
  if (opts.port !== undefined && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)) {
    throw new Error(`--port must be a whole number from 1 to 65535. Got: ${opts.port}`);
  }
  // The project's existing site wins, as for deploy and every other command; ensureLocalDir restores its .gitignore.
  const found = findLocalDir(opts.cwd);
  const dir = ensureLocalDir(found ? dirname(found) : opts.cwd);
  const saved = readLocalState(dir);
  if (opts.reset && saved && (await femtocmsAnswers(localUrl(saved), opts.fetch ?? fetch))) {
    throw new Error(`A local server is running for this folder (port ${saved.port}). Stop it first.`);
  }
  const resetting = Boolean(opts.reset && saved);
  // A first run keeps the id and key in memory: they reach local.json only once both cf steps have worked.
  // A reset keeps the key (unless it is not a 0.4.0 key), the port and the production link; a new id means a new database.
  const state: LocalState = {
    version: 1,
    d1Id: resetting || !saved ? randomUUID() : saved.d1Id,
    key: saved && (!resetting || KEY_RE.test(saved.key)) ? saved.key : generateKey(),
    port: opts.port ?? saved?.port ?? DEFAULT_PORT,
    ...(saved?.production !== undefined ? { production: saved.production } : {}),
    ...(saved?.transferredAt !== undefined && !resetting ? { transferredAt: saved.transferredAt } : {}),
  };
  const persist = stateDir(dir);
  const local = ["--local", "--persist-to", persist];
  const cfOpts = { cwd: dir }; // anything cf or wrangler writes next to its cwd lands in the git-ignored folder

  if (resetting) {
    // local.json first: it must never claim a transfer of content that is about to be deleted.
    writeLocalState(dir, state);
    rmSync(persist, { recursive: true, force: true });
    log("Deleted the local database. Creating a new one");
  } else if (saved) {
    // Before anything changes: a database from an older femtocms would never get the new schema (D1 applies migrations by file name).
    assertSchemaCurrent(await readSchemaState(opts.cf, state.d1Id, { local }, cfOpts), "local", { profile: state.production ?? "", folder: dirname(dir) });
  }

  log("Applying local database migrations");
  const migrated = await opts.cf(["d1", "migrations", "apply", state.d1Id, ...local, "--dir", bundledPaths().migrationsDir], cfOpts);
  if (migrated.code !== 0) throw cfFailure("apply local migrations", migrated);

  // Every run: the state folder may have been deleted while local.json kept the key. The bootstrap SQL is a no-op otherwise.
  const sql = await bootstrapSql(state.key, new Date().toISOString());
  const registered = await opts.cf(["d1", "raw", state.d1Id, ...local, "--sql", sql], cfOpts);
  if (registered.code !== 0) throw cfFailure("register the local admin key", registered);

  if (!saved || saved.port !== state.port) writeLocalState(dir, state);
  writeDevConfig(dir, state);

  const url = localUrl(state);
  const out: DevOut = { url, key: state.key, mcpUrl: `${url}/mcp`, localDir: dir };
  if (opts.showSummary !== false) for (const line of devSummaryLines(out)) log(line);
  if (opts.serve === false) return out;
  opts.onReady?.(out);

  log("Starting the local server (Ctrl-C to stop)");
  const r = await opts.wrangler(wranglerDevArgs(dir, state), { interactive: true, stdoutToStderr: opts.serverOutputToStderr, stopOnSignal: true, cwd: dir });
  if (r.code !== 0) {
    const hint = npxFailureHint(r, "wrangler");
    throw new Error(`wrangler dev exited with code ${r.code}${hint ? `\n${hint}` : ""}`);
  }
  return out;
}

// --- commands ----------------------------------------------------------------------------------

/** The prebuilt worker must exist before anything is created in the user's account. */
function assertBundled(): void {
  const { main, migrationsDir } = bundledPaths();
  if (!existsSync(main)) throw new Error(`The bundled Worker (${main}) was not found. If you run from the repository, run npm run build:worker first`);
  if (!existsSync(migrationsDir)) throw new Error(`The migrations (${migrationsDir}) were not found`);
}

const stderrLog = (s: string) => void process.stderr.write(s + "\n");
const stdoutLog = (s: string) => void process.stdout.write(s + "\n");

function profileNameOf(cmd: Command): string {
  const g = cmd.optsWithGlobals();
  const { name, profile } = resolveProfile({ profile: g.profile as string | undefined, local: g.local as boolean | undefined, cwd: process.cwd(), env: process.env });
  if (name === "local" && !profile.site) {
    throw new Error("The local site has nothing to upgrade or destroy on Cloudflare. Pass --profile <name> to pick a deployed site");
  }
  if (!profile.site) throw new Error("This profile was not created by femtocms init. Run femtocms init to recreate it");
  return name;
}

/** cf resolved once per command, with how to show it to the user. */
async function cfTool(): Promise<{ cf: Runner; cfCommand: string }> {
  const spec = await resolveTool("cf");
  return { cf: toolRunner(spec), cfCommand: commandLabel(spec) };
}

const accountHelp =
  "ID of the Cloudflare account to use (default: the CLOUDFLARE_ACCOUNT_ID environment variable, else the account the site was created on; " +
  "with several accounts and neither, you are asked at a terminal)";

export function registerDeploy(program: Command): void {
  program
    .command("dev")
    .description("Run femtocms on this machine, with no Cloudflare account (data lives in ./.femtocms)")
    .option("--port <n>", `Port for the local server (default: the saved port, else ${DEFAULT_PORT})`, (v) => {
      if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) throw new InvalidArgumentError("Use a whole number from 1 to 65535");
      return Number(v);
    })
    .option("--reset", "Start the local site over: delete its database and media and make a new one (keeps the port, the production link and the key)")
    .action(
      guarded(async (o: { port?: number; reset?: boolean }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        // --json: progress goes to stderr; the connection details (with the key) go to stdout before the server starts.
        await runDev({
          cwd: process.cwd(), port: o.port, reset: o.reset,
          cf: toolRunner(await resolveTool("cf")), wrangler: toolRunner(await resolveTool("wrangler")),
          log: json ? stderrLog : stdoutLog, showSummary: !json, serverOutputToStderr: json,
          onReady: json ? (out) => print(out, { json: true }) : undefined,
        });
      }),
    );

  program
    .command("init")
    .description("Deploy femtocms to your Cloudflare account and save the connection (safe to run again)")
    .option("--name <name>", "Name for the Worker, D1 database, R2 bucket and profile", "femtocms")
    .option("--account <id>", accountHelp)
    .action(
      guarded(async (o: { name: string; account?: string }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        // --json: progress goes to stderr and the result (including the key) only to stdout.
        const out = await runInit({
          name: o.name, account: o.account ?? (process.env.CLOUDFLARE_ACCOUNT_ID || undefined),
          ...(await cfTool()), terminal: Boolean(process.stdin.isTTY), prompt: clackPrompter,
          log: json ? stderrLog : stdoutLog, showSummary: !json,
        });
        if (json) print(out, { json: true });
      }),
    );

  program
    .command("deploy")
    .description("Create production on Cloudflare with cf and, the first time only, move the local content there (only into an empty site)")
    .option("--name <name>", "Name for the Worker, D1 database, R2 bucket and profile (default: the production this folder is linked to, else femtocms)")
    .option("--account <id>", accountHelp)
    .action(
      guarded(async (o: { name?: string; account?: string }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        // --json: progress goes to stderr and the result (including the key) only to stdout.
        const out = await runDeploy({
          cwd: process.cwd(), name: o.name, account: o.account ?? (process.env.CLOUDFLARE_ACCOUNT_ID || undefined),
          ...(await cfTool()), terminal: Boolean(process.stdin.isTTY), prompt: clackPrompter,
          log: json ? stderrLog : stdoutLog, showSummary: !json, startLocal: wranglerStarter(),
        });
        if (json) print(out, { json: true });
      }),
    );

  program
    .command("upgrade")
    .description("Apply database migrations, then deploy the Worker bundled with this package")
    .action(
      guarded(async (_opts: unknown, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        const out = await runUpgrade({
          profile: profileNameOf(cmd), cf: (await cfTool()).cf, terminal: Boolean(process.stdin.isTTY),
          cwd: process.cwd(), log: json ? stderrLog : stdoutLog,
        });
        if (json) print(out, { json: true });
      }),
    );

  program
    .command("destroy")
    .description("Delete the Worker, D1 database and R2 bucket on Cloudflare (you must type the Worker name)")
    .option("--confirm <worker-name>", "Worker name given up front instead of typed (nothing is deleted if it does not match; for AI agents and CI)")
    .action(
      guarded(async (o: { confirm?: string }, cmd: Command) => {
        const json = isJson(cmd);
        const destroyed = await runDestroy({
          profile: profileNameOf(cmd), confirm: o.confirm, ...(await cfTool()), prompt: clackPrompter, log: json ? stderrLog : stdoutLog,
          cwd: process.cwd(),
        });
        if (json) print({ destroyed }, { json: true });
      }),
    );
}
