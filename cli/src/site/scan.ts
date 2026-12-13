// Reads a site folder before it is attached (`deploy --site`, `dev --site`): the route table of path-style article
// pages, the paths the Worker must see first, and the problems that stop the deploy.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isKeptPath } from "../../../worker/src/site/paths";
import { assetPathFor, hrefPattern, routeRegExp, type SiteRoute, type SiteRoutes } from "../../../worker/src/site/routes";

export interface ScanCollection {
  name: string;
  kind: "list" | "single";
  href?: string | null;
}

export interface SiteScan {
  routes: SiteRoutes;
  /** run_worker_first patterns: every HTML page with an embed (as served) that no route glob covers, then every route as a glob. */
  workerFirst: string[];
  /** Each one names the files; any problem stops the deploy before anything is changed. */
  problems: string[];
}

/** Files the deploy publishes, relative with "/" (dotfiles and dot-folders are skipped, except .well-known/). */
export function siteFiles(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .filter((e) => !e.name.startsWith(".") || (prefix === "" && e.name === ".well-known" && e.isDirectory()))
    .flatMap((e) => (e.isDirectory() ? siteFiles(dir, `${prefix}${e.name}/`) : e.isFile() ? [`${prefix}${e.name}`] : []))
    .sort();
}

const ENTRY_TAG_RE = /<[a-zA-Z][^>]*?\sdata-femtocms-entry\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))[^>]*>/g;

/** The collections a page shows keyed articles of: entry embeds without a fixed data-slug. */
function keyedEntryCollections(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(ENTRY_TAG_RE)) {
    if (/\sdata-slug\s*=/.test(m[0])) continue;
    const name = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (name) out.add(name);
  }
  return [...out];
}

/** True when some path could match both patterns (each holds one placeholder, a non-empty segment part). */
function overlaps(a: SiteRoute, b: SiteRoute): boolean {
  const sample = (r: SiteRoute) => r.pattern.replace(`{${r.param}}`, "x");
  return routeRegExp(a).test(sample(b)) || routeRegExp(b).test(sample(a));
}

export function scanSite(dir: string, collections: ScanCollection[]): SiteScan {
  const problems: string[] = [];
  const embedPages: string[] = [];
  const articlePages = new Map<string, string[]>(); // collection -> pages with a keyed entry embed

  for (const file of siteFiles(dir)) {
    const isHtml = /\.html?$/i.test(file);
    const served = isHtml && /\.html$/i.test(file) ? assetPathFor(file) : `/${file}`;
    if (isKeptPath(`/${file}`) || isKeptPath(served)) {
      problems.push(`${file}: the site file would be served at ${served}, a path femtocms keeps for itself. Rename or move it.`);
      continue;
    }
    if (!isHtml) continue;
    const html = readFileSync(join(dir, file), "utf8");
    if (!html.includes("data-femtocms")) continue;
    embedPages.push(served);
    for (const name of keyedEntryCollections(html)) articlePages.set(name, [...(articlePages.get(name) ?? []), file]);
  }

  const routes: SiteRoutes = [];
  for (const c of collections) {
    if (c.kind === "single") continue;
    const p = hrefPattern(c.href);
    const pages = articlePages.get(c.name);
    if (!p || !pages) continue;
    if (pages.length > 1) {
      problems.push(`Collection "${c.name}" has an article embed on more than one page (${pages.join(", ")}), so ${p.pattern} cannot pick one. Keep the data-femtocms-entry="${c.name}" element on one page, or give the others a fixed data-slug.`);
      continue;
    }
    routes.push({ pattern: p.pattern, collection: c.name, param: p.param, page: pages[0] });
  }

  for (let i = 0; i < routes.length; i++) {
    for (let j = i + 1; j < routes.length; j++) {
      const [a, b] = [routes[i], routes[j]];
      if (overlaps(a, b)) {
        problems.push(`The article URLs of "${a.collection}" (${a.pattern}, ${a.page}) and "${b.collection}" (${b.pattern}, ${b.page}) overlap. Change one collection's href.`);
      }
    }
  }

  const globs = routes.map((r) => r.pattern.replace(`{${r.param}}`, "*"));
  // Cloudflare rejects a rule that starts with the prefix of a rule ending in "*" as redundant: that glob already sends
  // it to the Worker ("/news/*" matches "/news/" too), so it is left out.
  const all = [...new Set([...embedPages.sort(), ...globs])];
  const covered = (rule: string) => all.some((g) => g !== rule && g.endsWith("*") && rule.startsWith(g.slice(0, -1)));
  return { routes, workerFirst: all.filter((rule) => !covered(rule)), problems };
}
