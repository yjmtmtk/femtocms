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
  /** The origin of the href, e.g. "https://example.com": canonical URLs name it, whichever host was asked. */
  origin: string;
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

/** The route pattern of an href: its path, when the path holds exactly one {slug} or {id} and no other placeholder, and
 *  its origin. The path stays percent-encoded (only the braces are restored), the form request paths arrive in, so the
 *  Worker's match, the run_worker_first glob and the canonical URL all agree for a non-ASCII path. */
export function hrefPattern(href: string | null | undefined): { pattern: string; param: "slug" | "id"; origin: string } | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href.replace(/\{/g, "%7B").replace(/\}/g, "%7D"));
  } catch {
    return null;
  }
  const path = url.pathname.replace(/%7B/gi, "{").replace(/%7D/gi, "}");
  const placeholders = path.match(/\{[^}]*\}/g) ?? [];
  if (placeholders.length !== 1) return null;
  const param = placeholders[0] === "{slug}" ? "slug" : placeholders[0] === "{id}" ? "id" : null;
  return param ? { pattern: path, param, origin: url.origin } : null;
}
