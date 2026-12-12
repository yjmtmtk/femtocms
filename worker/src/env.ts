import type { SiteRoutes } from "./site/routes";

export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  SITE_NAME: string;
  /** The attached site's static files (`deploy --site`); absent without a site. */
  ASSETS?: Fetcher;
  /** Path-style article pages of the attached site. */
  SITE_ROUTES?: SiteRoutes;
}
