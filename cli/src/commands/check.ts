import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Command } from "commander";
import { print } from "../output";
import { guarded, isJson } from "./admin";

// `femtocms check <file...>`: reads landing-page HTML the way embed.js would and asks the site's public API (the
// same requests a visitor's browser makes, no key, no profile) whether the embeds will show anything.

export type CheckLevel = "ok" | "warn" | "error";
export interface CheckItem { level: CheckLevel; file: string; message: string }
/** `embeds`: how many femtocms embed elements were found in all the files checked. */
export interface CheckResult { ok: boolean; embeds: number; checks: CheckItem[] }

const BUILTINS = ["id", "slug", "status", "publishedAt", "createdAt", "updatedAt"];
/** Templates that meant something in femtocms 0.3 and are ignored now (embed.js skips them; they are not entry templates). */
const REMOVED_TEMPLATES = ["data-pager", "data-prevnext", "data-empty", "data-error"];
/** Attributes of an embed element that were removed in femtocms 0.4.0. data-pager is removed except for "more". */
const REMOVED_ATTRS = ["data-prevnext", "data-page-param", "data-prev-label", "data-next-label", "data-param", "data-heading"];
const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9_.]*)\}/g;
const PREFIX: Record<CheckLevel, string> = { ok: "✓ ", warn: "! ", error: "✗ " };

// ---- reading HTML (no parser dependency: start/end tags by regex, attributes from the start tag) ----------------

interface Tag { name: string; close: boolean; attrs: Record<string, string> }

// One pass, in document order, as an HTML tokenizer reads it: a comment (to "-->" or the end), or a start or end tag.
const TOKEN_RE = /<!--[\s\S]*?(?:-->|$)|<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const ATTR_RE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? whole;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
  });
}

/** Start and end tags in document order. Comments are skipped, and so is the content of <script> and <style> (raw
 *  text: a "<!--" inside a script opens no comment, and a commented-out <script> skips nothing). */
function tagsOf(html: string): Tag[] {
  const lower = html.toLowerCase();
  const tags: Tag[] = [];
  const re = new RegExp(TOKEN_RE);
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m[2] === undefined) continue; // a comment
    const name = m[2].toLowerCase();
    const attrs: Record<string, string> = {};
    if (!m[1]) {
      for (const a of m[3]!.matchAll(ATTR_RE)) {
        const key = a[1]!.toLowerCase();
        if (!(key in attrs)) attrs[key] = decode(a[2] ?? a[3] ?? a[4] ?? "");
      }
    }
    tags.push({ name, close: Boolean(m[1]), attrs });
    if (!m[1] && (name === "script" || name === "style")) {
      const end = lower.indexOf(`</${name}`, re.lastIndex);
      re.lastIndex = end < 0 ? html.length : end;
    }
  }
  return tags;
}

interface Embed {
  kind: "list" | "entry";
  collection: string;
  attrs: Record<string, string>;
  templates: Ref[];
  /** What a page written for femtocms 0.3 still carries here: attributes (`data-param`) and templates (`<template data-pager>`). */
  removed: string[];
}
interface Ref { attr: string; name: string }

const isEmbed = (t: Tag) => !t.close && ("data-femtocms" in t.attrs || "data-femtocms-entry" in t.attrs);

function embedsOf(tags: Tag[]): Embed[] {
  const out: Embed[] = [];
  tags.forEach((t, i) => {
    if (!isEmbed(t)) return;
    const list = "data-femtocms" in t.attrs;
    const inner = templateRefs(tags, i + 1, contentEnd(tags, i));
    out.push({
      kind: list ? "list" : "entry",
      collection: (list ? t.attrs["data-femtocms"] : t.attrs["data-femtocms-entry"])!.trim(),
      attrs: t.attrs,
      templates: inner.refs,
      removed: [...removedAttrs(t), ...inner.removed],
    });
  });
  return out;
}

function removedAttrs(t: Tag): string[] {
  const out = REMOVED_ATTRS.filter((a) => a in t.attrs);
  if ("data-pager" in t.attrs && t.attrs["data-pager"]!.trim() !== "more") out.push(`data-pager="${t.attrs["data-pager"]}"`);
  return out;
}

