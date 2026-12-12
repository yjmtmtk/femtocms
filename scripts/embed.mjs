// Builds embed.js, the browser embed script: worker/src/public/embed.browser.js bundled with worker/src/render/core.js
// into one minified IIFE with no dependencies. The Worker serves it at /embed.js. It is written to
// worker/src/public/embed.client.js (git-ignored), which the Worker imports as a Text module (worker/wrangler.jsonc
// `rules`); scripts/build-worker.mjs and worker/vitest.config.ts call writeEmbed() first, and the tests that check the
// bundle call buildEmbed(), so all of them agree on the exact output.
import { buildSync } from "esbuild";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const EMBED_SOURCE = join(root, "worker", "src", "public", "embed.browser.js");
export const EMBED_OUTPUT = join(root, "worker", "src", "public", "embed.client.js");

/** @returns {string} the minified embed script */
export function buildEmbed() {
  const result = buildSync({
    entryPoints: [EMBED_SOURCE],
    bundle: true,
    format: "iife",
    minify: true,
    target: "es2017",
    legalComments: "none",
    banner: { js: "/* femtocms embed */" },
    write: false,
    logLevel: "silent",
  });
  return result.outputFiles[0].text.trimEnd();
}

/** Writes the generated embed.client.js and returns its contents. */
export function writeEmbed() {
  const code = buildEmbed();
  writeFileSync(EMBED_OUTPUT, code);
  return code;
}
