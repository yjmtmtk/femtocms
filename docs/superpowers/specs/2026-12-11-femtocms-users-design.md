# femtocms: users and keys (0.4.0) — design

2026-12-11. Base: femtocms 0.3.0 (main, 566e674). To be released as 0.4.0.
This design supersedes the branch `feat/key-name-warnings` (the 0.3.1 same-name warnings), which is not merged.

## 1. Why

In 0.3.0 a person exists only as the **name of a key**. A key carries its role and its permissions. Every
"who" in the database is that name as a string: an entry's `created_by` and `updated_by`, and a revision's `authored_by` and `replaced_by`.
That arrangement is already straining:

- Two keys that happen to share a name are treated as one person. 0.3.1 had to add warnings to paper over this.
  The warnings are only a symptom: identity should be defined in one place and be unique.
- A person's rights cannot be changed. Making Hanako an editor means creating a new key and revoking the old one,
  because the rights live on the key, not on her.
- A person cannot be renamed. Ownership and history point at the name string, so a rename cuts every link.
- The five-permission model (`write_drafts`, `edit_others`, `publish`, `edit_published`, `upload_media`, plus
  `--allow` and `--deny`) creates 31 combinations. That combinatorics runs through the MCP tool registration, the MCP instructions, the invite
  text, the OpenAPI wording and the tests. It includes combinations nobody needs, such as "can publish but cannot edit drafts".
- `invite` is a second verb for "make a user and give them a key". It has its own rules that overlap with `keys create`.

femtocms is the owner's own experiment. It is public on GitHub and npm only so that real-world installs and AI use
can be tested. Compatibility does not matter, and the owner prefers a cleaner, simpler design. This release
therefore also removes the leftovers from 0.1.0 and resets the database schema to a single file.

**femtocms stays very small. Removing a feature is preferred over adding one.**

**Who does what:** an AI may run any technical operation that can be undone, including `deploy`, `upgrade` and `destroy`.
What goes public is the owner's decision, so publishing an entry still waits for the person's approval of the preview.
Only two steps need a person: the first Cloudflare sign-in (browser approval) and enabling R2 (a payment method in the dashboard).

## 2. Owner's decisions (binding)

1. **Users and keys are separate.** A user is a person, or a service such as a website's server. It has a name and a role.
   A key is only a credential, and it belongs to one user.
2. **Four fixed roles**: `admin`, `editor`, `contributor`, `reader`. There are no per-key permissions and no `--allow`/`--deny`.
   The five-permission model is removed entirely. The roles follow the WordPress ideas, with the differences noted in §4.2.
3. Ownership (`created_by`), `updated_by`, and a revision's `authored_by`/`replaced_by` store the **user id**.
   Renaming a user changes only what is displayed.
4. **Plain CRUD verbs, and no `invite` command.**
   - `users add | list | set-role | rename | remove`
   - `keys create <user> [--invite] [--replace]`
   - `keys list [user]`
   - `keys revoke <id>`

   `keys create` prints the key. With `--invite` it prints the key-bearing handover message instead: 0.3.0's invite text, adapted to roles.
   `--replace` revokes the user's other keys.
   `keys create` for an unknown user is an error with the hint "run users add <name> --role ... first"; it never creates a user.
   HTTP and MCP mirror this shape (add a user; create a key for a user). The handover message is CLI-only,
   because the plaintext key exists only at the moment it is created.
5. A role change applies to all of the user's keys at once. Removing a user revokes all of their keys and keeps their records and history.
6. **The owner is a fixed, protected admin.**
   - Its id is fixed as `u_owner`, and its initial name is `owner`. It can be renamed.
   - It cannot be removed or demoted, and its last active key cannot be revoked.
   - This replaces any general last-admin logic: other admins are ordinary and can be removed or demoted freely.
   - Bootstrap finds the owner **by id**, never by name, and inserts it only when absent.
7. **Export includes users and key hashes.** Import upserts users by id and inserts keys by id and hash, ignoring duplicates.
   Old keys, including the owner's MCP key, keep working after a rebuild.
   Export files are therefore credential-adjacent and must be kept private. The hashes cannot be reversed into keys.
8. **Adding the name of a removed user revives that user.** It clears `removed_at` and applies the given role.
   Their old drafts and history are theirs again, and the output says the user was restored.
9. **`login` accepts any role.** It verifies the key with `GET /api/me`, so teammates can use the CLI with their own keys.
10. The schema is squashed into one file (`0001`). A **schema version** is stored in the database. `dev`, `deploy` and `upgrade`
    check it, and on a mismatch they stop and print the local-first rebuild procedure (§4.9). There is no compatibility code anywhere.
