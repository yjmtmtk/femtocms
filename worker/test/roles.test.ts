import { describe, expect, it } from "vitest";
import type { FemtoError } from "../src/core/errors";
import {
  canInviteProblem, canManageUser, checkedKeyRoles, checkedRoles, describeRoles, effectiveTable, expandTable, formatRolesArg, meetTables, inManagerReach, legacyTable, parseRolesArg,
  publicMediaRoleOf, roleOf, roleRank, rolesJson, topRole, widerKeys, type Role, type RoleTable,
} from "../src/core/roles";

describe("checkedRoles", () => {
  it("accepts every valid shape and returns its entries", () => {
    for (const t of [{ "*": "admin" }, { "*": "manager" }, { inquiries: "submitter" }, { news: "editor", column: "editor" },
      { "*": "editor" }, { "*": "reader", news: "editor" }, { "*": "editor", payroll: "reader" },
      { "*": "reader", payroll: "visitor" }, { "*": "editor", news: "editor" }]) expect(checkedRoles(t)).toEqual(t);
  });
  it("refuses each invalid shape with an issue on the key", () => {
    const path = (input: unknown) => { try { checkedRoles(input); } catch (e) { return (e as FemtoError).issues!.map((i) => i.path); } };
    expect(path({})).toEqual(["roles"]); expect(path([])).toEqual(["roles"]); expect(path("editor")).toEqual(["roles"]); expect(path(null)).toEqual(["roles"]);
    expect(path({ "*": "admin", news: "editor" })).toEqual(["roles.news"]);
    expect(path({ "*": "manager", news: "reader" })).toEqual(["roles.news"]);
    expect(path({ news: "admin" })).toEqual(["roles.news"]);
    expect(path({ "*": "submitter" })).toEqual(["roles.*"]);
    expect(path({ inquiries: "submitter", news: "reader" })).toEqual(["roles.news"]);
    expect(path({ news: "visitor" })).toEqual(["roles.news"]);
    expect(path({ "*": "visitor" })).toEqual(["roles.*"]);
    expect(path({ News: "editor" })).toEqual(["roles.News"]);
    expect(path({ news: "owner" })).toEqual(["roles.news"]);
    expect(path(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`c${i}`, "reader"])))).toEqual(["roles"]);
  });
  it("is validation_failed with the shapes in the hint", () => {
    try { checkedRoles({}); } catch (e) {
      expect((e as FemtoError).code).toBe("validation_failed");
      expect((e as FemtoError).hint).toMatch(/^A table is \{"\*": "admin"\}/);
    }
  });
});
it("rolesJson writes '*' first, then names sorted, compact", () => {
  expect(rolesJson({ news: "editor", "*": "reader", column: "contributor" })).toBe('{"*":"reader","column":"contributor","news":"editor"}');
});
it("legacyTable maps role and collections as the migration does", () => {
  expect(legacyTable("editor", null)).toEqual({ "*": "editor" });
  expect(rolesJson(legacyTable("editor", ["news", "events"]))).toBe('{"events":"editor","news":"editor"}');
  expect(legacyTable("submitter", ["inquiries"])).toEqual({ inquiries: "submitter" });
});
it("roleOf: a named entry wins over '*', visitor and no entry read as public", () => {
  const t = { "*": "reader", news: "editor", payroll: "visitor" } as const;
  expect([roleOf(t, "news"), roleOf(t, "column"), roleOf(t, "payroll"), roleOf({ news: "editor" }, "column")]).toEqual(["editor", "reader", "public", "public"]);
});
it("topRole and roleRank", () => {
  expect(topRole({ "*": "reader", news: "editor" })).toBe("editor");
  expect(topRole({ inquiries: "submitter" })).toBe("submitter");
  expect(topRole({ "*": "reader", payroll: "visitor" })).toBe("reader");
  expect(["public", "visitor", "submitter", "reader", "contributor", "editor", "manager", "admin"].map((r) => roleRank(r as Role))).toEqual([0, 0, 0, 1, 2, 3, 4, 5]);
});
it("publicMediaRoleOf: editor only with '*' editor or above", () => {
  expect(([{ "*": "editor" }, { "*": "manager" }, { "*": "editor", payroll: "reader" }, { "*": "contributor", news: "editor" }, { news: "editor" }, { "*": "reader" }, { inquiries: "submitter" }] as RoleTable[])
    .map((t) => publicMediaRoleOf(t))).toEqual(["editor", "editor", "editor", "contributor", "contributor", null, null]);
});
it("widerKeys compares over the union of keys plus '*'", () => {
  const d = { news: "editor", column: "contributor" } as const;
  expect(widerKeys({ news: "editor" }, d)).toEqual([]);
  expect(widerKeys({ news: "editor", column: "editor" }, d)).toEqual([{ key: "column", invitee: "editor", delegate: "contributor" }]);
  expect(widerKeys({ "*": "reader", news: "contributor" }, { news: "editor" })).toEqual([{ key: "*", invitee: "reader", delegate: "public" }]);
  expect(widerKeys({ "*": "reader" }, { "*": "editor", payroll: "visitor" })).toEqual([{ key: "payroll", invitee: "reader", delegate: "public" }]);
  expect(widerKeys({ "*": "reader", payroll: "visitor" }, { "*": "editor", payroll: "visitor" })).toEqual([]);
});
it("inManagerReach and canManageUser", () => {
  const u = (roles: RoleTable, invitedBy: string | null = null, id = "u_x") => ({ id, roles, invitedBy });
  expect(([{ "*": "manager" }, { "*": "reader", news: "editor" }, { "*": "reader" }, { "*": "reader", payroll: "visitor" }, { inquiries: "submitter" }, { "*": "admin" }] as RoleTable[])
    .map((t) => inManagerReach(u(t)))).toEqual([true, true, false, false, false, false]);
  expect(inManagerReach(u({ "*": "admin" }, null, "u_owner"))).toBe(false);
  const admin = { id: "u_a", roles: { "*": "admin" } as RoleTable, canInvite: false };
  expect(canManageUser(admin, u({ "*": "reader" }))).toBe(true);
  expect(canManageUser({ ...admin, childKey: true }, u({ "*": "reader" }))).toBe(false);
  const delegate = { id: "u_d", roles: { news: "editor" } as RoleTable, canInvite: true };
  expect(canManageUser(delegate, u({ news: "editor" }, "u_d"))).toBe(true);
  expect(canManageUser(delegate, u({ news: "editor" }, "u_other"))).toBe(false);
  expect(canManageUser({ ...delegate, canInvite: false }, u({ news: "editor" }, "u_d"))).toBe(false);
});
it("canInviteProblem refuses managers, admins, submitters and readers-only tables", () => {
  expect(([{ "*": "manager" }, { "*": "admin" }, { inquiries: "submitter" }, { "*": "reader" }, { news: "contributor" }] as RoleTable[])
    .map((t) => canInviteProblem(t) === null)).toEqual([false, false, false, false, true]);
});
it("parseRolesArg and formatRolesArg", () => {
  expect(parseRolesArg("news=editor,column=editor")).toEqual({ news: "editor", column: "editor" });
  expect(parseRolesArg("reader, news = editor")).toEqual({ "*": "reader", news: "editor" });
  expect(parseRolesArg("*=reader")).toEqual({ "*": "reader" });
  expect(() => parseRolesArg("news=editor,news=reader")).toThrow(/"news" appears twice/);
  expect(() => parseRolesArg("reader,editor")).toThrow(/at most one bare role/);
  expect(() => parseRolesArg("reader,*=editor")).toThrow(/"\*" appears twice/);
  expect(() => parseRolesArg("")).toThrow(/--roles/);
  expect(() => parseRolesArg("news=")).toThrow(/empty/);
  expect(formatRolesArg({ news: "editor", "*": "reader", column: "editor" })).toBe("reader,column=editor,news=editor");
});
it("describeRoles names the table in prose", () => {
  expect(describeRoles({ "*": "editor" })).toBe("editor");
  expect(describeRoles({})).toBe("none"); // an empty effective table (a child key's table meets nothing of the user's)
  expect(describeRoles({ news: "editor", column: "editor" })).toBe("editor in column and news");
  expect(describeRoles({ "*": "reader", news: "editor", payroll: "visitor" })).toBe("editor in news; reader in every other collection; none in payroll");
});

