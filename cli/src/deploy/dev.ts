// `dev`: the site on this machine (the local runner on miniflare), and what deploy shares with it: the served key, the
// local schema check and the embed lines of the summaries.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureLocalDir, findLocalDir, localUrl, readLocalState, stateDir, writeLocalState, type LocalState } from "./local";
import { StoppedBeforeReady, runnerConfig, type LocalRun, type LocalStarter } from "./local-server";
import type { Plan } from "./plan";
import { assertSchemaCurrent, newerError } from "./schema-check";
import type { RunnerResult } from "../local-runner";
import { chooseSite } from "../site/attach";
import { KEY_RE, generateKey } from "../../../worker/src/core/key-format";
import type { SiteRoutes } from "../../../worker/src/site/routes";


export const DEFAULT_PORT = 8787;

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
    "AIs with a terminal (Claude Code, Codex, ...): run femtocms commands in this folder; they use this local site and its key.",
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
