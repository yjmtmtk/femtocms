import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  assertCanChangeMedia, assertCanCreate, assertCanEdit, assertCanPublish, assertCanTrash, assertStaff,
} from "../src/core/access";
import { createCtx, requireAdmin, requireManager, type Ctx } from "../src/core/context";
import { canManagePeople, canManageRole, canPublish, isStaff, MANAGER_ROLES, SCOPED_ROLES, USER_ROLES, type Role } from "../src/core/roles";
import { ORIGIN, userCtx } from "./fixtures/users";

type Outcome = "ok" | "forbidden" | "unauthorized";
const OWN = "u_me";

const contexts: Record<Role, () => Ctx> = {
  admin: () => userCtx("admin", OWN, "me"),
  manager: () => userCtx("manager", OWN, "me"),
  editor: () => userCtx("editor", OWN, "me"),
  contributor: () => userCtx("contributor", OWN, "me"),
  reader: () => userCtx("reader", OWN, "me"),
  submitter: () => userCtx("submitter", OWN, "me"),
  public: () => createCtx(env, ORIGIN, "public"),
};

// One row per line of the spec §4.2 table that the core asserts decide (collections, users, keys, deleting media and
// emptying the trash are requireAdmin(ctx), checked in their own modules).
const ops: Record<string, (ctx: Ctx) => void> = {
  staffReads: (ctx) => assertStaff(ctx), // drafts, review requests, media list, trash, revisions, preview URLs; /mcp
  createDraft: (ctx) => assertCanCreate(ctx, "draft", "news"),
  createPublished: (ctx) => assertCanCreate(ctx, "published", "news"),
  editOwnDraft: (ctx) => assertCanEdit(ctx, { status: "draft", createdBy: OWN }, "news"),
  editOtherDraft: (ctx) => assertCanEdit(ctx, { status: "draft", createdBy: "u_other" }, "news"),
  editNobodysDraft: (ctx) => assertCanEdit(ctx, { status: "draft", createdBy: null }, "news"),
  trashOwnDraft: (ctx) => assertCanTrash(ctx, { status: "draft", createdBy: OWN }, "news"),
  trashOtherDraft: (ctx) => assertCanTrash(ctx, { status: "draft", createdBy: "u_other" }, "news"),
  editOwnPublished: (ctx) => assertCanEdit(ctx, { status: "published", createdBy: OWN }, "news"),
  trashOwnPublished: (ctx) => assertCanTrash(ctx, { status: "published", createdBy: OWN }, "news"),
  publishOrUnpublish: (ctx) => assertCanPublish(ctx, "news"),
  adminOnly: (ctx) => requireAdmin(ctx),
};

const row = (...outcomes: Outcome[]) =>
  Object.fromEntries(Object.keys(ops).map((op, i) => [op, outcomes[i]])) as Record<string, Outcome>;
const o = "ok" as const;
const F = "forbidden" as const;
const U = "unauthorized" as const;

