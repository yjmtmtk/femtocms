import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// femtocms.php under `php -S`, talking to a fake Worker. A router script stands in for the .htaccess rules the CLI
// writes: /news/<key> → news.html with that key, / → index.html, *.html → itself, the visitor's query not passed on
// (no QSA); /t passes ?page= etc. straight in.
// Skipped when php is not installed, except in CI (GitHub's runners have it), where a missing php fails.
const PHP = process.env.PHP_BIN ?? "php";
const hasPhp = spawnSync(PHP, ["-v"]).status === 0;
/**
 * The tests rewrite femtocms-config.php between requests. With OPcache on (the default of many PHP builds, the built-in
 * server included), a file older than 2 s is served from the cache for up to opcache.revalidate_freq (2 s) after it
 * changes, so a test could read the previous settings. That is ordinary PHP on a real host too; here it only made tests flaky.
 */
const NO_OPCACHE = ["-d", "opcache.enable=0"];
const SOURCE = join(import.meta.dirname, "..", "assets", "femtocms.php");
const KEY = "fcms_test_reader_key";

const ROUTER = `<?php
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if (preg_match('#^/news/([^/]+)$#', $path, $m)) { $_GET = ['page' => 'news.html', 'collection' => 'news', 'key' => rawurldecode($m[1])]; }
elseif ($path === '/') { $_GET = ['page' => 'index.html']; }
elseif (substr($path, -5) === '.html') { $_GET = ['page' => ltrim($path, '/')]; }
elseif ($path !== '/t' && stripos(rawurldecode($path), '/femtocms') !== 0) { return false; }
require __DIR__ . '/femtocms.php';
`;

const page = (body: string) => `<!DOCTYPE html><html><head><title>T</title></head><body>${body}</body></html>`;
const LIST = page(`<div data-femtocms="news"></div>`);
const ARTICLE = page(`<div data-femtocms-entry="news"></div>`);
const PLAIN = page("<p>plain</p>");

interface Seen { auth: string | undefined; body: { html: string; url: string; route?: { collection?: string; key: string }; preview?: string } }
let mode: "ok" | "404" | "down" | "unrendered" | "redirect" | "foreign-redirect" = "ok";
let seen: Seen[] = [];
let worker: Server;
let workerPort: number;
let php: ChildProcess;
let phpPort: number;
let base: string; // dir's parent: where femtocms-config.php may live outside the web root
let dir: string;

const freePort = () => new Promise<number>((resolve) => {
  const s = createNetServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address() as { port: number };
    s.close(() => resolve(port));
  });
});

async function readBody(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const chunk of req) s += chunk;
  return s;
}

interface Got { status: number; headers: { get(name: string): string | null }; text(): Promise<string> }
/** A GET with Host: lp.test (fetch would not send a Host of our own). */
const get = (path: string, headers: Record<string, string> = {}, port = phpPort) => new Promise<Got>((resolve, reject) => {
  request({ host: "127.0.0.1", port, path, headers: { Host: "lp.test", ...headers } }, async (res) => {
    const body = await readBody(res);
    resolve({ status: res.statusCode!, headers: { get: (n) => (res.headers[n.toLowerCase()] as string | undefined) ?? null }, text: async () => body });
  }).on("error", reject).end();
});
const cacheFiles = () => {
  try {
    return readdirSync(join(dir, "femtocms-cache")).filter((f) => f !== ".htaccess");
  } catch {
    return [];
  }
};

