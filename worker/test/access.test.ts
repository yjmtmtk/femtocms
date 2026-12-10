import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  assertCanCreate, assertCanEdit, assertCanPublish, assertCanTrash, assertCanUploadMedia, assertMember,
} from "../src/core/access";
import { createCtx, type Ctx } from "../src/core/context";
import { PRESETS, type Permission } from "../src/core/permissions";
import type { Status } from "../src/core/types";

const PUBLISH_HINT = "This key cannot publish. Call request_review and ask someone whose key can publish.";

const member = (name: string, permissions: readonly Permission[]) =>
  createCtx(env, "https://cms.test", "member", { name, permissions });

type Outcome = "ok" | "forbidden" | "unauthorized";
type Entry = { status: Status; createdBy: string | null };

// Each context with its own key name, so "own" entries are created by that name.
const contexts: Record<string, { ctx: () => Ctx; own: string }> = {
  admin: { ctx: () => createCtx(env, "https://cms.test", "admin", { name: "owner" }), own: "owner" },
  contributor: { ctx: () => member("hanako", PRESETS.contributor), own: "hanako" },
  editor: { ctx: () => member("taro", PRESETS.editor), own: "taro" },
  custom: { ctx: () => member("jiro", ["write_drafts", "publish"]), own: "jiro" },
  publisher: { ctx: () => member("saburo", ["publish", "edit_published"]), own: "saburo" },
  read: { ctx: () => createCtx(env, "https://cms.test", "read"), own: "hanako" },
  public: { ctx: () => createCtx(env, "https://cms.test", "public"), own: "hanako" },
};

const ops: Record<string, (ctx: Ctx, own: string) => void> = {
  createDraft: (ctx) => assertCanCreate(ctx, "draft"),
  createPublished: (ctx) => assertCanCreate(ctx, "published"),
  editOwnDraft: (ctx, own) => assertCanEdit(ctx, { status: "draft", createdBy: own }),
  editOtherDraft: (ctx) => assertCanEdit(ctx, { status: "draft", createdBy: "someone-else" }),
  editNullDraft: (ctx) => assertCanEdit(ctx, { status: "draft", createdBy: null }),
  editOwnPublished: (ctx, own) => assertCanEdit(ctx, { status: "published", createdBy: own }),
  publish: (ctx) => assertCanPublish(ctx),
  trashOwnDraft: (ctx, own) => assertCanTrash(ctx, { status: "draft", createdBy: own }),
  trashOtherDraft: (ctx) => assertCanTrash(ctx, { status: "draft", createdBy: "someone-else" }),
  trashNullDraft: (ctx) => assertCanTrash(ctx, { status: "draft", createdBy: null }),
  trashOwnPublished: (ctx, own) => assertCanTrash(ctx, { status: "published", createdBy: own }),
  uploadMedia: (ctx) => assertCanUploadMedia(ctx),
  member: (ctx) => assertMember(ctx),
};

const all = (o: Outcome) => Object.fromEntries(Object.keys(ops).map((k) => [k, o])) as Record<string, Outcome>;
const F = "forbidden" as const;

const expected: Record<string, Record<string, Outcome>> = {
  admin: all("ok"),
  editor: all("ok"),
  contributor: {
    ...all("ok"),
    createPublished: F, editOtherDraft: F, editNullDraft: F, editOwnPublished: F, publish: F,
    trashOtherDraft: F, trashNullDraft: F, trashOwnPublished: F,
  },
  custom: {
    ...all("ok"),
    editOtherDraft: F, editNullDraft: F, editOwnPublished: F,
    trashOtherDraft: F, trashNullDraft: F, trashOwnPublished: F, uploadMedia: F,
  },
  // publish alone allows creating drafts, but editing a draft needs write_drafts (own) or edit_others (others).
  publisher: {
    ...all("ok"),
    editOwnDraft: F, editOtherDraft: F, editNullDraft: F,
    trashOwnDraft: F, trashOtherDraft: F, trashNullDraft: F, uploadMedia: F,
  },
  read: all("forbidden"),
  public: all("unauthorized"),
};

