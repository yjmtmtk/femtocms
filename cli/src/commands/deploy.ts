import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { InvalidArgumentError, type Command } from "commander";
import { ApiError, FemtoClient, isSameWorker } from "../client";
import { PROFILE_NAME_RE, headersForUrl, loadConfig, profileHeaders, resolveProfile, saveConfig, type Profile } from "../config";
import {
  applyMigrations, boundCf, deleteResources, deployWorker, ensureBucket, ensureDatabase, loggedInAccounts, runSql,
  withWorkDir,
} from "../deploy/cloudflare";
import { ensureLocalDir, findLocalDir, localUrl, readLocalState, stateDir, writeLocalState, type LocalState } from "../deploy/local";
import { StoppedBeforeReady, localStarter, runnerConfig, type LocalRun, type LocalStarter } from "../deploy/local-server";
import { WEBHOOK_CRON, type BuildOutputStatic } from "../deploy/build-output";
import { parsePlanFlag, planIsKnown, planLine, resolvePlan, type Plan } from "../deploy/plan";
import {
  SITE_ATTACHED_SQL, SITE_DETACHED_SQL, assertSchemaCurrent, newerError, readSchemaState, readSiteAttached, readWebhookSet, syncIndexesRemote,
} from "../deploy/schema-check";
import { bundledPaths } from "../deploy/site-config";
import { commandLabel, resolveTool, toolRunner, type Runner } from "../deploy/tools";
import type { RunnerResult } from "../local-runner";
import { print } from "../output";
import { assertSiteKept, chooseSite, collectionsAt, prepareStatic } from "../site/attach";
import { KEY_RE, bootstrapSql, generateKey } from "../../../worker/src/core/key-format";
import { OWNER_ID } from "../../../worker/src/core/roles";
import type { SiteRoutes } from "../../../worker/src/site/routes";
import { guarded, isJson } from "./admin";
import { runDeploy } from "./deploy-local";
import { actionNeededLines, notesBetween, productionVersion, type UpgradeNote } from "../deploy/upgrade-notes";
import { VERSION } from "../../../worker/src/version";
import { waitForVersion } from "../deploy/fresh-worker";

type Site = NonNullable<Profile["site"]>;

// --- helpers -----------------------------------------------------------------------------------

function checkName(name: string): void {
  if (!PROFILE_NAME_RE.test(name)) {
    throw new Error(`The name "${name}" is not allowed. Use lowercase letters, digits and hyphens, starting with a letter or digit, up to 64 characters`);
  }
}

/**
 * `wanted` (--account or CLOUDFLARE_ACCOUNT_ID) decides, so deploy runs the same with or without a terminal (AI agents, CI).
 * Without it, a site saved earlier stays on its own account (`savedId`) when this login can still use it, so a repeat
 * run never re-points the profile and orphans the old site. Only a real choice stops, with the list of accounts.
 */
async function pickAccount(
  run: Runner, o: { terminal: boolean; cfCommand: string; log: (s: string) => void }, wanted?: string, savedId?: string,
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
  throw new Error(`Several Cloudflare accounts are available. Pass --account <id> (or set CLOUDFLARE_ACCOUNT_ID).\n${list()}`);
}

/**
 * True only when the saved key still works on the deployed site as a key of the owner (`GET /api/me` answers `u_owner`).
 * A key whose place the site refuses (`key_where`) stops the deploy: registering another owner key here would hide that
 * the saved one works elsewhere, so the person decides (`--new-owner-key`).
 */
async function savedKeyWorks(
  name: string, profile: Profile | undefined, url: string, fetchImpl: typeof fetch | undefined, headers?: Record<string, string>,
): Promise<boolean> {
  if (!profile?.key) return false;
  try {
    const me = await new FemtoClient({ url, key: profile.key, headers }, fetchImpl).request<{ user?: { id?: unknown } }>("GET", "/api/me");
    return me?.user?.id === OWNER_ID;
  } catch (e) {
    if (e instanceof ApiError && e.status === 403 && e.code === "key_where") {
      throw new Error(
        `The Worker is deployed, but the saved key of profile "${name}" cannot be used from here: ${(e.hint ?? e.message).replace(/\.$/, "")}. ` +
          "Run femtocms deploy again from a place the key allows, or run femtocms deploy --new-owner-key to register another owner key with no rule " +
          "(revoke the old one later with femtocms keys revoke).",
      );
    }
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return false;
    const redirected = e instanceof ApiError && e.status >= 300 && e.status < 400 && e.hint ? ` ${e.hint}` : "";
    throw new Error(
      `Could not verify the saved key at ${url} (${(e as Error).message}).${redirected || " Wait a moment, then run the command again"}`,
    );
  }
}

