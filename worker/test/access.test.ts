import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  assertCanCreate, assertCanEdit, assertCanPublish, assertCanTrash, assertCanUploadMedia, assertStaff,
} from "../src/core/access";
import { createCtx, requireRole, type Ctx } from "../src/core/context";
import { canPublish, canSeeDrafts, isStaff, USER_ROLES, type Role } from "../src/core/roles";
import { ORIGIN, userCtx } from "./fixtures/users";

type Outcome = "ok" | "forbidden" | "unauthorized";
const OWN = "u_me";

const contexts: Record<Role, () => Ctx> = {
  admin: () => userCtx("admin", OWN, "me"),
  editor: () => userCtx("editor", OWN, "me"),
  contributor: () => userCtx("contributor", OWN, "me"),
  reader: () => userCtx("reader", OWN, "me"),
  public: () => createCtx(env, ORIGIN, "public"),
};

// One row per line of the spec §4.2 table that the core asserts decide (collections, users, keys, deleting media and
// emptying the trash are requireRole(ctx, "admin"), checked in their own modules).
const ops: Record<string, (ctx: Ctx) => void> = {
  staffReads: (ctx) => assertStaff(ctx), // drafts, review requests, media list, trash, revisions, preview URLs; /mcp
  createDraft: (ctx) => assertCanCreate(ctx, "draft"),
  createPublished: (ctx) => assertCanCreate(ctx, "published"),
  editOwnDraft: (ctx) => assertCanEdit(ctx, { status: "draft", createdBy: OWN }),
  editOtherDraft: (ctx) => assertCanEdit(ctx, { status: "draft", createdBy: "u_other" }),
  editNobodysDraft: (ctx) => assertCanEdit(ctx, { status: "draft", createdBy: null }),
  trashOwnDraft: (ctx) => assertCanTrash(ctx, { status: "draft", createdBy: OWN }),
  trashOtherDraft: (ctx) => assertCanTrash(ctx, { status: "draft", createdBy: "u_other" }),
  editOwnPublished: (ctx) => assertCanEdit(ctx, { status: "published", createdBy: OWN }),
  trashOwnPublished: (ctx) => assertCanTrash(ctx, { status: "published", createdBy: OWN }),
  publishOrUnpublish: (ctx) => assertCanPublish(ctx),
  uploadMedia: (ctx) => assertCanUploadMedia(ctx),
  adminOnly: (ctx) => requireRole(ctx, "admin"),
  anyKey: (ctx) => requireRole(ctx, "reader"),
};

const row = (...outcomes: Outcome[]) =>
  Object.fromEntries(Object.keys(ops).map((op, i) => [op, outcomes[i]])) as Record<string, Outcome>;
const o = "ok" as const;
const F = "forbidden" as const;
const U = "unauthorized" as const;

//                      staff create  createP ownD otherD nullD trOwn trOther ownP trP  pub  media admin anyKey
const expected: Record<Role, Record<string, Outcome>> = {
  admin: row(o, o, o, o, o, o, o, o, o, o, o, o, o, o),
  editor: row(o, o, o, o, o, o, o, o, o, o, o, o, F, o),
  contributor: row(o, o, F, o, F, F, o, F, F, F, F, o, F, o),
  reader: row(F, F, F, F, F, F, F, F, F, F, F, F, F, o),
  public: row(U, U, U, U, U, U, U, U, U, U, U, U, U, U),
};

const outcome = (run: () => void): Outcome => {
  try {
    run();
    return "ok";
  } catch (e) {
    return (e as { code: Outcome }).code;
  }
};

describe("roles (spec §4.2)", () => {
  it("every role × operation passes or throws as the role table says", () => {
    const got = Object.fromEntries(
      Object.entries(contexts).map(([role, ctx]) => [role, Object.fromEntries(Object.entries(ops).map(([op, run]) => [op, outcome(() => run(ctx()))]))]),
    );
    expect(got).toEqual(expected);
  });

  it("the role helpers: staff and draft readers are contributor, editor and admin; publishers are editor and admin", () => {
    expect(USER_ROLES).toEqual(["admin", "editor", "contributor", "reader"]);
    const roles: Role[] = [...USER_ROLES, "public"];
    expect(roles.filter(isStaff)).toEqual(["admin", "editor", "contributor"]);
    expect(roles.filter(canSeeDrafts)).toEqual(["admin", "editor", "contributor"]);
    expect(roles.filter(canPublish)).toEqual(["admin", "editor"]);
  });

  it("own means created by this user id: a NULL owner is nobody's, and a context without a user owns nothing", () => {
    const noUser = createCtx(env, ORIGIN, "contributor");
    expect(noUser.user).toBeNull();
    expect(outcome(() => assertCanEdit(noUser, { status: "draft", createdBy: null }))).toBe("forbidden");
    // The name does not matter, only the id.
    expect(outcome(() => assertCanEdit(userCtx("contributor", "u_a", "hana"), { status: "draft", createdBy: "hana" }))).toBe("forbidden");
    expect(outcome(() => assertCanEdit(userCtx("contributor", "u_a", "renamed"), { status: "draft", createdBy: "u_a" }))).toBe("ok");
  });
});

describe("hints", () => {
  const thrown = (run: () => void) => {
    try {
      run();
    } catch (e) {
      return e as { code: string; message: string; hint?: string };
    }
    throw new Error("expected a throw");
  };
  const contributor = () => userCtx("contributor", OWN, "me");

  it("a contributor is told to request review instead of publishing", () => {
    for (const run of [() => assertCanCreate(contributor(), "published"), () => assertCanPublish(contributor())]) {
      expect(thrown(run)).toMatchObject({
        code: "forbidden", hint: "A contributor cannot publish. Call request_review and ask an editor or admin to publish it.",
      });
    }
  });

  it("edit and trash denials say why", () => {
    expect(thrown(() => assertCanEdit(contributor(), { status: "draft", createdBy: "u_other" })))
      .toMatchObject({ code: "forbidden", message: "A contributor can only edit drafts they created" });
    expect(thrown(() => assertCanEdit(contributor(), { status: "published", createdBy: OWN })))
      .toMatchObject({ code: "forbidden", message: "Editing a published entry requires the editor or admin role" });
    expect(thrown(() => assertCanTrash(contributor(), { status: "published", createdBy: OWN })))
      .toMatchObject({ code: "forbidden", message: "Trashing or restoring a published entry requires the editor or admin role" });
  });

  it("a reader is forbidden, the public is asked for a key, and non-admins are told to ask an admin", () => {
    expect(thrown(() => assertCanUploadMedia(userCtx("reader", "u_r", "r"))))
      .toMatchObject({ code: "forbidden", message: "This operation requires the contributor, editor or admin role" });
    expect(thrown(() => assertStaff(createCtx(env, ORIGIN, "public"))))
      .toMatchObject({ code: "unauthorized", hint: "Send the header Authorization: Bearer <API key>." });
    for (const role of ["editor", "contributor", "reader"] as const) {
      expect(thrown(() => requireRole(userCtx(role, "u_x", "x"), "admin")))
        .toMatchObject({ code: "forbidden", message: "This operation requires the admin role", hint: "Ask an admin to do this." });
    }
  });
});
