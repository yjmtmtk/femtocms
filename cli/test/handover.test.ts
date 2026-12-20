import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { keysCreate } from "../src/commands/admin";
import { handoverMessage, isWebsiteUrl, type HandoverRole } from "../../worker/src/core/handover";
import { setExit } from "../src/output";
import { buildProgram } from "../src/index";
import { VERSION } from "../../worker/src/version";

const OWNER_KEY = "fcms_OWNEROWNEROWNEROWNEROWNEROWNER12";
const NEW_KEY = "fcms_NEWNEWNEWNEWNEWNEWNEWNEWNEWNEWN";

const URL_ = "https://cms.example.com";
const input = (role: HandoverRole, over: Partial<Parameters<typeof handoverMessage>[0]> = {}) => ({
  siteName: "Cafe Demo", userName: "Hana", url: URL_, key: NEW_KEY, role, version: "9.8.7", ...over,
});
const ROLE_LINES: Record<HandoverRole, string> = {
  contributor: "Contributors write drafts and request a review; an editor, manager or admin publishes.",
  editor: "Editors write, publish and unpublish entries.",
  manager: "Managers write, publish and unpublish entries, add and remove managers, editors and contributors, and empty the trash.",
  admin: "Admins also change collections and manage every user and key (the owner's keys: the owner only).",
};

describe("handoverMessage", () => {
  it("is exactly the short client-neutral note, for a contributor with a website", () => {
    expect(handoverMessage(input("contributor", { website: "https://cafe.example.com" }))).toBe(
      [
        'You have a key for the femtocms CMS "Cafe Demo", as Hana (contributor).',
        "CMS:     https://cms.example.com",
        "Website: https://cafe.example.com   (its pages show the CMS content)",
        `Key:     ${NEW_KEY}`,
        "How to use it (MCP, HTTP API or CLI; use what your environment supports):",
        "  https://unpkg.com/femtocms@9.8.7/docs/reference.md",
        ROLE_LINES.contributor,
        "Keep this key private.",
      ].join("\n"),
    );
  });

  it("has the exact role line for every role, and no Website line without a website", () => {
    for (const role of ["contributor", "editor", "manager", "admin"] as const) {
      const lines = handoverMessage(input(role)).split("\n");
      expect(lines).toEqual([
        `You have a key for the femtocms CMS "Cafe Demo", as Hana (${role}).`,
        `CMS:     ${URL_}`,
        `Key:     ${NEW_KEY}`,
        "How to use it (MCP, HTTP API or CLI; use what your environment supports):",
        "  https://unpkg.com/femtocms@9.8.7/docs/reference.md",
        ROLE_LINES[role],
        "Keep this key private.",
      ]);
      expect(lines.some((l) => l.startsWith("Website:"))).toBe(false);
    }
  });

  it("isWebsiteUrl accepts absolute http(s) URLs with a host only", () => {
    for (const ok of ["https://cafe.example.com", "http://localhost:8080"]) expect(isWebsiteUrl(ok), ok).toBe(true);
    for (const bad of ["ftp://x", "cafe.example.com", "https://", ""]) expect(isWebsiteUrl(bad), bad).toBe(false);
  });

  it("uses the version it is given in the docs URL", () => {
    expect(handoverMessage(input("editor", { version: "1.2.3" }))).toContain("https://unpkg.com/femtocms@1.2.3/docs/reference.md");
  });

  it("names no client and holds the new key once", () => {
    for (const role of ["contributor", "editor", "manager", "admin"] as const) {
      const m = handoverMessage(input(role, { website: "https://cafe.example.com" }));
      expect(m).not.toMatch(/Claude Code|claude mcp add|--transport|Authorization: Bearer/i);
      expect(m.split(NEW_KEY)).toHaveLength(2);
      expect(m).not.toContain(OWNER_KEY);
    }
  });
});

