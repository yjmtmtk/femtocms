import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configPath, loadConfig, saveConfig } from "../src/config";
import { ensureLocalDir, writeLocalState } from "../src/deploy/local";
import { setExit } from "../src/output";
import { buildProgram } from "../src/index";

const KEY = "fcms_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";

let tmp: string;
let savedXdg: string | undefined;
let out: string[];
let err: string[];
let fetchMock: ReturnType<typeof vi.fn>;

async function run(...args: string[]) {
  await buildProgram().parseAsync(["node", "femtocms", ...args]);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "femtocms-admin-"));
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmp;
  out = [];
  err = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
  vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(String(s)), true)) as never);
  setExit((code) => {
    throw new Error(`exit ${code}`);
  });
  fetchMock = vi.fn(async () => Response.json({ user: { id: "u_1", name: "hanako", roles: { "*": "contributor" }, canInvite: false, role: "contributor" } }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setExit((code) => process.exit(code));
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(tmp, { recursive: true, force: true });
});

describe("login", () => {
  it("verifies the key with GET /api/me (any role), saves it under a name taken from the host and makes it current", async () => {
    await run("login", "--url", "https://My-Site.example.com/", "--key", KEY);
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://my-site.example.com/api/me");
    expect(loadConfig()).toEqual({
      current: "my-site-example-com",
      profiles: { "my-site-example-com": { url: "https://My-Site.example.com", key: KEY } },
    });
  });

  it("accepts a contributor key and prints Logged in as <name> (<role>)", async () => {
    await run("login", "--url", "https://cms.test", "--key", KEY, "--name", "prod");
    expect(out.join("")).toContain("Logged in as hanako (contributor)");
    expect(loadConfig().current).toBe("prod");
  });

  it("names the role table: Logged in as <name> (<roles in prose>)", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ user: { id: "u_1", name: "hanako", roles: { news: "editor" }, canInvite: false, role: "editor" } }));
    await run("login", "--url", "https://cms.test", "--key", KEY, "--name", "prod");
    expect(out.join("")).toContain("Logged in as hanako (editor in news)\n");
    out.length = 0;
    fetchMock.mockResolvedValueOnce(Response.json({ user: { id: "u_1", name: "hanako", roles: { "*": "reader", news: "editor", payroll: "visitor" }, canInvite: true, role: "editor" } }));
    await run("login", "--url", "https://cms.test", "--key", KEY, "--name", "prod");
    expect(out.join("")).toContain("Logged in as hanako (editor in news; reader in every other collection; none in payroll)\n");
  });

  it("does not reject a key in an old format before sending it", async () => {
    await run("login", "--url", "https://cms.test", "--key", "fcms_admin_OLDFORMAT", "--name", "old");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("accepts --name and prints only the first 16 characters of the key, never the whole key", async () => {
    await run("login", "--url", "https://cms.test", "--key", KEY, "--name", "prod");
    expect(loadConfig().current).toBe("prod");
    const all = out.join("") + err.join("");
    expect(all).toContain("prod");
    expect(all).toContain(KEY.slice(0, 16));
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(KEY.slice(0, 20));
  });

  it("does not print the key with --json either", async () => {
    await run("--json", "login", "--url", "https://cms.test", "--key", KEY, "--name", "prod");
    const parsed = JSON.parse(out.join(""));
    expect(parsed).toEqual({ profile: "prod", url: "https://cms.test", keyPrefix: KEY.slice(0, 16), user: { name: "hanako", role: "contributor", roles: { "*": "contributor" } }, headers: [] });
  });

  it("exits with an error without saving when verification fails (and does not print the key)", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: { code: "unauthorized", message: "Invalid API key" } }, { status: 401 }),
    );
    await expect(run("login", "--url", "https://cms.test", "--key", KEY)).rejects.toThrow("exit 1");
    expect(loadConfig()).toEqual({ profiles: {} });
    expect(err.join("")).toContain("Invalid API key");
    expect(err.join("") + out.join("")).not.toContain(KEY);
  });

  it("a 401 Invalid API key at login prints the CLI's hint in place of the server's, in --json too", async () => {
    const answer = () => Response.json({ error: { code: "unauthorized", message: "Invalid API key", hint: "Send the key in the Authorization header" } }, { status: 401 });
    const HINT = "Check that you copied the whole key (fcms_ and 32 letters and digits). A revoked key cannot be used: ask whoever gave it to you for a new invitation.";
    fetchMock.mockResolvedValueOnce(answer());
    await expect(run("login", "--url", "https://cms.test", "--key", KEY)).rejects.toThrow("exit 1");
    expect(err.join("")).toContain(`Hint: ${HINT}`);
    expect(err.join("")).not.toContain("Authorization header");
    err.length = 0;
    fetchMock.mockResolvedValueOnce(answer());
    await expect(run("--json", "login", "--url", "https://cms.test", "--key", KEY)).rejects.toThrow("exit 1");
    expect(JSON.parse(err.join("")).error.hint).toBe(HINT);
    expect(err.join("")).not.toContain(KEY);
  });

  it("still derives a name when the host cannot be used as is (e.g. localhost:8787)", async () => {
    await run("login", "--url", "http://localhost:8787", "--key", KEY);
    expect(loadConfig().current).toBe("localhost");
  });

  it("refuses http:// for anything but a local site: the key would travel in cleartext", async () => {
    await expect(run("login", "--url", "http://cms.test", "--key", KEY)).rejects.toThrow("exit 2");
    expect(loadConfig()).toEqual({ profiles: {} });
    expect(err.join("")).toContain("Use https://");
    expect(err.join("") + out.join("")).not.toContain(KEY);
  });
});

