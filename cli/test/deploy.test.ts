import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, saveConfig, type Profile } from "../src/config";
import { buildProgram } from "../src/index";
import { provision, runDestroy, runDev, runInit, runUpgrade, type Prompter } from "../src/commands/deploy";
import { LOCAL_DIR, readLocalState } from "../src/deploy/local";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths, packageRoot, sitesDir } from "../src/deploy/site-config";
import { findWorkersDevUrl, type RunResult, type Runner } from "../src/deploy/tools";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr: string, code = 1): RunResult => ({ code, stdout: "", stderr });

type Reply = RunResult | RunResult[];
interface Call {
  args: string[]; interactive?: boolean; env?: Record<string, string>; cwd?: string;
  /** worker.config.json of the Build Output under the call's cwd, as it was when the call was made (undefined if none). */
  buildAtCall?: Record<string, unknown>;
}

function readBuildAt(cwd: string | undefined): Record<string, unknown> | undefined {
  if (!cwd) return undefined;
  try {
    return JSON.parse(readFileSync(join(cwd, ".cloudflare", "output", "v1", "workers", "default", "worker.config.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/** Replies are chosen by the longest key that prefixes the space-joined args. An array is consumed one reply per call (the last one repeats). */
function fakeRunner(replies: Record<string, Reply>) {
  const calls: Call[] = [];
  const used = new Map<string, number>();
  const run: Runner = async (args, opts) => {
    calls.push({ args, interactive: opts?.interactive, env: opts?.env, cwd: opts?.cwd, buildAtCall: readBuildAt(opts?.cwd) });
    const joined = args.join(" ");
    const key = Object.keys(replies).filter((k) => joined.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (key === undefined) throw new Error(`unexpected cf call: ${joined}`);
    const reply = replies[key]!;
    if (!Array.isArray(reply)) return reply;
    const n = used.get(key) ?? 0;
    used.set(key, n + 1);
    return reply[Math.min(n, reply.length - 1)]!;
  };
  const joined = () => calls.map((c) => c.args.join(" "));
  return {
    run, calls,
    names: () => calls.map((c) => c.args.slice(0, 2).join(" ")),
    has: (prefix: string) => joined().some((a) => a.startsWith(prefix)),
    find: (prefix: string) => calls.find((c) => c.args.join(" ").startsWith(prefix)),
  };
}

function fakePrompt(opts: { texts?: string[]; select?: unknown; confirm?: boolean } = {}) {
  const texts = [...(opts.texts ?? [])];
  const log = { enters: [] as string[], selects: [] as string[], texts: [] as string[] };
  const prompt: Prompter = {
    confirm: async () => opts.confirm ?? true,
    text: async (m) => (log.texts.push(m), texts.shift() ?? ""),
    select: async <T,>(m: string, options: { value: T; label: string }[]) => {
      log.selects.push(m);
      return (opts.select ?? options[0]!.value) as T;
    },
    waitEnter: async (m) => void log.enters.push(m),
  };
  return { prompt, log };
}

const whoami = (accounts: { id: string; name?: string }[], authenticated = true) => ok(JSON.stringify({ authenticated, accounts }));
const buckets = (...names: string[]) => ok(JSON.stringify({ buckets: names.map((name) => ({ name, creation_date: "2026-11-26T00:00:00.000Z" })) }));

const happy = (extra: Record<string, Reply> = {}): Record<string, Reply> => ({
  "auth whoami": whoami([{ id: "acc1", name: "me" }]),
  "d1 list": ok("[]"),
  "d1 create --name femtocms-femtocms": ok(JSON.stringify({ uuid: "db-123", name: "femtocms-femtocms", created_at: "2026-12-10T00:00:00Z" })),
  "r2 buckets list": buckets(),
  "r2 buckets create --name femtocms-femtocms": ok(JSON.stringify({ name: "femtocms-femtocms" })),
  "d1 migrations apply": ok(),
  "deploy --prebuilt": ok("Deployed femtocms\n  https://femtocms.me.workers.dev\nCurrent Version ID: 1"),
  "d1 raw": ok(),
  ...extra,
});

let tmp: string;
let savedXdg: string | undefined;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "femtocms-deploy-"));
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmp;
});
afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(tmp, { recursive: true, force: true });
});

const KEY = "fcms_admin_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
/** Exactly the site record femtocms 0.1.0 saved: nothing added since. */
const SITE = { workerName: "femtocms", d1Name: "femtocms-femtocms", d1Id: "db-123", bucket: "femtocms-femtocms", accountId: "acc1" };

function seedProfile(profile: Partial<Profile> = {}, name = "femtocms") {
  saveConfig({ current: name, profiles: { [name]: { url: "https://femtocms.me.workers.dev", key: KEY, site: SITE, ...profile } } });
}