async function startPhp(port: number, args: string[] = []): Promise<ChildProcess> {
  const child = spawn(PHP, [...NO_OPCACHE, ...args, "-S", `127.0.0.1:${port}`, "-t", dir, join(dir, "router.php")], { stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/nothing-here`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return child;
}

describe.skipIf(!hasPhp && !process.env.CI)("femtocms.php", () => {
  beforeAll(async () => {
    worker = createServer(async (req, res) => {
      // Where the 301 below points: a femtocms.php that followed it would get this page.
      if (req.url === "/followed") return res.end("FOLLOWED");
      const body = JSON.parse(await readBody(req)) as Seen["body"];
      seen.push({ auth: req.headers.authorization, body });
      if (mode === "down") return res.destroy();
      if (mode === "redirect") {
        res.writeHead(301, { Location: "http://lp.test/news/fresh", "X-Femtocms-Redirect": "1", "Cache-Control": "private, no-store" });
        return res.end();
      }
      // A 301 the render did not send (e.g. Cloudflare's "Always Use HTTPS" in front of an http:// config URL).
      if (mode === "foreign-redirect") {
        res.writeHead(301, { Location: `http://127.0.0.1:${workerPort}/followed` });
        return res.end();
      }
      const status = mode === "404" ? 404 : 200;
      const rendered = mode === "unrendered" ? "0" : "1";
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "X-Femtocms-Rendered": rendered });
      res.end(mode === "unrendered" ? body.html : `<html>RENDERED #${seen.length} ${body.route?.key ?? ""}</html>`);
    });
    workerPort = await freePort();
    await new Promise<void>((r) => worker.listen(workerPort, "127.0.0.1", r));
    base = mkdtempSync(join(tmpdir(), "femtocms-php-"));
    dir = join(base, "public");
    mkdirSync(dir);
    copyFileSync(SOURCE, join(dir, "femtocms.php"));
    writeFileSync(join(dir, "router.php"), ROUTER);
    writeFileSync(join(dir, "femtocms-config.php"), `<?php\nreturn ['url' => 'http://127.0.0.1:${workerPort}', 'key' => '${KEY}'];\n`);
    writeFileSync(join(dir, "secret.txt"), "secret");
    writeFileSync(join(dir, ".hidden.html"), LIST);
    writeFileSync(join(tmpdir(), "outside-femtocms.html"), LIST);
    phpPort = await freePort();
    php = await startPhp(phpPort);
  });
  afterAll(() => {
    php?.kill();
    worker?.close();
    rmSync(base, { recursive: true, force: true });
  });
  beforeEach(() => {
    mode = "ok";
    seen = [];
    rmSync(join(dir, "femtocms-cache"), { recursive: true, force: true });
    for (const [name, html] of [["index.html", LIST], ["news.html", ARTICLE], ["plain.html", PLAIN]]) writeFileSync(join(dir, name), html);
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "page.html"), LIST);
  });

  it("refuses pages outside the root, dotfiles, non-.html files and direct calls: 404, the Worker is not asked", async () => {
    for (const q of ["../outside-femtocms.html", "%2e%2e/outside-femtocms.html", "sub/../index.html", ".hidden.html", "secret.txt",
      "femtocms-config.php", "/etc/hosts.html", "missing.html", "", "sub", `${tmpdir()}/outside-femtocms.html`]) {
      const res = await get(`/t?page=${encodeURIComponent(q)}`);
      expect(res.status, q).toBe(404);
    }
    for (const direct of ["/femtocms.php", "/femtocms.php/x", "/femtocms%2ephp", "/fem%74ocms.php/", "/FEMTOCMS.PHP"]) {
      expect((await get(`${direct}?page=index.html`)).status, direct).toBe(404);
    }
    expect(seen).toEqual([]);
  });

  it("a page without embeds is sent as it is, with Last-Modified; the Worker is not asked", async () => {
    const res = await get("/plain.html");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(PLAIN);
    // No charset of ours: the page may be in Shift_JIS, as Apache would have served it.
    expect(res.headers.get("Content-Type")).toBe("text/html");
    const lastModified = res.headers.get("Last-Modified")!;
    expect(lastModified).toMatch(/GMT$/);
    const again = await get("/plain.html", { "If-Modified-Since": lastModified });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(seen).toEqual([]);
  });

  it("a page with embeds is rendered by the Worker with the key, the public URL and the route", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>RENDERED #1 </html>");
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(seen[0].auth).toBe(`Bearer ${KEY}`);
    expect(seen[0].body).toEqual({ html: LIST, url: "http://lp.test/" });
    await get("/news/hello%20world?x=1");
    expect(seen[1].body).toEqual({ html: ARTICLE, url: "http://lp.test/news/hello%20world", route: { collection: "news", key: "hello world" } });
    await get("/sub/page.html", { "X-Forwarded-Proto": "https" });
    expect(seen[2].body.url).toBe("https://lp.test/sub/page.html");
  });

  it("caches for 60 s per URL: a second request is a hit, another query or a changed file is a miss", async () => {
    expect(await (await get("/")).text()).toBe("<html>RENDERED #1 </html>");
    expect(await (await get("/")).text()).toBe("<html>RENDERED #1 </html>");
    expect(seen.length).toBe(1);
    await get("/news.html?slug=a&fbclid=1");
    await get("/news.html?fbclid=2&slug=a");
    await get("/news.html?slug=b");
    expect(seen.length).toBe(3);
    // Only ?slug= changes what the page shows: other parameters reach neither the Worker nor the cache key.
    expect(seen[1].body.url).toBe("http://lp.test/news.html?slug=a");
    utimesSync(join(dir, "index.html"), new Date(), new Date(Date.now() + 5000));
    expect(await (await get("/")).text()).toBe("<html>RENDERED #4 </html>");
  });

  it("an entry older than 60 s is rendered again", async () => {
    await get("/");
    for (const f of cacheFiles()) utimesSync(join(dir, "femtocms-cache", f), new Date(), new Date(Date.now() - 61_000));
    expect(await (await get("/")).text()).toBe("<html>RENDERED #2 </html>");
  });

  it("when the Worker is down: the stale entry, else the page as it is (200), so embed.js renders it", async () => {
    await get("/");
    for (const f of cacheFiles()) utimesSync(join(dir, "femtocms-cache", f), new Date(), new Date(Date.now() - 3600_000));
    mode = "down";
    const stale = await get("/");
    expect(stale.status).toBe(200);
    expect(await stale.text()).toBe("<html>RENDERED #1 </html>");
    const raw = await get("/sub/page.html");
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe(LIST);
    // Neither asks the Worker again for 60 s: a down (or hanging) Worker is not waited for on every request.
    expect(await (await get("/")).text()).toBe("<html>RENDERED #1 </html>");
    expect(await (await get("/sub/page.html")).text()).toBe(LIST);
    expect(seen.length).toBe(3);
  });

  it("an article path served unrendered names its entry with data-slug, since embed.js cannot read the key from the path", async () => {
    writeFileSync(join(dir, "news.html"), page(`<div class="a" data-femtocms-entry="news"></div><div data-femtocms-entry='news' data-slug="fixed"></div><div data-femtocms-entry="other"></div>`));
    mode = "down";
    const raw = await (await get("/news/a%22b%3Cc")).text();
    expect(raw).toBe(page(`<div data-slug="a&quot;b&lt;c" class="a" data-femtocms-entry="news"></div><div data-femtocms-entry='news' data-slug="fixed"></div><div data-femtocms-entry="other"></div>`));
    mode = "unrendered";
    expect(await (await get("/news/other-key")).text()).toContain(`<div data-slug="other-key" class="a" data-femtocms-entry="news">`);
    // The Worker gets the page as it is: it finds the entry from the route.
    expect(seen.every((s) => !s.body.html.includes("data-slug=\"a"))).toBe(true);
  });

  it("a page the Worker could not render is kept 60 s as it is; a rendered copy wins over it later", async () => {
    mode = "unrendered";
    expect(await (await get("/")).text()).toBe(LIST);
    expect(await (await get("/")).text()).toBe(LIST);
    expect(seen.length).toBe(1);
    for (const f of cacheFiles()) utimesSync(join(dir, "femtocms-cache", f), new Date(), new Date(Date.now() - 61_000));
    mode = "ok";
    expect(await (await get("/")).text()).toBe("<html>RENDERED #2 </html>");
  });

  it("a rendered copy wins over a later unrendered answer", async () => {
    await get("/");
    for (const f of cacheFiles()) utimesSync(join(dir, "femtocms-cache", f), new Date(), new Date(Date.now() - 61_000));
    mode = "unrendered";
    expect(await (await get("/")).text()).toBe("<html>RENDERED #1 </html>");
    expect(await (await get("/")).text()).toBe("<html>RENDERED #1 </html>");
    expect(seen.length).toBe(2);
  });

  it("a preview is never cached or served from the cache, and is private and noindex", async () => {
    await get("/news/a");
    const files = cacheFiles();
    for (let i = 0; i < 2; i++) {
      const res = await get("/news/a?preview=tok");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
      expect(res.headers.get("ETag")).toBeNull();
    }
    expect(seen.length).toBe(3);
    expect(seen[2].body.preview).toBe("tok");
    expect(cacheFiles()).toEqual(files);
  });

  it("the Worker's 404 is passed on and not stored, so unknown article paths leave no files", async () => {
    mode = "404";
    expect((await get("/news/nope")).status).toBe(404);
    expect((await get("/news/nope")).status).toBe(404);
    expect(seen.length).toBe(2);
    expect(cacheFiles()).toEqual([]);
  });

  it("sends a weak ETag and answers a matching If-None-Match with 304", async () => {
    const res = await get("/");
    const etag = res.headers.get("ETag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);
    const again = await get("/", { "If-None-Match": etag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect((await get("/", { "If-None-Match": `"other", ${etag.slice(2)}` })).status).toBe(304);
  });

  it("without a usable config the page goes out as it is", async () => {
    // A config older than 2 s, read once: with OPcache on, the rewrite below would still read as this one (NO_OPCACHE).
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, "femtocms-config.php"), old, old);
    await get("/");
    seen = [];
    writeFileSync(join(dir, "femtocms-config.php"), "<?php\nreturn [];\n");
    try {
      const res = await get("/");
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(LIST);
      expect(seen).toEqual([]);
    } finally {
      writeFileSync(join(dir, "femtocms-config.php"), `<?php\nreturn ['url' => 'http://127.0.0.1:${workerPort}', 'key' => '${KEY}'];\n`);
    }
  });

  it("femtocms-config.php one level up (outside the web root) wins over the one beside femtocms.php", async () => {
    const up = join(base, "femtocms-config.php");
    writeFileSync(up, `<?php\nreturn ['url' => 'http://127.0.0.1:${workerPort}', 'key' => 'fcms_key_from_above'];\n`);
    try {
      expect(await (await get("/")).text()).toBe("<html>RENDERED #1 </html>");
      expect(seen[0].auth).toBe("Bearer fcms_key_from_above");
    } finally {
      rmSync(up);
    }
    // Beside femtocms.php alone, as every other test here.
    await get("/news/a");
    expect(seen[1].auth).toBe(`Bearer ${KEY}`);
  });

  it("in a subfolder (/public/ of the web root): the URL keeps the subfolder, and a config in the web root is not read", async () => {
    // The web root is base; the site folder is base/public, served at /public/ (femtocms php --base /public/).
    writeFileSync(join(base, "router-sub.php"), `<?php
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if (preg_match('#^/public/news/([^/]+)$#', $path, $m)) { $_GET = ['page' => 'news.html', 'collection' => 'news', 'key' => rawurldecode($m[1])]; }
elseif ($path === '/public/') { $_GET = ['page' => 'index.html']; }
elseif (preg_match('#^/public/(.+\\.html)$#', $path, $m)) { $_GET = ['page' => $m[1]]; }
else { return false; }
require __DIR__ . '/public/femtocms.php';
`);
    const up = join(base, "femtocms-config.php");
    writeFileSync(up, `<?php\nreturn ['url' => 'http://127.0.0.1:${workerPort}', 'key' => 'fcms_root_site_key'];\n`);
    const port = await freePort();
    const sub = spawn(PHP, [...NO_OPCACHE, "-S", `127.0.0.1:${port}`, "-t", base, join(base, "router-sub.php")], { stdio: "ignore" });
    try {
      for (let i = 0; i < 100; i++) {
        try {
          await fetch(`http://127.0.0.1:${port}/nothing-here`);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      expect(await (await get("/public/news/hello?slug=x&utm=1", {}, port)).text()).toBe("<html>RENDERED #1 hello</html>");
      expect(seen[0].auth).toBe(`Bearer ${KEY}`);
      expect(seen[0].body.url).toBe("http://lp.test/public/news/hello?slug=x");
      expect(seen[0].body.route).toEqual({ collection: "news", key: "hello" });
      await get("/public/", {}, port);
      expect(seen[1].body.url).toBe("http://lp.test/public/");
    } finally {
      sub.kill();
      rmSync(up);
      rmSync(join(base, "router-sub.php"));
    }
  });

  it("the render's 301 (a former slug) is passed on with its Location and not stored", async () => {
    mode = "redirect";
    for (let i = 0; i < 2; i++) {
      const res = await get("/news/old");
      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe("http://lp.test/news/fresh");
    }
    expect(seen.length).toBe(2);
    expect(cacheFiles()).toEqual([]);
  });

  it("a 301 the render did not send is neither followed nor passed on: the page goes out as it is", async () => {
    mode = "foreign-redirect";
    const res = await get("/news/old");
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).not.toContain("FOLLOWED");
    expect(html).toContain('data-slug="old"');
  });

  it("without curl the 301 is passed on too, not followed", async () => {
    const port = await freePort();
    const plain = await startPhp(port, ["-d", "disable_functions=curl_init"]);
    try {
      mode = "redirect";
      const res = await get("/news/old", {}, port);
      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe("http://lp.test/news/fresh");
      mode = "foreign-redirect";
      const other = await get("/news/other", {}, port);
      expect(other.status).toBe(200);
      expect(await other.text()).not.toContain("FOLLOWED");
    } finally {
      plain.kill();
    }
  });

  it("works without curl, through allow_url_fopen", async () => {
    const port = await freePort();
    const plain = await startPhp(port, ["-d", "disable_functions=curl_init"]);
    try {
      const res = await get("/news/a", {}, port);
      expect(await res.text()).toBe("<html>RENDERED #1 a</html>");
      expect(seen[0].auth).toBe(`Bearer ${KEY}`);
      mode = "404";
      expect((await get("/news/b", {}, port)).status).toBe(404);
      mode = "down";
      expect(await (await get("/sub/page.html", {}, port)).text()).toBe(LIST);
    } finally {
      plain.kill();
    }
  });
});
