/* eslint-disable @typescript-eslint/no-explicit-any */
import type { RenderRequest } from "./core.js";

export declare const RENDERED_ATTR: string;
export interface RenderedArticle { collection: string; key: string; item: any | null }
export declare function renderDocument(
  document: any,
  opts: {
    load(req: RenderRequest): Promise<unknown>;
    pageUrl: string;
    route?: { collection: string; key: string } | null;
    timeZone?: string;
    warn?: (err: unknown) => void;
  },
): Promise<{ rendered: number; article: RenderedArticle | null }>;
