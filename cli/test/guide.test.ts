import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCollectionInput } from "../../worker/src/core/collection-def";
import { runCheck } from "../src/commands/check";
import { GUIDE_TOPICS, guideHtml, guideSite, guideText, type GuideSite } from "../src/commands/guide";
import { buildProgram } from "../src/index";
import { PRESETS } from "../src/presets";

const SITE = "http://127.0.0.1:8787";
const LOCAL: GuideSite = { url: SITE, isLocal: true };
const DEFAULT: GuideSite = { url: SITE, isLocal: false };
const ELSEWHERE: GuideSite = { url: SITE, isLocal: true, otherDefault: { name: "prod", url: "https://cms.example.com" } };

let dir: string;
let savedXdg: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "femtocms-guide-"));
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(dir, "config");
});
afterEach(() => {
  vi.restoreAllMocks();
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(dir, { recursive: true, force: true });
});

const lineCount = (text: string) => text.trimEnd().split("\n").length;
/** The femtocms commands that talk to the site (collections, entries) in the guide. */
const siteCommands = (text: string) => [...text.matchAll(/femtocms (?:--local )?(?:collections|entries) [^\n`]*/g)].map((m) => m[0]);

/** A `.femtocms/local.json` in `dir` (the local site `femtocms dev` sets up), optionally linked to production. */
function localSite(production?: string): void {
  mkdirSync(join(dir, ".femtocms"), { recursive: true });
  const state = { version: 1, d1Id: "d1", key: "fcms_admin_x", port: 8790, ...(production ? { production } : {}) };
  writeFileSync(join(dir, ".femtocms", "local.json"), JSON.stringify(state));
}

function saveProfile(name: string, url: string): void {
  mkdirSync(join(dir, "config", "femtocms"), { recursive: true });
  writeFileSync(join(dir, "config", "femtocms", "config.json"), JSON.stringify({ profiles: { [name]: { url, key: "k" } } }));
}

describe("femtocms guide", () => {
  it("the guide says how to change many entries", () => {
    expect(guideText("news", LOCAL)).toContain(
      "To change many entries: entries list --json (follow nextOffset), compute the new values once, then entries batch <collection> --file items.json.",
    );
  });

  it("the news guide fits in 60 lines and mentions every step", () => {
    const text = guideText("news", LOCAL);
    expect(lineCount(text)).toBeLessThanOrEqual(60);
    for (const part of [
      "femtocms dev", `Ready on ${SITE}`, "PID", "--preset news", "entries create news", "--publish", 'data-femtocms="news"',
      'data-femtocms-entry="news"', "femtocms check index.html", "femtocms deploy", ".fcms-item", ".fcms-image",
      ...PRESETS.news!.fields.map((f) => f.name),
    ]) {
      expect(text, part).toContain(part);
    }
  });

  it("publishing on the local site is fine; the approval rule is for the live site", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain("Publishing on the local site is fine (nobody else sees it); on the live site, publish only after the person approves the preview (`femtocms preview news <id>`).");
  });

  it("news already in the page moves into femtocms with its original date", () => {
    const text = guideText("news", LOCAL);
    expect(text).toMatch(/already lists news in its HTML.*original date \(--published-at .*\+09:00\).*then replace the static markup/);
  });

  it("news guide mentions file fields for PDFs and <a data-field>", () => {
    const text = guideText("news", LOCAL);
    expect(text).toMatch(/PDF.*`file` field.*`image` takes images only/);
    expect(text).toContain('<a data-field="');
    expect(text).toContain(".fcms-file");
  });

  it("the guide says what a template <a data-field> gets: the href and the file name, the size from its own span", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain('<span data-field="brochure.size"></span>');
    // The class and the size come only with the built-in markup, not with a template's own <a>.
    expect(text).not.toMatch(/<a data-field="brochure"><\/a>: a link with the file name and size/);
  });

  it("the HTML sets the site's time zone on <html>, since a server render uses UTC", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain('<html lang="ja" data-time-zone="Asia/Tokyo">');
    expect(text).toMatch(/site's own time zone to the existing <html> tag.*UTC/);
  });

  it("mentions data-date-format next to the time zone advice", () => {
    const text = guideText("news", LOCAL);
    expect(text).toMatch(/data-time-zone="Asia\/Tokyo">.*day off\. To shape dates, add data-date-format there too, e\.g\. data-date-format="yyyy\.MM\.dd"/);
    expect(text).toContain("case-sensitive: yyyy and dd are lowercase");
  });

  it("puts data-number-format on the price's own element and warns that an outer one covers every number", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain('yyyy and dd are lowercase). Numbers show as stored (9570). For a price, put the format on the price\'s own element: <span data-field="price" data-number-format="currency:JPY"> (￥9,570), or data-number-format="number" (9,570).');
    expect(text).toContain("A format on the list, the article or <html> applies to every number there (a year or a stock count too), and a field cannot switch it off (an empty value falls back), so do not put a currency there.");
    expect(text).not.toMatch(/data-number-format[^.]*to the element or <html>/);
  });

  it("the guide covers safe renames, removals, warnings, re-uploads and deleting media in use", () => {
    const text = guideText("news", LOCAL);
    // A rename moves the values; the pages that name the old field are the AI's to update, then check.
    expect(text).toMatch(/renamedFrom.*values move.*after a rename, update the pages.*femtocms check/is);
    // Why title matters, and what to do when a collection has none.
    expect(text).toContain('The page title and og:title read a field named `title`: in a collection without one, rename the headline field to `title` with `"renamedFrom": "<old name>"`.');
    // Removing a field that holds values is refused unless confirmed; the values stay stored.
    expect(text).toMatch(/--allow-remove <field>.*values stay stored/is);
    // Warnings come back on stderr as `Warning: ...` and are worth reading.
    expect(text).toMatch(/no `title` field.*public cannot see.*`Warning: \.\.\.`/is);
    // The same file uploaded again is the existing item, not a copy.
    expect(text).toMatch(/uploading the same file again is safe.*existing item.*--new/is);
    // Deleting media that entries use is refused unless forced.
    expect(text).toMatch(/media delete <id\.\.\.>.*refuses files that entries use.*--force/is);
  });

  it("the guide says how to write links and that a single newline is a line break", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain("write links as `[text](url)` or `<url>`; a single newline is a line break");
  });

  it("commands run as npx femtocms when it is not installed", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain("`npx femtocms dev` when femtocms is not installed, and the same for every command below");
  });

  it("dev is stopped by the PID it prints, never by name", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain("Stop it by the PID it prints (`kill <pid>`) or with Ctrl-C in its terminal, not by name");
    expect(text).not.toContain("SIGTERM");
  });

  it("the publish step says an AI may deploy, and that only sign-in and R2 need a person", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain("only the first Cloudflare sign-in (browser approval) and enabling R2 (payment method in the dashboard) need a person");
    expect(text).toContain("When the person wants the site live, run `femtocms deploy`");
    expect(text).toContain("prints the API URL and the owner key");
    expect(text).not.toMatch(/do not run it yourself|A person publishes|admin key/);
  });

  it("the publish step covers serving the page from the Worker (--site) and keeps embed.js for other hosts", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain("`femtocms deploy --site <dir>`");
    expect(text).toContain("`femtocms dev --site <dir>`");
    expect(text).toMatch(/rendered on the server \(SEO and OGP\)/);
    expect(text).toMatch(/Keep the embed\.js tag.*other host/s);
    expect(text).toMatch(/PHP host.*`femtocms php --out <dir>`/s);
    expect(text).toContain(`"href": "https://<site>/news/{slug}"`);
  });

  it("every variant fits in 60 lines", () => {
    for (const site of [LOCAL, DEFAULT, ELSEWHERE, { url: SITE, isLocal: true, otherDefault: { name: "env", url: "https://x.example" } }]) {
      expect(lineCount(guideText("news", site)), JSON.stringify(site)).toBeLessThanOrEqual(60);
    }
  });

  it("the news.json it prints is a valid update that keeps every preset field", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain("replaces the field list");
    const jsonLines = text.split("\n").filter((l) => l.trim().startsWith("{"));
    expect(jsonLines).toHaveLength(1);
    const def = JSON.parse(jsonLines[0]!) as { fields: { name: string }[] };
    expect(() => parseCollectionInput(def, "update")).not.toThrow();
    for (const field of PRESETS.news!.fields) expect(def.fields).toContainEqual(field);
    expect(def.fields).toContainEqual({ name: "category", type: "select", options: ["Event", "Menu"] });
    expect(text).toContain("femtocms collections update news --file news.json");
  });

  it("the guide's HTML passes check, the article page included", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const { list, article } = guideHtml(SITE);
    writeFileSync(join(dir, "index.html"), `<html><body>${list}</body></html>`);
    writeFileSync(join(dir, "news.html"), article);
    const routes: Record<string, unknown> = {
      "/embed.js": "/* embed */",
      "/api/collections/news": { name: "news", fields: PRESETS.news!.fields },
      "/api/news?limit=1": { items: [{ id: "e_1", slug: "a" }] },
    };
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const body = url.origin === SITE ? routes[url.pathname + url.search] : undefined;
      if (body === undefined) return new Response("{}", { status: 404 });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const r = await runCheck([join(dir, "index.html")], { fetchImpl });
    expect(r.checks.filter((c) => c.level === "error")).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checks).toContainEqual({ level: "ok", file: "news.html", message: 'Collection "news" found' });
    expect(r.checks.filter((c) => c.message.includes("was removed in femtocms 0.4.0"))).toEqual([]);
  });

  it("the guide article links the previous and next entries with lists nested in its template (no data-prevnext)", () => {
    const { article } = guideHtml(SITE);
    expect(article).toContain('<div data-femtocms-entry="news" data-document-title>');
    expect(article).toContain('data-filter="publishedAt[lt]={publishedAt}"');
    expect(article).toContain('data-filter="publishedAt[gt]={publishedAt}"');
    expect(article).toContain('data-href="news.html?slug={slug}"');
    expect(article).toContain('<article class="fcms-entry">');
    expect(article).not.toContain("data-prevnext");
    const text = guideText("news", LOCAL);
    expect(text).not.toMatch(/prevnext|fcms-prev|fcms-next/);
    expect(text).toContain("Article: article.fcms-entry > h1.fcms-title, time.fcms-date, div.fcms-body");
  });

  it("the guide uses the given site URL", () => {
    const local = guideText("news", { url: "http://127.0.0.1:9999", isLocal: true });
    expect(local).toContain("http://127.0.0.1:9999/embed.js");
    expect(local).not.toContain("replace it");
    expect(guideText("news", { url: "http://127.0.0.1:9999", isLocal: false })).toContain("replace it");
  });

  it("commands carry --local when this folder's commands go elsewhere by default", () => {
    const plain = guideText("news", LOCAL);
    expect(plain).not.toContain("--local");
    expect(siteCommands(plain).length).toBeGreaterThanOrEqual(3);

    const text = guideText("news", ELSEWHERE);
    const commands = siteCommands(text);
    expect(commands.length).toBeGreaterThanOrEqual(3);
    for (const c of commands) expect(c).toMatch(/^femtocms --local /);
    expect(text).toContain("Commands in this folder go to prod (https://cms.example.com) by default; --local keeps them on the local site.");
    expect(lineCount(text)).toBeLessThanOrEqual(60);
  });

  it("an unknown topic is an error naming the topics", () => {
    expect(GUIDE_TOPICS).toEqual(["news"]);
    expect(() => guideText("nope", LOCAL)).toThrow(/Unknown guide topic "nope".*news/);
  });
});

describe("guideSite", () => {
  it("no local site: the default URL, not local", () => {
    expect(guideSite(dir, {})).toEqual({ url: SITE, isLocal: false });
  });

  it("a local site that is the default connection: plain commands", () => {
    localSite();
    expect(guideSite(dir, {})).toEqual({ url: "http://127.0.0.1:8790", isLocal: true });
  });

  it("a local site linked to production after deploy: commands go to production by default", () => {
    localSite("prod");
    saveProfile("prod", "https://cms.example.com");
    expect(guideSite(dir, {})).toEqual({
      url: "http://127.0.0.1:8790",
      isLocal: true,
      otherDefault: { name: "prod", url: "https://cms.example.com" },
    });
  });

  it("the environment wins over the local site", () => {
    localSite();
    expect(guideSite(dir, { FEMTOCMS_URL: "https://env.example", FEMTOCMS_KEY: "k" }).otherDefault).toEqual({
      name: "env",
      url: "https://env.example",
    });
  });

  it("a default connection that cannot be resolved still sends commands to --local", () => {
    localSite("gone"); // linked to a profile that is not saved
    const site = guideSite(dir, {});
    expect(site).toEqual({ url: "http://127.0.0.1:8790", isLocal: true, otherDefault: {} });
    const text = guideText("news", site);
    for (const c of siteCommands(text)) expect(c).toMatch(/^femtocms --local /);
  });

  it("the environment is named, since --local cannot override it", () => {
    const text = guideText("news", { url: SITE, isLocal: true, otherDefault: { name: "env", url: "https://env.example" } });
    expect(text).toContain("FEMTOCMS_URL and FEMTOCMS_KEY");
    expect(text).toContain("https://env.example");
  });

  it("the CLI prints the --local variant in a folder linked to production", async () => {
    localSite("prod");
    saveProfile("prod", "https://cms.example.com");
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
    await buildProgram().parseAsync(["node", "femtocms", "guide", "news"]);
    const text = out.join("");
    expect(text).toContain("http://127.0.0.1:8790/embed.js");
    expect(text).toContain("femtocms --local collections create --preset news");
    expect(text).toContain("Commands in this folder go to prod (https://cms.example.com) by default");
  });
});
