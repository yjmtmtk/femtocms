import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FemtoClient } from "../src/client";
import { importCmd } from "../src/commands/transfer";
import { runWebhookCommand } from "../src/commands/webhook";
import { buildProgram } from "../src/index";
import { STREAM_UPLOAD_MAX, uploadFile } from "../src/media-upload";
import { setExit } from "../src/output";

const WHY = "価格を修正 100% (typo)";
const ENCODED = encodeURIComponent(WHY);

interface Call { method: string; path: string; message: string | null }

/** A fake server that answers every request with `{ items: [] ... }` (enough for the commands below) and records the header. */
function fake() {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body;
    if (body && typeof body === "object" && Symbol.asyncIterator in body) for await (const _ of body as AsyncIterable<Uint8Array>) void _;
    calls.push({ method, path: url.pathname, message: new Headers(init?.headers).get("femtocms-message") });
    if (method === "GET" && /^\/api\/collections\/[^/]+$/.test(url.pathname)) return Response.json({ name: "news", kind: "list", fields: [{ name: "title", type: "text" }] });
    if (method === "POST" && url.pathname === "/api/media/uploads") return Response.json({ uploadId: "s_1", partSize: 33554432, partCount: 3 });
    return Response.json({ id: "x", name: "x", items: [], user: { id: "u", name: "x", role: "editor" }, key: "fcms_x", info: { id: "k_1", user: { id: "u", name: "x" } }, deleted: [], trashed: [], version: 2, collections: 0, entries: 0, media: 0 });
  }) as typeof fetch;
  return { calls, fetchImpl, client: (message?: string) => new FemtoClient({ url: "https://cms.test", key: "fcms_x" }, fetchImpl, { message }) };
}

describe("FemtoClient message", () => {
  it("sends the percent-encoded Femtocms-Message on POST, PUT, PATCH and DELETE, and never on GET", async () => {
    const f = fake();
    const c = f.client(WHY);
    for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE"]) await c.request(m, "/api/x");
    expect(f.calls.map((x) => [x.method, x.message])).toEqual([["GET", null], ["POST", ENCODED], ["PUT", ENCODED], ["PATCH", ENCODED], ["DELETE", ENCODED]]);
    expect(ENCODED).not.toMatch(/[^\x20-\x7e]/);
  });

  it("sends nothing without a message, and nothing when a request opts out with message: false", async () => {
    const f = fake();
    await f.client().request("POST", "/api/x");
    await f.client(WHY).request("POST", "/api/y", { message: false });
    expect(f.calls.map((x) => x.message)).toEqual([null, null]);
  });

  it("sends the message as typed: an empty one is the server's to refuse", async () => {
    const f = fake();
    await f.client("").request("POST", "/api/x");
    expect(f.calls[0]!.message).toBe("");
  });
});

function commandList(file: (name: string, text: string) => string): [string, string[]][] {
    const def = file("def.json", '{"name":"news","fields":[]}');
    const items = file("items.json", '[{"slug":"a","create":true,"data":{"title":"A"}}]');
    const png = file("a.png", "PNG");
    return [
      ["collections create", ["collections", "create", "--file", def]],
      ["collections update", ["collections", "update", "news", "--file", def]],
      ["collections delete", ["collections", "delete", "news"]],
      ["entries create", ["entries", "create", "news", "--data", '{"title":"A"}']],
      ["entries update", ["entries", "update", "news", "e_1", "--data", '{"title":"A"}']],
      ["entries delete", ["entries", "delete", "news", "e_1"]],
      ["entries publish", ["entries", "publish", "news", "e_1"]],
      ["entries unpublish", ["entries", "unpublish", "news", "e_1"]],
      ["entries request-review", ["entries", "request-review", "news", "e_1"]],
      ["entries restore-revision", ["entries", "restore-revision", "news", "e_1", "r_1"]],
      ["entries batch", ["entries", "batch", "news", "--file", items]],
      ["media upload (file)", ["media", "upload", png]],
      ["media upload (url)", ["media", "upload", "--url", "https://x.test/a.png"]],
      ["media replace", ["media", "replace", "m_1", png]],
      ["media restore", ["media", "restore", "m_1", "--version", "1"]],
      ["media update", ["media", "update", "m_1", "--alt", "x"]],
      ["media copy", ["media", "copy", "m_1", "--public"]],
      ["media delete", ["media", "delete", "m_1"]],
      ["media prune", ["media", "prune", "--apply"]],
      ["trash restore", ["trash", "restore", "e_1"]],
      ["trash empty", ["trash", "empty"]],
      ["users add", ["users", "add", "ken", "--role", "editor"]],
      ["users set-role", ["users", "set-role", "ken", "editor"]],
      ["users set-collections", ["users", "set-collections", "ken", "news"]],
      ["users rename", ["users", "rename", "ken", "kenji"]],
      ["users remove", ["users", "remove", "ken"]],
      ["keys create", ["keys", "create", "ken"]],
      ["keys revoke", ["keys", "revoke", "k_1"]],
    ];
}

