import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { configPath, profileHeaders, resolveProfile, saveConfig } from "../src/config";
import { checkHeaders, parseHeaderFlag } from "../src/headers";

const SECRET = "s3cr3t-VALUE-9f2c";

/** The message of the error `fn` throws; fails when it does not throw. */
function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("did not throw");
}

describe("parseHeaderFlag", () => {
  it("splits at the first colon and trims name and value", () => {
    expect(parseHeaderFlag(["CF-Access-Client-Id: abc.access", " X-Token :  a:b:c  "])).toEqual({
      "CF-Access-Client-Id": "abc.access",
      "X-Token": "a:b:c",
    });
  });

  it("a value with no colon says so and never echoes the value", () => {
    const m = messageOf(() => parseHeaderFlag([`CF-Access-Client-Secret ${SECRET}`]));
    expect(m).toBe('--header must be "Name: value" (no ":" found)');
    expect(m).not.toContain(SECRET);
  });

  it("refuses a name that is not an HTTP token", () => {
    for (const bad of ["Bad(Name)", "", "näme"]) {
      const m = messageOf(() => parseHeaderFlag([`${bad}: ${SECRET}`]));
      expect(m).toBe(`The header name "${bad}" is not a valid HTTP header name`);
      expect(m).not.toContain(SECRET);
    }
  });

  it("a name with a space or \"=\" (a mistyped separator) is not echoed: part of a secret may be in it", () => {
    const expected = 'A header name is not a valid HTTP header name (it holds a space or "="); write "Name: value"';
    for (const flag of [`X-Token=${SECRET}:def`, `CF-Access-Client-Secret ${SECRET}:def`, `Bad Name: ${SECRET}`]) {
      const m = messageOf(() => parseHeaderFlag([flag]));
      expect(m).toBe(expected);
      expect(m).not.toContain(SECRET);
      expect(m).not.toContain("X-Token");
    }
  });

  it("refuses the names femtocms sets itself, whatever the case", () => {
    for (const name of ["Authorization", "femtocms-message", "HOST", "Content-Type", "content-length", "Transfer-Encoding", "Connection"]) {
      const m = messageOf(() => parseHeaderFlag([`${name}: ${SECRET}`]));
      const tail = name === "Authorization" ? " (the key goes in --key)" : "";
      expect(m).toBe(`femtocms sets ${name} itself, so it cannot be a profile header${tail}`);
      expect(m).not.toContain(SECRET);
    }
    expect(messageOf(() => parseHeaderFlag(["authorization: x"]))).toBe("femtocms sets authorization itself, so it cannot be a profile header (the key goes in --key)");
  });

  it("refuses an empty value, a line break and any control character", () => {
    for (const bad of ["", "   ", `a${SECRET}\r\nX: y`, `${SECRET}\u0000`, `${SECRET}\u007f`, `${SECRET}\tz`, `${SECRET}あ`]) {
      const m = messageOf(() => parseHeaderFlag([`X-Token: ${bad}`]));
      expect(m).toBe("The value of the header X-Token is empty or has a line break or control character");
      expect(m).not.toContain(SECRET);
    }
  });

  it("refuses the same name twice, case-insensitively", () => {
    const m = messageOf(() => parseHeaderFlag([`X-Token: ${SECRET}`, "x-token: other"]));
    expect(m).toBe("The header x-token is given twice");
    expect(m).not.toContain(SECRET);
  });

  it("takes at most 20", () => {
    const ok = Array.from({ length: 20 }, (_, i) => `X-H${i}: v`);
    expect(Object.keys(parseHeaderFlag(ok))).toHaveLength(20);
    expect(messageOf(() => parseHeaderFlag([...ok, "X-H20: v"]))).toBe("A profile takes at most 20 headers");
  });
});

