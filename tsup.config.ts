import { defineConfig } from "tsup";
import pkg from "./package.json" with { type: "json" };

// The published CLI: dist/cli/index.js, one ESM file (the shebang in cli/src/index.ts is kept), and the local runner
// dist/cli/local-runner.js, which runs on the pinned miniflare that the CLI fetches with npx (so miniflare stays external).
// The few runtime dependencies (@clack/prompts, commander, yaml) stay external and are installed
// with the package. miniflare and the libraries only the worker bundle needs are devDependencies,
// so they are not installed for users (miniflare is fetched with npx on demand). The few files
// shared with the worker (worker/src/core/key-format.ts, ids.ts) are bundled in because
// "worker/src" is not shipped as source.
export default defineConfig([{
  entry: { "cli/index": "cli/src/index.ts", "cli/local-runner": "cli/src/local-runner.ts" },
  outDir: "dist",
  format: ["esm"],
  target: "node22",
  platform: "node",
  external: [...Object.keys(pkg.dependencies), "miniflare"],
  clean: false, // dist/worker is built by scripts/build-worker.mjs and must survive
  dts: false,
  sourcemap: false,
  splitting: false,
}, {
  // femtocms/render (dist/render/index.js): the server renderer for the user's own project (Astro middleware, a Worker,
  // any runtime with fetch). Platform neutral, one file, with linkedom bundled so it adds no install-time dependency.
  entry: { "render/index": "worker/src/render/lib.ts" },
  outDir: "dist",
  format: ["esm"],
  target: "es2022",
  platform: "neutral",
  minify: true,
  noExternal: [/.*/],
  esbuildOptions(options) {
    options.mainFields = ["module", "main"];
    options.conditions = ["worker", "browser", "import", "default"];
  },
  clean: false,
  // tsup's d.ts bundler does not load TypeScript 6; the declarations are written by hand and checked by a test.
  dts: false,
  async onSuccess() {
    const { copyFileSync } = await import("node:fs");
    copyFileSync("worker/src/render/lib.types.d.ts", "dist/render/index.d.ts");
  },
  sourcemap: false,
  splitting: false,
}]);