describe("-m on the commands", () => {
  let out: string[];
  let dir: string;
  beforeEach(() => {
    out = [];
    dir = mkdtempSync(join(tmpdir(), "femtocms-msg-"));
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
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
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (...args: string[]) => buildProgram().parseAsync(["node", "femtocms", ...args]);
  const file = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));


  it.each(commandList(() => "f").map(([name]) => name))("%s sends the message on every write and none on a read", async (name) => {
    const args = commandList(file).find(([n]) => n === name)![1];
    const f = fake();
    vi.stubGlobal("fetch", f.fetchImpl);
    await run(...args, "-m", WHY);
    const writes = f.calls.filter((c) => c.method !== "GET");
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w.message, `${w.method} ${w.path}`).toBe(ENCODED);
    for (const r of f.calls.filter((c) => c.method === "GET")) expect(r.message).toBeNull();

    const bare = fake();
    vi.stubGlobal("fetch", bare.fetchImpl);
    await run(...args);
    expect(bare.calls.every((c) => c.message === null)).toBe(true);
  });

  it("--message is the long form", async () => {
    const f = fake();
    vi.stubGlobal("fetch", f.fetchImpl);
    await run("entries", "delete", "news", "e_1", "--message", "cleanup");
    expect(f.calls.at(-1)).toMatchObject({ method: "DELETE", message: "cleanup" });
  });

  it("is documented on write commands with the spec's help text", () => {
    const entriesDelete = buildProgram().commands.find((c) => c.name() === "entries")!.commands.find((c) => c.name() === "delete")!;
    const opt = entriesDelete.options.find((o) => o.long === "--message")!;
    expect(opt.short).toBe("-m");
    expect(opt.description).toBe("Why you make this change, in one line (up to 500 characters); shown in femtocms activity and entries revisions");
  });

  it("Commander refuses -m on read commands, export included", () => {
    for (const args of [["entries", "list", "news", "-m", "x"], ["media", "list", "-m", "x"], ["trash", "list", "-m", "x"], ["activity", "-m", "x"], ["media", "url", "m_1", "-m", "x"], ["preview", "news", "e_1", "-m", "x"], ["keys", "list", "-m", "x"], ["export", "-m", "x"]]) {
      const program = buildProgram();
      const err: string[] = [];
      for (const c of [program, ...program.commands, ...program.commands.flatMap((c) => c.commands)]) c.exitOverride().configureOutput({ writeErr: (t) => err.push(t) });
      expect(() => program.parse(["node", "femtocms", ...args]), args.join(" ")).toThrow();
      expect(err.join("")).toContain("unknown option '-m'");
    }
  });

  it("a large upload sends the message on complete only, never on the session start or the parts", async () => {
    const big = join(dir, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, STREAM_UPLOAD_MAX + 1);
    const f = fake();
    await uploadFile(f.client(WHY), big, { retryDelayMs: 0 });
    expect(f.calls.map((c) => `${c.method} ${c.path} ${c.message === null ? "-" : "msg"}`)).toEqual([
      "POST /api/media/uploads -", "PUT /api/media/uploads/s_1/parts/1 -", "PUT /api/media/uploads/s_1/parts/2 -", "PUT /api/media/uploads/s_1/parts/3 -",
      "POST /api/media/uploads/s_1/complete msg",
    ]);
    expect(f.calls.at(-1)!.message).toBe(ENCODED);
  });

  it("import sends the message with POST /api/import only: not with the file PUTs, nor a session's start, parts and complete", async () => {
    const d = join(dir, "export");
    mkdirSync(join(d, "media"), { recursive: true });
    writeFileSync(join(d, "data.json"), JSON.stringify({ media: [{ id: "m_000000000001", filename: "a.png" }, { id: "m_000000000002", filename: "clip.mp4", mimeType: "video/mp4" }] }));
    writeFileSync(join(d, "media", "m_000000000001-a.png"), "PNG");
    writeFileSync(join(d, "media", "m_000000000002-clip.mp4"), "");
    truncateSync(join(d, "media", "m_000000000002-clip.mp4"), STREAM_UPLOAD_MAX + 1);
    const f = fake();
    await importCmd(f.client(WHY), d);
    const paths = f.calls.map((c) => `${c.method} ${c.path}`);
    expect(paths).toContain("PUT /api/media/m_000000000001");
    expect(paths).toContain("POST /api/media/uploads");
    expect(paths.at(-1)).toBe("POST /api/import");
    for (const c of f.calls.slice(0, -1)) expect(c.message, `${c.method} ${c.path}`).toBeNull();
    expect(f.calls.at(-1)!.message).toBe(ENCODED);
  });

  it("import -m reaches the command", async () => {
    const d = join(dir, "export2");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "data.json"), "{}");
    const f = fake();
    vi.stubGlobal("fetch", f.fetchImpl);
    await run("import", d, "-m", WHY);
    expect(f.calls.map((c) => c.message)).toEqual([ENCODED]);
  });
});

