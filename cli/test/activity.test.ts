import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { activityList, cliTime } from "../src/commands/activity";
import { setExit } from "../src/output";
import { buildProgram } from "../src/index";

interface Call { method: string; path: string; query: Record<string, string> }

/** A fake server that answers every GET /api/activity with `reply` and records each request with its query. */
function server(reply: unknown) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams) });
    if (url.pathname !== "/api/activity") return Response.json({ error: { code: "not_found", message: "no route" } }, { status: 404 });
    return Response.json(reply);
  }) as typeof fetch;
  return { calls, fetchImpl, client: new FemtoClient({ url: "https://cms.test", key: "fcms_x" }, fetchImpl) };
}

const row = (extra: object) => ({
  id: 1, at: "2026-12-17T09:00:00.000Z", action: "entry.publish", targetType: "entry", targetId: "e_000000000001", collection: "news",
  label: "Hello", user: "hana", userId: "u_hana", keyId: "k_1", connection: "claude.ai", message: null, detail: null, ...extra,
});

describe("cliTime", () => {
  const now = new Date("2026-12-17T00:00:00Z");
  it("turns <n>m|h|d|w into the ISO time that long before now", () => {
    expect(cliTime("1d", now)).toBe("2026-12-16T00:00:00.000Z");
    expect(cliTime("30m", now)).toBe("2026-12-16T23:30:00.000Z");
    expect(cliTime("12h", now)).toBe("2026-12-16T12:00:00.000Z");
    expect(cliTime("2w", now)).toBe("2026-12-03T00:00:00.000Z");
  });
  it("leaves anything else as typed (the server checks it)", () => {
    expect(cliTime("2026-12-01", now)).toBe("2026-12-01");
    expect(cliTime("2026-12-17T09:00:00+09:00", now)).toBe("2026-12-17T09:00:00+09:00");
    expect(cliTime("1y", now)).toBe("1y");
    expect(cliTime("d", now)).toBe("d");
    expect(cliTime("99999999w", now)).toBe("99999999w"); // beyond the range of a Date: the server says why
  });
});

