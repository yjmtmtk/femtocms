import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/client";
import { print, printError, setExit } from "../src/output";

let out: string[];
let err: string[];
let exits: number[];

beforeEach(() => {
  out = [];
  err = [];
  exits = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => (out.push(String(s)), true)) as never);
  vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (err.push(String(s)), true)) as never);
  setExit((code) => {
    exits.push(code);
    throw new Error("exit");
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  setExit((code) => process.exit(code));
});

describe("print", () => {
  it("json=true prints formatted JSON", () => {
    print({ a: 1 }, { json: true, human: () => "H" });
    expect(out.join("")).toBe(JSON.stringify({ a: 1 }, null, 2) + "\n");
  });
  it("uses human when it is given", () => {
    print({ a: 1 }, { json: false, human: () => "H" });
    expect(out.join("")).toBe("H\n");
  });
  it("falls back to JSON when human is missing", () => {
    print({ a: 1 }, { json: false });
    expect(out.join("")).toBe(JSON.stringify({ a: 1 }, null, 2) + "\n");
  });
});

describe("print warnings", () => {
  it("print writes warnings to stderr", () => {
    print({ id: "x", warnings: ["a", "b"] }, { json: false, human: () => "H" });
    expect(err.join("")).toBe("Warning: a\nWarning: b\n");
    expect(out.join("")).toBe("H\n");
  });
  it("prints nothing on stderr in JSON mode, and the result keeps its warnings", () => {
    print({ id: "x", warnings: ["a"] }, { json: true });
    expect(err).toEqual([]);
    expect(out.join("")).toBe(JSON.stringify({ id: "x", warnings: ["a"] }, null, 2) + "\n");
  });
  it("ignores a result without warnings or with something else under that name", () => {
    print({ id: "x" }, { json: false });
    print([1], { json: false });
    print({ warnings: "no" }, { json: false });
    expect(err).toEqual([]);
  });
});

describe("printError", () => {
  const apiErr = new ApiError(422, "validation_failed", "bad", {
    issues: [
      { path: "data.title", message: "required", expected: "string" },
      { path: "data.n", message: "wrong" },
    ],
    hint: "fix it",
  });

  it("prints issues and hint of an ApiError for humans and exits with code 1", () => {
    expect(() => printError(apiErr, { json: false })).toThrow("exit");
    expect(exits).toEqual([1]);
    const text = err.join("");
    expect(text).toContain("bad");
    expect(text).toContain("data.title: required (expected: string)");
    expect(text).toContain("data.n: wrong");
    expect(text).not.toContain("data.n: wrong (expected");
    expect(text).toContain("fix it");
    expect(out).toEqual([]);
  });

  it("json=true writes {error:{...}} to stderr", () => {
    expect(() => printError(apiErr, { json: true })).toThrow("exit");
    const parsed = JSON.parse(err.join(""));
    expect(parsed).toEqual({
      error: {
        code: "validation_failed",
        message: "bad",
        issues: apiErr.issues,
        hint: "fix it",
      },
    });
  });

  describe("401 Invalid API key", () => {
    const HINT = "Check that you copied the whole key (fcms_ and 32 letters and digits). A revoked key cannot be used: ask whoever gave it to you for a new invitation.";
    const invalid = (hint?: string) => new ApiError(401, "unauthorized", "Invalid API key", { hint });

    it("prints the CLI's hint in place of the server's, for humans and --json", () => {
      expect(() => printError(invalid("Send the key in the Authorization header"), { json: false })).toThrow("exit");
      expect(err.join("")).toBe(`Error: Invalid API key\nHint: ${HINT}\n`);
      err.length = 0;
      expect(() => printError(invalid("Send the key in the Authorization header"), { json: true })).toThrow("exit");
      expect(JSON.parse(err.join(""))).toEqual({ error: { code: "unauthorized", message: "Invalid API key", hint: HINT } });
    });

    it("adds the hint when the server sent none", () => {
      expect(() => printError(invalid(), { json: false })).toThrow("exit");
      expect(err.join("")).toContain(`Hint: ${HINT}`);
    });

    it("leaves other 401s and other statuses with this message alone", () => {
      expect(() => printError(new ApiError(401, "unauthorized", "Key expired", { hint: "H1" }), { json: false })).toThrow("exit");
      expect(() => printError(new ApiError(403, "forbidden", "Invalid API key", { hint: "H2" }), { json: false })).toThrow("exit");
      expect(err.join("")).toContain("Hint: H1");
      expect(err.join("")).toContain("Hint: H2");
      expect(err.join("")).not.toContain("copied the whole key");
    });
  });

  it("errors other than ApiError exit with code 2", () => {
    expect(() => printError(new Error("boom"), { json: false })).toThrow("exit");
    expect(exits).toEqual([2]);
    expect(err.join("")).toContain("boom");
  });

  it("handles values that are not Error objects", () => {
    expect(() => printError("oops", { json: true })).toThrow("exit");
    expect(JSON.parse(err.join("")).error.message).toBe("oops");
  });
});

describe("printError with details and extra", () => {
  const e = () => {
    const err = new ApiError(422, "validation_failed", "1 of 2 items cannot be saved, so nothing was saved", {
      issues: [{ path: "slug", message: "invalid slug" }], hint: "h",
    });
    Object.assign(err, { details: ["item 2 (x): Invalid input", "Saved: nothing."], extra: { saved: { items: 0, batches: 0 } }, items: [{ index: 1 }] });
    return err;
  };
  it("prints details after the issues and before the hint", () => {
    expect(() => printError(e(), { json: false })).toThrow("exit");
    expect(err.join("")).toBe([
      "Error: 1 of 2 items cannot be saved, so nothing was saved", "  slug: invalid slug", "item 2 (x): Invalid input", "Saved: nothing.", "Hint: h",
    ].join("\n") + "\n");
  });
  it("merges extra and items into the --json error", () => {
    expect(() => printError(e(), { json: true })).toThrow("exit");
    expect(JSON.parse(err.join("")).error).toMatchObject({ code: "validation_failed", items: [{ index: 1 }], saved: { items: 0, batches: 0 } });
  });
});
