import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERSION } from "../../../worker/src/version";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths } from "./site-config";

/** Every minute: the webhook compares what the public sees with what it last reported. */
export const WEBHOOK_CRON = "* * * * *";

export interface BuildOutputSite {
  workerName: string;
  d1Id: string;
  bucket: string;
  /**
   * Declare the rebuild webhook's minute schedule (only while the site has a webhook set, so a site without one uses no
   * Cron Trigger slot). Leaving it out does not remove a schedule already on the Worker: cf 1.0 then leaves it in place.
   */
  cron?: boolean;
}

/**
 * Writes `<root>/.cloudflare/output/v1/`, the Build Output tree that `cf deploy --prebuilt` deploys without building:
 * the already-bundled worker plus a worker.config.json that carries the bindings. The v1 directory is recreated each
 * time so nothing from an earlier run survives. D1 is bound by id (the database is created before this is called).
 */
export function writeBuildOutput(root: string, site: BuildOutputSite): void {
  const v1 = join(root, ".cloudflare", "output", "v1");
  const workerDir = join(v1, "workers", "default");
  rmSync(v1, { recursive: true, force: true });
  mkdirSync(join(workerDir, "bundle"), { recursive: true });

  copyFileSync(bundledPaths().main, join(workerDir, "bundle", "index.js"));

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
    },
    // The shape is what cf 1.0's own `cf build` writes for triggers.scheduled({ schedule }).
    ...(site.cron ? { triggers: [{ type: "scheduled", schedule: WEBHOOK_CRON }] } : {}),
    manifest: { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" } } },
  });
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}
