// Builds worker/src/core/md2html.wasm, the Markdown renderer, from the Rust crate in worker/md2html.
//
// Run it only after changing that crate: the .wasm is committed, so installing, testing, building and deploying
// femtocms never need Rust, and this script is not part of `npm run build`. It needs rustup and the toolchain pinned
// in worker/md2html/rust-toolchain.toml (`rustup toolchain install` in that folder). The script asks rustup for that
// toolchain's cargo and rustc and runs them by path, never whatever `cargo` comes first on PATH. CI runs it on Linux
// and fails when the committed file differs from what the source builds.
//
// Three things make every machine build the same bytes: the pinned toolchain; `--remap-path-prefix`, which keeps
// local paths (the checkout, including the vendored pulldown-cmark in worker/md2html/vendor, and the cargo registry)
// out of the module; and scripts/md2html-rustc.sh, which gives cargo one fixed `host:` line from `rustc -vV`, so the
// machine's own platform does not enter the crate metadata, where it would move code in the module. CI's
// rebuild-and-diff on Linux is the proof. The self-checks fail the build, before the committed file is replaced, if a
// local path is left, if the module imports anything, or if an export the glue in worker/src/core/markdown.ts uses is
// missing.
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

const channel = /^\s*channel\s*=\s*"([^"]+)"/m.exec(readFileSync(join(crate, "rust-toolchain.toml"), "utf8"))?.[1];
if (!channel) fail("worker/md2html/rust-toolchain.toml names no channel");

// The toolchain's own rustc and cargo, by path: `rustup run` leaves PATH as it is, so cargo would otherwise run the
// first `rustc` on PATH (a Homebrew one, say) and ignore rust-toolchain.toml.
const which = (tool) => {
  const found = spawnSync("rustup", ["which", "--toolchain", channel, tool], { cwd: crate, encoding: "utf8" });
  if (found.error) fail(`could not run rustup (${found.error.message}); install it from https://rustup.rs`);
  if (found.status !== 0) {
    fail(`rustup has no Rust ${channel}; run \`rustup toolchain install\` in worker/md2html\n${found.stderr}`);
  }
  return found.stdout.trim();
};
const rustc = which("rustc");
const cargo = which("cargo");
const version = spawnSync(rustc, ["--version"], { encoding: "utf8" });
if (version.status !== 0 || !version.stdout.startsWith(`rustc ${channel}`)) {
  fail(`${rustc} is not a working Rust ${channel}\n${version.stdout}${version.stderr}`);
}

const build = spawnSync(cargo, ["build", "--release", "--locked", "--target", "wasm32-unknown-unknown"], {
  cwd: crate,
  stdio: "inherit",
  env: {
    ...process.env,
    RUSTC: rustc,
    RUSTC_WRAPPER: join(root, "scripts", "md2html-rustc.sh"),
    RUSTUP_TOOLCHAIN: channel,
    CARGO_ENCODED_RUSTFLAGS: [`--remap-path-prefix=${crate}=/md2html`, `--remap-path-prefix=${cargoHome}=/cargo`].join("\x1f"),
  },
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
