import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FemtoClient } from "../src/client";
import { htaccessFor, PHP_HEADER, phpText, runPhpCommand } from "../src/commands/php";

const SECRET = "fcms_" + "s".repeat(32);
const PROFILE = { url: "https://cms.example.workers.dev", key: "fcms_admin" };

interface Call { method: string; path: string; json?: unknown }
function server(opts: { users?: { name: string; roles: Record<string, string>; removedAt: string | null }[]; hrefs?: Record<string, string | null> } = {}) {
  const calls: Call[] = [];
  const users = opts.users ?? [];
  const hrefs = opts.hrefs ?? { news: "https://lp.test/news/{slug}", about: null };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname;
    calls.push({ method, path, json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (path === "/api/collections") return Response.json({ items: Object.entries(hrefs).map(([name, href]) => ({ name, kind: "list", href })) });
    if (method === "GET" && path === "/api/users") return Response.json({ items: users });
    if (method === "POST" && path === "/api/users") return Response.json({ user: { id: "u_sr", name: "site-render", roles: { "*": "reader" } }, restored: false }, { status: 201 });
    if (method === "POST" && path === "/api/users/site-render/keys") {
      return Response.json({ key: SECRET, info: { id: "k_123", label: "femtocms.php", user: { name: "site-render" } } }, { status: 201 });
    }
    return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
  }) as typeof fetch;
  return { calls, client: new FemtoClient(PROFILE, fetchImpl) };
}

let dir: string;
const run = (s: ReturnType<typeof server>, name = "production") =>
  runPhpCommand({ target: { name, profile: PROFILE }, dir, client: s.client });
