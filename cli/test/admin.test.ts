import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, saveConfig } from "../src/config";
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
  fetchMock = vi.fn(async () => Response.json({ user: { id: "u_1", name: "hanako", role: "contributor" } }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
    expect(parsed).toEqual({ profile: "prod", url: "https://cms.test", keyPrefix: KEY.slice(0, 16), user: { name: "hanako", role: "contributor" }, headers: [] });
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
