// Pure module: the CLI imports this too. No Env / D1 / Ctx / cloudflare:* imports.
import { invalid, type Issue } from "./errors";
import { COLLECTION_NAME_RE, isObject } from "./ids";

/** The six fixed roles a user can have, highest first (spec §4.2; manager since schema 9, submitter since schema 12). */
export type UserRole = "admin" | "manager" | "editor" | "contributor" | "reader" | "submitter";
export const USER_ROLES: readonly UserRole[] = ["admin", "manager", "editor", "contributor", "reader", "submitter"];

/** A caller's role: a user's role, or "public" without a key. */
export type Role = UserRole | "public";

/** The owner: always an admin, never removed, and its last active key cannot be revoked. */
export const OWNER_ID = "u_owner";

/** Contributor, editor, manager or admin: the roles that write content and may use `/mcp`. Drafts, review requests, revisions, the trash and authorship are visible to staff only. */
export function isStaff(role: Role): boolean {
  return role === "admin" || role === "manager" || role === "editor" || role === "contributor";
}

/** Why a key of this role cannot use MCP (reader, submitter), or null when it can. The one text for the sign-in page and an invitation's exchange. */
export function mcpRefusal(role: Role): string | null {
  if (role === "reader") return "A read key cannot use MCP; use a contributor, editor, manager or admin key.";
  if (role === "submitter") return "A submitter key cannot use MCP; use a contributor, editor, manager or admin key.";
  return null;
}

/** Editor, manager or admin: publish, unpublish, and change or trash what is published. */
export function canPublish(role: Role): boolean {
  return role === "admin" || role === "manager" || role === "editor";
}

/** Manager or admin: list users, add, change and remove users, manage their keys, and empty the trash. */
export function canManagePeople(role: Role): boolean {
  return role === "admin" || role === "manager";
}

// ---- Role tables (0.36.0): one table per user, a role per collection plus "*" for every other collection. ----

/** A value in a role table. `visitor` takes one collection out of `"*"`; it is never a caller's role. */
export type TableRole = "admin" | "manager" | "editor" | "contributor" | "reader" | "visitor" | "submitter";
/** A user's role table: keys are `"*"` or collection names. */
export type RoleTable = Readonly<Record<string, TableRole>>;

const TABLE_ROLES: readonly TableRole[] = ["admin", "manager", "editor", "contributor", "reader", "visitor", "submitter"];

/** The most named entries a table holds (`"*"` not counted). */
export const ROLE_TABLE_MAX = 100;

export const ROLES_MOVED_HINT =
  'role and collections became one table in 0.36.0: {"roles": {"*": "editor"}} or {"roles": {"news": "editor"}}';

const ROLES_HINT =
  'A table is {"*": "admin"}, {"*": "manager"}, named collections set to "submitter", or named collections and an optional "*" set to reader, contributor or editor (visitor takes one collection out of "*").';

const own = (table: RoleTable, key: string): TableRole | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);
const isSiteRole = (r: TableRole | undefined) => r === "admin" || r === "manager";
const isWorkRole = (r: TableRole | undefined) => r === "reader" || r === "contributor" || r === "editor";