describe("login --header", () => {
  const SECRET = "s3cr3t-VALUE-9f2c";
  const H = ["--header", "CF-Access-Client-Id: id.access", "--header", `CF-Access-Client-Secret: ${SECRET}`];
  const heard = () => out.join("") + err.join("");

  it("sends the headers on the /api/me check, saves them beside the key, and prints names only", async () => {
    await run("login", "--url", "https://cms.test", "--key", KEY, "--name", "prod", ...H);
    const sent = new Headers((fetchMock.mock.calls[0]![1] as RequestInit).headers);
    expect(sent.get("cf-access-client-id")).toBe("id.access");
    expect(sent.get("cf-access-client-secret")).toBe(SECRET);
    expect(loadConfig().profiles.prod).toEqual({
      url: "https://cms.test", key: KEY, headers: { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": SECRET },
    });
    expect(out.join("")).toContain("Headers: CF-Access-Client-Id, CF-Access-Client-Secret");
    expect(heard()).not.toContain(SECRET);
    expect(heard()).not.toContain("id.access");
  });

  it("--json lists the names, never the values", async () => {
    await run("--json", "login", "--url", "https://cms.test", "--key", KEY, "--name", "prod", ...H);
    expect(JSON.parse(out.join(""))).toMatchObject({ headers: ["CF-Access-Client-Id", "CF-Access-Client-Secret"] });
    expect(heard()).not.toContain(SECRET);
  });

  it("without --header: no Headers line, and the saved profile has no headers property", async () => {
    await run("login", "--url", "https://cms.test", "--key", KEY, "--name", "prod");
    expect(out.join("")).not.toContain("Headers:");
    expect("headers" in loadConfig().profiles.prod!).toBe(false);
    expect(new Headers((fetchMock.mock.calls[0]![1] as RequestInit).headers).has("cf-access-client-id")).toBe(false);
  });

  it("a bad --header stops before any request or save and never prints the value", async () => {
    for (const [bad, message] of [
      [`CF-Access-Client-Secret ${SECRET}`, '--header must be "Name: value" (no ":" found)'],
      [`Authorization: ${SECRET}`, "femtocms sets Authorization itself, so it cannot be a profile header (the key goes in --key)"],
      [`X-A: ${SECRET}\r\nX-B: 1`, "The value of the header X-A is empty or has a line break or control character"],
    ] as const) {
      await expect(run("login", "--url", "https://cms.test", "--key", KEY, "--header", bad)).rejects.toThrow("exit 2");
      expect(err.join("")).toContain(message);
      expect(heard()).not.toContain(SECRET);
      err.length = 0;
    }
    await expect(run("login", "--url", "https://cms.test", "--key", KEY, "--header", `X-A: ${SECRET}`, "--header", "x-a: 2")).rejects.toThrow("exit 2");
    expect(err.join("")).toContain("The header x-a is given twice");
    expect(heard()).not.toContain(SECRET);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(loadConfig()).toEqual({ profiles: {} });
  });

  it("a failed check does not save and does not print the value", async () => {
    fetchMock.mockResolvedValueOnce(new Response("denied", { status: 403 }));
    await expect(run("login", "--url", "https://cms.test", "--key", KEY, "--name", "prod", ...H)).rejects.toThrow("exit 1");
    expect(loadConfig()).toEqual({ profiles: {} });
    expect(heard()).not.toContain(SECRET);
  });

  it("an Access redirect is reported, not followed, and does not print the value", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://team.cloudflareaccess.com/x" } }));
    await expect(run("login", "--url", "https://cms.test", "--key", KEY, "--name", "prod", ...H)).rejects.toThrow("exit 1");
    expect((fetchMock.mock.calls[0]![1] as RequestInit).redirect).toBe("manual");
    expect(err.join("")).toContain("HTTP 302");
    expect(heard()).not.toContain(SECRET);
  });
});

