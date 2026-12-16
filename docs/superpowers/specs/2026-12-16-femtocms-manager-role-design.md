# femtocms: the `manager` role, people from MCP, and a trash without a typed confirmation

Date: 2026-12-16. Status: drafted from the conversation with the owner; builder check folded in (calls marked "my call" below).

## Intent

A web production company (制作会社) builds a femtocms site and delivers it to a client company. Today the delivery has a gap:

1. The production company runs `npx femtocms` / `deploy`. Whoever deploys becomes `u_owner` (always an admin), so the production company holds the root.
2. It designs the collections and pages and enters the first content.
3. At delivery the client's people need keys. An **editor** can write but cannot add people, so every new employee means a request to the production company. An **admin** can add people, but can also change collections, delete media, change the webhook and remove the production company's own users: far more than the client's person in charge should hold.

There is no role in between, so in practice the production company keeps handling "please add this person" requests. That is the problem to remove.

The roles as the owner described them:

- **admin**: the site's administrator, the production company. Everything, as today.
- **manager** (new): the client company's top person in charge. Everything an editor can do, plus adding and removing the client's own people, plus emptying the trash.
- **editor**: the client company's people in charge. As today.
- contributor and reader: unchanged.

`owner` was the owner's working name for the new role. It is taken: `u_owner` already means the user who deployed the site (the production company's undeletable admin). The new role is named **`manager`** (my call; `lead` was the alternative): in English it reads naturally as the person below the site's administrator who looks after the people in charge.

The second goal: the client's top person mostly works through an AI client such as claude.ai, Claude Desktop or ChatGPT, over MCP. Today people and keys are not on MCP at all, so "invite Tanaka-san as an editor and email her" cannot be done from those clients, and the request goes back to the production company. The manager must be able to do this with one sentence to their AI.

Third, decided along the way: **the trash is femtocms's "undo send".** Every delete only moves things to the trash, which keeps them until it is emptied. Emptying it is the deliberate second step, taken by whoever holds the right, on their own responsibility, as in WordPress (one click, no confirmation). The typed site-name confirmation adds nothing for a manager, who has never heard the internal site name, and an AI fills it in from the MCP instructions anyway. It goes, for emptying the trash and for `reset`.

## Goals

- A fifth role, `manager`, between admin and editor.
- A manager adds, removes, re-roles and issues keys (including the invite text) for users whose role is `manager`, `editor` or `contributor`, from the CLI, the HTTP API and MCP alike. One rule everywhere; no MCP-only exception.
- MCP gains people tools for managers and admins: invite (create the user and a key, return the handover text), list, change role, remove.
- A manager may empty the trash.
- Emptying the trash and `reset` need no typed confirmation anywhere (CLI, HTTP, MCP).
- docs/reference.md gains the delivery story: who holds which role from build to handover.

## Non-goals