describe("0.37.0 table helpers", () => {
  it('expandTable adds visitor entries only for a "*" of reader, contributor or editor', () => {
    for (const star of ["reader", "contributor", "editor"] as const) {
      expect(expandTable({ "*": star, news: "editor" }, ["hr", "news"])).toEqual({ "*": star, hr: "visitor", news: "editor" });
    }
    for (const t of [{ "*": "manager" }, { "*": "admin" }, { form: "submitter" }, { news: "editor" }] as RoleTable[]) {
      expect(expandTable(t, ["hr", "news", "form"])).toEqual(t);
    }
    expect(expandTable({ "*": "reader", hr: "reader" }, ["hr"])).toEqual({ "*": "reader", hr: "reader" });
  });
  it("meetTables takes the lower role per key and writes the stored shape", () => {
    expect(meetTables({ "*": "manager" }, { "*": "editor" })).toEqual({ "*": "editor" });
    expect(meetTables({ "*": "editor", payroll: "reader" }, { "*": "reader", news: "editor" })).toEqual({ "*": "reader", news: "editor" });
    expect(meetTables({ "*": "reader", hr: "visitor" }, { "*": "editor", hr: "editor" })).toEqual({ "*": "reader", hr: "visitor" });
    expect(meetTables({ news: "editor" }, { "*": "reader" })).toEqual({ news: "reader" });
    expect(meetTables({ news: "editor" }, { blog: "editor" })).toEqual({});
    const stars = ["reader", "contributor", "editor", "manager", "admin"] as const;
    for (const a of stars) for (const b of stars) {
      const lower = roleRank(a) <= roleRank(b) ? a : b;
      expect(meetTables({ "*": a }, { "*": b })).toEqual({ "*": lower });
    }
  });
  it("effectiveTable expands both tables before the meet; hidden are the closed restricted names neither table names", () => {
    expect(effectiveTable({ "*": "editor" }, null, ["hr", "pay"])).toEqual({ roles: { "*": "editor", hr: "visitor", pay: "visitor" }, hidden: ["hr", "pay"] });
    // A name either table writes is known to the caller, even as visitor: never hidden.
    expect(effectiveTable({ "*": "editor" }, { "*": "reader", hr: "reader" }, ["hr"])).toEqual({ roles: { "*": "reader", hr: "visitor" }, hidden: [] });
    expect(effectiveTable({ "*": "reader", hr: "editor" }, { "*": "reader" }, ["hr"])).toEqual({ roles: { "*": "reader", hr: "visitor" }, hidden: [] });
    expect(effectiveTable({ "*": "editor", hr: "visitor" }, null, ["hr"])).toEqual({ roles: { "*": "editor", hr: "visitor" }, hidden: [] });
    // A table without "*" reaches no unnamed collection: a restricted one is hidden all the same.
    expect(effectiveTable({ news: "editor" }, null, ["hr"])).toEqual({ roles: { news: "editor" }, hidden: ["hr"] });
    expect(effectiveTable({ "*": "editor" }, { news: "editor" }, ["hr"])).toEqual({ roles: { news: "editor" }, hidden: ["hr"] });
    for (const site of ["manager", "admin"] as const) {
      expect(effectiveTable({ "*": site }, null, ["hr"])).toEqual({ roles: { "*": site }, hidden: [] });
    }
  });
  it("checkedKeyRoles accepts reader, contributor, editor and visitor only", () => {
    expect(checkedKeyRoles({ "*": "reader", payroll: "visitor" })).toEqual({ "*": "reader", payroll: "visitor" });
    expect(checkedKeyRoles({ invoices: "reader" })).toEqual({ invoices: "reader" });
    const issues = (input: unknown) => { try { checkedKeyRoles(input); } catch (e) { expect((e as FemtoError).code).toBe("validation_failed"); return (e as FemtoError).issues; } };
    expect(issues({ "*": "manager" })).toEqual([{ path: "roles.*", message: "a child key's table takes reader, contributor, editor and visitor", received: "manager" }]);
    expect(issues({ form: "submitter" })?.map((i) => i.path)).toEqual(["roles.form"]);
    expect(issues({ "*": "visitor" })).toEqual([{ path: "roles.*", message: '"*" cannot be visitor: leave "*" out instead' }]);
  });
  it("topRole of an empty table is reader", () => {
    expect(topRole({})).toBe("reader");
  });
});
