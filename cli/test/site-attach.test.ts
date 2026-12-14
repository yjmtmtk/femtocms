import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEPT_PATH_PATTERNS } from "../../worker/src/site/paths";
import { assertSiteKept, chooseSite, collectionsAt, prepareStatic } from "../src/site/attach";

let proj: string;
beforeEach(() => {
  proj = mkdtempSync(join(tmpdir(), "femtocms-attach-"));
  mkdirSync(join(proj, "lp"));
  mkdirSync(join(proj, "sub"));
});
afterEach(() => rmSync(proj, { recursive: true, force: true }));

describe("chooseSite", () => {
  it("--site <dir> is resolved from the cwd and remembered relative to the project folder", () => {
    expect(chooseSite({ flag: "../lp", cwd: join(proj, "sub"), projectDir: proj })).toEqual({ dir: join(proj, "lp"), remember: "lp", detach: false });
  });

  it("--site none detaches and forgets", () => {
    expect(chooseSite({ flag: "none", cwd: proj, projectDir: proj, remembered: "lp" })).toEqual({ dir: null, remember: null, detach: true });
  });

  it("no flag: the remembered folder, unchanged; nothing remembered: no site", () => {
    expect(chooseSite({ cwd: join(proj, "sub"), projectDir: proj, remembered: "lp" })).toEqual({ dir: join(proj, "lp"), remember: undefined, detach: false });
    expect(chooseSite({ cwd: proj, projectDir: proj })).toEqual({ dir: null, remember: undefined, detach: false });
  });

  it("a folder that does not exist (given or remembered) stops with what to pass", () => {
    expect(() => chooseSite({ flag: "nope", cwd: proj, projectDir: proj })).toThrow(/nope.*does not exist/);
    writeFileSync(join(proj, "file.html"), "x");
    expect(() => chooseSite({ flag: "file.html", cwd: proj, projectDir: proj })).toThrow(/not a folder/);
    expect(() => chooseSite({ cwd: proj, projectDir: proj, remembered: "gone" })).toThrow(/gone.*missing.*--site <dir>.*--site none/s);
  });

  it("without a project folder (upgrade run elsewhere) a given folder is used but not remembered", () => {
    expect(chooseSite({ flag: "lp", cwd: proj })).toEqual({ dir: join(proj, "lp"), remember: undefined, detach: false });
  });
});

describe("assertSiteKept", () => {
  it("refuses a deploy without a folder when production serves a site", () => {
    expect(() => assertSiteKept(true, { dir: null, detach: false }, "cafe")).toThrow(
      /Production "cafe" serves a site.*take the site down.*--site <dir>.*--site none/s,
    );
  });
  it("passes with a folder, with --site none, or when production serves no site", () => {
    assertSiteKept(true, { dir: "/x", detach: false }, "cafe");
    assertSiteKept(true, { dir: null, detach: true }, "cafe");
    assertSiteKept(false, { dir: null, detach: false }, "cafe");
  });
});

describe("prepareStatic", () => {
  it("scans the folder into the Build Output site", () => {
    writeFileSync(join(proj, "lp", "news.html"), `<div data-femtocms-entry="news"></div>`);
    expect(prepareStatic(join(proj, "lp"), [{ name: "news", kind: "list", href: "https://x.test/news/{slug}" }])).toEqual({
      dir: join(proj, "lp"),
      routes: [{ pattern: "/news/{slug}", collection: "news", param: "slug", page: "news.html" }],
      workerFirst: ["/news", "/news/*"],
    });
  });
  it("warns, without stopping, when a routed collection's href points at this machine: canonical URLs would name it", () => {
    writeFileSync(join(proj, "lp", "news.html"), `<div data-femtocms-entry="news"></div>`);
    for (const host of ["127.0.0.1:8787", "localhost:8787", "[::1]:8787"]) {
      const logs: string[] = [];
      const out = prepareStatic(join(proj, "lp"), [{ name: "news", kind: "list", href: `http://${host}/news/{slug}` }], (m) => logs.push(m));
      expect(out.routes).toHaveLength(1);
      expect(logs, host).toEqual([expect.stringMatching(new RegExp(`Collection "news".*http://${host.replace(/[.[\]]/g, "\\$&")}/news/\\{slug\\}.*canonical`))]);
    }
    const quiet: string[] = [];
    prepareStatic(join(proj, "lp"), [{ name: "news", kind: "list", href: "https://x.test/news/{slug}" }, { name: "other", kind: "list", href: "http://localhost/o/{slug}" }], (m) => quiet.push(m));
    expect(quiet).toEqual([]); // only routed collections: "other" has no article page
  });

  it("problems stop it, each on its own line", () => {
    writeFileSync(join(proj, "lp", "embed.js"), "x");
    writeFileSync(join(proj, "lp", "api.html"), "x");
    expect(() => prepareStatic(join(proj, "lp"), [])).toThrow(/cannot be attached:\n {2}- api\.html: .*\n {2}- embed\.js: /s);
  });
  it("the kept paths are not in workerFirst (writeBuildOutput puts them first)", () => {
    writeFileSync(join(proj, "lp", "index.html"), `<div data-femtocms="news"></div>`);
    expect(prepareStatic(join(proj, "lp"), []).workerFirst.some((p) => KEPT_PATH_PATTERNS.includes(p))).toBe(false);
  });
});

describe("reading production", () => {
  const fetchOf = (routes: Record<string, () => Response>) => {
    const calls: string[] = [];
    const fn = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      const hit = routes[new URL(url).pathname];
      if (!hit) throw new TypeError("fetch failed");
      return hit();
    }) as unknown as typeof fetch;
    return { fn, calls };
  };

  it("collectionsAt lists name, kind and href with the key", async () => {
    const f = fetchOf({
      "/api/collections": () => Response.json({ items: [{ name: "news", kind: "list", href: "https://x.test/news/{slug}", fields: [] }, { name: "about", kind: "single", fields: [] }] }),
    });
    expect(await collectionsAt({ url: "https://a.test", key: "fcms_k" }, f.fn)).toEqual([
      { name: "news", kind: "list", href: "https://x.test/news/{slug}" },
      { name: "about", kind: "single", href: null },
    ]);
  });
});
