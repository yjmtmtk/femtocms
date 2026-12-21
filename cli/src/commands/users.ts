import { Option, type Command } from "commander";
import type { FemtoClient } from "../client";
import { humanList, print } from "../output";
import { canManageUser, formatRolesArg, parseRolesArg, type RoleTable } from "../../../worker/src/core/roles";
import { clientFor, guarded, isJson, messageOption, rolesOf } from "./shared";

/** A user as the server answers it: one role table (`"*"` for every other collection), the invite permission, and who invited them. */
export interface UserRecord {
  id: string; name: string; roles: Record<string, string>; canInvite: boolean; invitedBy: string | null; createdAt: string; removedAt: string | null;
}

const userPath = (user: string) => `/api/users/${encodeURIComponent(user)}`;
const table = (roles: Record<string, string>) => roles as RoleTable;

/** The answer to --role or --collections (before 0.36.0): the one table form, before any request. */
const FLAGS_MOVED =
  "--role and --collections became --roles in 0.36.0: femtocms users add <name> --roles editor, or --roles news=editor,column=editor (change one with femtocms users update <name> --roles ...)";
/** The answer to a command removed in 0.36.0. */
const commandRemoved = (cmd: string) => `users ${cmd} was removed in 0.36.0: use femtocms users update <name> --roles <table> (or --name <new>)`;

/**
 * Every user the caller may list (removed ones too), each with the number of its active keys; null where the caller cannot
 * manage the user (their keys are not listed to the caller). A delegate's list holds only the users they invited.
 */
export async function usersList(client: FemtoClient): Promise<{ items: (UserRecord & { activeKeys: number | null })[] }> {
  const { items } = await readUsers(client);
  return { items };
}

/** usersList, and the caller (GET /api/me): `users list` names a delegate's own invitees' "invited by" from it. */
async function readUsers(client: FemtoClient): Promise<{ me: { id: string; name: string }; items: (UserRecord & { activeKeys: number | null })[] }> {
  const [me, { items }, keys] = await Promise.all([
    client.request<{ user: { id: string; name: string; roles: Record<string, string>; canInvite: boolean } }>("GET", "/api/me"),
    client.request<{ items: UserRecord[] }>("GET", "/api/users"),
    client.request<{ items: { user: { id: string }; revokedAt: string | null }[] }>("GET", "/api/keys"),
  ]);
  // A Worker older than 0.36.0 answers without role tables: say to upgrade before anything reads them.
  for (const u of [me.user, ...items]) rolesOf(u);
  const active = new Map<string, number>();
  for (const k of keys.items) if (!k.revokedAt) active.set(k.user.id, (active.get(k.user.id) ?? 0) + 1);
  const actor = { id: me.user.id, roles: table(me.user.roles), canInvite: me.user.canInvite };
  return {
    me: { id: me.user.id, name: me.user.name },
    items: items.map((u) => ({
      ...u,
      activeKeys: canManageUser(actor, { id: u.id, roles: table(u.roles), invitedBy: u.invitedBy }) ? (active.get(u.id) ?? 0) : null,
    })),
  };
}

/**
 * Adds a user, or brings back a removed one with the table given. `roles` is the CLI short form (`news=editor,column=editor`,
 * a bare role for `"*"`), parsed before any request; `canInvite` gives the invite permission (a manager or admin does).
 */
export async function usersAdd(client: FemtoClient, name: string, roles: string, canInvite?: boolean): Promise<{ user: UserRecord; restored: boolean }> {
  const body = { name, roles: parseRolesArg(roles), ...(canInvite ? { canInvite: true } : {}) };
  const r = await client.request<{ user: UserRecord; restored: boolean }>("POST", "/api/users", { json: body });
  rolesOf(r.user);
  return r;
}

/**
 * Changes only what is given: the table (replaced whole), the invite permission, independence (an admin's own key clears
 * invitedBy) and the name. The name is sent as typed: the server matches it in any case.
 */
export async function usersUpdate(
  client: FemtoClient, name: string, o: { roles?: string; canInvite?: boolean; independent?: boolean; name?: string },
): Promise<{ user: UserRecord; widerInvitees?: string[] }> {
  const body: { roles?: Record<string, string>; canInvite?: boolean; invitedBy?: null; name?: string } = {};
  if (o.roles !== undefined) body.roles = parseRolesArg(o.roles);
  if (o.canInvite !== undefined) body.canInvite = o.canInvite;
  if (o.independent) body.invitedBy = null;
  if (o.name !== undefined) body.name = o.name;
  if (Object.keys(body).length === 0) throw new Error("Give --roles, --can-invite, --no-can-invite, --independent or --name");
  const r = await client.request<{ user: UserRecord; widerInvitees?: string[] }>("PATCH", userPath(name), { json: body });
  rolesOf(r.user);
  return r;
}

/** Removes the user and revokes their keys, without asking (like MCP remove_user): `users add <name>` brings them back. */
export async function usersRemove(client: FemtoClient, name: string): Promise<{ user: UserRecord }> {
  return client.request("DELETE", userPath(name));
}