/** Checks a role table (spec: Valid tables). Returns it in the stored order; else `validation_failed` with issues on `roles` / `roles.<key>`. */
export function checkedRoles(input: unknown, hint = ROLES_HINT): RoleTable {
  const fail = (issues: Issue[]) => invalid(issues, "Invalid roles", hint);
  if (!isObject(input)) throw fail([{ path: "roles", message: "roles must be an object of collection names (or \"*\") to roles", received: input }]);
  const entries = Object.entries(input) as [string, TableRole][];
  if (entries.length === 0) throw fail([{ path: "roles", message: "roles needs at least one entry" }]);
  const named = entries.filter(([k]) => k !== "*");
  if (named.length > ROLE_TABLE_MAX) throw fail([{ path: "roles", message: `roles holds at most ${ROLE_TABLE_MAX} collections` }]);
  const issues: Issue[] = [];
  for (const [k, v] of entries) {
    if (k !== "*" && !COLLECTION_NAME_RE.test(k)) issues.push({ path: `roles.${k}`, message: `"${k}" is not a collection name or "*"` });
    else if (!TABLE_ROLES.includes(v as TableRole)) {
      issues.push({ path: `roles.${k}`, message: "unknown role", expected: TABLE_ROLES.join(", "), received: v });
    }
  }
  if (issues.length) throw fail(issues);
  const table = input as Record<string, TableRole>;
  const star = own(table, "*");
  if (isSiteRole(star)) {
    for (const [k] of named) issues.push({ path: `roles.${k}`, message: `${star} is given only as {"*": "${star}"}, with no other entry` });
  } else {
    const submitterTable = star === "submitter" || named.some(([, v]) => v === "submitter");
    if (submitterTable && star !== undefined) issues.push({ path: "roles.*", message: 'a submitter table names its collections and has no "*"' });
    if (!submitterTable && star === "visitor") issues.push({ path: "roles.*", message: '"*" cannot be visitor: leave "*" out instead' });
    for (const [k, v] of named) {
      if (isSiteRole(v)) issues.push({ path: `roles.${k}`, message: `${v} is given only as {"*": "${v}"}, with no other entry` });
      else if (submitterTable && v !== "submitter") issues.push({ path: `roles.${k}`, message: "a submitter table holds only submitter entries" });
      else if (v === "visitor" && !isWorkRole(star)) {
        issues.push({ path: `roles.${k}`, message: 'visitor takes a collection out of a "*" of reader, contributor or editor' });
      }
    }
  }
  if (issues.length) throw fail(issues);
  return canonical(table);
}

const canonical = (table: RoleTable): RoleTable => {
  const star = own(table, "*");
  const names = Object.keys(table).filter((k) => k !== "*").sort();
  return Object.fromEntries([...(star ? [["*", star] as const] : []), ...names.map((k) => [k, table[k]] as const)]);
};

/** The stored text of a table: `"*"` first, then names sorted, compact JSON. Equality guards compare this text. */
export function rolesJson(table: RoleTable): string {
  return JSON.stringify(canonical(table));
}

/** A table from the role and collections of before 0.36.0, mapped as migration 0017 maps them (rolesJson stores it sorted). */
export function legacyTable(role: UserRole, collections: readonly string[] | null): RoleTable {
  if (collections === null) return { "*": role };
  return Object.fromEntries(collections.map((c) => [c, role]));
}

/** The role a table gives in `collection`: its entry, else `"*"`; no entry or `visitor` is "public". */
export function roleOf(table: RoleTable, collection: string): Role {
  const r = own(table, collection) ?? own(table, "*");
  return r === undefined || r === "visitor" ? "public" : r;
}

const RANK: Record<Role | TableRole, number> = {
  public: 0, visitor: 0, submitter: 0, reader: 1, contributor: 2, editor: 3, manager: 4, admin: 5,
};

/** The order roles compare in: public, visitor and submitter 0; reader 1; contributor 2; editor 3; manager 4; admin 5. */
export function roleRank(role: Role | TableRole): number {
  return RANK[role];
}

/** The strongest role in a table (`submitter` for a submitter table). It decides everything that names no collection. */
export function topRole(table: RoleTable): UserRole {
  const values = Object.values(table);
  if (values.includes("submitter")) return "submitter";
  let top: UserRole = "reader"; // a valid stored table always holds reader or above; an empty effective table reads as a reader that reaches no collection
  for (const v of values) if (v !== "visitor" && v !== "submitter" && RANK[v] > RANK[top]) top = v;
  return top;
}

/** A table with `visitor` added for every restricted collection it does not name, when its `"*"` is reader, contributor or editor. Any other table comes back unchanged. */
export function expandTable(table: RoleTable, restricted: readonly string[]): RoleTable {
  if (!isWorkRole(own(table, "*"))) return canonical(table);
  const added = restricted.filter((n) => own(table, n) === undefined);
  return canonical({ ...table, ...Object.fromEntries(added.map((n) => [n, "visitor" as const])) });
}