/** A fetch that answers GET /api/keys with the given status and records every call. */
function fakeFetch(status = 200, kind: "femtocms" | "host" | "network" = "femtocms") {
  const calls: { method: string; url: string }[] = [];
  const fn = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(input) });
    if (kind === "network") throw new TypeError("fetch failed");
    if (status === 200) return Response.json({ items: [] });
    // "host": the platform's own page (a deleted Worker's workers.dev URL), not a femtocms JSON error
    if (kind === "host") return new Response("There is nothing here yet.", { status, headers: { "content-type": "text/html" } });
    return Response.json({ error: { code: "unauthorized", message: "no" } }, { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const deployOf = (r: ReturnType<typeof fakeRunner>) => r.find("deploy --prebuilt")!.buildAtCall!;

describe("runInit", () => {
  it("a fresh init creates the D1 database and R2 bucket, then migrates, deploys and inserts the key, in that order", async () => {
    const r = fakeRunner(happy());
    const out = await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(out.url).toBe("https://femtocms.me.workers.dev");
    expect(out.mcpUrl).toBe("https://femtocms.me.workers.dev/mcp");
    expect(out.key).toMatch(/^fcms_admin_[0-9a-zA-Z]{32}$/);
    const order = ["auth whoami", "d1 create", "r2 buckets create", "d1 migrations apply", "deploy --prebuilt", "d1 raw"]
      .map((p) => r.calls.findIndex((c) => c.args.join(" ").startsWith(p)));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("uses the cf commands: create by --name, migrations by D1 id with the bundled folder, deploy --prebuilt, the key with d1 raw --sql as one argument", async () => {
    const r = fakeRunner(happy());
    const out = await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(r.find("d1 create")!.args).toEqual(["d1", "create", "--name", "femtocms-femtocms"]);
    expect(r.find("r2 buckets create")!.args).toEqual(["r2", "buckets", "create", "--name", "femtocms-femtocms"]);
    expect(r.find("d1 migrations")!.args).toEqual(["d1", "migrations", "apply", "db-123", "--dir", bundledPaths().migrationsDir]);
    expect(r.find("deploy")!.args).toEqual(["deploy", "--prebuilt"]);
    const raw = r.find("d1 raw")!.args;
    expect(raw.slice(0, 4)).toEqual(["d1", "raw", "db-123", "--sql"]);
    expect(raw).toHaveLength(5);
    expect(raw[4]).toMatch(/^INSERT INTO api_keys \(id, name, role, hash, prefix, created_at\) VALUES \('k_/);
    expect(raw[4]).not.toContain(out.key); // only the hash and the prefix are stored
  });

  it("deploys a Build Output that binds D1 by the id it just created, the R2 bucket and SITE_NAME", async () => {
    const r = fakeRunner(happy());
    await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(deployOf(r)).toMatchObject({
      name: "femtocms",
      compatibilityDate: COMPATIBILITY_DATE,
      env: {
        DB: { type: "d1", id: "db-123" },
        MEDIA: { type: "r2", name: "femtocms-femtocms" },
        SITE_NAME: { type: "text", value: "femtocms" },
      },
    });
    expect(deployOf(r)).not.toHaveProperty("domains");
  });

  it("saves the profile in the 0.1.0 shape and makes it current, and the summary includes the URL, key, MCP, claude mcp add and the embed code", async () => {
    const logs: string[] = [];
    const out = await runInit({ name: "femtocms", cf: fakeRunner(happy()).run, prompt: fakePrompt().prompt, log: (s) => logs.push(s) });
    expect(loadConfig()).toEqual({
      current: "femtocms",
      profiles: { femtocms: { url: out.url, key: out.key, site: SITE } },
    });
    const text = logs.join("\n");
    expect(text).toContain(out.key);
    expect(text).toContain("only this once");
    expect(text).toContain(`claude mcp add --transport http femtocms ${out.url}/mcp --header "Authorization: Bearer ${out.key}"`);
    expect(text).toContain('<div data-femtocms="news" data-limit="5"></div>');
    expect(text).toContain(`<script src="${out.url}/embed.js" defer></script>`);
    expect(text).toMatch(/Site name.*--confirm.*: femtocms$/m);
  });

  it("the site name in the summary is the --name value", async () => {
    const logs: string[] = [];
    await runInit({ name: "blog", cf: fakeRunner({
      ...happy(), "d1 create --name femtocms-blog": ok(JSON.stringify({ uuid: "db-9", name: "femtocms-blog" })),
      "r2 buckets create --name femtocms-blog": ok(""), "deploy --prebuilt": ok("https://blog.me.workers.dev"),
    }).run, prompt: fakePrompt().prompt, log: (s) => logs.push(s) });
    expect(logs.join("\n")).toMatch(/Site name.*: blog$/m);
  });

  it("showSummary:false does not print the key (for --json)", async () => {
    const logs: string[] = [];
    const out = await runInit({ name: "femtocms", cf: fakeRunner(happy()).run, prompt: fakePrompt().prompt, log: (s) => logs.push(s), showSummary: false });
    expect(logs.join("\n")).not.toContain(out.key);
  });

  it("a second init reuses the existing D1 database and R2 bucket and does not recreate a working key", async () => {
    seedProfile();
    const r = fakeRunner(happy({
      // cf may follow the array with a result_info line
      "d1 list": ok(`${JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])}\n{"result_info":{"page":1,"per_page":20,"count":1,"total_count":1}}`),
      "r2 buckets list": buckets("femtocms-femtocms"),
    }));
    const f = fakeFetch(200);
    const logs: string[] = [];
    const out = await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: (s) => logs.push(s), fetch: f.fn });
    expect(out.key).toBe(KEY);
    expect(r.has("d1 create")).toBe(false);
    expect(r.has("r2 buckets create")).toBe(false);
    expect(r.has("d1 raw")).toBe(false);
    expect(r.has("deploy --prebuilt")).toBe(true);
    expect(r.has("d1 migrations apply db-123")).toBe(true);
    expect(f.calls).toEqual([{ method: "GET", url: "https://femtocms.me.workers.dev/api/keys" }]);
    expect(logs.join("\n")).not.toContain("only this once");
  });

  it("a database or bucket whose name only contains ours is not reused", async () => {
    const r = fakeRunner(happy({
      "d1 list": ok(JSON.stringify([{ uuid: "db-other", name: "femtocms-femtocms-old" }])),
      "r2 buckets list": buckets("femtocms-femtocms-old"),
    }));
    await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(r.has("d1 create")).toBe(true);
    expect(r.has("r2 buckets create")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.d1Id).toBe("db-123");
  });

  it("when the saved key gets 401, it is not used: a new key is created and inserted (the old key is not printed)", async () => {
    seedProfile();
    const r = fakeRunner(happy());
    const logs: string[] = [];
    const out = await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: (s) => logs.push(s), fetch: fakeFetch(401).fn });
    expect(out.key).not.toBe(KEY);
    expect(r.has("d1 raw")).toBe(true);
    expect(logs.join("\n")).not.toContain(KEY);
    expect(loadConfig().profiles.femtocms!.key).toBe(out.key);
  });

  it("when R2 is not enabled, prints the URL to enable it, waits for Enter and checks again", async () => {
    const r = fakeRunner(happy({
      "r2 buckets list": [bad("Error: Please enable R2 through the Cloudflare Dashboard. [code: 10042]"), buckets()],
    }));
    const logs: string[] = [];
    const p = fakePrompt();
    await runInit({ name: "femtocms", cf: r.run, prompt: p.prompt, log: (s) => logs.push(s) });
    expect(logs.join("\n")).toContain("https://dash.cloudflare.com/acc1/r2/overview");
    expect(p.log.enters).toHaveLength(1);
    expect(r.calls.filter((c) => c.args.slice(0, 3).join(" ") === "r2 buckets list")).toHaveLength(2);
  });

  it("R2-not-enabled is detected from error code 10042 alone, and other errors still fail", async () => {
    const r1 = fakeRunner(happy({ "r2 buckets list": [bad("[code: 10042]"), buckets()] }));
    const p = fakePrompt();
    await runInit({ name: "femtocms", cf: r1.run, prompt: p.prompt, log: () => {} });
    expect(p.log.enters).toHaveLength(1);

    const r2 = fakeRunner(happy({ "r2 buckets list": bad("network down") }));
    const p2 = fakePrompt();
    await expect(runInit({ name: "femtocms", cf: r2.run, prompt: p2.prompt, log: () => {} })).rejects.toThrow(/network down/);
    expect(p2.log.enters).toHaveLength(0);
  });

  it("when R2 is not enabled at create time, waits the same way and tries again", async () => {
    const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": [bad("[code: 10042]"), ok("")] }));
    const p = fakePrompt();
    await runInit({ name: "femtocms", cf: r.run, prompt: p.prompt, log: () => {} });
    expect(p.log.enters).toHaveLength(1);
    expect(r.calls.filter((c) => c.args.slice(0, 3).join(" ") === "r2 buckets create")).toHaveLength(2);
  });

  it("when not logged in and a terminal is there, runs cf auth login (interactive) and checks again", async () => {
    const r = fakeRunner(happy({
      "auth whoami": [whoami([], false), whoami([{ id: "acc1", name: "me" }])],
      "auth login": ok(),
    }));
    await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {}, terminal: true });
    expect(r.find("auth login")!.interactive).toBe(true);
    expect(r.calls.filter((c) => c.args.join(" ") === "auth whoami")).toHaveLength(2);
  });

  it("when not logged in without a terminal, stops with the login command and touches nothing", async () => {
    for (const reply of [whoami([], false), bad("You are not logged in. Run cf auth login")]) {
      const r = fakeRunner(happy({ "auth whoami": reply }));
      await expect(runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} }))
        .rejects.toThrow("Not logged in to Cloudflare. Run: cf auth login");
      expect(r.names()).toEqual(["auth whoami"]);
    }
    const r = fakeRunner(happy({ "auth whoami": whoami([], false) }));
    await expect(runInit({ name: "femtocms", cf: r.run, cfCommand: "npx cf@1", terminal: false, prompt: fakePrompt().prompt, log: () => {} }))
      .rejects.toThrow("Not logged in to Cloudflare. Run: npx cf@1 auth login");
  });

  it("a whoami that fails for another reason is reported as a failure, not as a missing login", async () => {
    const r = fakeRunner(happy({ "auth whoami": bad("getaddrinfo ENOTFOUND api.cloudflare.com") }));
    await expect(runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/cf exit code 1[\s\S]*ENOTFOUND/);
  });

  it("adds the npx hint when cf could not be fetched", async () => {
    const r = fakeRunner(happy({ "auth whoami": bad("npm error notarget No matching version found for cf@1") }));
    await expect(runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/npm i -g cf@1/);
  });

  it("with several accounts, asks which one to use and passes the chosen ID", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    const p = fakePrompt({ select: "acc2" });
    await runInit({ name: "femtocms", cf: r.run, prompt: p.prompt, log: () => {} });
    expect(p.log.selects).toHaveLength(1);
    expect(r.calls.filter((c) => c.args[0] !== "auth").every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc2")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.accountId).toBe("acc2");
  });

  it("with account given, uses that account without asking (works without a terminal, e.g. from an AI agent)", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    const p = fakePrompt();
    await runInit({ name: "femtocms", account: "acc2", cf: r.run, prompt: p.prompt, log: () => {} });
    expect(p.log.selects).toHaveLength(0);
    expect(r.calls.filter((c) => c.args[0] !== "auth").every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc2")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.accountId).toBe("acc2");
  });

  it("when the given account is not available to this login, stops without creating anything and lists the available accounts", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    await expect(runInit({ name: "femtocms", account: "nope", cf: r.run, prompt: fakePrompt().prompt, log: () => {} }))
      .rejects.toThrow(/nope[\s\S]*acc1[\s\S]*acc2/);
    expect(r.calls.filter((c) => c.args[0] !== "auth")).toHaveLength(0);
  });

  it("running init again without --domain keeps the saved domain", async () => {
    seedProfile({ url: "https://cms.example.com", site: { ...SITE, domain: "cms.example.com" } });
    const r = fakeRunner(happy({ "deploy --prebuilt": ok("Deployed femtocms\n  cms.example.com (custom domain)") }));
    const out = await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {}, fetch: fakeFetch(200).fn });
    expect(out.url).toBe("https://cms.example.com");
    expect(loadConfig().profiles.femtocms!.site!.domain).toBe("cms.example.com");
    expect(deployOf(r).domains).toEqual(["cms.example.com"]);
  });

  it("when r2 buckets create says the bucket already exists (code 10004), reuses it", async () => {
    for (const stderr of ["Error: The bucket you tried to create already exists, and you own it. [code: 10004]", '{"code": 10004}']) {
      saveConfig({ profiles: {} }); // a fresh site each time
      const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad(stderr) }));
      const logs: string[] = [];
      await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: (s) => logs.push(s) });
      expect(r.has("deploy --prebuilt")).toBe(true);
      expect(logs.join("\n")).toContain("Reusing");
    }
  });

  it("--domain uses the custom domain URL and puts it in the Build Output", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": ok("Deployed femtocms\n  femtocms.example.com (custom domain)") }));
    const out = await runInit({ name: "femtocms", domain: "cms.example.com", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(out.url).toBe("https://cms.example.com");
    expect(loadConfig().profiles.femtocms!.site!.domain).toBe("cms.example.com");
    expect(deployOf(r).domains).toEqual(["cms.example.com"]);
  });

  it("when the deploy output has no URL, fails with an error that includes the end of the output", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": ok("Uploaded femtocms\nDone.") }));
    await expect(runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/URL.*Uploaded femtocms/s);
  });

  it("a deploy that cf aborted (exit 0 with Aborted.) is a failure, not a success", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": { code: 0, stdout: "https://femtocms.me.workers.dev", stderr: "Aborted.\n" } }));
    await expect(runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/Failed to deploy[\s\S]*Aborted/);
    expect(loadConfig().profiles.femtocms).toBeUndefined();
  });

  it("when deploy fails because no workers.dev subdomain is registered, runs it interactively once and then again", async () => {
    const r = fakeRunner(happy({
      "deploy --prebuilt": [
        bad("You can either deploy your worker to one or more routes ..., or register a workers.dev subdomain here:\nhttps://dash.cloudflare.com/acc1/workers/onboarding"),
        ok(""),
        ok("https://femtocms.me.workers.dev"),
      ],
    }));
    const out = await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(out.url).toBe("https://femtocms.me.workers.dev");
    expect(r.calls.filter((c) => c.args[0] === "deploy").map((c) => Boolean(c.interactive))).toEqual([false, true, false]);
  });

  it("when the ID cannot be read from the d1 create output, looks it up with d1 list", async () => {
    const r = fakeRunner(happy({
      "d1 list": [ok("[]"), ok(JSON.stringify([{ uuid: "db-from-list", name: "femtocms-femtocms" }]))],
      "d1 create --name femtocms-femtocms": ok("Created D1 database femtocms-femtocms"),
    }));
    await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(loadConfig().profiles.femtocms!.site!.d1Id).toBe("db-from-list");
    expect(r.find("d1 migrations")!.args[3]).toBe("db-from-list");
  });

  it("does not deploy when the migrations fail", async () => {
    const r = fakeRunner(happy({ "d1 migrations apply": bad("boom") }));
    await expect(runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/apply migrations[\s\S]*boom/);
    expect(r.has("deploy")).toBe(false);
  });

  it("--cors-origins is normalized, saved in site and written to CORS_ORIGINS of the Build Output", async () => {
    const r = fakeRunner(happy());
    await runInit({ name: "femtocms", corsOrigins: " https://a.example , https://b.example:8443/ ", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(loadConfig().profiles.femtocms!.site!.corsOrigins).toBe("https://a.example,https://b.example:8443");
    expect((deployOf(r).env as Record<string, unknown>).CORS_ORIGINS).toEqual({ type: "text", value: "https://a.example,https://b.example:8443" });
  });

  it("running init again keeps the saved --cors-origins when it is not given, and clears it for an empty string (all origins allowed)", async () => {
    seedProfile({ site: { ...SITE, corsOrigins: "https://a.example" } });
    const r = fakeRunner(happy());
    await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {}, fetch: fakeFetch(200).fn });
    expect(loadConfig().profiles.femtocms!.site!.corsOrigins).toBe("https://a.example");
    expect((deployOf(r).env as Record<string, unknown>).CORS_ORIGINS).toEqual({ type: "text", value: "https://a.example" });

    const r2 = fakeRunner(happy());
    await runInit({ name: "femtocms", corsOrigins: "", cf: r2.run, prompt: fakePrompt().prompt, log: () => {}, fetch: fakeFetch(200).fn });
    expect(loadConfig().profiles.femtocms!.site).not.toHaveProperty("corsOrigins");
    expect(deployOf(r2).env).not.toHaveProperty("CORS_ORIGINS");
  });

  it("rejects a --cors-origins that is not a valid origin before calling cf", async () => {
    for (const bad of ["example.com", "ftp://a.example", "https://a.example/path", "https://a.example?x=1", "*"]) {
      const r = fakeRunner(happy());
      await expect(runInit({ name: "femtocms", corsOrigins: bad, cf: r.run, prompt: fakePrompt().prompt, log: () => {} }), bad)
        .rejects.toThrow("--cors-origins");
      expect(r.calls).toHaveLength(0);
    }
  });

  it("rejects an unusable profile name before calling cf", async () => {
    const r = fakeRunner(happy());
    await expect(runInit({ name: "Bad Name", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/Bad Name/);
    expect(r.calls).toHaveLength(0);
  });
});

