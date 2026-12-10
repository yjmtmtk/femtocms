import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configPath } from "../config";

/**
 * Copied from worker/wrangler.jsonc rather than parsed from it at runtime: that file is a dev config
 * (and may gain comments), while these two values are part of what we deploy. A test fails if they drift apart.
 */
export const COMPATIBILITY_DATE = "2026-11-18";
export const COMPATIBILITY_FLAGS = ["nodejs_compat"];

/** The installed femtocms package: walk up from this file to the package.json named "femtocms" (works from src/ and from a build). */
export function packageRoot(from: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(from));
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string };
      if (pkg.name === "femtocms") return dir;
    } catch {
      // no (readable) package.json here: keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error("Could not find the femtocms package root");
    dir = parent;
  }
}

/** The prebuilt worker (scripts/build-worker.mjs) and the D1 migrations that ship inside the package. */
export function bundledPaths(): { main: string; migrationsDir: string } {
  const root = packageRoot();
  return { main: join(root, "dist", "worker", "index.js"), migrationsDir: join(root, "worker", "migrations") };
}

/** Where femtocms 0.1.0 wrote a wrangler config per site, next to config.json (XDG_CONFIG_HOME applies). Only destroy still uses it, to remove what 0.1.0 left. */
export function sitesDir(): string {
  return join(dirname(configPath()), "sites");
}
