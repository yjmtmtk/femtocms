import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBuildOutput, type BuildOutputSite } from "./build-output";
import { bundledPaths } from "./site-config";
import { extractJson, findWorkersDevUrl, isR2NotEnabled, npxFailureHint, outputTail, type RunResult, type Runner } from "./tools";

// Every remote operation femtocms performs on Cloudflare, through the cf CLI.

// --- cf's answers ----------------------------------------------------------------------------------

/**
 * cf's answers that change what we do next, all in one place. Confirmed against cf 1.0.0 on real Cloudflare on
 * 2026-12-10: cf prints an API error as `[<code>] <message>` on the APIError line (`[10008] The bucket you tried to
 * delete (name) is not empty ...`). `code(n)` matches that bracketed code, and also the older `code: n` / `"code": n`
 * shapes (cf's JSON bodies, other tools) at no cost.
 * Deliberately narrow: a bare "not found" could just as well be the wrong account, which must never count as success.
 */
const code = (n: number) => `(?:\\[${n}\\]|\\bcode\\W{0,3}${n}\\b)`;
const ALREADY_GONE: Record<"worker" | "d1" | "r2", RegExp> = {
  worker: new RegExp(`${code(10007)}|This Worker does not exist|workers\\.api\\.error\\.script_not_found`, "i"),
  d1: new RegExp(code(7404), "i"),
  r2: new RegExp(`${code(10006)}|The specified bucket does not exist`, "i"),
};
const BUCKET_NOT_EMPTY = new RegExp(`${code(10008)}|bucket you tried to delete\\b[^\\n]*\\bis not empty`, "i");
const BUCKET_EXISTS = new RegExp(`${code(10004)}|bucket you tried to create already exists`, "i");
/** A bucket of this name was deleted a moment ago: "same-name recreation is blocked until <ISO time>" (409). */
const BUCKET_RECENTLY_DELETED = new RegExp(`${code(10073)}|same-name recreation is blocked`, "i");
const BLOCKED_UNTIL = /blocked until (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i;
const NO_WORKERS_DEV_SUBDOMAIN = /workers\.dev subdomain/i;
/** cf answers a confirmation it cannot ask (no terminal, no --force) with this line and exit code 0. */
const ABORTED = /^\s*Aborted\.\s*$/m;
/** `cf auth whoami` failing with one of these means "log in first", not "something broke". */
const NOT_LOGGED_IN = /not (logged in|authenticated)|auth login/i;

const text = (r: RunResult) => `${r.stdout}\n${r.stderr}`;

/** A failed cf call: what was being done, the exit code, the output tail, and the npx hint when cf could not even be fetched. */
export function cfFailure(what: string, r: RunResult): Error {
  const hint = npxFailureHint(r, "cf");
  return new Error(`Failed to ${what} (cf exit code ${r.code})\n${outputTail(r)}${hint ? `\n${hint}` : ""}`);
}

// --- where cf runs ---------------------------------------------------------------------------------

/**
 * Runs `fn` with a fresh folder under the OS temp dir and removes it afterwards, even on failure. cf runs there, never
 * in the user's cwd: a cloudflare.config.ts, wrangler config or cf profile bound to the user's folder must not redirect us.
 */
export async function withWorkDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "femtocms-cf-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * cf pinned to our work folder and, once known, the chosen account (CLOUDFLARE_ACCOUNT_ID). A captured run that cf
 * "Aborted." with exit code 0 is turned into a failure, so a skipped delete or deploy never passes for a done one.
 */
export function boundCf(cf: Runner, cwd: string, accountId?: string): Runner {
  return async (args, opts) => {
    const r = await cf(args, { ...opts, cwd, env: { ...opts?.env, ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}) } });
    return r.code === 0 && !opts?.interactive && ABORTED.test(text(r)) ? { ...r, code: 1 } : r;
  };
}

// --- login -----------------------------------------------------------------------------------------

