import { describe, expect, it } from "vitest";
import { collectionNotFound, entryNotFound, FemtoError, invalid } from "../src/core/errors";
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

  it("entryNotFound() is a 404 with the list_entries hint", () => {
    const e = entryNotFound("news", "hello");
    expect(e.code).toBe("not_found");
    expect(e.status).toBe(404);
    expect(e.message).toBe('Entry "hello" not found in collection "news"');
    expect(e.hint).toBe("Call list_entries to see the existing entries.");
  });

  it("collectionNotFound() is a 404 with the list_collections hint", () => {
    const e = collectionNotFound("news");
    expect(e.code).toBe("not_found");
    expect(e.status).toBe(404);
    expect(e.message).toBe('Collection "news" not found');
    expect(e.hint).toBe("Call list_collections to see the existing collections.");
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
});
