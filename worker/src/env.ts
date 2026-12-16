import type { SiteRoutes } from "./site/routes";

export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  SITE_NAME: string;
  /** The attached site's static files (`deploy --site`); absent without a site. */
  ASSETS?: Fetcher;
  /** Path-style article pages of the attached site. */
  SITE_ROUTES?: SiteRoutes;
  /** The site's Workers plan: "paid" is Workers Paid; anything else, or none, is Free. Written by the CLI only (plan.ts). */
  PLAN?: string;
}