describe("provision", () => {
  it("saves the profile without changing current when makeCurrent is false, and reports the site and whether the key is new", async () => {
    saveConfig({ current: "other", profiles: { other: { url: "https://other.test", key: KEY } } });
    const r = fakeRunner(happy());
    const res = await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {}, makeCurrent: false });
    expect(res.keyIsNew).toBe(true);
    expect(res.site).toEqual(SITE);
    expect(res.mcpUrl).toBe(`${res.url}/mcp`);
    const cfg = loadConfig();
    expect(cfg.current).toBe("other");
    expect(cfg.profiles.femtocms).toEqual({ url: res.url, key: res.key, site: SITE });
  });
});

describe("runUpgrade", () => {
  const upReplies = () => ({ "deploy --prebuilt": ok("https://femtocms.me.workers.dev"), "d1 migrations apply": ok() });

  it("a profile saved by 0.1.0 upgrades: migrations on its D1 id first, then a Build Output bound to that id", async () => {
    seedProfile();
    const r = fakeRunner(upReplies());
    await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} });
    expect(r.calls.map((c) => c.args.join(" "))).toEqual([
      `d1 migrations apply db-123 --dir ${bundledPaths().migrationsDir}`,
      "deploy --prebuilt",
    ]);
    expect(r.calls.every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc1")).toBe(true);
    expect(deployOf(r)).toMatchObject({
      name: "femtocms",
      env: { DB: { type: "d1", id: "db-123" }, MEDIA: { type: "r2", name: "femtocms-femtocms" }, SITE_NAME: { type: "text", value: "femtocms" } },
    });
    expect(loadConfig().profiles.femtocms!.site).toEqual(SITE); // the saved record is left as it was
  });

  it("upgrade succeeds even when the deploy output has no URL, and returns the saved URL", async () => {
    seedProfile();
    const r = fakeRunner({ ...upReplies(), "deploy --prebuilt": ok("Uploaded femtocms\nDone.") });
    expect(await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).toEqual({ url: "https://femtocms.me.workers.dev" });
  });

  it("keeps the saved custom domain in the Build Output", async () => {
    seedProfile({ url: "https://cms.example.com", site: { ...SITE, domain: "cms.example.com" } });
    const r = fakeRunner(upReplies());
    expect(await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).toEqual({ url: "https://cms.example.com" });
    expect(deployOf(r).domains).toEqual(["cms.example.com"]);
  });

  it("does not deploy when the migration fails", async () => {
    seedProfile();
    const r = fakeRunner({ ...upReplies(), "d1 migrations apply": bad("boom") });
    await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/boom/);
    expect(r.has("deploy")).toBe(false);
  });

  it("saves --cors-origins and writes it to the Build Output when given, uses the saved value when not given, and clears it for an empty string", async () => {
    seedProfile({ site: { ...SITE, corsOrigins: "https://old.example" } });
    const cors = (r: ReturnType<typeof fakeRunner>) => (deployOf(r).env as Record<string, unknown>).CORS_ORIGINS;
    const kept = fakeRunner(upReplies());
    await runUpgrade({ profile: "femtocms", cf: kept.run, log: () => {} });
    expect(cors(kept)).toEqual({ type: "text", value: "https://old.example" });

    const changed = fakeRunner(upReplies());
    await runUpgrade({ profile: "femtocms", corsOrigins: "https://new.example", cf: changed.run, log: () => {} });
    expect(loadConfig().profiles.femtocms!.site!.corsOrigins).toBe("https://new.example");
    expect(cors(changed)).toEqual({ type: "text", value: "https://new.example" });

    const cleared = fakeRunner(upReplies());
    await runUpgrade({ profile: "femtocms", corsOrigins: "", cf: cleared.run, log: () => {} });
    expect(loadConfig().profiles.femtocms!.site).not.toHaveProperty("corsOrigins");
    expect(cors(cleared)).toBeUndefined();
  });

  it("refuses a profile that was not created by init", async () => {
    saveConfig({ current: "x", profiles: { x: { url: "https://x.test", key: KEY } } });
    await expect(runUpgrade({ profile: "x", cf: fakeRunner({}).run, log: () => {} })).rejects.toThrow(/femtocms init/);
  });
});

