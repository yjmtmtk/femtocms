import { beforeEach, describe, expect, it } from "vitest";
import { OWNER_KEY as K, api, json, withOwner } from "./fixtures/http";
import { call, connect } from "./fixtures/mcp";
import { userKey } from "./fixtures/users";

// 0.37.0: status=draft, pending or all asks for drafts. A caller whose role in the collection reads none is refused (401 without
// a key, else 403) instead of being given the published entries; status=published, or no status, passes for everyone.

const title = { name: "title", type: "text" };
const amount = { name: "amount", type: "number" };
const ask = (s: string) => `status=${s} needs a key with the contributor role or above in "news"`;
const NO_KEY_HINT = "Without a key you read published entries only. Leave status out, or send a key.";
const refused = (s: string) => `Drafts are not visible to you in "news", so status=${s} cannot be used`;
const rest = ': you read published entries only, and whether drafts exist is not shown to you. Leave status out, or ask the people who work in "news".';
const READER = `Your role in "news" is reader${rest}`;
const NO_ROLE = `You have no role in "news"${rest}`;
const SUBMITTER = `A submitter key reads what a visitor reads${rest}`;

let reader: string;
let submitter: string;
let noRole: string;
let contributor: string;
let wildcard: string;

const made = async (method: string, path: string, body: unknown) => {
  const res = await api(method, path, { key: K, body });
  expect(res.status, `${method} ${path}`).toBeLessThan(300);
  return json(res);
};

beforeEach(async () => {
  await withOwner();
  await made("POST", "/api/collections", { name: "news", fields: [title, amount] });
  await made("POST", "/api/collections", { name: "memo", public: false, fields: [title] });
  await made("POST", "/api/collections", { name: "hr-files", public: false, restricted: true, fields: [title] });
  await made("POST", "/api/news", { data: { title: "live", amount: 1 }, status: "published" });
  await made("POST", "/api/news", { data: { title: "draft", amount: 2 } });
  reader = await userKey({ news: "reader" }, "rita");
  submitter = await userKey({ news: "submitter" }, "sam");
  noRole = await userKey({ memo: "editor" }, "nora");
  contributor = await userKey({ news: "contributor" }, "carl");
  wildcard = await userKey({ "*": "reader" }, "walt");
});

const get = async (path: string, key: string | null) => {
  const res = await api("GET", path, { key });
  return { status: res.status, body: await json(res) };
};

describe("asking for drafts without the right is refused", () => {
  it("a visitor gets 401 with the key text, on a list and on stats", async () => {
    for (const s of ["draft", "pending", "all"]) {
      for (const path of [`/api/news?status=${s}`, `/api/news?stats=amount&status=${s}`]) {
        const r = await get(path, null);
        expect(r.status, path).toBe(401);
        expect(r.body.error).toMatchObject({ code: "unauthorized", message: ask(s), hint: NO_KEY_HINT });
      }
    }
  });

  it("a reader, a submitter and a key with no role there get 403, each with its own hint, on a list and on stats", async () => {
    const cases: [string, string][] = [[reader, READER], [submitter, SUBMITTER], [noRole, NO_ROLE]];
    for (const [key, hint] of cases) {
      for (const s of ["draft", "pending", "all"]) {
        for (const path of [`/api/news?status=${s}`, `/api/news?stats=amount&status=${s}`]) {
          const r = await get(path, key);
          expect(r.status, path).toBe(403);
          expect(r.body.error).toMatchObject({ code: "forbidden", message: refused(s), hint });
        }
      }
    }
  });

  it("a wildcard reader is refused on a collection it reads, with the reader hint", async () => {
    const r = await get("/api/news?status=all", wildcard);
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ message: refused("all"), hint: READER });
  });

  it("status=published, and no status, pass for everyone", async () => {
    for (const key of [null, reader, submitter, noRole, wildcard]) {
      const list = await get("/api/news?status=published", key);
      expect(list.status).toBe(200);
      expect(list.body.items.map((e: { data: { title: string } }) => e.data.title)).toEqual(["live"]);
      expect((await get("/api/news", key)).status).toBe(200);
      const stats = await get("/api/news?stats=amount&status=published", key);
      expect(stats.status).toBe(200);
      expect(stats.body.entries).toBe(1);
    }
  });

  it("a contributor and the owner may ask for drafts", async () => {
    expect((await get("/api/news?status=draft", contributor)).status).toBe(200);
    expect((await get("/api/news?status=all", contributor)).body.items).toHaveLength(1);
    expect((await get("/api/news?stats=amount&status=all", contributor)).status).toBe(200);
    expect((await get("/api/news?status=draft", K)).body.items).toHaveLength(1);
    expect((await get("/api/news?stats=amount&status=pending", K)).status).toBe(200);
  });

  it("an invisible private collection stays 404, for a reader and a visitor, and for a wildcard reader on a hidden restricted one", async () => {
    for (const [path, key] of [
      ["/api/memo?status=draft", reader], ["/api/memo?status=draft", null], ["/api/memo?stats=title&status=all", reader],
    ] as const) {
      const r = await get(path, key);
      expect(r.status, path).toBe(404);
      expect(r.body.error).toMatchObject({ code: "not_found", message: 'Collection "memo" not found' });
    }
    // A restricted non-public collection a "*" reader does not reach is hidden: the unknown name's 404, status or not.
    for (const path of ["/api/hr-files?status=draft", "/api/hr-files?stats=title&status=all", "/api/hr-files"]) {
      const r = await get(path, wildcard);
      expect(r.status, path).toBe(404);
      expect(r.body.error).toMatchObject({ code: "not_found", message: 'Collection "hr-files" not found' });
    }
  });

  it("over MCP, list_entries and get_stats give a contributor drafts", async () => {
    const mcp = await connect(contributor);
    const list = await call(mcp, "list_entries", { collection: "news", status: "all" });
    expect(list.structuredContent.items).toHaveLength(1);
    const stats = await call(mcp, "get_stats", { collection: "news", fields: ["amount"], status: "all" });
    expect(stats.structuredContent.entries).toBe(1);
  });
});
