import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Copied from worker/wrangler.jsonc rather than parsed from it at runtime: that file is a dev config
 * (and may gain comments), while these two values are part of what we deploy. A test fails if they drift apart.
 */
export const COMPATIBILITY_DATE = "2026-11-18";
export const COMPATIBILITY_FLAGS = ["nodejs_compat"];

/**
 * The miniflare that runs the local site (dist/cli/local-runner.js), exact because its options change within 5.x.
 * Keep it equal to the miniflare devDependency; a test checks both and that its workerd supports COMPATIBILITY_DATE.
 */
export const MINIFLARE_VERSION = "5.20261208.1";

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

/**
 * The prebuilt worker (scripts/build-worker.mjs: index.js and the md2html.wasm module it imports), the D1 migrations and
 * the local runner (tsup) that ship inside the package.
 */
export function bundledPaths(): { main: string; wasm: string; migrationsDir: string; runner: string } {
  const root = packageRoot();
  return {
    main: join(root, "dist", "worker", "index.js"),
    wasm: join(root, "dist", "worker", "md2html.wasm"),
    migrationsDir: join(root, "worker", "migrations"),
    runner: join(root, "dist", "cli", "local-runner.js"),
  };
}