describe("runDestroy", () => {
  const destroyReplies = {
    "workers delete": ok("Deleted femtocms"),
    "d1 delete": ok(),
    "r2 buckets delete": ok(),
  };

  it("does nothing when the name does not match", async () => {
    seedProfile();
    const r = fakeRunner(destroyReplies);
    const f = fakeFetch();
    const done = await runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: ["other"] }).prompt, log: () => {}, fetch: f.fn });
    expect(done).toBe(false);
    expect(r.calls).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("deletes without asking when confirm is the Worker name (works without a terminal, e.g. from an AI agent), and does nothing when it differs", async () => {
    seedProfile();
    const p = fakePrompt();
    const f = fakeFetch();
    const bad = fakeRunner(destroyReplies);
    expect(await runDestroy({ profile: "femtocms", confirm: "other", cf: bad.run, prompt: p.prompt, log: () => {}, fetch: f.fn })).toBe(false);
    expect(bad.calls).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
    const r = fakeRunner(destroyReplies);
    expect(await runDestroy({ profile: "femtocms", confirm: "femtocms", cf: r.run, prompt: p.prompt, log: () => {}, fetch: f.fn })).toBe(true);
    expect(p.log.texts).toHaveLength(0);
    expect(r.calls).toHaveLength(3);
    expect(loadConfig().profiles.femtocms).toBeUndefined();
  });

  it("when it matches, empties the site through the API, deletes R2, the Worker and D1 (by id) with --force, in that order, and removes the profile", async () => {
    seedProfile();
    const r = fakeRunner(destroyReplies);
    const f = fakeFetch();
    const done = await runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: f.fn });
    expect(done).toBe(true);
    expect(f.calls).toEqual([
      { method: "POST", url: "https://femtocms.me.workers.dev/api/reset" },
      { method: "DELETE", url: "https://femtocms.me.workers.dev/api/trash?confirm=femtocms" },
    ]);
    expect(r.calls.map((c) => c.args.join(" "))).toEqual([
      "r2 buckets delete femtocms-femtocms --force",
      "workers delete femtocms --force",
      "d1 delete db-123 --force",
    ]);
    expect(r.calls.every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc1")).toBe(true);
    expect(loadConfig()).toEqual({ profiles: {} });
  });

  it("removes the sites/<name>/ folder that 0.1.0 left behind", async () => {
    seedProfile();
    const old = join(sitesDir(), "femtocms");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "wrangler.jsonc"), "{}");
    const other = join(sitesDir(), "blog");
    mkdirSync(other, { recursive: true });
    await runDestroy({ profile: "femtocms", confirm: "femtocms", cf: fakeRunner(destroyReplies).run, prompt: fakePrompt().prompt, log: () => {}, fetch: fakeFetch().fn });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it("a delete that cf aborted (exit 0 with Aborted.) stops destroy and keeps the profile", async () => {
    seedProfile();
    const r = fakeRunner({ ...destroyReplies, "workers delete": { code: 0, stdout: "", stderr: "Aborted.\n" } });
    await expect(
      runDestroy({ profile: "femtocms", confirm: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {}, fetch: fakeFetch().fn }),
    ).rejects.toThrow(/Failed to delete the Worker[\s\S]*Aborted/);
    expect(r.has("d1 delete")).toBe(false);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("when the API that empties the site returns an HTTP error (401/403/5xx/JSON error), stops without deleting anything", async () => {
    for (const status of [401, 403, 500, 503]) {
      seedProfile();
      const r = fakeRunner(destroyReplies);
      await expect(
        runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch(status).fn }),
      ).rejects.toThrow(new RegExp(`HTTP ${status}.*Nothing was deleted.*femtocms login`, "s"));
      expect(r.calls).toHaveLength(0);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });

  it("when the host itself answers 404 (a deleted Worker) or the connection fails, continues as if the Worker is gone", async () => {
    for (const f of [fakeFetch(404, "host"), fakeFetch(200, "network")]) {
      seedProfile();
      const r = fakeRunner(destroyReplies);
      const logs: string[] = [];
      const done = await runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: (s) => logs.push(s), fetch: f.fn });
      expect(done).toBe(true);
      expect(r.calls).toHaveLength(3);
      expect(logs.join("\n")).toContain("already gone");
      expect(loadConfig().profiles).toEqual({});
    }
  });

  it("a resource that is already gone counts as success only for that resource's own answer", async () => {
    seedProfile();
    const r = fakeRunner({
      "r2 buckets delete": bad("Error: The specified bucket does not exist. [code: 10006]"),
      "workers delete": bad('{"success":false,"errors":[{"code": 10007,"message":"workers.api.error.script_not_found"}]}'),
      "d1 delete": bad("Error [code: 7404]: The database db-123 could not be found"),
    });
    const logs: string[] = [];
    const done = await runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: (s) => logs.push(s), fetch: fakeFetch().fn });
    expect(done).toBe(true);
    expect(r.calls).toHaveLength(3);
    expect(logs.filter((l) => l.includes("already gone"))).toHaveLength(3);
  });

  it("another resource's not-found answer does not count as success", async () => {
    seedProfile();
    const r = fakeRunner({ ...destroyReplies, "d1 delete": bad("Error: The specified bucket does not exist. [code: 10006]") });
    await expect(
      runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch().fn }),
    ).rejects.toThrow(/Failed to delete the D1 database/);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("a generic not found (it may be another account) is not treated as success: it stops and keeps the profile", async () => {
    for (const stderr of ["Error: Not found", "404 Not Found", "The resource could not be found"]) {
      seedProfile();
      const r = fakeRunner({ ...destroyReplies, "r2 buckets delete": bad(stderr) });
      await expect(
        runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch().fn }),
        stderr,
      ).rejects.toThrow(stderr);
      expect(r.names()).toEqual(["r2 buckets"]);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });

  it("when deleting R2 fails (not empty), does not delete the Worker and D1, explains how to remove the leftover objects and keeps the profile", async () => {
    for (const stderr of ["The bucket you tried to delete is not empty [code: 10008]", "Error [code: 10008]"]) {
      seedProfile();
      const r = fakeRunner({ ...destroyReplies, "r2 buckets delete": bad(stderr) });
      const err = await runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch().fn })
        .then(() => null, (e: Error) => e);
      expect(err?.message).toContain("femtocms-femtocms");
      expect(err?.message).toContain("cf r2 objects delete <key> --bucket-name femtocms-femtocms");
      expect(err?.message).toContain("https://dash.cloudflare.com/acc1/r2/default/buckets/femtocms-femtocms");
      expect(err?.message).toContain("femtocms destroy");
      expect(err?.message).toContain("10008"); // cf's own output is kept
      expect(r.names()).toEqual(["r2 buckets"]);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });
});

