import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { createEntry } from "../src/core/entries";
import { userCtx } from "./fixtures/users";

// A submitter's draft is all it ever sends (no one publishes for it later with more data), so required fields are
// checked when it creates. Staff drafts stay free: a draft is work in progress.

const admin = () => createCtx(env, "https://cms.test", "admin");
const form = () => userCtx("submitter", "u_f", "f", ["inquiries"]);
const ed = () => userCtx("editor", "u_e", "e");

beforeEach(async () => {
  await createCollection(admin(), { name: "inquiries", kind: "list", public: false, fields: [
    { name: "email", type: "text", required: true }, { name: "message", type: "text", required: true }, { name: "note", type: "text" },
  ] });
});

describe("a submitter's draft must carry the required fields", () => {
  it("an empty or partial submission is validation_failed, naming each missing field", async () => {
    await expect(createEntry(form(), "inquiries", { data: {} })).rejects.toMatchObject({
      code: "validation_failed",
      issues: [expect.objectContaining({ path: "data.email", message: "required" }), expect.objectContaining({ path: "data.message", message: "required" })],
    });
    await expect(createEntry(form(), "inquiries", { data: { email: "a@b.c", message: "" } })).rejects.toMatchObject({
      code: "validation_failed", issues: [expect.objectContaining({ path: "data.message", message: "required" })],
    });
  });

  it("a full submission is saved as a draft", async () => {
    const e = await createEntry(form(), "inquiries", { data: { email: "a@b.c", message: "Hi" } });
    expect(e.status).toBe("draft");
  });

  it("an editor's draft may still leave required fields empty", async () => {
    const e = await createEntry(ed(), "inquiries", { data: {} });
    expect(e.status).toBe("draft");
  });
});
