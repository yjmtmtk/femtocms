import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { keysCreate } from "../src/commands/admin";
import { handoverMessage, type HandoverRole } from "../src/commands/handover";
import { setExit } from "../src/output";
import { buildProgram } from "../src/index";

const OWNER_KEY = "fcms_OWNEROWNEROWNEROWNEROWNEROWNER12";
const NEW_KEY = "fcms_NEWNEWNEWNEWNEWNEWNEWNEWNEWNEWN";

const collections = [
  { name: "news", label: "News", description: "Announcements for visitors" },
  { name: "menu", label: "Menu", description: null },
  { name: "about", label: null, description: null },
];
const input = (role: HandoverRole, over: Partial<Parameters<typeof handoverMessage>[0]> = {}) => ({
  siteName: "Cafe Demo", userName: "Hana", url: "https://cms.example.com", key: NEW_KEY, role, collections, ...over,
});
const section = (m: string, from: string, to: string) => m.slice(m.indexOf(from), m.indexOf(to));
const can = (m: string) => section(m, "This key can:", "This key cannot:");
const cannot = (m: string) => section(m, "This key cannot:", "Collections on this site:");
const work = (m: string) => section(m, "How to work:", "Keep the key private:");

describe("handoverMessage", () => {
  it("has the parts of the 0.3.0 invite in order, for every role", () => {
    for (const role of ["contributor", "editor", "admin"] as const) {
      const m = handoverMessage(input(role));
      const at = (s: string) => {
        const i = m.indexOf(s);
        expect(i, `${role}: ${s}`).toBeGreaterThanOrEqual(0);
        return i;
      };
      const order = [
        at("Cafe Demo"),
        at(`claude mcp add --transport http femtocms https://cms.example.com/mcp --header "Authorization: Bearer ${NEW_KEY}"`),
        at("This key can:"),
        at("This key cannot:"),
        at("Collections on this site:"),
        at("- news (News): Announcements for visitors"),
        at("How to work:"),
        at("Keep the key private:"),
      ];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(m).toContain("- menu (Menu)");
      expect(m).toContain("- about");
      expect(m).toContain("same URL and key");
      expect(m).toContain(`as ${role === "contributor" ? "a" : "an"} ${role}`);
    }
  });

  it("contributor: drafts only, asks for a review and never publishes", () => {
    const m = handoverMessage(input("contributor"));
    expect(can(m)).toContain("create draft entries");
    expect(can(m)).toContain("upload images");
    expect(can(m)).not.toMatch(/publish|edit any|change their alt/i);
    expect(cannot(m)).toContain("change the alt text of uploaded images");
    expect(cannot(m)).toContain("publish or unpublish");
    expect(cannot(m)).toContain("drafts that someone else created");
    expect(cannot(m)).toContain("manage users and keys");
    expect(work(m)).toContain("get_preview_url");
    expect(work(m)).toContain("request_review");
    expect(work(m)).toContain("Never publish");
    expect(work(m)).not.toContain("publish_entry");
    expect(m).toContain("ask the site owner to revoke it");
  });

  it("editor: edits any entry, publishes, reviews pending drafts", () => {
    const m = handoverMessage(input("editor"));
    expect(can(m)).toContain("edit any entry");
    expect(can(m)).toContain("publish and unpublish");
    expect(can(m)).toContain("change their alt text");
    expect(cannot(m)).not.toContain("publish");
    expect(cannot(m)).toContain("change collections");
    expect(work(m)).toContain("publish_entry");
    expect(work(m)).toContain('status "pending"');
    expect(work(m)).not.toMatch(/Never publish|request_review/);
  });

  it("admin: can change collections and has nothing to ask an admin for", () => {
    const m = handoverMessage(input("admin"));
    expect(can(m)).toContain("create and change collections");
    expect(work(m)).toContain("create_collection");
    expect(work(m)).toContain("publish_entry");
    expect(m).not.toContain("ask the site owner");
    expect(m).toContain("rotate it with femtocms keys create Hana --replace");
    expect(handoverMessage(input("admin", { userName: "Hana Ito" }))).toContain('femtocms keys create "Hana Ito" --replace');
    expect(m).not.toContain("keys revoke");
  });

  it("holds only the new key, once, and stays within 40 lines even with many collections", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `c${i}`, label: `Label ${i}`, description: "d" }));
    for (const role of ["contributor", "editor", "admin"] as const) {
      for (const cols of [collections, many, []]) {
        const m = handoverMessage(input(role, { collections: cols }));
        expect(m.split("\n").length, role).toBeLessThanOrEqual(40);
        expect(m.split(NEW_KEY)).toHaveLength(2);
        expect(m).not.toContain(OWNER_KEY);
      }
    }
  });

  it("states the key handling rules", () => {
    const keep = handoverMessage(input("contributor")).split("Keep the key private:")[1]!;
    expect(keep).toMatch(/only you/i);
    expect(keep).toMatch(/web page/);
    expect(keep).toMatch(/repository/);
    expect(keep).toMatch(/shared channel/);
    expect(keep).toMatch(/revoke/);
    expect(keep).toMatch(/earlier version/);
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
    { id: "u_rd0000000001", name: "reader1", role: "reader", removedAt: null },
    { id: "u_gone00000001", name: "gone", role: "contributor", removedAt: "2026-12-01T00:00:00.000Z" },
  ];
  const info = { id: "k_9", user: { id: "u_hana00000001", name: "Hana" }, label: null, prefix: "fcms_NEWNEWNEWN", createdAt: "t", lastUsedAt: null, revokedAt: null };
  function server(over: { rootFails?: boolean } = {}) {
    const calls: { method: string; path: string; json?: any }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ method, path: url.pathname, json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      if (method === "POST" && url.pathname.endsWith("/keys")) return Response.json({ key: NEW_KEY, info }, { status: 201 });
      if (url.pathname === "/api/users") return Response.json({ items: users });
      if (url.pathname === "/" && over.rootFails) return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
      if (url.pathname === "/") return Response.json({ site: "Cafe Demo", version: "x" });
      if (url.pathname === "/api/collections") return Response.json({ items: collections });
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    }) as typeof fetch;
    return { calls, fetchImpl, client: new FemtoClient({ url: "https://cms.example.com/", key: OWNER_KEY }, fetchImpl) };
  }
  const posts = <T extends { method: string }>(calls: T[]) => calls.filter((c) => c.method === "POST");

  it("returns key, info and the message for the user's role, without the caller's key", async () => {
    const s = server();
    const r = await keysCreate(s.client, "hana", { invite: true });
    expect(posts(s.calls)).toEqual([{ method: "POST", path: "/api/users/hana/keys", json: undefined }]);
    expect(r.key).toBe(NEW_KEY);
    expect(r.info).toEqual(info);
    expect(r.message).toContain("as a contributor");
    expect(r.message).toContain("https://cms.example.com/mcp");
    expect(r.message!.split(NEW_KEY)).toHaveLength(2);
    expect(r.message).not.toContain(OWNER_KEY);
    expect(err.join("")).toBe("");
    expect((await keysCreate(s.client, "u_ed0000000001", { invite: true })).message).toContain("as an editor");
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

  it("a failed GET / leaves no key behind", async () => {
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

  it("prints only the message to stdout; --json prints { key, info, message }", async () => {
    const s = server();
    vi.stubGlobal("fetch", s.fetchImpl);
    vi.stubEnv("FEMTOCMS_URL", "https://cms.example.com");
    vi.stubEnv("FEMTOCMS_KEY", OWNER_KEY);
    await buildProgram().parseAsync(["node", "femtocms", "keys", "create", "Hana", "--invite"]);
    expect(out.join("")).toContain("claude mcp add");
    expect(out.join("")).not.toContain(OWNER_KEY);
    out.length = 0;
    await buildProgram().parseAsync(["node", "femtocms", "--json", "keys", "create", "Hana", "--invite"]);
    const j = JSON.parse(out.join(""));
    expect(Object.keys(j).sort()).toEqual(["info", "key", "message"]);
    expect(j.key).toBe(NEW_KEY);
  });

  it("without --invite the result has no message and nothing else is read", async () => {
    const s = server();
    const r = await keysCreate(s.client, "Hana");
    expect(r.message).toBeUndefined();
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/users/Hana/keys"]);
  });
});
