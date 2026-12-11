import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configPath, loadConfig, saveConfig, type Profile } from "../src/config";
import { buildProgram } from "../src/index";
import { provision, runDestroy, runDev, runUpgrade, type Prompter } from "../src/commands/deploy";
import { deploySummaryLines, findLocalUrlFiles, runDeploy } from "../src/commands/deploy-local";
import { LOCAL_DIR, ensureLocalDir, readLocalState, writeLocalState, type LocalState } from "../src/deploy/local";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, bundledPaths, packageRoot } from "../src/deploy/site-config";
import { hashKey } from "../../worker/src/core/key-format";
import { findWorkersDevUrl, type RunResult, type Runner } from "../src/deploy/tools";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr: string, code = 1): RunResult => ({ code, stdout: "", stderr });

type Reply = RunResult | RunResult[];
interface Call {
  args: string[]; interactive?: boolean; stdoutToStderr?: boolean; stopOnSignal?: boolean; env?: Record<string, string>; cwd?: string;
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

/** What a database holds, for the schema check: its table names and `settings.schema_version` (absent when null). */
interface Schema { tables: string[]; version?: string | null }
/** Who owns the key the SELECT 1 FROM keys check asks about (default: the owner; "none" = no active owner key). */
type OwnerKey = "owner" | "none";
const CURRENT_DB: Schema = { tables: ["collections", "entries", "settings", "users", "keys"], version: "2" };
/** A 0.3.x database: it has `entries` and a `settings(key, value)` table, but no `schema_version` row in it. */
const OLD_DB: Schema = { tables: ["collections", "entries", "api_keys", "media", "settings"] };
const SCHEMA_SQL = /sqlite_master|schema_version/;

/** What `cf d1 raw` prints: a JSON array with one result per statement. */
const rawAnswer = (columns: string[], rows: string[][]) => JSON.stringify([{ success: true, results: { columns, rows }, meta: { changes: 0 } }], null, 2);

function answerSchema(sql: string, schema: Schema): RunResult {
  if (sql.includes("sqlite_master")) return ok(rawAnswer(["name"], schema.tables.map((t) => [t])));
  return ok(rawAnswer(["value"], schema.version == null ? [] : [[schema.version]]));
}

/**
 * Replies are chosen by the longest key that prefixes the space-joined args. An array is consumed one reply per call (the last one repeats).
 * The read-only queries of the schema check are answered from `schema` (the local database when the call has --local, else
 * production; a new database with no tables unless given) and are recorded in `calls` like any other call.
 */
function fakeRunner(replies: Record<string, Reply>, schema: { local?: Schema; remote?: Schema; ownerKey?: OwnerKey } = {}) {
  const calls: Call[] = [];
  const used = new Map<string, number>();
  const run: Runner = async (args, opts) => {
    calls.push({
      args, interactive: opts?.interactive, stdoutToStderr: opts?.stdoutToStderr, stopOnSignal: opts?.stopOnSignal, env: opts?.env, cwd: opts?.cwd, buildAtCall: readBuildAt(opts?.cwd),
    });
    const sql = args[0] === "d1" && args[1] === "raw" ? args[args.indexOf("--sql") + 1] : undefined;
    if (sql !== undefined && SCHEMA_SQL.test(sql) && sql.startsWith("SELECT")) {
      return answerSchema(sql, (args.includes("--local") ? schema.local : schema.remote) ?? { tables: [] });
    }
    if (sql !== undefined && /^SELECT 1 FROM keys WHERE hash = /.test(sql)) {
      return ok(rawAnswer(["1"], schema.ownerKey === "none" ? [] : [["1"]]));
    }
    const joined = args.join(" ");
    const key = Object.keys(replies).filter((k) => joined.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (key === undefined) throw new Error(`unexpected cf call: ${joined}`);
    const reply = replies[key]!;
    if (!Array.isArray(reply)) return reply;
    const n = used.get(key) ?? 0;
    used.set(key, n + 1);
    return reply[Math.min(n, reply.length - 1)]!;
  };
  // names / has / find leave the schema reads out, so they describe what the command did; `reads` lists those.
  const isRead = (c: Call) => c.args[0] === "d1" && c.args[1] === "raw" && SCHEMA_SQL.test(c.args[c.args.indexOf("--sql") + 1] ?? "");
  const acts = () => calls.filter((c) => !isRead(c));
  const joined = () => acts().map((c) => c.args.join(" "));
  return {
    run, calls,
    names: () => acts().map((c) => c.args.slice(0, 2).join(" ")),
    has: (prefix: string) => joined().some((a) => a.startsWith(prefix)),
    find: (prefix: string) => acts().find((c) => c.args.join(" ").startsWith(prefix)),
    /** The schema reads: "local" or "remote", with the d1 id. */
    reads: () => calls.filter(isRead).map((c) => `${c.args.includes("--local") ? "local" : "remote"} ${c.args[2]}`),
    /** Every call in order, schema reads shown as "read local|remote". */
    order: () => calls.map((c) => (isRead(c) ? `read ${c.args.includes("--local") ? "local" : "remote"}` : c.args.slice(0, 3).join(" "))),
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

const KEY = "fcms_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
/** The site record that provision saves in the profile. */
const SITE = { workerName: "femtocms", d1Name: "femtocms-femtocms", d1Id: "db-123", bucket: "femtocms-femtocms", accountId: "acc1" };

function seedProfile(profile: Partial<Profile> = {}, name = "femtocms") {
  saveConfig({ current: name, profiles: { [name]: { url: "https://femtocms.me.workers.dev", key: KEY, site: SITE, ...profile } } });
}

/** A fetch that answers every call with the given status (200: GET /api/me is the owner, or `as`) and records every call. */
function fakeFetch(status = 200, kind: "femtocms" | "host" | "network" = "femtocms", as = "u_owner") {
  const calls: { method: string; url: string }[] = [];
  const fn = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(input) });
    if (kind === "network") throw new TypeError("fetch failed");
    if (status === 200) return Response.json({ user: { id: as, name: as === "u_owner" ? "owner" : "someone", role: "admin" }, items: [] });
    // "host": the platform's own page (a deleted Worker's workers.dev URL), not a femtocms JSON error
    if (kind === "host") return new Response("There is nothing here yet.", { status, headers: { "content-type": "text/html" } });
    return Response.json({ error: { code: "unauthorized", message: "no" } }, { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const deployOf = (r: ReturnType<typeof fakeRunner>) => r.find("deploy --prebuilt")!.buildAtCall!;

describe("provision", () => {
  it("a fresh deploy creates the D1 database and R2 bucket, then migrates, deploys and inserts the key, in that order", async () => {
    const r = fakeRunner(happy());
    const out = await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(out.url).toBe("https://femtocms.me.workers.dev");
    expect(out.mcpUrl).toBe("https://femtocms.me.workers.dev/mcp");
    expect(out.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    const done = r.order();
    const order = ["auth whoami", "d1 create", "read remote", "r2 buckets create", "d1 migrations apply", "deploy --prebuilt", "d1 raw"]
      .map((p) => done.findIndex((c) => c.startsWith(p)));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("deploy stops on an outdated production database before applying migrations", async () => {
    const r = fakeRunner(happy({ "d1 list": ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])) }), { remote: OLD_DB });
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/femtocms --profile femtocms destroy/);
    expect(r.has("d1 migrations apply")).toBe(false);
    expect(r.has("deploy --prebuilt")).toBe(false);
    expect(loadConfig().profiles).toEqual({});
  });

  it("uses the cf commands: create by --name, migrations by D1 id with the bundled folder, deploy --prebuilt, the key with d1 raw --sql as one argument", async () => {
    const r = fakeRunner(happy());
    const out = await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(r.find("d1 create")!.args).toEqual(["d1", "create", "--name", "femtocms-femtocms"]);
    expect(r.find("r2 buckets create")!.args).toEqual(["r2", "buckets", "create", "--name", "femtocms-femtocms"]);
    expect(r.find("d1 migrations")!.args).toEqual(["d1", "migrations", "apply", "db-123", "--dir", bundledPaths().migrationsDir]);
    expect(r.find("deploy")!.args).toEqual(["deploy", "--prebuilt"]);
    const raw = r.find("d1 raw")!.args;
    expect(raw.slice(0, 4)).toEqual(["d1", "raw", "db-123", "--sql"]);
    expect(raw).toHaveLength(5);
    expect(raw[4]).toMatch(/^INSERT INTO users \(id, name, role, created_at\) SELECT 'u_owner', 'owner', 'admin', .*; INSERT OR IGNORE INTO keys \(id, user_id, hash, prefix, created_at\) VALUES \('k_/);
    expect(raw[4]).not.toContain(out.key); // only the hash and the prefix are stored
  });

  it("deploys a Build Output that binds D1 by the id it just created, the R2 bucket and SITE_NAME", async () => {
    const r = fakeRunner(happy());
    await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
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
    expect(deployOf(r).env).not.toHaveProperty("CORS_ORIGINS");
  });

  it("saves the profile (url, key, site) without making it current", async () => {
    saveConfig({ current: "other", profiles: { other: { url: "https://other.test", key: KEY } } });
    const out = await provision({ name: "femtocms", cf: fakeRunner(happy()).run, prompt: fakePrompt().prompt, log: () => {} });
    expect(loadConfig()).toEqual({
      current: "other",
      profiles: { other: { url: "https://other.test", key: KEY }, femtocms: { url: out.url, key: out.key, site: SITE } },
    });
    expect(out.keyIsNew).toBe(true);
    expect(out.site).toEqual(SITE);
    expect(out.mcpUrl).toBe(`${out.url}/mcp`);
  });

  it("a second run reuses the existing D1 database and R2 bucket and the saved key that is still the owner's", async () => {
    seedProfile();
    const r = fakeRunner(happy({
      // cf may follow the array with a result_info line
      "d1 list": ok(`${JSON.stringify([{ uuid: "db-123", name: "femtocms-femtocms" }])}\n{"result_info":{"page":1,"per_page":20,"count":1,"total_count":1}}`),
      "r2 buckets list": buckets("femtocms-femtocms"),
    }));
    const f = fakeFetch(200);
    const out = await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {}, fetch: f.fn });
    expect(out.key).toBe(KEY);
    expect(r.has("d1 create")).toBe(false);
    expect(r.has("r2 buckets create")).toBe(false);
    expect(r.has("d1 raw")).toBe(false);
    expect(r.has("deploy --prebuilt")).toBe(true);
    expect(r.has("d1 migrations apply db-123")).toBe(true);
    expect(f.calls).toEqual([{ method: "GET", url: "https://femtocms.me.workers.dev/api/me" }]);
    expect(out.keyIsNew).toBe(false);
  });

  it("a database or bucket whose name only contains ours is not reused", async () => {
    const r = fakeRunner(happy({
      "d1 list": ok(JSON.stringify([{ uuid: "db-other", name: "femtocms-femtocms-old" }])),
      "r2 buckets list": buckets("femtocms-femtocms-old"),
    }));
    await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(r.has("d1 create")).toBe(true);
    expect(r.has("r2 buckets create")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.d1Id).toBe("db-123");
  });

  it("a saved key whose /api/me is not u_owner (a member's key) is not reused: a new owner key is registered and saved to the profile", async () => {
    seedProfile();
    const r = fakeRunner(happy());
    const logs: string[] = [];
    const out = await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: (s) => logs.push(s), fetch: fakeFetch(200, "femtocms", "u_abc123def456").fn });
    expect(out.key).not.toBe(KEY);
    expect(out.keyIsNew).toBe(true);
    expect(r.find("d1 raw")!.args[4]).toMatch(/SELECT 'u_owner', 'owner', 'admin'/);
    expect(loadConfig().profiles.femtocms!.key).toBe(out.key);
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("when the saved key gets 401, it is not used: a new key is created and inserted (the old key is not printed)", async () => {
    seedProfile();
    const r = fakeRunner(happy());
    const logs: string[] = [];
    const out = await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: (s) => logs.push(s), fetch: fakeFetch(401).fn });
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
    await provision({ name: "femtocms", cf: r.run, prompt: p.prompt, log: (s) => logs.push(s), terminal: true });
    expect(logs.join("\n")).toContain("https://dash.cloudflare.com/acc1/r2/overview");
    expect(p.log.enters).toHaveLength(1);
    expect(r.calls.filter((c) => c.args.slice(0, 3).join(" ") === "r2 buckets list")).toHaveLength(2);
  });

  it("R2-not-enabled is detected from error code 10042 alone, and other errors still fail", async () => {
    const r1 = fakeRunner(happy({ "r2 buckets list": [bad("[code: 10042]"), buckets()] }));
    const p = fakePrompt();
    await provision({ name: "femtocms", cf: r1.run, prompt: p.prompt, log: () => {}, terminal: true });
    expect(p.log.enters).toHaveLength(1);

    const r2 = fakeRunner(happy({ "r2 buckets list": bad("network down") }));
    const p2 = fakePrompt();
    await expect(provision({ name: "femtocms", cf: r2.run, prompt: p2.prompt, log: () => {} })).rejects.toThrow(/network down/);
    expect(p2.log.enters).toHaveLength(0);
  });

  it("when R2 is not enabled at create time, waits the same way and tries again", async () => {
    const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": [bad("[code: 10042]"), ok("")] }));
    const p = fakePrompt();
    await provision({ name: "femtocms", cf: r.run, prompt: p.prompt, log: () => {}, terminal: true });
    expect(p.log.enters).toHaveLength(1);
    expect(r.calls.filter((c) => c.args.slice(0, 3).join(" ") === "r2 buckets create")).toHaveLength(2);
  });

  it("when R2 is not enabled and nobody is at a terminal (AI agent, CI), stops with the URL instead of waiting for Enter", async () => {
    const r = fakeRunner(happy({ "r2 buckets list": bad("[code: 10042]") }));
    const p = fakePrompt();
    await expect(provision({ name: "femtocms", account: "acc1", cf: r.run, prompt: p.prompt, log: () => {}, terminal: false }))
      .rejects.toThrow(/R2 is not enabled.*https:\/\/dash\.cloudflare\.com\/acc1\/r2\/overview/s);
    expect(p.log.enters).toHaveLength(0);
    expect(r.has("deploy --prebuilt")).toBe(false);
  });

  it("when not logged in and a terminal is there, runs cf auth login (interactive) and checks again", async () => {
    const r = fakeRunner(happy({
      "auth whoami": [whoami([], false), whoami([{ id: "acc1", name: "me" }])],
      "auth login": ok(),
    }));
    await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {}, terminal: true });
    expect(r.find("auth login")!.interactive).toBe(true);
    expect(r.calls.filter((c) => c.args.join(" ") === "auth whoami")).toHaveLength(2);
  });

  it("when not logged in without a terminal, stops with the login command and touches nothing", async () => {
    for (const reply of [whoami([], false), bad("You are not logged in. Run cf auth login")]) {
      const r = fakeRunner(happy({ "auth whoami": reply }));
      await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} }))
        .rejects.toThrow("Not logged in to Cloudflare. Run: cf auth login");
      expect(r.names()).toEqual(["auth whoami"]);
    }
    const r = fakeRunner(happy({ "auth whoami": whoami([], false) }));
    await expect(provision({ name: "femtocms", cf: r.run, cfCommand: "npx cf@1", terminal: false, prompt: fakePrompt().prompt, log: () => {} }))
      .rejects.toThrow("Not logged in to Cloudflare. Run: npx cf@1 auth login");
  });

  it("a whoami that fails for another reason is reported as a failure, not as a missing login", async () => {
    const r = fakeRunner(happy({ "auth whoami": bad("getaddrinfo ENOTFOUND api.cloudflare.com") }));
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/cf exit code 1[\s\S]*ENOTFOUND/);
  });

  it("adds the npx hint when cf could not be fetched", async () => {
    const r = fakeRunner(happy({ "auth whoami": bad("npm error notarget No matching version found for cf@1") }));
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/npm i -g cf@1/);
  });

  it("with several accounts, asks which one to use and passes the chosen ID", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    const p = fakePrompt({ select: "acc2" });
    await provision({ name: "femtocms", terminal: true, cf: r.run, prompt: p.prompt, log: () => {} });
    expect(p.log.selects).toHaveLength(1);
    expect(r.calls.filter((c) => c.args[0] !== "auth").every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc2")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.accountId).toBe("acc2");
  });

  it("with several accounts and no terminal, stops and says to pass --account, listing the accounts, before creating anything", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    const p = fakePrompt();
    await expect(provision({ name: "femtocms", cf: r.run, prompt: p.prompt, log: () => {} })).rejects.toThrow(
      /^Several Cloudflare accounts are available\. Pass --account <id> \(or set CLOUDFLARE_ACCOUNT_ID\)\.\n  acc1  one\n  acc2  two$/,
    );
    expect(p.log.selects).toHaveLength(0);
    expect(r.calls.filter((c) => c.args[0] !== "auth")).toHaveLength(0);
  });

  it("a repeat run with several accounts uses the saved site's account without asking, even without a terminal", async () => {
    seedProfile({ site: { ...SITE, accountId: "acc2" } });
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    const p = fakePrompt({ select: "acc1" });
    await provision({ name: "femtocms", cf: r.run, prompt: p.prompt, log: () => {}, fetch: fakeFetch(401).fn });
    expect(p.log.selects).toHaveLength(0);
    expect(r.calls.filter((c) => c.args[0] !== "auth").every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc2")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.accountId).toBe("acc2");
  });

  it("a saved account that this login cannot use is not taken: with a terminal the person is asked", async () => {
    seedProfile({ site: { ...SITE, accountId: "gone" } });
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    const p = fakePrompt({ select: "acc1" });
    await provision({ name: "femtocms", terminal: true, cf: r.run, prompt: p.prompt, log: () => {}, fetch: fakeFetch(401).fn });
    expect(p.log.selects).toHaveLength(1);
    expect(loadConfig().profiles.femtocms!.site!.accountId).toBe("acc1");
  });

  it("with account given, uses that account without asking (works without a terminal, e.g. from an AI agent)", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    const p = fakePrompt();
    await provision({ name: "femtocms", account: "acc2", cf: r.run, prompt: p.prompt, log: () => {} });
    expect(p.log.selects).toHaveLength(0);
    expect(r.calls.filter((c) => c.args[0] !== "auth").every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === "acc2")).toBe(true);
    expect(loadConfig().profiles.femtocms!.site!.accountId).toBe("acc2");
  });

  it("when the given account is not available to this login, stops without creating anything and lists the available accounts", async () => {
    const r = fakeRunner(happy({ "auth whoami": whoami([{ id: "acc1", name: "one" }, { id: "acc2", name: "two" }]) }));
    await expect(provision({ name: "femtocms", account: "nope", cf: r.run, prompt: fakePrompt().prompt, log: () => {} }))
      .rejects.toThrow(/nope[\s\S]*acc1[\s\S]*acc2/);
    expect(r.calls.filter((c) => c.args[0] !== "auth")).toHaveLength(0);
  });

  it("when r2 buckets create says the bucket already exists (code 10004), reuses it", async () => {
    for (const stderr of ["Error: The bucket you tried to create already exists, and you own it. [code: 10004]", '{"code": 10004}']) {
      saveConfig({ profiles: {} }); // a fresh site each time
      const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad(stderr) }));
      const logs: string[] = [];
      await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: (s) => logs.push(s) });
      expect(r.has("deploy --prebuilt")).toBe(true);
      expect(logs.join("\n")).toContain("Reusing");
    }
  });

  it("when the deploy output has no URL, fails with an error that includes the end of the output", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": ok("Uploaded femtocms\nDone.") }));
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/URL.*Uploaded femtocms/s);
  });

  it("a deploy that cf aborted (exit 0 with Aborted.) is a failure, not a success", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": { code: 0, stdout: "https://femtocms.me.workers.dev", stderr: "Aborted.\n" } }));
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/Failed to deploy[\s\S]*Aborted/);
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
    const out = await provision({ name: "femtocms", terminal: true, cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(out.url).toBe("https://femtocms.me.workers.dev");
    expect(r.calls.filter((c) => c.args[0] === "deploy").map((c) => Boolean(c.interactive))).toEqual([false, true, false]);
  });

  it("when no workers.dev subdomain is registered and nobody is at a terminal, stops with where to register one instead of waiting", async () => {
    const r = fakeRunner(happy({ "deploy --prebuilt": bad("You can either deploy your worker to one or more routes ..., or register a workers.dev subdomain here:") }));
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} }))
      .rejects.toThrow(/no workers\.dev subdomain[\s\S]*https:\/\/dash\.cloudflare\.com\/acc1\/workers\/onboarding[\s\S]*run the command again/);
    expect(r.calls.some((c) => c.interactive)).toBe(false);
    expect(r.calls.filter((c) => c.args[0] === "deploy")).toHaveLength(1);
    expect(loadConfig().profiles.femtocms).toBeUndefined();
  });

  it("when the ID cannot be read from the d1 create output, looks it up with d1 list", async () => {
    const r = fakeRunner(happy({
      "d1 list": [ok("[]"), ok(JSON.stringify([{ uuid: "db-from-list", name: "femtocms-femtocms" }]))],
      "d1 create --name femtocms-femtocms": ok("Created D1 database femtocms-femtocms"),
    }));
    await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expect(loadConfig().profiles.femtocms!.site!.d1Id).toBe("db-from-list");
    expect(r.find("d1 migrations")!.args[3]).toBe("db-from-list");
  });

  it("does not deploy when the migrations fail", async () => {
    const r = fakeRunner(happy({ "d1 migrations apply": bad("boom") }));
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/apply migrations[\s\S]*boom/);
    expect(r.has("deploy")).toBe(false);
  });

  it("rejects an unusable profile name before calling cf", async () => {
    const r = fakeRunner(happy());
    await expect(provision({ name: "Bad Name", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/Bad Name/);
    expect(r.calls).toHaveLength(0);
  });
});

