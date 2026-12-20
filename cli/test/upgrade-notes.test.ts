import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import raw from "../assets/upgrade-notes.json";
import { actionNeededLines, NOTES, NOTES_FROM, notesBetween, productionVersion, type UpgradeNote } from "../src/deploy/upgrade-notes";

const parse = (v: string) => v.split(".").map(Number);
const cmp = (a: string, b: string) => {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
};

/** The `### Action needed` bullets of each `## ` section of CHANGELOG.md, by heading ("Unreleased" or x.y.z). */
function changelogNotes(): Map<string, string[]> {
  const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../CHANGELOG.md"), "utf8");
  const out = new Map<string, string[]>();
  for (const section of text.split(/^## /m).slice(1)) {
    const heading = section.split("\n")[0]!.trim().split(" ")[0]!;
    const at = section.indexOf("### Action needed\n");
    if (at < 0) continue;
    const bullets: string[] = [];
    for (const line of section.slice(at).split("\n").slice(1)) {
      if (line === "" && bullets.length === 0) continue;
      if (!line.startsWith("- ")) break;
      bullets.push(line.slice(2));
    }
    out.set(heading, bullets);
  }
  return out;
}

describe("upgrade notes", () => {
  it("upgrade notes match the CHANGELOG", () => {
    expect(raw.format).toBe(1);
    expect(raw.from).toBe("0.18.0");
    expect(NOTES_FROM).toBe("0.18.0");
    const versions = [...new Set(NOTES.map((n) => n.version))];
    for (const v of versions) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(NOTES.map((n) => n.version)).toEqual([...NOTES.map((n) => n.version)].sort(cmp));
    const log = changelogNotes();
    // The one version without its own heading yet is the Unreleased section (renamed at release).
    const released = versions.filter((v) => log.has(v));
    const unreleased = versions.filter((v) => !log.has(v));
    expect(unreleased.length).toBeLessThanOrEqual(1);
    if (unreleased.length) {
      expect(unreleased[0]).toBe(versions.at(-1));
      expect(NOTES.filter((n) => n.version === unreleased[0]).map((n) => n.text)).toEqual(log.get("Unreleased"));
    } else {
      expect(log.has("Unreleased")).toBe(false);
    }
    for (const v of released) expect(NOTES.filter((n) => n.version === v).map((n) => n.text), v).toEqual(log.get(v));
    for (const [heading] of log) {
      if (heading !== "Unreleased" && cmp(heading, NOTES_FROM) >= 0) expect(versions, heading).toContain(heading);
    }
    expect(NOTES.filter((n) => n.version === "0.18.0")).toHaveLength(5);
    expect(NOTES.filter((n) => n.version === "0.19.0")).toHaveLength(4);
    expect(NOTES.filter((n) => n.version === "0.21.0")).toHaveLength(11);
    for (const n of NOTES) {
      expect(n.render, n.text).toBe(n.text.includes("`femtocms/render`"));
      expect(n.php, n.text).toBe(n.text.includes("femtocms php"));
    }
  });

  it("0.28.0 asks only to drop unknown PATCH properties (submitters keep public files)", () => {
    expect(NOTES.filter((n) => n.version === "0.28.0").map((n) => n.text)).toEqual([
      "`PATCH /api/media/<id>` now refuses properties other than `alt` and `private` (it ignored them). Remove any others from your scripts.",
    ]);
    for (const n of NOTES) expect(n.text).not.toContain("submitter's draft");
  });

  it("0.29.0 says what is true once upgrade printed it: the values are gone and come back from the revisions", () => {
    const [note, ...rest] = NOTES.filter((n) => n.version === "0.29.0").map((n) => n.text);
    expect(rest).toEqual([]);
    expect(note).not.toContain("before you upgrade");
    expect(note).toContain("add the field again (`collections update`), then restore that revision");
  });

  it("notes between two versions", () => {
    const of = (from: string | null) => notesBetween(from, "0.19.0").notes.map((n) => n.version);
    expect(of("0.17.1")).toEqual([...Array(5).fill("0.18.0"), ...Array(4).fill("0.19.0")]);
    expect(of("0.18.0")).toEqual(Array(4).fill("0.19.0"));
    expect(notesBetween("0.15.0", "0.19.0")).toMatchObject({ olderThanNotes: true, unknownFrom: false });
    expect(of("0.15.0")).toHaveLength(9);
    expect(of("0.19.0")).toEqual([]);
    expect(of("0.20.1")).toEqual([]);
    const upTo019 = NOTES.filter((n) => cmp(n.version, "0.19.0") <= 0);
    for (const from of [null, "0.19"]) expect(notesBetween(from, "0.19.0")).toMatchObject({ unknownFrom: true, notes: upTo019 });
    expect(actionNeededLines("0.19.0", "0.19.0")).toEqual([]);

    const lines = actionNeededLines("0.15.0", "0.19.0");
    expect(lines[0]).toBe("Action needed (production ran 0.15.0, now 0.19.0):");
    expect(lines).toContain(`  0.18.0  ${NOTES[3]!.text} [femtocms/render]`);
    expect(lines).toContain(`  0.18.0  ${NOTES[0]!.text}`);
    expect(lines.at(-2)).toBe("A site that uses femtocms/render (your own Worker or Astro project) must be upgraded too: npm install femtocms@0.19.0 there, then deploy it.");
    expect(lines.at(-1)).toBe("Releases before 0.18.0 list what to change only in the CHANGELOG: https://github.com/yjmtmtk/femtocms/blob/main/CHANGELOG.md");
    expect(actionNeededLines(null, "0.19.0")[0]).toBe(
      "Could not read the version production ran before this upgrade; these notes cover every release from 0.18.0:",
    );
  });

  it("a php note adds the PHP hosting line", () => {
    const notes: UpgradeNote[] = [
      { version: "0.20.0", text: "Run `femtocms/render` again.", render: true, php: false },
      { version: "0.20.0", text: "Run femtocms php again.", render: false, php: true },
    ];
    const lines = actionNeededLines("0.19.0", "0.20.0", notes);
    expect(lines.slice(-2)).toEqual([
      "A site that uses femtocms/render (your own Worker or Astro project) must be upgraded too: npm install femtocms@0.20.0 there, then deploy it.",
      "A site served by femtocms php (PHP hosting) must be generated again: run femtocms php --out <dir> with this version, merge .htaccess.femtocms into your .htaccess, and upload femtocms.php and .htaccess.",
    ]);
  });

  it("productionVersion reads x.y.z from GET /api and never throws", async () => {
    const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
    expect(await productionVersion("https://p.test", answer({ version: "0.17.1" }))).toBe("0.17.1");
    expect(await productionVersion("https://p.test/", answer({ version: "0.17" }))).toBeNull();
    expect(await productionVersion("https://p.test", answer({}))).toBeNull();
    expect(await productionVersion("https://p.test", answer({ version: "0.17.1" }, 500))).toBeNull();
    expect(await productionVersion("https://p.test", (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch)).toBeNull();
    const urls: string[] = [];
    await productionVersion("https://p.test/", (async (u: string) => (urls.push(String(u)), Response.json({}))) as unknown as typeof fetch);
    expect(urls).toEqual(["https://p.test/api"]);
  });

  it("productionVersion sends the profile headers (and does not follow a redirect) when it has them, and nothing extra when not", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const spy = (async (_u: string, init?: RequestInit) => (seen.push(init), Response.json({ version: "0.17.1" }))) as unknown as typeof fetch;
    expect(await productionVersion("https://p.test", spy, { "CF-Access-Client-Id": "id" })).toBe("0.17.1");
    expect(new Headers(seen[0]!.headers).get("cf-access-client-id")).toBe("id");
    expect(seen[0]!.redirect).toBe("manual");
    await productionVersion("https://p.test", spy);
    expect(seen[1]!.headers).toBeUndefined();
    expect(seen[1]!.redirect).toBeUndefined();
    // an Access redirect is not a version
    expect(await productionVersion("https://p.test", (async () => new Response(null, { status: 302 })) as unknown as typeof fetch, { "X-A": "1" })).toBeNull();
  });
});