describe("keys create --invite", () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(String(s)), true)) as never);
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

  const users = [
    { id: "u_owner", name: "owner", role: "admin", removedAt: null },
    { id: "u_hana00000001", name: "Hana", role: "contributor", removedAt: null },
    { id: "u_ed0000000001", name: "ed", role: "editor", removedAt: null },
    { id: "u_mg0000000001", name: "mgr", role: "manager", removedAt: null },
    { id: "u_rd0000000001", name: "reader1", role: "reader", removedAt: null },
    { id: "u_sb0000000001", name: "form", role: "submitter", removedAt: null },
    { id: "u_gone00000001", name: "gone", role: "contributor", removedAt: "2026-12-01T00:00:00.000Z" },
  ];
  const info = { id: "k_9", user: { id: "u_hana00000001", name: "Hana" }, label: null, prefix: "fcms_NEWNEWNEWN", createdAt: "t", lastUsedAt: null, revokedAt: null };
  function server(over: { rootFails?: boolean; siteServing?: boolean; info?: object } = {}) {
    const calls: { method: string; path: string; json?: any }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ method, path: url.pathname, json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      if (method === "POST" && url.pathname.endsWith("/keys")) return Response.json({ key: NEW_KEY, info: over.info ?? info }, { status: 201 });
      if (method === "DELETE" && url.pathname === "/api/keys/k_9") return Response.json({ revoked: true });
      if (url.pathname === "/api/users") return Response.json({ items: users });
      if (url.pathname === "/api" && !over.siteServing && !over.rootFails) return Response.json({ name: "femtocms", site: "Cafe Demo", version: "x" });
      if (url.pathname === "/" && over.siteServing) return new Response("<!doctype html><title>Cafe</title>", { headers: { "content-type": "text/html" } });
      if (url.pathname === "/api" && over.siteServing) return Response.json({ name: "femtocms", site: "Cafe Demo", version: "x", siteServing: true });
      if (url.pathname === "/api" && over.rootFails) return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
      if (url.pathname === "/") return Response.json({ site: "Cafe Demo", version: "x" });
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    }) as typeof fetch;
    return { calls, fetchImpl, client: new FemtoClient({ url: "https://cms.example.com/", key: OWNER_KEY }, fetchImpl) };
  }
  const posts = <T extends { method: string }>(calls: T[]) => calls.filter((c) => c.method === "POST");

  it("returns key, info and the invitation for the user's role, without the caller's key", async () => {
    const s = server();
    const r = await keysCreate(s.client, "hana", { invite: true });
    expect(posts(s.calls)).toEqual([{ method: "POST", path: "/api/users/hana/keys", json: undefined }]);
    expect(r.key).toBe(NEW_KEY);
    expect(r.info).toEqual(info);
    expect(r.invitation).toContain('femtocms CMS "Cafe Demo", as Hana (contributor).');
    expect(r.invitation).toContain(`CMS:     https://cms.example.com\n`);
    expect(r.invitation).toContain(`https://unpkg.com/femtocms@${VERSION}/docs/reference.md`);
    expect(r.invitation).not.toMatch(/Claude Code|claude mcp add/);
    expect(r.invitation).not.toContain("Website:");
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/users", "GET /api", "POST /api/users/hana/keys"]);
    expect(r.invitation!.split(NEW_KEY)).toHaveLength(2);
    expect(r.invitation).not.toContain(OWNER_KEY);
    expect(err.join("")).toBe("");
    expect((await keysCreate(s.client, "u_ed0000000001", { invite: true })).invitation).toContain("as ed (editor).");
  });

  it("keys create --invite for a manager prints the manager line", async () => {
    const s = server();
    const r = await keysCreate(s.client, "mgr", { invite: true });
    expect(r.invitation).toContain("as mgr (manager).");
    expect(r.invitation!.split("\n")).toContain(ROLE_LINES.manager);
  });

  it("never reads the collections", async () => {
    const s = server();
    await keysCreate(s.client, "Hana", { invite: true, website: "https://cafe.example.com" });
    expect(s.calls.some((c) => c.path === "/api/collections")).toBe(false);
  });

  it("--website adds the Website line", async () => {
    const s = server();
    const r = await keysCreate(s.client, "Hana", { invite: true, website: "https://cafe.example.com" });
    expect(r.invitation).toContain("Website: https://cafe.example.com   (its pages show the CMS content)");
    expect(posts(s.calls)).toHaveLength(1);
  });

  it("--ip with --invite sends where along; an answer without where (an older Worker) revokes the key and throws before any invitation", async () => {
    const withWhere = server({ info: { ...info, where: { ip: ["203.0.113.0/24"] } } });
    const r = await keysCreate(withWhere.client, "hana", { invite: true, ip: ["203.0.113.0/24"] });
    expect(r.invitation).toContain(NEW_KEY);
    expect(posts(withWhere.calls)[0]!.json).toEqual({ where: { ip: ["203.0.113.0/24"] } });

    const old = server();
    const e = await keysCreate(old.client, "hana", { invite: true, host: ["admin.example.com"] }).catch((x: Error) => x);
    expect((e as Error).message).toBe(
      "This site's Worker is older than 0.32.0 and made the key without the --ip/--host rule, so the key was revoked at once. Run femtocms upgrade, then create the key again",
    );
    expect(old.calls.filter((c) => c.method === "DELETE")).toEqual([{ method: "DELETE", path: "/api/keys/k_9", json: undefined }]);
    expect((e as Error).message).not.toContain(NEW_KEY);
  });

  it("--website without --invite, or not an absolute http(s) URL, fails before any request", async () => {
    const s = server();
    await expect(keysCreate(s.client, "Hana", { website: "https://cafe.example.com" })).rejects.toThrow("--website is only used with --invite");
    for (const bad of ["cafe.example.com", "/about", "ftp://cafe.example.com", "javascript:alert(1)", "https://", ""]) {
      await expect(keysCreate(s.client, "Hana", { invite: true, website: bad }), bad).rejects.toThrow(/--website/);
    }
    expect(s.calls).toEqual([]);
  });

  it("--website is accepted by the command line and checked before any request", async () => {
    const s = server();
    vi.stubGlobal("fetch", s.fetchImpl);
    vi.stubEnv("FEMTOCMS_URL", "https://cms.example.com");
    vi.stubEnv("FEMTOCMS_KEY", OWNER_KEY);
    await buildProgram().parseAsync(["node", "femtocms", "keys", "create", "Hana", "--invite", "--website", "https://cafe.example.com"]);
    expect(out.join("")).toContain("Website: https://cafe.example.com");
    out.length = 0;
    s.calls.length = 0;
    await expect(buildProgram().parseAsync(["node", "femtocms", "keys", "create", "Hana", "--website", "https://cafe.example.com"])).rejects.toThrow("exit 2");
    expect(err.join("")).toContain("--website is only used with --invite");
    expect(s.calls).toEqual([]);
  });

  it("--replace goes along with --invite", async () => {
    const s = server();
    await keysCreate(s.client, "Hana", { invite: true, replace: true });
    expect(posts(s.calls)[0]!.json).toEqual({ replace: true });
  });

  it("--label goes along with --invite", async () => {
    const s = server();
    await keysCreate(s.client, "Hana", { invite: true, label: "cursor" });
    expect(posts(s.calls)[0]!.json).toEqual({ label: "cursor" });
  });

  it("--invite for a reader fails before any POST, with the HTTP API hint", async () => {
    const s = server();
    await expect(keysCreate(s.client, "reader1", { invite: true })).rejects.toMatchObject({
      hint: "Use this key on a server and read through the HTTP API.",
    });
    expect(posts(s.calls)).toEqual([]);
  });

  it("--invite for a submitter fails before any POST, like a reader", async () => {
    const s = server();
    await expect(keysCreate(s.client, "form", { invite: true })).rejects.toMatchObject({
      code: "bad_request", message: "form is a submitter, and submitters cannot use MCP, so there is no handover message",
      hint: "Use this key on a server and write through the HTTP API.",
    });
    expect(posts(s.calls)).toEqual([]);
  });

  it("--invite for an unknown or removed user fails before any POST, with a hint that names the user like the server does", async () => {
    const s = server();
    for (const [ref, hint] of [
      ["nobody", "Run users add nobody --role ... first."],
      ["gone", "Run users add gone --role ... first."],
      ["u_gone00000001", "Run users add gone --role ... first."],
      ["u_zzzzzzzzzzzz", "Run users add <name> --role <role> first."],
      ["Jiro Sato", 'Run users add "Jiro Sato" --role ... first.'],
    ]) {
      await expect(keysCreate(s.client, ref, { invite: true })).rejects.toMatchObject({ code: "not_found", hint });
    }
    expect(posts(s.calls)).toEqual([]);
  });

  it("reads the site name from GET /api, so a site served by deploy --site (whose / is the page) still gets its name", async () => {
    const s = server({ siteServing: true });
    const r = await keysCreate(s.client, "hana", { invite: true });
    expect(r.invitation).toContain('femtocms CMS "Cafe Demo", as Hana (contributor).');
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/users", "GET /api", "POST /api/users/hana/keys"]);
  });

  it("a failed GET /api leaves no key behind", async () => {
    const s = server({ rootFails: true });
    await expect(keysCreate(s.client, "Hana", { invite: true })).rejects.toThrow();
    expect(posts(s.calls)).toEqual([]);
  });

  it("warns on stderr for a local URL and still creates the key", async () => {
    for (const url of ["http://127.0.0.1:8787", "http://localhost:8787"]) {
      err.length = 0;
      const s = server();
      const r = await keysCreate(new FemtoClient({ url, key: OWNER_KEY }, s.fetchImpl), "Hana", { invite: true });
      expect(err.join("")).toContain("Warning: this site is local, so your teammate cannot reach it. Run this against your deployed site.");
      expect(r.key).toBe(NEW_KEY);
      expect(posts(s.calls)).toHaveLength(1);
    }
  });

  it("prints only the invitation to stdout; --json prints { key, info, invitation }", async () => {
    const s = server();
    vi.stubGlobal("fetch", s.fetchImpl);
    vi.stubEnv("FEMTOCMS_URL", "https://cms.example.com");
    vi.stubEnv("FEMTOCMS_KEY", OWNER_KEY);
    await buildProgram().parseAsync(["node", "femtocms", "keys", "create", "Hana", "--invite"]);
    expect(out.join("")).toContain("Keep this key private.");
    expect(out.join("")).not.toContain(OWNER_KEY);
    out.length = 0;
    await buildProgram().parseAsync(["node", "femtocms", "--json", "keys", "create", "Hana", "--invite"]);
    const j = JSON.parse(out.join(""));
    expect(Object.keys(j).sort()).toEqual(["info", "invitation", "key"]);
    expect(j.key).toBe(NEW_KEY);
  });

  it("without --invite the result has no invitation and nothing else is read", async () => {
    const s = server();
    const r = await keysCreate(s.client, "Hana");
    expect(r.invitation).toBeUndefined();
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/users/Hana/keys"]);
  });
});