describe("runUpgrade", () => {
  const upReplies = () => ({ "deploy --prebuilt": ok("https://femtocms.me.workers.dev"), "d1 migrations apply": ok() });

  it("a saved profile upgrades: migrations on its D1 id first, then a Build Output bound to that id", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: CURRENT_DB });
    await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} });
    expect(r.order()).toEqual(["read remote", "read remote", "d1 migrations apply", "deploy --prebuilt"]); // the schema is read before migrations
    expect(r.reads()).toEqual(["remote db-123", "remote db-123"]);
    expect(r.calls.filter((c) => !c.args.includes("--sql")).map((c) => c.args.join(" "))).toEqual([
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

  it("a version-1 production database is migrated in place: the migrations are applied, then the Worker is deployed", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, version: "1" } });
    await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} });
    expect(r.order()).toEqual(["read remote", "read remote", "d1 migrations apply", "deploy --prebuilt"]);
  });

  it("upgrade succeeds even when the deploy output has no URL, and returns the saved URL", async () => {
    seedProfile();
    const r = fakeRunner({ ...upReplies(), "deploy --prebuilt": ok("Uploaded femtocms\nDone.") });
    expect(await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).toEqual({ url: "https://femtocms.me.workers.dev" });
  });

  it("does not deploy when the migration fails", async () => {
    seedProfile();
    const r = fakeRunner({ ...upReplies(), "d1 migrations apply": bad("boom") });
    await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/boom/);
    expect(r.has("deploy")).toBe(false);
  });

  it("upgrade refuses a 0.3.x production database and applies nothing", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: OLD_DB });
    const err = await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("femtocms --profile femtocms export --out");
    expect(err?.message).toContain("femtocms --profile femtocms destroy");
    expect(err?.message).toContain("in a new empty folder outside any femtocms project");
    expect(err?.message).toContain("femtocms dev\n");
    expect(err?.message).not.toContain("--reset");
    expect(err?.message).toContain("femtocms deploy --name femtocms");
    expect(r.has("d1 migrations")).toBe(false);
    expect(r.has("deploy")).toBe(false);
    expect(r.has("d1 raw")).toBe(false);
  });

  it("upgrade stops on a database with another schema version and applies nothing", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, version: "x" } });
    await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(/destroy/);
    expect(r.has("d1 migrations")).toBe(false);
  });

  it("upgrade on a database from a newer femtocms says to update, with no rebuild steps, and applies nothing", async () => {
    seedProfile();
    const r = fakeRunner(upReplies(), { remote: { ...CURRENT_DB, version: "3" } });
    const err = await runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("made by a newer femtocms (schema version 3; this one knows 2)");
    expect((err as Error).message).not.toMatch(/destroy|--reset/);
    expect(r.has("d1 migrations")).toBe(false);
  });

  it("upgrade stops when the schema read fails, instead of treating the database as new", async () => {
    seedProfile();
    const r = fakeRunner(upReplies());
    const run: Runner = async (a, o) => (a[1] === "raw" ? { code: 1, stdout: "", stderr: "network down" } : r.run(a, o));
    await expect(runUpgrade({ profile: "femtocms", cf: run, log: () => {} })).rejects.toThrow(/network down/);
    expect(r.has("d1 migrations")).toBe(false);
  });

  it("refuses a profile that was not created by femtocms deploy", async () => {
    saveConfig({ current: "x", profiles: { x: { url: "https://x.test", key: KEY } } });
    await expect(runUpgrade({ profile: "x", cf: fakeRunner({}).run, log: () => {} })).rejects.toThrow(/femtocms dev, then femtocms deploy/);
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
    const done = await runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["other"] }).prompt, log: () => {}, fetch: f.fn });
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
    const done = await runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: f.fn });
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

  it("destroy no longer touches the sites directory", async () => {
    seedProfile();
    const sites = join(dirname(configPath()), "sites");
    const left = join(sites, "femtocms");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "wrangler.jsonc"), "{}");
    await runDestroy({ profile: "femtocms", confirm: "femtocms", cf: fakeRunner(destroyReplies).run, prompt: fakePrompt().prompt, log: () => {}, fetch: fakeFetch().fn });
    expect(existsSync(join(left, "wrangler.jsonc"))).toBe(true);
  });

  it("destroy without a terminal and without --confirm refuses before any request, and the message names what is lost and the export", async () => {
    seedProfile();
    const r = fakeRunner(destroyReplies);
    const f = fakeFetch();
    const p = fakePrompt();
    const err = await runDestroy({ profile: "femtocms", cf: r.run, prompt: p.prompt, log: () => {}, fetch: f.fn }).then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("This deletes the site and all its content (entries, media, users, keys).");
    expect(err!.message).toContain("To keep the content, run `femtocms export --profile femtocms` first.");
    expect(err!.message).toContain("--confirm femtocms");
    expect(p.log.texts).toHaveLength(0);
    expect(r.calls).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("the destroy prompt names entries, media, users and keys, and the export hint with the real profile name", async () => {
    seedProfile({}, "blog");
    saveConfig({ current: "blog", profiles: { blog: { url: "https://blog.me.workers.dev", key: KEY, site: { ...SITE, workerName: "blog", d1Name: "femtocms-blog", bucket: "femtocms-blog" } } } });
    const p = fakePrompt({ texts: ["nope"] });
    const done = await runDestroy({ profile: "blog", terminal: true, cf: fakeRunner(destroyReplies).run, prompt: p.prompt, log: () => {}, fetch: fakeFetch().fn });
    expect(done).toBe(false);
    expect(p.log.texts).toHaveLength(1);
    expect(p.log.texts[0]).toContain("This deletes the site and all its content (entries, media, users, keys).");
    expect(p.log.texts[0]).toContain("To keep the content, run `femtocms export --profile blog` first.");
    expect(p.log.texts[0]).toContain('type the Worker name "blog"');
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
        runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch(status).fn }),
      ).rejects.toThrow(new RegExp(`HTTP ${status}.*Nothing was deleted.*can no longer be removed\\. Save a valid.*femtocms login`, "s"));
      expect(r.calls).toHaveLength(0);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });

  it("when the host itself answers 404 (a deleted Worker) or the connection fails, continues as if the Worker is gone", async () => {
    for (const f of [fakeFetch(404, "host"), fakeFetch(200, "network")]) {
      seedProfile();
      const r = fakeRunner(destroyReplies);
      const logs: string[] = [];
      const done = await runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: (s) => logs.push(s), fetch: f.fn });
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
    const done = await runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: (s) => logs.push(s), fetch: fakeFetch().fn });
    expect(done).toBe(true);
    expect(r.calls).toHaveLength(3);
    expect(logs.filter((l) => l.includes("already gone"))).toHaveLength(3);
  });

  it("another resource's not-found answer does not count as success", async () => {
    seedProfile();
    const r = fakeRunner({ ...destroyReplies, "d1 delete": bad("Error: The specified bucket does not exist. [code: 10006]") });
    await expect(
      runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch().fn }),
    ).rejects.toThrow(/Failed to delete the D1 database/);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("a generic not found (it may be another account) is not treated as success: it stops and keeps the profile", async () => {
    for (const stderr of ["Error: Not found", "404 Not Found", "The resource could not be found"]) {
      seedProfile();
      const r = fakeRunner({ ...destroyReplies, "r2 buckets delete": bad(stderr) });
      await expect(
        runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch().fn }),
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
      const err = await runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch().fn })
        .then(() => null, (e: Error) => e);
      expect(err?.message).toContain("femtocms-femtocms");
      expect(err?.message).toContain("cf r2 objects delete <key> --bucket-name femtocms-femtocms --force");
      expect(err?.message).toContain("https://dash.cloudflare.com/acc1/r2/default/buckets/femtocms-femtocms");
      expect(err?.message).toContain("femtocms destroy");
      expect(err?.message).toContain("10008"); // cf's own output is kept
      expect(r.names()).toEqual(["r2 buckets"]);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });
});

