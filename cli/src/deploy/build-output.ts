import { copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Plan } from "../../../worker/src/core/plan";
import { KEPT_PATH_PATTERNS } from "../../../worker/src/site/paths";
import type { SiteRoutes } from "../../../worker/src/site/routes";
import { VERSION } from "../../../worker/src/version";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths } from "./site-config";

/** Every minute: the webhook compares what the public sees with what it last reported. */
export const WEBHOOK_CRON = "* * * * *";
/**
 * Once a year: what `webhook --clear` leaves in place of WEBHOOK_CRON, because cf cannot remove a schedule. With no URL
 * the run reads one setting and returns, so it calls nothing and writes nothing.
 */
export const WEBHOOK_IDLE_CRON = "0 0 1 1 *";

export interface BuildOutputSite {
  workerName: string;
  d1Id: string;
  bucket: string;
  /** The account's Workers plan, written as the Worker's PLAN setting (the list and batch maximums follow it). */
  plan: Plan;
  /**
   * The Worker's one cron schedule: WEBHOOK_CRON while the site has a webhook set, WEBHOOK_IDLE_CRON after `webhook --clear`,
   * else none (a site without a webhook uses no Cron Trigger slot). Leaving it out does not remove a schedule already on the
   * Worker: cf 1.0 then leaves it in place.
   */
  schedule?: string;
  /** A static site served by the Worker (`deploy --site`): its folder, its route table, and the pages the Worker renders. */
  site?: BuildOutputStatic;
}

export interface BuildOutputStatic {
  /** The site folder; copied as is into the Build Output's assets/. */
  dir: string;
  routes: SiteRoutes;
  /** run_worker_first patterns of the site's own (pages with embeds, path-style article URLs); the kept paths come first. */
  workerFirst: string[];
}

/**
 * Writes `<root>/.cloudflare/output/v1/`, the Build Output tree that `cf deploy --prebuilt` deploys without building:
 * the already-bundled worker (index.js and its md2html.wasm module) plus a worker.config.json that carries the
 * bindings. The v1 directory is recreated each time so nothing from an earlier run survives. D1 is bound by id (the
 * database is created before this is called).
 */
export function writeBuildOutput(root: string, site: BuildOutputSite): void {
  const v1 = join(root, ".cloudflare", "output", "v1");
  const workerDir = join(v1, "workers", "default");
  rmSync(v1, { recursive: true, force: true });
  mkdirSync(join(workerDir, "bundle"), { recursive: true });

  const { main, wasm } = bundledPaths();
  copyFileSync(main, join(workerDir, "bundle", "index.js"));
  copyFileSync(wasm, join(workerDir, "bundle", "md2html.wasm"));
  if (site.site) {
    const src = site.site.dir;
    cpSync(src, join(workerDir, "assets"), { recursive: true, filter: (path) => isPublishable(relative(src, path)) });
  }

  writeJson(join(v1, "config.json"), {
    producer: { name: "femtocms", version: VERSION },
    buildContext: { isPreview: false },
  });
  writeJson(join(workerDir, "worker.config.json"), {
    name: site.workerName,
    compatibilityDate: COMPATIBILITY_DATE,
    compatibilityFlags: COMPATIBILITY_FLAGS,
    env: {
      DB: { type: "d1", id: site.d1Id },
      MEDIA: { type: "r2", name: site.bucket },
      SITE_NAME: { type: "text", value: site.workerName },
      PLAN: { type: "text", value: site.plan },
      ...(site.site ? { ASSETS: { type: "assets" }, SITE_ROUTES: { type: "json", value: site.site.routes } } : {}),
    },
    // Clean URLs and the site's own 404.html; every other asset is served without running the Worker.
    ...(site.site
      ? {
        assets: {
          htmlHandling: "auto-trailing-slash",
          notFoundHandling: "404-page",
          runWorkerFirst: [...KEPT_PATH_PATTERNS, ...site.site.workerFirst],
        },
      }
      : {}),
    // The shape is what cf 1.0's own `cf build` writes for triggers.scheduled({ schedule }).
    ...(site.schedule ? { triggers: [{ type: "scheduled", schedule: site.schedule }] } : {}),
    manifest: { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" }, "md2html.wasm": { type: "wasm" } } },
  });
}

/** The files `femtocms php` writes at the folder's top: its config holds a key, and none of them belongs on Cloudflare. */
const PHP_HOSTING_FILES = new Set(["femtocms.php", "femtocms-config.php", "femtocms-cache"]);

/** Dotfiles and dot-folders (.env, .git, .DS_Store) stay private; .well-known/ is the one dot-folder a site publishes.
 *  The PHP hosting files are left out too. */
export function isPublishable(relPath: string): boolean {
  if (!relPath) return true;
  const parts = relPath.split(sep);
  if (PHP_HOSTING_FILES.has(parts[0])) return false;
  return parts.every((part, i) => !part.startsWith(".") || (i === 0 && part === ".well-known"));
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}
