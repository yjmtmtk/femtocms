import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { invite, inviteMessage } from "../src/commands/invite";
import { PERMISSIONS, PRESETS, type Permission } from "../../worker/src/core/permissions";
import { setExit } from "../src/output";
import { buildProgram } from "../src/index";

const OWNER_KEY = "fcms_admin_OWNEROWNEROWNEROWNEROWNEROWNER12";
const NEW_KEY = "fcms_member_NEWNEWNEWNEWNEWNEWNEWNEWNEWNE12";

const collections = [
  { name: "news", label: "News", description: "Announcements for visitors" },
  { name: "menu", label: "Menu", description: null },
  { name: "about", label: null, description: null },
];
const input = (over: Partial<Parameters<typeof inviteMessage>[0]> = {}) => ({
  siteName: "Cafe Demo", url: "https://cms.example.com", key: NEW_KEY,
  permissions: [...PRESETS.contributor], collections, ...over,
});

describe("inviteMessage", () => {
  it("has the six parts of the spec in order", () => {
    const m = inviteMessage(input());
    const at = (s: string) => {
      const i = m.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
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
  });

  it("describes the permissions in plain English (contributor)", () => {
    const m = inviteMessage(input());
    const can = m.slice(m.indexOf("This key can:"), m.indexOf("This key cannot:"));
    const cannot = m.slice(m.indexOf("This key cannot:"), m.indexOf("Collections on this site:"));
    expect(can).toContain("drafts");
    expect(can).toContain("upload images");
    expect(can).not.toMatch(/publish|edit other|edit published/i);
    expect(cannot).toContain("publish");
    expect(cannot).toContain("other people's drafts");
    expect(cannot).toContain("published entries");
    expect(cannot).toContain("delete media");
  });

  it("the contributor workflow asks for a review and never publishes; the editor workflow may publish", () => {
    const work = (m: string) => m.slice(m.indexOf("How to work:"), m.indexOf("Keep the key private:"));
    const c = work(inviteMessage(input()));
    expect(c).toContain("get_preview_url");
    expect(c).toContain("request_review");
    expect(c).toContain("Never publish");
    expect(c).not.toContain("publish_entry");
    const e = work(inviteMessage(input({ permissions: [...PRESETS.editor] })));
    expect(e).toContain("get_preview_url");
    expect(e).toContain("publish_entry");
    expect(e).toContain('status "pending"');
    expect(e).not.toContain("Never publish");
    const m = inviteMessage(input({ permissions: [...PRESETS.editor] }));
    const cannot = m.slice(m.indexOf("This key cannot:"), m.indexOf("Collections on this site:"));
    expect(cannot).not.toContain("publish or unpublish");
    expect(m.slice(m.indexOf("This key can:"), m.indexOf("This key cannot:"))).toContain("publish and unpublish entries");
  });

  describe("custom permission sets stay consistent", () => {
    const parts = (permissions: Permission[]) => {
      const m = inviteMessage(input({ permissions }));
      return {
        m,
        can: m.slice(m.indexOf("This key can:"), m.indexOf("This key cannot:")),
        cannot: m.slice(m.indexOf("This key cannot:"), m.indexOf("Collections on this site:")),
        work: m.slice(m.indexOf("How to work:"), m.indexOf("Keep the key private:")),
      };
    };

    it("upload only (contributor --deny write_drafts): no draft or review steps", () => {
      const { can, cannot, work } = parts(["upload_media"]);
      expect(can).toContain("upload images");
      expect(can).not.toContain("draft entries");
      expect(cannot).toContain("create entries");
      expect(cannot).toContain("edit drafts");
      expect(work).toContain("upload_media");
      expect(work).not.toMatch(/request_review|Create|Never publish|get_preview_url/);
    });

    it("edit_published only: no draft or review steps, edits go live immediately", () => {
      const { can, cannot, work } = parts(["edit_published"]);
      expect(can).toContain("edit published entries");
      expect(cannot).toContain("create entries");
      expect(cannot).toContain("edit drafts");
      expect(cannot).toContain("publish or unpublish entries");
      expect(cannot).not.toContain("edit published entries");
      expect(work).not.toMatch(/request_review|drafts\./);
      expect(work).toContain("go live immediately");
      expect(work).toContain("get_preview_url");
    });

    it("publish without write_drafts: can create drafts and publish, cannot edit drafts", () => {
      const { can, cannot, work } = parts(["publish"]);
      expect(can).toContain("create draft entries");
      expect(can).toContain("publish and unpublish entries");
      expect(cannot).not.toContain("create entries");
      expect(cannot).toContain("edit drafts");
      expect(work).toContain("Create drafts.");
      expect(work).toContain("publish_entry");
      expect(work).not.toMatch(/request_review|Never publish/);
    });

    it("editor --deny publish: drafts, review requests, live edits to published entries", () => {
      const { can, cannot, work } = parts(PRESETS.editor.filter((p) => p !== "publish"));
      expect(can).toContain("edit other people's drafts");
      expect(can).toContain("edit published entries");
      expect(cannot).toContain("publish or unpublish entries");
      expect(cannot).not.toContain("edit other people's drafts");
      expect(work).toContain("Create or edit drafts. Never publish.");
      expect(work).toContain("request_review");
      expect(work).not.toContain("publish_entry");
      expect(work).toContain("go live immediately");
    });

    it("edit_others without write_drafts cannot edit its own drafts", () => {
      const { can, cannot } = parts(["edit_others"]);
      expect(can).toContain("edit other people's drafts");
      expect(cannot).toContain("edit your own drafts");
      expect(cannot).toContain("create entries");
    });

    it("stays within 40 lines and holds the key once for every permission combination", () => {
      const many = Array.from({ length: 30 }, (_, i) => ({ name: `c${i}`, label: `Label ${i}`, description: "d" }));
      for (let mask = 1; mask < 32; mask++) {
        const permissions = PERMISSIONS.filter((_, i) => mask & (1 << i));
        const m = inviteMessage(input({ permissions: [...permissions], collections: many }));
        expect(m.split("\n").length, permissions.join()).toBeLessThanOrEqual(40);
        expect(m.split(NEW_KEY)).toHaveLength(2);
      }
    });
  });

  it("says an admin can bring back an earlier version", () => {
    expect(inviteMessage(input())).toContain("An admin can bring back an earlier version of any entry you change.");
  });

  it("states the key handling rules", () => {
    const m = inviteMessage(input());
    const keep = m.slice(m.indexOf("Keep the key private:"));
    expect(keep).toMatch(/only you/i);
    expect(keep).toMatch(/web page/);
    expect(keep).toMatch(/repository/);
    expect(keep).toMatch(/shared channel/);
    expect(keep).toMatch(/revoke/);
  });

  it("stays within 40 lines, even with many collections and every permission, and contains the key once", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `c${i}`, label: `Label ${i}`, description: "d" }));
    for (const [permissions, cols] of [[PRESETS.contributor, collections], [PRESETS.editor, many], [PRESETS.editor, []]] as const) {
      const m = inviteMessage(input({ permissions: [...permissions], collections: [...cols] }));
      expect(m.split("\n").length).toBeLessThanOrEqual(40);
      expect(m.split(NEW_KEY)).toHaveLength(2);
    }
  });
});