describe("cf 1.0.0's real error output (captured 2026-12-10, account id replaced)", () => {
  const acct = "<acct>";
  /** cf prints every API error as `[code] message` in a box on stderr, exit code 1. */
  const box = (code: number, message: string, status: string, path: string) =>
    `┌ APIError\n│ [${code}] ${message}\n│ ${status} · HTTP ${path}\n└\n`;
  const WORKER_GONE =
    '▲  Could not check for Container applications: NotFoundError Status code: 404 Body: {   "result": null,   "success": false,   "errors": [     {       "code": 10007,       "message": "This Worker does not exist on your account."     }   ],   "messages": [] }\n' +
    "│  Any Container applications owned by this Worker may continue running and billing after deletion.\n\n   cf containers applications list\n\n\n" +
    box(10007, "This Worker does not exist on your account.", "404 Not Found", `/accounts/${acct}/workers/workers/fcms-nonexistent-zz91`);
  const D1_GONE = box(7404, "The database 00000000-0000-4000-8000-000000000000 could not be found", "404 Not Found", `/accounts/${acct}/d1/database/00000000-0000-4000-8000-000000000000`);
  const R2_GONE = box(10006, "The specified bucket does not exist.", "404 Not Found", `/accounts/${acct}/r2/buckets/femtocms-nonexistent-zz91`);
  const R2_NOT_EMPTY = box(10008, `The bucket you tried to delete (femtocms-fcms-e2e-old) is not empty (account ${acct}).`, "409 Conflict", `/accounts/${acct}/r2/buckets/femtocms-fcms-e2e-old`);
  const R2_EXISTS = box(10004, "The bucket you tried to create already exists, and you own it.", "409 Conflict", `/accounts/${acct}/r2/buckets`);
  const destroyReplies = { "workers delete": ok("Deleted femtocms"), "d1 delete": ok(), "r2 buckets delete": ok() };
  const destroyWith = (replies: Parameters<typeof fakeRunner>[0], logs: string[] = []) => {
    const r = fakeRunner({ ...destroyReplies, ...replies });
    const done = runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: (s) => logs.push(s), fetch: fakeFetch().fn });
    return { r, done };
  };

  it("destroy treats each real 'does not exist' text as already gone", async () => {
    seedProfile();
    const logs: string[] = [];
    const { r, done } = destroyWith(
      { "r2 buckets delete": bad(R2_GONE), "workers delete": bad(WORKER_GONE), "d1 delete": bad(D1_GONE) },
      logs,
    );
    expect(await done).toBe(true);
    expect(r.calls).toHaveLength(3);
    expect(logs.filter((l) => l.includes("already gone"))).toHaveLength(3);
    expect(loadConfig().profiles).toEqual({});
  });

  it("the Worker is already gone from the API error line alone, without the Container warning", async () => {
    seedProfile();
    const { done } = destroyWith({ "workers delete": bad(box(10007, "This Worker does not exist on your account.", "404 Not Found", `/accounts/${acct}/workers/workers/x`)) });
    expect(await done).toBe(true);
  });

  it("the real bucket-not-empty text gives the friendly hint and keeps the profile", async () => {
    seedProfile();
    const { r, done } = destroyWith({ "r2 buckets delete": bad(R2_NOT_EMPTY) });
    const err = await done.then(() => null, (e: Error) => e);
    expect(err?.message).toContain("cf r2 objects delete <key> --bucket-name femtocms-femtocms --force");
    expect(err?.message).toContain("femtocms destroy");
    expect(err?.message).not.toContain("Failed to delete the R2 bucket");
    expect(r.names()).toEqual(["r2 buckets"]);
    expect(loadConfig().profiles.femtocms).toBeDefined();
  });

  it("a 404 with another code, or a not-found text without the right code, is not already gone", async () => {
    const cases: [string, string, string][] = [
      ["r2 buckets delete", box(10000, "Authentication error", "404 Not Found", `/accounts/${acct}/r2/buckets/x`), "R2 bucket"],
      ["r2 buckets delete", box(7404, "The database could not be found", "404 Not Found", `/accounts/${acct}/r2/buckets/x`), "R2 bucket"],
      ["workers delete", box(10000, "Authentication error", "404 Not Found", `/accounts/${acct}/workers/workers/x`), "Worker"],
      ["workers delete", box(10006, "The specified bucket does not exist.", "404 Not Found", `/accounts/${acct}/workers/workers/x`), "Worker"],
      ["d1 delete", box(10000, "Authentication error", "404 Not Found", `/accounts/${acct}/d1/database/x`), "D1 database"],
      ["d1 delete", box(10007, "This Worker does not exist on your account.", "404 Not Found", `/accounts/${acct}/d1/database/x`), "D1 database"],
    ];
    for (const [step, stderr, label] of cases) {
      seedProfile();
      const { done } = destroyWith({ [step]: bad(stderr) });
      await expect(done, stderr).rejects.toThrow(`Failed to delete the ${label}`);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });

  it("provision reuses a bucket when create answers with the real 'already exists' text", async () => {
    saveConfig({ profiles: {} });
    const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad(R2_EXISTS) }));
    const logs: string[] = [];
    await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: (s) => logs.push(s) });
    expect(r.has("deploy --prebuilt")).toBe(true);
    expect(logs.join("\n")).toContain("Reusing");
  });

  it("provision does not reuse a bucket when create fails with a different 'already exists'", async () => {
    saveConfig({ profiles: {} });
    const other = box(7502, "Database with name: 'x' already exists", "400 Bad Request", `/accounts/${acct}/r2/buckets`);
    const r = fakeRunner(happy({ "r2 buckets create --name femtocms-femtocms": bad(other) }));
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/Failed to check or create the R2 bucket/);
  });
});

