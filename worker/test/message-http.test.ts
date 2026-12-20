import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapSql } from "../src/core/key-format";
import { fixtures } from "./fixtures/images";
import { userKey } from "./fixtures/users";
import { pinClock } from "./fixtures/clock";

afterEach(() => vi.useRealTimers());

const K = "fcms_" + "a".repeat(32);
const HEADER = "Femtocms-Message";
const BASE = "https://cms.test";

const send = (method: string, path: string, opts: { key?: string | null; body?: unknown; message?: string } = {}): Promise<Response> =>
  SELF.fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(opts.key === null ? {} : { Authorization: `Bearer ${opts.key ?? K}` }),
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.message !== undefined ? { [HEADER]: opts.message } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const err = async (res: Response): Promise<any> => ({ status: res.status, ...((await res.json()) as any).error });
const stored = async (): Promise<(string | null)[]> =>
  (await env.DB.prepare("SELECT message FROM activity ORDER BY id").all<{ message: string | null }>()).results.map((r) => r.message);
const rowCount = async (table: string): Promise<number> => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

const NO_RECORD = "This request records nothing, so it takes no message";
const ENCODING = {
  message: "Femtocms-Message is not percent-encoded UTF-8",
  hint: "Encode the text with encodeURIComponent (a literal % is %25), for example Femtocms-Message: %E4%BE%A1%E6%A0%BC%E3%82%92%E4%BF%AE%E6%AD%A3",
};

beforeEach(async () => {
  await env.DB.exec(await bootstrapSql(K, "2026-12-20T00:00:00.000Z"));
  expect((await send("POST", "/api/collections", { body: { name: "news", public: true, fields: [{ name: "title", type: "text" }] } })).status).toBe(201);
  await env.DB.prepare("DELETE FROM activity").run();
});

describe("Femtocms-Message on writes", () => {
  it("stores plain ASCII as it is, trimmed", async () => {
    expect((await send("POST", "/api/news", { body: { data: { title: "a" } }, message: "fix typo" })).status).toBe(201);
    expect((await send("POST", "/api/news", { body: { data: { title: "b" } }, message: "  spaced  " })).status).toBe(201);
    expect(await stored()).toEqual(["fix typo", "spaced"]);
  });

  it("decodes percent-encoded UTF-8 and stores the Japanese text", async () => {
    const text = "価格を修正 100% 確認";
    expect((await send("POST", "/api/news", { body: { data: { title: "a" } }, message: encodeURIComponent(text) })).status).toBe(201);
    expect(await stored()).toEqual([text]);
  });

  it("a write without the header stores null", async () => {
    expect((await send("POST", "/api/news", { body: { data: { title: "a" } } })).status).toBe(201);
    expect(await stored()).toEqual([null]);
  });

  it("refuses raw non-ASCII, a bad percent sequence and invalid UTF-8, writing nothing", async () => {
    for (const message of ["é", "%E4%BE", "%ZZ", "100%", "%FF%FE"]) {
      expect(await err(await send("POST", "/api/news", { body: { data: { title: "x" } }, message })), message).toMatchObject({ status: 400, code: "bad_request", ...ENCODING });
    }
    expect(await rowCount("entries")).toBe(0);
  });

  it("refuses an empty, blank, too long or multi-line message with the core's texts", async () => {
    const run = async (message: string) => err(await send("POST", "/api/news", { body: { data: { title: "x" } }, message }));
    expect(await run("")).toMatchObject({ status: 400, code: "bad_request", message: "message is empty" });
    expect(await run("%20%20")).toMatchObject({ status: 400, message: "message is empty" });
    expect(await run("a".repeat(501))).toMatchObject({ status: 400, message: "message is too long (501 characters; at most 500)" });
    expect(await run(encodeURIComponent("あ".repeat(501)))).toMatchObject({ status: 400, message: "message is too long (501 characters; at most 500)" });
    expect(await run("a%0Ab")).toMatchObject({ status: 400, message: "message must be one line without control characters" });
    expect(await rowCount("entries")).toBe(0);
  });

  it("accepts exactly 500 characters", async () => {
    expect((await send("POST", "/api/news", { body: { data: { title: "a" } }, message: encodeURIComponent("あ".repeat(500)) })).status).toBe(201);
    expect((await stored())[0]).toBe("あ".repeat(500));
  });

  it("a visitor (no key) gets the same checks; a good message is then refused as before", async () => {
    expect(await err(await send("POST", "/api/news", { key: null, body: { data: { title: "x" } }, message: "é" }))).toMatchObject({ status: 400, ...ENCODING });
    expect(await err(await send("POST", "/api/news", { key: null, body: { data: { title: "x" } }, message: "fine" }))).toMatchObject({ status: 401 });
  });

  it("an unknown key is unauthorized, whatever the header says", async () => {
    expect((await send("POST", "/api/news", { key: "fcms_" + "9".repeat(32), body: { data: { title: "x" } }, message: "é" })).status).toBe(401);
  });
});

