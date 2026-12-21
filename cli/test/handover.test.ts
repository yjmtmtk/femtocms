import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { keysCreate } from "../src/commands/keys";
import { KEY_STORAGE_LINE, handoverMessage, isWebsiteUrl } from "../../worker/src/core/handover";
import { parseRolesArg, type RoleTable } from "../../worker/src/core/roles";

/** The roles that get a handover message (a submitter gets a key, not an invitation). */
type HandoverRole = "reader" | "contributor" | "editor" | "manager" | "admin";
import { setExit } from "../src/output";
import { buildProgram } from "../src/index";
import { VERSION } from "../../worker/src/version";

const OWNER_KEY = "fcms_OWNEROWNEROWNEROWNEROWNEROWNER12";
const NEW_KEY = "fcms_NEWNEWNEWNEWNEWNEWNEWNEWNEWNEWN";
const TICKET = "fcmsi_TICKETTICKETTICKETTICKETTICKET12";
const UNTIL = "2026-12-27T09:30:15.000Z";

const URL_ = "https://cms.example.com";
const input = (role: HandoverRole, over: Partial<Parameters<typeof handoverMessage>[0]> = {}) => ({
  siteName: "Cafe Demo", userName: "Hana", url: URL_, invitation: TICKET, until: UNTIL, roles: { "*": role } as RoleTable, version: "9.8.7", ...over,
});
const ROLE_LINES: Record<HandoverRole, string> = {
  reader: "Readers read published entries, in collections that are not public too, through the CLI or the HTTP API; a read key cannot use MCP.",
  contributor: "Contributors write drafts and request a review; an editor, manager or admin publishes.",
  editor: "Editors write, publish and unpublish entries.",
  manager: "Managers write, publish and unpublish entries, add and remove managers, editors and contributors, and empty the trash.",
  admin: "Admins also change collections and manage every user and key (the owner's keys: the owner only).",
};

const note = (role: HandoverRole, website?: string): string[] => [
  'You are invited to the femtocms CMS "Cafe Demo", as Hana (' + role + ").",
  "CMS:        https://cms.example.com",
  ...(website ? [`Website:    ${website}   (its pages show the CMS content)`] : []),
  `Invitation: ${TICKET}`,
  "It is not a key: exchange it once for your own key, by 2026-12-27 09:30 UTC, with what your environment supports:",
  ...(role === "reader" ? [] : ["  - an MCP connector (claude.ai, ChatGPT, Claude Code): add https://cms.example.com/mcp and paste the invitation on its sign-in page"]),
  `  - a terminal: npx femtocms login --url https://cms.example.com --key ${TICKET}`,
  `  - an app or a script: POST https://cms.example.com/api/keys/redeem with {"invitation": "${TICKET}"}`,
  "Keep keys in the CLI profile (femtocms login saves them there), the OS keychain or an app's secret settings, never in a chat or an AI's memory.",
  "How to use femtocms (MCP, HTTP API or CLI):",
  "  https://unpkg.com/femtocms@9.8.7/docs/reference.md",
  ROLE_LINES[role],
  "Keep this invitation private.",
];