export interface Account { id: string; name?: string }

/** The accounts of the current cf login, or undefined when cf says nobody is logged in. */
async function whoami(run: Runner): Promise<Account[] | undefined> {
  const r = await run(["auth", "whoami"]);
  const parsed = extractJson(r.stdout) as { authenticated?: boolean; accounts?: Account[] } | undefined;
  if (r.code === 0 && parsed?.authenticated === true) return (parsed.accounts ?? []).filter((a) => a?.id);
  if (parsed?.authenticated === false) return undefined;
  if (r.code !== 0 && !npxFailureHint(r, "cf") && NOT_LOGGED_IN.test(text(r))) return undefined;
  throw cfFailure("check the Cloudflare login", r);
}

/**
 * The accounts of the cf login. Not logged in: with a terminal, runs `cf auth login` (a browser opens) and checks again;
 * without one (AI agents, CI), stops and says which command to run. `cfCommand` is cf as the user would type it.
 */
export async function loggedInAccounts(
  run: Runner, o: { terminal: boolean; cfCommand: string; log: (s: string) => void },
): Promise<Account[]> {
  const loginHint = `Not logged in to Cloudflare. Run: ${o.cfCommand} auth login`;
  let accounts = await whoami(run);
  if (accounts) return accounts;
  if (!o.terminal) throw new Error(loginHint);
  o.log("Logging in to Cloudflare. A browser window will open: approve the login there.");
  const login = await run(["auth", "login"], { interactive: true });
  if (login.code !== 0) throw new Error("Cloudflare login failed");
  accounts = await whoami(run);
  if (!accounts) throw new Error(loginHint);
  return accounts;
}

// --- D1 / R2 ---------------------------------------------------------------------------------------

/** The id of the D1 database named exactly `d1Name`. `--name` searches, so the list stays short; the match is still exact. */
async function findDatabase(run: Runner, d1Name: string): Promise<string | undefined> {
  const r = await run(["d1", "list", "--name", d1Name]);
  if (r.code !== 0) throw cfFailure("list D1 databases", r);
  // a JSON array, possibly followed by a result_info line
  const parsed = extractJson(r.stdout);
  const list = Array.isArray(parsed) ? (parsed as { uuid?: unknown; name?: unknown }[]) : [];
  const found = list.find((d) => d?.name === d1Name && typeof d.uuid === "string" && d.uuid);
  return found ? String(found.uuid) : undefined;
}

/** Reuses the D1 database named `d1Name` or creates it, and returns its id. */
export async function ensureDatabase(run: Runner, d1Name: string, log: (s: string) => void): Promise<string> {
  const existing = await findDatabase(run, d1Name);
  if (existing) {
    log(`D1 database ${d1Name} already exists. Reusing it`);
    return existing;
  }
  log(`Creating D1 database ${d1Name}`);
  const created = await run(["d1", "create", "--name", d1Name]);
  if (created.code !== 0) throw cfFailure("create the D1 database", created);
  const uuid = (extractJson(created.stdout) as { uuid?: unknown } | undefined)?.uuid;
  const id = typeof uuid === "string" && uuid ? uuid : await findDatabase(run, d1Name);
  if (!id) throw new Error(`Could not get the ID of D1 database ${d1Name}. Check with cf d1 list\n${outputTail(created)}`);
  return id;
}

/**
 * Reuses or creates the R2 bucket. R2 is opt-in per account: until it is enabled, says where to enable it, waits for
 * Enter (`waitEnter`) and checks again.
 */