11. The 0.1.0 leftovers go:
    - the `init` command (the only path is `dev` → `deploy`);
    - the cleanup of 0.1.0's wrangler `sites/` directory in `destroy`;
    - the "0.1.0 shape" handling and its comments.

    `upgrade` stays.
11a. **No automatic backup before `destroy`.** The confirmation text gains two lines, with the real profile name. It is shown both
    when a person confirms at a terminal and when `destroy` refuses to run without a terminal and without `--confirm`:
    "This deletes the site and all its content (entries, media, users, keys)."
    "To keep the content, run `femtocms export --profile <name>` first."
11b. **Removals for a smaller core** (approved after an inventory of the 0.3.0 surface; details in §4.13):
    OpenAPI; most embed.js options (one pager mode, `more`, stays); the CORS allow-list; the edge cache and `deploy --domain`;
    merge import (import works only into an empty site); the `reset` CLI command and the
    MCP tools `reset_site`, `export_data` and `import_data`; single-item permanent delete; the `femtocms.json` project file;
    and the MCP user/key tools this spec first proposed. Kept on purpose: preview inside the real page (`?preview=` and `--ttl`),
    `single` collections, collection trash, `check`, `guide`, `--preset`.
12. The version is 0.4.0. These stay as they are:
    - no UI and no login;
    - key-based access over MCP, CLI and HTTP;
    - review requests, revisions and preview tokens;
    - `guide`, `check` and `--preset`.

## 3. Goals, non-goals, anti-goals

Goals
- An admin manages people, not key strings. They can add a user with a role, change the role, rename, remove or revive a user,
  and give a user one or more keys.
- "Own draft" means "created by this user", whichever of the user's keys was used, before or after a rename.
- Every permission check reads as a role check, with four roles to reason about instead of 31 combinations.
- A teammate is onboarded with two commands: `users add hanako --role contributor`, then `keys create hanako --invite`.
  Rotating her key is `keys create hanako --invite --replace`.
- A rebuild of a site (§4.9) keeps the content. From a 0.4 or later site it also keeps the users and the existing keys; a 0.3.x site has none to carry.
- A site created by 0.3.x, or a local `.femtocms/` from 0.3.x, is detected and refused, with the rebuild steps printed. It is never half-migrated.

Non-goals
- Login, passwords, sessions, or any UI. A user authenticates only with a key.
- Per-collection rights, such as "can only write news".
- An Author role that publishes only its own entries.
- Key expiry.
- Exporting revisions. A rebuild starts entry history afresh. (my call)
- Managing users or keys over MCP. Users and keys are managed only through the CLI and the HTTP API (§4.8).
- A migration path for 0.3.x data in place. The path is the rebuild procedure.

Anti-goals (failure even if it "works")
- A contributor or reader changing what the public site shows, by any path:
  trash or restore, revision restore, review request, single-collection `PUT`, media.
- Two users with one name, or a key without a user.
- A site without its owner, or with an owner that cannot sign in.
- `dev`, `deploy` or `upgrade` running a new Worker on an old database without saying so.
- Bringing back permission flags or per-key overrides "just in case".

## 4. Decisions

### 4.1 Data model (the whole `0001_init.sql`)

The single migration file creates the full schema. Tables not mentioned are unchanged from 0.3.0
(`collections`, `media`, and `settings` keep their columns).

```sql
CREATE TABLE users (
  id TEXT PRIMARY KEY,                                   -- "u_owner" for the owner, else newId("u")
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','editor','contributor','reader')),
  created_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE TABLE keys (
  id TEXT PRIMARY KEY,                                   -- "k_..."
  user_id TEXT NOT NULL REFERENCES users(id),
  hash TEXT NOT NULL UNIQUE,                             -- SHA-256 of the plaintext key
  prefix TEXT NOT NULL,                                  -- first 16 characters, for recognition
  created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
);
CREATE INDEX keys_user ON keys(user_id);

CREATE TABLE entries (
  id TEXT PRIMARY KEY, collection_id TEXT NOT NULL REFERENCES collections(id),
  slug TEXT, status TEXT NOT NULL CHECK (status IN ('draft','published')),
  data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT,
  deleted_at TEXT, trashed_with TEXT,
  created_by TEXT, updated_by TEXT,                      -- user ids; NULL = nobody's
  review_requested_at TEXT
);
-- entries_slug, entries_list: as in 0.3.0
CREATE TABLE entry_revisions (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL,
  slug TEXT, status TEXT NOT NULL CHECK (status IN ('draft','published')),
  data TEXT NOT NULL, published_at TEXT,
  authored_by TEXT, replaced_by TEXT,                    -- user ids
  replaced_at TEXT NOT NULL
);
-- entry_revisions_entry: as in 0.3.0

INSERT INTO settings (key, value) VALUES ('schema_version', '1');
```