describe("revalidating the saved Worker name (a tampered config file must not reach cf with an unusable name)", () => {
  it("upgrade and destroy reject an unusable workerName before calling cf", async () => {
    for (const workerName of ["../../outside", "Bad", ""]) {
      seedProfile({ site: { ...SITE, workerName } });
      const r = fakeRunner({ deploy: ok(), "d1 migrations": ok(), "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
      await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} }), workerName).rejects.toThrow(/not allowed/);
      const f = fakeFetch();
      await expect(runDestroy({ profile: "femtocms", cf: r.run, terminal: true, prompt: fakePrompt({ texts: [workerName] }).prompt, log: () => {}, fetch: f.fn }), workerName)
        .rejects.toThrow(/not allowed/);
      expect(r.calls).toHaveLength(0);
      expect(f.calls).toHaveLength(0);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
  });
});

describe("a saved site without its account id", () => {
  it("upgrade and destroy stop before calling cf or the site, so nothing can run on another account", async () => {
    const { accountId: _a, ...noAccount } = SITE;
    for (const site of [noAccount, { ...SITE, accountId: "" }]) {
      seedProfile({ site: site as typeof SITE });
      const r = fakeRunner({ deploy: ok(), "d1 migrations": ok(), "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
      await expect(runUpgrade({ profile: "femtocms", cf: r.run, log: () => {} })).rejects.toThrow(
        'The profile "femtocms" has no Cloudflare account ID. Run femtocms dev, then femtocms deploy --name femtocms --account <id> to repair it',
      );
      const f = fakeFetch();
      await expect(runDestroy({ profile: "femtocms", confirm: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {}, fetch: f.fn }))
        .rejects.toThrow(/no Cloudflare account ID/);
      expect(r.calls).toHaveLength(0);
      expect(f.calls).toHaveLength(0);
      expect(loadConfig().profiles.femtocms).toBeDefined();
    }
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

  it("provision: every cf call has the account and runs in a temporary folder that is removed afterwards", async () => {
    const r = fakeRunner(happy());
    await provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} });
    expectWorkDir(r.calls);
    expectAccount(r.calls);
  });

  it("provision: the temporary folder is removed when a step fails too", async () => {
    const r = fakeRunner(happy({ "d1 migrations apply": bad("boom") }));
    await expect(provision({ name: "femtocms", cf: r.run, prompt: fakePrompt().prompt, log: () => {} })).rejects.toThrow(/boom/);
    expectWorkDir(r.calls);
  });

  it("the same holds for upgrade and destroy", async () => {
    seedProfile();
    const up = fakeRunner({ "deploy --prebuilt": ok("https://femtocms.me.workers.dev"), "d1 migrations apply": ok() });
    await runUpgrade({ profile: "femtocms", cf: up.run, log: () => {} });
    expectWorkDir(up.calls);
    expectAccount(up.calls);

    const d = fakeRunner({ "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
    await runDestroy({ profile: "femtocms", cf: d.run, terminal: true, prompt: fakePrompt({ texts: ["femtocms"] }).prompt, log: () => {}, fetch: fakeFetch().fn });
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

describe("package", () => {
  const pkg = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8"));

  it("none of wrangler or the bundled-only libraries is a runtime dependency (they are bundled or not needed at run time)", () => {
    for (const name of ["wrangler", "hono", "marked", "@modelcontextprotocol/sdk", "@cfworker/json-schema", "zod"]) {
      expect(Object.keys(pkg.dependencies), name).not.toContain(name);
      expect(Object.keys(pkg.devDependencies), name).toContain(name);
    }
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@clack/prompts", "commander", "yaml"]);
  });

  it("requires the Node versions cf requires, and is version 0.5.0", () => {
    expect(pkg.engines.node).toBe("^22.23.0 || ^24.22.0 || >=26.12.0");
    expect(pkg.version).toBe("0.5.0");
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

  const cfOk = (schema: { local?: Schema; ownerKey?: OwnerKey } = {}) => fakeRunner({ "d1 migrations apply": ok(), "d1 raw": ok() }, schema);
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
    expect(state.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(state.port).toBe(8787);
    expect(out).toEqual({ url: "http://127.0.0.1:8787", key: state.key, mcpUrl: "http://127.0.0.1:8787/mcp", localDir: dir });

    expect(cf.calls).toHaveLength(3);
    expect(cf.calls[0]!.args).toEqual([
      "d1", "migrations", "apply", state.d1Id, "--local", "--persist-to", join(dir, "state"), "--dir", bundledPaths().migrationsDir,
    ]);
    expect(cf.calls[1]!.args.slice(0, 6)).toEqual(["d1", "raw", state.d1Id, "--local", "--persist-to", join(dir, "state")]);
    expect(cf.calls[1]!.args[6]).toBe("--sql");
    expect(cf.calls[1]!.args[7]).toMatch(/^INSERT INTO users .*; INSERT OR IGNORE INTO keys /);
    expect(cf.calls[1]!.args[7]).not.toContain(state.key); // only the hash is stored
    // then it asks whether the key is an active key of the owner (read through cf d1 raw, with the hash only)
    expect(cf.calls[2]!.args.slice(0, 6)).toEqual(["d1", "raw", state.d1Id, "--local", "--persist-to", join(dir, "state")]);
    expect(cf.calls[2]!.args[7]).toBe(
      `SELECT 1 FROM keys WHERE hash = '${await hashKey(state.key)}' AND user_id = 'u_owner' AND revoked_at IS NULL`,
    );
    expect(cf.calls[2]!.args[7]).not.toContain(state.key);

    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.args).toEqual([
      "dev", "--config", join(dir, "wrangler.json"), "--persist-to", join(dir, "state"), "--port", "8787", "--ip", "127.0.0.1",
    ]);
    expect(w.calls[0]!.interactive).toBe(true);
    expect(w.calls[0]!.stdoutToStderr).toBeFalsy();
    expect(w.calls[0]!.stopOnSignal).toBe(true); // a stop signal sent to femtocms alone also stops wrangler and workerd
    const config = JSON.parse(readFileSync(join(dir, "wrangler.json"), "utf8"));
    expect(config.d1_databases[0].database_id).toBe(state.d1Id);
  });

  it("second run reuses the id and key, and still migrates and registers the key (the state folder may have been deleted)", async () => {
    await runDev({ cwd: proj, cf: cfOk().run, wrangler: wranglerOk().run, log: () => {} });
    const first = readLocalState(join(proj, LOCAL_DIR))!;
    const cf = cfOk({ local: CURRENT_DB });
    const out = await runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: () => {} });
    expect(readLocalState(join(proj, LOCAL_DIR))).toEqual(first);
    expect(out.key).toBe(first.key);
    // an existing local database is read before it is migrated (the schema check); a first run has nothing to read
    expect(cf.order()).toEqual(["read local", "read local", "d1 migrations apply", `d1 raw ${first.d1Id}`, `d1 raw ${first.d1Id}`]);
    expect(cf.reads()).toEqual([`local ${first.d1Id}`, `local ${first.d1Id}`]);
    expect(cf.find("d1 migrations")!.args[3]).toBe(first.d1Id);
    expect(cf.find("d1 raw")!.args[7]).toMatch(/; INSERT OR IGNORE INTO keys /);
  });

  it("dev twice keeps one owner and one key: the same local.json, no new key, and the owner SQL only ever inserts what is missing", async () => {
    const logs: string[] = [];
    await runDev({ cwd: proj, cf: cfOk().run, wrangler: wranglerOk().run, log: (m) => logs.push(m) });
    const first = readLocalState(join(proj, LOCAL_DIR))!;
    const cf = cfOk({ local: CURRENT_DB });
    const out = await runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: (m) => logs.push(m) });
    expect(out.key).toBe(first.key);
    expect(readLocalState(join(proj, LOCAL_DIR))).toEqual(first);
    const raws = cf.calls.filter((c) => c.args[0] === "d1" && c.args[1] === "raw" && !SCHEMA_SQL.test(c.args[7] ?? ""));
    expect(raws).toHaveLength(2); // the bootstrap and the check; no second bootstrap for a new key
    const bootstrap = raws[0]!.args[7]!;
    expect(bootstrap).toMatch(/^INSERT INTO users \(id, name, role, created_at\) SELECT 'u_owner', 'owner', 'admin', .* WHERE NOT EXISTS \(SELECT 1 FROM users WHERE id = 'u_owner'\); INSERT OR IGNORE INTO keys /);
    expect(bootstrap).toContain(await hashKey(first.key));
    expect(logs.join("\n")).not.toContain("Issued a new owner key");
  });

  it("dev issues a new owner key and rewrites local.json when the saved key is not an active owner key", async () => {
    await runDev({ cwd: proj, cf: cfOk().run, wrangler: wranglerOk().run, log: () => {} });
    const first = readLocalState(join(proj, LOCAL_DIR))!;
    const logs: string[] = [];
    const cf = cfOk({ local: CURRENT_DB, ownerKey: "none" }); // revoked, or the key of another user
    const out = await runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: (m) => logs.push(m) });
    expect(out.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(out.key).not.toBe(first.key);
    expect(readLocalState(join(proj, LOCAL_DIR))).toEqual({ ...first, key: out.key });
    expect(logs).toContain("Issued a new owner key (the saved one no longer works).");
    expect(logs.join("\n")).toContain(out.key); // the summary shows the key that works
    const raws = cf.calls.filter((c) => c.args[0] === "d1" && c.args[1] === "raw" && !SCHEMA_SQL.test(c.args[7] ?? "")).map((c) => c.args[7]!);
    expect(raws).toHaveLength(3); // the saved key, the check, the new key
    expect(raws[0]).toContain(await hashKey(first.key));
    expect(raws[1]).toContain(await hashKey(first.key));
    expect(raws[2]).toMatch(/^INSERT INTO users /);
    expect(raws[2]).toContain(await hashKey(out.key));
    expect(raws.join("\n")).not.toContain(out.key);
  });

  it("from a subfolder, reuses the project's .femtocms (same id and key, .gitignore restored) and creates none in the subfolder", async () => {
    await runDev({ cwd: proj, cf: cfOk().run, wrangler: wranglerOk().run, log: () => {} });
    const dir = join(proj, LOCAL_DIR);
    const first = readLocalState(dir)!;
    rmSync(join(dir, ".gitignore"));
    const sub = join(proj, "site");
    mkdirSync(sub);
    const cf = cfOk();
    const w = wranglerOk();
    const logs: string[] = [];
    const out = await runDev({ cwd: sub, cf: cf.run, wrangler: w.run, log: (s) => logs.push(s) });
    expect(existsSync(join(sub, LOCAL_DIR))).toBe(false);
    expect(out.key).toBe(first.key);
    expect(out.localDir).toBe(dir);
    expect(cf.find("d1 migrations")!.args[3]).toBe(first.d1Id);
    expect(cf.calls.every((c) => c.cwd === dir)).toBe(true); // the schema reads too
    expect(readLocalState(dir)).toEqual(first);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
    expect(w.calls[0]!.args).toContain(join(dir, "wrangler.json"));
    expect(logs.join("\n")).toContain(`Local site: ${dir}`);
  });

  it("serverOutputToStderr (dev --json) asks the runner to send wrangler's stdout to stderr, so stdout holds only the JSON", async () => {
    const w = wranglerOk();
    await runDev({ cwd: proj, cf: cfOk().run, wrangler: w.run, log: () => {}, showSummary: false, serverOutputToStderr: true });
    expect(w.calls[0]!.interactive).toBe(true);
    expect(w.calls[0]!.stdoutToStderr).toBe(true);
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
    await expect(runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: () => {} })).rejects.toThrow("Failed to register the local owner key (cf exit code 1)");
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
    expect(text).toContain(`Owner key: ${out.key}`);
    expect(text).toContain(`claude mcp add --transport http femtocms http://127.0.0.1:8787/mcp --header "Authorization: Bearer ${out.key}"`);
    expect(text).toContain("claude.ai / ChatGPT: they connect over the internet, so after femtocms deploy add <site>/mcp as a custom connector.");
    expect(text).not.toContain("as a custom connector and paste your key");
    expect(text).toContain('<div data-femtocms="news" data-limit="5" data-href="news.html?slug={slug}"></div>');
    expect(text).toContain('<script src="http://127.0.0.1:8787/embed.js" defer></script>');
    expect(text).toContain("femtocms deploy");
    expect(text).toContain("Next: femtocms guide news");
  });

  it("showSummary: false keeps the summary out of the log; onReady gets the connection details before the server starts", async () => {
    const logs: string[] = [];
    const order: string[] = [];
    const w = wranglerOk();
    await runDev({
      cwd: proj, cf: cfOk().run, log: (s) => logs.push(s), showSummary: false,
      wrangler: async (a, o) => (order.push("wrangler"), w.run(a, o)),
      onReady: (o) => order.push(`ready ${o.url} ${o.localDir}`),
    });
    expect(order).toEqual([`ready http://127.0.0.1:8787 ${join(proj, LOCAL_DIR)}`, "wrangler"]);
    expect(logs.join("\n")).not.toContain("Admin key:");
  });
});

