// Files matching *.client.js are bundled as text (see `rules` in wrangler.jsonc) and imported as strings.
declare module "*.client.js" {
  const source: string;
  export default source;
}

// The Markdown renderer (worker/src/core/md2html.wasm) is imported as a compiled module.
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
