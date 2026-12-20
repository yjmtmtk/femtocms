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

/** A deploy must never take a served site down by accident: without a folder it needs --site none. `attached`: production's
 *  database records a site (readSiteAttached). */
export function assertSiteKept(attached: boolean, choice: Pick<SiteChoice, "dir" | "detach">, name: string): void {
  if (!attached || choice.dir || choice.detach) return;
  throw new Error(
    `Production "${name}" serves a site, but no site folder was given and none is remembered here, so this deploy would take the site down. ` +
      "Pass --site <dir> to deploy the site with it, or --site none to take the site down.",
  );
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The scanned site for the Build Output; problems stop the command before anything is changed. A routed collection
 * whose href points at this machine only gets a warning: article pages' canonical URLs would name it.
 */
export function prepareStatic(dir: string, collections: ScanCollection[], warn: (line: string) => void = () => {}): BuildOutputStatic {
  const scan = scanSite(dir, collections);
  if (scan.problems.length) {
    throw new Error(`The site folder ${dir} cannot be attached:\n${scan.problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  for (const r of scan.routes) {
    const href = collections.find((c) => c.name === r.collection)?.href ?? "";
    let host = "";
    try {
      host = new URL(href).hostname;
    } catch { /* a route always has an absolute href */ }
    if (LOOPBACK.has(host)) {
      warn(`Warning: Collection "${r.collection}" has the href ${href}, on this machine, so the canonical URLs of its article pages name it. Set its href to the public site's URL.`);
    }
  }
  return { dir, routes: scan.routes, workerFirst: scan.workerFirst };
}

/** The collections of a site, with their href (the route table needs them). */
export async function collectionsAt(conn: { url: string; key: string; headers?: Record<string, string> }, fetchImpl?: typeof fetch): Promise<ScanCollection[]> {
  const page = await new FemtoClient(conn, fetchImpl).request<{ items?: { name: string; kind: "list" | "single"; href?: string | null }[] }>("GET", "/api/collections");
  if (!Array.isArray(page?.items)) throw new Error("GET /api/collections did not return a list");
  return page.items.map((c) => ({ name: c.name, kind: c.kind, href: c.href ?? null }));
}