const read = (rel: string) => readFileSync(join(dir, rel), "utf8");
function files(map: Record<string, string>) {
  for (const [rel, text] of Object.entries(map)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "femtocms-phpcmd-"));
  files({
    "index.html": `<div data-femtocms="news"></div>`,
    "news.html": `<div data-femtocms-entry="news"></div>`,
    "site.css": "body{}",
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("femtocms php --out", () => {
  it("writes femtocms.php, the config with a new reader key, .htaccess and the cache folder's .htaccess", async () => {
    const s = server();
    const r = await run(s);
    expect(r.written).toEqual(["femtocms.php", "femtocms-config.php", ".htaccess", "femtocms-cache/.htaccess"]);
    expect(r.skipped).toEqual([]);
    expect(read("femtocms.php")).toBe(readFileSync(join(import.meta.dirname, "..", "assets", "femtocms.php"), "utf8"));
    expect(read("femtocms.php").startsWith(PHP_HEADER)).toBe(true);
    const config = read("femtocms-config.php");
    expect(config).toContain(`'url' => 'https://cms.example.workers.dev'`);
    expect(config).toContain(`'key' => '${SECRET}'`);
    expect(read("femtocms-cache/.htaccess")).toContain("Require all denied");
    expect(s.calls).toEqual([
      { method: "GET", path: "/api/collections", json: undefined },
      { method: "GET", path: "/api/users", json: undefined },
      { method: "POST", path: "/api/users", json: { name: "site-render", roles: { "*": "reader" } } },
      { method: "POST", path: "/api/users/site-render/keys", json: { label: "femtocms.php" } },
    ]);
    expect(r.key).toEqual({ id: "k_123", user: "site-render", label: "femtocms.php" });
    // The key goes into the config file only: never into the output.
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(phpText(r)).not.toContain(SECRET);
    expect(phpText(r)).toContain("femtocms keys revoke k_123");
    expect(phpText(r)).toMatch(/outside the web root.*one level up.*femtocms\.php finds it there/s);
  });

  it("reuses an active reader site-render; restores a removed one; refuses one with other roles", async () => {
    const reuse = server({ users: [{ name: "site-render", roles: { "*": "reader" }, removedAt: null }] });
    await run(reuse);
    expect(reuse.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/collections", "GET /api/users", "POST /api/users/site-render/keys"]);
    rmSync(join(dir, "femtocms-config.php"));
    const restore = server({ users: [{ name: "site-render", roles: { news: "editor" }, removedAt: "2026-12-01T00:00:00.000Z" }] });
    await run(restore);
    // Restoring sends the reader table, which replaces the stored one.
    expect(restore.calls.find((c) => c.method === "POST" && c.path === "/api/users")!.json).toEqual({ name: "site-render", roles: { "*": "reader" } });
    rmSync(join(dir, "femtocms-config.php"));
    for (const roles of [{ "*": "editor" }, { "*": "reader", news: "editor" }, { news: "reader" }] as Record<string, string>[]) {
      await expect(run(server({ users: [{ name: "site-render", roles, removedAt: null }] }))).rejects.toThrow(
        `The user "site-render" exists with the roles ${Object.entries(roles).map(([k, v]) => (k === "*" ? v : `${k}=${v}`)).join(",")}. femtocms.php needs a reader key: ` +
          "change it with femtocms users update site-render --roles reader, then run this again",
      );
    }
    expect(existsSync(join(dir, "femtocms-config.php"))).toBe(false);
  });

  it("a Worker older than 0.36.0 (users without roles) is told to upgrade before any user or key is made", async () => {
    const users = [
      { name: "owner", role: "admin", collections: null, removedAt: null },
      { name: "site-render", role: "reader", collections: null, removedAt: null },
    ] as unknown as { name: string; roles: Record<string, string>; removedAt: string | null }[];
    for (const list of [users, users.slice(0, 1)]) {
      const old = server({ users: list });
      await expect(run(old)).rejects.toThrow(
        "This site's Worker is older than 0.36.0 and answers without role tables. Run femtocms upgrade, then run this again",
      );
      expect(old.calls.filter((c) => c.method === "POST")).toEqual([]);
    }
    expect(existsSync(join(dir, "femtocms-config.php"))).toBe(false);
  });

  it("a second run creates no key and leaves the user's files alone; femtocms.php is replaced", async () => {
    await run(server());
    const before = { config: read("femtocms-config.php"), htaccess: read(".htaccess"), cache: read("femtocms-cache/.htaccess") };
    writeFileSync(join(dir, "femtocms.php"), `${PHP_HEADER}\n// an older version\n`);
    const s = server();
    const r = await run(s);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/collections"]);
    expect(r.written).toEqual(["femtocms.php"]);
    expect(r.skipped.map((x) => x.file)).toEqual(["femtocms-config.php", ".htaccess", "femtocms-cache/.htaccess"]);
    expect(r.key).toBeUndefined();
    expect({ config: read("femtocms-config.php"), htaccess: read(".htaccess"), cache: read("femtocms-cache/.htaccess") }).toEqual(before);
    expect(read("femtocms.php")).not.toContain("an older version");
  });

  it("a femtocms-config.php moved one level up counts as existing: no new key, none written beside", async () => {
    await run(server());
    const config = read("femtocms-config.php");
    const up = join(dir, "..", `femtocms-config-${Date.now()}`);
    mkdirSync(up);
    try {
      const site = join(up, "public");
      mkdirSync(site);
      for (const f of ["index.html", "news.html", "femtocms.php"]) writeFileSync(join(site, f), read(f));
      writeFileSync(join(up, "femtocms-config.php"), config);
      const s = server();
      const r = await runPhpCommand({ target: { name: "production", profile: PROFILE }, dir: site, client: s.client });
      expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/collections"]);
      expect(existsSync(join(site, "femtocms-config.php"))).toBe(false);
      expect(r.skipped).toContainEqual({ file: "femtocms-config.php", reason: expect.stringContaining("one level up") });
    } finally {
      rmSync(up, { recursive: true, force: true });
    }
  });

  it("refuses a femtocms.php that is not ours, before writing anything", async () => {
    files({ "femtocms.php": "<?php echo 'mine';" });
    const s = server();
    await expect(run(s)).rejects.toThrow(/femtocms\.php.*not written by femtocms/);
    expect(read("femtocms.php")).toBe("<?php echo 'mine';");
    expect(existsSync(join(dir, "femtocms-config.php"))).toBe(false);
    expect(s.calls).toEqual([]);
  });

  it("an existing .htaccess of the user's stays; .htaccess.femtocms is written beside it and the lines are printed", async () => {
    files({ ".htaccess": "ErrorDocument 404 /404.html\n" });
    const r = await run(server());
    expect(read(".htaccess")).toBe("ErrorDocument 404 /404.html\n");
    expect(r.written).toContain(".htaccess.femtocms");
    expect(r.skipped).toContainEqual({ file: ".htaccess", reason: expect.stringContaining("yours") });
    expect(read(".htaccess.femtocms")).toBe(htaccessFor(r.routes));
    expect(phpText(r)).toContain("RewriteRule ^news/([^/]+)$ femtocms.php?page=news.html&collection=news&key=$1 [B,L]");
  });

  it("the .htaccess: path-style article routes first, then real .html files and folder indexes; static files untouched", async () => {
    const text = htaccessFor([
      { pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html" },
      { pattern: "/%E3%81%8A%E7%9F%A5%E3%82%89%E3%81%9B/{id}.html", collection: "notice", param: "id", page: "blog/post.html" },
    ]);
    expect(text).toContain(`<Files "femtocms-config.php">\n  Require all denied\n</Files>`);
    expect(text).toContain("RewriteEngine On");
    const lines = text.split("\n");
    const news = lines.indexOf("RewriteRule ^news/([^/]+)$ femtocms.php?page=news.html&collection=news&key=$1 [B,L]");
    expect(news).toBeGreaterThan(0);
    // A real file or folder at an article path wins, as with deploy --site.
    expect(lines.slice(news - 2, news)).toEqual(["RewriteCond %{REQUEST_FILENAME} !-f", "RewriteCond %{REQUEST_FILENAME} !-d"]);
    // mod_rewrite matches the decoded path.
    expect(text).toContain("RewriteRule ^お知らせ/([^/]+)\\.html$ femtocms.php?page=blog/post.html&collection=notice&key=$1 [B,L]");
    expect(text).toContain("RewriteCond %{REQUEST_FILENAME} -f\nRewriteRule ^(.+\\.html)$ femtocms.php?page=$1 [B,L]");
    expect(text).toContain("RewriteCond %{REQUEST_FILENAME}/index.html -f\nRewriteRule ^(.*/)?$ femtocms.php?page=$1index.html [B,L]");
    // The visitor's query never reaches ?page= (no QSA): femtocms.php reads ?slug= and ?preview= from the request URI.
    expect(text).not.toContain("QSA");
  });

  it("the .htaccess denies .femtocms/ (the local site with the owner key) at any depth and in any case, before any other rule", () => {
    for (const base of ["/", "/lp/"]) {
      const lines = htaccessFor([{ pattern: `${base}news/{slug}`, collection: "news", param: "slug", page: "news.html" }], base).split("\n");
      const deny = lines.indexOf("RewriteRule (^|/)\\.femtocms(/|$) - [F,NC]");
      expect(deny, base).toBeGreaterThan(lines.indexOf(`RewriteBase ${base}`));
      expect(deny, base).toBeLessThan(lines.findIndex((l) => l.startsWith("RewriteCond")));
      const re = /(^|\/)\.femtocms(\/|$)/i; // the rule's pattern, matched against the path relative to the folder
      for (const path of [".femtocms", ".femtocms/", ".femtocms/local.json", "sub/.femtocms/local.json", ".FemtoCMS/local.json"]) expect(re.test(path), path).toBe(true);
      for (const path of ["femtocms.php", "a.femtocms/x", ".femtocmsx/local.json", "news/.femtocms-notes.html"]) expect(re.test(path), path).toBe(false);
    }
  });

  it("warns not to upload .femtocms/ when the folder has one", async () => {
    expect((await run(server())).warnings).toEqual([]);
    files({ ".femtocms/local.json": "{}" });
    const r = await run(server());
    expect(r.warnings).toEqual([expect.stringMatching(/\.femtocms\/.*owner key.*never upload it/s)]);
    expect(phpText(r).split("\n")[0]).toMatch(/^Warning: .*\.femtocms\//);
  });

  it("a production profile named local is not the local site: it works (the local flag decides, not the name)", async () => {
    expect((await run(server(), "local")).written).toContain("femtocms.php");
  });

  it("refuses the local site and a folder with scan problems", async () => {
    await expect(runPhpCommand({ target: { name: "local", profile: PROFILE, local: true }, dir, client: server().client })).rejects.toThrow(/production/);
    files({ "a.html": `<div data-femtocms-entry="news"></div>` });
    await expect(run(server())).rejects.toThrow(/more than one page/);
    expect(existsSync(join(dir, "femtocms.php"))).toBe(false);
    rmSync(join(dir, "a.html"));
    files({ "my news.html": `<div data-femtocms-entry="news"></div>` });
    rmSync(join(dir, "news.html"));
    await expect(run(server())).rejects.toThrow(/cannot hold/);
    rmSync(join(dir, "my news.html"));
    files({ "a&b.html": `<div data-femtocms-entry="news"></div>` });
    await expect(run(server())).rejects.toThrow(/cannot hold/);
    rmSync(join(dir, "a&b.html"));
    await expect(runPhpCommand({ target: { name: "p", profile: PROFILE }, dir: join(dir, "nope"), client: server().client }))
      .rejects.toThrow(/not a folder/);
  });

  it("the human text lists what was written and skipped and how to upload", async () => {
    const r = await run(server());
    const text = phpText(r);
    expect(text).toContain("Wrote femtocms.php");
    expect(text).toMatch(/Upload/);
    expect(text).toContain("/news/{slug} → news.html");
  });

  describe("--base: the folder served at a subfolder such as https://example.com/lp/", () => {
    const LP_HREFS = { news: "https://example.com/lp/news/{slug}", about: null };
    const runAt = (base: string, s = server({ hrefs: LP_HREFS })) =>
      runPhpCommand({ target: { name: "production", profile: PROFILE }, dir, client: s.client, base });

    it("takes /, or a path with a leading and a trailing slash and safe characters", async () => {
      for (const bad of ["lp", "/lp", "lp/", "//", "/a b/", "/../", "/lp/../x/", "/a%20b/", "/a\"b/", "/lp//x/"]) {
        await expect(runAt(bad), bad).rejects.toThrow(/--base/);
      }
      expect(existsSync(join(dir, "femtocms.php"))).toBe(false);
      await runAt("/lp/");
      await runAt("/clients/lp-2026_a.b~c/", server({ hrefs: { news: "https://example.com/clients/lp-2026_a.b~c/news/{slug}" } }));
    });

    it("writes RewriteBase and article rules relative to the folder", async () => {
      const r = await runAt("/lp/");
      const text = read(".htaccess");
      expect(text).toContain("RewriteEngine On\nRewriteBase /lp/\n");
      expect(text).toContain("RewriteRule ^news/([^/]+)$ femtocms.php?page=news.html&collection=news&key=$1 [B,L]");
      expect(text).not.toContain("^lp/");
      expect(r.base).toBe("/lp/");
      expect(htaccessFor([], "/")).toContain("RewriteBase /\n");
    });

    it("refuses a routed collection whose href path is not under the base, writing nothing", async () => {
      await expect(runAt("/lp/", server({ hrefs: { news: "https://example.com/news/{slug}" } })))
        .rejects.toThrow(/news.*\/news\/\{slug\}.*not under \/lp\//s);
      expect(existsSync(join(dir, "femtocms.php"))).toBe(false);
    });

    it("keeps the config beside femtocms.php: no move-up advice, and a config one level up (inside the web root) is not used", async () => {
      const r = await runAt("/lp/");
      const text = phpText(r);
      expect(text).not.toMatch(/one level up/);
      expect(text).toMatch(/femtocms-config\.php stays beside femtocms\.php.*\.htaccess/s);
      // A config in the parent folder is the root site's business: under a subfolder, femtocms.php does not read it.
      rmSync(join(dir, "femtocms-config.php"));
      const up = join(dir, "..", "femtocms-config.php");
      const had = existsSync(up);
      if (!had) writeFileSync(up, "<?php return [];");
      try {
        const s = server({ hrefs: LP_HREFS });
        const again = await runAt("/lp/", s);
        expect(again.written).toContain("femtocms-config.php");
        expect(s.calls.map((c) => `${c.method} ${c.path}`)).toContain("POST /api/users/site-render/keys");
      } finally {
        if (!had) rmSync(up);
      }
    });
  });

  it("femtocms.php stays PHP 7.4 syntax: none of the 8.x functions or constructs", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "assets", "femtocms.php"), "utf8");
    for (const banned of [/\bstr_(contains|starts_with|ends_with)\(/, /\bmatch\s*\(/, /\?->/, /\)\s*:\s*(never|mixed|static)\b/, /#\[/,
      /function\s+\w+\s*\([^)]*\b\w+\s*\|\s*\w+\s+\$/, /\b(public|private|protected)\s+\w+\s+\$\w+\s*[,)]/, /\bthrow\b/, /[(,]\s*[a-z_]\w*:\s/i]) {
      expect(src, String(banned)).not.toMatch(banned);
    }
  });
});
