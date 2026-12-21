import { describe, expect, it } from "vitest";
import { collectionNotFound, entryNotFound, FemtoError, invalid, unavailable } from "../src/core/errors";
import { errorBody, errorResponse } from "../src/http/errors";
import { ENTRY_ID_RE, isObject, MEDIA_ID_RE } from "../src/core/ids";

describe("shared error helpers", () => {
  it("invalid() is a 422 validation_failed with the default message and no hint", () => {
    const e = invalid([{ path: "a", message: "bad" }]);
    expect(e).toBeInstanceOf(FemtoError);
    expect(e.code).toBe("validation_failed");
    expect(e.status).toBe(422);
    expect(e.message).toBe("Invalid input");
    expect(e.issues).toEqual([{ path: "a", message: "bad" }]);
    expect(e.hint).toBeUndefined();
  });

  it("invalid() takes a message and a hint", () => {
    const e = invalid([], "Invalid user", "h");
    expect(e.message).toBe("Invalid user");
    expect(e.hint).toBe("h");
    expect(e.issues).toEqual([]);
  });

  it("entryNotFound() is a 404 with the entries list hint", () => {
    const e = entryNotFound("news", "hello");
    expect(e.code).toBe("not_found");
    expect(e.status).toBe(404);
    expect(e.message).toBe('Entry "hello" not found in collection "news"');
    expect(e.hint).toBe("See the existing entries with entries list <collection>, or list_entries over MCP.");
  });

  it("collectionNotFound() is a 404 with the collections list hint", () => {
    const e = collectionNotFound("news");
    expect(e.code).toBe("not_found");
    expect(e.status).toBe(404);
    expect(e.message).toBe('Collection "news" not found');
    expect(e.hint).toBe("See the existing collections with collections list, or list_collections over MCP.");
  });
});

describe("unavailable", () => {
  it("errorBody of unavailable(true) is a 503 with the safe-to-retry hint", () => {
    expect(errorBody(unavailable(true))).toEqual({
      status: 503,
      body: {
        error: {
          code: "unavailable",
          message: "The database is busy (Cloudflare D1 is overloaded)",
          hint: "Nothing was changed. Send the same request again in a second.",
          retrySafe: true,
        },
      },
    });
  });

  it("unavailable(false) says the change may be saved, and errorResponse asks clients to wait and caches not to keep it", async () => {
    const res = errorResponse(unavailable(false));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const { error } = (await res.json()) as { error: { retrySafe: boolean; hint: string } };
    expect(error.retrySafe).toBe(false);
    expect(error.hint).toBe("The change may already be saved. Read the item first: an update or a publish can be sent again safely; a create may have succeeded, so look it up by slug or unique value before creating it again.");
  });

  it("other errors do not get retrySafe or 503 headers", () => {
    const res = errorResponse(invalid([]));
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(errorBody(invalid([])).body.error).not.toHaveProperty("retrySafe");
  });
});

describe("limit_exceeded", () => {
  it("is a 429 that caches do not keep", async () => {
    const err = new FemtoError("limit_exceeded", "D1_ERROR: Exceeded maximum DB size.", { hint: "h" });
    expect(errorBody(err)).toEqual({ status: 429, body: { error: { code: "limit_exceeded", message: "D1_ERROR: Exceeded maximum DB size.", hint: "h" } } });
    const res = errorResponse(err);
    expect(res.status).toBe(429);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Retry-After")).toBeNull();
  });
});

describe("shared id helpers", () => {
  it("isObject accepts plain objects only", () => {
    expect(isObject({})).toBe(true);
    expect(isObject([])).toBe(false);
    expect(isObject(null)).toBe(false);
    expect(isObject("x")).toBe(false);
  });

  it("id regexes match 12 lowercase alphanumerics after the prefix", () => {
    expect(MEDIA_ID_RE.test("m_abcdefghij12")).toBe(true);
    expect(MEDIA_ID_RE.test("e_abcdefghij12")).toBe(false);
    expect(ENTRY_ID_RE.test("e_abcdefghij12")).toBe(true);
    expect(ENTRY_ID_RE.test("e_ABCDEFGHIJ12")).toBe(false);
    expect(ENTRY_ID_RE.test("e_abc")).toBe(false);
  });

  it("errorResponse sends Retry-After from a rate_limited error", async () => {
    const res = errorResponse(new FemtoError("rate_limited", "Too many writes", { retryAfter: 42 }));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("42");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await res.json()) as unknown).toEqual({ error: { code: "rate_limited", message: "Too many writes" } });
  });

  it("key_expired is a 401, and a limit_exceeded 429 still has no Retry-After", () => {
    expect(new FemtoError("key_expired", "The key expired").status).toBe(401);
    const res = errorResponse(new FemtoError("limit_exceeded", "Cloudflare limit"));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeNull();
  });
});