describe("invite command", () => {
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
    setExit((code) => process.exit(code));
  });

  const info = { id: "k_9", name: "Hana", role: "member", permissions: ["write_drafts", "upload_media"], prefix: "fcms_member_NE" };
  function server() {
    const calls: { method: string; path: string; json?: any }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ method, path: url.pathname, json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      if (method === "POST" && url.pathname === "/api/keys") return Response.json({ key: NEW_KEY, info });
      if (url.pathname === "/") return Response.json({ site: "Cafe Demo", version: "x" });
      if (url.pathname === "/api/collections") return Response.json({ items: collections });
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    }) as typeof fetch;
    return { calls, fetchImpl };
  }

  it("creates a contributor member key by default and returns key, info and message without the caller's key", async () => {
    const s = server();
    const client = new FemtoClient({ url: "https://cms.example.com/", key: OWNER_KEY }, s.fetchImpl);
    const r = await invite(client, { name: "Hana" });
    expect(s.calls.find((c) => c.method === "POST")!.json).toEqual({
      name: "Hana", role: "member", permissions: ["write_drafts", "upload_media"],
    });
    expect(r.key).toBe(NEW_KEY);
    expect(r.info).toEqual(info);
    expect(r.message).toContain("https://cms.example.com/mcp");
    expect(r.message.split(NEW_KEY)).toHaveLength(2);
    expect(r.message).not.toContain(OWNER_KEY);
    expect(r.message).not.toContain("fcms_admin_");
    expect(err.join("")).toBe("");
  });

  it("does not create a key when reading the site fails", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
    }) as typeof fetch;
    await expect(invite(new FemtoClient({ url: "https://cms.example.com", key: OWNER_KEY }, fetchImpl), { name: "Hana" })).rejects.toThrow();
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
  });

  it("warns on stderr for a local URL and still creates the key", async () => {
    for (const url of ["http://127.0.0.1:8787", "http://localhost:8787"]) {
      err.length = 0;
      const s = server();
      const r = await invite(new FemtoClient({ url, key: OWNER_KEY }, s.fetchImpl), { name: "Hana", role: "editor" });
      expect(err.join("")).toContain("Warning: this site is local, so your teammate cannot reach it. Run this against your deployed site.");
      expect(r.key).toBe(NEW_KEY);
      expect(s.calls.some((c) => c.method === "POST")).toBe(true);
    }
  });

  it("prints only the message to stdout; --json prints { key, info, message }", async () => {
    const s = server();
    vi.stubGlobal("fetch", s.fetchImpl);
    const prev = { ...process.env };
    process.env.FEMTOCMS_URL = "https://cms.example.com";
    process.env.FEMTOCMS_KEY = OWNER_KEY;
    try {
      await buildProgram().parseAsync(["node", "femtocms", "invite", "Hana"]);
      const text = out.join("");
      expect(text).toContain("claude mcp add");
      expect(text).not.toContain(OWNER_KEY);
      out.length = 0;
      await buildProgram().parseAsync(["node", "femtocms", "--json", "invite", "Hana", "--role", "editor", "--deny", "publish"]);
      const j = JSON.parse(out.join(""));
      expect(Object.keys(j).sort()).toEqual(["info", "key", "message"]);
      expect(j.key).toBe(NEW_KEY);
      expect(s.calls.filter((c) => c.method === "POST").at(-1)!.json.permissions).toEqual([
        "write_drafts", "edit_others", "edit_published", "upload_media",
      ]);
    } finally {
      process.env = prev;
    }
  });
});