export async function ensureBucket(
  run: Runner, bucket: string, accountId: string, waitEnter: (msg: string) => Promise<void>, log: (s: string) => void,
  timing: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<void> {
  const sleep = timing.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = timing.now ?? Date.now;
  let waitedForDeletion = false;
  for (;;) {
    let step = await run(["r2", "buckets", "list", "--name-contains", bucket]);
    if (step.code === 0) {
      const names = ((extractJson(step.stdout) as { buckets?: { name?: unknown }[] } | undefined)?.buckets ?? []).map((b) => b?.name);
      if (names.includes(bucket)) {
        log(`R2 bucket ${bucket} already exists. Reusing it`);
        return;
      }
      log(`Creating R2 bucket ${bucket}`);
      step = await run(["r2", "buckets", "create", "--name", bucket]);
      if (step.code === 0) return;
      // The list is paginated, so a bucket beyond its first page shows up here instead.
      if (BUCKET_EXISTS.test(text(step))) {
        log(`R2 bucket ${bucket} already exists. Reusing it`);
        return;
      }
      // Cloudflare refuses a bucket name for about a minute after that bucket is deleted (destroy, then deploy again at
      // once), and says until when: wait that long once, then go through the list and create again.
      if (!waitedForDeletion && BUCKET_RECENTLY_DELETED.test(text(step))) {
        waitedForDeletion = true;
        const until = Date.parse(BLOCKED_UNTIL.exec(text(step))?.[1] ?? "");
        const ms = Number.isNaN(until) ? 60_000 : Math.min(120_000, Math.max(0, until - now()) + 2000);
        log(
          `Cloudflare is still deleting the bucket of a site destroyed under this name; waiting until ${new Date(now() + ms).toLocaleTimeString()} to create it again`,
        );
        await sleep(ms);
        continue;
      }
      // Cloudflare refuses a bucket name for a while after that bucket is deleted (destroy, then deploy again at once).
      if (!isR2NotEnabled(step)) {
        const failure = cfFailure("check or create the R2 bucket", step);
        const site = bucket.replace(/^femtocms-/, "");
        failure.message +=
          `\nIf a site named ${site} was destroyed in the last minute or two, Cloudflare may still be deleting its bucket ${bucket}: ` +
          "wait a minute and run femtocms deploy again.";
        throw failure;
      }
    }
    if (!isR2NotEnabled(step)) throw cfFailure("check or create the R2 bucket", step);
    log(
      "R2 is not enabled on this account yet. Open the URL below to enable it (it works within the free tier, but Cloudflare may ask you to add a payment method):\n" +
        `  https://dash.cloudflare.com/${accountId}/r2/overview`,
    );
    await waitEnter("Press Enter once R2 is enabled (Ctrl-C to quit)");
  }
}

export async function applyMigrations(run: Runner, d1Id: string): Promise<void> {
  const r = await run(["d1", "migrations", "apply", d1Id, "--dir", bundledPaths().migrationsDir]);
  if (r.code !== 0) throw cfFailure("apply migrations", r);
}

/** Runs SQL on the production database. `--sql` takes it as one argument: no shell is involved, so quotes and `$` survive. */
export async function runSql(run: Runner, d1Id: string, sql: string, what: string): Promise<void> {
  const r = await run(["d1", "raw", d1Id, "--sql", sql]);
  if (r.code !== 0) throw cfFailure(what, r);
}

// --- Worker ----------------------------------------------------------------------------------------

/**
 * Writes the Build Output into `dir` (the folder `run` works in) and deploys it with `cf deploy --prebuilt`. Returns the
 * site URL (undefined when it cannot be read from cf's output: only a first deploy needs it) with the tail of that output.
 * An account with no workers.dev subdomain yet may need the user to answer cf once, so with a terminal that one retry
 * runs interactively; without one (AI agents, CI) nobody could answer, so it stops with where to register the subdomain.
 */
export async function deployWorker(
  run: Runner, dir: string, site: BuildOutputSite, log: (s: string) => void, o: { terminal: boolean; accountId: string },
): Promise<{ url?: string; tail: string }> {
  writeBuildOutput(dir, site);
  const args = ["deploy", "--prebuilt"];
  let r = await run(args);
  if (r.code !== 0 && NO_WORKERS_DEV_SUBDOMAIN.test(text(r))) {
    if (!o.terminal) {
      throw new Error(
        "This Cloudflare account has no workers.dev subdomain yet. Register one at " +
          `https://dash.cloudflare.com/${o.accountId}/workers/onboarding, then run the command again`,
      );
    }
    log("This account has no workers.dev subdomain yet. Follow the prompts to register one.");
    const registered = await run(args, { interactive: true });
    if (registered.code !== 0) throw new Error("Registering the workers.dev subdomain and deploying failed");
    r = await run(args);
  }
  if (r.code !== 0) throw cfFailure("deploy", r);
  const url = findWorkersDevUrl(text(r), site.workerName);
  return { url, tail: outputTail(r) };
}

/**
 * Replaces the deployed Worker's cron schedule with `schedule`: `cf workers triggers deploy --prebuilt` applies the
 * triggers of a Build Output (the same one deploy writes, with that schedule) without uploading the Worker again.
 * cf 1.0 has no command that removes a schedule (a Build Output without one leaves it in place), so the webhook swaps
 * between WEBHOOK_CRON and WEBHOOK_IDLE_CRON.
 */
export async function applySchedule(run: Runner, dir: string, site: BuildOutputSite, schedule: string): Promise<void> {
  writeBuildOutput(dir, { ...site, schedule });
  const r = await run(["workers", "triggers", "deploy", "--prebuilt"]);
  if (r.code !== 0) throw cfFailure(`set the cron schedule to "${schedule}"`, r);
}

// --- destroy ---------------------------------------------------------------------------------------

export interface SiteResources { workerName: string; d1Id: string; bucket: string; accountId: string }

/** The site was emptied through the API, yet R2 still holds objects no media row points at (e.g. left by an interrupted upload). */
function bucketNotEmpty(site: SiteResources, r: RunResult, cfCommand: string): Error {
  return new Error(
    `Could not delete the R2 bucket ${site.bucket} because it is not empty. After the site was emptied, R2 still holds files that belong to no media (for example from an interrupted upload).\n` +
      "Delete those files in one of the following ways, then run femtocms destroy again (the Worker, D1 database and profile are still in place):\n" +
      `  - One key at a time: CLOUDFLARE_ACCOUNT_ID=${site.accountId} ${cfCommand} r2 objects delete <key> --bucket-name ${site.bucket} --force\n` +
      `  - In the dashboard: https://dash.cloudflare.com/${site.accountId}/r2/default/buckets/${site.bucket}\n` +
      outputTail(r),
  );
}

/**
 * Deletes the R2 bucket, the Worker and the D1 database, in that order. R2 first: it is the step that can fail on leftover
 * data, and while the Worker still exists a retry can empty it again. Always `--force`: without a terminal cf would
 * otherwise print "Aborted." and exit 0. A resource that cf says is already gone counts as deleted. `cfCommand` is cf as
 * the user would type it, for the hint on leftover R2 objects.
 */
export async function deleteResources(run: Runner, site: SiteResources, log: (s: string) => void, cfCommand = "cf"): Promise<void> {
  const steps: [string, keyof typeof ALREADY_GONE, string[]][] = [
    ["R2 bucket", "r2", ["r2", "buckets", "delete", site.bucket, "--force"]],
    ["Worker", "worker", ["workers", "delete", site.workerName, "--force"]],
    ["D1 database", "d1", ["d1", "delete", site.d1Id, "--force"]],
  ];
  for (const [label, kind, args] of steps) {
    log(`Deleting ${label}`);
    const r = await run(args);
    if (r.code === 0) continue;
    if (ALREADY_GONE[kind].test(text(r))) {
      log(`  ${label} was already gone`);
      continue;
    }
    if (kind === "r2" && BUCKET_NOT_EMPTY.test(text(r))) throw bucketNotEmpty(site, r, cfCommand);
    throw cfFailure(`delete the ${label}`, r);
  }
}
