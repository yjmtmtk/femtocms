/* The femtocms embed renderer: fills [data-femtocms] lists and [data-femtocms-entry] entries from API responses.
   Shared by embed.js (the browser) and the server (the Worker and femtocms/render). No globals: the caller passes
   the document. Values go in as text; the only markup inserted is item.html[field] (Markdown the CMS rendered with
   raw HTML escaped and unsafe URLs removed), and only for entries exactly as the API returned them. */

var DATE_FIELDS = { publishedAt: 1, unpublishAt: 1, createdAt: 1, updatedAt: 1 };
var BUILTIN = { id: 1, slug: 1, status: 1, publishedAt: 1, unpublishAt: 1, createdAt: 1, updatedAt: 1 };
var NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
var ENTRY_ID_RE = /^e_[0-9a-z]{12}$/;
var PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9_.]*)\}/g;
var SORT_RE = /^-?[A-Za-z][A-Za-z0-9_]*(,-?[A-Za-z][A-Za-z0-9_]*)*$/;
var DATE_TOKEN_RE = /yyyy|MM?|dd?|HH?|mm|E/g;
// Gregorian calendar and Latin digits whatever the locale says, so yyyy is always 2026; only the weekday is in the locale.
// hour12: false rather than hourCycle, which older engines ignore (they may say 24 for midnight; that is read as 0).
var DATE_PARTS = { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short", hour12: false, calendar: "gregory", numberingSystem: "latn" };
// What toLocaleDateString asks for, so the default text is unchanged.
var DATE_DEFAULT = { year: "numeric", month: "numeric", day: "numeric" };
var DEFAULT_SORT = "-publishedAt";
var STYLE_ID = "fcms-style";
/** Marks an element the server filled; embed.js leaves it alone (except for wiring "load more"). */
export var RENDERED_ATTR = "data-femtocms-rendered";
export var CSS = [
  ":where(.fcms-list){list-style:none;margin:0;padding:0}",
  ":where(.fcms-item){margin:0;padding:.5em 0}",
  ":where(.fcms-item,.fcms-link){display:flex;flex-wrap:wrap;align-items:baseline;gap:.25em 1em}",
  ":where(.fcms-link){color:inherit;text-decoration:none}",
  ":where(.fcms-link:hover .fcms-title){text-decoration:underline}",
  ":where(.fcms-date){opacity:.7;font-size:.9em}",
  ":where(.fcms-image){display:block;max-width:100%;height:auto}",
  ":where(.fcms-file-size){opacity:.7;font-size:.9em}",
  ":where(.fcms-entry) :where(.fcms-title){margin:0 0 .25em}",
  ":where(.fcms-body img){max-width:100%;height:auto}",
  ":where(.fcms-more){margin-top:1em;font:inherit;cursor:pointer}",
  ":where(ul.fcms-items){list-style:none;margin:0;padding:0}",
].join("\n");

/** Bytes for people (the CLI prints them the same way): binary units, one decimal from KB up, the unit chosen from the rounded value. */
export function sizeLabel(n) {
  if (n < 1024) return n + " B";
  var units = ["KB", "MB", "GB"];
  var v = n / 1024;
  var i = 0;
  while (Number(v.toFixed(1)) >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return v.toFixed(1) + " " + units[i];
}

/** Adds the built-in CSS to the document once. */
export function ensureStyle(document) {
  if (document.getElementById(STYLE_ID)) return;
  var style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  (document.head || document.documentElement).appendChild(style);
}

/**
 * Whether an entry request's answer shows an entry: null is a missing entry, and a list collection asked without a key
 * answers { items } (nothing to show).
 */
export function entryFound(body, key) {
  return !(body === null || (!key && body && Array.isArray(body.items)));
}

/** Whether an answer is an entry (an object with data). */
export function isEntryBody(body) {
  return !!(body && typeof body === "object" && body.data);
}

/**
 * env: { document, warn?(err), timeZone? } — timeZone is the default for dates when neither the element nor <html> has
 * data-time-zone (undefined: the runtime's own zone; the server passes "UTC").
 */
export function createRenderer(env) {
  var document = env.document;
  var warn = env.warn || function () {};
  var defaultTimeZone = env.timeZone;
  var templates = new WeakMap();
  // Date formatters by kind, locale and zone: making one costs far more than using it, and a list has many dates.
  var formatters = new Map();
  var warnedZones = new Set();
  // Number formatters by format and locale (null for a format Intl cannot make), and the formats already reported.
  var numberFormatters = new Map();
  var warnedNumbers = new Set();
  // Entries exactly as the API returned them: list items, the entry, and the referenced entries the server lists in
  // their `expanded` (outside data, so stored values cannot fake it). Only their html is markup: an object of the same
  // shape anywhere else inside data (a json or list value) stays text.
  var trusted = new WeakSet();

  // ---- basics ------------------------------------------------------------------------------

  function clampLimit(raw) {
    var n = parseInt(raw, 10);
    if (isNaN(n)) return 5;
    return Math.min(100, Math.max(1, n));
  }

  function sortOf(el) {
    var raw = (el.getAttribute("data-sort") || "").replace(/\s+/g, "");
    if (!raw) return DEFAULT_SORT;
    if (SORT_RE.test(raw)) return raw;
    warn("ignored data-sort: " + raw);
    return DEFAULT_SORT;
  }

  function localeOf(el) {
    return el.getAttribute("data-locale") || document.documentElement.getAttribute("lang") || "";
  }

  function timeZoneOf(el) {
    return el.getAttribute("data-time-zone") || document.documentElement.getAttribute("data-time-zone") || defaultTimeZone;
  }

  function isJapanese(el) {
    return /^ja/i.test(localeOf(el));
  }

  function newFormatter(locale, timeZone, options) {
    try {
      return new Intl.DateTimeFormat(locale || undefined, timeZone ? Object.assign({ timeZone: timeZone }, options) : options);
    } catch (e) {
      return null;
    }
  }

  // Tries (locale, zone), (runtime locale, zone), (locale), (runtime locale): a bad locale does not drop a good zone,
  // and only a zone that fails on its own is reported, once per renderer. null when Intl cannot make any.
  function formatterFor(options, locale, timeZone) {
    var key = (options === DATE_PARTS ? "p" : "d") + "|" + locale + "|" + (timeZone || "");
    if (formatters.has(key)) return formatters.get(key);
    var f = newFormatter(locale, timeZone, options) || newFormatter("", timeZone, options);
    if (!f && timeZone) {
      if (!warnedZones.has(timeZone)) warn("ignored data-time-zone: " + timeZone);
      warnedZones.add(timeZone);
      f = newFormatter(locale, "", options) || newFormatter("", "", options);
    }
    formatters.set(key, f);
    return f;
  }

  function formatDate(d, locale, timeZone) {
    var f = formatterFor(DATE_DEFAULT, locale, timeZone);
    return f ? f.format(d) : d.toLocaleDateString();
  }

  // data-date-format="yyyy.MM.dd (E) HH:mm": the tokens are replaced in one pass, every other character is kept.
  // Anything missing (no formatToParts, a part the engine did not give) falls back to the default date text.
  function formatPattern(d, format, locale, timeZone) {
    var p = {};
    try {
      formatterFor(DATE_PARTS, locale, timeZone).formatToParts(d).forEach(function (part) {
        p[part.type] = part.value;
      });
    } catch (e) {
      return formatDate(d, locale, timeZone);
    }
    var month = parseInt(p.month, 10);
    var day = parseInt(p.day, 10);
    var hour = parseInt(p.hour, 10) % 24;
    var minute = parseInt(p.minute, 10);
    if (!p.year || !p.weekday || isNaN(month + day + hour + minute)) return formatDate(d, locale, timeZone);
    function pad(n) {
      return (n < 10 ? "0" : "") + n;
    }
    var values = { yyyy: p.year, MM: pad(month), M: month, dd: pad(day), d: day, HH: pad(hour), H: hour, mm: pad(minute), E: p.weekday };
    return format.replace(DATE_TOKEN_RE, function (t) {
      return String(values[t]);
    });
  }

  function newNumberFormatter(locale, options) {
    try {
      return new Intl.NumberFormat(locale || undefined, options);
    } catch (e) {
      return null;
    }
  }

  // data-number-format="number" or "currency:JPY". A bad locale falls back to the runtime's, as for dates; a format
  // that fails on its own is reported once per renderer and the number stays as it is.
  function formatNumber(n, format, locale) {
    var key = format + "|" + locale;
    if (!numberFormatters.has(key)) {
      var m = /^currency:(.+)$/.exec(format);
      var options = format === "number" ? {} : m ? { style: "currency", currency: m[1] } : null;
      var f = options && (newNumberFormatter(locale, options) || newNumberFormatter("", options));
      if (!f && !warnedNumbers.has(format)) {
        warnedNumbers.add(format);
        warn("ignored data-number-format: " + format);
      }
      numberFormatters.set(key, f || null);
    }
    var nf = numberFormatters.get(key);
    return nf ? nf.format(n) : String(n);
  }

  function isMedia(v) {
    return !!v && typeof v === "object" && typeof v.url === "string" && /^https?:\/\//i.test(v.url);
  }

  function isImage(v) {
    return typeof v.mimeType === "string" && v.mimeType.indexOf("image/") === 0;
  }

  function own(o, k) {
    return o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
  }

  function isEntry(v) {
    return !!v && typeof v === "object" && !Array.isArray(v) && !!v.data && typeof v.data === "object";
  }

  function remove(node) {
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }

  function className(name) {
    return name.replace(/[^a-zA-Z0-9_-]/g, "");
  }

  // Only relative URLs (// another host included) and http(s) are linkable. The string checked is the string returned:
  // control characters are removed everywhere (browsers drop tab, CR and LF inside a URL), then whitespace (Unicode spaces
  // such as NBSP and BOM too) and C1 controls at either end, and only then is the scheme read.
  function safeHref(href) {
    var url = href.replace(/[\u0000-\u001F\u007F]/g, "").replace(/^[\s\u0080-\u009F]+|[\s\u0080-\u009F]+$/g, "");
    if (!url) return "";
    if (/^[a-zA-Z][a-zA-Z0-9+.\-]*:/.test(url) && !/^https?:/i.test(url)) return "";
    return url;
  }

  // "news.html?slug={slug}&c={category}" — values are URL-encoded; {slug} falls back to the id. A template that is one
  // placeholder ("{url}") takes the value as the URL itself, unencoded; safeHref still drops javascript: and the like.
  var WHOLE_PLACEHOLDER_RE = /^\s*\{([A-Za-z][A-Za-z0-9_.]*)\}\s*$/;
  function hrefFrom(template, scope) {
    function value(name) {
      var v = lookup(scope, name).value;
      if (name === "slug" && !present(v)) v = lookup(scope, "id").value;
      return textOf(v);
    }
    var whole = WHOLE_PLACEHOLDER_RE.exec(template);
    if (whole) return safeHref(value(whole[1]));
    return safeHref(template.replace(PLACEHOLDER_RE, function (_, name) {
      return encodeURIComponent(value(name));
    }));
  }

  // ---- requests ----------------------------------------------------------------------------

  // data-filter="category=menu&price[gte]=1000" → [["filter[category]", "menu"], ["filter[price][gte]", "1000"]]. Values are
  // raw: a nested list's {placeholders} are filled in afterwards, so an entry value cannot add or split parts.
  function filterParts(raw) {
    var parts = [];
    (raw || "").split("&").forEach(function (part) {
      var eq = part.indexOf("=");
      if (eq < 1) return;
      var m = /^([A-Za-z][A-Za-z0-9_]*)(?:\[([a-z]+)\])?$/.exec(part.slice(0, eq).trim());
      if (!m) return warn("ignored data-filter part: " + part);
      parts.push(["filter[" + m[1] + "]" + (m[2] ? "[" + m[2] + "]" : ""), part.slice(eq + 1).trim()]);
    });
    return parts;
  }

  // A value a filter can carry: text, a number, or a list of them joined with "," (for in); anything else is none.
  function filterValue(v) {
    if (typeof v === "string") return v || undefined;
    if (typeof v === "number" && isFinite(v)) return String(v);
    if (Array.isArray(v) && v.length && v.every(function (x) { return typeof x === "string" || (typeof x === "number" && isFinite(x)); })) {
      return v.map(String).join(",");
    }
    return undefined;
  }

  // The filter the server resolved for a nested list with "load more" (data-femtocms-filter), so the browser asks the
  // next page with the entry's values; null when absent or unreadable.
  function recordedFilter(el) {
    var raw = el.getAttribute("data-femtocms-filter");
    if (!raw) return null;
    try {
      var pairs = JSON.parse(raw);
      return Array.isArray(pairs) ? { filter: pairs, empty: false } : null;
    } catch (e) {
      return null;
    }
  }

  var warnedOutside = new WeakSet();

  /** The filter of a list, its {placeholders} filled from `scope` (the entry around it); empty: nothing may be asked. */
  function resolveFilter(el, scope) {
    var empty = false;
    var filter = filterParts(el.getAttribute("data-filter")).map(function (p) {
      if (p[1].search(PLACEHOLDER_RE) < 0) return p;
      if (!scope) {
        empty = true;
        return p;
      }
      return [p[0], p[1].replace(PLACEHOLDER_RE, function (_, name) {
        var v = filterValue(lookup(scope, name).value);
        if (v === undefined) empty = true;
        return v || "";
      })];
    });
    if (empty && !scope && !warnedOutside.has(el)) {
      warnedOutside.add(el);
      warn("filter placeholders need an entry embed around the list");
    }
    return { filter: filter, empty: empty };
  }

  function applyExpand(params, expand) {
    if (expand && expand.length) params.set("expand", expand.join(","));
  }

  /**
   * What a list element needs: { kind: "list", collection, limit, sort, filter, fields, expand, pager, empty }, or null.
   * filter is [parameter, value] pairs; fields the top-level names the item markup reads (sorted, built-ins included).
   * scope: the entry a nested list sits in, which fills the filter's {placeholders}; empty is true when a placeholder has
   * no value (or no entry), and the list then shows its empty state without asking.
   */
  function listRequest(el, scope) {
    var collection = el.getAttribute("data-femtocms");
    if (!collection) return null;
    var f = recordedFilter(el) || resolveFilter(el, scope || null);
    var tpl = itemTemplate(el);
    var reads = tpl ? templateReads(tpl) : builtInListReads(el);
    return {
      kind: "list", collection: collection, limit: clampLimit(el.getAttribute("data-limit")), sort: sortOf(el),
      filter: f.filter, fields: reads.fields, expand: reads.expand,
      pager: el.getAttribute("data-pager") || "", empty: f.empty,
    };
  }

  /**
   * What an entry element needs: { kind: "entry", collection, key, expand } (key "" asks a single collection), or null.
   * An entry asks for every field: besides its markup, the page title and the server's head tags read it.
   */
  function entryRequest(el, key) {
    var collection = el.getAttribute("data-femtocms-entry");
    if (!collection) return null;
    return { kind: "entry", collection: collection, key: key || "", expand: templateReads(itemTemplate(el)).expand };
  }

  /**
   * The query string of a request, in the order the API documents (offset: a number, or left out). A list asks only for
   * the fields its markup reads (an empty fields= when it reads none: the server then sends the built-ins only). html=1
   * comes last: a Markdown field then arrives as HTML in html.<field> only, which is what the page shows. A keyed entry
   * carries the page's preview token (if any) first, so a draft shows on the real page design.
   */
  function requestSearch(req, offset, preview) {
    var params = new URLSearchParams();
    if (req.kind === "list") {
      params.set("limit", String(req.limit));
      params.set("sort", req.sort);
      if (typeof offset === "number") params.set("offset", String(offset));
      req.filter.forEach(function (p) { params.set(p[0], p[1]); });
      if (req.fields) params.set("fields", req.fields.join(","));
    } else if (!req.key) {
      // No key: a "single" collection answers with its entry; a list collection answers with { items } (= nothing to show).
      params.set("limit", "1");
    }
    applyExpand(params, req.expand);
    params.set("html", "1");
    if (!preview || req.kind !== "entry" || !req.key) return params;
    var withPreview = new URLSearchParams();
    withPreview.set("preview", preview);
    params.forEach(function (v, k) { withPreview.set(k, v); });
    return withPreview;
  }

  /** The API path of a request, without the query: "/api/news" or "/api/news/<key>". */
  function requestPath(req) {
    var path = "/api/" + encodeURIComponent(req.collection);
    return req.kind === "entry" && req.key ? path + "/" + encodeURIComponent(req.key) : path;
  }

  /** One string per request, e.g. "/api/news?limit=5&sort=-publishedAt&html=1" (the shared fixtures key their data by it). */
  function requestKey(req) {
    var q = requestSearch(req).toString();
    return requestPath(req) + (q ? "?" + q : "");
  }

  // ---- templates ---------------------------------------------------------------------------

  function trust(o) {
    if (!isEntry(o)) return o;
    trusted.add(o);
    (Array.isArray(o.expanded) ? o.expanded : []).forEach(function (name) {
      var v = typeof name === "string" ? own(o.data, name) : undefined;
      (Array.isArray(v) ? v : [v]).forEach(function (x) { if (isEntry(x)) trusted.add(x); });
    });
    return o;
  }

  // The element's own <template> child that is the entry template; remembered, because rendering replaces the element's children.
  function itemTemplate(el) {
    if (templates.has(el)) return templates.get(el);
    var found = null;
    for (var c = el.firstElementChild; c && !found; c = c.nextElementSibling) {
      if (c.tagName !== "TEMPLATE" || c.hasAttribute("data-each")) continue;
      found = c;
    }
    if (found) templates.set(el, found);
    return found;
  }

  // "title", "author.name", or "." (the scope itself, inside data-each). An entry exposes its built-ins and its data fields.
  // A Markdown field asked with html=1 is absent from a trusted entry's data and present in its html: the result then has
  // html and no value (filters and hrefs read values only, so they never see it).
  function lookup(scope, path) {
    if (path === ".") return { value: scope };
    var parts = path.split(".");
    var v = scope;
    var parent = null;
    for (var i = 0; i < parts.length; i++) {
      if (!NAME_RE.test(parts[i])) return {};
      if (i > 0 && typeof v === "string" && ENTRY_ID_RE.test(v)) {
        warn("\"" + path + "\": the reference was not expanded (only top-level reference fields can be)");
        return {};
      }
      parent = v;
      v = isEntry(v) ? (BUILTIN[parts[i]] === 1 ? own(v, parts[i]) : own(v.data, parts[i])) : Array.isArray(v) ? undefined : own(v, parts[i]);
      if (v === undefined && i === parts.length - 1 && isEntry(parent) && trusted.has(parent) && BUILTIN[parts[i]] !== 1) {
        var only = own(parent.html, parts[i]);
        if (typeof only === "string") return { parent: parent, html: only };
      }
      if (v === undefined || v === null) return {};
    }
    var html = isEntry(parent) && trusted.has(parent) ? own(parent.html, parts[parts.length - 1]) : undefined;
    return { value: v, parent: parent, html: typeof html === "string" ? html : undefined };
  }

  function textOf(v) {
    if (typeof v === "string") return v;
    if (typeof v === "number" && isFinite(v)) return String(v);
    if (Array.isArray(v)) {
      var parts = v.filter(function (x) { return typeof x === "string" || (typeof x === "number" && isFinite(x)); });
      return parts.length === v.length ? parts.map(String).join(", ") : "";
    }
    return "";
  }

  function present(v) {
    return !(v === undefined || v === null || v === false || v === "" || (Array.isArray(v) && v.length === 0));
  }

  function bindField(node, scope, env) {
    var r = lookup(scope, node.getAttribute("data-field"));
    var v = r.value;
    var tag = node.tagName;
    if (tag === "IMG") {
      if (!isMedia(v) || !isImage(v)) return remove(node);
      node.setAttribute("src", v.url);
      if (!node.hasAttribute("alt")) node.setAttribute("alt", typeof v.alt === "string" ? v.alt : "");
      if (typeof v.width === "number" && !node.hasAttribute("width")) node.setAttribute("width", String(v.width));
      if (typeof v.height === "number" && !node.hasAttribute("height")) node.setAttribute("height", String(v.height));
      if (!node.hasAttribute("loading")) node.setAttribute("loading", "lazy");
      return;
    }
    if (tag === "AUDIO" || tag === "VIDEO" || tag === "SOURCE") {
      // An empty player is a broken element, so it goes like an <img> without a value.
      if (!isMedia(v)) return remove(node);
      node.setAttribute("src", v.url);
      return;
    }
    if (tag === "A" && isMedia(v)) {
      node.setAttribute("href", v.url);
      // No elements inside and no text but whitespace: the filename names the link.
      if (!node.firstElementChild && !node.textContent.trim() && typeof v.filename === "string") node.textContent = v.filename;
      return;
    }
    if (r.html !== undefined) {
      node.innerHTML = r.html;
      return;
    }
    if (typeof v === "number" && isMedia(r.parent) && /\.size$/.test(node.getAttribute("data-field"))) {
      node.textContent = sizeLabel(v);
      return;
    }
    if (node.tagName === "TIME" && typeof v === "string") {
      var d = new Date(v);
      if (!isNaN(d.getTime())) {
        node.setAttribute("datetime", v);
        var format = node.getAttribute("data-date-format") || env.dateFormat;
        node.textContent = format ? formatPattern(d, format, env.locale, env.timeZone) : formatDate(d, env.locale, env.timeZone);
        return;
      }
    }
    var numberFormat = node.getAttribute("data-number-format") || env.numberFormat;
    if (typeof v === "number" && isFinite(v) && numberFormat) {
      node.textContent = formatNumber(v, numberFormat, env.locale);
      return;
    }
    node.textContent = textOf(v);
  }

  // data-class="category soldOut": category-menu for a value, soldOut for true.
  function bindClass(node, scope) {
    node.getAttribute("data-class").split(/\s+/).filter(Boolean).forEach(function (name) {
      var v = lookup(scope, name).value;
      var prefix = className(name.replace(/\./g, "-"));
      if (!prefix) return;
      if (v === true) return node.classList.add(prefix);
      (Array.isArray(v) ? v : [v]).forEach(function (x) {
        var s = typeof x === "string" || typeof x === "number" ? className(String(x)) : "";
        if (s) node.classList.add(prefix + "-" + s);
      });
    });
  }

  // env: { locale, timeZone, dateFormat, numberFormat }
  function fill(root, scope, env) {
    // Both lists are taken before data-each inserts its copies, which were already filled with their own scope.
    var nodes = root.querySelectorAll("[data-field],[data-if],[data-class],[data-href]");
    var eaches = root.querySelectorAll("template[data-each]");
    for (var i = 0; i < eaches.length; i++) {
      var tpl = eaches[i];
      var list = lookup(scope, tpl.getAttribute("data-each")).value;
      if (Array.isArray(list)) {
        list.forEach(function (item) {
          tpl.parentNode.insertBefore(stamp(tpl, item, env), tpl);
        });
      }
      remove(tpl);
    }
    for (var j = 0; j < nodes.length; j++) {
      var node = nodes[j];
      if (node.tagName === "TEMPLATE") continue;
      if (node.hasAttribute("data-if")) {
        var cond = node.getAttribute("data-if");
        var negate = cond.charAt(0) === "!";
        var found = lookup(scope, negate ? cond.slice(1) : cond);
        if ((present(found.value) || present(found.html)) === negate) {
          remove(node);
          continue;
        }
      }
      if (node.hasAttribute("data-field")) bindField(node, scope, env);
      if (node.hasAttribute("data-class")) bindClass(node, scope);
      if (node.hasAttribute("data-href")) {
        var href = hrefFrom(node.getAttribute("data-href"), scope);
        if (href) node.setAttribute("href", href);
      }
    }
  }

  function stamp(tpl, scope, env) {
    var copy = tpl.content.cloneNode(true);
    fill(copy, scope, env);
    return copy;
  }

  function childWithClass(el, cls) {
    for (var c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (c.classList.contains(cls)) return c;
    }
    return null;
  }

  // What a piece of markup reads, collected path by path (shared by templates and built-in lists so they cannot drift):
  //   fields: the top-level name of every path ("author.name" → author), sorted, built-ins included.
  //   expand: the reference fields it reads through ("author.name", or a whole data-each="related"), in the order added.
  function readsCollector() {
    var fields = [];
    var expand = [];
    return {
      add: function (path, whole) {
        var dot = path.indexOf(".");
        var head = dot > 0 ? path.slice(0, dot) : path;
        if (!NAME_RE.test(head)) return;
        if (fields.indexOf(head) < 0) fields.push(head);
        if ((dot > 0 || whole) && expand.indexOf(head) < 0) expand.push(head);
      },
      placeholders: function (text) {
        var self = this;
        (text || "").replace(PLACEHOLDER_RE, function (_, p) { self.add(p); return ""; });
      },
      result: function () { return { fields: fields.slice().sort(), expand: expand.slice() }; },
    };
  }

  // What a template's own content reads, from exactly the attributes fill() binds (data-field, data-if, data-class,
  // {placeholders} in data-href and in a nested list's data-filter, data-each); hidden elements count. Not the content of
  // a <template data-each> (filled with the item as its scope) or of a nested list's own template (that list's).
  function templateReads(tpl) {
    var reads = readsCollector();
    if (!tpl) return reads.result();
    function each(sel, fn) {
      var found = tpl.content.querySelectorAll(sel);
      for (var i = 0; i < found.length; i++) fn(found[i]);
    }
    each("[data-field]", function (n) { reads.add(n.getAttribute("data-field")); });
    each("[data-if]", function (n) { reads.add(n.getAttribute("data-if").replace(/^!/, "")); });
    each("[data-class]", function (n) { n.getAttribute("data-class").split(/\s+/).forEach(function (s) { reads.add(s); }); });
    // data-filter: a nested list's {author.slug} needs the entry's author expanded, as data-href does.
    each("[data-href],[data-filter]", function (n) {
      reads.placeholders(n.getAttribute("data-href"));
      reads.placeholders(n.getAttribute("data-filter"));
    });
    each("template[data-each]", function (n) { reads.add(n.getAttribute("data-each"), true); });
    return reads.result();
  }

  // What the built-in rows of a list read: data-fields (default publishedAt,title; plain names only, as the rows show
  // nothing for a dotted one) and the {placeholders} of its data-href, which expand a reference like a template's do.
  function builtInListReads(el) {
    var reads = readsCollector();
    fieldList(el, ["publishedAt", "title"]).forEach(function (name) { if (NAME_RE.test(name)) reads.add(name); });
    reads.placeholders(el.getAttribute("data-href"));
    return reads.result();
  }

  // ---- built-in markup ---------------------------------------------------------------------
  // The markup used without a <template> is a default template built for one entry; stamp() fills it like any other template.

  // The element a built-in field becomes for this entry, or null when it shows nothing. It is filled by its data-field.
  function defaultNode(name, item, kind, inLink) {
    if (!NAME_RE.test(name)) return null;
    var r = lookup(item, name);
    var v = r.value;
    var node = null;
    if (DATE_FIELDS[name] === 1) {
      if (typeof v !== "string" || isNaN(new Date(v).getTime())) return null;
      node = document.createElement("time");
      node.className = "fcms-date";
    } else if (r.html !== undefined) {
      node = document.createElement("div");
      node.className = "fcms-body fcms-field-" + className(name);
    } else if (typeof v === "string" || typeof v === "number") {
      if (!String(v)) return null;
      var heading = kind === "entry" && name === "title";
      node = document.createElement(heading ? "h1" : "span");
      node.className = name === "title" ? "fcms-title" : "fcms-field fcms-field-" + className(name);
    } else if (isMedia(v) && isImage(v)) {
      node = document.createElement("img");
      node.className = "fcms-image";
    } else if (isMedia(v)) {
      // The link is filled like a template: href and the two spans come from the data-field attributes. Inside a linked
      // row it is a span with no href of its own (an <a> in an <a> is reparsed by browsers); its spans still fill.
      node = document.createElement(inLink ? "span" : "a");
      node.className = "fcms-file";
      [["name", "filename"], ["size", "size"]].forEach(function (p, i) {
        var span = document.createElement("span");
        span.className = "fcms-file-" + p[0];
        span.setAttribute("data-field", name + "." + p[1]);
        if (i) node.appendChild(document.createTextNode(" "));
        node.appendChild(span);
      });
    } else {
      return null;
    }
    // The span of a file in a linked row has no data-field: binding a media value would clear the spans inside.
    if (node.className !== "fcms-file" || node.tagName === "A") node.setAttribute("data-field", name);
    return node;
  }

  // kind: "list" (one <li> of a list) or "entry" (the <article> of a detail view).
  function defaultTemplate(el, item, kind) {
    var tpl = document.createElement("template");
    var root;
    var parent;
    var fields;
    if (kind === "list") {
      root = parent = document.createElement("li");
      root.className = "fcms-item";
      var href = el.getAttribute("data-href") || "";
      if (href && hrefFrom(href, item)) {
        parent = document.createElement("a");
        parent.className = "fcms-link";
        parent.setAttribute("data-href", href);
        root.appendChild(parent);
      }
      fields = fieldList(el, ["publishedAt", "title"]);
    } else {
      root = parent = document.createElement("article");
      root.className = "fcms-entry";
      var html = item.html && typeof item.html === "object" ? item.html : {};
      var data = item.data && typeof item.data === "object" ? item.data : {};
      var media = Object.keys(data).filter(function (k) { return k !== "title" && isMedia(data[k]); });
      var isImg = function (k) { return isImage(data[k]); };
      // Images first, the Markdown after them, and files (non-images) last.
      fields = fieldList(el, ["title", "publishedAt"].concat(media.filter(isImg), Object.keys(html), media.filter(function (k) { return !isImg(k); })));
    }
    fields.forEach(function (name) {
      var node = defaultNode(name, item, kind, parent.tagName === "A");
      if (!node) return;
      // A Markdown body may hold links, and an <a> inside the row's <a> is reparsed by browsers into broken rows: it
      // goes after the link, inside the <li>.
      if (parent !== root && node.className.indexOf("fcms-body") === 0) root.appendChild(node);
      else parent.appendChild(node);
    });
    tpl.content.appendChild(root);
    return tpl;
  }

  function fieldList(el, fallback) {
    var raw = el.getAttribute("data-fields");
    var list = raw ? raw.split(",") : fallback;
    return list.map(function (s) { return s.trim(); }).filter(Boolean);
  }

  // The element's own format, else <html>'s; an empty value counts as not set.
  function formatOf(el, name) {
    return el.getAttribute(name) || document.documentElement.getAttribute(name) || "";
  }

  function envOf(el) {
    return { locale: localeOf(el), timeZone: timeZoneOf(el), dateFormat: formatOf(el, "data-date-format"), numberFormat: formatOf(el, "data-number-format") };
  }

  // ---- lists -------------------------------------------------------------------------------

  function appendItems(el, ul, items) {
    var tpl = itemTemplate(el);
    var env = envOf(el);
    items.forEach(function (item) {
      ul.appendChild(stamp(tpl || defaultTemplate(el, item, "list"), item, env));
    });
  }

  // Template copies go into ul.fcms-items when the template is an <li>, else div.fcms-items; built-in rows into ul.fcms-list.
  // keepTemplate: put the item <template> back as the last child (inert), so a later "load more" can stamp it.
  function renderList(el, items, opts) {
    var tpl = itemTemplate(el);
    var first = tpl && tpl.content.firstElementChild;
    var ul = document.createElement(!tpl || (first && first.tagName === "LI") ? "ul" : "div");
    ul.className = tpl ? "fcms-items" : "fcms-list";
    appendItems(el, ul, items);
    el.textContent = "";
    el.appendChild(ul);
    if (tpl && opts && opts.keepTemplate) el.appendChild(tpl);
  }

  function itemsContainer(el) {
    return childWithClass(el, "fcms-items") || childWithClass(el, "fcms-list");
  }

  /** Whether a list has a next page: the answer's hasMore. */
  function hasMore(body) {
    return body.hasMore === true;
  }

  /** Adds (show) or removes the "load more" button; the button carries no listener (embed.js listens on the element). */
  function moreButton(el, show) {
    var old = el.querySelector("button.fcms-more");
    if (!show) return remove(old);
    if (old) return;
    var btn = document.createElement("button");
    btn.className = "fcms-more";
    btn.setAttribute("type", "button");
    btn.textContent = el.getAttribute("data-more-label") || (isJapanese(el) ? "もっと見る" : "Load more");
    var tpl = itemTemplate(el);
    if (tpl && tpl.parentNode === el) el.insertBefore(btn, tpl);
    else el.appendChild(btn);
  }

  function moreButtons(el) {
    return Array.prototype.slice.call(el.querySelectorAll("button.fcms-more"));
  }

  // ---- entries -----------------------------------------------------------------------------

  /** "<entry title> | <page title>", the page title alone when there is no entry title. */
  function documentTitle(baseTitle, item) {
    var docTitle = item && item.data ? item.data.title : undefined;
    if (typeof docTitle === "string" && docTitle) return baseTitle ? docTitle + " | " + baseTitle : docTitle;
    return baseTitle;
  }

  // Detail view. The only HTML inserted as markup is item.html[field].
  function renderEntry(el, item) {
    var tpl = itemTemplate(el);
    var copy = stamp(tpl || defaultTemplate(el, item, "entry"), item, envOf(el));
    el.textContent = "";
    el.appendChild(copy);
  }

  // data-empty="text" is shown when there is nothing to show.
  function renderEmpty(el) {
    el.textContent = "";
    var message = el.getAttribute("data-empty");
    if (!message) return;
    var p = document.createElement("p");
    p.className = "fcms-empty";
    p.textContent = message;
    el.appendChild(p);
  }

  return {
    listRequest: listRequest, entryRequest: entryRequest, requestSearch: requestSearch, requestPath: requestPath,
    requestKey: requestKey, trust: trust, renderList: renderList, appendItems: appendItems,
    itemsContainer: itemsContainer, hasMore: hasMore, moreButton: moreButton, moreButtons: moreButtons, renderEntry: renderEntry,
    renderEmpty: renderEmpty, documentTitle: documentTitle,
  };
}