describe("activity command", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.stubEnv("FEMTOCMS_URL", "https://cms.test");
    vi.stubEnv("FEMTOCMS_KEY", "fcms_x");
    setExit((code) => {
      throw new Error(`exit ${code}`);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    setExit((code) => process.exit(code));
  });
  const run = (...args: string[]) => buildProgram().parseAsync(["node", "femtocms", ...args]);
  const page = (items: unknown[], more?: number) => ({ items, limit: 50, offset: 0, hasMore: more !== undefined, ...(more !== undefined && { nextOffset: more }) });

  it("activity sends the filters it is given, and only those", async () => {
    const s = server(page([]));
    await activityList(s.client, {}, new Date("2026-12-17T00:00:00Z"));
    expect(s.calls).toEqual([{ method: "GET", path: "/api/activity", query: {} }]);
    await activityList(s.client, { since: "1d", user: "hana", action: "entry.", limit: "20" }, new Date("2026-12-17T00:00:00Z"));
    expect(s.calls[1]!.query).toEqual({ since: "2026-12-16T00:00:00.000Z", user: "hana", action: "entry.", limit: "20" });
    await activityList(s.client, { since: "2026-12-01", until: "12h", collection: "news", target: "e_000000000001", offset: "50" }, new Date("2026-12-17T00:00:00Z"));
    expect(s.calls[2]!.query).toEqual({ since: "2026-12-01", until: "2026-12-16T12:00:00.000Z", collection: "news", target: "e_000000000001", offset: "50" });

    vi.stubGlobal("fetch", s.fetchImpl);
    await run("activity", "--user", "hana", "--action", "entry.", "--limit", "20", "--since", "2026-12-01");
    expect(s.calls[3]!.query).toEqual({ since: "2026-12-01", user: "hana", action: "entry.", limit: "20" });
  });

  it("human output: at, user, via, action, target; (none); More: --offset; --json as is", async () => {
    const reply = page(
      [
        row({}),
        row({ id: 2, action: "user.add", targetType: "user", targetId: "u_ken", collection: null, label: "ken", connection: null, keyId: null }),
        row({ id: 3, action: "webhook.clear", targetType: "site", targetId: null, collection: null, label: null, user: null, userId: null, keyId: null, connection: null }),
        row({ id: 4, action: "key.revoke", targetType: "key", targetId: "k_9", collection: null, label: null }),
        row({ id: 5, label: "Evil\u001b[31m red\u0007" }),
        row({ id: 6, message: "価格を修正", connection: null, keyId: null }),
        row({ id: 7, message: "bad\u001b[31m why\u0007" }),
      ],
      50,
    );
    const s = server(reply);
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("activity");
    const lines = out.join("").split("\n");
    expect(lines[0]).toMatch(/^at\s+user\s+via\s+action\s+target\s+message$/);
    expect(lines[1]).toMatch(/^2026-12-17T09:00:00.000Z\s+hana\s+claude\.ai\s+entry\.publish\s+news\/Hello\s+-$/);
    expect(lines[2]).toMatch(/^2026-12-17T09:00:00.000Z\s+hana\s+-\s+user\.add\s+ken\s+-$/);
    expect(lines[3]).toMatch(/^2026-12-17T09:00:00.000Z\s+-\s+-\s+webhook\.clear\s+-\s+-$/);
    expect(lines[4]).toMatch(/\s+key\.revoke\s+k_9\s+-$/);
    expect(lines[5]).toMatch(/\s+news\/Evil red\s+-$/); // control characters and escape sequences from the server are not printed
    expect(lines[6]).toMatch(/\s+entry\.publish\s+news\/Hello\s+価格を修正$/); // the why; a contributor's rows have no connection
    expect(lines[7]).toMatch(/\s+news\/Hello\s+bad why$/); // control characters in a message are not printed
    expect(lines[8]).toBe("More: --offset 50");
    expect(lines).toHaveLength(10); // and the final newline

    out.length = 0;
    vi.stubGlobal("fetch", server(page([])).fetchImpl);
    await run("activity");
    expect(out.join("")).toBe("(none)\n");

    out.length = 0;
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("--json", "activity");
    expect(JSON.parse(out.join(""))).toEqual(reply);
  });

  it("activity sends after only when given, and with offset both (the server refuses)", async () => {
    const s = server(page([]));
    await activityList(s.client, { after: "12" }, new Date("2026-12-17T00:00:00Z"));
    expect(s.calls[0]!.query).toEqual({ after: "12" });
    await activityList(s.client, { after: 0 });
    expect(s.calls[1]!.query).toEqual({ after: "0" });
    await activityList(s.client, { after: "12", offset: "5" });
    expect(s.calls[2]!.query).toEqual({ after: "12", offset: "5" });
    await activityList(s.client, {});
    expect(s.calls[3]!.query).toEqual({});

    vi.stubGlobal("fetch", s.fetchImpl);
    await run("activity", "--after", "12", "--limit", "5");
    expect(s.calls[4]!.query).toEqual({ after: "12", limit: "5" });
  });

  it("after mode: rows as given, then Next: --after <id>; (none) keeps your place; --json as is", async () => {
    const afterPage = (items: unknown[], nextAfter: number, hasMore: boolean) => ({ items, limit: 50, after: 12, nextAfter, hasMore });
    const two = [row({ id: 13, action: "entry.create" }), row({ id: 40, action: "entry.publish", label: "Second" })];

    let s = server(afterPage(two, 40, false));
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("activity", "--after", "12");
    let lines = out.join("").split("\n");
    expect(lines[0]).toMatch(/^at\s+user\s+via\s+action\s+target\s+message$/);
    expect(lines[1]).toMatch(/\s+entry\.create\s+news\/Hello\s+-$/);
    expect(lines[2]).toMatch(/\s+entry\.publish\s+news\/Second\s+-$/);
    expect(lines[3]).toBe("Next: --after 40");
    expect(lines).toHaveLength(5);
    expect(out.join("")).not.toContain("More:");

    out.length = 0;
    s = server(afterPage(two, 40, true));
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("activity", "--after", "12");
    lines = out.join("").split("\n");
    expect(lines[3]).toBe("Next: --after 40 (more waiting: run it again now)");
    expect(out.join("")).not.toContain("More:");

    out.length = 0;
    s = server(afterPage([], 12, false));
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("activity", "--after", "12");
    expect(out.join("")).toBe("(none)\nNext: --after 12\n");

    out.length = 0;
    const reply = afterPage(two, 40, true);
    vi.stubGlobal("fetch", server(reply).fetchImpl);
    await run("--json", "activity", "--after", "12");
    expect(JSON.parse(out.join(""))).toEqual(reply);
  });

  it("is described for people and AI", () => {
    const cmd = buildProgram().commands.find((c) => c.name() === "activity")!;
    expect(cmd.description()).toBe("Show what happened on the site and who did it, newest first, or since a row with --after (what your role may read)");
    const help = (flag: string) => cmd.options.find((o) => o.long === flag)!.description;
    expect(help("--since")).toBe("ISO time, or a duration before now: 30m, 12h, 7d, 2w");
    expect(help("--after")).toBe("Show what happened after this row id, oldest first (the Next: --after value of your last look; 0 = from the oldest row kept)");
    expect(help("--action")).toBe("e.g. entry.publish, or entry. for every entry action");
    expect(cmd.options.map((o) => o.long)).toEqual(["--since", "--until", "--user", "--action", "--collection", "--target", "--limit", "--offset", "--after"]);
  });
});