/** The table that gives, at every key, the lower of the two tables' roles (public, visitor and submitter are all none), in the stored shape. */
export function meetTables(a: RoleTable, b: RoleTable): RoleTable {
  const lower = (k: string): TableRole | undefined => {
    const x = roleOf(a, k), y = roleOf(b, k);
    const r = RANK[x] <= RANK[y] ? x : y;
    return RANK[r] === 0 ? undefined : (r as TableRole);
  };
  const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== "*");
  const star = lower("*");
  const out: Record<string, TableRole> = {};
  if (star) out["*"] = star;
  for (const k of names) {
    const r = lower(k);
    if (r !== star) {
      if (r) out[k] = r;
      else if (star) out[k] = "visitor";
    }
  }
  return canonical(out);
}

/**
 * The table every access check reads: the user's table, meet the calling key's table (null: none), each expanded over the
 * restricted collections. `hidden` (sorted) are the restricted collections the result gives no role that neither table
 * names: they stay hidden from the caller, who answers for them as for an unknown name.
 */
export function effectiveTable(
  user: RoleTable, key: RoleTable | null, restricted: readonly string[],
): { roles: RoleTable; hidden: string[] } {
  const u = expandTable(user, restricted);
  const roles = key === null ? u : meetTables(u, expandTable(key, restricted));
  const named = (n: string) => own(user, n) !== undefined || (key !== null && own(key, n) !== undefined);
  return { roles, hidden: restricted.filter((n) => roleOf(roles, n) === "public" && !named(n)).sort() };
}

const KEY_TABLE_ROLES: readonly TableRole[] = ["reader", "contributor", "editor", "visitor"];

/** The hint of an invalid child key table: only what a child key takes (no admin, manager or submitter). */
const KEY_TABLE_HINT =
  'A child key\'s table names collections and an optional "*" set to reader, contributor or editor (visitor takes one collection out of "*"), no wider than yours: {"*": "reader"} or {"*": "reader", "payroll": "visitor"}. Leave roles out for your own rights.';

/** Checks a child key's table: a valid table of reader, contributor, editor and visitor only. Else `validation_failed` with an issue per offending key. */
export function checkedKeyRoles(input: unknown): RoleTable {
  const table = checkedRoles(input, KEY_TABLE_HINT);
  const issues: Issue[] = Object.entries(table)
    .filter(([, v]) => !KEY_TABLE_ROLES.includes(v))
    .map(([k, v]) => ({ path: `roles.${k}`, message: "a child key's table takes reader, contributor, editor and visitor", received: v }));
  if (issues.length) throw invalid(issues, "Invalid roles", KEY_TABLE_HINT);
  return table;
}

/** Rights on public media (files of no collection): editor with a `"*"` of editor or above, contributor with any contributor or editor entry, else none. */
export function publicMediaRoleOf(table: RoleTable): "editor" | "contributor" | null {
  const star = own(table, "*");
  if (star === "editor" || isSiteRole(star)) return "editor";
  return Object.values(table).some((v) => v === "contributor" || v === "editor") ? "contributor" : null;
}

/** A key where an invitee's table gives more than the delegate's. */
export interface Wider { key: string; invitee: Role; delegate: Role }

/** The keys (over both tables' keys plus `"*"`) where `invitee` is wider than `delegate`: `"*"` first, then names sorted. Empty: never wider. */
export function widerKeys(invitee: RoleTable, delegate: RoleTable): Wider[] {
  const names = [...new Set([...Object.keys(invitee), ...Object.keys(delegate)])].filter((k) => k !== "*").sort();
  const out: Wider[] = [];
  for (const key of ["*", ...names]) {
    const a = roleOf(invitee, key), b = roleOf(delegate, key);
    if (RANK[a] > RANK[b]) out.push({ key, invitee: a, delegate: b });
  }
  return out;
}

