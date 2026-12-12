// Attaching a static site to a Worker (`--site <dir|none>` on deploy, upgrade and dev): which folder, whether a deploy
// would take a served site down, and the scanned Build Output site.
import { existsSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { FemtoClient } from "../client";
import type { BuildOutputStatic } from "../deploy/build-output";
import { scanSite, type ScanCollection } from "./scan";

export const SITE_NONE = "none";

export interface SiteChoice {
  /** The folder to attach (absolute), or null for no site. */
  dir: string | null;
  /** What `.femtocms` remembers afterwards: a path relative to the project folder, null to forget, undefined to keep. */
  remember: string | null | undefined;
  /** `--site none` was given: the site is taken down on purpose. */
  detach: boolean;
}

/**
 * flag: the `--site` value (a folder relative to cwd, or "none"); remembered: the folder `.femtocms` remembers, relative to
 * projectDir. Without projectDir (no linked `.femtocms`) a given folder is used and not remembered.
 */
export function chooseSite(opts: { flag?: string; cwd: string; projectDir?: string; remembered?: string }): SiteChoice {
  if (opts.flag === SITE_NONE) return { dir: null, remember: null, detach: true };
  if (opts.flag !== undefined) {
    const dir = resolve(opts.cwd, opts.flag);
    if (!existsSync(dir)) throw new Error(`The site folder ${opts.flag} does not exist`);
    if (!statSync(dir).isDirectory()) throw new Error(`The site folder ${opts.flag} is not a folder`);
    return { dir, remember: opts.projectDir ? relative(opts.projectDir, dir) || "." : undefined, detach: false };
  }
  if (opts.remembered !== undefined && opts.projectDir) {
    const dir = resolve(opts.projectDir, opts.remembered);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new Error(
        `The site folder remembered for this project (${opts.remembered}) is missing. ` +
          "Pass --site <dir> to deploy the site from another folder, or --site none to take the site down.",
      );
    }
    return { dir, remember: undefined, detach: false };
  }
  return { dir: null, remember: undefined, detach: false };
}

/** A deploy must never take a served site down by accident: without a folder it needs --site none. */
export function assertSiteKept(serving: boolean, choice: SiteChoice, name: string): void {
  if (!serving || choice.dir || choice.detach) return;
  throw new Error(
    `Production "${name}" serves a site, but no site folder was given and none is remembered here, so this deploy would take the site down. ` +
      "Pass --site <dir> to deploy the site with it, or --site none to take the site down.",
  );
}

/** The scanned site for the Build Output; problems stop the command before anything is changed. */
export function prepareStatic(dir: string, collections: ScanCollection[]): BuildOutputStatic {
  const scan = scanSite(dir, collections);
  if (scan.problems.length) {
    throw new Error(`The site folder ${dir} cannot be attached:\n${scan.problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return { dir, routes: scan.routes, workerFirst: scan.workerFirst };
}

/** Whether a deployed femtocms serves a site (`GET /api` → siteServing). Anything else, 0.8.0 included, counts as no. */
export async function siteServingAt(url: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${url}/api`, { headers: { Accept: "application/json" } });
    if (!res.ok) return false;
    return ((await res.json()) as { siteServing?: unknown }).siteServing === true;
  } catch {
    return false;
  }
}

/** The collections of a site, with their href (the route table needs them). */
export async function collectionsAt(conn: { url: string; key: string }, fetchImpl?: typeof fetch): Promise<ScanCollection[]> {
  const page = await new FemtoClient(conn, fetchImpl).request<{ items?: { name: string; kind: "list" | "single"; href?: string | null }[] }>("GET", "/api/collections");
  if (!Array.isArray(page?.items)) throw new Error("GET /api/collections did not return a list");
  return page.items.map((c) => ({ name: c.name, kind: c.kind, href: c.href ?? null }));
}
