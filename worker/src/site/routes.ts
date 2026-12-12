// The route table of path-style article pages, built by the CLI at deploy from each collection's `href` and shipped to
// the Worker as the SITE_ROUTES binding.

export interface SiteRoute {
  /** The path template from the collection's href, e.g. "/news/{slug}". */
  pattern: string;
  collection: string;
  /** The placeholder in the pattern. */
  param: "slug" | "id";
  /** The asset path of the page that holds the collection's entry embed, e.g. "news.html". */
  page: string;
}

export type SiteRoutes = SiteRoute[];

/** The path the static assets serve a page file at (html_handling "auto-trailing-slash"). */
export function assetPathFor(page: string): string {
  if (page === "index.html") return "/";
  if (page.endsWith("/index.html")) return `/${page.slice(0, -"index.html".length)}`;
  return `/${page.replace(/\.html$/, "")}`;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The regular expression of a pattern: its literal parts as they are, the placeholder as one non-empty path segment. */
export function routeRegExp(route: SiteRoute): RegExp {
  const [before, after] = route.pattern.split(`{${route.param}}`);
  return new RegExp(`^${escapeRe(before)}([^/]+)${escapeRe(after ?? "")}$`);
}

/** The route a URL path matches and the decoded key it carries, or null. */
export function matchRoute(routes: SiteRoutes, path: string): { route: SiteRoute; key: string } | null {
  for (const route of routes) {
    const m = routeRegExp(route).exec(path);
    if (!m) continue;
    try {
      return { route, key: decodeURIComponent(m[1]) };
    } catch {
      return null;
    }
  }
  return null;
}
