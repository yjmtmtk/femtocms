import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { usersAdd, usersRemove, usersRename, usersSetCollections, usersSetRole } from "../src/commands/users";
import { setExit } from "../src/output";
import { buildProgram } from "../src/index";

interface Call { method: string; path: string; json?: any }

/** A fake server: routes are keyed "METHOD /path". Every request is recorded in order. */
function server(routes: Record<string, unknown | (() => Response)>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const h = routes[`${method} ${url.pathname}`];
    if (h === undefined) return Response.json({ error: { code: "not_found", message: `no route ${method} ${url.pathname}` } }, { status: 404 });
    return typeof h === "function" ? (h as () => Response)() : Response.json(h);
  }) as typeof fetch;
  return { calls, fetchImpl, client: new FemtoClient({ url: "https://cms.test", key: "fcms_x" }, fetchImpl) };
}

const user = (name: string, role: string, extra: object = {}) =>
  ({ id: `u_${name}`, name, role, createdAt: "2026-12-01T00:00:00.000Z", removedAt: null, ...extra });

describe("users commands", () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(String(s)), true)) as never);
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

  it("users list shows name, role, state, active keys and created", async () => {
    const s = server({
      "GET /api/me": { user: user("owner", "admin") },
      "GET /api/users": {
        items: [user("hanako", "contributor"), user("taro", "editor", { removedAt: "2026-12-05T00:00:00.000Z" }), user("owner", "admin")],
      },
      "GET /api/keys": {
        items: [
          { id: "k_1", user: { id: "u_owner", name: "owner" }, revokedAt: null },
          { id: "k_2", user: { id: "u_owner", name: "owner" }, revokedAt: null },
          { id: "k_3", user: { id: "u_owner", name: "owner" }, revokedAt: "2026-12-02T00:00:00.000Z" },
          { id: "k_4", user: { id: "u_taro", name: "taro" }, revokedAt: "2026-12-05T00:00:00.000Z" },
        ],
      },
    });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "list");
    const lines = out.join("").split("\n");
    expect(lines[0]).toMatch(/^name\s+role\s+collections\s+state\s+active keys\s+created$/);
    expect(lines[1]).toMatch(/^hanako\s+contributor\s+-\s+active\s+0\s+2026-12-01T00:00:00.000Z$/);
    expect(lines[2]).toMatch(/^taro\s+editor\s+-\s+removed\s+0\s+/);
    expect(lines[3]).toMatch(/^owner\s+admin\s+-\s+active\s+2\s+/);
    out.length = 0;
    await run("--json", "users", "list");
    expect(JSON.parse(out.join("")).items.map((u: any) => [u.name, u.activeKeys])).toEqual([["hanako", 0], ["taro", 0], ["owner", 2]]);
  });

  it("users list as a manager shows - for users the manager cannot manage", async () => {
    const s = server({
      "GET /api/me": { user: user("mia", "manager") },
      "GET /api/users": { items: [user("owner", "admin"), user("web", "reader"), user("ed", "editor")] },
      "GET /api/keys": { items: [{ id: "k_1", user: { id: "u_ed", name: "ed" }, revokedAt: null }] },
    });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "list");
    const lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/^owner\s+admin\s+-\s+active\s+-\s+2026/);
    expect(lines[2]).toMatch(/^web\s+reader\s+-\s+active\s+-\s+2026/);
    expect(lines[3]).toMatch(/^ed\s+editor\s+-\s+active\s+1\s+2026/);
    out.length = 0;
    await run("--json", "users", "list");
    expect(JSON.parse(out.join("")).items.map((u: any) => u.activeKeys)).toEqual([null, null, 1]);
  });

  it("users add --role manager is sent as is", async () => {
    const s = server({ "POST /api/users": { user: user("mia", "manager"), restored: false } });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "add", "mia", "--role", "manager");
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/api/users", json: { name: "mia", role: "manager" } });
  });

  it("users add --collections sends the list; users list shows each user's collections", async () => {
    const s = server({
      "POST /api/users": { user: user("form", "submitter", { collections: ["inquiries", "orders"] }), restored: false },
      "GET /api/me": { user: user("owner", "admin") },
      "GET /api/users": { items: [user("form", "submitter", { collections: ["inquiries", "orders"] }), user("ed", "editor", { collections: null })] },
      "GET /api/keys": { items: [] },
    });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "add", "form", "--role", "submitter", "--collections", "inquiries, orders");
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/api/users", json: { name: "form", role: "submitter", collections: ["inquiries", "orders"] } });
    expect(out.join("")).toBe("Added form (submitter)\n");
    out.length = 0;
    await run("users", "list");
    const lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/^form\s+submitter\s+inquiries,orders\s+active\s+0\s+2026/);
    expect(lines[2]).toMatch(/^ed\s+editor\s+-\s+active\s+0\s+2026/);
    expect((await usersAdd(s.client, "form", "submitter", "inquiries")).restored).toBe(false);
    expect(s.calls.at(-1)!.json).toEqual({ name: "form", role: "submitter", collections: ["inquiries"] });
  });

  it("users set-collections sends a list, or null with --all, and refuses neither or both before sending anything", async () => {
    const s = server({
      "PATCH /api/users/Form": { user: user("form", "submitter", { collections: ["inquiries"] }) },
      "PATCH /api/users/ed": { user: user("ed", "editor", { collections: null }) },
    });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "set-collections", "Form", "inquiries");
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: "/api/users/Form", json: { collections: ["inquiries"] } });
    expect(out.join("")).toBe("form works only in inquiries\n");
    out.length = 0;
    await run("users", "set-collections", "ed", "--all");
    expect(s.calls[1]).toMatchObject({ method: "PATCH", path: "/api/users/ed", json: { collections: null } });
    expect(out.join("")).toBe("ed works on the whole site\n");
    expect((await usersSetCollections(s.client, "ed", "news,events")).user.name).toBe("ed");
    expect(s.calls[2]!.json).toEqual({ collections: ["news", "events"] });
    for (const args of [["set-collections", "ed"], ["set-collections", "ed", "news", "--all"]]) {
      await expect(run("users", ...args)).rejects.toThrow(/^exit 2$/);
    }
    expect(s.calls).toHaveLength(3);
  });

  it("users add prints Added …, or Restored … when the server returns restored: true", async () => {
    const s = server({ "POST /api/users": { user: user("hanako", "contributor"), restored: false } });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "add", "hanako", "--role", "contributor");
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/api/users", json: { name: "hanako", role: "contributor" } });
    expect(out.join("")).toBe("Added hanako (contributor)\n");

    out.length = 0;
    const s2 = server({ "POST /api/users": { user: user("hanako", "editor"), restored: true } });
    vi.stubGlobal("fetch", s2.fetchImpl);
    await run("users", "add", "Hanako", "--role", "editor");
    expect(out.join("")).toBe("Restored hanako (editor)\n");
  });

  it("users add needs --role and creates no key", async () => {
    const s = server({ "POST /api/users": { user: user("hanako", "reader"), restored: false } });
    vi.stubGlobal("fetch", s.fetchImpl);
    await expect(run("users", "add", "hanako")).rejects.toThrow();
    expect(s.calls).toEqual([]);
    await run("users", "add", "hanako", "--role", "reader");
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/users"]);
  });

  it("users set-role/rename send PATCH with the name as typed (any case)", async () => {
    const s = server({ "PATCH /api/users/HaNaKo": { user: user("hanako", "editor") }, "PATCH /api/users/Hana%20K": { user: user("Hana Kobayashi", "editor") } });
    await usersSetRole(s.client, "HaNaKo", "editor");
    await usersRename(s.client, "Hana K", "Hana Kobayashi");
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: "/api/users/HaNaKo", json: { role: "editor" } });
    expect(s.calls[1]).toMatchObject({ method: "PATCH", path: "/api/users/Hana%20K", json: { name: "Hana Kobayashi" } });

    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "set-role", "HaNaKo", "editor");
    expect(out.join("")).toBe("hanako is now editor\n");
    out.length = 0;
    await run("users", "rename", "Hana K", "Hana Kobayashi");
    expect(out.join("")).toBe("Renamed Hana K to Hana Kobayashi\n");
  });

  it("users set-role changes the role and the scope in one call with --collections or --all; both together are refused", async () => {
    const s = server({
      "PATCH /api/users/ed": { user: user("ed", "manager", { collections: null }) },
      "PATCH /api/users/form": { user: user("form", "submitter", { collections: ["inquiries"] }) },
    });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "set-role", "ed", "manager", "--all");
    expect(s.calls).toEqual([{ method: "PATCH", path: "/api/users/ed", json: { role: "manager", collections: null } }]);
    expect(out.join("")).toBe("ed is now manager\n");
    await run("users", "set-role", "form", "submitter", "--collections", "inquiries, orders");
    expect(s.calls[1]).toEqual({ method: "PATCH", path: "/api/users/form", json: { role: "submitter", collections: ["inquiries", "orders"] } });
    await run("users", "set-role", "ed", "editor");
    expect(s.calls[2]!.json).toEqual({ role: "editor" });
    await expect(run("users", "set-role", "ed", "editor", "--all", "--collections", "news")).rejects.toThrow(/^exit 2$/);
    expect(s.calls).toHaveLength(3);
  });

  it("users remove sends DELETE without asking; --yes is an unknown option and sends nothing", async () => {
    const s = server({ "DELETE /api/users/hanako": { user: user("hanako", "contributor", { removedAt: "t" }) } });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "remove", "hanako");
    expect(s.calls).toEqual([{ method: "DELETE", path: "/api/users/hanako", json: undefined }]);
    expect(out.join("")).toBe("Removed hanako\n");

    const program = buildProgram();
    for (const c of [program, ...program.commands, ...program.commands.flatMap((c) => c.commands)]) c.exitOverride().configureOutput({ writeErr: (t) => err.push(t) });
    await expect(program.parseAsync(["node", "femtocms", "users", "remove", "hanako", "--yes"])).rejects.toMatchObject({ code: "commander.unknownOption" });
    expect(err.join("")).toContain("unknown option '--yes'");
    expect(s.calls).toHaveLength(1);
  });

  it("usersAdd returns the server's answer", async () => {
    const s = server({ "POST /api/users": { user: user("a", "admin"), restored: true } });
    expect(await usersAdd(s.client, "a", "admin")).toMatchObject({ restored: true });
  });
});
