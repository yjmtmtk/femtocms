import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCollectionInput } from "../../worker/src/core/collection-def";
import { runCheck } from "../src/commands/check";
import {
  APPLICATION_DEFINITION, EVENTS_DEFINITION, FORM_DEFINITION, GUIDE_TOPICS, NEWS_DEFINITION, RESERVATIONS_DEFINITION, guideHtml, guideIndex, guideSite, guideText, type GuideSite,
} from "../src/commands/guide";
import { buildProgram } from "../src/index";
import { VERSION } from "../../worker/src/version";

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

  it("the news guide fits in 40 lines and mentions every step", () => {
    const text = guideText("news", LOCAL);
    expect(lineCount(text)).toBeLessThanOrEqual(40);
    for (const part of [
      "femtocms dev", `Ready on ${SITE}`, "PID", "collections create --file news.json", "entries create news", "--publish", 'data-femtocms="news"',
      'data-femtocms-entry="news"', "femtocms check index.html", "femtocms deploy", ".fcms-item", ".fcms-image",
      ...NEWS_DEFINITION.fields.map((f) => f.name),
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

  it("date and number formats, renames and removals are left to the reference, which the guide names for this version", () => {
    const text = guideText("news", LOCAL);
    expect(text).toContain('"Date formats" and "Number formats" in the reference');
    expect(text).toContain(`renaming or removing a field: "Fields" in https://unpkg.com/femtocms@${VERSION}/docs/reference.md`);
    expect(text).toContain("Read any `Warning: ...` it prints.");
    expect(text).not.toMatch(/data-number-format|allow-remove|media delete/);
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
    expect(text).toMatch(/rendered on the server \(SEO and OGP;/);
    expect(text).toMatch(/Keep the embed\.js tag.*other host/s);
    expect(text).toMatch(/PHP host.*`femtocms php --out <dir>`/s);
    expect(text).toContain(`"href": "https://<site>/news/{slug}"`);
  });

  it("every variant fits in 41 lines", () => {
    for (const site of [LOCAL, DEFAULT, ELSEWHERE, { url: SITE, isLocal: true, otherDefault: { name: "env", url: "https://x.example" } }]) {
      expect(lineCount(guideText("news", site)), JSON.stringify(site)).toBeLessThanOrEqual(41);
    }
  });

  it("the news.json it prints is a valid collection definition, created and later updated with --file", () => {
    const text = guideText("news", LOCAL);
    const jsonLines = text.split("\n").filter((l) => l.trim().startsWith("{"));
    expect(jsonLines).toHaveLength(1);
    const def = JSON.parse(jsonLines[0]!) as unknown;
    expect(def).toEqual(NEWS_DEFINITION);
    expect(() => parseCollectionInput(def, "create")).not.toThrow();
    expect(text).toContain("femtocms collections create --file news.json");
    expect(text).toContain("femtocms collections update news --file news.json");
  });

  it("the guide's HTML passes check, the article page included", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const { list, article } = guideHtml(SITE);
    writeFileSync(join(dir, "index.html"), `<html><body>${list}</body></html>`);
    writeFileSync(join(dir, "news.html"), article);
    const routes: Record<string, unknown> = {
      "/embed.js": "/* embed */",
      "/api/collections/news": { name: "news", fields: NEWS_DEFINITION.fields },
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
    expect(lineCount(text)).toBeLessThanOrEqual(41);
  });

  it("an unknown topic is an error naming the topics", () => {
    expect(GUIDE_TOPICS).toEqual(["news", "form"]);
    expect(() => guideText("nope", LOCAL)).toThrow(/Unknown guide topic "nope".*news, form/);
  });
});

describe("femtocms guide with no topic", () => {
  it("says what each topic is for and where stock and agent boards are", () => {
    const text = guideIndex();
    expect(text).toMatch(/guide news +news or a blog/);
    expect(text).toMatch(/guide form +a contact or application form/);
    expect(text).toMatch(/guide form --attachments +a form with a file/);
    expect(text).toContain("  femtocms guide form --attachments    a form with a file (a CV); the files stay private");
    expect(text).toMatch(/guide form --reservations +bookings with limited seats/);
    expect(text).toMatch(/Stock, points .*"Ledgers"/);
    expect(text).toMatch(/AI agents.*"Users and roles"/);
    expect(text).toContain('Every write takes -m "<why>"; femtocms activity shows who did what and why.');
  });
});

describe("femtocms guide form", () => {
  it("names the submitter role, its collection and its write limits", () => {
    const text = guideText("form", LOCAL);
    expect(text).toContain("femtocms users add contact-form --roles inquiries=submitter");
    expect(text).toContain('femtocms keys create contact-form --label "contact form" --limit 5/minute --limit 100/day');
    expect(text).toMatch(/submitter creates drafts in its collections and reads nothing a visitor cannot/);
    expect(text).toMatch(/spammer can .*never use .*site's quota/s);
  });

  it("form: the site's server posts with the key; a page key is the exception", () => {
    const text = guideText("form", LOCAL);
    // The server reads the site URL from its environment (never a hard-coded localhost); the guide prints the value to set.
    expect(text).toContain("fetch(`${env.FEMTOCMS_URL}/api/inquiries`");
    expect(text).toContain(`FEMTOCMS_URL=${SITE}`);
    expect(text).not.toContain(`fetch("${SITE}`);
    expect(text).toContain("FEMTOCMS_FORM_KEY"); // read from the server's environment
    expect(text).toMatch(/on the site's server/);
    expect(text).toMatch(/Retry-After/); // a server can read it
    expect(text).toMatch(/201.*422.*429/s);
    expect(text).toContain("femtocms guide form --reservations");
    expect(text).toContain("femtocms guide form --attachments");
    expect(text).not.toContain('"Bearer fcms_..."'); // the page no longer carries the key
    expect(text).toMatch(/page with no server may hold the submitter key/);
    expect(text).toContain("entries list inquiries --status draft");
  });

  it("form: the server code answers a 429 without Retry-After without printing null", async () => {
    const text = guideText("form", LOCAL);
    const start = text.indexOf("    async function contact(");
    const code = text.slice(start, text.indexOf("\n    }\n", start) + 6).replace(/^ {4}/gm, "");
    const realFetch = globalThis.fetch;
    const answer = async (headers: Record<string, string>) => {
      globalThis.fetch = (async () => new Response("{}", { status: 429, headers })) as typeof fetch;
      try {
        const contact = new Function(`${code}; return contact;`)() as (r: Request, e: object) => Promise<Response>;
        const req = new Request("https://site.test/contact", { method: "POST", body: new URLSearchParams({ name: "a" }) });
        return await (await contact(req, { FEMTOCMS_URL: "https://cms.test", FEMTOCMS_FORM_KEY: "k" })).text();
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    expect(await answer({ "Retry-After": "42" })).toBe("Too many messages. Try again in 42 seconds.");
    expect(await answer({})).toBe("Too many messages. Please try again later.");
  });

  it("form: the server code sends only the form's own fields, never one a visitor adds", async () => {
    const text = guideText("form", LOCAL);
    const start = text.indexOf("    async function contact(");
    const code = text.slice(start, text.indexOf("\n    }\n", start) + 6).replace(/^ {4}/gm, "");
    const realFetch = globalThis.fetch;
    let sent: unknown;
    globalThis.fetch = (async (_u: unknown, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response("{}", { status: 201 });
    }) as typeof fetch;
    try {
      const contact = new Function(`${code}; return contact;`)() as (r: Request, e: object) => Promise<Response>;
      const body = new URLSearchParams({ name: "a", email: "a@b.c", message: "hi", handled: "true" });
      await contact(new Request("https://site.test/contact", { method: "POST", body }), { FEMTOCMS_URL: "https://cms.test", FEMTOCMS_FORM_KEY: "k" });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(sent).toEqual({ data: { name: "a", email: "a@b.c", message: "hi" } });
    expect(text).toMatch(/To mark an inquiry handled, publish it/);
    expect(text).toContain("`entries publish inquiries <id> -m \"<why>\"`");
  });

  it("reservations: an events collection and a ledger, done the server way", () => {
    const text = guideText("form", LOCAL, { reservations: true });
    const defs = text.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l) as unknown);
    expect(defs).toEqual([EVENTS_DEFINITION, RESERVATIONS_DEFINITION]);
    for (const d of defs) expect(() => parseCollectionInput(d, "create")).not.toThrow();
    expect(RESERVATIONS_DEFINITION.public).toBe(false);
    expect(RESERVATIONS_DEFINITION.fields.find((f) => f.name === "seats")).toMatchObject({ integer: true, balance: { by: "event", min: 0 } });
    expect(text).toMatch(/seats: -n/); // bookings are negative lines
    expect(text).toMatch(/n >= 1 && n <= 4/); // the server's own rule
    expect(text).toContain("res.status === 409"); // full
    expect(text).toContain('if (res.status === 422) return new Response("Please check the form.", { status: 400 });'); // permanent for the same input
    expect(text).toContain("fetch(`${env.FEMTOCMS_URL}/api/reservations`");
    expect(text).toContain("fetch(`${env.FEMTOCMS_URL}/api/reservations?balance=1&filter[event]=");
    expect(text).toContain(`FEMTOCMS_URL=${SITE}`);
    expect(text).not.toContain(`${SITE}/api`);
    expect(text).toContain(".items?.[0]?.seats"); // an error answer does not throw
    expect(text).toMatch(/Turnstile/);
    expect(text).toContain(`femtocms entries create reservations --data '{"event":"<event id>","seats":30}' --publish`);
    expect(text).toContain("--roles reservations=submitter");
    expect(text).toMatch(/--limit 60\/minute --limit 2000\/day/);
    expect(text).toContain("--roles reservations=reader");
    expect(text).toMatch(/never in a page/);
    expect(text).toContain("entries publish reservations"); // confirm
    expect(text).toContain("entries delete reservations"); // cancel
    expect(text).toContain("entries balance reservations");
    expect(text).toContain(`"Ledgers" in https://unpkg.com/femtocms@${VERSION}/docs/reference.md`);
  });

  it("attachments: a private applications collection, a submitter key and the two-step upload", () => {
    const text = guideText("form", LOCAL, { attachments: true });
    const defs = text.split("\n").filter((l) => l.trim().startsWith("{")).map((l) => JSON.parse(l) as unknown);
    expect(defs).toEqual([APPLICATION_DEFINITION]);
    expect(() => parseCollectionInput(defs[0], "create")).not.toThrow();
    expect(APPLICATION_DEFINITION.public).toBe(false);
    expect(text).toContain('"maxSize":10000000');
    expect(text).toContain('"accept":["application/pdf"]');
    expect(text).toContain("femtocms collections create --file applications.json");
    expect(text).toContain("femtocms users add apply-form --roles applications=submitter");
    expect(text).toContain('femtocms keys create apply-form --label "application form" --limit 5/minute --limit 100/day');
    expect(text).toContain("for=applications.cv");
    expect(text).not.toContain("private=1");
    expect(text).toMatch(/cv: id|cv: up\.id/);
    expect(text).toContain("up.status === 413 || up.status === 400");
    expect(text).toContain("Please check the file.");
    expect(text).toContain(`FEMTOCMS_URL=${SITE}`);
    expect(text).not.toContain(`${SITE}/api`);
    expect(text).toMatch(/deleted .*after an hour|after an hour/);
    expect(text).toMatch(/Create the entry right after the upload/);
    expect(text).toContain("media url <cv id>");
    expect(text).toContain("Authorization: Bearer <key>");
    expect(text).toMatch(/never in a page/);
  });

  it("attachments: the server code uploads the raw file, then creates the draft with its id, and answers 413 and 400 as a bad file", async () => {
    const text = guideText("form", LOCAL, { attachments: true });
    const start = text.indexOf("    async function apply(");
    const code = text.slice(start, text.indexOf("\n    }\n", start) + 6).replace(/^ {4}/gm, "");
    const apply = new Function(`${code}; return apply;`)() as (r: Request, e: object) => Promise<Response>;
    const env = { FEMTOCMS_URL: "https://cms.test", FEMTOCMS_APPLY_KEY: "k" };
    const post = (fields: Record<string, string | File>) => {
      const body = new FormData();
      for (const [k, v] of Object.entries(fields)) body.set(k, v);
      return new Request("https://site.test/apply", { method: "POST", body });
    };
    const cv = new File(["%PDF-1.4"], "my cv.pdf", { type: "application/pdf" });
    const realFetch = globalThis.fetch;
    try {
      const calls: { url: string; init: RequestInit }[] = [];
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return url.includes("/api/media") ? new Response(JSON.stringify({ id: "m1" }), { status: 201 }) : new Response("{}", { status: 201 });
      }) as typeof fetch;
      const ok = await apply(post({ name: "a", email: "a@b.c", message: "hi", cv, handled: "true" }), env);
      expect(ok.status).toBe(200);
      expect(calls).toHaveLength(2);
      expect(calls[0]!.url).toBe("https://cms.test/api/media?for=applications.cv&filename=my%20cv.pdf");
      expect(calls[0]!.init.body).toBeInstanceOf(File);
      expect(await (calls[0]!.init.body as File).text()).toBe("%PDF-1.4"); // the raw file, not a form
      expect(new Headers(calls[0]!.init.headers).get("Authorization")).toBe("Bearer k");
      expect(calls[1]!.url).toBe("https://cms.test/api/applications");
      expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ data: { name: "a", email: "a@b.c", message: "hi", cv: "m1" } });

      for (const status of [413, 400]) {
        calls.length = 0;
        globalThis.fetch = (async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response("{}", { status }))) as typeof fetch;
        const res = await apply(post({ name: "a", email: "a@b.c", cv }), env);
        expect([res.status, await res.text(), calls.length]).toEqual([400, "Please check the file.", 1]);
      }
      calls.length = 0;
      const none = await apply(post({ name: "a", email: "a@b.c" }), env);
      expect([none.status, calls.length]).toEqual([400, 0]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("--attachments with another topic is an error, and the two options exclude each other", () => {
    expect(() => guideText("news", LOCAL, { attachments: true })).toThrow("--attachments works with guide form only");
    expect(() => guideText("form", LOCAL, { attachments: true, reservations: true })).toThrow("Choose one of --reservations and --attachments");
    expect(() => guideText("news", LOCAL, { attachments: true, reservations: true })).toThrow("Choose one of --reservations and --attachments");
  });

  it("--reservations with another topic is an error", () => {
    expect(() => guideText("news", LOCAL, { reservations: true })).toThrow("--reservations works with guide form only");
  });

  it("every form guide tells the server to send a User-Agent (Cloudflare answers a default client signature with 403 error code: 1010)", () => {
    for (const variant of [{}, { reservations: true }, { attachments: true }]) {
      const text = guideText("form", LOCAL, variant);
      expect(text, JSON.stringify(variant)).toContain("must send a User-Agent header");
      expect(text, JSON.stringify(variant)).toContain("Python's urllib included");
      expect(text, JSON.stringify(variant)).toContain("`403 error code: 1010`");
    }
  });

  it("warns that a unique field lets a visitor test for a value, and keeps the collection private", () => {
    const text = guideText("form", LOCAL);
    expect(text).toMatch(/`unique`.*test whether a value was already sent/s);
    expect(FORM_DEFINITION.public).toBe(false);
  });

  it("the inquiries.json it prints is a valid collection definition", () => {
    const text = guideText("form", LOCAL);
    const jsonLines = text.split("\n").filter((l) => l.trim().startsWith("{"));
    expect(jsonLines).toHaveLength(1);
    const def = JSON.parse(jsonLines[0]!) as unknown;
    expect(def).toEqual(FORM_DEFINITION);
    expect(() => parseCollectionInput(def, "create")).not.toThrow();
    expect(text).toContain("femtocms collections create --file inquiries.json");
  });

  it("every variant fits in 40 lines, and the commands carry --local when this folder's go elsewhere", () => {
    for (const variant of [{}, { reservations: true }, { attachments: true }]) {
      const reservations = "reservations" in variant;
      for (const site of [LOCAL, DEFAULT, ELSEWHERE]) {
        expect(lineCount(guideText("form", site, variant)), JSON.stringify({ site, variant })).toBeLessThanOrEqual(40);
      }
      const plain = guideText("form", LOCAL, variant);
      expect(plain).not.toContain("--local");
      const text = guideText("form", ELSEWHERE, variant);
      const commands = [...text.matchAll(/femtocms (?:--local )?(?:collections|users|keys|entries) [^\n`]*/g)].map((m) => m[0]);
      expect(commands.length).toBeGreaterThanOrEqual(reservations ? 10 : 4);
      for (const c of commands) expect(c).toMatch(/^femtocms --local /);
      expect(text).toContain("Commands in this folder go to prod (https://cms.example.com) by default; --local keeps them on the local site.");
    }
  });

  it("is listed, and the CLI prints it", async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (out.push(String(chunk)), true));
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    await buildProgram().parseAsync(["node", "femtocms", "guide", "form"]);
    expect(out.join("")).toContain("--roles inquiries=submitter");
    expect(out.join("")).not.toContain("--role ");
    out.length = 0;
    await buildProgram().parseAsync(["node", "femtocms", "guide", "form", "--reservations"]);
    expect(out.join("")).toContain("--roles reservations=reader");
    out.length = 0;
    await buildProgram().parseAsync(["node", "femtocms", "guide", "form", "--attachments"]);
    expect(out.join("")).toContain("for=applications.cv");
    out.length = 0;
    await buildProgram().parseAsync(["node", "femtocms", "guide"]);
    expect(out.join("")).toContain("femtocms guide form");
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
    expect(text).toContain("femtocms --local collections create --file news.json");
    expect(text).toContain("Commands in this folder go to prod (https://cms.example.com) by default");
  });
});
