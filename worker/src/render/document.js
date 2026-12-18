/* One pass over a whole document: every embed that has not been rendered yet is filled from `load`. Used by the server
   (the Worker and femtocms/render) and by the shared fixtures; the browser uses core.js through embed.js instead. */
import { createRenderer, ensureStyle } from "./core.js";

/** Marks an element the server filled; embed.js leaves it alone (except for wiring "load more"). */
export var RENDERED_ATTR = "data-femtocms-rendered";

function slugFromUrl(pageUrl) {
  try {
    return new URL(pageUrl).searchParams.get("slug") || "";
  } catch (e) {
    return "";
  }
}

/**
 * opts: {
 *   load(req) → Promise<API JSON | null> (null: the entry does not exist or cannot be seen),
 *   pageUrl: the URL of the page being rendered (its ?slug= is the article key, as in the browser),
 *   route?: { collection, key } (a path-style article page: the key from the path, for that collection's entry element),
 *   timeZone?: default zone for dates ("UTC" on the server), warn?(err)
 * }
 * Returns { rendered, article }: article is { collection, key, item } for the entry element that showed a keyed
 * article (from the route or ?slug=; not data-slug, not a single collection); item is null when it was not found.
 */
export async function renderDocument(document, opts) {
  var r = createRenderer({ document: document, warn: opts.warn, timeZone: opts.timeZone });
  var urlSlug = slugFromUrl(opts.pageUrl);
  var route = opts.route || null;
  var rendered = 0;
  var article = null;

  // One list. scope: the entry a nested list sits in (its values fill the filter's {placeholders}).
  async function renderListElement(el, scope) {
    var req = r.listRequest(el, scope);
    if (!req) return;
    if (req.empty) {
      r.renderEmpty(el);
    } else {
      var body = await opts.load(req);
      if (!body || !Array.isArray(body.items)) throw new Error("unexpected response for " + req.collection);
      body.items.forEach(r.trust);
      var pager = req.pager === "more" && body.items.length > 0;
      if (body.items.length) r.renderList(el, body.items, { keepTemplate: pager });
      else r.renderEmpty(el);
      if (pager) {
        var more = r.hasMore(body);
        el.setAttribute("data-femtocms-offset", String(body.items.length));
        if (more) el.setAttribute("data-femtocms-more", "1");
        // "Load more" in the browser asks with the entry's values, which the element's data-filter cannot give it. No "&"
        // in the attribute: linkedom writes it raw, and the browser would read "&amp;" in a value as "&".
        if (scope) el.setAttribute("data-femtocms-filter", JSON.stringify(req.filter).replace(/&/g, "\\u0026"));
        r.moreButton(el, more);
      }
    }
    el.setAttribute(RENDERED_ATTR, "");
    rendered++;
  }

  // A list inside an entry element is its entry's: rendered after the entry, with the entry's values.
  var lists = Array.prototype.slice.call(document.querySelectorAll("[data-femtocms]"));
  for (var i = 0; i < lists.length; i++) {
    var el = lists[i];
    if (el.hasAttribute(RENDERED_ATTR) || el.closest("[data-femtocms-entry]")) continue;
    await renderListElement(el, null);
  }

  var entries = Array.prototype.slice.call(document.querySelectorAll("[data-femtocms-entry]"));
  for (var j = 0; j < entries.length; j++) {
    var en = entries[j];
    if (en.hasAttribute(RENDERED_ATTR)) continue;
    var collection = en.getAttribute("data-femtocms-entry");
    if (!collection) continue;
    var fixed = en.getAttribute("data-slug") || "";
    var fromRoute = !fixed && route && route.collection === collection ? route.key : "";
    var key = fixed || fromRoute || urlSlug;
    var ereq = r.entryRequest(en, key);
    var ebody = await opts.load(ereq);
    // A single collection (shop info in a header) takes no key from the page: when the page's ?slug= finds nothing, ask
    // again without it. A single collection answers with its entry; a list collection with { items } (still not found).
    if (ebody === null && key && !fixed && !fromRoute) {
      var single = await opts.load(r.entryRequest(en, ""));
      if (single && typeof single === "object" && single.data) {
        ebody = single;
        key = "";
      }
    }
    var found = !(ebody === null || (!key && ebody && Array.isArray(ebody.items)));
    if (found && (!ebody || typeof ebody !== "object" || !ebody.data)) throw new Error("unexpected response for " + collection + (key ? "/" + key : ""));
    if (found) r.renderEntry(en, r.trust(ebody));
    else r.renderEmpty(en);
    if (found) {
      var nested = Array.prototype.slice.call(en.querySelectorAll("[data-femtocms]"));
      for (var n = 0; n < nested.length; n++) if (!nested[n].hasAttribute(RENDERED_ATTR)) await renderListElement(nested[n], ebody);
    }
    if (en.hasAttribute("data-document-title")) document.title = r.documentTitle(document.title, found ? ebody : null);
    en.setAttribute(RENDERED_ATTR, "");
    if (!article && key && !fixed) article = { collection: collection, key: key, item: found ? ebody : null };
    rendered++;
  }

  if (rendered) ensureStyle(document);
  return { rendered: rendered, article: article };
}