/** The flags of before 0.36.0, hidden: given, they are refused with FLAGS_MOVED (they imply --roles so commander does not ask for it first). */
function legacyFlags(cmd: Command): Command {
  return cmd
    .addOption(new Option("--role <role>").hideHelp().implies({ roles: "" }))
    .addOption(new Option("--collections <a,b>").hideHelp().implies({ roles: "" }));
}

const refuseLegacy = (o: { role?: string; collections?: string }) => {
  if (o.role !== undefined || o.collections !== undefined) throw new Error(FLAGS_MOVED);
};

const ROLES_HELP =
  'The role table: news=editor,column=editor, and at most one bare role for every other collection (reader,news=editor; quote \'*=reader\'). Roles: admin, manager (alone), editor, contributor, reader, visitor (takes one collection out), or submitter (named collections only)';

export function registerUsers(program: Command): void {
  const users = program
    .command("users")
    .description("Manage users and their role tables (a manager or admin; a user with the invite permission manages the users they invited)");
  users
    .command("list")
    .description('List users: name, roles, invites (yes or -), invited by, state, number of active keys ("-" when you cannot manage the user), created')
    .action(
      guarded(async (_o: object, cmd: Command) => {
        const { me, items } = await readUsers(clientFor(cmd));
        const result = { items };
        // invitedBy is an id: the name of a user in the list or the caller (a delegate's own invitees), else the id.
        const names = new Map([[me.id, me.name], ...items.map((u) => [u.id, u.name] as [string, string])]);
        print(result, {
          json: isJson(cmd),
          human: () => {
            const rows = result.items.map((u) => [
              u.name, formatRolesArg(table(u.roles)), u.canInvite ? "yes" : "-", u.invitedBy === null ? "-" : (names.get(u.invitedBy) ?? u.invitedBy),
              u.removedAt ? "removed" : "active", u.activeKeys === null ? "-" : String(u.activeKeys), u.createdAt,
            ]);
            return humanList(["name", "roles", "invites", "invited by", "state", "active keys", "created"], rows);
          },
        });
      }),
    );
  messageOption(
    legacyFlags(
      users
        .command("add <name>")
        .description("Add a user, or bring back a removed one with the roles given. No key is created (use keys create)")
        .requiredOption("--roles <table>", ROLES_HELP)
        .option("--can-invite", "Let the user invite people into their own collections, at or below their own role there (a manager or admin gives it)"),
    ),
  )
    .action(
      guarded(async (name: string, o: { roles: string; canInvite?: boolean; role?: string; collections?: string }, cmd: Command) => {
        refuseLegacy(o);
        print(await usersAdd(clientFor(cmd), name, o.roles, o.canInvite), {
          json: isJson(cmd),
          human: (r) => {
            const { user, restored } = r as { user: UserRecord; restored: boolean };
            return `${restored ? "Restored" : "Added"} ${user.name} (${formatRolesArg(table(user.roles))}${user.canInvite ? "; can invite" : ""})`;
          },
        });
      }),
    );
  messageOption(
    legacyFlags(
      users
        .command("update <name>")
        .description("Change a user: the role table (replaced whole), the invite permission, independence, or the name. Only what is given changes")
        .option("--roles <table>", ROLES_HELP)
        .option("--can-invite", "Give the invite permission (a manager or admin does)")
        .option("--no-can-invite", "Take the invite permission away")
        .option("--independent", "Make a user someone invited independent: managers and admins manage them as anyone, and they may get --can-invite (an admin's own key only)")
        .option("--name <new>", "The new name (unique in any case)"),
    ),
  )
    .action(
      guarded(async (
        name: string,
        o: { roles?: string; canInvite?: boolean; independent?: boolean; name?: string; role?: string; collections?: string },
        cmd: Command,
      ) => {
        refuseLegacy(o);
        const result = await usersUpdate(clientFor(cmd), name, { roles: o.roles, canInvite: o.canInvite, independent: o.independent, name: o.name });
        print(result, {
          json: isJson(cmd),
          human: () =>
            `Updated ${result.user.name}: ${formatRolesArg(table(result.user.roles))}` +
            (result.widerInvitees?.length
              ? `\nNow wider than ${result.user.name}: ${result.widerInvitees.join(", ")}. A manager or admin decides whether to narrow them.`
              : ""),
        });
      }),
    );
  // Removed in 0.36.0: hidden, and refused with the command that replaces them (whatever arguments they get).
  for (const removed of ["set-role", "set-collections", "rename"]) {
    users
      .command(removed, { hidden: true })
      .allowUnknownOption()
      .allowExcessArguments()
      .action(
        guarded(async () => {
          throw new Error(commandRemoved(removed));
        }),
      );
  }
  messageOption(
    users
      .command("remove <name>")
      .description("Remove a user and revoke all of their keys (users add <name> brings the user back; keys create issues a new key)")
  )
    .action(
      guarded(async (name: string, _o: object, cmd: Command) => {
        print(await usersRemove(clientFor(cmd), name), {
          json: isJson(cmd),
          human: (r) => `Removed ${(r as { user: UserRecord }).user.name}`,
        });
      }),
    );
}