- `api_keys` is gone; `keys` replaces it.
- Names are unique **case-insensitively**, so `Hana` and `hana` are one name. (my call)
  They follow today's key-name rules: trimmed, 1–100 characters, no control characters.
- A removed user keeps its row and its name, so history still shows who did what, and the user can be revived (§4.6).
- `created_by`, `updated_by`, `authored_by` and `replaced_by` have no foreign key, because revisions and imported entries may name
  a user that does not exist. They hold user ids or NULL.
- `schema_version` starts at `1` for this new baseline and is a plain integer. (my call: number and policy)
  While femtocms is experimental, a schema change edits `0001_init.sql` in place and bumps the number in it and in the code.
  The number in the code is one constant, `SCHEMA_VERSION`.

### 4.2 Roles

| | reader | contributor | editor | admin |
|---|---|---|---|---|
| Read published entries, public and private collections | ✓ | ✓ | ✓ | ✓ |
| Read drafts, review requests, media list, trash, revisions; create preview URLs | | ✓ | ✓ | ✓ |
| Use `/mcp` | | ✓ | ✓ | ✓ |
| Create a draft | | ✓ | ✓ | ✓ |
| Create an entry as published | | | ✓ | ✓ |
| Edit, trash or restore a draft; request or withdraw review | | own only | any | any |
| Edit a published entry; publish or unpublish; trash or restore a published entry | | | ✓ | ✓ |
| Restore a revision | | same rule as editing the entry in its current state | ✓ | ✓ |
| Upload media (with its alt text) | | ✓ | ✓ | ✓ |
| Change the alt text of existing media (final review ruling: alt is public) | | | ✓ | ✓ |
| Delete media, empty the trash | | | | ✓ |
| Collections, users, keys, export, import, reset | | | | ✓ |

- "Own" means `created_by = caller's user id`. An entry whose `created_by` is NULL belongs to nobody.
- A `single` collection's `PUT` follows the create rule when the entry does not exist yet and the edit rule when it does, as today.
- Three differences from WordPress, unchanged from 0.3.0:
  - a contributor can upload media;
  - there is no Author role;
  - only an admin deletes for good, and the trash never empties itself.

  0.3.0 had a fourth difference, per-key permission overrides, and it is gone.
- `reader` replaces the old read key. It is for a website's server reading non-public collections. Readers never see drafts and get 403 on `/mcp`.
- The binding rule from 0.3.0 still holds: **readers and contributors can never change what the public site shows, by any path.**

### 4.3 Who did it

- The request context carries the caller as `ctx.user: { id, name, role } | null`. It replaces `ctx.key`, and the role type becomes
  `"public" | "reader" | "contributor" | "editor" | "admin"`.
- Writes store `ctx.user.id` where 0.3.0 stored `ctx.key.name`.
- The API and MCP present `createdBy`, `updatedBy`, `authoredBy` and `replacedBy` as the user's **current name**.
  The name is resolved with a join on `users` at read time. The field is null when the user is unknown. (my call)
- Who can see these fields is unchanged: contributors, editors and admins, the roles that can see drafts.

### 4.4 The owner

- The owner is the user with id `u_owner`. Its role is always `admin`, and it is never removed.
- These operations fail with `conflict` and a hint:
  - changing the owner's role;
  - removing the owner;
  - revoking the owner's last active key (`keys create owner --replace` is the way to rotate it);
  - importing data that would demote or remove the owner (§4.7 forces it back).
- The "last active key" guard is one conditional statement, so two concurrent revokes cannot both succeed. It follows 0.3.0's `revokeKey` pattern.
- Only the owner creates or revokes the owner's keys; anyone else (another admin) gets `forbidden` with a hint, so no admin can lock the
  owner out. (final review ruling)
- Other admins are ordinary users. They can be demoted or removed freely, because the owner always remains.
- The owner can be renamed like anyone else.

### 4.5 Keys and bootstrap

- **All keys share one prefix: `fcms_` + 32 alphanumeric characters.** The role lives on the user and can change, so the key must not encode it.
  `KEY_RE = /^fcms_[0-9a-zA-Z]{32}$/`. Only the hash and the first 16 characters are stored, as today.
- A key resolves to its user when `keys.revoked_at IS NULL AND users.removed_at IS NULL`. A key of a removed user is rejected like
  an unknown key (`unauthorized`), even though removal also revokes it, so the two checks back each other up.
