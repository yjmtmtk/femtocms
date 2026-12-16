import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEPT_PATH_PATTERNS } from "../../worker/src/site/paths";
import { VERSION } from "../../worker/src/version";
import { WEBHOOK_CRON, WEBHOOK_IDLE_CRON, writeBuildOutput } from "../src/deploy/build-output";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths } from "../src/deploy/site-config";
import { resolveTool, toolRunner } from "../src/deploy/tools";

const site = { workerName: "cafe-cms", d1Id: "11111111-2222-3333-4444-555555555555", bucket: "cafe-cms-media", plan: "free" as const };

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "femtocms-build-output-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const v1 = () => join(root, ".cloudflare", "output", "v1");
const readJson = (rel: string) => JSON.parse(readFileSync(join(v1(), rel), "utf8"));

/** Every file under dir, relative and sorted. */
function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]))
    .sort();
}

describe("writeBuildOutput", () => {
  it("with a site: copies the folder into assets/, binds ASSETS and SITE_ROUTES, and runs the Worker first for kept paths and rendered pages", () => {
    const dir = join(root, "lp");
    mkdirSync(join(dir, "css"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
    writeFileSync(join(dir, "css", "site.css"), "h1{}");
    const routes = [{ pattern: "/news/{slug}", collection: "news", param: "slug" as const, page: "news.html" }];
    writeBuildOutput(root, { ...site, site: { dir, routes, workerFirst: ["/", "/index.html", "/news/*"] } });
    expect(listFiles(join(v1(), "workers", "default", "assets"))).toEqual(["css/site.css", "index.html"]);
    expect(readFileSync(join(v1(), "workers", "default", "assets", "index.html"), "utf8")).toBe("<h1>hi</h1>");
    const config = readJson("workers/default/worker.config.json");
    expect(config.env.ASSETS).toEqual({ type: "assets" });
    expect(config.env.SITE_ROUTES).toEqual({ type: "json", value: routes });
    expect(config.assets).toEqual({
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "404-page",
      runWorkerFirst: [...KEPT_PATH_PATTERNS, "/", "/index.html", "/news/*"],
    });
    // The source folder is left alone.
    expect(listFiles(dir)).toEqual(["css/site.css", "index.html"]);
  });

  it("with a site: dotfiles and dot-folders are not published, except .well-known/", () => {
    const dir = join(root, "lp");
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, ".well-known"), { recursive: true });
    mkdirSync(join(dir, "img"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "x");
    writeFileSync(join(dir, ".env"), "SECRET=1");
    writeFileSync(join(dir, ".DS_Store"), "x");
    writeFileSync(join(dir, ".git", "config"), "x");
    writeFileSync(join(dir, "img", ".hidden.png"), "x");
    writeFileSync(join(dir, ".well-known", "security.txt"), "x");
    writeBuildOutput(root, { ...site, site: { dir, routes: [], workerFirst: [] } });
    expect(listFiles(join(v1(), "workers", "default", "assets"))).toEqual([".well-known/security.txt", "index.html"]);
  });

  it("with a site: the files of femtocms php (its config holds a key) are not published", () => {
    const dir = join(root, "lp");
    mkdirSync(join(dir, "femtocms-cache"), { recursive: true });
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "x");
    writeFileSync(join(dir, "femtocms.php"), "x");
    writeFileSync(join(dir, "femtocms-config.php"), "<?php return ['key' => 'secret'];");
    writeFileSync(join(dir, "femtocms-cache", "a.json"), "x");
    writeFileSync(join(dir, "sub", "femtocms.php"), "x"); // only the folder's top level is femtocms's
    writeBuildOutput(root, { ...site, site: { dir, routes: [], workerFirst: [] } });
    expect(listFiles(join(v1(), "workers", "default", "assets"))).toEqual(["index.html", "sub/femtocms.php"]);
  });

  it("without a site: no assets folder, no ASSETS/SITE_ROUTES bindings and no assets block (as in 0.8.0)", () => {
    writeBuildOutput(root, site);
    expect(existsSync(join(v1(), "workers", "default", "assets"))).toBe(false);
    const config = readJson("workers/default/worker.config.json");
    expect(Object.keys(config.env)).toEqual(["DB", "MEDIA", "SITE_NAME", "PLAN"]);
    expect(config).not.toHaveProperty("assets");
  });

  it("writes config.json naming femtocms as the producer", () => {
    writeBuildOutput(root, site);
    expect(readJson("config.json")).toEqual({ producer: { name: "femtocms", version: VERSION }, buildContext: { isPreview: false } });
  });

  it("writes the worker config with its bindings and the bundled modules (index.js and md2html.wasm)", () => {
    writeBuildOutput(root, site);
    expect(readJson("workers/default/worker.config.json")).toEqual({
      name: "cafe-cms",
      compatibilityDate: COMPATIBILITY_DATE,
      compatibilityFlags: COMPATIBILITY_FLAGS,
      env: {
        DB: { type: "d1", id: site.d1Id },
        MEDIA: { type: "r2", name: "cafe-cms-media" },
        SITE_NAME: { type: "text", value: "cafe-cms" },
        PLAN: { type: "text", value: "free" },
      },
      manifest: { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" }, "md2html.wasm": { type: "wasm" } } },
    });
  });

  it("writes the site's Workers plan as PLAN", () => {
    writeBuildOutput(root, { ...site, plan: "paid" });
    expect(readJson("workers/default/worker.config.json").env.PLAN).toEqual({ type: "text", value: "paid" });
  });

  it("carries the rebuild webhook's minute schedule only when asked (a site with a webhook set)", () => {
    writeBuildOutput(root, { ...site, schedule: WEBHOOK_CRON });
    const config = readJson("workers/default/worker.config.json");
    // The shape cf 1.0's own `cf build` writes for triggers.scheduled({ schedule }).
    expect(config.triggers).toEqual([{ type: "scheduled", schedule: "* * * * *" }]);
    expect(Object.keys(config)).toEqual(["name", "compatibilityDate", "compatibilityFlags", "env", "triggers", "manifest"]);
    writeBuildOutput(root, { ...site, schedule: WEBHOOK_IDLE_CRON });
    expect(readJson("workers/default/worker.config.json").triggers).toEqual([{ type: "scheduled", schedule: "0 0 1 1 *" }]);
    writeBuildOutput(root, site);
    expect(readJson("workers/default/worker.config.json")).not.toHaveProperty("triggers");
  });

  it("copies the bundled worker byte for byte", () => {
    writeBuildOutput(root, site);
    const copied = readFileSync(join(v1(), "workers/default/bundle/index.js"));
    expect(copied.equals(readFileSync(bundledPaths().main))).toBe(true);
    const wasm = readFileSync(join(v1(), "workers/default/bundle/md2html.wasm"));
    expect(wasm.equals(readFileSync(bundledPaths().wasm))).toBe(true);
  });

  it("leaves no stale files when it writes into the same root twice", () => {
    writeBuildOutput(root, site);
    const stale = join(v1(), "workers", "old-worker.txt");
    writeFileSync(stale, "left over");
    writeBuildOutput(root, site);
    expect(existsSync(stale)).toBe(false);
    expect(listFiles(v1())).toEqual([
      "config.json",
      "workers/default/bundle/index.js",
      "workers/default/bundle/md2html.wasm",
      "workers/default/worker.config.json",
    ]);
  });
});

// The check that the hand-written tree matches cf's Build Output Specification. It needs cf 1.x on PATH
// (resolveTool would otherwise fall back to npx, which means a download in a unit test).
const cf = await resolveTool("cf");

describe("cf deploy --prebuilt", () => {
  it.skipIf(cf.command !== "cf")("accepts the tree in a dry run and lists the bindings", async () => {
    writeBuildOutput(root, site);
    const r = await toolRunner(cf)(["deploy", "--prebuilt", "--dry-run"], { cwd: root });
    const text = `${r.stdout}\n${r.stderr}`;
    expect(r.code, text).toBe(0);
    expect(text).toContain("env.DB");
    expect(text).toContain("env.MEDIA");
    expect(text).toContain("env.SITE_NAME");
  }, 60_000);
});
