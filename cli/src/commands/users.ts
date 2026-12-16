import type { Command } from "commander";
import type { FemtoClient } from "../client";
import { print, table } from "../output";
import { canManageRole, type UserRole } from "../../../worker/src/core/roles";
import { clackPrompter, clientFor, guarded, isJson, type ConfirmOpts } from "./admin";

export interface UserRecord { id: string; name: string; role: string; createdAt: string; removedAt: string | null }

const userPath = (user: string) => `/api/users/${encodeURIComponent(user)}`;

/** Every user (removed ones too), each with the number of its active keys; null where the caller cannot manage the user (their keys are not listed to the caller). */
export async function usersList(client: FemtoClient): Promise<{ items: (UserRecord & { activeKeys: number | null })[] }> {
  const [me, { items }, keys] = await Promise.all([
    client.request<{ user: { role: string } }>("GET", "/api/me"),
    client.request<{ items: UserRecord[] }>("GET", "/api/users"),
    client.request<{ items: { user: { id: string }; revokedAt: string | null }[] }>("GET", "/api/keys"),
  ]);
  const active = new Map<string, number>();
  for (const k of keys.items) if (!k.revokedAt) active.set(k.user.id, (active.get(k.user.id) ?? 0) + 1);
  return {
    items: items.map((u) => ({ ...u, activeKeys: canManageRole(me.user.role as UserRole, u.role as UserRole) ? (active.get(u.id) ?? 0) : null })),
  };
}

export async function usersAdd(client: FemtoClient, name: string, role: string): Promise<{ user: UserRecord; restored: boolean }> {
  return client.request("POST", "/api/users", { json: { name, role } });
}

/** The name is sent as typed: the server matches it in any case. */
export async function usersSetRole(client: FemtoClient, name: string, role: string): Promise<{ user: UserRecord }> {
  return client.request("PATCH", userPath(name), { json: { role } });
}

export async function usersRename(client: FemtoClient, name: string, newName: string): Promise<{ user: UserRecord }> {
  return client.request("PATCH", userPath(name), { json: { name: newName } });
}

/** Removing revokes the user's keys, so it asks first: --yes, else a prompt on a terminal, else an error before any request. */
export async function usersRemove(client: FemtoClient, name: string, opts: ConfirmOpts & { yes?: boolean }): Promise<{ user: UserRecord }> {
  if (!opts.yes) {
    const tty = opts.isTTY ?? process.stdin.isTTY === true;
    if (!tty) throw new Error(`Confirmation required: pass --yes to remove ${name} and revoke their keys`);
    const prompter = opts.prompter ?? clackPrompter;
    const answer = await prompter(`This removes ${name} and revokes all of their keys.\nType the user name to confirm`);
    if (!answer) throw new Error("Cancelled");
    if (answer.trim().toLowerCase() !== name.toLowerCase()) throw new Error("Cancelled: the name does not match");
  }
  return client.request("DELETE", userPath(name));
}

export function registerUsers(program: Command): void {
  const users = program.command("users").description("Manage users and their roles (manager or admin; a manager manages managers, editors and contributors)");
  users
    .command("list")
    .description('List users: name, role, state, number of active keys ("-" when you cannot manage the user), created')
    .action(
      guarded(async (_o: object, cmd: Command) => {
        print(await usersList(clientFor(cmd)), {
          json: isJson(cmd),
          human: (r) => {
            const rows = (r as Awaited<ReturnType<typeof usersList>>).items.map((u) => [
              u.name, u.role, u.removedAt ? "removed" : "active", u.activeKeys === null ? "-" : String(u.activeKeys), u.createdAt,
            ]);
            return rows.length === 0 ? "(none)" : table([["name", "role", "state", "active keys", "created"], ...rows]);
          },
        });
      }),
    );
  users
    .command("add <name>")
    .description("Add a user, or bring back a removed one. No key is created (use keys create)")
    .requiredOption("--role <role>", "admin | manager | editor | contributor | reader")
    .action(
      guarded(async (name: string, o: { role: string }, cmd: Command) => {
        print(await usersAdd(clientFor(cmd), name, o.role), {
          json: isJson(cmd),
          human: (r) => {
            const { user, restored } = r as { user: UserRecord; restored: boolean };
            return `${restored ? "Restored" : "Added"} ${user.name} (${user.role})`;
          },
        });
      }),
    );
  users
    .command("set-role <name> <role>")
    .description("Change a user's role (admin | manager | editor | contributor | reader)")
    .action(
      guarded(async (name: string, role: string, _o: object, cmd: Command) => {
        print(await usersSetRole(clientFor(cmd), name, role), {
          json: isJson(cmd),
          human: (r) => `${(r as { user: UserRecord }).user.name} is now ${(r as { user: UserRecord }).user.role}`,
        });
      }),
    );
  users
    .command("rename <name> <new-name>")
    .description("Rename a user")
    .action(
      guarded(async (name: string, newName: string, _o: object, cmd: Command) => {
        print(await usersRename(clientFor(cmd), name, newName), {
          json: isJson(cmd),
          human: (r) => `Renamed ${name} to ${(r as { user: UserRecord }).user.name}`,
        });
      }),
    );
  users
    .command("remove <name>")
    .description("Remove a user and revoke all of their keys (asks first; pass --yes without a terminal)")
    .option("--yes", "Do not ask for confirmation")
    .action(
      guarded(async (name: string, o: { yes?: boolean }, cmd: Command) => {
        print(await usersRemove(clientFor(cmd), name, o), {
          json: isJson(cmd),
          human: (r) => `Removed ${(r as { user: UserRecord }).user.name}`,
        });
      }),
    );
}