/** Where the element at `i` ends: its matching close tag (same name, nesting counted), else the next embed or the end. */
function contentEnd(tags: Tag[], i: number): number {
  const name = tags[i]!.name;
  let depth = 1;
  for (let j = i + 1; j < tags.length; j++) {
    const t = tags[j]!;
    if (t.name !== name) continue;
    depth += t.close ? -1 : 1;
    if (depth === 0) return j;
  }
  const next = tags.findIndex((t, j) => j > i && isEmbed(t));
  return next < 0 ? tags.length : next;
}

/** Field names the element's item templates read, as embed.js does: removed 0.3 templates and top-level data-each templates
 *  are not item templates, and a nested <template data-each> contributes its own name only. */
function templateRefs(tags: Tag[], from: number, to: number): { refs: Ref[]; removed: string[] } {
  const refs: Ref[] = [];
  const removed: string[] = [];
  let depth = 0;
  let item = false;
  for (let k = from; k < to; k++) {
    const t = tags[k]!;
    if (t.name === "template" && t.close) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (t.close) continue;
    if (depth === 0) {
      if (t.name === "template") {
        depth = 1;
        const gone = "data-each" in t.attrs ? undefined : REMOVED_TEMPLATES.find((r) => r in t.attrs);
        if (gone) removed.push(`<template ${gone}>`);
        item = !("data-each" in t.attrs) && !gone;
      }
      continue;
    }
    if (depth === 1 && item) refs.push(...tagRefs(t));
    if (t.name === "template") depth++;
  }
  return { refs, removed };
}

function tagRefs(t: Tag): Ref[] {
  const refs: Ref[] = [];
  const add = (attr: string, path: string) => {
    const name = path.trim().split(".")[0]!;
    if (name) refs.push({ attr: `<template> ${attr}`, name });
  };
  const a = t.attrs;
  if (a["data-field"] !== undefined) add("data-field", a["data-field"]);
  if (a["data-if"] !== undefined) add("data-if", a["data-if"].trim().replace(/^!/, ""));
  if (a["data-class"] !== undefined) a["data-class"].split(/\s+/).forEach((s) => add("data-class", s));
  if (a["data-href"] !== undefined) placeholders(a["data-href"]).forEach((p) => add("data-href", p));
  if (t.name === "template" && a["data-each"] !== undefined) add("data-each", a["data-each"]);
  return refs;
}

const placeholders = (s: string) => [...s.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!);

/** Field names an embed element names in its own attributes. */
function attributeRefs(e: Embed): Ref[] {
  const refs: Ref[] = [];
  const add = (attr: string, names: string[]) => {
    for (const n of names) if (n) refs.push({ attr, name: n.split(".")[0]! });
  };
  const a = e.attrs;
  add("data-fields", (a["data-fields"] ?? "").split(",").map((s) => s.trim()));
  if (e.kind === "list") {
    add("data-sort", (a["data-sort"] ?? "").replace(/\s+/g, "").split(",").map((s) => s.replace(/^-/, "")));
    add("data-filter", (a["data-filter"] ?? "").split("&").map((part) => {
      const eq = part.indexOf("=");
      return eq < 1 ? "" : part.slice(0, eq).split("[")[0]!.trim();
    }));
    add("data-href", placeholders(a["data-href"] ?? ""));
  }
  return refs;
}

/** Where the page loads embed.js from (the first <script> whose src path ends in /embed.js) and the site it talks
 *  to: the script's origin, as embed.js computes it. A protocol-relative src is read as https. */