/** A manager's reach: not the owner, and `{ "*": "manager" }` or reader, contributor and editor entries (visitor too) with at least one contributor or editor. */
export function inManagerReach(target: { id: string; roles: RoleTable }): boolean {
  if (target.id === OWNER_ID) return false;
  const values = Object.values(target.roles);
  return values.every((v) => v === "manager" || isWorkRole(v) || v === "visitor")
    && values.some((v) => v === "manager" || v === "editor" || v === "contributor");
}

/** Whether `actor` manages `target`: an admin's own key anyone; a manager (or an admin's child key) the manager reach; a delegate the users they invited. */
export function canManageUser(
  actor: { id: string; roles: RoleTable; canInvite: boolean; childKey?: boolean },
  target: { id: string; roles: RoleTable; invitedBy: string | null },
): boolean {
  const top = topRole(actor.roles);
  if (top === "admin" && !actor.childKey) return true;
  if (top === "admin" || top === "manager") return inManagerReach(target);
  if (actor.canInvite) return target.invitedBy === actor.id;
  return false;
}

/** Why a user with this table cannot hold canInvite, or null when they can. */
export function canInviteProblem(table: RoleTable): string | null {
  const top = topRole(table);
  if (top === "admin" || top === "manager") return "a manager or admin cannot hold canInvite: they manage people already";
  if (top === "submitter") return "a submitter cannot hold canInvite: it is a form's key";
  if (!Object.values(table).some((v) => v === "contributor" || v === "editor")) {
    return "a table of readers only cannot hold canInvite: it works in no collection to invite people into";
  }
  return null;
}

/** The CLI short form: `news=editor,column=editor`, and at most one bare role, which stands for `"*"`. Values are checked by the server. */
export function parseRolesArg(text: string): Record<string, string> {
  if (text.trim() === "") throw new Error("--roles: give the roles, such as --roles editor or --roles news=editor,column=editor");
  const out: Record<string, string> = {};
  let bare = false;
  for (const raw of text.split(",")) {
    const entry = raw.trim();
    let key: string, value: string;
    if (entry.includes("=")) {
      const at = entry.indexOf("=");
      key = entry.slice(0, at).trim();
      value = entry.slice(at + 1).trim();
      if (!key || !value) throw new Error(`--roles: "${entry}" has an empty name or role`);
    } else {
      if (!entry) throw new Error(`--roles: "${entry}" has an empty name or role`);
      if (bare) throw new Error('--roles: give at most one bare role (it stands for "*")');
      bare = true;
      key = "*";
      value = entry;
    }
    if (Object.hasOwn(out, key)) throw new Error(`--roles: "${key}" appears twice`);
    out[key] = value;
  }
  return out;
}

/** A table in the CLI short form: the `"*"` role bare first, then `name=role` sorted. */
export function formatRolesArg(table: RoleTable): string {
  const star = own(table, "*");
  const names = Object.keys(table).filter((k) => k !== "*").sort();
  return [...(star ? [star] : []), ...names.map((k) => `${k}=${table[k]}`)].join(",");
}

const andList = (items: readonly string[]) =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** A table in prose: `editor`, or `editor in column and news; reader in every other collection; none in payroll`; `none` for an empty table. */
export function describeRoles(table: RoleTable): string {
  const star = own(table, "*");
  const names = Object.keys(table).filter((k) => k !== "*").sort();
  if (names.length === 0) return star ?? "none";
  const groups = new Map<TableRole, string[]>();
  for (const k of names) if (table[k] !== "visitor") groups.set(table[k], [...(groups.get(table[k]) ?? []), k]);
  const parts = [...groups].sort(([a], [b]) => RANK[b] - RANK[a]).map(([role, ns]) => `${role} in ${andList(ns)}`);
  if (star && star !== "visitor") parts.push(`${star} in every other collection`);
  const none = names.filter((k) => table[k] === "visitor");
  if (none.length) parts.push(`none in ${andList(none)}`);
  return parts.join("; ");
}