- No per-key permissions, no custom roles, no per-collection permissions.
- No email sending from femtocms. The AI client sends the handover text with its own tools (Gmail and so on); femtocms holds no email addresses.
- No one-time invite URLs, invite tokens or acceptance pages. The handover text carries the key, exactly as `keys create --invite` does today (discussed and dropped: it only helps with keys lingering in mail and chat logs, which today's invite already accepts, and it adds a page, a table and link-preview pitfalls).
- No delayed or cancellable trash emptying, no "older than N days" rule (discussed and dropped: with AI as the UI no human watches a few-second undo window; the trash already is the undo).
- No change to who can deploy, `destroy`, export, import, or manage collections, the webhook, media deletion or pruning. Those stay admin (deploy/destroy stay with whoever holds the Cloudflare account).
- No change to `u_owner`'s protections.

## Anti-goals (would make this a failure even if it works)

- A manager able to touch an admin or `u_owner` in any way (change role, remove, issue or revoke their keys). The client must never be able to lock the production company out by accident, and must never be able to grant itself admin.
- A manager able to create an admin, directly or by changing a role.
- The CLI and MCP disagreeing about what a manager may do.
- Needing the production company for routine staff changes after delivery (joining, leaving, handing the manager role to a successor).

## Constraints

- Philosophy: very small; remove before add; AI is the UI; AI may do undoable operations; refinement over compatibility before 1.0 (removing the confirmation parameters is fine, with a CHANGELOG line).
- Free plan budgets as in 0.16.0 (50 D1 queries per invocation, 10 ms CPU); these are small user-table operations.
- `users.role` has a SQL `CHECK (role IN ('admin','editor','contributor','reader'))` (worker/migrations/0001_init.sql). Adding `manager` needs a migration (schema version 9). SQLite cannot alter a CHECK in place, so the `users` table is rebuilt; `keys.user_id` references `users(id)`, so the rebuild must keep foreign keys intact on D1 (builder's call how: e.g. `PRAGMA defer_foreign_keys = on` within the migration, or a rebuild order D1 accepts). Older schemas (3–8) upgrade in place as today.
- Export / import: an export can now hold `manager` users; import validates roles against the new list.

## Approaches considered

**How a manager adds people from an AI client** (the decision that shaped the rest):

- A. CLI only (today's model). Smallest and keeps people off MCP. Fails the goal: a manager on claude.ai cannot add anyone, so requests go back to the production company.
- **B. MCP people tools, same mechanism as the CLI invite (chosen).** `invite_user` creates the user and a key and returns the same handover text `keys create --invite` prints. The AI can mail it. The key passes through the AI conversation, as it already does when Claude Code runs the CLI, and through mail, as it already does with today's invite. The real reason people were kept off MCP was prompt injection (a draft telling the AI to mint a key); that is answered by the role check (a manager cannot reach admin) and by MCP's `destructiveHint`, which lets clients ask the human before the call.
- B'. B with one-time invite URLs. Dropped: see Non-goals.
- C. A small "members" web page on the CMS. Safest, but adds a UI to maintain, against "AI is the UI".

**Can a manager create another manager?** Yes (chosen). The only extra power a manager has over an editor is people management and emptying the trash; admins and `u_owner` stay out of reach, so an admin can always repair. Without it, a handover to a successor (the top person leaves) needs the production company: exactly the request this removes.

**Protecting the emptying of the trash.** Options were: keep the site-name confirmation; allow emptying only items trashed 7+ days ago; MCP cannot empty; a Gmail-style delay. All dropped: the trash itself is the undo, emptying is the right holder's responsibility (WordPress does it in one click), and the confirmation only ever guarded against picking the wrong CLI profile.

## The design

### Roles

Order, highest first: `admin` > `manager` > `editor` > `contributor` > `reader`.

| | reader | contributor | editor | manager | admin |
|---|---|---|---|---|---|
| Everything in the editor column today | | | yes | yes | yes |
| Empty the trash | | | | yes | yes |
| List users (names, roles, created, removed) | | | | yes | yes |
| Add a user; change a user's role; remove a user; create, list and revoke keys; invite | | | | users whose role is manager, editor or contributor, and only to one of those roles | all (as today; `u_owner`'s rules unchanged) |
| Collections, export, import, webhook, delete or prune media, restore media or collections from the trash, `reset` | | | | | yes |

- `isStaff` and `canPublish` include `manager`: a manager uses `/mcp`, publishes, edits anything, like an editor.
- A manager acting on a user checks the **target's current role** and the **requested role**: both must be manager, editor or contributor. Readers are out of a manager's reach: a reader is a service account (a website's server, the `femtocms php` render user) that the production company sets up, and removing it would silently break the site. An admin or `u_owner` as target is `forbidden` with a hint ("Only an admin can change an admin. Ask the site's administrator."). Asking for `admin` is `forbidden` with a hint naming the roles a manager may give.
- A manager may act on themselves (rotate their own key, step down to editor, remove themselves). No "last manager" guard: the admins can always restore.
- `keys list` for a manager shows only the keys of users they may manage; `keys list <user>` naming a user out of reach is `forbidden`. `users list` shows everyone, admins and readers included, so the client can see who has access to its site; the CLI's key-count column shows `-` for users the caller cannot manage.
- Restoring a removed user (by `users add` or `invite_user` with their name) counts as acting on that user: a manager cannot restore a removed admin or reader.
- The role checks must hold under races: a manager's UPDATE, key INSERT and key revoke carry the target-role condition in SQL (e.g. `AND role IN ('manager','editor','contributor') AND id != 'u_owner'`), and an unchanged row answers `forbidden`, as the codebase does elsewhere with conditional writes.
- OAuth child keys (claude.ai / ChatGPT connectors) work for managers as for other staff.
- The hint texts that today say "Ask an admin" for things a manager can now do (people, emptying the trash) say "Ask a manager or admin". Hints about things only admins do keep "admin".

### MCP

- Managers see the editor's tools plus `empty_trash` and the people tools below. Admins see everything they see today plus the people tools.
- The instructions text gains a manager variant (one fixed text per role, as today), first line naming the caller as today. It says what a manager may do with people, and that emptying the trash is permanent and needs no confirmation, so the AI should only do it when the person asked for it.
- New tools (all `destructiveHint` except `list_users`):
  - `list_users` → users with id, name, role, createdAt, removedAt (removed users included, marked).
  - `invite_user { user, role?, label?, website?, replace? }` (`user` is a name or id, as in the CLI) → `role` defaults to `editor`. Checks run before anything is written (role allowed for the caller; reader → `bad_request`; role conflict for an existing active user; target in reach), so a refused invite leaves no user behind. Creates the user when the name is new, restores a removed user of that name (as `users add` does), or uses the active user of that name (a re-invite after a lost key). Then creates a key, and returns `{ user, keyId, message }` where `message` is the same handover text as `keys create --invite` (with `website` added the same way). `replace: true` revokes the user's other keys (rotation). Re-inviting an active user never changes their role; a different `role` for an existing active user is `conflict` with a hint to use `update_user`. A reader cannot get an invite (as today, readers cannot connect): `bad_request` with today's hint.
  - `update_user { id or name, role?, name? }` → rename and/or change role, under the role rules above.
  - `remove_user { id or name }` → removes the user and revokes all their keys (as `users remove` does today). Undo: `invite_user` with the same name restores them (with a new key).
- The reference's sentence "There are no tools for users and keys…" changes: people tools exist for managers and admins; the webhook stays off MCP (it sends requests to a URL of its choosing). Key listing and revoking single keys stay CLI/HTTP only.

### CLI and HTTP

- `users add|list|update|remove` and `keys create|list|revoke` accept a manager key under the same rules (the checks live in the core, so CLI and HTTP follow).
- `femtocms users add <name> --role manager` is valid; help texts and the role lists include `manager`.
- `trash empty`: no `--confirm`, no prompt. It prints what it deleted. HTTP `DELETE /api/trash` needs no `confirm` query (a request that still sends one simply succeeds). MCP `empty_trash` takes no `confirm`.
- `reset` (`POST /api/reset`, used by `destroy`): no `confirm`. It only moves things to the trash. `destroy` keeps sending `confirm`, because it must still work against an older site whose Worker requires it; the new Worker ignores it.
- `requireConfirm`, the CLI's `resolveConfirm` and the `confirmation_required` error code go (only `trash empty`, `emptyTrash` and `resetSite` use them); `users remove`'s own prompt stays. Stale text goes too (deploy-local's "Site name (used for --confirm in trash empty)", the reference's site-name paragraph in the trash section).

### Docs

- docs/reference.md "Users and roles": the table above, the manager rules, and a short **"From build to handover"** story: the production company deploys (it is `u_owner` and admin), builds, then at delivery adds the client's top person as `manager` and sends the invite; from then on the manager adds and removes the client's people (from their AI: "invite Tanaka-san as an editor and email her the invite"), hands the manager role to a successor, and empties the trash when they choose. The production company keeps admin for structure.
- The MCP tools table, the trash section (no confirmation; the trash is the undo), CHANGELOG `## Unreleased` (new role; MCP people tools; confirmation removed from `trash empty`, `empty_trash`, `DELETE /api/trash`, `POST /api/reset`: scripts passing `--confirm` must drop it; schema 9).
- The handover text moves from the CLI (cli/src/commands/handover.ts) to a pure module the Worker can import (beside `roles.ts`), so MCP returns exactly the CLI's text; it gains a manager line and the editor line stops saying users and keys stay with an admin. No local-site warning on MCP (the 127.0.0.1 URL shows it).
- Every user-facing role list ("editor or admin", "contributor, editor or admin") names manager where a manager qualifies: access.ts messages, MCP instructions, the OAuth page, README.md's role list, the reference.
- The MCP `instructions()` builder and the tool registration are restructured for five roles, not patched with one more boolean; the comment that says user and key tools are deliberately absent is rewritten with the new reason.
- Schema version 9 in `SCHEMA_VERSION`, the reference's "Schema version" section (3–8 upgrade in place) and the tests that pin 8.
- `femtocms guide` has no onboarding topic; nothing is added there.

## Left to the builder

- The schema-9 migration mechanics on D1: rebuild with `PRAGMA defer_foreign_keys = on`, create `users_new` → copy → `DROP TABLE users` → `ALTER TABLE users_new RENAME TO users` (never rename the old table first: that rewrites `keys`' reference); keep `COLLATE NOCASE` and `UNIQUE`. It relies on a migration file being applied atomically (the local runner batches each file; check on real D1 that a failure leaves the old table). The upgrade estimate is tiny (one row per user).
- Where the role-order helper lives (`roles.ts` is pure and shared with the CLI; a `roleRank` or `canManageRole(actor, target)` there is natural).
- Whether `--confirm` on `trash empty` becomes an unknown-option error or is accepted and ignored for one release (refinement over compatibility allows the error; pick one and say it in the CHANGELOG).
- Exact hint and instruction wording, in the project's style.
- Test layout, following the existing role tests (access, users, keys, mcp role tool lists, transfer role validation).

## Calls made after the builder check (mine)

- Readers are out of a manager's reach (service accounts the production company sets up).
- A manager cannot restore a removed admin or reader.
- Role checks are race-safe conditional writes.
- `destroy` keeps sending `confirm` for older sites.
- The handover text moves into a shared pure module.
- All user-facing role lists name manager where it qualifies; `femtocms guide` gets nothing.