describe("dev schema check and --reset", () => {
  let proj: string;
  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), "femtocms-devreset-"));
  });
  afterEach(() => rmSync(proj, { recursive: true, force: true }));

  const wranglerOk = () => fakeRunner({ dev: ok() });
  const cfFor = (schema: { local?: Schema; ownerKey?: OwnerKey } = {}) => fakeRunner({ "d1 migrations apply": ok(), "d1 raw": ok() }, schema);
  const dirOf = () => join(proj, LOCAL_DIR);
  /** A site that was started before: local.json, plus something in the state folder. */
  function seeded(extra: Partial<LocalState> = {}): LocalState {
    const dir = ensureLocalDir(proj);
    const state: LocalState = { version: 1, d1Id: "0e9f5d2a-6c1b-4f6e-9a57-1c2d3e4f5a6b", key: "fcms_" + "k".repeat(32), port: 9100, ...extra };
    writeLocalState(dir, state);
    mkdirSync(join(dir, "state", "v3", "d1"), { recursive: true });
    writeFileSync(join(dir, "state", "v3", "d1", "db.sqlite"), "old data");
    return state;
  }
  /** What GET / answers on the port: a femtocms site, another program's page, or nothing (connection refused). */
  const portFetch = (kind: "femtocms" | "other" | "none") => {
    const urls: string[] = [];
    const fn = (async (input: URL | string) => {
      urls.push(String(input));
      if (kind === "none") throw new TypeError("fetch failed");
      if (kind === "other") return new Response("<h1>Welcome to nginx</h1>", { headers: { "content-type": "text/html" } });
      return Response.json({ name: "femtocms", site: "local", version: "0.4.0" });
    }) as unknown as typeof fetch;
    return { fn, urls };
  };

  it("dev stops on a 0.3.x local database before applying migrations, and says how to rebuild", async () => {
    const saved = seeded();
    const cf = cfFor({ local: OLD_DB });
    const w = wranglerOk();
    const err = await runDev({ cwd: proj, cf: cf.run, wrangler: w.run, log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toMatch(/older femtocms/i);
    expect(err?.message).toContain("femtocms dev --reset");
    expect(err?.message).toContain("femtocms --local export --out");
    expect(err?.message).toContain("femtocms --local import");
    expect(err?.message).not.toContain("destroy"); // only the local database is outdated
    expect(cf.order()).toEqual(["read local", "read local"]); // no migration, no key registration
    expect(w.calls).toHaveLength(0);
    expect(readLocalState(dirOf())).toEqual(saved);
  });

  it("dev migrates a version-1 local database in place", async () => {
    seeded();
    const cf = cfFor({ local: { ...CURRENT_DB, version: "1" } });
    await runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: () => {} });
    expect(cf.has("d1 migrations apply")).toBe(true);
  });

  it("dev stops when the local schema version differs, or cannot be read", async () => {
    seeded();
    const other = cfFor({ local: { ...CURRENT_DB, version: "x" } });
    await expect(runDev({ cwd: proj, cf: other.run, wrangler: wranglerOk().run, log: () => {} })).rejects.toThrow(/dev --reset/);
    expect(other.has("d1 migrations")).toBe(false);
    const garbled: Runner = async () => ok("not json at all");
    await expect(runDev({ cwd: proj, cf: garbled, wrangler: wranglerOk().run, log: () => {} })).rejects.toThrow(/not json at all/);
  });

  it("--reset keeps port, production and key, clears transferredAt, deletes the state folder and starts as a normal dev", async () => {
    const saved = seeded({ production: "cafe", transferredAt: "2026-12-10T00:00:00.000Z" });
    const f = portFetch("none");
    const cf = cfFor({ local: OLD_DB }); // would fail the schema check if it were read: a reset database is new
    const w = wranglerOk();
    const out = await runDev({ cwd: proj, reset: true, fetch: f.fn, cf: cf.run, wrangler: w.run, log: () => {} });
    expect(f.urls).toEqual(["http://127.0.0.1:9100/"]);
    const after = readLocalState(dirOf())!;
    expect(after).toEqual({ version: 1, d1Id: after.d1Id, key: saved.key, port: 9100, production: "cafe" });
    expect(after.transferredAt).toBeUndefined();
    expect(after.d1Id).not.toBe(saved.d1Id);
    expect(existsSync(join(dirOf(), "state", "v3"))).toBe(false); // the old data is gone
    expect(out.key).toBe(saved.key);
    expect(cf.order()).toEqual(["d1 migrations apply", `d1 raw ${after.d1Id}`, `d1 raw ${after.d1Id}`]); // the new database is migrated, gets the key, and the key is checked
    expect(cf.find("d1 migrations")!.args[3]).toBe(after.d1Id);
    expect(JSON.parse(readFileSync(join(dirOf(), "wrangler.json"), "utf8")).d1_databases[0].database_id).toBe(after.d1Id);
    expect(w.calls).toHaveLength(1);
  });

  it("--reset with --port uses and saves the new port, and checks the saved port for a running server", async () => {
    seeded();
    const f = portFetch("none");
    await runDev({ cwd: proj, reset: true, port: 9200, fetch: f.fn, cf: cfFor().run, wrangler: wranglerOk().run, log: () => {} });
    expect(f.urls).toEqual(["http://127.0.0.1:9100/"]);
    expect(readLocalState(dirOf())!.port).toBe(9200);
  });

  it("--reset refuses while a femtocms server answers on the port, and changes nothing", async () => {
    const saved = seeded({ production: "cafe", transferredAt: "2026-12-10T00:00:00.000Z" });
    const cf = cfFor();
    const w = wranglerOk();
    await expect(runDev({ cwd: proj, reset: true, fetch: portFetch("femtocms").fn, cf: cf.run, wrangler: w.run, log: () => {} }))
      .rejects.toThrow("A local server is running for this folder (port 9100). Stop it first.");
    expect(readLocalState(dirOf())).toEqual(saved);
    expect(readFileSync(join(dirOf(), "state", "v3", "d1", "db.sqlite"), "utf8")).toBe("old data");
    expect(cf.calls).toHaveLength(0);
    expect(w.calls).toHaveLength(0);
  });

  it("--reset goes ahead when something else answers on the port (wrangler will say the port is taken)", async () => {
    seeded();
    await runDev({ cwd: proj, reset: true, fetch: portFetch("other").fn, cf: cfFor().run, wrangler: wranglerOk().run, log: () => {} });
    expect(existsSync(join(dirOf(), "state", "v3"))).toBe(false);
  });

  it("--reset issues a new key when the saved one is not in the 0.4.0 format", async () => {
    const saved = seeded({ key: "fcms_admin_" + "o".repeat(32) });
    const out = await runDev({ cwd: proj, reset: true, fetch: portFetch("none").fn, cf: cfFor().run, wrangler: wranglerOk().run, log: () => {} });
    expect(out.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(readLocalState(dirOf())!.key).toBe(out.key);
    expect(out.key).not.toBe(saved.key);
  });

  it("a saved key that is not in the 0.4.0 format (a 0.3.x local.json) gets a new key, without --reset, and bootstrap never sees the old one", async () => {
    const saved = seeded({ key: "fcms_admin_" + "o".repeat(32) });
    const cf = cfFor();
    const out = await runDev({ cwd: proj, cf: cf.run, wrangler: wranglerOk().run, log: () => {} });
    expect(out.key).toMatch(/^fcms_[0-9a-zA-Z]{32}$/);
    expect(out.key).not.toBe(saved.key);
    expect(readLocalState(dirOf())!.key).toBe(out.key);
    expect(readLocalState(dirOf())!.d1Id).toBe(saved.d1Id);
    expect(JSON.stringify(cf.calls)).not.toContain(saved.key);
  });

  it("--reset in a folder with no local site is a normal first dev", async () => {
    const f = portFetch("femtocms");
    const out = await runDev({ cwd: proj, reset: true, fetch: f.fn, cf: cfFor().run, wrangler: wranglerOk().run, log: () => {} });
    expect(f.urls).toHaveLength(0);
    expect(readLocalState(dirOf())!.key).toBe(out.key);
  });
});

