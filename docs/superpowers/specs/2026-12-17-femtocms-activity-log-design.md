# femtocms activity log — design

Date: 2026-12-17. Status: approved by the owner 2026-12-17.

## Intent

A site run with femtocms is changed by several people and several AI connections: the agency (admin), the client's
lead (manager), the client's staff (editor, contributor), each through the CLI, claude.ai, ChatGPT or a site server.
Today femtocms can answer "what did this entry look like before?" (revisions) but not:

- "Who published this, and from which connection?"
- "An article disappeared. What happened to it?" After the trash is emptied nothing is left: the entry and its
  revisions are gone.
- "Who added this user, or created this key?" (a leaked key, an unknown teammate)
- "What happened on the site yesterday?" asked of an AI.

These are facts an AI cannot reconstruct afterwards, so by the project's rule ("add only what an AI cannot
reproduce") they belong in femtocms.

The owner's scope decision (2026-12-17): record **operations that cannot be undone, and operations that change what
the public sees or who can act**, plus content edits **without their content**. The content of past versions stays in
revisions. Division of labour:

- **Revisions**: what an entry contained (unchanged by this design).
- **Activity log**: who did what, when, through which connection.

## Goals

- One site-wide, append-only, time-ordered log of the operations listed below.
- Each row names the user, the connection (which key: its label or the OAuth client name), the action and the target,
  with a snapshot of the target's title or name so a row stays readable after the target is gone.
- Written in the same D1 batch as the operation it records: an operation never succeeds without its row.
- Readable by managers and admins through the HTTP API, the CLI and MCP.

## Non-goals