describe("login keeps site", () => {
  const SITE = { workerName: "femtocms-prod", d1Id: "d1", bucket: "b", accountId: "acc", plan: "free" as const };
  const answerWith = (site: unknown, apiStatus = 200) => {
    const calls: string[] = [];
    fetchMock.mockImplementation(async (input: URL | string) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === "/api/me") return Response.json({ user: { id: "u_1", name: "hanako", role: "admin" } });
      return apiStatus === 200 ? Response.json({ name: "femtocms", site, version: "0.32.0" }) : new Response("<html>", { status: apiStatus });
    });
    return calls;
  };
  const seed = () => saveConfig({ current: "prod", profiles: { prod: { url: "https://prod.workers.dev", key: "fcms_old", site: SITE } } });

  it("keeps the site when GET /api on the new URL (with the headers) names the same Worker", async () => {
    seed();
    answerWith("femtocms-prod");
    await run("login", "--url", "https://admin.example.com", "--key", KEY, "--name", "prod", "--header", "CF-Access-Client-Id: id");
    expect(loadConfig().profiles.prod).toEqual({ url: "https://admin.example.com", key: KEY, headers: { "CF-Access-Client-Id": "id" }, site: SITE });
    const api = fetchMock.mock.calls.find((c) => new URL(String(c[0])).pathname === "/api")!;
    expect(new Headers((api[1] as RequestInit).headers).get("cf-access-client-id")).toBe("id");
  });

  it("drops the site when the answer names another Worker, has no site, is not JSON or fails: saved exactly as given", async () => {
    for (const [site, status] of [["someone-else", 200], [undefined, 200], ["femtocms-prod", 500], ["femtocms-prod", 404]] as const) {
      seed();
      answerWith(site, status);
      await run("login", "--url", "https://other.example.com", "--key", KEY, "--name", "prod");
      expect(loadConfig().profiles.prod).toEqual({ url: "https://other.example.com", key: KEY });
    }
  });

  it("asks GET /api only when the profile of that name has a site", async () => {
    saveConfig({ current: "prod", profiles: { prod: { url: "https://prod.workers.dev", key: "fcms_old" } } });
    const calls = answerWith("femtocms-prod");
    await run("login", "--url", "https://x.example.com", "--key", KEY, "--name", "prod");
    expect(calls).toEqual(["/api/me"]);
    expect(loadConfig().profiles.prod).toEqual({ url: "https://x.example.com", key: KEY });
  });
});

describe("logout", () => {
  beforeEach(() => {
    saveConfig({
      current: "a",
      profiles: { a: { url: "https://a", key: KEY }, b: { url: "https://b", key: KEY } },
    });
  });

  it("without --name, removes the current profile and clears current", async () => {
    await run("logout");
    expect(loadConfig()).toEqual({ profiles: { b: { url: "https://b", key: KEY } } });
    expect(out.join("") + err.join("")).not.toContain(KEY);
  });

  it("removes the profile given with --name and leaves current as it is", async () => {
    await run("logout", "--name", "b");
    expect(loadConfig()).toEqual({ current: "a", profiles: { a: { url: "https://a", key: KEY } } });
  });

  it("an unknown name is an error", async () => {
    await expect(run("logout", "--name", "zzz")).rejects.toThrow("exit 2");
    expect(err.join("")).toContain("zzz");
  });

  it("is an error when there is no current profile and no --name", async () => {
    saveConfig({ profiles: {} });
    await expect(run("logout")).rejects.toThrow("exit 2");
  });
});

describe("--version", () => {
  it("reports the package.json version", async () => {
    const { default: pkg } = await import("../../package.json");
    expect(buildProgram().version()).toBe(pkg.version);
  });
});