describe("handoverMessage", () => {
  it("is exactly the invitation note, for a contributor with a website", () => {
    expect(handoverMessage(input("contributor", { website: "https://cafe.example.com" }))).toBe(note("contributor", "https://cafe.example.com").join("\n"));
  });

  it("has the exact role line for every role, and no Website line without a website", () => {
    for (const role of ["reader", "contributor", "editor", "manager", "admin"] as const) {
      const lines = handoverMessage(input(role)).split("\n");
      expect(lines).toEqual(note(role));
      expect(lines.some((l) => l.startsWith("Website:"))).toBe(false);
    }
  });

  it("KEY_STORAGE_LINE is the one storage sentence", () => {
    expect(KEY_STORAGE_LINE).toBe(
      "Keep keys in the CLI profile (femtocms login saves them there), the OS keychain or an app's secret settings, never in a chat or an AI's memory.",
    );
  });

  it("isWebsiteUrl accepts absolute http(s) URLs with a host only", () => {
    for (const ok of ["https://cafe.example.com", "http://localhost:8080"]) expect(isWebsiteUrl(ok), ok).toBe(true);
    for (const bad of ["ftp://x", "cafe.example.com", "https://", ""]) expect(isWebsiteUrl(bad), bad).toBe(false);
  });

  it("names the table and keeps the line of the strongest role", () => {
    const lines = handoverMessage(input("editor", { roles: { news: "editor", column: "contributor", "*": "reader" } })).split("\n");
    expect(lines[0]).toBe('You are invited to the femtocms CMS "Cafe Demo", as Hana (editor in news; contributor in column; reader in every other collection).');
    expect(lines).toContain(ROLE_LINES.editor);
    expect(handoverMessage(input("editor", { roles: { news: "editor" } })).split("\n")[0]).toBe('You are invited to the femtocms CMS "Cafe Demo", as Hana (editor in news).');
  });

  it("uses the version it is given in the docs URL", () => {
    expect(handoverMessage(input("editor", { version: "1.2.3" }))).toContain("https://unpkg.com/femtocms@1.2.3/docs/reference.md");
  });

  it("names no client and holds the ticket three times (once on its own line, then in the terminal and script lines), never a key", () => {
    for (const role of ["contributor", "editor", "manager", "admin"] as const) {
      const m = handoverMessage(input(role, { website: "https://cafe.example.com" }));
      expect(m).not.toMatch(/claude mcp add|--transport|Authorization: Bearer/i);
      expect(m.split(TICKET)).toHaveLength(4);
      expect(m).not.toContain(OWNER_KEY);
      expect(m).not.toMatch(/fcms_[0-9a-zA-Z]/);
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
    { id: "u_owner", name: "owner", roles: { "*": "admin" }, removedAt: null },
    { id: "u_hana00000001", name: "Hana", roles: { "*": "contributor" }, removedAt: null },
    { id: "u_ed0000000001", name: "ed", roles: { "*": "editor" }, removedAt: null },
    { id: "u_mg0000000001", name: "mgr", roles: { "*": "manager" }, removedAt: null },
    { id: "u_rd0000000001", name: "reader1", roles: { "*": "reader" }, removedAt: null },
    { id: "u_sb0000000001", name: "form", roles: { inquiries: "submitter" }, removedAt: null },
    { id: "u_gone00000001", name: "gone", roles: { "*": "contributor" }, removedAt: "2026-12-01T00:00:00.000Z" },
    { id: "u_mx0000000001", name: "mixed", roles: { "*": "reader", news: "editor" }, removedAt: null },
  ];
  const info = { id: "k_9", user: { id: "u_hana00000001", name: "Hana" }, label: null, prefix: "fcms_NEWNEWNEWN", createdAt: "t", lastUsedAt: null, revokedAt: null };
  const ticketInfo = { ...info, prefix: "fcmsi_TICKETTICK", invitation: { until: UNTIL, used: false } };
  function server(over: { rootFails?: boolean; siteServing?: boolean; info?: object } = {}) {
    const calls: { method: string; path: string; json?: any }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ method, path: url.pathname, json: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      if (method === "POST" && url.pathname.endsWith("/keys")) {
        const sent = calls.at(-1)!.json;
        if (sent?.invitation === true) return Response.json({ invitation: TICKET, info: { ...ticketInfo, ...(over.info ?? {}) } }, { status: 201 });
        return Response.json({ key: NEW_KEY, info: over.info ?? info }, { status: 201 });
      }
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

  it("makes an invitation: sends invitation: true, builds the note from the ticket and info.invitation.until, and returns { info, invitation, ticket } with no key", async () => {
    const s = server();
    const r = await keysCreate(s.client, "hana", { invite: true });
    expect(posts(s.calls)).toEqual([{ method: "POST", path: "/api/users/hana/keys", json: { invitation: true } }]);
    expect(Object.keys(r).sort()).toEqual(["info", "invitation", "ticket"]);
    expect((r as { ticket: string }).ticket).toMatch(/^fcmsi_[A-Za-z0-9]{32}$/);
    expect(r.info).toEqual(ticketInfo);
    const note = (r as { invitation: string }).invitation;
    expect(note).toContain('You are invited to the femtocms CMS "Cafe Demo", as Hana (contributor).');
    expect(note).toContain(`CMS:        https://cms.example.com\n`);
    expect(note).toContain(`Invitation: ${TICKET}\n`);
    expect(note).toContain("by 2026-12-27 09:30 UTC");
    expect(note).toContain(`https://unpkg.com/femtocms@${VERSION}/docs/reference.md`);
    expect(note).not.toMatch(/claude mcp add/);
    expect(note).not.toContain("Website:");
    expect(note).not.toContain(NEW_KEY);
    expect(note).not.toContain(OWNER_KEY);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/users", "GET /api", "POST /api/users/hana/keys"]);
    expect(err.join("")).toBe("");
    expect(((await keysCreate(s.client, "u_ed0000000001", { invite: true })) as { invitation: string }).invitation).toContain("as ed (editor).");
  });

  it("keys create --invite for a manager prints the manager line", async () => {
    const s = server();
    const r = (await keysCreate(s.client, "mgr", { invite: true })) as { invitation: string };
    expect(r.invitation).toContain("as mgr (manager).");
    expect(r.invitation.split("\n")).toContain(ROLE_LINES.manager);
  });

  it("keys create --invite reads the user's roles: the note names the table and keeps the strongest role's line", async () => {
    const s = server();
    const r = (await keysCreate(s.client, "mixed", { invite: true })) as { invitation: string };
    expect(r.invitation).toContain("as mixed (editor in news; reader in every other collection).");
    expect(r.invitation.split("\n")).toContain(ROLE_LINES.editor);
  });

  it("never reads the collections", async () => {
    const s = server();
    await keysCreate(s.client, "Hana", { invite: true, website: "https://cafe.example.com" });
    expect(s.calls.some((c) => c.path === "/api/collections")).toBe(false);
  });

  it("--website adds the Website line", async () => {
    const s = server();
    const r = (await keysCreate(s.client, "Hana", { invite: true, website: "https://cafe.example.com" })) as { invitation: string };
    expect(r.invitation).toContain("Website:    https://cafe.example.com   (its pages show the CMS content)");
    expect(posts(s.calls)).toHaveLength(1);
  });

  it("--ip with --invite sends where along (the answer is taken as is: a Worker older than 0.33.0 refuses invitation itself)", async () => {
    const s = server({ info: { where: { ip: ["203.0.113.0/24"] } } });
    const r = (await keysCreate(s.client, "hana", { invite: true, ip: ["203.0.113.0/24"] })) as { invitation: string };
    expect(r.invitation).toContain(TICKET);
    expect(posts(s.calls)[0]!.json).toEqual({ invitation: true, where: { ip: ["203.0.113.0/24"] } });
    expect(s.calls.filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it("a plain key made by an older Worker without the --ip/--host rule is revoked at once and the command throws, never printing the key", async () => {
    const old = server();
    const e = await keysCreate(old.client, "hana", { host: ["admin.example.com"] }).catch((x: Error) => x);
    expect((e as Error).message).toBe(
      "This site's Worker is older than 0.32.0 and made the key without the --ip/--host rule, so the key was revoked at once. Run femtocms upgrade, then create the key again",
    );
    expect(old.calls.filter((c) => c.method === "DELETE")).toEqual([{ method: "DELETE", path: "/api/keys/k_9", json: undefined }]);
    expect((e as Error).message).not.toContain(NEW_KEY);
  });

  it("--invite on a Worker older than 0.36.0 (users without roles) says to run femtocms upgrade and makes no ticket", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/users") return Response.json({ items: [{ id: "u_hana00000001", name: "Hana", role: "contributor", collections: null, removedAt: null }] });
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    }) as typeof fetch;
    const client = new FemtoClient({ url: "https://cms.example.com/", key: OWNER_KEY }, fetchImpl);
    await expect(keysCreate(client, "hana", { invite: true })).rejects.toThrow(
      "This site's Worker is older than 0.36.0 and answers without role tables. Run femtocms upgrade, then run this again",
    );
    expect(calls).toEqual(["GET /api/users"]);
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
    expect(out.join("")).toContain("Website:    https://cafe.example.com");
    out.length = 0;
    s.calls.length = 0;
    await expect(buildProgram().parseAsync(["node", "femtocms", "keys", "create", "Hana", "--website", "https://cafe.example.com"])).rejects.toThrow("exit 2");
    expect(err.join("")).toContain("--website is only used with --invite");
    expect(s.calls).toEqual([]);
  });

  it("--replace goes along with --invite", async () => {
    const s = server();
    await keysCreate(s.client, "Hana", { invite: true, replace: true });
    expect(posts(s.calls)[0]!.json).toEqual({ invitation: true, replace: true });
  });

  it("--label goes along with --invite", async () => {
    const s = server();
    await keysCreate(s.client, "Hana", { invite: true, label: "cursor" });
    expect(posts(s.calls)[0]!.json).toEqual({ invitation: true, label: "cursor" });
  });

  it("--invite for a reader makes the invitation: no MCP connector line, the reader line", async () => {
    const s = server();
    const r = (await keysCreate(s.client, "reader1", { invite: true })) as { invitation: string };
    expect(posts(s.calls)).toHaveLength(1);
    const lines = r.invitation.split("\n");
    expect(lines.some((l) => l.includes("MCP connector") || l.includes("/mcp"))).toBe(false);
    expect(lines).toContain(ROLE_LINES.reader);
    expect(lines[0]).toContain("as reader1 (reader)");
    expect(lines.some((l) => l.startsWith("  - a terminal: npx femtocms login"))).toBe(true);
  });

  it("--invite for a submitter fails before any POST, like a reader", async () => {
    const s = server();
    await expect(keysCreate(s.client, "form", { invite: true })).rejects.toMatchObject({
      code: "bad_request", message: "form is a submitter, and submitters cannot use MCP, so there is no handover message",
      hint: "A submitter gets a key, not an invitation: femtocms keys create form makes one for the form's server.",
    });
    expect(posts(s.calls)).toEqual([]);
  });

  it("--invite for a removed user fails before any POST, with a hint that names the user like the server does", async () => {
    const s = server();
    for (const [ref, hint] of [
      ["gone", "Run users add gone --roles ... first."],
      ["u_gone00000001", "Run users add gone --roles ... first."],
    ]) {
      await expect(keysCreate(s.client, ref, { invite: true })).rejects.toMatchObject({ code: "not_found", hint });
    }
    expect(posts(s.calls)).toEqual([]);
  });

  it("--invite for a user missing from the caller's list shows the server's answer: no such user, or not theirs (a delegate's former invitee)", async () => {
    const calls: string[] = [];
    const answers: Record<string, { status: number; error: { code: string; message: string; hint: string } }> = {
      nobody: { status: 404, error: { code: "not_found", message: 'User "nobody" not found', hint: "Run users add nobody --roles ... first." } },
      hanako: { status: 403, error: { code: "forbidden", message: "You manage only the users you invited", hint: 'Ask a manager or admin to change "hanako".' } },
    };
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/users") return Response.json({ items: users });
      const a = answers[decodeURIComponent(path.split("/")[3] ?? "")];
      if (init?.method === "POST" && a) return Response.json({ error: a.error }, { status: a.status });
      // A user added between the list and the POST: the server makes the ticket, which the CLI revokes at once.
      if (init?.method === "POST" && path === "/api/users/late/keys") return Response.json({ invitation: TICKET, info: { ...ticketInfo, id: "k_late" } }, { status: 201 });
      if (init?.method === "DELETE" && path === "/api/keys/k_late") return Response.json({ ...ticketInfo, id: "k_late", revokedAt: "t" });
      return Response.json({ error: { code: "not_found", message: "no" } }, { status: 404 });
    }) as typeof fetch;
    const client = new FemtoClient({ url: "https://cms.example.com/", key: OWNER_KEY }, fetchImpl);
    for (const [ref, a] of Object.entries(answers)) {
      calls.length = 0;
      await expect(keysCreate(client, ref, { invite: true })).rejects.toMatchObject({ status: a.status, ...a.error });
      expect(calls).toEqual(["GET /api/users", `POST /api/users/${ref}/keys`]);
    }
    calls.length = 0;
    const late = await keysCreate(client, "late", { invite: true }).catch((e: Error) => e);
    expect((late as Error).message).toBe('User "late" was added while this ran, so its invitation was revoked at once. Run this again');
    expect((late as Error).message).not.toContain(TICKET);
    expect(calls).toEqual(["GET /api/users", "POST /api/users/late/keys", "DELETE /api/keys/k_late"]);
  });

  it("reads the site name from GET /api, so a site served by deploy --site (whose / is the page) still gets its name", async () => {
    const s = server({ siteServing: true });
    const r = (await keysCreate(s.client, "hana", { invite: true })) as { invitation: string };
    expect(r.invitation).toContain('femtocms CMS "Cafe Demo", as Hana (contributor).');
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/users", "GET /api", "POST /api/users/hana/keys"]);
  });

  it("a failed GET /api leaves no invitation behind", async () => {
    const s = server({ rootFails: true });
    await expect(keysCreate(s.client, "Hana", { invite: true })).rejects.toThrow();
    expect(posts(s.calls)).toEqual([]);
  });

  it("warns on stderr for a local URL and still creates the invitation", async () => {
    for (const url of ["http://127.0.0.1:8787", "http://localhost:8787"]) {
      err.length = 0;
      const s = server();
      const r = await keysCreate(new FemtoClient({ url, key: OWNER_KEY }, s.fetchImpl), "Hana", { invite: true });
      expect(err.join("")).toContain("Warning: this site is local, so your teammate cannot reach it. Run this against your deployed site.");
      expect((r as { invitation: string }).invitation).toContain(TICKET);
      expect(posts(s.calls)).toHaveLength(1);
    }
  });

  it("prints only the invitation to stdout; --json prints { info, invitation, ticket } with no key", async () => {
    const s = server();
    vi.stubGlobal("fetch", s.fetchImpl);
    vi.stubEnv("FEMTOCMS_URL", "https://cms.example.com");
    vi.stubEnv("FEMTOCMS_KEY", OWNER_KEY);
    await buildProgram().parseAsync(["node", "femtocms", "keys", "create", "Hana", "--invite"]);
    expect(out.join("")).toContain("Keep this invitation private.");
    expect(out.join("")).not.toContain(OWNER_KEY);
    out.length = 0;
    await buildProgram().parseAsync(["node", "femtocms", "--json", "keys", "create", "Hana", "--invite"]);
    const j = JSON.parse(out.join(""));
    expect(Object.keys(j).sort()).toEqual(["info", "invitation", "ticket"]);
    expect(j.ticket).toMatch(/^fcmsi_[A-Za-z0-9]{32}$/);
    expect(j.invitation).toContain(`Invitation: ${j.ticket}`);
    expect(out.join("")).not.toContain(NEW_KEY);
  });

  it("without --invite the result is { key, info } and nothing else is read", async () => {
    const s = server();
    const r = await keysCreate(s.client, "Hana");
    expect(Object.keys(r).sort()).toEqual(["info", "key"]);
    expect((r as { key: string }).key).toBe(NEW_KEY);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/users/Hana/keys"]);
  });

  it("--invite help says the invitation is exchanged once, within 7 days", () => {
    const create = buildProgram().commands.find((c) => c.name() === "keys")!.commands.find((c) => c.name() === "create")!;
    expect(create.options.find((o) => o.long === "--invite")!.description).toBe(
      "Print a short invitation for the person (CMS URL, a one-time invitation they exchange for their own key within 7 days, a link to the docs, role) instead of a key; with --json the answer also holds the ticket (fcmsi_...) alone as ticket",
    );
  });
});

describe("keys create --roles help", () => {
  it("shows an example the server accepts (a visitor entry needs a reader, contributor or editor \"*\")", () => {
    const sub = buildProgram().commands.find((c) => c.name() === "keys")!.commands.find((c) => c.name() === "create")!;
    const help = sub.options.find((o) => o.long === "--roles")!.description;
    expect(help).toContain("such as reader, or reader,payroll=visitor;");
    expect(help).not.toContain("news=contributor,payroll=visitor");
    expect(parseRolesArg("reader,payroll=visitor")).toEqual({ "*": "reader", payroll: "visitor" });
  });
});