const outcome = (run: () => void): Outcome => {
  try {
    run();
    return "ok";
  } catch (e) {
    return (e as { code: Outcome }).code;
  }
};

describe("write rules", () => {
  for (const [name, { ctx, own }] of Object.entries(contexts)) {
    it(`${name}: every assert passes or throws as the write rules say`, () => {
      const got = Object.fromEntries(Object.entries(ops).map(([op, run]) => [op, outcome(() => run(ctx(), own))]));
      expect(got).toEqual(expected[name]);
    });
  }

  it("an admin context without a key passes everything", () => {
    const ctx = createCtx(env, "https://cms.test", "admin");
    for (const run of Object.values(ops)) expect(outcome(() => run(ctx, "x"))).toBe("ok");
  });

  it("trashing a published entry needs both edit_published and publish", () => {
    const published: Entry = { status: "published", createdBy: "x" };
    expect(outcome(() => assertCanTrash(member("x", ["edit_published"]), published))).toBe("forbidden");
    expect(outcome(() => assertCanTrash(member("x", ["publish"]), published))).toBe("forbidden");
    expect(outcome(() => assertCanTrash(member("x", ["edit_published", "publish"]), published))).toBe("ok");
  });

  it("publish alone is enough to create a draft", () => {
    expect(outcome(() => assertCanCreate(member("x", ["publish"]), "draft"))).toBe("ok");
    expect(outcome(() => assertCanCreate(member("x", ["upload_media"]), "draft"))).toBe("forbidden");
  });
});

describe("ownership", () => {
  it("a NULL owner is never own, even for a key with an empty name", () => {
    const writer = member("", ["write_drafts"]);
    expect(outcome(() => assertCanEdit(writer, { status: "draft", createdBy: null }))).toBe("forbidden");
    expect(outcome(() => assertCanEdit(member("x", ["edit_others"]), { status: "draft", createdBy: null }))).toBe("ok");
  });

  it("a member context without a key owns nothing", () => {
    const ctx = createCtx(env, "https://cms.test", "member");
    expect(ctx.key).toBeNull();
    expect(outcome(() => assertCanEdit(ctx, { status: "draft", createdBy: null }))).toBe("forbidden");
    expect(outcome(() => assertCanTrash(ctx, { status: "draft", createdBy: null }))).toBe("forbidden");
    expect(outcome(() => assertMember(ctx))).toBe("ok");
  });
});

describe("hints", () => {
  const contributor = () => member("hanako", PRESETS.contributor);
  const thrown = (run: () => void) => {
    try {
      run();
    } catch (e) {
      return e as { code: string; hint?: string };
    }
    throw new Error("expected a throw");
  };

  it("the publish hint is exact for creating as published and for publishing", () => {
    expect(thrown(() => assertCanCreate(contributor(), "published"))).toMatchObject({ code: "forbidden", hint: PUBLISH_HINT });
    expect(thrown(() => assertCanPublish(contributor()))).toMatchObject({ code: "forbidden", hint: PUBLISH_HINT });
  });

  it("edit, published-edit and upload denials say what is missing", () => {
    expect(thrown(() => assertCanEdit(contributor(), { status: "draft", createdBy: "taro" })))
      .toMatchObject({ code: "forbidden", hint: "This key can only edit drafts it created." });
    expect(thrown(() => assertCanEdit(contributor(), { status: "published", createdBy: "hanako" })))
      .toMatchObject({ code: "forbidden", hint: "This key cannot edit published entries." });
    expect(thrown(() => assertCanUploadMedia(member("x", ["write_drafts"]))))
      .toMatchObject({ code: "forbidden", hint: "This key cannot upload media." });
  });

  it("read and public get the same errors as requireRole(ctx, \"admin\")", () => {
    expect(thrown(() => assertCanPublish(createCtx(env, "https://cms.test", "read"))))
      .toMatchObject({ code: "forbidden", message: "This operation requires the admin role" });
    expect(thrown(() => assertMember(createCtx(env, "https://cms.test", "public"))))
      .toMatchObject({ code: "unauthorized", hint: "Send the header Authorization: Bearer <API key>." });
  });
});
