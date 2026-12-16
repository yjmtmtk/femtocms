// Builds the worker that `femtocms init` / `deploy` / `upgrade` deploy and `femtocms dev` runs: dist/worker/index.js
// plus one WebAssembly module beside it, dist/worker/md2html.wasm (the Markdown renderer, worker/src/core/md2html.wasm).
//
// `wrangler deploy --dry-run --outdir` bundles worker/src with worker/wrangler.jsonc, whose `rules` turn
// *.client.js into Text modules (embed.client.js is generated first by scripts/embed.mjs). Wrangler emits those as extra
// files (`<hash>-embed.client.js`) imported from index.js; we inline them here as string constants (minified with
// esbuild) and delete the extra files. The WASM module stays a module of its own (the Build Output manifest and the
// `femtocms dev` runner list both): wrangler emits it as `<hash>-md2html.wasm`, which we rename to md2html.wasm so the
// name is fixed. The self-check at the end fails the build if any of that did not work.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEmbed, writeEmbed } from "./embed.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(root, "dist", "worker");
const entry = join(outdir, "index.js");
const wasm = join(outdir, "md2html.wasm");

const wranglerPkg = createRequire(import.meta.url).resolve("wrangler/package.json");
const bin = JSON.parse(readFileSync(wranglerPkg, "utf8")).bin;
const wranglerBin = join(dirname(wranglerPkg), typeof bin === "string" ? bin : bin.wrangler);

const fail = (msg) => {
  console.error(`build-worker: ${msg}`);
  process.exit(1);
};

rmSync(outdir, { recursive: true, force: true });
// embed.client.js is generated (scripts/embed.mjs): the browser glue bundled with the shared renderer.
writeEmbed();
const build = spawnSync(
  process.execPath,
  [wranglerBin, "deploy", "--dry-run", "--outdir", outdir, "--config", join(root, "worker", "wrangler.jsonc")],
  { cwd: root, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } },
);
if (build.status !== 0 || !existsSync(entry)) {
  process.stderr.write(`${build.stdout}\n${build.stderr}\n`);
  fail(`wrangler dry-run failed (exit code ${build.status})`);
}

// import EMBED from "./<hash>-embed.client.js";  ->  const EMBED = "<file contents>" (already bundled and minified).
// The import is one line and JSON.stringify yields one line, so source-map line numbers stay valid.
let code = readFileSync(entry, "utf8");
const inlined = [];
code = code.replace(/^import (\w+) from "\.\/([^"\n]+\.client\.js)";$/gm, (_m, name, file) => {
  const source = readFileSync(join(outdir, file), "utf8");
  rmSync(join(outdir, file));
  inlined.push(source);
  return `const ${name} = ${JSON.stringify(source)};`;
});

// import md2html from "./<hash>-md2html.wasm";  ->  import md2html from "./md2html.wasm"; and the file renamed to match.
const hashed = readdirSync(outdir).filter((f) => /^[0-9a-f]+-md2html\.wasm$/.test(f));
if (hashed.length !== 1) fail(`expected one <hash>-md2html.wasm from wrangler, found ${hashed.length ? hashed.join(", ") : "none"}`);
renameSync(join(outdir, hashed[0]), wasm);
code = code.replace(/^(import \w+ from ")\.\/[0-9a-f]+-md2html\.wasm(";)$/gm, "$1./md2html.wasm$2");
writeFileSync(entry, code);

// Self-check: the embed script is in the bundle as a string, md2html.wasm is the committed module byte for byte, and
// it is the one sibling file index.js imports.
const embedSource = buildEmbed();
if (!code.includes(JSON.stringify(embedSource))) fail("dist/worker/index.js does not contain the embed script (scripts/embed.mjs)");
if (/from\s+"\.\/[^"]*\.client\.js"/.test(code)) fail("dist/worker/index.js still imports a .client.js file");
const leftovers = readdirSync(outdir).filter((f) => f.endsWith(".client.js"));
if (leftovers.length > 0) fail(`Unexpected modules left in the bundle: ${leftovers.join(", ")}`);
if (!existsSync(wasm)) fail("dist/worker/md2html.wasm is missing");
const wasmBytes = readFileSync(wasm);
if (!wasmBytes.equals(readFileSync(join(root, "worker", "src", "core", "md2html.wasm")))) {
  fail("dist/worker/md2html.wasm differs from worker/src/core/md2html.wasm");
}
const siblings = [...new Set([...code.matchAll(/from\s+"(\.\/[^"]+)"/g)].map((m) => m[1]))];
if (siblings.length !== 1 || siblings[0] !== "./md2html.wasm") {
  fail(`dist/worker/index.js must import ./md2html.wasm and no other sibling file; it imports ${siblings.join(", ") || "none"}`);
}

console.log(
  `build-worker: dist/worker/index.js (${(code.length / 1024).toFixed(0)} KiB, ${inlined.length} text module(s) inlined, ` +
    `embed.js ${(embedSource.length / 1024).toFixed(1)} KiB) + md2html.wasm (${(wasmBytes.length / 1024).toFixed(0)} KiB)`,
);
