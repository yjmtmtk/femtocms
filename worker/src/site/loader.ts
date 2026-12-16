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
 * An entry that is missing (or not visible) is null; anything else that fails throws.
 * preview: the page's ?preview= token, used for keyed entries only (as embed.js does).
 */
export function coreLoader(ctx: Ctx, preview?: string): Loader {
  return async (req, offset) => {
    const params = parseListParams(requests.requestSearch(req, offset));
    // The server's own rendering has no page budget: one invocation renders the whole page either way.
    if (req.kind === "list") return readCollectionEntries(ctx, req.collection, params, undefined, { budget: false });
    const opts = { fields: params.fields, expand: params.expand, html: params.html };
    try {
      if (!req.key) return await readCollectionEntries(ctx, req.collection, params);
      if (preview) return await readEntryWithPreview(ctx, req.collection, req.key, preview, opts);
      const record = await getEntryRecord(ctx, req.collection, req.key);
      return await presentEntry(ctx, await getCollection(ctx, req.collection), record, opts);
    } catch (err) {
      if (err instanceof FemtoError && err.code === "not_found") return null;
      throw err;
    }
  };
}