describe("revalidating the saved Worker name (a tampered config file must not delete paths outside the sites folder)", () => {
  it("upgrade and destroy reject an unusable workerName before calling cf or deleting any file", async () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "x");
    for (const workerName of ["../../outside", "Bad", ""]) {
      seedProfile({ site: { ...SITE, workerName } });
      const r = fakeRunner({ deploy: ok(), "d1 migrations": ok(), "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
      await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} }), workerName).rejects.toThrow(/not allowed/);
      const f = fakeFetch();
      await expect(runDestroy({ profile: "femtocms", cf: r.run, prompt: fakePrompt({ texts: [workerName] }).prompt, log: () => {}, fetch: f.fn }), workerName)
        .rejects.toThrow(/not allowed/);
      expect(r.calls).toHaveLength(0);
      expect(f.calls).toHaveLength(0);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });
});

describe("pinning the account and the working folder (the user's own project settings must not interfere)", () => {
  /** Every call runs in one femtocms-made folder under the OS temp dir (never the user's cwd), which is gone afterwards. */
  function expectWorkDir(calls: Call[]) {
    expect(calls.length).toBeGreaterThan(0);
    const dirs = new Set(calls.map((c) => c.cwd));
    expect(dirs.size).toBe(1);
    const dir = [...dirs][0]!;
    expect(dir.startsWith(tmpdir())).toBe(true);
    expect(dir).not.toBe(process.cwd());
    expect(existsSync(dir)).toBe(false);
  }
  /** Every call that touches the account carries it in the environment. */
  function expectAccount(calls: Call[], account = "acc1") {
    const pinned = calls.filter((c) => c.args[0] !== "auth");
    expect(pinned.length).toBeGreaterThan(0);
    for (const c of pinned) expect(c.env, c.args.join(" ")).toEqual({ CLOUDFLARE_ACCOUNT_ID: account });
  }

  it("init: every cf call has the account and runs in a temporary folder that is removed afterwards", async () => {
    const r = fakeRunner(happy());
    await runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expectWorkDir(r.calls);
    expectAccount(r.calls);
  });

  it("init: the temporary folder is removed when a step fails too", async () => {
    const r = fakeRunner(happy({ "d1 migrations apply": bad("boom") }));
    await expect(runInit({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/boom/);
    expectWorkDir(r.calls);
  });

  it("the same holds for upgrade and destroy", async () => {
    seedProfile();
    const up = fakeRunner({ "deploy --prebuilt": ok("https://femtocms.me.workers.dev"), "d1 migrations apply": ok() });
    await runUpgrade({ profile: "femtocms", cf: up.run, log: () => {} });
    expectWorkDir(up.calls);
    expectAccount(up.calls);

    const d = fakeRunner({ "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
    await runDestroy({ profile: "femtocms", cf: d.run, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch().fn });
    expectWorkDir(d.calls);
    expectAccount(d.calls);
  });
});

describe("site-config", () => {
  it("the compatibility date and flags match the development worker/wrangler.jsonc (a mismatch is caught here)", () => {
    const dev = JSON.parse(readFileSync(join(packageRoot(), "worker", "wrangler.jsonc"), "utf8"));
    expect(COMPATIBILITY_DATE).toBe(dev.compatibility_date);
    expect(COMPATIBILITY_FLAGS).toEqual(dev.compatibility_flags);
  });

  it("the bundled migrations folder exists", () => {
    expect(existsSync(bundledPaths().migrationsDir)).toBe(true);
  });
});

describe("deploy output parsing", () => {
  it("reads the workers.dev URL from the deploy output (preferring one that starts with the Worker name)", () => {
    expect(findWorkersDevUrl("Deployed w triggers\n  https://w.me.workers.dev\nCurrent Version ID: 1", "w")).toBe("https://w.me.workers.dev");
    expect(findWorkersDevUrl("see https://dash.example.workers.dev and https://w.me.workers.dev", "w")).toBe("https://w.me.workers.dev");
    expect(findWorkersDevUrl("nothing here", "w")).toBeUndefined();
  });
});

describe("built worker bundle", () => {
  const built = join(packageRoot(), "dist", "worker", "index.js");
  // dist/ is a build artifact (npm run build:worker); the build script also fails loudly on its own.
  it.skipIf(!existsSync(built))("embed.client.js is embedded as a minified string and no import of an external module is left", async () => {
    const text = readFileSync(built, "utf8");
    const source = readFileSync(join(packageRoot(), "worker", "src", "public", "embed.client.js"), "utf8");
    // @ts-expect-error -- plain .mjs build helper without type declarations
    const { minifyEmbed } = await import("../../scripts/minify-embed.mjs");
    const embed = minifyEmbed(source) as string;
    expect(embed.length).toBeLessThan(source.length);
    expect(embed).not.toContain("// ---- basics");
    expect(text).toContain(JSON.stringify(embed));
    expect(text).not.toMatch(/from\s+"\.\/[^"]*\.client\.js"/);
  });
});

describe("dev", () => {
  let proj: string;
  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), "femtocms-dev-"));
  });
  afterEach(() => rmSync(proj, { recursive: true, force: true }));

  const cfOk = () => fakeRunner({ "d1 migrations apply": ok(), "d1 raw": ok() });
  const wranglerOk = () => fakeRunner({ dev: ok() });
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it("first run: sets up .femtocms, migrates, registers the key, saves local.json, then starts wrangler dev in the foreground", async () => {
    const cf = cfOk();
    const w = wranglerOk();
    const out = await runDev({ cwd: proj, cf: cf.run, wrangler: w.run, log: () => {} });
    const dir = join(proj, LOCAL_DIR);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
    const state = readLocalState(dir)!;
    expect(state.d1Id).toMatch(UUID_RE);
    expect(state.key).toMatch(/^fcms_admin_[0-9a-zA-Z]{32}$/);
    expect(state.port).toBe(8787);
    expect(out).toEqual({ url: "http://127.0.0.1:8787", key: state.key, mcpUrl: "http://127.0.0.1:8787/mcp" });

    expect(cf.calls).toHaveLength(2);
    expect(cf.calls[0]!.args).toEqual([
      "d1", "migrations", "apply", state.d1Id, "--local", "--persist-to", join(dir, "state"), "--dir", bundledPaths().migrationsDir,
    ]);
    expect(cf.calls[1]!.args.slice(0, 6)).toEqual(["d1", "raw", state.d1Id, "--local", "--persist-to", join(dir, "state")]);
    expect(cf.calls[1]!.args[6]).toBe("--sql");
    expect(cf.calls[1]!.args[7]).toMatch(/^INSERT OR IGNORE INTO api_keys /);
    expect(cf.calls[1]!.args[7]).not.toContain(state.key); // only the hash is stored

    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.args).toEqual([
      "dev", "--config", join(dir, "wrangler.json"), "--persist-to", join(dir, "state"), "--port", "8787", "--ip", "127.0.0.1",
    ]);
    expect(w.calls[0]!.interactive).toBe(true);
    const config = JSON.parse(readFileSync(join(dir, "wrangler.json"), "utf8"));
    expect(config.d1_databases[0].database_id).toBe(state.d1Id);
  });

  it("second run reuses the id and key, and still migrates and registers the key (the state folder may have been deleted)", async () => {
    await runDev({ cwd: proj, cf: cfOk().run, wrangler: wranglerOk().run, log: () => {} });
    const first = readLocalState(join(proj, LOCAL_DIR))!;
    const cf = cfOk();
    const out = await runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: () => {} });
    expect(readLocalState(join(proj, LOCAL_DIR))).toEqual(first);
    expect(out.key).toBe(first.key);
    expect(cf.calls.map((c) => c.args.slice(0, 3).join(" "))).toEqual([`d1 migrations apply`, `d1 raw ${first.d1Id}`]);
    expect(cf.calls[0]!.args[3]).toBe(first.d1Id);
    expect(cf.calls[1]!.args[7]).toMatch(/^INSERT OR IGNORE /);
  });

  it("--port is saved and used; a later run without it keeps the saved port; an explicit one replaces it", async () => {
    const w = wranglerOk();
    const out = await runDev({ cwd: proj, port: 9000, cf: cfOk().run, wrangler: w.run, log: () => {} });
    expect(out.url).toBe("http://127.0.0.1:9000");
    expect(w.calls[0]!.args).toContain("9000");
    expect(readLocalState(join(proj, LOCAL_DIR))!.port).toBe(9000);
    const again = await runDev({ cwd: proj, cf: cfOk().run, wrangler: wranglerOk().run, log: () => {} });
    expect(again.url).toBe("http://127.0.0.1:9000");
    await runDev({ cwd: proj, port: 9100, cf: cfOk().run, wrangler: wranglerOk().run, log: () => {} });
    expect(readLocalState(join(proj, LOCAL_DIR))!.port).toBe(9100);
  });

  it("rejects a port that is not 1-65535 before touching anything", async () => {
    const cf = cfOk();
    await expect(runDev({ cwd: proj, port: 70000, cf: cf.run, wrangler: wranglerOk().run, log: () => {} })).rejects.toThrow(/port/i);
    expect(cf.calls).toHaveLength(0);
  });

  it("a failing migration throws and, on a first run, leaves no local.json", async () => {
    const cf = fakeRunner({ "d1 migrations apply": bad("boom"), "d1 raw": ok() });
    const w = wranglerOk();
    await expect(runDev({ cwd: proj, cf: cf.run, wrangler: w.run, log: () => {} })).rejects.toThrow("Failed to apply local migrations (cf exit code 1)");
    expect(existsSync(join(proj, LOCAL_DIR, "local.json"))).toBe(false);
    expect(w.calls).toHaveLength(0);
  });

  it("a failing key registration throws and, on a first run, leaves no local.json", async () => {
    const cf = fakeRunner({ "d1 migrations apply": ok(), "d1 raw": bad("nope") });
    await expect(runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: () => {} })).rejects.toThrow("Failed to register the local admin key (cf exit code 1)");
    expect(existsSync(join(proj, LOCAL_DIR, "local.json"))).toBe(false);
  });

  it("adds the npx hint when cf could not be fetched", async () => {
    const cf = fakeRunner({ "d1 migrations apply": bad("npm error notarget No matching version found for cf@1") });
    await expect(runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: () => {} })).rejects.toThrow(/npm i -g cf@1/);
  });

  it("throws when wrangler dev exits with an error", async () => {
    const w = fakeRunner({ dev: bad("port in use", 1) });
    await expect(runDev({ cwd: proj, cf: cfOk().run, wrangler: w.run, log: () => {} })).rejects.toThrow("wrangler dev exited with code 1");
  });

  it("serve: false prepares everything but does not start wrangler", async () => {
    const w = wranglerOk();
    const out = await runDev({ cwd: proj, cf: cfOk().run, wrangler: w.run, log: () => {}, serve: false });
    expect(w.calls).toHaveLength(0);
    expect(existsSync(join(proj, LOCAL_DIR, "wrangler.json"))).toBe(true);
    expect(readLocalState(join(proj, LOCAL_DIR))!.key).toBe(out.key);
  });

  it("prints the URL, MCP URL, key, the claude mcp add line and the embed lines before the server starts", async () => {
    const logs: string[] = [];
    const w = wranglerOk();
    let loggedBeforeStart = 0;
    const wrangler: typeof w.run = async (a, o) => {
      loggedBeforeStart = logs.length;
      return w.run(a, o);
    };
    const out = await runDev({ cwd: proj, cf: cfOk().run, wrangler, log: (s) => logs.push(s) });
    const text = logs.join("\n");
    expect(loggedBeforeStart).toBe(logs.length);
    expect(text).toContain("API URL:   http://127.0.0.1:8787");
    expect(text).toContain("MCP URL:   http://127.0.0.1:8787/mcp");
    expect(text).toContain(`Admin key: ${out.key}`);
    expect(text).toContain(`claude mcp add --transport http femtocms http://127.0.0.1:8787/mcp --header "Authorization: Bearer ${out.key}"`);
    expect(text).toContain('<div data-femtocms="news" data-limit="5"></div>');
    expect(text).toContain('<script src="http://127.0.0.1:8787/embed.js" defer></script>');
    expect(text).toContain("femtocms deploy");
  });

  it("showSummary: false keeps the summary out of the log; onReady gets the connection details before the server starts", async () => {
    const logs: string[] = [];
    const order: string[] = [];
    const w = wranglerOk();
    await runDev({
      cwd: proj, cf: cfOk().run, log: (s) => logs.push(s), showSummary: false,
      wrangler: async (a, o) => (order.push("wrangler"), w.run(a, o)),
      onReady: (o) => order.push(`ready ${o.url}`),
    });
    expect(order).toEqual(["ready http://127.0.0.1:8787", "wrangler"]);
    expect(logs.join("\n")).not.toContain("Admin key:");
  });
});

describe("commands", () => {
  it("registers init / upgrade / destroy / dev", () => {
    const names = buildProgram().commands.map((c) => c.name());
    expect(names).toEqual(expect.arrayContaining(["init", "upgrade", "destroy", "dev"]));
    expect(buildProgram().commands.find((c) => c.name() === "dev")!.options.map((o) => o.long)).toEqual(["--port"]);
    const init = buildProgram().commands.find((c) => c.name() === "init")!;
    expect(init.options.map((o) => o.long)).toEqual(["--name", "--account", "--domain", "--cors-origins"]);
    const upgrade = buildProgram().commands.find((c) => c.name() === "upgrade")!;
    expect(upgrade.options.map((o) => o.long)).toEqual(["--cors-origins"]);
    const destroy = buildProgram().commands.find((c) => c.name() === "destroy")!;
    expect(destroy.options.map((o) => o.long)).toEqual(["--confirm"]);
  });
});
