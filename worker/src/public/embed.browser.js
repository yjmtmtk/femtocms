/* femtocms embed (browser glue). Bundled with ../render/core.js into embed.js by scripts/embed.mjs; no dependencies.
   [data-femtocms="<collection>"]        renders a list of entries.
   [data-femtocms-entry="<collection>"]  renders one entry: ?slug= in the page URL, data-slug, or the entry of a "single" collection.
   A <template> child replaces the built-in markup of one entry (data-field / data-if / data-class / data-href / <template data-each>).
   data-pager="more" adds a "load more" button to a list. data-empty="text" is shown when there is nothing to show.
   Elements a server already rendered (data-femtocms-rendered) are left as they are; only their "load more" is wired. */
import { createRenderer, ensureStyle } from "../render/core.js";

(function () {
  "use strict";
  if (window.femtocms) return;

  var script = document.currentScript;
  var RENDERED_ATTR = "data-femtocms-rendered";

  function warn(err) {
    if (typeof console !== "undefined" && console.warn) console.warn("[femtocms]", err);
  }

  var r = createRenderer({ document: document, warn: warn });

  function resolveBase() {
    if (typeof window.FEMTOCMS_BASE === "string" && window.FEMTOCMS_BASE) return window.FEMTOCMS_BASE.replace(/\/+$/, "");
    if (script && script.src) return new URL(script.src, document.baseURI).origin;
    return "";
  }
  var base = resolveBase();

  function urlOf(req, offset) {
    var params = r.requestSearch(req, offset);
    if (req.kind === "entry" && req.key) {
      // Entry requests carry the page's preview token, so a draft shows on the real page design.
      var preview = new URLSearchParams(window.location.search).get("preview");
      if (preview) {
        var withPreview = new URLSearchParams();
        withPreview.set("preview", preview);
        params.forEach(function (v, k) { withPreview.set(k, v); });
        params = withPreview;
      }
    }
    var q = params.toString();
    return base + r.requestPath(req) + (q ? "?" + q : "");
  }

  // missingOk: a 404 resolves to null (an entry that does not exist) instead of failing.
  function getJson(url, what, missingOk) {
    return fetch(url, { credentials: "omit" }).then(function (res) {
      if (missingOk && res.status === 404) return null;
      if (!res.ok) throw new Error("HTTP " + res.status + " for " + what);
      return res.json();
    });
  }

  // ---- lists -------------------------------------------------------------------------------

  // State for data-pager="more": how far each element has loaded.
  var moreState = new WeakMap();
  var listening = new WeakSet();

  // One click listener per list element, so a button the server rendered works too.
  function listen(el) {
    if (listening.has(el)) return;
    listening.add(el);
    el.addEventListener("click", function (e) {
      var t = e.target;
      if (t && t.closest && t.closest("button.fcms-more") && el.contains(t)) more(el);
    });
  }

  function renderMoreButton(el) {
    var state = moreState.get(el);
    r.moreButton(el, !!state && state.more);
    if (state) listen(el);
  }

  function more(el) {
    var state = moreState.get(el);
    if (!state || state.loading || !state.more) return Promise.resolve();
    state.loading = true;
    r.moreButtons(el).forEach(function (b) { b.setAttribute("disabled", ""); });
    return Promise.resolve()
      .then(function () {
        return getJson(urlOf(state.req, state.offset), state.req.collection);
      })
      .then(function (body) {
        if (moreState.get(el) !== state) return;
        if (!body || !Array.isArray(body.items)) throw new Error("unexpected response for " + state.req.collection);
        body.items.forEach(r.trust);
        var ul = r.itemsContainer(el);
        if (ul) r.appendItems(el, ul, body.items);
        state.offset += body.items.length;
        // An empty page ends the list, whatever the answer says.
        state.more = body.items.length > 0 && r.hasMore(body);
      })
      .catch(warn)
      .then(function () {
        state.loading = false;
        r.moreButtons(el).forEach(function (b) { b.removeAttribute("disabled"); });
        renderMoreButton(el);
      });
  }

  // A list the server rendered: pick up "load more" where the server stopped.
  function hydrate(el) {
    if (el.getAttribute("data-pager") !== "more" || moreState.has(el)) return;
    var offset = parseInt(el.getAttribute("data-femtocms-offset"), 10);
    if (isNaN(offset)) return;
    var more = el.getAttribute("data-femtocms-more") === "1";
    var req = r.listRequest(el);
    // empty: a nested list whose recorded filter is unreadable; asking without it would widen the list.
    if (!req || req.empty) return;
    moreState.set(el, { req: req, offset: offset, more: more, loading: false });
    renderMoreButton(el);
  }

  // ---- entries -----------------------------------------------------------------------------

  function entryKey(el) {
    return el.getAttribute("data-slug") || new URLSearchParams(window.location.search).get("slug") || "";
  }

  // The page's own title, taken before the first change, so re-renders replace the entry part instead of stacking it.
  var baseTitle = null;

  function setDocumentTitle(el, item) {
    if (!el.hasAttribute("data-document-title")) return;
    if (baseTitle === null) baseTitle = document.title;
    document.title = r.documentTitle(baseTitle, item);
  }

  // The element is left as it was (any loading text stays).
  function renderError(el, token, err) {
    warn(err);
    if (latest.get(el) !== token) return;
    setDocumentTitle(el, null);
  }

  // ---- driver ------------------------------------------------------------------------------

  var latest = new WeakMap();

  // scope: the entry a nested list sits in (its values fill the filter's {placeholders}).
  function renderElement(el, scope) {
    var token = {};
    latest.set(el, token);
    var req = r.listRequest(el, scope); // reads the template before rendering replaces the children
    if (!req) return Promise.resolve();
    moreState.delete(el);
    if (req.empty) {
      r.renderEmpty(el);
      return Promise.resolve();
    }
    return Promise.resolve()
      .then(function () { return getJson(urlOf(req), req.collection); })
      .then(function (body) {
        if (!body || !Array.isArray(body.items)) throw new Error("unexpected response for " + req.collection);
        // A newer render of the same element supersedes this one.
        if (latest.get(el) !== token) return;
        body.items.forEach(r.trust);
        if (body.items.length) r.renderList(el, body.items);
        else r.renderEmpty(el);
        if (req.pager === "more" && body.items.length) {
          moreState.set(el, { req: req, offset: body.items.length, more: r.hasMore(body), loading: false });
          renderMoreButton(el);
        }
      })
      .catch(function (err) { renderError(el, token, err); });
  }

  function renderEntryElement(el) {
    var token = {};
    latest.set(el, token);
    var key = entryKey(el);
    var req = r.entryRequest(el, key);
    if (!req) return Promise.resolve();
    return Promise.resolve()
      .then(function () { return getJson(urlOf(req), key ? req.collection + "/" + key : req.collection, true); })
      .then(function (body) {
        // A single collection (shop info in a header) takes no key from the page: when the page's ?slug= finds nothing,
        // ask again without it. A single collection answers with its entry; a list collection with { items }.
        if (body !== null || !key || el.getAttribute("data-slug")) return body;
        return getJson(urlOf(r.entryRequest(el, "")), req.collection, true).then(function (single) {
          if (single && typeof single === "object" && single.data) {
            key = "";
            return single;
          }
          return null;
        }, function () {
          return null; // the retry failing leaves the page's answer: not found
        });
      })
      .then(function (body) {
        if (latest.get(el) !== token) return;
        if (body === null || (!key && body && Array.isArray(body.items))) {
          setDocumentTitle(el, null);
          return r.renderEmpty(el);
        }
        if (!body || typeof body !== "object" || !body.data) throw new Error("unexpected response for " + req.collection + (key ? "/" + key : ""));
        r.renderEntry(el, r.trust(body));
        setDocumentTitle(el, body);
        // Opened by a former slug (?slug=, not data-slug): show the current one in the address bar.
        if (key && !el.getAttribute("data-slug") && key !== body.id && key !== body.slug) {
          var url = new URL(window.location.href);
          url.searchParams.set("slug", body.slug || body.id);
          history.replaceState(history.state, "", url.href);
        }
        var nested = el.querySelectorAll("[data-femtocms]");
        var jobs = [];
        for (var i = 0; i < nested.length; i++) jobs.push(renderElement(nested[i], body));
        return Promise.all(jobs);
      })
      .catch(function (err) { renderError(el, token, err); });
  }

  function refresh() {
    var lists = document.querySelectorAll("[data-femtocms]");
    var entries = document.querySelectorAll("[data-femtocms-entry]");
    if (!lists.length && !entries.length) return Promise.resolve();
    if (!base) {
      warn("cannot determine the femtocms origin; set window.FEMTOCMS_BASE or load this file via <script src>");
      return Promise.resolve();
    }
    ensureStyle(document);
    var jobs = [];
    for (var i = 0; i < lists.length; i++) {
      // A list inside an entry is rendered by its entry, with the entry's values.
      if (lists[i].hasAttribute(RENDERED_ATTR)) hydrate(lists[i]);
      else if (!lists[i].closest("[data-femtocms-entry]")) jobs.push(renderElement(lists[i], null));
    }
    for (var j = 0; j < entries.length; j++) {
      if (!entries[j].hasAttribute(RENDERED_ATTR)) jobs.push(renderEntryElement(entries[j]));
    }
    return Promise.all(jobs).then(function () {});
  }

  window.femtocms = { refresh: refresh, more: more };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { refresh(); });
  else refresh();
})();