describe("webhook -m", () => {
  const target = { name: "cafe", profile: { url: "https://cms.test", key: "fcms_x", site: { workerName: "cafe", d1Id: "db-1", bucket: "femtocms-cafe", accountId: "acc1" } } };
  const state = { url: null, lastSentAt: null, lastAttemptAt: null, lastStatus: null, lastError: null };

  it("refuses a message with neither a URL nor --clear, before any request", async () => {
    const f = fake();
    await expect(runWebhookCommand({ target, message: "why", cf: async () => { throw new Error("no cf"); }, client: f.client(), log: () => {} })).rejects.toThrow(
      "--message is for a change: pass a URL to set the webhook, or --clear",
    );
    expect(f.calls).toHaveLength(0);
  });

  it("--clear sends the message on the DELETE", async () => {
    const calls: Call[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, message: new Headers(init?.headers).get("femtocms-message") });
      return Response.json(state);
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);
    try {
      // no site details: the clear stops after the request, so no cf is needed
      await runWebhookCommand({ target: { name: "cafe", profile: { url: "https://cms.test", key: "fcms_x" } }, clear: true, message: WHY, cf: async () => { throw new Error("no cf"); }, log: () => {} });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toEqual([{ method: "DELETE", path: "/api/webhook", message: ENCODED }]);
  });

  it("setting sends the message on the PUT; the rollback DELETE after a failed cron registration sends none", async () => {
    const f = fake();
    const cf = async () => (async () => ({ code: 1, stdout: "", stderr: "You have exceeded the limit of 5 cron triggers." }));
    await expect(runWebhookCommand({ target, url: "https://hooks.example.com/x", message: WHY, cf, client: f.client(WHY), log: () => {} })).rejects.toThrow(
      "the webhook was removed again",
    );
    expect(f.calls).toEqual([{ method: "PUT", path: "/api/webhook", message: ENCODED }, { method: "DELETE", path: "/api/webhook", message: null }]);
  });
});