describe("login with an invitation", () => {
  const TICKET = "fcmsi_" + "T".repeat(32);
  const NEWKEY = "fcms_" + "N".repeat(32);
  const INFO = { id: "k_1", user: { id: "u_1", name: "hanako" }, label: null };
  const heard = () => out.join("") + err.join("");
  const noSecrets = () => {
    expect(heard()).not.toContain(TICKET);
    expect(heard()).not.toContain(NEWKEY);
    expect(heard()).not.toMatch(/fcmsi_[A-Za-z0-9]{10,}/);
  };
  const serve = (opts: { me?: Response; redeem?: Response } = {}) => {
    const calls: { method: string; path: string; auth: string | null; body: unknown; headers: Headers }[] = [];
    fetchMock.mockImplementation(async (input: URL | string, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method ?? "GET", path, auth: headers.get("authorization"), body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined, headers });
      if (path === "/api/keys/redeem") return opts.redeem ?? Response.json({ key: NEWKEY, info: INFO }, { status: 201 });
      if (path === "/api/me") return opts.me ?? Response.json({ user: { id: "u_1", name: "hanako", role: "editor" } });
      return Response.json({ name: "femtocms", site: "femtocms-prod" });
    });
    return calls;
  };

  it("exchanges the invitation (no key, no message), saves the new key, then checks GET /api/me with it; the key is never printed", async () => {
    const calls = serve();
    await run("login", "--url", "https://cms.test", "--key", TICKET, "--name", "prod");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/keys/redeem", "GET /api/me"]);
    expect(calls[0]!.auth).toBeNull();
    expect(calls[0]!.body).toEqual({ invitation: TICKET });
    expect(calls[0]!.headers.has("femtocms-message")).toBe(false);
    expect(calls[1]!.auth).toBe(`Bearer ${NEWKEY}`);
    expect(loadConfig()).toEqual({ current: "prod", profiles: { prod: { url: "https://cms.test", key: NEWKEY } } });
    expect(out.join("")).toBe(
      `Exchanged the invitation for your own key, saved in profile prod (it is not shown).\n` +
        `Logged in as hanako (editor)\nProfile: prod (https://cms.test) key: ${NEWKEY.slice(0, 16)}...\n`,
    );
    noSecrets();
  });

  it("--json adds redeemed: true and holds only the prefix", async () => {
    serve();
    await run("--json", "login", "--url", "https://cms.test", "--key", TICKET, "--name", "prod");
    expect(JSON.parse(out.join(""))).toEqual({
      profile: "prod", url: "https://cms.test", keyPrefix: NEWKEY.slice(0, 16), user: { name: "hanako", role: "editor" }, headers: [], redeemed: true,
    });
    noSecrets();
  });

  it("a plain key login has no redeemed property", async () => {
    await run("--json", "login", "--url", "https://cms.test", "--key", KEY, "--name", "prod");
    expect(JSON.parse(out.join(""))).not.toHaveProperty("redeemed");
  });

  it("sends the profile's headers on the exchange and on /api/me", async () => {
    const calls = serve();
    await run("login", "--url", "https://cms.test", "--key", TICKET, "--name", "prod", "--header", "CF-Access-Client-Id: id.access");
    expect(calls[0]!.headers.get("cf-access-client-id")).toBe("id.access");
    expect(calls[1]!.headers.get("cf-access-client-id")).toBe("id.access");
    expect(loadConfig().profiles.prod).toEqual({ url: "https://cms.test", key: NEWKEY, headers: { "CF-Access-Client-Id": "id.access" } });
    expect(out.join("")).toContain("Headers: CF-Access-Client-Id");
    noSecrets();
  });

  it("keeps the profile's site when GET /api names the same Worker (with the new key), and drops it otherwise", async () => {
    const SITE = { workerName: "femtocms-prod", d1Id: "d1", bucket: "b", accountId: "acc", plan: "free" as const };
    saveConfig({ current: "prod", profiles: { prod: { url: "https://prod.workers.dev", key: "fcms_old", site: SITE } } });
    const calls = serve();
    await run("login", "--url", "https://admin.example.com", "--key", TICKET, "--name", "prod");
    expect(loadConfig().profiles.prod).toEqual({ url: "https://admin.example.com", key: NEWKEY, site: SITE });
    expect(calls.find((c) => c.path === "/api")!.auth).toBe(`Bearer ${NEWKEY}`);
    saveConfig({ current: "prod", profiles: { prod: { url: "https://prod.workers.dev", key: "fcms_old", site: { ...SITE, workerName: "other" } } } });
    await run("login", "--url", "https://admin.example.com", "--key", TICKET, "--name", "prod");
    expect(loadConfig().profiles.prod).toEqual({ url: "https://admin.example.com", key: NEWKEY });
  });

  it("an unwritable config stops before the exchange (the invitation stays unused)", async () => {
    const calls = serve();
    const dir = join(tmp, "femtocms");
    mkdirSync(dir);
    chmodSync(dir, 0o500);
    try {
      await expect(run("login", "--url", "https://cms.test", "--key", TICKET, "--name", "prod")).rejects.toThrow("exit 2");
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(calls).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    noSecrets();
  });

  it("a corrupt config stops before the exchange", async () => {
    const calls = serve();
    mkdirSync(join(tmp, "femtocms"));
    const { writeFileSync } = await import("node:fs");
    writeFileSync(configPath(), "{not json");
    await expect(run("login", "--url", "https://cms.test", "--key", TICKET)).rejects.toThrow("exit 2");
    expect(calls).toEqual([]);
  });

  it("a refused exchange saves nothing and prints neither the ticket nor a key", async () => {
    serve({ redeem: Response.json({ error: { code: "conflict", message: "This invitation was already exchanged", hint: "Ask for a new one." } }, { status: 409 }) });
    await expect(run("login", "--url", "https://cms.test", "--key", TICKET, "--name", "prod")).rejects.toThrow("exit 1");
    expect(loadConfig()).toEqual({ profiles: {} });
    expect(err.join("")).toContain("This invitation was already exchanged");
    noSecrets();
  });

  it("when GET /api/me fails after the exchange, the key stays saved and the error says so", async () => {
    serve({ me: Response.json({ error: { code: "server_error", message: "boom" } }, { status: 500 }) });
    await expect(run("login", "--url", "https://cms.test", "--key", TICKET, "--name", "prod")).rejects.toThrow("exit 2");
    expect(loadConfig().profiles.prod!.key).toBe(NEWKEY);
    expect(err.join("")).toContain("The invitation was exchanged and the key saved in profile prod, but GET /api/me failed: boom");
    noSecrets();
  });

  it("an fcmsi_ value that is not a whole invitation is refused before any request, saving nothing", async () => {
    for (const bad of ["fcmsi_short", "fcmsi_" + "T".repeat(33), "fcmsi_" + "T".repeat(31) + "-"]) {
      await expect(run("login", "--url", "https://cms.test", "--key", bad, "--name", "prod")).rejects.toThrow("exit 2");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(loadConfig()).toEqual({ profiles: {} });
    expect(err.join("")).toContain(
      "This looks like an invitation but is not complete: copy the whole fcmsi_... text (fcmsi_ and 32 letters and digits)",
    );
    expect(out.join("")).toBe("");
  });

  it("a save that fails after the exchange says the invitation is used up and names the key to revoke; no secret is printed", async () => {
    const dir = join(tmp, "femtocms");
    mkdirSync(dir);
    const calls = serve();
    fetchMock.mockImplementation(async (input: URL | string) => {
      const path = new URL(String(input)).pathname;
      calls.push({ method: "", path, auth: null, body: undefined, headers: new Headers() });
      if (path === "/api/keys/redeem") {
        chmodSync(dir, 0o500); // the config stops being writable between the exchange and the save
        return Response.json({ key: NEWKEY, info: INFO }, { status: 201 });
      }
      return Response.json({ user: { id: "u_1", name: "hanako", role: "editor" } });
    });
    try {
      await expect(run("--json", "login", "--url", "https://cms.test", "--key", TICKET, "--name", "prod")).rejects.toThrow("exit 2");
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(calls.map((c) => c.path)).toEqual(["/api/keys/redeem"]);
    const message = JSON.stringify(JSON.parse(err.join("").trim()).error ?? err.join(""));
    expect(err.join("")).toMatch(
      /The invitation was exchanged, but saving the key in profile prod failed \(.+\): the invitation is used up\. Ask whoever invited you to revoke key k_1 and invite you again/,
    );
    expect(message).not.toContain(NEWKEY);
    expect(out.join("")).toBe("");
    noSecrets();
  });

  it("the --key help names both kinds", () => {
    const login = buildProgram().commands.find((c) => c.name() === "login")!;
    expect(login.options.find((o) => o.long === "--key")!.description).toBe(
      "API key (fcms_...) or invitation (fcmsi_...): an invitation is exchanged once for your own key, which is saved and never shown",
    );
  });
});

describe("keys rotate", () => {
  const OLD = "fcms_" + "O".repeat(32);
  const NEWKEY = "fcms_" + "R".repeat(32);
  const INFO = { id: "k_1", user: { id: "u_1", name: "hanako" }, label: "laptop" };
  const heard = () => out.join("") + err.join("");
  const noSecrets = () => {
    expect(heard()).not.toContain(NEWKEY);
    expect(heard()).not.toContain(OLD);
    expect(heard()).not.toMatch(/fcmsi?_[A-Za-z0-9_-]{17,}/);
  };
  const serve = (children = { kept: 2, revoked: 0 }, status = 200) => {
    const calls: { method: string; path: string; auth: string | null; body: unknown; message: string | null }[] = [];
    fetchMock.mockImplementation(async (input: URL | string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        method: init?.method ?? "GET", path: new URL(String(input)).pathname, auth: headers.get("authorization"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined, message: headers.get("femtocms-message"),
      });
      return status === 200
        ? Response.json({ key: NEWKEY, info: INFO, children })
        : Response.json({ error: { code: "forbidden", message: "A child key cannot rotate" } }, { status });
    });
    return calls;
  };
  const seed = () => saveConfig({ current: "prod", profiles: { prod: { url: "https://cms.test", key: OLD, headers: { "X-A": "1" } }, other: { url: "https://o.test", key: "fcms_other" } } });

  it("rotates, saves the new key in the profile, keeps the rest of the config, and prints the prefix only", async () => {
    seed();
    const calls = serve();
    await run("keys", "rotate");
    expect(calls).toEqual([{ method: "POST", path: "/api/keys/rotate", auth: `Bearer ${OLD}`, body: undefined, message: null }]);
    expect(loadConfig()).toEqual({
      current: "prod",
      profiles: { prod: { url: "https://cms.test", key: NEWKEY, headers: { "X-A": "1" } }, other: { url: "https://o.test", key: "fcms_other" } },
    });
    expect(out.join("")).toBe(`Rotated k_1: new key ${NEWKEY.slice(0, 16)}... saved in profile prod; 2 child keys kept\n`);
    noSecrets();
  });

  it("--revoke-children sends the field; the message says revoked", async () => {
    seed();
    const calls = serve({ kept: 0, revoked: 1 });
    await run("keys", "rotate", "--revoke-children", "-m", "leaked");
    expect(calls[0]!.body).toEqual({ revokeChildren: true });
    expect(calls[0]!.message).toBe("leaked");
    expect(out.join("")).toBe(`Rotated k_1: new key ${NEWKEY.slice(0, 16)}... saved in profile prod; 1 child key revoked\n`);
    noSecrets();
  });

  it("pluralizes by count", async () => {
    seed();
    serve({ kept: 1, revoked: 0 });
    await run("keys", "rotate");
    expect(out.join("")).toContain("; 1 child key kept");
    out.length = 0;
    serve({ kept: 0, revoked: 0 });
    await run("keys", "rotate");
    expect(out.join("")).toContain("; 0 child keys kept");
  });

  it("--json: { profile, id, keyPrefix, children }, never the key", async () => {
    seed();
    serve({ kept: 3, revoked: 0 });
    await run("--json", "keys", "rotate");
    expect(JSON.parse(out.join(""))).toEqual({ profile: "prod", id: "k_1", keyPrefix: NEWKEY.slice(0, 16), children: { kept: 3, revoked: 0 } });
    noSecrets();
  });

  it("--profile picks the profile that is rotated", async () => {
    seed();
    const calls = serve();
    await run("--profile", "other", "keys", "rotate");
    expect(calls[0]!.auth).toBe("Bearer fcms_other");
    expect(loadConfig().profiles.other!.key).toBe(NEWKEY);
    expect(loadConfig().profiles.prod!.key).toBe(OLD);
  });

  it("a connection from FEMTOCMS_URL and FEMTOCMS_KEY is refused before any config read or request", async () => {
    vi.stubEnv("FEMTOCMS_URL", "https://cms.test");
    vi.stubEnv("FEMTOCMS_KEY", OLD);
    mkdirSync(join(tmp, "femtocms"));
    const { writeFileSync } = await import("node:fs");
    writeFileSync(configPath(), "{corrupt");
    await expect(run("keys", "rotate")).rejects.toThrow("exit 2");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(err.join("")).toContain(
      "The key comes from FEMTOCMS_KEY, so the CLI cannot save a new one: rotate with a saved profile (femtocms login), or call POST /api/keys/rotate and store the key yourself",
    );
    expect(err.join("")).not.toContain("corrupt");
  });

  describe("in a project folder", () => {
    let proj: string;
    let cwd: string;
    beforeEach(() => {
      cwd = process.cwd();
      proj = mkdtempSync(join(tmpdir(), "femtocms-rotate-proj-"));
    });
    afterEach(() => {
      process.chdir(cwd);
      rmSync(proj, { recursive: true, force: true });
    });
    const link = (production?: string) => {
      writeLocalState(ensureLocalDir(proj), { version: 1, d1Id: "11111111-2222-3333-4444-555555555555", key: "fcms_" + "L".repeat(32), port: 8787, ...(production ? { production } : {}) });
      process.chdir(proj);
    };

    it("the local site is refused before any request", async () => {
      seed();
      link();
      await expect(run("keys", "rotate")).rejects.toThrow("exit 2");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(err.join("")).toContain("The local site's owner key belongs to femtocms dev and is not rotated");
      await expect(run("--local", "keys", "rotate")).rejects.toThrow("exit 2");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("a folder linked to a saved production profile rotates that profile's key", async () => {
      seed();
      link("prod");
      const calls = serve();
      await run("keys", "rotate");
      expect(calls[0]!.auth).toBe(`Bearer ${OLD}`);
      expect(loadConfig().profiles.prod!.key).toBe(NEWKEY);
      expect(out.join("")).toContain("saved in profile prod");
    });

    it("a saved profile named local is not the local site", async () => {
      saveConfig({ current: "local", profiles: { local: { url: "https://cms.test", key: OLD } } });
      const calls = serve();
      await run("keys", "rotate");
      expect(calls).toHaveLength(1);
      expect(loadConfig().profiles.local!.key).toBe(NEWKEY);
    });
  });

  it("an unwritable config stops before the request", async () => {
    seed();
    const calls = serve();
    const { chmodSync: chmod } = await import("node:fs");
    chmod(join(tmp, "femtocms"), 0o500);
    try {
      await expect(run("keys", "rotate")).rejects.toThrow("exit 2");
    } finally {
      chmod(join(tmp, "femtocms"), 0o700);
    }
    expect(calls).toEqual([]);
    expect(loadConfig().profiles.prod!.key).toBe(OLD);
  });

  it("a refusal from the server leaves the saved key alone", async () => {
    seed();
    serve(undefined, 403);
    await expect(run("keys", "rotate")).rejects.toThrow("exit 1");
    expect(err.join("")).toContain("A child key cannot rotate");
    expect(loadConfig().profiles.prod!.key).toBe(OLD);
  });

  it("when saving the new key fails, the error says the old key no longer works and never prints a key", async () => {
    seed();
    const calls = serve();
    // The config is writable for the proof, then the profile is removed by someone else before the save.
    fetchMock.mockImplementationOnce(async (input: URL | string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, auth: null, body: undefined, message: null });
      saveConfig({ profiles: {} });
      return Response.json({ key: NEWKEY, info: INFO, children: { kept: 0, revoked: 0 } });
    });
    await expect(run("keys", "rotate")).rejects.toThrow("exit 2");
    expect(err.join("")).toContain("The key was rotated, but saving it in profile prod failed (");
    expect(err.join("")).toContain("): the old key no longer works. Ask a manager or admin for a new key (the owner: femtocms deploy --new-owner-key)");
    noSecrets();
  });

  it("the help texts", () => {
    const cmd = buildProgram().commands.find((c) => c.name() === "keys")!.commands.find((c) => c.name() === "rotate")!;
    expect(cmd.description()).toBe("Give your key a new secret and save it in the profile (the old one stops at once); child keys are kept unless --revoke-children");
    expect(cmd.options.find((o) => o.long === "--revoke-children")!.description).toBe(
      "Also revoke every child key of this key: use it when the key may have leaked (whoever had it could have made child keys)",
    );
    expect(cmd.options.some((o) => o.long === "--message")).toBe(true);
  });
});