function siteOf(tags: Tag[]): { site?: string; script?: string; error?: string } {
  for (const t of tags) {
    const src = t.name === "script" && !t.close ? t.attrs.src?.trim() : undefined;
    if (!src) continue;
    const path = src.split(/[?#]/)[0]!;
    if (!/(^|\/)embed\.js$/.test(path)) continue;
    const absolute = path.startsWith("//") ? `https:${path}` : path;
    if (!/^https?:\/\//i.test(absolute)) return { error: "embed.js must be loaded from an absolute URL" };
    let url: URL;
    try {
      url = new URL(absolute);
    } catch {
      return { error: `embed.js has an invalid URL: "${src}"` };
    }
    return { site: url.origin, script: url.origin + url.pathname };
  }
  return { error: 'No <script src=".../embed.js"> on this page' };
}

// ---- the site's public API -------------------------------------------------------------------------------------

interface Fetched { status: number; body: unknown }

interface Ctx {
  fetchImpl: typeof fetch;
  timeoutMs: number;
  cache: Map<string, Promise<Fetched>>;
  checks: CheckItem[];
  /** How many embed elements were found in all files. */
  embeds: number;
  enqueue: (abs: string) => void;
}

const TIMEOUT_MS = 10_000;

/** GET once per URL across all files; a network failure or no answer within the timeout is status 0 (a body cut off
 *  by the timeout reads as no body). */
function get(ctx: Ctx, url: string): Promise<Fetched> {
  let p = ctx.cache.get(url);
  if (!p) {
    p = (async () => {
      try {
        const res = await ctx.fetchImpl(url, { signal: AbortSignal.timeout(ctx.timeoutMs) });
        const body: unknown = await res.json().catch(() => undefined);
        return { status: res.status, body };
      } catch {
        return { status: 0, body: undefined };
      }
    })();
    ctx.cache.set(url, p);
  }
  return p;
}

const ok2xx = (f: Fetched) => f.status >= 200 && f.status < 300;

// Escape sequences (CSI, 8-bit CSI, OSC/DCS/... strings, two-byte ESC), then any C0, DEL or C1 character left.
const ESCAPES_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|[\u001b][\]PX^_][\s\S]*?(?:\u0007|\u001b\\|$)|[\u0090\u0098\u009d\u009e\u009f][\s\S]*?(?:\u0007|\u009c|\u001b\\|$)|\u001b[\s\S]?/g;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Text from the server, safe to print to a terminal. */
const clean = (s: string) => s.replace(ESCAPES_RE, "").replace(CONTROL_RE, "");

/** Collection check, entry check and field names for one embed; each message once per file. */
async function checkApi(ctx: Ctx, site: string, e: Embed, add: (l: CheckLevel, m: string) => void, said: Set<string>) {
  const once = (level: CheckLevel, message: string) => {
    if (said.has(message)) return;
    said.add(message);
    add(level, message);
  };
  const name = e.collection;
  const col = await get(ctx, `${site}/api/collections/${encodeURIComponent(name)}`);
  if (col.status === 404) return once("error", `Collection "${name}" does not exist or is not public`);
  const rawFields = (col.body as { fields?: unknown } | undefined)?.fields;
  if (!ok2xx(col) || !Array.isArray(rawFields)) {
    return once("error", `Cannot read collection "${name}" from ${site} (HTTP ${col.status})`);
  }
  once("ok", `Collection "${name}" found`);

  if (e.kind === "list") {
    const list = await get(ctx, `${site}/api/${encodeURIComponent(name)}?limit=1`);
    const items = (list.body as { items?: unknown } | undefined)?.items;
    if (!ok2xx(list) || !Array.isArray(items)) once("error", `Cannot list entries of "${name}" (HTTP ${list.status})`);
    else if (items.length === 0) once("warn", `No published entries in "${name}" yet (drafts are not shown)`);
    else once("ok", `"${name}" has published entries`);
  }

  const names = [...rawFields.map((f) => clean(String((f as { name?: unknown }).name))), ...BUILTINS];
  for (const r of [...attributeRefs(e), ...e.templates]) {
    if (!names.includes(r.name)) {
      once("error", `Unknown field "${r.name}" in ${r.attr} (collection "${name}" has: ${names.join(", ")})`);
    }
  }
}

// ---- data-href: the linked article page ------------------------------------------------------------------------

function checkLink(ctx: Ctx, abs: string, display: string, e: Embed, add: (l: CheckLevel, m: string) => void) {
  const href = e.attrs["data-href"]!.trim();
  if (/^(https?:)?\/\//i.test(href)) return add("warn", `Link target ${href} not checked (absolute URL)`);
  const [beforeHash] = href.split("#");
  const q = beforeHash!.indexOf("?");
  const path = q < 0 ? beforeHash! : beforeHash!.slice(0, q);
  const query = q < 0 ? "" : beforeHash!.slice(q + 1);
  if (path.includes("{")) return add("warn", `Link target ${href} not checked (the path has a placeholder)`);

  const rootRelative = path.startsWith("/");
  const shown = path || display;
  let target = path ? resolve(dirname(abs), rootRelative ? `.${path}` : path) : abs;
  if (existsSync(target) && statSync(target).isDirectory()) target = join(target, "index.html");
  if (!existsSync(target)) {
    return rootRelative
      ? add("warn", `Link target ${path} not found (root-relative paths are looked up from this file's folder)`)
      : add("error", `Link target ${path} does not exist`);
  }
  ctx.enqueue(target);

  let tags: Tag[];
  try {
    tags = tagsOf(readFileSync(target, "utf8"));
  } catch {
    return; // the linked page's own check reports it
  }
  const entry = tags.find((t) => !t.close && t.attrs["data-femtocms-entry"]?.trim() === e.collection);
  if (!entry) return add("error", `${shown} has no data-femtocms-entry="${e.collection}"`);
  const passed = query.split("&").find((part) => part.slice(part.indexOf("=") + 1).includes("{"));
  const passedName = passed?.split("=")[0];
  if (passedName !== undefined && passedName !== "slug") {
    add("error", `The link passes ?${passedName}= but ${shown} reads ?slug=`);
  }
}

// ---- files -----------------------------------------------------------------------------------------------------

async function checkFile(ctx: Ctx, abs: string, display: string): Promise<void> {
  const add = (level: CheckLevel, message: string) => void ctx.checks.push({ level, file: display, message });
  let tags: Tag[];
  try {
    tags = tagsOf(readFileSync(abs, "utf8"));
  } catch (err) {
    return add("error", `Cannot read the file (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  const embeds = embedsOf(tags);
  if (embeds.length === 0) return add("warn", "No femtocms embeds found");
  ctx.embeds += embeds.length;

  const { site, script, error } = siteOf(tags);
  if (error) add("error", error);
  let reachable = false;
  if (site && script) {
    const host = new URL(site).hostname;
    if (host === "127.0.0.1" || host === "localhost") {
      add("warn", `embed.js points at the local server (${site}); change it to the production URL before publishing`);
    }
    reachable = ok2xx(await get(ctx, script));
    if (!reachable) add("error", `Cannot reach ${site}. Is femtocms dev running?`);
  }

  const said = new Set<string>();
  for (const e of embeds) {
    for (const r of e.removed) {
      const message = `${r} was removed in femtocms 0.4.0 and is ignored`;
      if (said.has(message)) continue;
      said.add(message);
      add("warn", message);
    }
    if (site && reachable) await checkApi(ctx, site, e, add, said);
    if (e.kind === "list" && e.attrs["data-href"]?.trim()) checkLink(ctx, abs, display, e, add);
  }
}

export async function runCheck(
  files: string[],
  opts: { fetchImpl?: typeof fetch; /** Per request (default 10 s). */ timeoutMs?: number } = {},
): Promise<CheckResult> {
  const queue: { abs: string; display: string }[] = [];
  const seen = new Set<string>();
  const push = (abs: string, display: string) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    queue.push({ abs, display });
  };
  const ctx: Ctx = {
    fetchImpl: opts.fetchImpl ?? globalThis.fetch,
    timeoutMs: opts.timeoutMs ?? TIMEOUT_MS,
    cache: new Map(),
    checks: [],
    embeds: 0,
    enqueue: (abs) => push(abs, relative(process.cwd(), abs)),
  };
  for (const f of files) push(resolve(f), f);
  for (let i = 0; i < queue.length; i++) await checkFile(ctx, queue[i]!.abs, queue[i]!.display);
  return { ok: !ctx.checks.some((c) => c.level === "error"), embeds: ctx.embeds, checks: ctx.checks };
}

function human(r: CheckResult): string {
  const lines = r.checks.map((c) => `${PREFIX[c.level]}${c.file}: ${c.message}`);
  const errors = r.checks.filter((c) => c.level === "error").length;
  lines.push(errors ? `${errors} problem(s) found` : r.embeds === 0 ? "No femtocms embeds were checked" : "All checks passed");
  return lines.join("\n");
}

export function registerCheck(program: Command): void {
  program
    .command("check <files...>")
    .description("Check the femtocms embeds in HTML files without a browser")
    .action(
      guarded(async (files: string[], _opts: unknown, cmd: Command) => {
        const result = await runCheck(files);
        print(result, { json: isJson(cmd), human: (r) => human(r as CheckResult) });
        if (!result.ok) process.exitCode = 1;
      }),
    );
}
