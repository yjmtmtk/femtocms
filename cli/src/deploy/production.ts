// Production on Cloudflare: provision (create or update a site and save its profile), upgrade and destroy.
import { dirname } from "node:path";
import { ApiError, FemtoClient, isSameWorker } from "../client";
import { PROFILE_NAME_RE, headersForUrl, loadConfig, profileHeaders, saveConfig, savedProfile, type Profile } from "../config";
import {
  applyMigrations, boundCf, deleteResources, deployWorker, ensureBucket, ensureDatabase, loggedInAccounts, runSql,
  withWorkDir,
} from "./cloudflare";
import { findLocalDir, readLocalState, writeLocalState, type LocalState } from "./local";
import { WEBHOOK_CRON, type BuildOutputStatic } from "./build-output";
import { planIsKnown, planLine, resolvePlan, type Plan } from "./plan";
import {
  SITE_ATTACHED_SQL, SITE_DETACHED_SQL, assertSchemaCurrent, readSchemaState, readSiteAttached, readWebhookSet, syncIndexesRemote,
} from "./schema-check";
import type { Runner } from "./tools";
import { assertSiteKept, chooseSite, collectionsAt, prepareStatic } from "../site/attach";
import { bootstrapSql, generateKey } from "../../../worker/src/core/key-format";
import { OWNER_ID } from "../../../worker/src/core/roles";
import { actionNeededLines, notesBetween, productionVersion, type UpgradeNote } from "./upgrade-notes";
import { VERSION } from "../../../worker/src/version";
import { waitForVersion } from "./fresh-worker";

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

/** Waits `ms` (tests pass a sleep that does not). */
export const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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
  const stored = savedProfile(loadConfig(), name);
  const saved = stored?.site;
  // Checked before anything changes: a hand-edited file must not send what login would refuse.
  const savedHeaders = stored ? profileHeaders(name, stored) : undefined;
  // Before anything changes: the version the saved production runs, for the notes `deploy` prints (never throws).
  const previousVersion = stored ? await productionVersion(stored.url, opts.fetch ?? fetch, savedHeaders) : null;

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
    const keepsUrl = !!stored && !isWorkersDev(stored.url) &&
      (await isSameWorker(
        new FemtoClient({ url: stored.url, key: stored.key, headers: headersForUrl(name, stored, stored.url) }, opts.fetch),
        name,
      ));
    const url = keepsUrl ? stored!.url : deployed.url;

    let key: string;
    let keyIsNew = false;
    if (!opts.newOwnerKey && (await savedKeyWorks(name, stored, url, opts.fetch, stored ? headersForUrl(name, stored, url) : undefined))) {
      key = stored!.key;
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
  const p = savedProfile(config, profile);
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
      const saved = savedProfile(config, opts.profile);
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
