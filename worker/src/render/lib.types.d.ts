// The published types of femtocms/render (copied to dist/render/index.d.ts by tsup.config.ts). Standalone on purpose:
// the package ships no source. worker/test-dom/render-lib.test.ts checks at compile time that lib.ts matches them.

/** A list's fields are the names its markup reads, sent as fields=; an entry asks for every field. */
export type RenderRequest =
  | { kind: "list"; collection: string; limit: number; sort: string; filter: [string, string][]; fields: string[]; expand: string[]; pager: string; empty: boolean }
  | { kind: "entry"; collection: string; key: string; expand: string[] };

/** The keyed article a page showed; item is null when it was not found. */
export interface RenderedArticle { collection: string; key: string; item: any | null }

/** Answers one renderer request with the API's JSON, or null for an entry that does not exist. */
export type Loader = (req: RenderRequest) => Promise<unknown>;

export interface RenderOptions {
  /** The femtocms site, e.g. "https://cms.example.com" (its /api serves the data). */
  base: string;
  /** The URL the page is served at: its ?slug= is the article key and its ?preview= opens a draft, as in the browser. */
  url: string | URL;
  /** A path-style article page in your own router: the key for the entry embed of that collection. */
  route?: { collection: string; key: string };
  /** The default zone for dates; an element's or <html>'s data-time-zone wins. Default: UTC. */
  timeZone?: string;
  /** Default: the global fetch. */
  fetch?: typeof fetch;
}

export interface RenderResult {
  html: string;
  /** How many embed elements were rendered (0: the page came back as it was). */
  rendered: number;
  article: RenderedArticle | null;
  /** True when a keyed article was not found: serve the page as a 404. */
  notFound: boolean;
  /**
   * The URL to redirect to (301) when the page asked for the article by a former slug: for ?slug= pages the page URL
   * with the current slug, for route pages the page URL with its last path segment (the key) replaced; else null.
   */
  redirect: string | null;
}

/** A loader over `<base>/api`: the requests embed.js makes. A missing entry is null; any other failure throws. */
export declare function restLoader(base: string, opts?: { fetch?: typeof fetch; preview?: string }): Loader;

/** Renders every embed element of a page from the femtocms site at `base`. Errors propagate. */
export declare function renderHtml(html: string, opts: RenderOptions): Promise<RenderResult>;

/**
 * Renders an HTML response with embeds and returns a new one; anything else comes back as it was. A missing article is a
 * 404; a failed render returns the page unrendered and logs the error; ?preview= makes it private, no-store and noindex.
 */
export declare function renderResponse(res: Response, opts: RenderOptions): Promise<Response>;