- `last_used_at` bookkeeping is unchanged.
- **Key label (owner's decision, 2026-12-11).** A key may carry an optional `label` naming what uses it (`claude-code`, `cursor`,
  `site-server`), so a person running several AI agents can tell their keys apart and revoke the right one.
  - Column `keys.label TEXT` (NULL = none). Trimmed; empty means NULL; at most 64 characters; no control characters
    (otherwise `validation_error`). Not unique.
  - `POST /api/users/:user/keys` accepts `label`; every key object in responses (`GET /api/keys`, the create response) has `label`.
  - Export/import carry `label` (optional in the file; absent = NULL).
  - CLI: `keys create <user> [--label <text>]`; `keys list` shows a `label` column after `user`.
  - Keys made by bootstrap (`dev`, `deploy`) get no label. A label is never part of authentication or authorship.
- **Bootstrap** is `bootstrapSql(plainKey, nowIso)`, one batch of SQL, and it never contains the plaintext key:
  1. `INSERT OR IGNORE` the user `u_owner` with name `owner` and role `admin`. An existing owner keeps its name.
  2. `INSERT OR IGNORE` a key for `u_owner`, keyed by the unique hash.

  It never looks a user up by name. In both `dev` and `deploy` the bootstrap runs before any import is possible, so another user
  called `owner` cannot exist when the owner is first inserted. If it ever does, the bootstrap fails with a clear error instead of
  picking another name.
- **User id prefix:** users use `u_` (`newId("u")`), and the owner is `u_owner`. `m_` is already taken by media ids.
- **dev**:
  1. Run the bootstrap with the key in `.femtocms/local.json`.
  2. Then check that this key is an active key of `u_owner`, by reading the `keys` row by hash.
  3. If it is not (it was revoked, or the database was replaced by an import), generate a new key, run the bootstrap with it,
     rewrite `local.json`, and say so in the summary.
- **deploy**:
  1. Check the saved profile key with `GET /api/me`. It counts only if the response is `user.id === "u_owner"`.
  2. Otherwise, generate a new owner key, register it through the bootstrap SQL, and save it in the profile.
     A new key prints the MCP setup line again, as today.

### 4.6 HTTP API

| Method and path | Who | What |
|---|---|---|
| `GET /api/me` | any key | `{ user: { id, name, role } }`. 401 without a valid key |
| `GET /api/users` | admin | Users, newest first, removed ones included: `id, name, role, createdAt, removedAt` |
| `POST /api/users` | admin | `{ name, role }` → `{ user, restored }`. See the rules below this table |
| `PATCH /api/users/:user` | admin | `{ name?, role? }`. The owner's role cannot change |
| `DELETE /api/users/:user` | admin | Remove: sets `removed_at` and revokes all keys in one batch. The owner cannot be removed. Idempotent |
| `GET /api/keys[?user=:user]` | admin | Keys, newest first, revoked ones included: `id, user (id and name), prefix, createdAt, lastUsedAt, revokedAt`. Never hashes |
| `POST /api/users/:user/keys` | admin | `{ replace?: boolean }` → `{ key, info }`. With `replace`, the user's other active keys are revoked in the same batch |
| `DELETE /api/keys/:id` | admin | Revoke one key. The owner's last active key is refused |

Rules for `POST /api/users`:
- A new name creates the user, and `restored` is false.
- The name of a removed user revives that user: it clears `removed_at`, applies the given role, and returns `restored: true`.
- The name of an active user is a `conflict`. Its hint names the role change, `users set-role`.

Other rules:
- `:user` accepts a user id (`u_...`) or a name, the way entries accept an id or a slug. (my call)
  Because of that, a user name cannot start with `u_` (any case): `validation_failed` with a hint. (final review ruling)
- Creating a key for a removed or unknown user returns `not_found`. The hint is "run users add <name> --role ... first",
  which also revives a removed user.
- `users` and `me` join the reserved collection names (`RESERVED_COLLECTION_NAMES`), because they are now paths under `/api/`,
  and `openapi.json` leaves the list (§4.13). `members` stays free for content, such as a team page.

### 4.7 Export and import

- The export format stays `femtocms-export`, version 1. Users, keys and authorship are new, **optional** fields. (my call)
  A file exported from a 0.3.x site has none of them and still imports as content only. This is no compatibility code:
  absent optional fields are simply not written.
  - `users: [{ id, name, role, createdAt, removedAt }]`
  - `keys: [{ id, userId, hash, prefix, createdAt, revokedAt }]`. `lastUsedAt` is not exported.
  - Entries carry `createdBy`, `updatedBy` (user ids) and `reviewRequested`, so ownership and pending reviews survive a rebuild. (my call)
