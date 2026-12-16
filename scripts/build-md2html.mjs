// Builds worker/src/core/md2html.wasm, the Markdown renderer, from the Rust crate in worker/md2html.
//
// Run it only after changing that crate: the .wasm is committed, so installing, testing, building and deploying
// femtocms never need Rust, and this script is not part of `npm run build`. It needs the toolchain pinned in
// worker/md2html/rust-toolchain.toml (rustup installs it: `rustup toolchain install` in that folder). CI runs it on
// Linux and fails when the committed file differs from what the source builds.
//
// `--remap-path-prefix` keeps local paths (the checkout, the cargo registry) out of the module, so every machine
// builds the same bytes. The self-checks fail the build, before the committed file is replaced, if a local path is
// left, if the module imports anything, or if an export the glue in worker/src/core/markdown.ts uses is missing.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const crate = join(root, "worker", "md2html");
const built = join(crate, "target", "wasm32-unknown-unknown", "release", "md2html.wasm");
const target = join(root, "worker", "src", "core", "md2html.wasm");
const cargoHome = process.env.CARGO_HOME || join(homedir(), ".cargo");

const fail = (msg) => {
  console.error(`build-md2html: ${msg}`);
  process.exit(1);
};

const build = spawnSync("cargo", ["build", "--release", "--locked", "--target", "wasm32-unknown-unknown"], {
  cwd: crate,
  stdio: "inherit",
  env: { ...process.env, RUSTFLAGS: `--remap-path-prefix=${crate}=/md2html --remap-path-prefix=${cargoHome}=/cargo` },
});
if (build.error) fail(`could not run cargo: ${build.error.message}`);
if (build.status !== 0) fail(`cargo build failed (exit code ${build.status})`);
const bytes = readFileSync(built);
const text = bytes.toString("latin1");
for (const path of [homedir(), "/Users/", "/home/"]) {
  if (text.includes(path)) fail(`the module contains the local path ${path}`);
}
const mod = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(mod);
if (imports.length > 0) fail(`the module imports ${imports.map((i) => `${i.module}.${i.name}`).join(", ")}`);
const exports = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
for (const name of ["memory", "alloc", "dealloc", "render", "free_output"]) {
  if (!exports.has(name)) fail(`the module does not export ${name}`);
}
writeFileSync(target, bytes);
console.log(`build-md2html: wrote worker/src/core/md2html.wasm (${(bytes.length / 1024).toFixed(1)} KiB)`);
