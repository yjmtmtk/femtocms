// Types for core.js / document.js (plain JS so the browser bundle and the Worker share one source). The DOM is typed
// loosely: tsconfig carries Workers types only, and both a browser document and linkedom's satisfy this at runtime.
/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * filter: [parameter, value] pairs ("filter[price][gte]", "1000"); fields: the top-level names the item markup reads,
 * sent as fields= (sorted; [] sends an empty fields=, so only the built-ins come); empty: show the empty state without asking.
 */
export type ListRequest = {
  kind: "list"; collection: string; limit: number; sort: string; filter: [string, string][]; fields: string[]; expand: string[];
  pager: string; empty: boolean;
};
export type EntryRequest = { kind: "entry"; collection: string; key: string; expand: string[] };
export type RenderRequest = ListRequest | EntryRequest;

export declare const RENDERED_ATTR: string;
export declare const CSS: string;
export declare function ensureStyle(document: any): void;
/** A byte count as the CLI prints it ("1.2 MB"). */
export declare function sizeLabel(bytes: number): string;
/** Whether an entry request's answer shows an entry (null, or { items } for a keyless request, does not). */
export declare function entryFound(body: unknown, key: string): boolean;
/** Whether an answer is an entry (an object with data). */
export declare function isEntryBody(body: unknown): boolean;

export interface Renderer {
  listRequest(el: any, scope?: unknown): ListRequest | null;
  entryRequest(el: any, key: string): EntryRequest | null;
  /** preview: the page's preview token, sent first on a keyed entry request. */
  requestSearch(req: RenderRequest, offset?: number, preview?: string | null): URLSearchParams;
  requestPath(req: RenderRequest): string;
  requestKey(req: RenderRequest): string;
  trust<T>(o: T): T;
  renderList(el: any, items: unknown[], opts?: { keepTemplate?: boolean }): void;
  appendItems(el: any, container: any, items: unknown[]): void;
  itemsContainer(el: any): any;
  /** True when body.hasMore is true. */
  hasMore(body: { hasMore?: unknown }): boolean;
  moreButton(el: any, show: boolean): void;
  moreButtons(el: any): any[];
  renderEntry(el: any, item: unknown): void;
  renderEmpty(el: any): void;
  documentTitle(baseTitle: string, item: unknown): string;
}
export declare function createRenderer(env: { document: any; warn?: (err: unknown) => void; timeZone?: string }): Renderer;