describe("commands", () => {
  it("there is no init command and no message mentions femtocms init", () => {
    const names = buildProgram().commands.map((c) => c.name());
    expect(names).not.toContain("init");
    expect(names).toEqual(expect.arrayContaining(["upgrade", "destroy", "dev", "deploy"]));
    const srcDir = join(packageRoot(), "cli", "src");
    const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) expect(readFileSync(join(srcDir, f), "utf8"), f).not.toMatch(/femtocms init|runInit|InitOpts|sitesDir/);
  });

  it("registers upgrade / destroy / dev / deploy with their options", () => {
    const deploy = buildProgram().commands.find((c) => c.name() === "deploy")!;
    expect(deploy.options.map((o) => o.long)).toEqual(["--name", "--account"]);
    expect(deploy.options.find((o) => o.long === "--name")!.defaultValue).toBeUndefined(); // so local.json's production can win
    expect(buildProgram().commands.find((c) => c.name() === "dev")!.options.map((o) => o.long)).toEqual(["--port", "--reset"]);
    const upgrade = buildProgram().commands.find((c) => c.name() === "upgrade")!;
    expect(upgrade.options.map((o) => o.long)).toEqual([]);
    const destroy = buildProgram().commands.find((c) => c.name() === "destroy")!;
    expect(destroy.options.map((o) => o.long)).toEqual(["--confirm"]);
  });

  it("deploy and upgrade reject --domain and --cors-origins as unknown options", async () => {
    for (const command of ["deploy", "upgrade"]) {
      for (const option of ["--domain", "--cors-origins"]) {
        const program = buildProgram();
        for (const c of [program, ...program.commands]) c.exitOverride().configureOutput({ writeErr: () => {} });
        await expect(program.parseAsync(["node", "femtocms", command, option, "x"]), `${command} ${option}`)
          .rejects.toMatchObject({ code: "commander.unknownOption" });
      }
    }
  });
});

