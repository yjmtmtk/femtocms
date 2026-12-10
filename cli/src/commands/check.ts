import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { Command } from "commander";
import { print } from "../output";
import { guarded, isJson } from "./admin";

// `femtocms check <file...>`: reads landing-page HTML the way embed.js would and asks the site's public API (the
// same requests a visitor's browser makes, no key, no profile) whether the embeds will show anything.

export type CheckLevel = "ok" | "warn" | "error";
export interface CheckItem { level: CheckLevel; file: string; message: string }
export interface CheckResult { ok: boolean; checks: CheckItem[] }

const BUILTINS = ["id", "slug", "status", "publishedAt", "createdAt", "updatedAt"];
const ROLES = ["data-pager", "data-prevnext", "data-empty", "data-error"];
const PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9_.]*)\}/g;
const PREFIX: Record<CheckLevel, string> = { ok: "✓ ", warn: "! ", error: "✗ " };

// ---- reading HTML (no parser dependency: start/end tags by regex, attributes from the start tag) ----------------

interface Tag { name: string; close: boolean; attrs: Record<string, string> }

const COMMENT_RE = /<!--[\s\S]*?-->|<!--[\s\S]*$/g;
const TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const ATTR_RE = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? whole;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
  });
}

/** Start and end tags in document order, comments removed; the content of <script> and <style> is skipped. */
function tagsOf(html: string): Tag[] {
  const text = html.replace(COMMENT_RE, "");
  const lower = text.toLowerCase();
  const tags: Tag[] = [];
  TAG_RE.lastIndex = 0;
  for (let m = TAG_RE.exec(text); m; m = TAG_RE.exec(text)) {
    const name = m[2]!.toLowerCase();
    const attrs: Record<string, string> = {};
    if (!m[1]) {
      for (const a of m[3]!.matchAll(ATTR_RE)) {
        const key = a[1]!.toLowerCase();
        if (!(key in attrs)) attrs[key] = decode(a[2] ?? a[3] ?? a[4] ?? "");
      }
    }
    tags.push({ name, close: Boolean(m[1]), attrs });
    if (!m[1] && (name === "script" || name === "style")) {
      const end = lower.indexOf(`</${name}`, TAG_RE.lastIndex);
      TAG_RE.lastIndex = end < 0 ? text.length : end;
    }
  }
  return tags;
}

interface Embed { kind: "list" | "entry"; collection: string; attrs: Record<string, string>; templates: Ref[] }
interface Ref { attr: string; name: string }

const isEmbed = (t: Tag) => !t.close && ("data-femtocms" in t.attrs || "data-femtocms-entry" in t.attrs);

function embedsOf(tags: Tag[]): Embed[] {
  const out: Embed[] = [];
  tags.forEach((t, i) => {
    if (!isEmbed(t)) return;
    const list = "data-femtocms" in t.attrs;
    out.push({
      kind: list ? "list" : "entry",
      collection: (list ? t.attrs["data-femtocms"] : t.attrs["data-femtocms-entry"])!.trim(),
      attrs: t.attrs,
      templates: templateRefs(tags, i + 1, contentEnd(tags, i)),
    });
  });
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

/** Field names the element's item templates read, as embed.js does: role templates and top-level data-each templates
 *  are not item templates, and a nested <template data-each> contributes its own name only. */
function templateRefs(tags: Tag[], from: number, to: number): Ref[] {
  const refs: Ref[] = [];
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
        item = !("data-each" in t.attrs) && !ROLES.some((r) => r in t.attrs);
      }
      continue;
    }
    if (depth === 1 && item) refs.push(...tagRefs(t));
    if (t.name === "template") depth++;
  }
  return refs;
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

/** The site the page loads embed.js from: the first <script> whose src path ends in /embed.js. */
function siteOf(tags: Tag[]): { site?: string; error?: string } {
  for (const t of tags) {
    const src = t.name === "script" && !t.close ? t.attrs.src?.trim() : undefined;
    if (!src) continue;
    const path = src.split(/[?#]/)[0]!;
    if (!/(^|\/)embed\.js$/.test(path)) continue;
    if (!/^https?:\/\//i.test(path)) return { error: "embed.js must be loaded from an absolute URL" };
    return { site: path.slice(0, -"/embed.js".length) };
  }
  return { error: 'No <script src=".../embed.js"> on this page' };
}

// ---- the site's public API -------------------------------------------------------------------------------------

interface Fetched { status: number; body: unknown }

interface Ctx {
  fetchImpl: typeof fetch;
  cache: Map<string, Promise<Fetched>>;
  checks: CheckItem[];
  enqueue: (abs: string) => void;
}

/** GET once per URL across all files; a network failure is status 0. */
function get(ctx: Ctx, url: string): Promise<Fetched> {
  let p = ctx.cache.get(url);
  if (!p) {
    p = (async () => {
      try {
        const res = await ctx.fetchImpl(url);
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

  const names = [...rawFields.map((f) => String((f as { name?: unknown }).name)), ...BUILTINS];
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
  const param = entry.attrs["data-param"]?.trim() || "slug";
  const passed = query.split("&").find((part) => part.slice(part.indexOf("=") + 1).includes("{"));
  const passedName = passed?.split("=")[0];
  if (passedName !== undefined && passedName !== param) {
    add("error", `The link passes ?${passedName}= but ${shown} reads ?${param}=`);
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

  const { site, error } = siteOf(tags);
  if (error) add("error", error);
  let reachable = false;
  if (site) {
    const host = new URL(site).hostname;
    if (host === "127.0.0.1" || host === "localhost") {
      add("warn", `embed.js points at the local server (${site}); change it to the production URL before publishing`);
    }
    reachable = ok2xx(await get(ctx, `${site}/embed.js`));
    if (!reachable) add("error", `Cannot reach ${site}. Is femtocms dev running?`);
  }

  const said = new Set<string>();
  for (const e of embeds) {
    if (site && reachable) await checkApi(ctx, site, e, add, said);
    if (e.kind === "list" && e.attrs["data-href"]?.trim()) checkLink(ctx, abs, display, e, add);
  }
}

export async function runCheck(files: string[], opts: { fetchImpl?: typeof fetch } = {}): Promise<CheckResult> {
  const queue: { abs: string; display: string }[] = [];
  const seen = new Set<string>();
  const push = (abs: string, display: string) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    queue.push({ abs, display });
  };
  const ctx: Ctx = {
    fetchImpl: opts.fetchImpl ?? globalThis.fetch,
    cache: new Map(),
    checks: [],
    enqueue: (abs) => push(abs, relative(process.cwd(), abs)),
  };
  for (const f of files) push(resolve(f), f);
  for (let i = 0; i < queue.length; i++) await checkFile(ctx, queue[i]!.abs, queue[i]!.display);
  return { ok: !ctx.checks.some((c) => c.level === "error"), checks: ctx.checks };
}

function human(r: CheckResult): string {
  const lines = r.checks.map((c) => `${PREFIX[c.level]}${c.file}: ${c.message}`);
  const errors = r.checks.filter((c) => c.level === "error").length;
  lines.push(errors ? `${errors} problem(s) found` : "All checks passed");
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
