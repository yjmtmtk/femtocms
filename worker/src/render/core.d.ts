// Types for core.js / document.js (plain JS so the browser bundle and the Worker share one source). The DOM is typed
// loosely: tsconfig carries Workers types only, and both a browser document and linkedom's satisfy this at runtime.
/* eslint-disable @typescript-eslint/no-explicit-any */

/** filter: [parameter, value] pairs ("filter[price][gte]", "1000"); empty: show the empty state without asking. */
export type ListRequest = {
  kind: "list"; collection: string; limit: number; sort: string; filter: [string, string][]; expand: string[]; pager: string; empty: boolean;
};
export type EntryRequest = { kind: "entry"; collection: string; key: string; expand: string[] };
export type RenderRequest = ListRequest | EntryRequest;

export declare const DEFAULT_SORT: string;
export declare const STYLE_ID: string;
export declare const CSS: string;
export declare function ensureStyle(document: any): void;
/** A byte count as the CLI prints it ("1.2 MB"). */
export declare function sizeLabel(bytes: number): string;

export interface Renderer {
  listRequest(el: any, scope?: unknown): ListRequest | null;
  entryRequest(el: any, key: string): EntryRequest | null;
  requestSearch(req: RenderRequest, offset?: number): URLSearchParams;
  requestPath(req: RenderRequest): string;
  requestKey(req: RenderRequest, offset?: number): string;
  /**
   * One list page as the element shows it, filled up to req.limit from nextOffset when the server answered fewer (at most
   * 10 follow-up requests). next: the offset after the last item held.
   */
  loadList(
    page: (req: ListRequest, offset?: number) => Promise<unknown>, req: ListRequest, offset?: number,
  ): Promise<{ items: unknown[]; more: boolean; next: number }>;
  trust<T>(o: T): T;
  itemTemplate(el: any): any;
  renderList(el: any, items: unknown[], opts?: { keepTemplate?: boolean }): void;
  appendItems(el: any, container: any, items: unknown[]): void;
  itemsContainer(el: any): any;
  /** body.hasMore when it is a boolean, else `shown < body.total` when total is a number (an older Worker), else false. */
  hasMore(body: { hasMore?: unknown; total?: unknown }, shown: number): boolean;
  moreButton(el: any, show: boolean): void;
  moreButtons(el: any): any[];
  renderEntry(el: any, item: unknown): void;
  renderEmpty(el: any): void;
  documentTitle(baseTitle: string, item: unknown): string;
}
export declare function createRenderer(env: { document: any; warn?: (err: unknown) => void; timeZone?: string }): Renderer;
