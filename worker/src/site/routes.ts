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