//                      staff create  createP ownD otherD nullD trOwn trOther ownP trP  pub  admin
const expected: Record<Role, Record<string, Outcome>> = {
  admin: row(o, o, o, o, o, o, o, o, o, o, o, o),
  manager: row(o, o, o, o, o, o, o, o, o, o, o, F),
  editor: row(o, o, o, o, o, o, o, o, o, o, o, F),
  contributor: row(o, o, F, o, F, F, o, F, F, F, F, F),
  reader: row(F, F, F, F, F, F, F, F, F, F, F, F),
  submitter: row(F, o, F, F, F, F, F, F, F, F, F, F), // a draft only: createEntry adds no publish times, no single collection
  public: row(U, U, U, U, U, U, U, U, U, U, U, U),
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

  it("the role helpers: staff and draft readers are contributor, editor, manager and admin; publishers are editor, manager and admin; people are managed by managers (manager, editor, contributor) and admins (all)", () => {
    expect(USER_ROLES).toEqual(["admin", "manager", "editor", "contributor", "reader", "submitter"]);
    expect(SCOPED_ROLES).toEqual(["editor", "contributor", "reader", "submitter"]);
    const roles: Role[] = [...USER_ROLES, "public"];
    expect(roles.filter(isStaff)).toEqual(["admin", "manager", "editor", "contributor"]);
    expect(roles.filter(canPublish)).toEqual(["admin", "manager", "editor"]);
    expect(roles.filter(canManagePeople)).toEqual(["admin", "manager"]);
    expect(MANAGER_ROLES).toEqual(["manager", "editor", "contributor"]);
    for (const actor of roles) {
      for (const target of USER_ROLES) {
        expect(canManageRole(actor, target), `${actor} → ${target}`).toBe(actor === "admin" || (actor === "manager" && MANAGER_ROLES.includes(target)));
      }
    }
  });

  it("own means created by this user id: a NULL owner is nobody's, and a context without a user owns nothing", () => {
    const noUser = createCtx(env, ORIGIN, "contributor");
    expect(noUser.user).toBeNull();
    expect(outcome(() => assertCanEdit(noUser, { status: "draft", createdBy: null }, "news"))).toBe("forbidden");
    // The name does not matter, only the id.
    expect(outcome(() => assertCanEdit(userCtx("contributor", "u_a", "hana"), { status: "draft", createdBy: "hana" }, "news"))).toBe("forbidden");
    expect(outcome(() => assertCanEdit(userCtx("contributor", "u_a", "renamed"), { status: "draft", createdBy: "u_a" }, "news"))).toBe("ok");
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
    for (const run of [() => assertCanCreate(contributor(), "published", "news"), () => assertCanPublish(contributor(), "news")]) {
      expect(thrown(run)).toMatchObject({
        code: "forbidden", message: "Publishing or unpublishing requires the editor, manager or admin role",
        hint: "A contributor cannot publish. Call request_review and ask an editor, manager or admin to publish it.",
      });
    }
  });

  it("edit and trash denials say why", () => {
    expect(thrown(() => assertCanEdit(contributor(), { status: "draft", createdBy: "u_other" }, "news"))).toMatchObject({
      code: "forbidden", message: "A contributor can only edit drafts they created",
      hint: "Create your own draft, or ask an editor, manager or admin to change this one.",
    });
    expect(thrown(() => assertCanEdit(contributor(), { status: "published", createdBy: OWN }, "news"))).toMatchObject({
      code: "forbidden", message: "Editing a published entry requires the editor, manager or admin role",
      hint: "A contributor cannot change what is published. Ask an editor, manager or admin to change it.",
    });
    expect(thrown(() => assertCanTrash(contributor(), { status: "published", createdBy: OWN }, "news"))).toMatchObject({
      code: "forbidden", message: "Trashing or restoring a published entry requires the editor, manager or admin role",
      hint: "A contributor cannot change what is published. Ask an editor, manager or admin to do this.",
    });
    expect(thrown(() => assertCanChangeMedia(contributor(), "news"))).toMatchObject({
      code: "forbidden",
      message: "Changing existing media (alt text, replacing the file or restoring a version) requires the editor, manager or admin role",
      hint: "A contributor sets alt text when uploading and can upload a new file instead. To change existing media, ask an editor, manager or admin.",
    });
  });

  it("a reader is forbidden, the public is asked for a key, and non-admins are told to ask an admin", () => {
    expect(thrown(() => assertStaff(userCtx("reader", "u_r", "r")))).toMatchObject({
      code: "forbidden", message: "This operation requires the contributor, editor, manager or admin role",
      hint: "A reader can only read published entries. Ask an admin to do this, or to change your role.",
    });
    expect(thrown(() => assertStaff(createCtx(env, ORIGIN, "public"))))
      .toMatchObject({ code: "unauthorized", hint: "Send the header Authorization: Bearer <API key>." });
    for (const role of ["manager", "editor", "contributor", "reader"] as const) {
      expect(thrown(() => requireAdmin(userCtx(role, "u_x", "x"))))
        .toMatchObject({ code: "forbidden", message: "This operation requires the admin role", hint: "Ask an admin to do this." });
    }
  });

  it("requireManager lets managers and admins through and tells the others to ask a manager or admin", () => {
    for (const role of ["admin", "manager"] as const) expect(() => requireManager(userCtx(role, "u_x", "x"))).not.toThrow();
    for (const role of ["editor", "contributor", "reader"] as const) {
      expect(thrown(() => requireManager(userCtx(role, "u_x", "x")))).toMatchObject({
        code: "forbidden", message: "This operation requires the manager or admin role", hint: "Ask a manager or admin to do this.",
      });
    }
    expect(thrown(() => requireManager(createCtx(env, ORIGIN, "public"))))
      .toMatchObject({ code: "unauthorized", hint: "Send the header Authorization: Bearer <API key>." });
  });
});
