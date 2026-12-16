import md2htmlModule from "./md2html.wasm";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** The exports of md2html.wasm (built from worker/md2html): pointers and lengths are byte offsets in `memory`. */
interface Md2html {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  /** The output as `(len << 32) | ptr`. */
  render(ptr: number, len: number): bigint;
  free_output(ptr: number, len: number): void;
}

let md2html: Md2html | undefined;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const instance = (): Md2html =>
  (md2html ??= new WebAssembly.Instance(md2htmlModule).exports as unknown as Md2html);

/**
 * Markdown to HTML by femtocms's own writer (pulldown-cmark in WebAssembly): CommonMark plus GFM tables and `~~`
 * strikethrough. Output is meant for LPs and preview pages, so it never carries live raw HTML (it is shown as text) or
 * a link or image with a scheme other than http, https, mailto or tel.
 */
export function renderMarkdown(md: string): string {
  const x = instance();
  try {
    const input = encoder.encode(md);
    const inPtr = x.alloc(input.length) >>> 0;
    new Uint8Array(x.memory.buffer, inPtr, input.length).set(input);
    const packed = BigInt.asUintN(64, x.render(inPtr, input.length));
    x.dealloc(inPtr, input.length);
    const outPtr = Number(packed & 0xffffffffn);
    const outLen = Number(packed >> 32n);
    // Read memory.buffer again: rendering may have grown the memory, which detaches the old buffer.
    const html = decoder.decode(new Uint8Array(x.memory.buffer, outPtr, outLen));
    x.free_output(outPtr, outLen);
    return html;
  } catch (e) {
    // A trap may leave the module's heap inconsistent: the next call starts from a fresh instance.
    md2html = undefined;
    throw e;
  }
}

/** The size of the renderer's memory in bytes (it grows and never shrinks), for tests that check it stays bounded. */
export function md2htmlMemoryBytes(): number {
  return instance().memory.buffer.byteLength;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The value of an href or src attribute of rendered Markdown (double-quoted, as the writer always writes them).
const ATTR_RE = /\b(href|src)="([^"]*)"/g;

// <origin>/media/<id>[/filename][?query][#fragment], or the same root-relative; the id is group 1, the fragment group 2.
function mediaLinkRe(origin: string): RegExp {
  return new RegExp(`^(?:${escapeRe(origin)})?/media/(m_[0-9a-z]{12})(?:/[^?#]*)?(?:\\?[^#]*)?(#.*)?$`);
}

/** The media ids that links and images in rendered Markdown point at on this site (`<origin>/media/<id>…` or `/media/<id>…`). */
export function mediaIdsIn(html: string, origin: string): Set<string> {
  const re = mediaLinkRe(origin);
  const ids = new Set<string>();
  for (const m of html.matchAll(ATTR_RE)) {
    const id = re.exec(m[2])?.[1];
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Points every href and src of rendered Markdown that names a media item of this site (`<origin>/media/<id>…` or
 * `/media/<id>…`) at that item's current versioned URL, whatever filename or `?v=` the link had. The id decides; a
 * `#fragment` is kept. Links to other sites, to ids not in `urls`, and text are left as they are.
 */
export function rewriteMediaLinks(html: string, urls: Map<string, string>, origin: string): string {
  const re = mediaLinkRe(origin);
  return html.replace(ATTR_RE, (whole, attr: string, value: string) => {
    const m = re.exec(value);
    const url = m && urls.get(m[1]);
    return url ? `${attr}="${escapeHtml(url)}${m[2] ?? ""}"` : whole;
  });
}