describe("deploy", () => {
  const PROD = "https://femtocms.me.workers.dev";
  const LOCAL = "http://127.0.0.1:8787";
  const LOCAL_KEY = "fcms_" + "l".repeat(32);
  const MEDIA_ID = "m_abcdefghijkl";
  const EXPORTED = {
    collections: [{ name: "news", fields: [{ name: "title", type: "text" }] }],
    entries: [{ id: "e_1", collection: "news", data: { title: "Hello" } }],
    media: [{ id: MEDIA_ID, filename: "a.png", mimeType: "image/png", url: `${LOCAL}/media/${MEDIA_ID}/a.png` }],
  };

  let proj: string;
  beforeEach(() => {
    proj = mkdtempSync(join(tmpdir(), "femtocms-deployproj-"));
  });
  afterEach(() => rmSync(proj, { recursive: true, force: true }));

  function seedLocal(extra: Partial<LocalState> = {}): string {
    const dir = ensureLocalDir(proj);
    writeLocalState(dir, { version: 1, d1Id: "11111111-2222-3333-4444-555555555555", key: LOCAL_KEY, port: 8787, ...extra });
    return dir;
  }

  /** Production and the local server behind one fetch. The local one answers only while `state.localUp`. */
  function sites(o: {
    prod?: { collections?: readonly unknown[]; media?: readonly unknown[]; trash?: readonly unknown[] }; localUp?: boolean; fail?: string;
    exported?: Record<string, unknown>;
  } = {}) {
    const state = { localUp: o.localUp ?? true };
    const calls: { method: string; url: string; auth: string | null; body?: unknown }[] = [];
    const fn = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      calls.push({ method, url: url.href, auth: new Headers(init?.headers).get("authorization"), body });
      const at = `${method} ${url.origin}${url.pathname}`;
      if (o.fail && at.startsWith(o.fail)) return Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 });
      if (url.origin === LOCAL) {
        if (!state.localUp) throw new TypeError("fetch failed");
        if (at === `GET ${LOCAL}/`) return Response.json({ name: "femtocms", site: "local" });
        if (at === `GET ${LOCAL}/api/export`) return Response.json(structuredClone(o.exported ?? EXPORTED));
        if (at === `GET ${LOCAL}/media/${MEDIA_ID}/a.png`) return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
      }
      if (url.origin === PROD) {
        const p = o.prod ?? {};
        if (at === `GET ${PROD}/api/me`) return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
        if (at === `GET ${PROD}/api/collections`) return Response.json({ items: p.collections ?? [] });
        if (at === `GET ${PROD}/api/media`) return Response.json({ items: p.media ?? [], total: (p.media ?? []).length, limit: 10, offset: 0 });
        if (at === `GET ${PROD}/api/trash`) return Response.json({ items: p.trash ?? [] });
        if (at === `PUT ${PROD}/api/media/${MEDIA_ID}`) return Response.json({ id: MEDIA_ID });
        if (at === `POST ${PROD}/api/import`) return Response.json({ collections: 1, entries: 1, media: 1 });
      }
      return Response.json({ error: { code: "not_found", message: `unexpected ${at}` } }, { status: 404 });
    }) as unknown as typeof fetch;
    const has = (at: string) => calls.some((c) => `${c.method} ${c.url}`.startsWith(at));
    return { fn, calls, state, has };
  }

  function starter(s: ReturnType<typeof sites>) {
    const log = { starts: [] as string[], stops: 0 };
    const startLocal = async (dir: string, st: LocalState) => {
      log.starts.push(`${dir} ${st.port}`);
      s.state.localUp = true;
      return { stop: async () => { log.stops++; s.state.localUp = false; } };
    };
    return { startLocal, log };
  }

  const base = (s: ReturnType<typeof sites>, st: ReturnType<typeof starter>, r = fakeRunner(happy())) => ({
    cwd: proj, cf: r.run, prompt: fakePrompt().prompt, fetch: s.fn, startLocal: st.startLocal,
  });

  it("with no .femtocms here, stops before touching Cloudflare", async () => {
    const r = fakeRunner(happy());
    const s = sites();
    await expect(runDeploy({ ...base(s, starter(s), r), log: () => {} }))
      .rejects.toThrow("No local site here. Run femtocms dev first, then femtocms deploy");
    expect(r.calls).toHaveLength(0);
  });

  it("reads the local schema before any Cloudflare call, and production's before applying migrations", async () => {
    seedLocal();
    const s = sites();
    const r = fakeRunner(happy(), { local: CURRENT_DB });
    await runDeploy({ ...base(s, starter(s), r), log: () => {} });
    const order = r.order();
    expect(order.slice(0, 3)).toEqual(["read local", "read local", "auth whoami"]);
    expect(order.indexOf("read remote")).toBeGreaterThan(order.indexOf("d1 create --name"));
    expect(order.indexOf("read remote")).toBeLessThan(order.indexOf("d1 migrations apply"));
    expect(r.calls.filter((c) => c.args.includes("--local") && c.args[1] === "raw").every((c) => c.cwd === join(proj, LOCAL_DIR))).toBe(true);
  });

  it("deploy with an outdated local database stops before any Cloudflare call", async () => {
    const dir = seedLocal();
    const before = readLocalState(dir);
    const s = sites();
    const r = fakeRunner(happy(), { local: OLD_DB });
    const err = await runDeploy({ ...base(s, starter(s), r), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("femtocms dev --reset");
    expect(err?.message).toContain("femtocms --local import");
    expect(r.order()).toEqual(["read local", "read local"]); // only the reads of the local database: no whoami, no D1, no R2
    expect(s.calls).toHaveLength(0);
    expect(readLocalState(dir)).toEqual(before);
    expect(loadConfig().profiles).toEqual({});
  });

  it("deploy stops on an outdated production database before applying migrations", async () => {
    const dir = seedLocal({ production: "cafe", transferredAt: "2026-12-10T00:00:00.000Z" });
    const before = readLocalState(dir);
    const s = sites();
    const existing = ok(JSON.stringify([{ uuid: "db-123", name: "femtocms-cafe" }]));
    const r = fakeRunner(happy({ "d1 list": existing }), { local: CURRENT_DB, remote: OLD_DB });
    const err = await runDeploy({ ...base(s, starter(s), r), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("femtocms --profile cafe export --out");
    expect(err?.message).toContain("femtocms --profile cafe destroy");
    expect(err?.message).toContain("femtocms deploy --name cafe");
    expect(err?.message).toContain(proj);
    expect(r.has("r2 buckets create")).toBe(false); // nothing is created before the stop
    expect(r.has("d1 migrations apply")).toBe(false);
    expect(r.has("deploy --prebuilt")).toBe(false);
    expect(r.has("d1 raw")).toBe(false);
    expect(s.calls).toHaveLength(0);
    expect(readLocalState(dir)).toEqual(before); // nothing written, the transfer mark included
    expect(loadConfig().profiles).toEqual({});
  });

  it("empty production and a running local server: exports from local, imports it into production, records the transfer", async () => {
    const dir = seedLocal();
    const s = sites();
    const st = starter(s);
    const out = await runDeploy({ ...base(s, st), log: () => {} });
    expect(out.transferred).toBe(true);
    expect(out.url).toBe(PROD);
    expect(out.mcpUrl).toBe(`${PROD}/mcp`);
    expect(st.log.starts).toHaveLength(0);

    const exp = s.calls.find((c) => c.url === `${LOCAL}/api/export`)!;
    expect(exp.auth).toBe(`Bearer ${LOCAL_KEY}`);
    const put = s.calls.find((c) => c.method === "PUT")!;
    expect(put.url).toContain(`${PROD}/api/media/${MEDIA_ID}`);
    expect(put.auth).toBe(`Bearer ${out.key}`);
    const imp = s.calls.find((c) => c.method === "POST" && c.url === `${PROD}/api/import`)!;
    expect(imp.auth).toBe(`Bearer ${out.key}`);
    expect(Object.keys(imp.body as object)).toEqual(["data"]); // no mode, no confirm
    expect((imp.body as { data: { collections: unknown[] } }).data.collections).toEqual(EXPORTED.collections);

    const local = readLocalState(dir)!;
    expect(local.production).toBe("femtocms");
    expect(Date.parse(local.transferredAt!)).not.toBeNaN();
    expect(local.key).toBe(LOCAL_KEY);
  });

  it("the transfer drops the local owner key (the one dev prints) from what production imports; other keys carry over", async () => {
    seedLocal();
    const localOwner = { id: "k_aaaaaaaaaaaa", userId: "u_owner", hash: await hashKey(LOCAL_KEY), prefix: LOCAL_KEY.slice(0, 16), createdAt: "t", revokedAt: null };
    const ownerOther = { id: "k_bbbbbbbbbbbb", userId: "u_owner", hash: await hashKey("fcms_" + "o".repeat(32)), prefix: "fcms_ooooooooooo", createdAt: "t", revokedAt: null };
    const teammate = { id: "k_cccccccccccc", userId: "u_hana00000000", hash: await hashKey("fcms_" + "h".repeat(32)), prefix: "fcms_hhhhhhhhhhh", createdAt: "t", revokedAt: null };
    const users = [{ id: "u_owner", name: "owner", role: "admin", createdAt: "t", removedAt: null }, { id: "u_hana00000000", name: "hana", role: "contributor", createdAt: "t", removedAt: null }];
    const s = sites({ exported: { ...EXPORTED, users, keys: [localOwner, ownerOther, teammate] } });
    const out = await runDeploy({ ...base(s, starter(s)), log: () => {} });
    expect(out.transferred).toBe(true);
    const imp = s.calls.find((c) => c.method === "POST" && c.url === `${PROD}/api/import`)!;
    const data = (imp.body as { data: { users: unknown[]; keys: { id: string }[] } }).data;
    expect(data.keys.map((k) => k.id)).toEqual([ownerOther.id, teammate.id]);
    expect(JSON.stringify(imp.body)).not.toContain(localOwner.hash);
    expect(data.users).toEqual(users);
  });

  it("deploy with an outdated local database and a linked production says to follow only the production procedure if it is outdated too", async () => {
    seedLocal({ production: "cafe" });
    const s = sites();
    const r = fakeRunner(happy(), { local: OLD_DB });
    const err = await runDeploy({ ...base(s, starter(s), r), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toMatch(/If production "cafe" was also made by the older femtocms, skip these steps and follow only the production procedure/);
    expect(err?.message).toContain("femtocms --profile cafe upgrade");
    expect(err?.message).toContain(`femtocms --local export --out ${proj}/.femtocms/local-export`);
    expect(r.order()).toEqual(["read local", "read local"]);
  });

  it("when the local server is not answering, prepares it, starts it for the transfer and stops it afterwards", async () => {
    const dir = seedLocal();
    const s = sites({ localUp: false });
    const st = starter(s);
    const r = fakeRunner(happy());
    const out = await runDeploy({ ...base(s, st, r), log: () => {} });
    expect(out.transferred).toBe(true);
    expect(st.log.starts).toEqual([`${dir} 8787`]);
    expect(st.log.stops).toBe(1);
    expect(r.calls.some((c) => c.args.slice(0, 3).join(" ") === "d1 migrations apply" && c.args.includes("--local"))).toBe(true);
    expect(s.has(`POST ${PROD}/api/import`)).toBe(true);
  });

  for (const [what, prod] of [
    ["a collection", { collections: [{ name: "news" }] }],
    ["media", { media: [{ id: "m_000000000000" }] }],
    ["something in the trash", { trash: [{ type: "entry", id: "e_1" }] }],
  ] as const) {
    it(`production with ${what} is never overwritten, even without a transfer mark, and the log says to destroy and deploy again`, async () => {
      const dir = seedLocal();
      const s = sites({ prod });
      const logs: string[] = [];
      const out = await runDeploy({ ...base(s, starter(s)), log: (l) => logs.push(l) });
      expect(out.transferred).toBe(false);
      expect(s.has(`GET ${LOCAL}/api/export`)).toBe(false);
      expect(s.has(`POST ${PROD}/api/import`)).toBe(false);
      expect(s.calls.some((c) => c.method === "PUT")).toBe(false);
      const text = logs.join("\n");
      expect(text).toContain("run femtocms destroy, then femtocms deploy again");
      expect(text).not.toMatch(/--replace|merge/);
      const local = readLocalState(dir)!;
      expect(local.production).toBe("femtocms");
      expect(local.transferredAt).toBeUndefined();
    });
  }

  it("with transferredAt already set for a saved production, skips the emptiness check and the transfer, and says to destroy and deploy again", async () => {
    seedProfile();
    seedLocal({ production: "femtocms", transferredAt: "2026-12-01T00:00:00.000Z" });
    const s = sites();
    const st = starter(s);
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, st), log: (l) => logs.push(l) });
    expect(out.transferred).toBe(false);
    expect(s.has(`GET ${PROD}/api/collections`)).toBe(false);
    expect(s.has(`GET ${PROD}/api/trash`)).toBe(false);
    expect(s.has(`GET ${LOCAL}`)).toBe(false);
    expect(st.log.starts).toHaveLength(0);
    const line = logs.find((l) => l.includes("already moved"))!;
    expect(line).toContain("2026-12-01T00:00:00.000Z");
    expect(line).toContain("run femtocms destroy, then femtocms deploy again");
    expect(line).not.toMatch(/--replace|--confirm/);
    expect(readLocalState(join(proj, LOCAL_DIR))!.transferredAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("a transfer mark for a production whose profile was not saved before (destroyed elsewhere) is ignored: the empty new production gets the content", async () => {
    const dir = seedLocal({ production: "femtocms", transferredAt: "2026-12-01T00:00:00.000Z" });
    const s = sites();
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, starter(s)), log: (l) => logs.push(l) });
    expect(out.transferred).toBe(true);
    expect(s.has(`POST ${PROD}/api/import`)).toBe(true);
    expect(logs.join("\n")).not.toContain("already moved");
    expect(readLocalState(dir)!.transferredAt).not.toBe("2026-12-01T00:00:00.000Z");
  });

  it("deploy, then destroy from this folder, then deploy again: the mark is cleared and the content moves into the new empty production", async () => {
    const dir = seedLocal();
    const s1 = sites();
    expect((await runDeploy({ ...base(s1, starter(s1)), log: () => {} })).transferred).toBe(true);

    const d = fakeRunner({ "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
    expect(await runDestroy({ profile: "femtocms", confirm: "femtocms", cwd: join(proj, "sub"), cf: d.run, prompt: fakePrompt().prompt, log: () => {}, fetch: fakeFetch().fn })).toBe(true);
    const cleared = readLocalState(dir)!;
    expect(cleared.production).toBeUndefined();
    expect(cleared.transferredAt).toBeUndefined();
    expect(cleared.key).toBe(LOCAL_KEY);

    const s2 = sites();
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s2, starter(s2)), log: (l) => logs.push(l) });
    expect(out.transferred).toBe(true);
    expect(s2.has(`POST ${PROD}/api/import`)).toBe(true);
    expect(logs.join("\n")).not.toContain("already moved");
  });

  it("destroying another production leaves this folder's link alone", async () => {
    const dir = seedLocal({ production: "shop", transferredAt: "2026-12-01T00:00:00.000Z" });
    seedProfile();
    const d = fakeRunner({ "workers delete": ok(), "d1 delete": ok(), "r2 buckets delete": ok() });
    await runDestroy({ profile: "femtocms", confirm: "femtocms", cwd: proj, cf: d.run, prompt: fakePrompt().prompt, log: () => {}, fetch: fakeFetch().fn });
    expect(readLocalState(dir)).toMatchObject({ production: "shop", transferredAt: "2026-12-01T00:00:00.000Z" });
  });

  it("leaves config.current alone and saves the production profile", async () => {
    saveConfig({ current: "other", profiles: { other: { url: "https://other.test", key: KEY } } });
    seedLocal();
    const s = sites();
    const out = await runDeploy({ ...base(s, starter(s)), log: () => {} });
    const cfg = loadConfig();
    expect(cfg.current).toBe("other");
    expect(cfg.profiles.femtocms).toEqual({ url: PROD, key: out.key, site: SITE });
  });

  it("names production by --name, else the production recorded in local.json, else femtocms", async () => {
    seedLocal({ production: "shop" });
    const shopReplies = happy({
      "d1 create --name femtocms-shop": ok(JSON.stringify({ uuid: "db-shop" })),
      "r2 buckets create --name femtocms-shop": ok("{}"),
    });
    const r1 = fakeRunner(shopReplies);
    const s = sites();
    await runDeploy({ ...base(s, starter(s), r1), log: () => {} });
    expect(r1.find("d1 create")!.args).toEqual(["d1", "create", "--name", "femtocms-shop"]);

    await expect(runDeploy({ ...base(s, starter(s)), name: "Bad Name", log: () => {} })).rejects.toThrow(/Bad Name/);
  });

  it("a failed deploy transfer says to destroy and deploy again; a second deploy then sees content and moves nothing", async () => {
    const dir = seedLocal();
    const s = sites({ localUp: false, fail: `POST ${PROD}/api/import` });
    const st = starter(s);
    const err = await runDeploy({ ...base(s, st), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(s.has(`PUT ${PROD}/api/media/${MEDIA_ID}`)).toBe(true);
    expect(err?.message).toMatch(/created/);
    expect(err?.message).toContain("part way");
    expect(err?.message).toContain("femtocms deploy will not move it again");
    expect(err?.message).toContain("To start over, run femtocms destroy, then femtocms deploy again");
    expect(err?.message).not.toMatch(/by hand|--replace|merge/);
    expect(st.log.stops).toBe(1);
    const local = readLocalState(dir)!;
    expect(local.production).toBe("femtocms");
    expect(local.transferredAt).toBeUndefined();
    expect(loadConfig().profiles.femtocms).toBeDefined();

    // An answer that was lost on the way back may hide an import that went through: production then lists its content.
    const again = sites({ prod: { media: [{ id: MEDIA_ID }] } });
    const logs: string[] = [];
    const out = await runDeploy({ ...base(again, starter(again)), log: (l) => logs.push(l) });
    expect(out.transferred).toBe(false);
    expect(logs.join("\n")).toContain("already has content");
    expect(again.has(`GET ${LOCAL}/api/export`)).toBe(false);
    expect(again.has(`POST ${PROD}/api/import`)).toBe(false);
  });

  it("when the export fails before anything reaches production, says to run femtocms deploy again", async () => {
    const dir = seedLocal();
    const s = sites({ fail: `GET ${LOCAL}/api/export` });
    const st = starter(s);
    const err = await runDeploy({ ...base(s, st), log: () => {} }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("was not moved");
    expect(err?.message).toContain("run femtocms deploy again");
    expect(err?.message).toContain("with femtocms dev running in another terminal, run femtocms export --local --out <folder>, then femtocms import <folder>");
    expect(s.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
  });

  it("the result (printed as-is by --json) says that --local reaches the local site, and has no thisFolderUses", async () => {
    seedLocal();
    const s = sites();
    const out = await runDeploy({ ...base(s, starter(s)), log: () => {}, showSummary: false });
    const json = JSON.parse(JSON.stringify(out));
    expect(json).toMatchObject({
      name: "femtocms", url: PROD, mcpUrl: `${PROD}/mcp`, transferred: true, localUrlFiles: [], localUrlScanStoppedEarly: false,
      localUrl: LOCAL,
    });
    expect(json).not.toHaveProperty("thisFolderUses");
    expect(json.localHint).toContain("--local");
    expect(json.localHint).toContain(LOCAL);
  });

  it("when checking whether production is empty fails, moves nothing and throws", async () => {
    const dir = seedLocal();
    const s = sites({ fail: `GET ${PROD}/api/trash` });
    await expect(runDeploy({ ...base(s, starter(s)), log: () => {} })).rejects.toThrow(/not moved/);
    expect(s.has(`GET ${LOCAL}/api/export`)).toBe(false);
    expect(readLocalState(dir)!.transferredAt).toBeUndefined();
    expect(readLocalState(dir)!.production).toBe("femtocms");
  });

  it("findLocalUrlFiles finds files that point at the local server, but not inside node_modules or .femtocms", () => {
    writeFileSync(join(proj, "index.html"), '<script src="http://127.0.0.1:8787/embed.js" defer></script>');
    writeFileSync(join(proj, "other.html"), '<script src="http://127.0.0.1:87870/embed.js"></script>');
    writeFileSync(join(proj, "image.png"), "http://127.0.0.1:8787/");
    mkdirSync(join(proj, "src"));
    writeFileSync(join(proj, "src", "api.ts"), 'const base = "http://localhost:8787";');
    mkdirSync(join(proj, "node_modules", "x"), { recursive: true });
    writeFileSync(join(proj, "node_modules", "x", "index.html"), "http://127.0.0.1:8787/embed.js");
    mkdirSync(join(proj, LOCAL_DIR));
    writeFileSync(join(proj, LOCAL_DIR, "notes.md"), "http://127.0.0.1:8787/embed.js");
    writeFileSync(join(proj, "big.js"), "http://127.0.0.1:8787/" + "x".repeat(1024 * 1024 + 1));
    expect(findLocalUrlFiles(proj, 8787)).toEqual({ files: ["index.html", join("src", "api.ts")], stoppedEarly: false });
  });

  it("findLocalUrlFiles stops early past its depth or entry limit, and says so", () => {
    mkdirSync(join(proj, "a", "b"), { recursive: true });
    writeFileSync(join(proj, "top.html"), "http://127.0.0.1:8787/");
    writeFileSync(join(proj, "a", "b", "deep.html"), "http://127.0.0.1:8787/");
    expect(findLocalUrlFiles(proj, 8787, { maxDepth: 2, maxEntries: 100 })).toEqual({ files: [join("a", "b", "deep.html"), "top.html"], stoppedEarly: false });
    expect(findLocalUrlFiles(proj, 8787, { maxDepth: 1, maxEntries: 100 })).toEqual({ files: ["top.html"], stoppedEarly: true });
    for (let i = 0; i < 5; i++) writeFileSync(join(proj, `f${i}.txt`), "x");
    const capped = findLocalUrlFiles(proj, 8787, { maxDepth: 8, maxEntries: 3 });
    expect(capped.stoppedEarly).toBe(true);
  });

  it("the summary says when the search for local URLs stopped early", () => {
    const out = {
      name: "femtocms", url: PROD, key: KEY, mcpUrl: `${PROD}/mcp`, keyIsNew: false, transferred: false,
      localUrl: LOCAL, localHint: "", localUrlFiles: ["index.html"],
    };
    expect(deploySummaryLines({ ...out, localUrlScanStoppedEarly: false }).join("\n")).not.toContain("stopped early");
    expect(deploySummaryLines({ ...out, localUrlScanStoppedEarly: true }).join("\n")).toMatch(/stopped early[^\n]*may still point at the local server/);
    const none = deploySummaryLines({ ...out, localUrlFiles: [], localUrlScanStoppedEarly: true }).join("\n");
    expect(none).not.toContain("No file in this project");
    expect(none).toContain("stopped early");
  });

  it("the summary lists the files to update, the production URL, the new claude mcp add line, and which site this folder now uses", async () => {
    seedLocal();
    writeFileSync(join(proj, "index.html"), '<script src="http://127.0.0.1:8787/embed.js" defer></script>');
    const original = readFileSync(join(proj, "index.html"), "utf8");
    const s = sites();
    const logs: string[] = [];
    const out = await runDeploy({ ...base(s, starter(s)), log: (l) => logs.push(l) });
    expect(out.localUrlFiles).toEqual(["index.html"]);
    const text = logs.join("\n");
    expect(text).toContain(`API URL:   ${PROD}`);
    expect(text).toContain("  index.html");
    expect(text).toContain(PROD);
    expect(text).toContain(`claude mcp add --transport http femtocms ${PROD}/mcp --header "Authorization: Bearer ${out.key}"`);
    expect(text).toContain(`claude.ai / ChatGPT: add ${PROD}/mcp as a custom connector and paste your key when asked.`);
    expect(text).toMatch(/this folder.*production site "femtocms"/i);
    expect(text).toContain("--local");
    expect(readFileSync(join(proj, "index.html"), "utf8")).toBe(original); // never rewritten
  });

  it("showSummary: false keeps the summary out of the log", async () => {
    seedLocal();
    const s = sites();
    const logs: string[] = [];
    await runDeploy({ ...base(s, starter(s)), log: (l) => logs.push(l), showSummary: false });
    expect(logs.join("\n")).not.toContain("Admin key:");
  });
});