describe("Femtocms-Message refused", () => {
  it("on GET and HEAD, an empty value included", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const message of ["why", ""]) {
        const res = await send(method, "/api/news", { message });
        expect(res.status, `${method} ${JSON.stringify(message)}`).toBe(400);
        if (method === "GET") {
          expect(await res.json()).toEqual({ error: {
            code: "bad_request", message: "Femtocms-Message is for writes; this request changes nothing",
            hint: "Send it with a request that changes something (POST, PUT, PATCH or DELETE).",
          } });
        }
      }
    }
  });

  it("over MCP, with the hint to pass message as the tool's argument (checked first, any method)", async () => {
    const expected = { status: 400, code: "bad_request", message: "Femtocms-Message is not read over MCP", hint: "Pass message as the write tool's argument." };
    expect(await err(await send("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, message: "why" }))).toMatchObject(expected);
    expect(await err(await send("GET", "/mcp", { message: "é" }))).toMatchObject(expected);
  });

  it("on writes that record nothing, each with its own hint, before the encoding check", async () => {
    const entry = (await (await send("POST", "/api/news", { body: { data: { title: "a" } } })).json()) as { id: string };
    const cases: [string, string, string][] = [
      ["POST", "/api/render", "A rendered page changes nothing; leave the message out."],
      ["POST", `/api/news/${entry.id}/preview`, "A preview link changes nothing; leave the message out."],
      ["POST", "/api/media/m_0123456789ab/url", "A media link changes nothing; leave the message out."],
      ["POST", "/api/media/uploads", "Send the message with POST /api/media/uploads/<id>/complete, the request that stores the file."],
      ["PUT", "/api/media/uploads/s_000000000000/parts/1", "Send the message with POST /api/media/uploads/<id>/complete, the request that stores the file."],
      ["DELETE", "/api/media/uploads/s_000000000000", "An aborted upload records nothing; leave the message out."],
      ["PUT", "/api/media/m_0123456789ab", "Import's file uploads record nothing of their own; send the message with POST /api/import."],
    ];
    for (const [method, path, hint] of cases) {
      for (const message of ["why", "é"]) {
        expect(await err(await send(method, path, { message })), `${method} ${path} ${message}`).toMatchObject({ status: 400, code: "bad_request", message: NO_RECORD, hint });
      }
    }
  });

  it("the no-record routes do not catch their neighbours: the session's complete and an entry's PATCH still take a message", async () => {
    const started = await send("POST", "/api/media/uploads", { body: { filename: "dot.png", size: fixtures.png.length } });
    expect(started.status).toBe(201);
    const { uploadId } = (await started.json()) as { uploadId: string };
    expect((await SELF.fetch(`${BASE}/api/media/uploads/${uploadId}/parts/1`, { method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: fixtures.png })).status).toBe(200);
    expect((await send("POST", `/api/media/uploads/${uploadId}/complete`, { message: "photo for the news" })).status).toBe(200);
    expect((await env.DB.prepare("SELECT action, message FROM activity ORDER BY id").all()).results).toEqual([{ action: "media.upload", message: "photo for the news" }]);
    const entry = (await (await send("POST", "/api/news", { body: { data: { title: "a" } } })).json()) as { id: string };
    expect((await send("PATCH", `/api/news/${entry.id}`, { body: { data: { title: "b" } }, message: "retitle" })).status).toBe(200);
    expect((await stored()).at(-1)).toBe("retitle");
  });

  it("a raw upload, a base64 upload and an alt edit store the message; a deduped upload logs nothing", async () => {
    const raw = (name: string, message?: string) => SELF.fetch(`${BASE}/api/media?filename=${name}`, {
      method: "POST", headers: { Authorization: `Bearer ${K}`, "Content-Type": "image/png", ...(message ? { [HEADER]: message } : {}) }, body: fixtures.png,
    });
    const first = (await (await raw("a.png", "the logo")).json()) as { id: string };
    expect((await raw("b.png", "again")).status).toBe(200); // the same bytes: the existing item, no row
    const b64 = (await send("POST", "/api/media", { body: { base64: btoa(String.fromCharCode(...fixtures.gif)), filename: "g.gif" }, message: "an animation" }));
    expect(b64.status).toBe(201);
    expect((await send("PATCH", `/api/media/${first.id}`, { body: { alt: "A logo" }, message: "alt for the logo" })).status).toBe(200);
    expect((await env.DB.prepare("SELECT action, message, detail FROM activity ORDER BY id").all()).results).toEqual([
      { action: "media.upload", message: "the logo", detail: null },
      { action: "media.upload", message: "an animation", detail: null },
      { action: "media.update", message: "alt for the logo", detail: '{"alt":true}' },
    ]);
  });

  it("from a submitter key, before the encoding check", async () => {
    expect((await send("POST", "/api/users", { body: { name: "sam", role: "submitter", collections: ["news"] } })).status).toBe(201);
    const res = await send("POST", "/api/users/sam/keys", { body: { limits: ["1000/minute"] } });
    const key = ((await res.json()) as { key: string }).key;
    for (const message of ["why", "é"]) {
      expect(await err(await send("POST", "/api/news", { key, body: { data: { title: "x" } }, message }))).toMatchObject({
        status: 403, code: "forbidden", message: "A form key sends no message",
        hint: "A submitter key is public, so its words would reach staff and their AIs. Leave the message out.",
      });
    }
    // Without the header the submitter writes as before.
    expect((await send("POST", "/api/news", { key, body: { data: { title: "x" } } })).status).toBe(201);
  });

  it("a refused message counts no write against the key's limits, and a good one counts once", async () => {
    pinClock(); // every write in one UTC minute
    const key = await userKey("editor", "rita");
    await env.DB.prepare("UPDATE keys SET limits = ? WHERE user_id = ?").bind(JSON.stringify([{ count: 2, per: "minute" }]), "u_rita").run();
    for (const message of ["é", "", "a".repeat(501), "%ZZ"]) {
      expect((await send("POST", "/api/news", { key, body: { data: { title: "x" } }, message })).status).toBe(400);
    }
    expect((await send("POST", "/api/render", { key, message: "why" })).status).toBe(400);
    expect((await send("GET", "/api/news", { key, message: "why" })).status).toBe(400);
    expect(await rowCount("key_counts")).toBe(0);
    expect((await send("POST", "/api/news", { key, body: { data: { title: "a" } }, message: "one" })).status).toBe(201);
    expect((await send("POST", "/api/news", { key, body: { data: { title: "b" } }, message: "two" })).status).toBe(201);
    expect((await env.DB.prepare("SELECT count FROM key_counts").first<{ count: number }>())!.count).toBe(2);
    expect((await send("POST", "/api/news", { key, body: { data: { title: "c" } }, message: "three" })).status).toBe(429);
  });
});

describe("CORS", () => {
  it("lets a browser send the header", async () => {
    const res = await SELF.fetch(`${BASE}/api/news`, {
      method: "OPTIONS", headers: { Origin: "https://example.com", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "femtocms-message,authorization" },
    });
    expect(res.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).toContain("femtocms-message");
  });
});

describe("routes whose request records something else too", () => {
  it("POST /api/media/prune without apply refuses a message and changes nothing; with apply it records it", async () => {
    const res = await send("POST", "/api/media/prune", { body: {}, message: "tidy" });
    expect(await err(res)).toMatchObject({
      status: 400, code: "bad_request", message: NO_RECORD,
      hint: "Without apply, prune only lists the media no entry uses; send the message with apply: true.",
    });
    expect(await err(await send("POST", "/api/media/prune", { body: { apply: false }, message: "tidy" }))).toMatchObject({ status: 400, message: NO_RECORD });
    expect((await send("POST", "/api/media/prune", { body: {} })).status).toBe(200);
    expect((await send("POST", "/api/media/prune", { body: { apply: true }, message: "tidy" })).status).toBe(200);
  });

  it("completing an import session with a message is refused before anything is stored; without one it completes", async () => {
    await env.DB.exec("DELETE FROM collections");
    const started = await send("POST", "/api/media/uploads", { body: { filename: "dot.png", size: fixtures.png.length, importId: "m_0123456789ab" } });
    expect(started.status).toBe(201);
    const { uploadId } = (await started.json()) as { uploadId: string };
    expect((await SELF.fetch(`${BASE}/api/media/uploads/${uploadId}/parts/1`, { method: "PUT", headers: { Authorization: `Bearer ${K}` }, body: fixtures.png })).status).toBe(200);
    expect(await err(await send("POST", `/api/media/uploads/${uploadId}/complete`, { message: "restore" }))).toMatchObject({
      status: 400, code: "bad_request", message: NO_RECORD,
      hint: "Import's file uploads record nothing of their own; send the message with POST /api/import.",
    });
    // The session is still there and nothing reached the bucket.
    expect((await send("GET", `/api/media/uploads/${uploadId}`)).status).toBe(200);
    expect((await env.MEDIA.list()).objects.length).toBe(0);
    expect((await send("POST", `/api/media/uploads/${uploadId}/complete`)).status).toBe(200);
  });
});
