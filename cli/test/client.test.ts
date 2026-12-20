import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { ApiError, FemtoClient } from "../src/client";

const KEY = "fcms_admin_SECRETSECRETSECRETSECRETSECRET12";

function client(impl: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    impl(String(input), init ?? {}),
  );
  return { c: new FemtoClient({ url: "https://cms.test", key: KEY }, fetchImpl as typeof fetch), fetchImpl };
}

describe("FemtoClient", () => {
  it("key: null sends no Authorization header, even when the profile's headers name one", async () => {
    const seen: Headers[] = [];
    const c = new FemtoClient({ url: "https://cms.test", key: null, headers: { Authorization: "Bearer x", "X-A": "1" } }, (async (_u: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return Response.json({});
    }) as typeof fetch);
    await c.request("POST", "/api/keys/redeem", { json: {} });
    expect(seen[0]!.has("authorization")).toBe(false);
    expect(seen[0]!.get("x-a")).toBe("1");
  });

  it("an API error becomes an ApiError with issues", async () => {
    const c = new FemtoClient({ url: "https://cms.test", key: "k" }, async () =>
      Response.json(
        { error: { code: "validation_failed", message: "bad", issues: [{ path: "data.title", message: "required" }], hint: "fix it" } },
        { status: 422 },
      ),
    );
    const err = await c.request("POST", "/api/news", { json: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 422,
      code: "validation_failed",
      message: "bad",
      hint: "fix it",
      issues: [{ path: "data.title", message: "required" }],
    });
  });

  it("adds Bearer auth and normalizes the trailing slash of the URL and the leading slash of the path", async () => {
    const { c, fetchImpl } = client(() => Response.json({ ok: true }));
    const c2 = new FemtoClient({ url: "https://cms.test///", key: KEY }, fetchImpl as typeof fetch);
    await c2.request("GET", "api/keys");
    await c.request("GET", "/api/keys");
    const [u1, i1] = fetchImpl.mock.calls[0]!;
    expect(String(u1)).toBe("https://cms.test/api/keys");
    expect(String(fetchImpl.mock.calls[1]![0])).toBe("https://cms.test/api/keys");
    expect(new Headers(i1!.headers).get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("adds query parameters, leaving out undefined ones", async () => {
    const { c, fetchImpl } = client(() => Response.json({}));
    await c.request("GET", "/api/news", { query: { limit: "5", status: undefined, q: "a b" } });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("https://cms.test/api/news?limit=5&q=a+b");
  });

  it("sends JSON when json is given", async () => {
    const { c, fetchImpl } = client(() => Response.json({ id: "e_1" }, { status: 201 }));
    const out = await c.request<{ id: string }>("POST", "/api/news", { json: { data: { title: "x" } } });
    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(init.body).toBe(JSON.stringify({ data: { title: "x" } }));
    expect(out).toEqual({ id: "e_1" });
  });

  it("passes body and headers through as they are (no Content-Type without json)", async () => {
    const { c, fetchImpl } = client(() => Response.json({}));
    const body = new Uint8Array([1, 2, 3]);
    await c.request("PUT", "/api/media/m_1", { body, headers: { "Content-Type": "image/png" } });
    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.body).toBe(body);
    expect(new Headers(init.headers).get("content-type")).toBe("image/png");
  });

  it("204 returns undefined", async () => {
    const { c } = client(() => new Response(null, { status: 204 }));
    expect(await c.request("DELETE", "/api/news/e_1")).toBeUndefined();
  });

  it("a non-JSON error response becomes an ApiError with code http_<status>", async () => {
    const { c } = client(() => new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    await expect(c.request("GET", "/api/news")).rejects.toMatchObject({ status: 502, code: "http_502" });
  });

  it("a JSON error response without an error object also gets http_<status>", async () => {
    const { c } = client(() => Response.json({ nope: 1 }, { status: 500 }));
    await expect(c.request("GET", "/api/news")).rejects.toMatchObject({ status: 500, code: "http_500" });
  });

  it("a network failure gives a clear error that includes the URL but not the key", async () => {
    const c = new FemtoClient({ url: "https://cms.test/", key: KEY }, async () => {
      throw new TypeError("fetch failed");
    });
    const err: Error = await c.request("GET", "/api/news").then(() => new Error("no error"), (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ApiError);
    expect(err.message).toContain("https://cms.test");
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain("SECRET");
  });

  it("returns the text when a successful response is not JSON", async () => {
    const { c } = client(() => new Response("hello", { headers: { "content-type": "text/plain" } }));
    expect(await c.request("GET", "/x")).toBe("hello");
  });

  it("stream bodies are sent with duplex half and Content-Length", async () => {
    const { c, fetchImpl } = client(() => Response.json({ ok: true }));
    const stream = Readable.from([Buffer.from("ab"), Buffer.from("cd")]);
    await c.request("POST", "/api/media", { body: stream, contentLength: 4, headers: { "Content-Type": "image/png" } });
    const init = fetchImpl.mock.calls[0]![1]! as RequestInit & { duplex?: string };
    expect(init.duplex).toBe("half");
    const headers = new Headers(init.headers);
    expect(headers.get("content-length")).toBe("4");
    expect(headers.get("content-type")).toBe("image/png");
    expect(init.body).toBe(stream);

    await c.request("PUT", "/x", { body: new ReadableStream(), contentLength: 0 });
    expect((fetchImpl.mock.calls[1]![1]! as { duplex?: string }).duplex).toBe("half");
  });

  it("buffered bodies get neither duplex nor a forced Content-Length", async () => {
    const { c, fetchImpl } = client(() => Response.json({ ok: true }));
    await c.request("PUT", "/x", { body: new Uint8Array([1, 2]) });
    await c.request("POST", "/x", { json: { a: 1 } });
    for (const [, init] of fetchImpl.mock.calls) {
      expect((init as { duplex?: string }).duplex).toBeUndefined();
      expect(new Headers((init as RequestInit).headers).has("content-length")).toBe(false);
    }
  });

  describe("retry on 503", () => {
    const unavailable = (retrySafe: boolean, headers?: Record<string, string>) =>
      Response.json(
        { error: { code: "unavailable", message: "The database is busy", hint: "server hint", retrySafe } },
        { status: 503, headers },
      );
    const timed = (impl: () => Response) => {
      const waits: number[] = [];
      const fetchImpl = vi.fn(async () => impl());
      const c = new FemtoClient({ url: "https://cms.test", key: KEY }, fetchImpl as unknown as typeof fetch, {
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      return { c, fetchImpl, waits };
    };

    it("GET is retried on 503 with growing waits", async () => {
      let n = 0;
      const { c, fetchImpl, waits } = timed(() => (++n < 3 ? unavailable(false) : Response.json({ ok: true })));
      expect(await c.request("GET", "/api/news")).toEqual({ ok: true });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(waits).toEqual([1000, 2000]);
    });

    it("gives up after 3 retries", async () => {
      const { c, fetchImpl, waits } = timed(() => unavailable(true));
      const err = await c.request("GET", "/api/news").catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 503, code: "unavailable", retrySafe: true });
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(waits).toEqual([1000, 2000, 4000]);
    });

    it("retryDelayMs sets the base wait", async () => {
      let n = 0;
      const waits: number[] = [];
      const fetchImpl = vi.fn(async () => (++n < 3 ? unavailable(true) : Response.json({})));
      const c = new FemtoClient({ url: "https://cms.test", key: KEY }, fetchImpl as unknown as typeof fetch, {
        sleep: async (ms) => void waits.push(ms),
        retryDelayMs: 10,
      });
      await c.request("GET", "/x");
      expect(waits).toEqual([10, 20]);
    });

    it("a JSON POST with retrySafe true is retried", async () => {
      let n = 0;
      const { c, fetchImpl } = timed(() => (++n < 2 ? unavailable(true) : Response.json({ id: "e_1" }, { status: 201 })));
      expect(await c.request("POST", "/api/news", { json: { data: { title: "x" } } })).toEqual({ id: "e_1" });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const bodies = fetchImpl.mock.calls.map((call) => (call as unknown as [unknown, RequestInit])[1].body);
      expect(bodies).toEqual([JSON.stringify({ data: { title: "x" } }), JSON.stringify({ data: { title: "x" } })]);
    });

    it("retrySafe false is not retried and the error keeps the server's hint", async () => {
      const { c, fetchImpl, waits } = timed(() => unavailable(false));
      const err = await c.request("POST", "/api/news", { json: { data: {} } }).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 503, code: "unavailable", hint: "server hint", retrySafe: false });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(waits).toEqual([]);
    });

    it("entries batch resends a 503 even when retrySafe is false; other writes do not", async () => {
      const { c, fetchImpl, waits } = timed(() => unavailable(false));
      const err = await c.request("POST", "/api/news/batch", { json: { items: [] }, resend503: true }).catch((e) => e);
      expect(err).toMatchObject({ status: 503, retrySafe: false });
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(waits).toEqual([1000, 2000, 4000]);
      const other = timed(() => unavailable(false));
      await other.c.request("POST", "/api/news", { json: { data: {} } }).catch(() => {});
      expect(other.fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("a streamed body is never sent twice", async () => {
      const { c, fetchImpl } = timed(() => unavailable(true));
      async function* chunks() {
        yield new Uint8Array([1, 2]);
      }
      const err = await c.request("POST", "/api/media", { body: chunks(), contentLength: 2 }).catch((e) => e);
      expect(err).toMatchObject({ status: 503, retrySafe: true });
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      await c.request("PUT", "/api/media/m_1", { body: Readable.from([Buffer.from("ab")]), contentLength: 2 }).catch(() => {});
      await c.request("PUT", "/api/media/m_1", { body: new ReadableStream(), contentLength: 0 }).catch(() => {});
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it("Retry-After longer than the backoff wins", async () => {
      let n = 0;
      const { c, waits } = timed(() => (++n < 3 ? unavailable(true, { "Retry-After": "3" }) : Response.json({})));
      await c.request("GET", "/x");
      expect(waits).toEqual([3000, 3000]);
    });

    it("Retry-After is capped at 30 seconds", async () => {
      let n = 0;
      const { c, waits } = timed(() => (++n < 3 ? unavailable(true, { "Retry-After": "86400" }) : Response.json({})));
      await c.request("GET", "/x");
      expect(waits).toEqual([30000, 30000]);
    });

    it("a 503 that is not femtocms JSON is retried only for GET", async () => {
      const { c, fetchImpl } = timed(() => new Response("busy", { status: 503 }));
      const err = await c.request("PATCH", "/api/news/a", { json: { data: {} } }).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({
        status: 503,
        hint: "The server is busy. A read can be sent again; an update or a publish can be sent again safely; a create may have succeeded, so look it up by slug or unique value first.",
      });
      expect((err as ApiError).retrySafe).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      await c.request("GET", "/x").catch(() => {});
      expect(fetchImpl).toHaveBeenCalledTimes(5);
    });

    it("other errors are not retried", async () => {
      const { c, fetchImpl } = timed(() => Response.json({ error: { code: "internal", message: "boom" } }, { status: 500 }));
      await c.request("GET", "/x").catch(() => {});
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });
});