- **Import** stays admin-only and all-or-nothing, and works **only into an empty site** (§4.13): no collections, no media and no
  trash items. Users and keys may exist, since every new site already has its owner. A non-empty target is refused with a hint.
  - Users are upserted by id: name, role and `removedAt` come from the file.
    The owner (`u_owner`) always stays an admin and is never removed, whatever the file says.
    A name that belongs to a different id on the target is a validation error that names both. (my call)
  - Keys are inserted by id with `INSERT OR IGNORE`. A key whose id or hash already exists is skipped, so a key never changes owner through an import.
    A key whose `userId` is neither in the file nor on the target is a validation error.
  - Entries keep `createdBy` and `updatedBy` from the file when present. Otherwise the 0.3.0 behaviour applies:
    `created_by` is NULL for new entries, and `updated_by` is the importer.
- **The export file is credential-adjacent.** Key hashes cannot be reversed into keys. But anyone who imports the file into a site they
  control makes all of those keys valid on that site, and the file holds every user's name and role.
  The reference and the `export` command's output say to keep the file private. (my call: the CLI prints a one-line notice after export)
- `deploy`'s first transfer from local to production uses export and import, so it now carries the users and keys too.
  A teammate's key made locally then works in production. A teammate's key made in production also survives a rebuild.
  The transfer leaves out the local owner key (`local.json`'s key, printed on every `dev` start): production keeps its own owner key
  from `deploy`. (final review ruling)
- A file with nothing to write (no collections, entries, media, users or keys) is `validation_failed` with a hint, instead of D1's
  "No SQL statements". `data.json` is written with mode 0600.

### 4.8 MCP

- `/mcp` accepts contributor, editor and admin keys. Readers get 403, as read keys do today.
- Tools are registered by role, so each role sees exactly the tools it may use. The same core checks still run inside every tool.
- The instructions are one fixed text per role (three texts), not assembled from permission flags.
  They keep 0.3.0's workflow: draft, then a preview link and human approval, then `request_review` for contributors or publish for editors.
  The first line names the caller: `You are connected as "hanako" (contributor) on "<site>".` (my call)
- **No user or key tools.** The admin tools `create_key`, `list_keys` and `revoke_key` are removed, and nothing replaces them:
  users and keys are managed only through the CLI and the HTTP API. Reason: an admin MCP session that a prompt injection
  takes over cannot mint keys or add users. Every admin session also carries fewer tools.
- Also removed from MCP (§4.13): `reset_site`, `export_data`, `import_data` and `delete_permanently`.

### 4.9 Schema version check and the rebuild procedure

- `dev`, `deploy` and `upgrade` read `settings.schema_version` from the database they are about to use, **before** applying migrations.
  - `deploy` checks the **local** database first, before it provisions anything in production. It then checks the production database
    before it applies migrations there.
  - `upgrade` checks the production database.
  - Local databases are read through `cf d1 ... --local`, and remote ones through `cf d1` pinned to the site's account.
    The builder picks the exact command and the output parsing.
- Outcomes:
  - **No tables yet**, a new database: continue.
  - **`schema_version` equals `SCHEMA_VERSION`**: continue. Applying migrations is then a no-op.
  - **Anything else**: stop before changing anything, and print the procedure below.
    This covers an `entries` table without `schema_version`, which means a 0.3.x site, and a different version number.
- **Rebuild procedure (local-first)**, printed with the real profile and folder names filled in:
  1. `femtocms export --out <dir>` — export production while the old version still serves it
  2. `femtocms destroy` — remove the production site
  3. `femtocms dev --reset` — recreate the local database with the new schema. It keeps `local.json`'s port and production link,
     clears its transfer mark, and issues a new owner key if needed (§4.5).
  4. `femtocms --local import <dir>` — load the exported site into the local site
  5. `femtocms deploy` — create production again and move the local content there

  For a site without a local folder, run `femtocms dev` in an empty folder first, and use that folder for steps 3–5.
  When only the local database is outdated, steps 1, 2 and 5 are not needed.
  To keep local content in that case, run `femtocms --local export --out <dir>` with the old version first.
  `deploy` gets no new mode.
- What the printed text says (final review fixes):
  - Content (collections, entries, media) is kept. Users and keys are not carried from a 0.3.x site (its export has none, and its keys
    do not match `KEY_RE`): the owner gets a new key from `dev`/`deploy`, and teammates need new keys (`users add`, `keys create --invite`).
  - Export paths are under `<folder>/.femtocms/` (`<profile>-export`, `local-export`), which git-ignores itself and survives
    `dev --reset`. Without a local folder the steps run in a new empty folder and export to `./<profile>-export`.
  - **Both databases outdated** (the usual 0.3.x project): the local procedure, when a production is linked or named, says to follow only
    the production procedure if production is outdated too (`femtocms --profile <p> upgrade` prints it and changes nothing).
    The production procedure says that step 3 loses content that exists only in the local site, and gives the old-version
    `femtocms --local export --out <folder>/.femtocms/local-export` to keep a copy. Text only; no new logic.
- The check does not live in the Worker, because every schema change reaches a database through these three commands. (my call)
- The check is needed because D1 remembers applied migrations **by file name**. An edited `0001_init.sql` would never be applied again,
  and a new Worker would run on the old tables without any message. This check turns "no compatibility" into "fails loudly".
- `export` and `destroy` keep working against an older site, because they use only HTTP and `cf`.
  The CLI must not reject an old-format key (`fcms_admin_...`) before sending it. (my call)

### 4.10 CLI

| Command | What |
|---|---|
| `users list` | One row per user: name, role, state (active or removed), number of active keys, created |
| `users add <name> --role <admin\|editor\|contributor\|reader>` | Adds the user, or revives a removed one ("Restored hanako (contributor)"). It prints no key |
| `users set-role <name> <role>` | Changes the role |
| `users rename <name> <new-name>` | Renames |
| `users remove <name>` | Removes the user and revokes its keys, after a confirmation prompt. Non-interactive use needs `--yes`. (my call) |
| `keys create <user> [--invite] [--replace]` | Prints the new key once. With `--invite`, prints the handover message instead. With `--replace`, revokes the user's other keys |
| `keys list [user]` | id, user, prefix, created, last used, state |
| `keys revoke <id>` | Unchanged |
| `dev --reset` | See §4.9 |
| `login --url --key` | Verifies with `GET /api/me`, accepts any role, and prints the user name and role |

The handover message from `keys create --invite` (the owner's decision of 2026-12-11, replacing the earlier text adapted from 0.3.0's invite):
- It is a short, client-neutral note. It does not favour Claude Code or MCP: the receiving AI picks MCP, the HTTP API or the CLI from the docs.
  Everything the AI can discover through the API (collections, fields, its own role details) is not in the message, so `--invite` no longer reads `GET /api/collections`.
  ```
  You have a key for the femtocms CMS "<site>", as <name> (<role>).
  CMS:     <cms url>
  Website: <website url>   (its pages show the CMS content)
  Key:     <key>
  How to use it (MCP, HTTP API or CLI; use what your environment supports):
    https://unpkg.com/femtocms@<version>/docs/reference.md
  <role line>
  Keep this key private.
  ```
  `<site>` is the `site` field of `GET /`, `<cms url>` is the profile's base URL, `<version>` is the package's own version, and `<name>` is printed as stored.
  The Website line is left out without `--website`.
  The role line is one of:
  - contributor: `Contributors write drafts and request a review; an editor or the owner publishes.`
  - editor: `Editors write, publish and unpublish entries; collections, users and keys stay with an admin.`
  - admin: `Admins can change everything, including collections, users and keys.`
- `--website <url>` is only meaningful with `--invite` (with it but without `--invite` it is an error: "--website is only used with --invite"). It accepts only absolute http(s) URLs, is checked before any request and is not stored anywhere.
- For a reader, `--invite` is an error, because readers cannot use MCP. Its hint says to use the key in a server and read through the HTTP API. (my call)
- It contains only the new key. It warns when the connection is the local site, which a teammate cannot reach.
  With `--json`, the output is `{ key, info, message }`.

Removed:
- `init`;
- `invite`;
- `reset`, `trash delete <id>`, `import --replace/--confirm`, `deploy --domain`, `deploy/upgrade --cors-origins` (§4.13);
- `keys create --name/--role/--allow/--deny`;
- `keys list`'s permission and kind columns.

### 4.11 Removals (0.1.0 leftovers and the permission model)

- `init`: the command, `runInit`, `InitOpts`, and `provision`'s `makeCurrent` option, which only `init` used.
  Every message that says "run femtocms init" now points to `femtocms dev` and `femtocms deploy`. These include:
  - `siteOf`'s errors;
  - "No site is configured. Run femtocms init or femtocms login";
  - the `--confirm` hints in admin.ts;
  - comments in deploy-local.ts.
- `invite`: the command and its file. The message builder moves to the code behind `keys create --invite`.
- `sitesDir()`, and the `rmSync` in `destroy` that removes 0.1.0's per-site wrangler config.
- The "0.1.0 shape" comments, and `upgrade`'s note that it "works on sites saved by 0.1.0 too".
- Migrations `0002_member_keys.sql` and `0003_entry_revisions.sql`. Their content moves into `0001_init.sql`.
- `worker/src/core/permissions.ts`.
  A small shared pure module replaces it: the role type, the role list, and the helpers the access checks need,
  such as `canSeeDrafts(role)`, `canPublish(role)` and `isStaff(role)`.
- `keyKind`, and everything that prints "custom".
- The 0.3.1 same-name warnings branch is not merged. Unique user names make it unnecessary.

### 4.13 Removals for a smaller core

femtocms stays very small, and removing a feature is preferred over adding one. These go in 0.4.0:

1. **OpenAPI**: `/api/openapi.json`, `openapi*.ts`, the `openapi` URL in `GET /`, and every mention in docs, MCP instructions
   and hints. `GET /api/collections/:name` is the way to learn a collection's shape.
2. **embed.js options**: one pager mode stays, `more` (with `data-more-label`). Gone: `data-pager="pages"`, `data-page-param`,
   the prev/next labels, the built-in prev/next (`data-prevnext`), `<template data-pager>`, `<template data-prevnext>`,
   `<template data-empty>`, `<template data-error>`, `data-heading` and `data-param` (the article is always found by `slug`).
   The `data-empty` text attribute stays. `guide news` and `check` follow; the guide's HTML must still pass `check`.
3. **The CORS allow-list**: `--cors-origins`, `CORS_ORIGINS` and `profile.site.corsOrigins`. Every origin is allowed; keys are
   bearer tokens, not cookies.
4. **The edge cache and `deploy --domain`**: the Cache API branch, `content_version` and every version-bump write, `checkDomain`,
   and `domains` in the build output. Public responses keep `max-age=60` and the ETag. The docs say custom domains are added in
   the Cloudflare dashboard.
5. **Merge import**: no merge, no `--replace`/`--confirm` (`mode`/`confirm` in the API), no revisions on import. Import is refused
   unless the target is empty (§4.7). The deploy transfer and the rebuild procedure already target empty sites; deploy's by-hand
   merge instructions become "destroy, then deploy again".
6. *Reverted by user decision:* the `reference` field type and `expand` stay, as in 0.3, because femtocms must also work as a
   general-purpose CMS. Import into an empty site accepts reference fields whose collection is in the same import.
7. **`reset`**: the CLI command and the MCP tools `reset_site`, `export_data` and `import_data`. The HTTP endpoint stays, undocumented,
   because `destroy` uses it to empty the site. This also ends the name clash with `dev --reset`.
8. **Single-item permanent delete**: `trash delete <id>`, the MCP tool `delete_permanently` and `DELETE /api/trash/:id`.
   Emptying the whole trash stays.
9. **The `femtocms.json` project file** in profile resolution. A folder uses `.femtocms/`, `--profile`, the env vars or the current profile.
10. **MCP user/key management** (§4.8).

### 4.12 Docs

- README and docs/reference.md: replace "a person runs these" / "a human deploys" with the principle from §1:
  "Only the first Cloudflare sign-in (browser approval) and enabling R2 (payment method in the dashboard) need a person.
  deploy, upgrade and destroy may be run by an AI." Publishing an entry still waits for the person's approval of the preview.
- README: the Commands table shows `users ...` and `keys ...`. `init` and `invite` are gone.
  The onboarding line reads "`users add <name> --role contributor`, then `keys create <name> --invite`".
- docs/reference.md:
  - a "Users and roles" section replaces "Keys and permissions". It holds the §4.2 table, the WordPress differences and the owner rules;
  - the export section says what the file now contains and that it must be kept private;
  - the rebuild procedure (§4.9);
  - custom domains are added in the Cloudflare dashboard (no `--domain`);
  - nothing documents the removals of §4.13 any more: OpenAPI, the removed embed attributes, CORS origins, the edge cache,
    merge import, `reset`, single-item delete and `femtocms.json`.

## 5. Approaches considered

1. **Keep keys keyed by name (0.3.0) and add warnings (0.3.1).** This changes the least, but identity stays implicit.
   Renames break history, a role change needs a key rotation, and collisions can only be warned about. Rejected: it patches the symptom.
2. **Users and keys (chosen).** A small `users` table holds identity and role, and keys are only credentials.
   This adds one table and removes the permission model and `invite`, so the result is simpler than 0.3.0.
   It is called "users" rather than "members" for three reasons:
   - `/api/members` would reserve the collection name `members`, which landing pages often use for a team page ("メンバー紹介").
   - Reader keys often belong to servers, not people.
   - "Users with roles" matches WordPress and wp-cli (`wp user create --role=...`), which AI agents know well.
3. **Accounts with login**: passwords or magic links, sessions, maybe a UI. A hosted CMS needs this, but it contradicts
   "no UI, AI connects with a key", and it adds email delivery, session storage and account recovery. Rejected as out of scope.

Within approach 2, these options were set aside:
- **Roles plus optional per-user overrides.** They bring back the combinatorics. If a real need appears, add a fifth role.
- **A key prefix that encodes the role** (`fcms_admin_` and so on). Roles change and keys do not.
- **A separate `invite` verb.** It duplicates `users add` plus `keys create` and needs its own rules. `--invite` is now only an output format.
- **A general "last admin" guard.** One fixed owner is simpler to reason about, and it is also the bootstrap's recovery anchor.

## 6. Left to the builder

- The exact `cf` command and output parsing that read `schema_version` (§4.9). It must work both with `--local` and against remote databases.
- How `dev --reset` removes the local D1 and R2 state. It must keep `local.json`'s `port` and `production`, and clear `transferredAt`.
- How dev checks that the saved key is an active owner key (§4.5). A SQL read or a request after start are both fine.
- The SQL shape of the owner's last-key guard. It must be a single statement or batch that concurrent callers cannot both pass.
- Names in error messages and hints, in the existing style: English, with a `hint` that says what to do next.
- Where the shared roles module lives. Test file layout.

## 7. Testing focus

- **No path lets a contributor or reader change the public site.** Each of these must be rejected over HTTP, and the matching MCP tools must be absent:
  - publish, unpublish, or create an entry as published;
  - edit a published entry;
  - trash or restore a published entry;
  - restore a revision onto a published entry;
  - `PUT` an existing single entry;
  - delete media.
- **Ownership by id**: a contributor edits their draft with a second key, and again after a rename.
  A draft created by another user, or with `created_by` NULL, is refused.
- **Remove and revive**:
  - a removed user's keys get 401 at once, and their entries and revisions still show their name;
  - `users add` with that name restores the user with the new role and returns `restored: true`;
  - after the restore, their old drafts are editable by them again with a new key;
  - the old keys stay revoked.
- **The owner**:
  - demoting or removing `u_owner` is refused;
  - revoking its last active key is refused;
  - `--replace` on the owner works;
  - two concurrent revokes of the owner's last two keys cannot both succeed;
  - another admin can be demoted and removed;
  - the owner can be renamed, and bootstrap still finds it by id.
- **Names**: a duplicate name, including one that differs only in case, is a conflict for an active user. Renaming changes `createdBy` in responses.
- **Keys**:
  - `keys create` for an unknown user fails with the hint, and no user is created;
  - `--replace` revokes the others in the same batch;
  - `--invite` output for contributor, editor and admin never contains the caller's key;
  - `--invite` for a reader is an error.
- **Export and import**:
  - a round trip keeps the users, the keys, `createdBy` and `updatedBy`, and the review flags;
  - an old key works on the rebuilt site;
  - a key with an existing id or hash is skipped;
  - the owner stays an admin even if the file says otherwise;
  - a name clash with a different id is a validation error;
  - a 0.3.x export without the new fields imports as content only.
- **Schema check** for `dev`, `deploy` and `upgrade`:
  - a new database passes, and a matching version passes;
  - a 0.3.x database (an `entries` table without `schema_version`) stops with the procedure;
  - a different number stops;
  - nothing is applied in the failing cases;
  - `deploy` with an outdated local database stops before any Cloudflare call.
- **Bootstrap**:
  - `dev` run twice keeps one owner and one key;
  - `dev` after the saved key was revoked issues a new key and rewrites `local.json`;
  - `deploy` re-run with a lost profile key, or with a non-owner key, issues a new owner key;
  - the plaintext key never appears in the SQL.
- `login` works with every role and fails with 401 on a bad key.
- Role-play: give a fresh AI the `keys create --invite` text for a contributor. It should draft, share a preview and request review without publishing, as in 0.3.0.
- Removals (§4.13): each removed command, option, attribute, tool and path is gone from code, help and docs;
  import into a site with a collection, a media item or a trash item is refused; the `guide news` HTML passes `check`.
- Real Cloudflare, with the owner's approval:
  - add a custom domain in the dashboard, then run `upgrade` and `deploy` again: does the domain survive?
  - run the full rebuild procedure from a 0.3.x production site;
  - check that `upgrade` refuses a 0.3.x site;
  - check that the owner's MCP key from before the rebuild still works afterwards.