- Reads, sign-ins, failed or refused requests, preview URLs (Cloudflare's logs cover traffic).
- Media uploads and alt-text edits (they do not change a published page by themselves).
- Content diffs: the log never holds entry data. Revisions do.
- deploy, upgrade, destroy: Cloudflare's own audit log records those.
- Scheduled times passing (a future `publishedAt` or `unpublishAt` taking effect): the act of scheduling is the
  recorded publish or update.
- Export and import of the log: like revisions, `export` leaves it out and a rebuilt site starts a fresh log.

## Anti-goals

- No way to edit or delete log rows through the API, CLI or MCP, not even for an admin. Only retention removes rows.
- No notifications, webhooks or alerting on log events.
- No per-key or per-collection permissions introduced to support the log.
- Never a second copy of entry content.

## Approaches considered

| | Approach | Verdict |
|---|---|---|
| A | A dedicated `activity` table, one row per recorded operation, written in the operation's own D1 batch | **Chosen** (owner, 2026-12-17) |
| B | Only `console.log` to Workers Logs | Rejected: kept a few days, visible only to the Cloudflare account holder (the agency), not to managers or an AI through a femtocms key |
| C | Fold events into `entry_revisions` | Rejected: emptying the trash deletes revisions, so the most important record vanishes; users and keys are not entries |

Earlier idea, replaced: adding a "which key" column to revisions (and to `entries`). The owner agreed instead to log
edits as metadata-only rows in the activity log, which needs no change to `entries` or `entry_revisions`.

## What is recorded

One row per affected item. Action names are the API's vocabulary:

| Area | Actions |
|---|---|
| Entries | `entry.create`, `entry.update`, `entry.publish`, `entry.unpublish`, `entry.trash`, `entry.restore` (from the trash), `entry.restore_revision`, `entry.request_review`. A `PUT` on a `single` collection is `entry.update` (or `entry.create` the first time). Batch writes log one row per item that changed, with the item's own action. |
| Collections | `collection.create`, `collection.update` (definition changed), `collection.trash`, `collection.restore` |
| Media | `media.replace`, `media.restore_version`, `media.trash` (including `media prune`), `media.restore` |
| Trash | `trash.empty`: one row **per item permanently deleted** (entry, collection, media), each with its title or name snapshot, so "what was deleted, by whom" stays answerable |
| Users | `user.add` (including invite and re-adding a removed user), `user.update` (name or role; `detail` holds from/to), `user.remove` |
| Keys | `key.create` (including invite keys), `key.revoke`, `key.connect` (an OAuth approval created a connection key; `detail` names the client) |
| Site | `webhook.set`, `webhook.clear`, `site.import`, `site.reset` |

A save that changes nothing (already a no-op for revisions) logs nothing.

**Knock-on effects** (builder check; my call, accepted with the owner's "オススメで"):

- `trash.empty` is the one irreversible operation, so it logs a row for **every** item it deletes for good, including
  the entries that go with a trashed collection. Asking by an entry's id still finds what happened to it.
- Every other operation that moves other items along logs **one row for the operation**, with the count in `detail`:
  trashing or restoring a collection (its entries follow), `site.reset`, removing a user (their keys are revoked),
  `keys create --replace` (the user's other keys are revoked), revoking a key (its OAuth child keys follow), and an
  OAuth approval that replaces an earlier connection key for the same client. These are undoable or self-explaining.
- The owner key that `deploy` and `dev` create through `bootstrapSql` (raw SQL, no request) is **not** logged. Its
  creation time is already in the key list. The reference says so.

## A row

| Column | Meaning |
|---|---|
| `id` | row id |
| `at` | ISO time of the operation (`ctx.now()`) |
| `user_id`, `user_name` | the caller; the name is a snapshot (users can be renamed or removed) |
| `key_id`, `connection` | the calling key and a snapshot of how to name it: the OAuth client name for a connection key, else the key's label, else its prefix |
| `action` | from the table above |
| `target_type`, `target_id` | `entry`, `collection`, `media`, `user`, `key`, `site` and its id |
| `collection` | collection name for entries (snapshot) |
| `label` | snapshot of the target's title (entry), name (collection, user), filename (media), label or prefix (key) |
| `detail` | small JSON or NULL: role from/to, OAuth client, the number of items in an import, and similar |

Never stored: entry data, key plaintext or hashes, request bodies.

## Reading it

- **Who:** manager and admin (the log names people and keys; editors and contributors already see who edited an
  entry through revisions).
- **A manager's view (owner's decision, option b):** a manager sees every row, including what admins did ("admin yjm
  published entry A"), but the existing rule that hides admin keys from managers (`inReachSql` in `keys.ts`) also
  applies here. For a row whose caller is out of the reader's reach, `keyId` and `connection` are blank. Rows whose
  target is a key of a user out of reach (`key.create`, `key.revoke`, `key.connect`) are left out. The same holds for
  an admin reading through MCP (`viaMcp`), exactly like the people tools.
- **HTTP:** `GET /api/activity` with optional `since`, `until`, `user`, `action` (exact or a prefix such as `entry.`),
  `collection`, `target` (an id), `limit` and `offset`, newest first. Unknown parameters get the usual 400. Limits
  follow the plan caps like lists.
- **CLI:** `femtocms activity` with the same filters (`--since 1d` style durations accepted alongside ISO times).
- **MCP:** one tool, `list_activity`, with the same inputs (strict, like every tool). The tool's description tells
  the AI to use it for "what happened / who did this" questions.
- **Reference:** a short section under the trash and revisions sections, plus the role table row.

## Retention

Rows older than 365 days are removed. The log is small (the recorded operations are rare compared with reads; a
batch of 1,000 price changes adds 1,000 rows of about 200 bytes), so no row cap is needed.

## Constraints

- Schema version 9 → 10, a new migration `0008_v10.sql` with the table and indexes on `at` and on
  `(target_type, target_id)`. `upgrade` applies it like the others; existing sites start with an empty log.
- The row insert joins the operation's existing `db.batch`. Operations that today run several batches put the rows in
  the batch that makes the change visible.
- `Ctx` gains the calling key (id and connection name) next to `user`; `callerCtx` in `worker/src/http/auth.ts`
  already has the key row and fills it. Internal contexts (cron, OAuth before approval) have none.
- Batch writes may log up to 1,000 rows (Paid): the builder keeps the statement count bounded (for example one
  `INSERT … SELECT … FROM json_each(?)`).
- The Free plan's CPU budget: logging must not add per-row work in JavaScript beyond building one JSON array.

## Left to the builder

- Exact column types and index names; the id format (reuse `ids.ts`).
- How retention runs: on write (for example a bounded delete of expired rows in the same batch once in a while) or in
  the existing scheduled handler when it is enabled. It must not depend on the opt-in cron alone.
- Response shape field names (camelCase like the rest of the API).
- Test layout; the MCP instructions snapshot update.
