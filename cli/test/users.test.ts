import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { usersAdd, usersUpdate } from "../src/commands/users";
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

const user = (name: string, roles: Record<string, string>, extra: object = {}) =>
  ({ id: `u_${name}`, name, roles, canInvite: false, invitedBy: null, createdAt: "2026-12-01T00:00:00.000Z", removedAt: null, ...extra });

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

  it("users list shows name, roles, invites, invited by, state, active keys and created", async () => {
    const s = server({
      "GET /api/me": { user: user("owner", { "*": "admin" }) },
      "GET /api/users": {
        items: [
          user("hanako", { news: "contributor" }, { invitedBy: "u_dee" }),
          user("taro", { "*": "editor" }, { removedAt: "2026-12-05T00:00:00.000Z" }),
          user("dee", { "*": "reader", news: "editor" }, { canInvite: true }),
          user("owner", { "*": "admin" }),
        ],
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
    expect(lines[0]).toMatch(/^name\s+roles\s+invites\s+invited by\s+state\s+active keys\s+created$/);
    expect(lines[1]).toMatch(/^hanako\s+news=contributor\s+-\s+dee\s+active\s+0\s+2026-12-01T00:00:00.000Z$/);
    expect(lines[2]).toMatch(/^taro\s+editor\s+-\s+-\s+removed\s+0\s+/);
    expect(lines[3]).toMatch(/^dee\s+reader,news=editor\s+yes\s+-\s+active\s+0\s+/);
    expect(lines[4]).toMatch(/^owner\s+admin\s+-\s+-\s+active\s+2\s+/);
    out.length = 0;
    await run("--json", "users", "list");
    expect(JSON.parse(out.join("")).items.map((u: any) => [u.name, u.activeKeys])).toEqual([["hanako", 0], ["taro", 0], ["dee", 0], ["owner", 2]]);
  });

  it("users list shows roles in the short form, invites, invited by, and - for users the caller cannot manage", async () => {
    const asManager = server({
      "GET /api/me": { user: user("mia", { "*": "manager" }) },
      "GET /api/users": { items: [user("owner", { "*": "admin" }), user("web", { "*": "reader" }), user("ed", { news: "editor", column: "editor" })] },
      "GET /api/keys": { items: [{ id: "k_1", user: { id: "u_ed", name: "ed" }, revokedAt: null }] },
    });
    vi.stubGlobal("fetch", asManager.fetchImpl);
    await run("users", "list");
    let lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/^owner\s+admin\s+-\s+-\s+active\s+-\s+2026/);
    expect(lines[2]).toMatch(/^web\s+reader\s+-\s+-\s+active\s+-\s+2026/);
    expect(lines[3]).toMatch(/^ed\s+column=editor,news=editor\s+-\s+-\s+active\s+1\s+2026/);
    out.length = 0;
    await run("--json", "users", "list");
    expect(JSON.parse(out.join("")).items.map((u: any) => u.activeKeys)).toEqual([null, null, 1]);

    // A delegate: the server lists only their invitees (removed ones too), and their keys; "invited by" is the delegate.
    out.length = 0;
    const asDelegate = server({
      "GET /api/me": { user: user("dee", { news: "editor", column: "contributor" }, { canInvite: true }) },
      "GET /api/users": { items: [user("hana", { news: "contributor" }, { invitedBy: "u_dee" }), user("kim", { news: "editor" }, { invitedBy: "u_other" })] },
      "GET /api/keys": {
        items: [
          { id: "k_1", user: { id: "u_hana", name: "hana" }, revokedAt: null },
          { id: "k_2", user: { id: "u_dee", name: "dee" }, revokedAt: null },
        ],
      },
    });
    vi.stubGlobal("fetch", asDelegate.fetchImpl);
    await run("users", "list");
    lines = out.join("").split("\n");
    expect(lines[1]).toMatch(/^hana\s+news=contributor\s+-\s+dee\s+active\s+1\s+2026/);
    expect(lines[2]).toMatch(/^kim\s+news=editor\s+-\s+u_other\s+active\s+-\s+2026/);
  });

  it("users add --roles sends the parsed table; a bare role is '*'", async () => {
    const s = server({ "POST /api/users": { user: user("hanako", { "*": "reader", news: "editor" }), restored: false } });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "add", "hanako", "--roles", "reader,news=editor");
    expect(s.calls[0]).toEqual({ method: "POST", path: "/api/users", json: { name: "hanako", roles: { "*": "reader", news: "editor" } } });
    expect(out.join("")).toBe("Added hanako (reader,news=editor)\n");
    out.length = 0;
    await run("users", "add", "akiko", "--roles", "news=editor, column=editor", "--can-invite");
    expect(s.calls[1]!.json).toEqual({ name: "akiko", roles: { news: "editor", column: "editor" }, canInvite: true });
    await run("users", "add", "form", "--roles", "inquiries=submitter");
    expect(s.calls[2]!.json).toEqual({ name: "form", roles: { inquiries: "submitter" } });
    await run("users", "add", "web", "--roles", "*=reader");
    expect(s.calls[3]!.json).toEqual({ name: "web", roles: { "*": "reader" } });

    out.length = 0;
    const s2 = server({ "POST /api/users": { user: user("hanako", { "*": "editor" }, { canInvite: true }), restored: true } });
    vi.stubGlobal("fetch", s2.fetchImpl);
    await run("users", "add", "Hanako", "--roles", "editor", "--can-invite");
    expect(out.join("")).toBe("Restored hanako (editor; can invite)\n");
    expect(await usersAdd(s2.client, "a", "admin")).toMatchObject({ restored: true });
    expect(s2.calls.at(-1)!.json).toEqual({ name: "a", roles: { "*": "admin" } });
  });

  it("users add without --roles is refused by commander and sends nothing", async () => {
    const s = server({ "POST /api/users": { user: user("hanako", { "*": "reader" }), restored: false } });
    vi.stubGlobal("fetch", s.fetchImpl);
    const program = buildProgram();
    for (const c of [program, ...program.commands, ...program.commands.flatMap((c) => c.commands)]) c.exitOverride().configureOutput({ writeErr: (t) => err.push(t) });
    await expect(program.parseAsync(["node", "femtocms", "users", "add", "hanako"])).rejects.toMatchObject({ code: "commander.missingMandatoryOptionValue" });
    expect(err.join("")).toContain("required option '--roles <table>' not specified");
    expect(s.calls).toEqual([]);
  });

  it("users update sends only what is given", async () => {
    const s = server({
      "PATCH /api/users/HaNaKo": { user: user("hanako", { "*": "editor" }) },
      "PATCH /api/users/Hana%20K": { user: user("Hana Kobayashi", { news: "editor" }) },
    });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "update", "HaNaKo", "--roles", "editor");
    expect(s.calls[0]).toEqual({ method: "PATCH", path: "/api/users/HaNaKo", json: { roles: { "*": "editor" } } });
    expect(out.join("")).toBe("Updated hanako: editor\n");
    await run("users", "update", "HaNaKo", "--no-can-invite");
    expect(s.calls[1]!.json).toEqual({ canInvite: false });
    await run("users", "update", "HaNaKo", "--independent", "--can-invite");
    expect(s.calls[2]!.json).toEqual({ invitedBy: null, canInvite: true });
    await run("users", "update", "Hana K", "--name", "Hana Kobayashi");
    expect(s.calls[3]).toEqual({ method: "PATCH", path: "/api/users/Hana%20K", json: { name: "Hana Kobayashi" } });
    expect(await usersUpdate(s.client, "HaNaKo", { roles: "reader,news=editor", canInvite: true })).toMatchObject({ user: { name: "hanako" } });
    expect(s.calls[4]!.json).toEqual({ roles: { "*": "reader", news: "editor" }, canInvite: true });
    await expect(run("users", "update", "HaNaKo")).rejects.toThrow(/^exit 2$/);
    expect(err.join("")).toContain("Give --roles, --can-invite, --no-can-invite, --independent or --name");
    await expect(usersUpdate(s.client, "HaNaKo", {})).rejects.toThrow("Give --roles, --can-invite, --no-can-invite, --independent or --name");
    expect(s.calls).toHaveLength(5);
  });

  it("users update prints the invitees now wider", async () => {
    const s = server({ "PATCH /api/users/dee": { user: user("dee", { news: "contributor" }, { canInvite: true }), widerInvitees: ["hana", "kim"] } });
    vi.stubGlobal("fetch", s.fetchImpl);
    await run("users", "update", "dee", "--roles", "news=contributor");
    expect(out.join("")).toBe("Updated dee: news=contributor\nNow wider than dee: hana, kim. A manager or admin decides whether to narrow them.\n");
    out.length = 0;
    await run("--json", "users", "update", "dee", "--roles", "news=contributor");
    expect(JSON.parse(out.join(""))).toMatchObject({ widerInvitees: ["hana", "kim"] });
  });

  it("--role, --collections, set-role, set-collections and rename name the new form and send nothing", async () => {
    const s = server({});
    vi.stubGlobal("fetch", s.fetchImpl);
    const FLAGS =
      "--role and --collections became --roles in 0.36.0: femtocms users add <name> --roles editor, or --roles news=editor,column=editor (change one with femtocms users update <name> --roles ...)";
    for (const args of [
      ["add", "ken", "--role", "editor"],
      ["add", "ken", "--role", "submitter", "--collections", "inquiries"],
      ["add", "ken", "--roles", "editor", "--collections", "news"],
      ["update", "ken", "--role", "editor"],
      ["update", "ken", "--collections", "news"],
    ]) {
      err.length = 0;
      await expect(run("users", ...args), args.join(" ")).rejects.toThrow(/^exit 2$/);
      expect(err.join(""), args.join(" ")).toBe(`Error: ${FLAGS}\n`);
    }
    for (const [cmd, ...rest] of [["set-role", "ken", "editor"], ["set-collections", "ken", "news", "--all"], ["rename", "ken", "kenji"], ["set-role", "ken", "manager", "--all", "-m", "why"]]) {
      err.length = 0;
      await expect(run("users", cmd!, ...rest), cmd).rejects.toThrow(/^exit 2$/);
      expect(err.join(""), cmd).toBe(`Error: users ${cmd} was removed in 0.36.0: use femtocms users update <name> --roles <table> (or --name <new>)\n`);
    }
    expect(s.calls).toEqual([]);
    // The removed forms are not shown in help.
    const users = buildProgram().commands.find((c) => c.name() === "users")!;
    expect(users.helpInformation()).not.toMatch(/set-role|set-collections|rename/);
    const add = users.commands.find((c) => c.name() === "add")!;
    expect(add.helpInformation()).not.toMatch(/--role\b(?!s)|--collections/);
  });

  it("a --roles syntax error is refused before any request", async () => {
    const s = server({});
    vi.stubGlobal("fetch", s.fetchImpl);
    for (const [args, text] of [
      [["add", "ken", "--roles", "editor,reader"], '--roles: give at most one bare role (it stands for "*")'],
      [["add", "ken", "--roles", "news=editor,news=reader"], '--roles: "news" appears twice'],
      [["update", "ken", "--roles", "news="], '--roles: "news=" has an empty name or role'],
      [["update", "ken", "--roles", " "], "--roles: give the roles"],
    ] as const) {
      err.length = 0;
      await expect(run("users", ...args), args.join(" ")).rejects.toThrow(/^exit 2$/);
      expect(err.join("")).toContain(text);
    }
    expect(s.calls).toEqual([]);
  });

  it("a Worker older than 0.36.0 (users with role and collections, no roles): list, add and update say to run femtocms upgrade", async () => {
    const UPGRADE = "This site's Worker is older than 0.36.0 and answers without role tables. Run femtocms upgrade, then run this again";
    const old = (name: string) => ({ id: `u_${name}`, name, role: "editor", collections: null, createdAt: "2026-12-01T00:00:00.000Z", removedAt: null });
    const s = server({
      "GET /api/me": { user: old("owner") },
      "GET /api/users": { items: [old("owner"), old("taro")] },
      "GET /api/keys": { items: [] },
      "POST /api/users": { user: old("hanako"), restored: false },
      "PATCH /api/users/taro": { user: old("taro") },
    });
    vi.stubGlobal("fetch", s.fetchImpl);
    for (const args of [["list"], ["list", "--json"], ["add", "hanako", "--roles", "editor"], ["update", "taro", "--name", "taro2"]]) {
      err.length = 0;
      await expect(run("users", ...args), args.join(" ")).rejects.toThrow(/^exit 2$/);
      expect(err.join(""), args.join(" ")).toContain(UPGRADE);
      expect(err.join(""), args.join(" ")).not.toContain("TypeError");
    }
    expect(out.join("")).toBe("");
    await expect(usersAdd(s.client, "hanako", "editor")).rejects.toThrow(UPGRADE);
    await expect(usersUpdate(s.client, "taro", { name: "taro2" })).rejects.toThrow(UPGRADE);
  });

  it("users remove sends DELETE without asking; --yes is an unknown option and sends nothing", async () => {
    const s = server({ "DELETE /api/users/hanako": { user: user("hanako", { "*": "contributor" }, { removedAt: "t" }) } });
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

});
