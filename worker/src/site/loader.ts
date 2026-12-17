// The Worker's data for server rendering: the public-API core functions, so the server shows exactly what GET /api would.
import type { Ctx } from "../core/context";
import { getCollection } from "../core/collections";
import { getEntryRecord } from "../core/entries";
import { FemtoError } from "../core/errors";
import { presentEntry, readCollectionEntries } from "../core/present";
import { readEntryWithPreview } from "../core/preview";
import { parseListParams } from "../core/query";
import { createRenderer } from "../render/core.js";
import type { Loader } from "../render/html";

// requestSearch only reads the request; it never touches the document.
const requests = createRenderer({ document: null });

/**
 * Answers renderer requests like `GET /api/...` answers the browser, through the same core functions.
 * An entry that is missing (or not visible) is null. Any other failure (a list too) throws an Error naming the status and
 * the collection, like the browser path's `HTTP 503 for products`, with the original error as `cause`.
 * preview: the page's ?preview= token, used for keyed entries only (as embed.js does).
 */
export function coreLoader(ctx: Ctx, preview?: string): Loader {
  return async (req) => {
    try {
      const params = parseListParams(requests.requestSearch(req));
      if (req.kind === "list" || !req.key) return await readCollectionEntries(ctx, req.collection, params);
      const opts = { fields: params.fields, expand: params.expand, html: params.html };
      if (preview) return await readEntryWithPreview(ctx, req.collection, req.key, preview, opts);
      const record = await getEntryRecord(ctx, req.collection, req.key);
      return await presentEntry(ctx, await getCollection(ctx, req.collection), record, opts);
    } catch (err) {
      if (req.kind === "entry" && err instanceof FemtoError && err.code === "not_found") return null;
      const status = err instanceof FemtoError ? err.status : 500;
      const what = `${req.collection}${req.kind === "entry" && req.key ? `/${req.key}` : ""}`;
      throw new Error(`HTTP ${status} for ${what}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  };
}
