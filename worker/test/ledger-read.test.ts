import { describe, expect, it } from "vitest";
import { api, K, ledgerSite, line, scopedKey } from "./fixtures/ledger";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response): Promise<any> => res.json();
const balance = async (q: string, key: string | null = K) => json(await api("GET", `/api/stock?balance=1${q}`, { key }));
const byId = <T extends { item: string }>(xs: T[]) => [...xs].sort((x, y) => (x.item < y.item ? -1 : 1));

describe("balance=1", () => {
  it("lists each group's sum, drafts and published counted, trash not", async () => {
    const { a, b } = await ledgerSite();
    await line(a, 10, { status: "published" });
    await line(a, -3);
    await line(b, 4);
    const trashed = (await json(await line(a, -5))).id;
    expect((await api("DELETE", `/api/stock/${trashed}`, { key: K })).status).toBe(204);
    expect(await balance("")).toEqual({ items: byId([{ item: a, qty: 7 }, { item: b, qty: 4 }]), limit: 10, offset: 0, hasMore: false });
  });

  it("filter[by] answers one item, 0 without lines; [in] answers each named group", async () => {
    const { a, b } = await ledgerSite();
    expect(await balance(`&filter[item]=${b}`)).toEqual({ items: [{ item: b, qty: 0 }], limit: 10, offset: 0, hasMore: false });
    await line(a, 5);
    await line(b, 2);
    expect(await balance(`&filter[item][eq]=${a}`)).toMatchObject({ items: [{ item: a, qty: 5 }] });
    const three = await balance(`&filter[item][in]=${b},${a},e_none,${a}`);
    expect(three).toEqual({
      items: [{ item: a, qty: 5 }, { item: b, qty: 2 }, { item: "e_none", qty: 0 }].sort((x, y) => (x.item < y.item ? -1 : 1)),
      limit: 10, offset: 0, hasMore: false,
    });
  });

  it("pages groups with limit and offset", async () => {
    const { a, b } = await ledgerSite();
    await line(a, 1);
    await line(b, 2);
    expect(await balance("&limit=1")).toEqual({ items: [{ item: a, qty: 1 }], limit: 1, offset: 0, hasMore: true, nextOffset: 1 });
    expect(await balance("&limit=1&offset=1")).toEqual({ items: [{ item: b, qty: 2 }], limit: 1, offset: 1, hasMore: false });
    expect(await balance("&limit=1&offset=2")).toEqual({ items: [], limit: 1, offset: 2, hasMore: false });
    // [in] pages the named groups the same way
    expect(await balance(`&filter[item][in]=${a},${b}&limit=1&offset=1`)).toEqual({ items: [{ item: b, qty: 2 }], limit: 1, offset: 1, hasMore: false });
    expect(await balance(`&filter[item][in]=${a},${b}&limit=1`)).toMatchObject({ hasMore: true, nextOffset: 1 });
  });

  it("limit and offset are clamped like a list's", async () => {
    const { a } = await ledgerSite();
    await line(a, 1);
    expect(await balance("&limit=0&offset=-3")).toMatchObject({ limit: 1, offset: 0 });
    expect(await balance("&limit=100000")).toMatchObject({ limit: 100 });
    expect((await api("GET", "/api/stock?balance=1&limit=x", { key: K })).status).toBe(400);
  });

  it("a ledger without by answers one item", async () => {
    await ledgerSite({ by: false });
    expect(await balance("")).toEqual({ items: [{ qty: 0 }], limit: 10, offset: 0, hasMore: false });
    await line(null, 4);
    await line(null, 2);
    expect(await balance("")).toEqual({ items: [{ qty: 6 }], limit: 10, offset: 0, hasMore: false });
    expect(await balance("&offset=1")).toEqual({ items: [], limit: 10, offset: 1, hasMore: false });
  });

  it("balance=1 refuses every other list parameter", async () => {
    await ledgerSite();
    for (const q of ["sort=qty", "fields=qty", "expand=item", "html=1", "total=1", "status=all", "filter[note]=x", "filter[item][ne]=x", "filter[item]=x&filter[note]=y",
      "filter[item]=x&filter[item][in]=y", "filter[item]=", "filter[item][in]=", "filter[item][in]=" + Array.from({ length: 51 }, (_, i) => `e${i}`).join(",")]) {
      const res = await api("GET", `/api/stock?balance=1&${q}`, { key: K });
      expect(res.status, q).toBe(400);
      expect((await json(res)).error.code, q).toBe("bad_request");
    }
    const refused = await json(await api("GET", "/api/stock?balance=1&sort=qty", { key: K }));
    expect(refused.error).toEqual({
      code: "bad_request", message: '"sort" cannot be used with balance=1',
      hint: "balance=1 takes only filter[<by field>]=<value>, filter[<by field>][in]=a,b, limit and offset.",
    });
    expect((await api("GET", "/api/stock?balance=1&_=123", { key: K })).status).toBe(200);
    expect((await api("GET", "/api/items?balance=1", { key: K })).status).toBe(400); // no balance field
    expect((await json(await api("GET", "/api/items?balance=1", { key: K }))).error.message).toBe('Collection "items" has no balance field');
    expect(Array.isArray((await json(await api("GET", "/api/stock?balance=0", { key: K }))).items)).toBe(true); // a plain list
    expect((await api("GET", "/api/stock?balance=maybe", { key: K })).status).toBe(400);
  });

  it("a filter on a field that is not the ledger's by is refused", async () => {
    await ledgerSite();
    expect((await api("GET", "/api/stock?balance=1&filter[qty]=1", { key: K })).status).toBe(400);
  });

  it("any filter on a ledger without by is refused", async () => {
    await ledgerSite({ by: false });
    expect((await api("GET", "/api/stock?balance=1&filter[item]=x", { key: K })).status).toBe(400);
  });

  it("who may read: whoever can list the collection", async () => {
    const { a } = await ledgerSite();
    await line(a, 3); // a draft line
    const submitter = await scopedKey("submitter", "form", ["stock"]);
    const readerItems = await scopedKey("reader", "ri", ["items"]);
    const readerStock = await scopedKey("reader", "rs", ["stock"]);
    expect((await api("GET", "/api/stock?balance=1")).status).toBe(404);
    expect((await api("GET", "/api/stock?balance=1", { key: submitter })).status).toBe(404);
    expect((await api("GET", "/api/stock?balance=1", { key: readerItems })).status).toBe(404);
    const res = await api("GET", "/api/stock?balance=1", { key: readerStock });
    expect(res.status).toBe(200);
    expect((await json(res)).items).toEqual([{ item: a, qty: 3 }]);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("a public ledger answers keyless, cached like a list", async () => {
    const { a } = await ledgerSite({ public: true });
    await line(a, 3);
    const res = await api("GET", "/api/stock?balance=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect((await json(res)).items).toEqual([{ item: a, qty: 3 }]);
    expect((await api("GET", "/api/stock?balance=1", { key: K })).headers.get("Cache-Control")).toBe("private, no-store");
  });
});