/** A saved URL on workers.dev (or a subdomain of it) is the Worker's own address and is refreshed from the deploy output; any other is the person's and is kept. */
function isWorkersDev(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "workers.dev" || host.endsWith(".workers.dev");
  } catch {
    return true; // an unreadable saved URL is replaced by the deploy's
  }
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// --- provision ---------------------------------------------------------------------------------

export interface ProvisionOpts {
  /** Names the Worker, the profile, and (as `femtocms-<name>`) the D1 database and R2 bucket. */
  name: string;
  /** Cloudflare account id; without it the saved site's account is kept, else a login with several accounts stops with the list. */
  account?: string;
  cf: Runner;
  /** cf as the user would type it, for the login hint (default "cf"; e.g. "npx cf@1"). */
  cfCommand?: string;
  /** A person is at a terminal, so `cf auth login` can run when nobody is logged in (default false: stop with the hint). */
  terminal?: boolean;
  log: (s: string) => void;
  fetch?: typeof fetch;
  /** A static site to serve with the Worker (`--site`), already scanned. */
  staticSite?: BuildOutputStatic;
  /** `--site none`: the site, if one is attached, is taken down on purpose. */
  detachSite?: boolean;
  /** `--plan`: the account's Workers plan, instead of detecting it. */
  plan?: Plan;
  /** `--new-owner-key`: register a new owner key without checking the saved one (the old keys stay until revoked). */
  newOwnerKey?: boolean;
  /** Waits for Cloudflare (tests pass one that does not sleep) and the clock it reads. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Reads the schema state and production's site record, and refuses the database's schema problems and a deploy that
 * would take an attached site down by accident. Read-only: nothing has changed when it throws.
 */
async function checkProduction(
  run: Runner, d1Id: string, name: string, site: { staticSite?: BuildOutputStatic; detach?: boolean },
): Promise<{ attached: boolean }> {
  const state = await readSchemaState(run, d1Id);
  assertSchemaCurrent(state, "production", name);
  // A new database has no settings table yet, so no site is attached to it.
  const attached = state !== "new" && (await readSiteAttached(run, d1Id));
  assertSiteKept(attached, { dir: site.staticSite?.dir ?? null, detach: site.detach ?? false }, name);
  return { attached };
}

/**
 * Makes production's field and unique indexes match its collections after the migrations (a site made before the indexes
 * existed gets them here). Idempotent, so a run that stopped half way is finished by the next one; silent when nothing is missing.
 */
async function indexFields(run: Runner, d1Id: string, log: (s: string) => void): Promise<void> {
  let ddl: string[];
  try {
    ddl = await syncIndexesRemote(run, d1Id);
  } catch (err) {
    // The site works without its field indexes (lists only read more rows), so a refused index never stops a deploy.
    log(`Warning: could not build the field indexes (${err instanceof Error ? err.message : String(err)}). ` +
      "Lists still work, without them. Run femtocms upgrade again later; on Workers Free, a collection too large for the " +
      "daily row writes cannot be indexed: remove its index.");
    return;
  }
  if (ddl.length > 0) log("Indexing fields");
}

/**
 * Deploys the Worker with production's site record kept in step: written before a deploy with a site (so a deploy that
 * fails half way errs on the side of "attached"), removed after a deploy without one succeeded. Written only on a change.
 */
async function withSiteRecord<T>(run: Runner, d1Id: string, attached: boolean, staticSite: BuildOutputStatic | undefined, deploy: () => Promise<T>): Promise<T> {
  if (staticSite && !attached) await runSql(run, d1Id, SITE_ATTACHED_SQL, "record that a site is attached");
  const result = await deploy();
  if (!staticSite && attached) await runSql(run, d1Id, SITE_DETACHED_SQL, "record that the site was taken down");
  return result;
}

export interface Provisioned {
  url: string;
  key: string;
  mcpUrl: string;
  /** False when the saved key still worked and was reused. */
  keyIsNew: boolean;
  /** The saved site record. */
  site: Site;
  /** The Workers plan the Worker was deployed with. */
  plan: Plan;
  /** The version the saved production answered on GET /api before this deploy, or null (a first deploy, or no answer). */
  previousVersion: string | null;
}

/**
 * Creates or updates the production site and saves its profile: account → D1 → R2 → migrations → Worker → key → profile.
 * Safe to run again: D1 and R2 are reused by name, and a saved key that is still an active key of the owner is reused
 * (a new one would break the MCP setup, and keys would pile up). Never changes `config.current`.
 */
export async function provision(opts: ProvisionOpts): Promise<Provisioned> {
  const { name, log } = opts;
  checkName(name);
  const savedProfile = Object.hasOwn(loadConfig().profiles, name) ? loadConfig().profiles[name] : undefined;
  const saved = savedProfile?.site;
  // Checked before anything changes: a hand-edited file must not send what login would refuse.
  const savedHeaders = savedProfile ? profileHeaders(name, savedProfile) : undefined;
  // Before anything changes: the version the saved production runs, for the notes `deploy` prints (never throws).
  const previousVersion = savedProfile ? await productionVersion(savedProfile.url, opts.fetch ?? fetch, savedHeaders) : null;

  return withWorkDir(async (dir) => {
    const accountId = await pickAccount(
      boundCf(opts.cf, dir), { terminal: opts.terminal ?? false, cfCommand: opts.cfCommand ?? "cf", log }, opts.account, saved?.accountId,
    );
    const run = boundCf(opts.cf, dir, accountId);
    const d1Name = `femtocms-${name}`;
    const bucket = `femtocms-${name}`;

    const d1Id = await ensureDatabase(run, d1Name, log);
    // Before anything else is created: a database from an older femtocms, or a deploy that would take an attached site down,
    // stops the command with nothing changed.
    const { attached } = await checkProduction(run, d1Id, name, { staticSite: opts.staticSite, detach: opts.detachSite });
    await ensureBucket(run, bucket, accountId, log, { sleep: opts.sleep, now: opts.now });

    const site: Site = { workerName: name, d1Id, bucket, accountId, ...(saved?.plan ? { plan: saved.plan } : {}) };

    // The schema first, as in upgrade: the Worker must never run on a database it does not know yet.
    log("Applying database migrations");
    await applyMigrations(run, d1Id);
    await indexFields(run, d1Id, log);
    // The minute schedule only while a webhook is set (never on a first deploy), so a site without one uses no Cron Trigger slot.
    const schedule = (await readWebhookSet(run, d1Id)) ? WEBHOOK_CRON : undefined;
    const plan = await resolvePlan(run, opts.plan, saved?.plan);
    log(planLine(plan));
    if (planIsKnown(plan)) site.plan = plan.plan;
    log("Deploying the Worker (this takes a moment)");
    const deployed = await withSiteRecord(run, d1Id, attached, opts.staticSite, () =>
      deployWorker(run, dir, { ...site, plan: plan.plan, schedule, site: opts.staticSite }, log, { terminal: opts.terminal ?? false, accountId }));
    if (!deployed.url) throw new Error(`Could not find the URL in the deploy output. End of the output:\n${deployed.tail}`);
    // The wait is for the Worker's own address, which needs no headers; a custom URL (behind Access, say) would not answer it.
    await waitForVersion(deployed.url, VERSION, { fetch: opts.fetch ?? fetch, sleep: opts.sleep ?? realSleep, log, now: opts.now });
    // The profile's own URL stays when it is not a workers.dev one and answers as this Worker (GET /api names it): a plain login to another
    // site must not lend its URL and key to this Worker. The key check (and deploy's move of the local content) goes there, with its headers.
    const keepsUrl = !!savedProfile && !isWorkersDev(savedProfile.url) &&
      (await isSameWorker(
        new FemtoClient({ url: savedProfile.url, key: savedProfile.key, headers: headersForUrl(name, savedProfile, savedProfile.url) }, opts.fetch),
        name,
      ));
    const url = keepsUrl ? savedProfile!.url : deployed.url;

    let key: string;
    let keyIsNew = false;
    if (!opts.newOwnerKey && (await savedKeyWorks(name, savedProfile, url, opts.fetch, savedProfile ? headersForUrl(name, savedProfile, url) : undefined))) {
      key = savedProfile!.key;
    } else {
      log("Creating the owner key");
      key = generateKey();
      await runSql(run, d1Id, await bootstrapSql(key, new Date().toISOString()), "register the owner key");
      keyIsNew = true;
    }

    const config = loadConfig();
    config.profiles[name] = { url, key, site, ...(savedHeaders ? { headers: savedHeaders } : {}) };
    saveConfig(config);
    return { url, key, mcpUrl: `${url}/mcp`, keyIsNew, site, plan: plan.plan, previousVersion };
  });
}

// --- upgrade -----------------------------------------------------------------------------------

function siteOf(profile: string): { profile: Profile; site: Site } {
  const config = loadConfig();
  const p = Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
  if (!p) throw new Error(`The profile "${profile}" is not saved`);
  if (!p.site) throw new Error(`The profile "${profile}" was not created by femtocms deploy, so it has no Cloudflare details. Run femtocms dev, then femtocms deploy to create the site`);
  // workerName names the Cloudflare resources that destroy deletes: never trust what the config file says.
  checkName(String(p.site.workerName));
  const headers = profileHeaders(profile, p);
  return { profile: headers ? { ...p, headers } : p, site: p.site };
}

export async function runUpgrade(opts: {
  profile: string; cf: Runner; log: (s: string) => void;
  /** A person is at a terminal, so cf may ask to register a workers.dev subdomain (default false: stop with where to do it). */
  terminal?: boolean;
  /** `--site <dir|none>`; without it, the folder remembered by the project at cwd when that project is linked to this profile. */
  site?: string;
  /** Where the command runs: the base of a relative --site, and where `.femtocms` is looked for. Without it neither is read. */
  cwd?: string;
  fetch?: typeof fetch;
  /** `--plan`: the account's Workers plan, instead of detecting it again. */
  plan?: Plan;
  /** Waits for the new Worker to answer (tests pass one that does not sleep) and the clock that bounds the wait. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<{ url: string; plan: Plan; from: string | null; to: string; actionNeeded: UpgradeNote[] }> {
  const { profile, site } = siteOf(opts.profile);
  const fetchImpl = opts.fetch ?? fetch;
  // Before any migration: the version production runs now, for the action-needed notes (never throws).
  const from = await productionVersion(profile.url, fetchImpl, profile.headers);
  // The remembered folder belongs to the project linked to this production, never to another one.
  const localDir = opts.cwd ? findLocalDir(opts.cwd) : undefined;
  const localState = localDir ? readLocalState(localDir) : undefined;
  const linked = localDir && localState?.production === opts.profile ? { dir: localDir, state: localState } : undefined;
  const choice = chooseSite({
    flag: opts.site, cwd: opts.cwd ?? process.cwd(), projectDir: linked ? dirname(linked.dir) : undefined, remembered: linked?.state.site,
  });
  const staticSite = choice.dir ? prepareStatic(choice.dir, await collectionsAt(profile, fetchImpl), opts.log) : undefined;
  const { plan, workerUrl } = await withWorkDir(async (dir) => {
    const run = boundCf(opts.cf, dir, site.accountId);
    const { attached } = await checkProduction(run, site.d1Id, opts.profile, { staticSite, detach: choice.detach });
    // Migrations first: a new Worker may need the new schema, while the old one keeps working on an added table or column.
    opts.log("Applying database migrations");
    await applyMigrations(run, site.d1Id);
    await indexFields(run, site.d1Id, opts.log);
    // No webhook: no triggers, so a yearly schedule left by `webhook --clear` stays as it is (cf leaves schedules alone).
    const schedule = (await readWebhookSet(run, site.d1Id)) ? WEBHOOK_CRON : undefined;
    // Detected again every time, so a site whose account changed plan gets the new caps now.
    const chosen = await resolvePlan(run, opts.plan, site.plan);
    opts.log(planLine(chosen));
    opts.log("Updating the Worker (this takes a moment)");
    // The profile's URL is already saved; cf's output gives the Worker's own address, which the wait below polls.
    const deployed = await withSiteRecord(run, site.d1Id, attached, staticSite, () =>
      deployWorker(run, dir, { ...site, plan: chosen.plan, schedule, site: staticSite }, opts.log, { terminal: opts.terminal ?? false, accountId: site.accountId }));
    if (planIsKnown(chosen) && chosen.plan !== site.plan) {
      const config = loadConfig();
      const saved = config.profiles[opts.profile];
      if (saved?.site) {
        saved.site.plan = chosen.plan;
        saveConfig(config);
      }
    }
    return { plan: chosen.plan, workerUrl: deployed.url };
  });
  if (linked && choice.remember !== undefined) {
    const next: LocalState = { ...linked.state };
    if (choice.remember === null) delete next.site;
    else next.site = choice.remember;
    writeLocalState(linked.dir, next);
  }
  // The checks below must read the Worker just deployed, not an edge that still runs the old one.
  // Its workers.dev address, not the profile's URL: behind Access that one would not answer, and the wait would run a full minute.
  await waitForVersion(workerUrl ?? profile.url, VERSION, { fetch: fetchImpl, sleep: opts.sleep ?? realSleep, log: opts.log, now: opts.now });
  if (staticSite) opts.log(`The site in ${choice.dir} is served at ${profile.url}/`);
  opts.log(`Updated: ${profile.url}`);
  // Advice only: nothing here can fail the upgrade.
  let actionNeeded: UpgradeNote[] = [];
  try {
    actionNeeded = notesBetween(from, VERSION).notes;
    for (const line of actionNeededLines(from, VERSION)) opts.log(line);
  } catch {
    // advice only
  }
  return { url: profile.url, plan, from, to: VERSION, actionNeeded };
}

// --- destroy -----------------------------------------------------------------------------------

/**
 * Empties the site through its API so the R2 bucket can be deleted. Returns normally when done or when the site is
 * clearly absent: the connection fails (no such host, refused, timeout) or the host itself answers 404 with a non-femtocms
 * body (a deleted Worker's workers.dev URL). Any other HTTP answer (401/403 for a revoked key, 5xx, a JSON error from the
 * site) means the Worker may be alive with data in R2, so it throws and nothing has been deleted yet.
 */
async function emptySite(client: FemtoClient, workerName: string, log: (s: string) => void): Promise<void> {
  try {
    await client.request("POST", "/api/reset");
    await client.request("DELETE", "/api/trash");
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
      `Could not empty the site (HTTP ${e.status}: ${e.message}). Nothing was deleted: deleting the Worker while data remains in R2 would leave files that can no longer be removed. ` +
        `Save a valid owner or admin key with femtocms login, then run destroy --confirm ${workerName} again`,
    );
  }
}

/** What destroy tells the person before anything is deleted (spec decision 11a): there is no automatic backup. */
function destroyWarning(profile: string): string {
  return [
    "This deletes the Worker, D1 database and R2 bucket on Cloudflare. It cannot be undone.",
    "This deletes the site and all its content (entries, media, users, keys).",
    `To keep the content, run \`femtocms export --profile ${profile}\` first.`,
  ].join("\n");
}

export async function runDestroy(opts: {
  profile: string;
  /** The Worker name (--confirm), required: nothing is deleted without it or when it does not match. */
  confirm?: string;
  cf: Runner; log: (s: string) => void; fetch?: typeof fetch;
  /** cf as the user would type it, for the hint on leftover R2 objects (default "cf"). */
  cfCommand?: string;
  /** Where to look for `.femtocms/` (walking up): a local site linked to the destroyed production is unlinked. */
  cwd?: string;
}): Promise<void> {
  const { log } = opts;
  const { profile, site } = siteOf(opts.profile);
  if (opts.confirm === undefined) {
    throw new Error(`${destroyWarning(opts.profile)}\nTo delete it, pass --confirm ${site.workerName} (the Worker name). Nothing was deleted`);
  }
  const given = opts.confirm.trim();
  if (given !== site.workerName) {
    throw new Error(`--confirm "${given}" does not match the Worker name "${site.workerName}". Nothing was deleted`);
  }

  // R2 buckets must be empty to be deleted: POST /api/reset moves everything to the trash, emptying the trash deletes the media objects.
  log("Emptying the site");
  await emptySite(new FemtoClient(profile, opts.fetch), site.workerName, log);

  await withWorkDir((dir) => deleteResources(boundCf(opts.cf, dir, site.accountId), site, log, opts.cfCommand));

  const config = loadConfig();
  delete config.profiles[opts.profile];
  if (config.current === opts.profile) delete config.current;
  saveConfig(config);
  if (opts.cwd) unlinkLocal(opts.cwd, opts.profile);
  log(`Deleted: ${site.workerName}`);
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

export interface DevOut {
  url: string; key: string; mcpUrl: string;
  /** The `.femtocms/` folder in use. */
  localDir: string;
  /** The site folder served with it (`--site`), relative to the project folder. */
  site?: string;
  /** This process: stopping it (SIGTERM, SIGINT) stops the local server. */
  pid: number;
}

/**
 * The embed code the summaries print. A served site folder's pages load the site's own /embed.js, and the list links to
 * its first article route (a collection's href path); otherwise the list links to a query-style article page, news.html.
 */
export function embedLines(url: string, site: boolean, routes: SiteRoutes = []): string[] {
  const route = routes[0];
  const list = route
    ? `<div data-femtocms="${route.collection}" data-limit="5" data-href="${route.pattern}"></div>`
    : '<div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>';
  return ["Code to embed in your landing page:", `  ${list}`, `  <script src="${site ? "" : url}/embed.js" defer></script>`];
}

/** routes: the article routes of the site folder served with it (`dev --site`). */
export function devSummaryLines(out: DevOut, routes: SiteRoutes = []): string[] {
  return [
    "",
    "femtocms is running locally.",
    "",
    `Local site: ${out.localDir}`,
    `API URL:   ${out.url}`,
    `Owner key: ${out.key}`,
    `MCP URL:   ${out.mcpUrl}`,
    `PID:       ${out.pid} (stop it with kill ${out.pid} or Ctrl-C)`,
    "",
    "To add the MCP server to Claude Code:",
    `  claude mcp add --transport http femtocms ${out.mcpUrl} --header "Authorization: Bearer ${out.key}"`,
    "claude.ai / ChatGPT: they connect over the internet, so after femtocms deploy add <site>/mcp as a custom connector.",
    "",
    ...embedLines(out.url, Boolean(out.site), routes),
    "",
    "Next: femtocms guide news shows the steps to add news to a page.",
    "",
    ...(out.site
      ? [
        `Site:      ${out.url}/ serves the folder ${out.site}, with its embeds rendered.`,
        "  Edited files show at once; restart dev after adding a file or a page with an article embed, or after changing a collection's href.",
        "",
      ]
      : []),
    "When you are ready to publish the site, run: femtocms deploy",
    "",
  ];
}

export interface DevOpts {
  /** Where to look for `.femtocms/` (walking up, like deploy); when there is none above, it is created here. */
  cwd: string;
  /** Replaces the saved port (and is saved); default is the saved port, else 8787. */
  port?: number;
  log: (s: string) => void;
  /** Print the URL, key and snippets through `log` (default true; --json turns it off). */
  showSummary?: boolean;
  /** Called with the connection details once the local server is ready. */
  onReady?: (out: DevOut) => void;
  /**
   * Start the local site over (`dev --reset`): delete the state folder and make a new database. The port, the production
   * link and the key stay; the transfer mark goes, because the next deploy must copy the content again. Refuses while a
   * femtocms server answers on the saved port.
   */
  reset?: boolean;
  /** Only for the check that a local server is running (--reset). */
  fetch?: typeof fetch;
  /** Starts the local runner (localStarter() in production). */
  local: LocalStarter;
  /** `--site <dir|none>`: a static site folder to serve with the local site (remembered); default: the remembered one. */
  site?: string;
  /** `--plan`: the Workers plan whose caps the local site uses (default "paid": miniflare has no CPU limit). */
  plan?: Plan;
}

/** True when the local URL answers `GET /api` as a femtocms site. Nothing listening, or another program, is false. */
async function femtocmsAnswers(url: string, fetchImpl: typeof fetch): Promise<boolean> {
  let res: Response;
  try {
    res = await fetchImpl(`${url}/api`, { signal: AbortSignal.timeout(2_000) });
  } catch {
    return false; // nothing answers
  }
  try {
    const body: unknown = await res.json();
    return typeof body === "object" && body !== null && (body as { name?: unknown }).name === "femtocms";
  } catch {
    return false;
  }
}

/**
 * The owner key of a local runner that is ready to serve. A runner that stopped at the schema check (a database from a
 * newer femtocms, or from an older one) throws the same messages as the production check, after it has been stopped.
 */
export async function servedKey(run: LocalRun): Promise<{ key: string; keyIsNew: boolean }> {
  const { result } = run;
  if ("key" in result) return { key: result.key, keyIsNew: result.keyIsNew };
  await run.stop(); // it stops by itself after such a result; this only makes sure it has
  assertLocalSchema(result);
  throw new Error(`The local server did not report an owner key (local database: ${result.schema})`);
}

/** Throws for a local database this femtocms must not use: the update message (newer) or the rebuild steps (older). */
export function assertLocalSchema(result: RunnerResult): void {
  if (result.schema === "newer") throw newerError(result.version);
  assertSchemaCurrent(result.schema, "local");
}

/**
 * Runs the site on this machine with no Cloudflare account: the local runner (miniflare, fetched with npx) checks and
 * migrates the local database, keeps or renews the owner key, and serves the bundled Worker until it is stopped. Safe to
 * run again: the id, key and port are kept. Resolves undefined when it was stopped (Ctrl-C) before it was ready.
 */
export async function runDev(opts: DevOpts): Promise<DevOut | undefined> {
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
  // A first run keeps the id and key in memory: they reach local.json only once the runner is ready.
  // A reset keeps the key, the port and the production link; a new id means a new database. A saved key that is not in the
  // 0.4.0 format (a 0.3.x local.json) is never used: it gets a new key, with or without --reset.
  // Whether the key still belongs to the owner is checked by the runner, against the database itself.
  const state: LocalState = {
    version: 1,
    d1Id: resetting || !saved ? randomUUID() : saved.d1Id,
    key: saved && KEY_RE.test(saved.key) ? saved.key : generateKey(),
    port: opts.port ?? saved?.port ?? DEFAULT_PORT,
    ...(saved?.production !== undefined ? { production: saved.production } : {}),
    ...(saved?.transferredAt !== undefined && !resetting ? { transferredAt: saved.transferredAt } : {}),
  };
  const choice = chooseSite({ flag: opts.site, cwd: opts.cwd, projectDir: dirname(dir), remembered: saved?.site });
  const site = choice.remember === null ? undefined : choice.remember ?? saved?.site;
  if (site !== undefined) state.site = site;

  if (resetting) {
    // local.json first: it must never claim a transfer of content that is about to be deleted.
    writeLocalState(dir, state);
    rmSync(stateDir(dir), { recursive: true, force: true });
    log("Deleted the local database. Creating a new one");
  }
  // femtocms before 0.6 wrote this config for its local server; nothing reads it now.
  rmSync(join(dir, "wrangler.json"), { force: true });

  log("Starting the local server (Ctrl-C to stop)");
  let run: LocalRun;
  try {
    run = await opts.local(runnerConfig(dir, state, "serve", choice.dir ?? undefined, opts.plan ?? "paid"), { cwd: dir, foreground: true });
  } catch (e) {
    if (e instanceof StoppedBeforeReady) return undefined; // Ctrl-C while it was starting: a normal stop
    throw e;
  }
  // Before anything is saved: a database from an older femtocms would never get the new schema (D1 applies migrations by file name).
  const served = await servedKey(run);
  state.key = served.key;
  if (served.keyIsNew) log("Issued a new owner key (the saved one no longer works).");
  if (!saved || saved.port !== state.port || saved.key !== state.key || saved.site !== state.site) writeLocalState(dir, state);

  const url = localUrl(state);
  const out: DevOut = { url, key: state.key, mcpUrl: `${url}/mcp`, localDir: dir, ...(choice.dir && state.site ? { site: state.site } : {}), pid: process.pid };
  const routes = "site" in run.result ? run.result.site?.routes : undefined;
  if (opts.showSummary !== false) for (const line of devSummaryLines(out, routes)) log(line);
  opts.onReady?.(out);

  const code = await run.exited;
  if (code !== 0) throw new Error(`The local server exited with code ${code}`);
  return out;
}

// --- commands ----------------------------------------------------------------------------------

/** The prebuilt worker must exist before anything is created in the user's account. */
export function assertBundled(): void {
  const { main, wasm, migrationsDir } = bundledPaths();
  for (const file of [main, wasm]) {
    if (!existsSync(file)) throw new Error(`The bundled Worker (${file}) was not found. If you run from the repository, run npm run build:worker first`);
  }
  if (!existsSync(migrationsDir)) throw new Error(`The migrations (${migrationsDir}) were not found`);
}

export const stderrLog = (s: string) => void process.stderr.write(s + "\n");
export const stdoutLog = (s: string) => void process.stdout.write(s + "\n");

function profileNameOf(cmd: Command): string {
  const g = cmd.optsWithGlobals();
  const { name, profile } = resolveProfile({ profile: g.profile as string | undefined, local: g.local as boolean | undefined, cwd: process.cwd(), env: process.env });
  if (name === "local" && !profile.site) {
    throw new Error("The local site has nothing to upgrade or destroy on Cloudflare. Pass --profile <name> to pick a deployed site");
  }
  if (!profile.site) throw new Error("This profile was not created by femtocms deploy, so it has no Cloudflare details. Run femtocms dev, then femtocms deploy to create the site");
  return name;
}

/** cf resolved once per command, with how to show it to the user. */
export async function cfTool(): Promise<{ cf: Runner; cfCommand: string }> {
  const spec = await resolveTool("cf");
  return { cf: toolRunner(spec), cfCommand: commandLabel(spec) };
}

const accountHelp =
  "ID of the Cloudflare account to use (default: the CLOUDFLARE_ACCOUNT_ID environment variable, else the account the site was created on; " +
  "with several accounts and neither, the command lists them and stops)";

const PLAN_HELP = "The Cloudflare Workers plan of the account (default: detected; it sets the site's list and batch maximums)";
const DEV_PLAN_HELP = "Caps of which Workers plan the local site uses (default: paid)";
/** `--plan`'s parser: a bad value stops the command before any work. */
const planOption = (v: string): Plan => {
  try {
    return parsePlanFlag(v);
  } catch (e) {
    throw new InvalidArgumentError((e as Error).message);
  }
};

const SITE_HELP =
  "Serve this folder as the site, with its embeds rendered by the Worker (remembered in .femtocms; \"none\" detaches it)";

export function registerDeploy(program: Command): void {
  program
    .command("dev")
    .description("Run femtocms on this machine, with no Cloudflare account (data lives in ./.femtocms)")
    .option("--port <n>", `Port for the local server (default: the saved port, else ${DEFAULT_PORT})`, (v) => {
      if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) throw new InvalidArgumentError("Use a whole number from 1 to 65535");
      return Number(v);
    })
    .option("--reset", "Start the local site over: delete its database and media and make a new one (keeps the port, the production link and the key)")
    .option("--site <dir>", SITE_HELP)
    .option("--plan <free|paid>", DEV_PLAN_HELP, planOption)
    .action(
      guarded(async (o: { port?: number; reset?: boolean; site?: string; plan?: Plan }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        // --json: progress and the server's output go to stderr; the connection details (with the key) go to stdout once it is ready.
        await runDev({
          cwd: process.cwd(), port: o.port, reset: o.reset, site: o.site, plan: o.plan, local: localStarter(),
          log: json ? stderrLog : stdoutLog, showSummary: !json,
          onReady: json ? (out) => print(out, { json: true }) : undefined,
        });
      }),
    );

  program
    .command("deploy")
    .description("Create production on Cloudflare with cf and, the first time only, move the local content there (only into an empty site)")
    .option("--name <name>", "Name for the Worker, D1 database, R2 bucket and profile (default: the production this folder is linked to, else femtocms)")
    .option("--account <id>", accountHelp)
    .option("--site <dir>", SITE_HELP)
    .option("--plan <free|paid>", PLAN_HELP, planOption)
    .option(
      "--new-owner-key",
      "Register a new owner key even when the saved one works, such as when the saved key cannot be used from here; the old keys stay until you revoke them",
    )
    .action(
      guarded(async (o: { name?: string; account?: string; site?: string; plan?: Plan; newOwnerKey?: boolean }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        // --json: progress goes to stderr and the result (including the key) only to stdout.
        const out = await runDeploy({
          cwd: process.cwd(), name: o.name, site: o.site, plan: o.plan, newOwnerKey: o.newOwnerKey, account: o.account ?? (process.env.CLOUDFLARE_ACCOUNT_ID || undefined),
          ...(await cfTool()), terminal: Boolean(process.stdin.isTTY),
          log: json ? stderrLog : stdoutLog, showSummary: !json, local: localStarter(),
        });
        if (json) print(out, { json: true });
      }),
    );

  program
    .command("upgrade")
    .description("Apply database migrations, then deploy the Worker bundled with this package")
    .option("--site <dir>", SITE_HELP)
    .option("--plan <free|paid>", PLAN_HELP, planOption)
    .action(
      guarded(async (o: { site?: string; plan?: Plan }, cmd: Command) => {
        assertBundled();
        const json = isJson(cmd);
        const out = await runUpgrade({
          profile: profileNameOf(cmd), cf: (await cfTool()).cf, terminal: Boolean(process.stdin.isTTY),
          log: json ? stderrLog : stdoutLog, site: o.site, cwd: process.cwd(), plan: o.plan,
        });
        if (json) print(out, { json: true });
      }),
    );

  program
    .command("destroy")
    .description("Delete the Worker, D1 database and R2 bucket on Cloudflare (requires --confirm <worker-name>)")
    .option("--confirm <worker-name>", "The Worker name, to confirm (nothing is deleted if it does not match)")
    .action(
      guarded(async (o: { confirm?: string }, cmd: Command) => {
        const json = isJson(cmd);
        await runDestroy({
          profile: profileNameOf(cmd), confirm: o.confirm, ...(await cfTool()),
          log: json ? stderrLog : stdoutLog, cwd: process.cwd(),
        });
        if (json) print({ destroyed: true }, { json: true });
      }),
    );
}