describe("checkHeaders", () => {
  it("returns a valid record as it is, with the names as given", () => {
    expect(checkHeaders({ "CF-Access-Client-Id": "a", "CF-Access-Client-Secret": SECRET }, { kind: "env" })).toEqual({
      "CF-Access-Client-Id": "a",
      "CF-Access-Client-Secret": SECRET,
    });
  });

  it("a profile in the file gets the same messages prefixed with its name", () => {
    const at = { kind: "profile", name: "prod" } as const;
    expect(messageOf(() => checkHeaders({ Authorization: SECRET }, at))).toBe(
      'The profile "prod": femtocms sets Authorization itself, so it cannot be a profile header (the key goes in --key)',
    );
    expect(messageOf(() => checkHeaders({ "X-A": "1", "x-a": SECRET }, at))).toBe('The profile "prod": The header x-a is given twice');
    expect(messageOf(() => checkHeaders({ "X-A": "" }, at))).toBe(
      'The profile "prod": The value of the header X-A is empty or has a line break or control character',
    );
    expect(messageOf(() => checkHeaders({ "bad name": SECRET }, at))).toBe('The profile "prod": A header name is not a valid HTTP header name (it holds a space or "="); write "Name: value"');
    expect(messageOf(() => checkHeaders(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-${i}`, "v"])), at))).toBe(
      'The profile "prod": A profile takes at most 20 headers',
    );
  });

  it("a value that is not a string, or not an object, is refused without echoing it", () => {
    for (const bad of [{ "X-A": 1 }, { "X-A": { v: SECRET } }, [SECRET], SECRET, null, 5]) {
      const m = messageOf(() => checkHeaders(bad, { kind: "profile", name: "prod" }));
      expect(m).toBe('The profile "prod": headers must be a JSON object of header names to string values');
      expect(m).not.toContain(SECRET);
    }
  });
});

describe("FEMTOCMS_HEADERS", () => {
  let tmp: string;
  let savedXdg: string | undefined;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "femtocms-hdr-"));
    savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(tmp, "xdg");
  });
  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    rmSync(tmp, { recursive: true, force: true });
  });

  const base = { FEMTOCMS_URL: "https://cms.test", FEMTOCMS_KEY: "fcms_k" };

  it("is read with FEMTOCMS_URL and FEMTOCMS_KEY into the connection's headers", () => {
    const env = { ...base, FEMTOCMS_HEADERS: JSON.stringify({ "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": SECRET }) };
    expect(resolveProfile({ cwd: tmp, env })).toEqual({
      name: "env",
      profile: { url: "https://cms.test", key: "fcms_k", headers: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": SECRET } },
    });
  });

  it("leaves the profile without a headers property when it is unset or empty", () => {
    expect(resolveProfile({ cwd: tmp, env: base }).profile).toEqual({ url: "https://cms.test", key: "fcms_k" });
    expect(resolveProfile({ cwd: tmp, env: { ...base, FEMTOCMS_HEADERS: "" } }).profile).toEqual({ url: "https://cms.test", key: "fcms_k" });
    expect("headers" in resolveProfile({ cwd: tmp, env: { ...base, FEMTOCMS_HEADERS: "{}" } }).profile).toBe(false);
  });

  it("is refused when it is not a JSON object of strings, without echoing it", () => {
    const expected =
      'FEMTOCMS_HEADERS must be a JSON object of header names to string values, such as {"CF-Access-Client-Id":"...","CF-Access-Client-Secret":"..."}';
    for (const bad of [`not json ${SECRET}`, JSON.stringify([SECRET]), JSON.stringify({ "X-A": 1, v: SECRET }), JSON.stringify(SECRET), "null"]) {
      const m = messageOf(() => resolveProfile({ cwd: tmp, env: { ...base, FEMTOCMS_HEADERS: bad } }));
      expect(m).toBe(expected);
      expect(m).not.toContain(SECRET);
    }
  });

  it("is checked like --header (a reserved name)", () => {
    const m = messageOf(() => resolveProfile({ cwd: tmp, env: { ...base, FEMTOCMS_HEADERS: JSON.stringify({ Authorization: SECRET }) } }));
    expect(m).toBe("femtocms sets Authorization itself, so it cannot be a profile header (the key goes in --key)");
    expect(m).not.toContain(SECRET);
  });

  it("is an error without FEMTOCMS_URL and FEMTOCMS_KEY, even with --profile", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "ka" } } });
    const headers = JSON.stringify({ "X-A": SECRET });
    const expected = "FEMTOCMS_HEADERS is read only with FEMTOCMS_URL and FEMTOCMS_KEY; set both, or unset FEMTOCMS_HEADERS";
    for (const env of [{ FEMTOCMS_HEADERS: headers }, { FEMTOCMS_HEADERS: headers, FEMTOCMS_URL: "https://x" }, { FEMTOCMS_HEADERS: headers, FEMTOCMS_KEY: "k" }]) {
      for (const profile of [undefined, "a"]) {
        const m = messageOf(() => resolveProfile({ cwd: tmp, env, profile }));
        expect(m).toBe(expected);
        expect(m).not.toContain(SECRET);
      }
    }
  });
});

describe("profile headers in the config file", () => {
  let tmp: string;
  let savedXdg: string | undefined;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "femtocms-hdr-"));
    savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(tmp, "xdg");
  });
  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("are saved beside the key and come back on the resolved profile", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "ka", headers: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": SECRET } } } });
    expect(JSON.parse(readFileSync(configPath(), "utf8")).profiles.a.headers["CF-Access-Client-Secret"]).toBe(SECRET);
    expect(resolveProfile({ cwd: tmp, env: {} }).profile.headers).toEqual({ "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": SECRET });
  });

  it("an invalid set in the file stops the command that uses the profile, naming the profile and never the value", () => {
    saveConfig({ current: "a", profiles: { a: { url: "https://a", key: "ka", headers: { Authorization: SECRET } } } });
    const m = messageOf(() => resolveProfile({ cwd: tmp, env: {} }));
    expect(m).toBe('The profile "a": femtocms sets Authorization itself, so it cannot be a profile header (the key goes in --key)');
    expect(m).not.toContain(SECRET);
    expect(messageOf(() => resolveProfile({ cwd: tmp, env: {}, profile: "a" }))).toBe(m);
  });

  it("profileHeaders checks a profile read straight from the file and drops an empty set", () => {
    expect(profileHeaders("a", { url: "https://a", key: "k" })).toBeUndefined();
    expect(profileHeaders("a", { url: "https://a", key: "k", headers: {} })).toBeUndefined();
    expect(profileHeaders("a", { url: "https://a", key: "k", headers: { "X-A": "1" } })).toEqual({ "X-A": "1" });
    expect(messageOf(() => profileHeaders("a", { url: "https://a", key: "k", headers: { "X-A": SECRET, "x-a": "2" } }))).toBe('The profile "a": The header x-a is given twice');
  });
});

describe("FemtoClient with headers", () => {
  const headers = { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": SECRET };

  function client(h?: Record<string, string>) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    return { calls, c: new FemtoClient({ url: "https://cms.test", key: "fcms_k", ...(h ? { headers: h } : {}) }, fetchImpl, { message: "why" }) };
  }

  it("sends them on every request, beside the key and message", async () => {
    const { c, calls } = client(headers);
    await c.request("GET", "/api/me");
    await c.request("POST", "/api/entries/news", { json: { a: 1 }, headers: { "X-Own": "1" } });
    for (const call of calls) {
      const h = new Headers(call.init.headers);
      expect(h.get("cf-access-client-id")).toBe("id");
      expect(h.get("cf-access-client-secret")).toBe(SECRET);
      expect(h.get("authorization")).toBe("Bearer fcms_k");
    }
    expect(new Headers(calls[1]!.init.headers).get("x-own")).toBe("1");
    expect(new Headers(calls[1]!.init.headers).get("femtocms-message")).toBe("why");
  });

  it("their own headers win a clash and the key is never overridden", async () => {
    const { c, calls } = client({ "X-Own": "profile" });
    await c.request("GET", "/api/me", { headers: { "x-own": "request", Authorization: "Bearer other" } });
    const h = new Headers(calls[0]!.init.headers);
    expect(h.get("x-own")).toBe("request");
    expect(h.get("authorization")).toBe("Bearer fcms_k");
  });

  it("a client without headers sends none and keeps following redirects", async () => {
    const { c, calls } = client();
    await c.request("GET", "/api/me");
    expect([...new Headers(calls[0]!.init.headers).keys()].sort()).toEqual(["authorization"]);
    expect(calls[0]!.init.redirect).toBeUndefined();
  });

  it("a client with headers does not follow a redirect, so the headers cannot reach another origin", async () => {
    const { c, calls } = client(headers);
    await c.request("GET", "/api/me");
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  it("a redirect answer is an error that does not hold the header values", async () => {
    const fetchImpl = (async () => new Response(null, { status: 302, headers: { Location: "https://team.cloudflareaccess.com/login" } })) as unknown as typeof fetch;
    const c = new FemtoClient({ url: "https://cms.test", key: "fcms_k", headers }, fetchImpl);
    const e = await c.request("GET", "/api/me").catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toMatch(/^HTTP 302/);
    expect((e as Error).message).not.toContain(SECRET);
  });

  it("a redirect that is not followed says why and what to check, without a value", async () => {
    const fetchImpl = (async () => new Response(null, { status: 302, headers: { Location: "https://team.cloudflareaccess.com/login" } })) as unknown as typeof fetch;
    const e = await new FemtoClient({ url: "https://cms.test", key: "fcms_k", headers }, fetchImpl).request("GET", "/api/me").catch((x: unknown) => x);
    expect(e).toMatchObject({
      status: 302,
      hint:
        "Redirects are not followed when a profile has headers. Check that the profile's URL is the site's https:// address and that its headers (such as the Access service token) are current: run femtocms login again with --header.",
    });
    expect(JSON.stringify([(e as Error).message, (e as { hint: string }).hint])).not.toContain(SECRET);
  });

  it("another status on a client with headers gets no redirect hint", async () => {
    const fetchImpl = (async () => new Response("<html>", { status: 502, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const e = await new FemtoClient({ url: "https://cms.test", key: "fcms_k", headers }, fetchImpl).request("GET", "/api/me").catch((x: unknown) => x);
    expect((e as { hint?: string }).hint).toBeUndefined();
  });

  it("a connection failure message never holds a header value", async () => {
    const fetchImpl = (async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof fetch;
    const e = await new FemtoClient({ url: "https://cms.test", key: "fcms_k", headers }, fetchImpl).request("GET", "/api").catch((x: Error) => x);
    expect((e as Error).message).not.toContain(SECRET);
    expect((e as Error).message).not.toContain("fcms_k");
  });

  describe("downloadInit (a download that bypasses request)", () => {
    const c = new FemtoClient({ url: "https://cms.test/", key: "fcms_k", headers }, vi.fn() as unknown as typeof fetch);
    const plain = new FemtoClient({ url: "https://cms.test", key: "fcms_k" }, vi.fn() as unknown as typeof fetch);

    it("a private file on this site gets the key and the profile headers", () => {
      const init = c.downloadInit("https://cms.test/media/m_1/a.pdf?v=1", true);
      expect(init.headers).toEqual({ ...headers, Authorization: "Bearer fcms_k" });
      expect(init.redirect).toBe("manual");
    });

    it("a public file on this site gets the profile headers only", () => {
      const init = c.downloadInit("https://cms.test/media/m_1/a.png", false);
      expect(init.headers).toEqual(headers);
      expect(init.redirect).toBe("manual");
    });

    it("another origin: a private file throws, a public file gets nothing", () => {
      expect(messageOf(() => c.downloadInit("https://elsewhere.test/m/a.pdf", true))).toBe("https://elsewhere.test/m/a.pdf is on another site than https://cms.test");
      expect(c.downloadInit("https://elsewhere.test/m/a.png", false)).toEqual({});
      // the same host on another port, or http, is another origin
      expect(c.downloadInit("https://cms.test:8443/m/a.png", false)).toEqual({});
      expect(c.downloadInit("http://cms.test/m/a.png", false)).toEqual({});
    });

    it("without profile headers: a private file has only the key, a public file nothing", () => {
      expect(plain.downloadInit("https://cms.test/m/a.pdf", true)).toEqual({ headers: { Authorization: "Bearer fcms_k" } });
      expect(plain.downloadInit("https://cms.test/m/a.png", false)).toEqual({});
    });
  });
});
