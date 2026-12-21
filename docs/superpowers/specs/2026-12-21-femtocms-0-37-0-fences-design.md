# femtocms 0.37.0 design: fences

Against main 98b32f9 (0.36.1). Database version 20. The owner approved the scope below on 2026-12-21, after a dogfood trial
that ran one femtocms as the business tool of a company with four departments (findings `fcms-acc-trial`, ids `DR-`, `GA-`,
`HR-`, `SA-`, `FI-`). This spec designs how each approved item lands.
"Approved" means the owner approved the item in the scope. "Planner call" marks a decision this spec makes inside an approved
item. The owner may overturn any Planner call; the builder may change only what "Left to the builder" lists. Owner questions
are decided at the end.

## Intent

0.36.0 gave each user one role table and let department heads invite their own people. The trial ran that model for a week
of company work. It found no product bug, and CLI, HTTP and MCP never disagreed. It did find that the model has **no fence
inside the company** where a business needs one:

- **`"*"` opens everything, including what comes later** (HR-01 S1, DR-01, DR-13, DR-14, DR-18, DR-31, HR-02, HR-16, GA-03,
  FI-04, FI-16). A company-wide `"*": "reader"` read HR's contracts. An HR-only collection took an admin, 8 rewritten tables,
  about a minute of open window, and an owner-only change for the auditor. After that, every new invitation had to repeat the
  carve-outs.
- **A shared collection has no fence between people** (DR-17, FI-06, SA-05, GA-11, HR-16, SA-03, DR-09). Every contributor in
  `expenses` read every department's claims, receipts and log messages.
- **Files leak past drafts** (DR-10, DR-11, DR-19, DR-22, FI-15, FI-17, FI-18, FI-23, SA-15). A reader never sees a draft, but
  could open its private payslip or minutes PDF by id.
- **Silent answers** (DR-30, DR-10, SA-15, FI-23, FI-15). A reader's `--status draft` got published entries or `[]`, and the
  AI concluded "no drafts".
- **People who must act are told less than the president** (DR-21, DR-23, FI-22). A delegate did not see the `key.refuse`
  of their own child key.
- **No narrow keys and no reader invitations** (FI-21, DR-02, DR-29). A reporting script held its owner's full write rights,
  and an auditor could only be handed a raw key.

femtocms stays very small. Each fence below is either a removal (a contributor stops reading what it cannot edit; a reader
stops opening files of drafts it cannot read) or one setting that an AI could not reproduce by itself: an AI can carve
collections out of every table, but it cannot keep that list correct for collections made later or for people invited later.

## Goals

1. A collection can be closed to `"*"`: `restricted: true`. Only a table that names it, a manager or an admin reaches it.
2. A contributor reads only the drafts it created, so one collection can serve as a write-only inbox.
3. A private file opens only for someone who can read an entry that holds it, an editor (or above) of its collection, or the
   person who uploaded it.
4. Asking for drafts without the right to read them is refused, never answered with published entries.
5. Everyone with a key reads the log rows about their own keys.
6. A child key may take a role table no wider than its parent's.
7. A user whose table holds only reader entries can be invited.
8. Small fixes: hints that name the wrong actor or step, the "public cannot see" warning in private collections, the signed
   link in `media upload --private` output, the `expired` key state, the ticket as a JSON field, and five doc lines.

## Non-goals

- Notifications and triggers (the next design), approval states, group-by in stats.
- A "who reads this collection" listing (HR-02). With `restricted`, the answer is the users whose table names the collection,
  plus managers and admins, and `users list` shows those tables.
- Telling a reader how many log rows were hidden (summary a.4).
- Ledger holders as references, per-holder sums, a month-closed marker (S3 items 8 and 13 beyond docs).
- Key tables on keys that are not child keys, or on invitations (owner answer 5).
- Changing who manages a table of readers only (owner answer 2).
- Sharing one file with one person in a logged, revocable way (HR-19, GA-20).

## 1. Restricted collections (approved)

### Behavior

A collection definition gains `restricted` (boolean, default `false`). In a restricted collection, a table's `"*"` gives no
role. Only an entry that names the collection gives one.

- **Lookup.** `roleIn(user, c)` = `roles[c]`; else, if `c` is not restricted, `roles["*"]`; else none. Where no role is found,
  the user reads what a visitor reads and every write is refused, as in 0.36.0.
- *Planner call:* **managers and admins still reach a restricted collection.** Their table is exactly `{"*": "manager"}` or
  `{"*": "admin"}`. Their work (the trash, people, the shape of the site) spans the site, and an admin can always put things
  right. `restricted` therefore keeps a collection away from a company-wide `"*"`, not from the people who run the site. The
  reference and the MCP instructions say so in those words.
- *Planner call:* contexts without a user (cron, preview tokens, the renderer) are unchanged. They have their own role in
  every collection.
- *Planner call:* **`restricted` is allowed on public collections too.** Visitors and submitters are unaffected (they read
  published entries of a public collection, as now). A `"*"` user then reads as a visitor there, and a write naming it
  answers as for an unknown name (acceptance fix Low-3, owner decision 6: hide). This keeps
  one meaning ("`"*"` does not reach it") and costs nothing. Restricted plus public suits a `site` collection that only named
  editors change.
- **Visitor entries** naming a restricted collection are allowed and change nothing. *Planner call:* they are not refused,
  because tables are never checked against collections (a name may come before its collection), and refusing them would make
  switching `restricted` on or off break stored tables.

### Setting it

- `POST /api/collections` and `PATCH /api/collections/:name` take `restricted` (the CLI's JSON definition files, `collections
  create --file`, `collections update`). The value must be a boolean, else `422 validation_failed` on `restricted`. Only an
  admin changes collections, as today.
- **Takes effect at the next request.** Every authenticated request reads the restricted names afresh (see Storage). Creating
  a collection with `restricted: true` leaves no open window (DR-14 measured about a minute).
- **Logged** as `collection.update` with `restricted` in `detail.changed`, as for any definition change.
- *Planner call:* **the update answer names who gains or loses access through `"*"`.** It warns, so the admin can add entries
  right away and nothing changes silently. A switch to `true` warns
  `restricted: 3 users read "hr-files" only through "*" and no longer reach it: sato, ito, audit. Give them an entry (users update <name> --roles ...,hr-files=<role>) if they should.`
  A switch to `false` warns `restricted off: 3 users now reach "hr-files" through "*": sato, ito, audit.` The answer names at
  most 20 users, then `and <n> more`. It counts active users only. Managers and admins are left out (they always reach it).
  This costs one query, on this update only.

### Where it shows

- **One mechanism, no new branches.** At authentication the caller's table is **expanded**. When `"*"` is reader, contributor
  or editor, every restricted collection (live or in the trash) that the table does not name gets an implicit `visitor`
  entry, so a restricted collection in the trash stays closed (its trash item, its trashed entries and its log rows) and
  comes back closed. The expanded
  table is what `roleIn`, `readRoleIn`, `collectionsAtLeast`, `collectionsSql`, `publicMediaRole`, `widerKeys` and the MCP
  rights read. So the collections list, reads, `expand`, stats, balances, usage, private files (`mediaOpenSql`), the trash
  list, the activity log, prune and refusals all follow without a change of their own. A `"*"` of manager or admin is not
  expanded, and neither is a submitter table or a table without `"*"`.
- **`GET /api/collections` / `list_collections`** show `restricted` on each collection, but only to callers who list the
  collection: a `"*"` reader never sees a restricted collection at all. `collections list` (CLI) shows a `restricted` column
  (`yes` or `-`).
- **Hidden from those it does not reach** (owner decision 6). A restricted collection that the caller's effective table gives
  no role and that neither the user's table nor the calling key's own table names is **hidden** from the caller
  (`CallerUser.hidden`, from authentication). A name either table writes, even as `visitor`, is never hidden.
- **Refusals.** A write naming a hidden collection answers exactly as a write naming an unknown collection, on every channel
  (HTTP API, MCP, the CLI through the HTTP API) and every route: create, `PUT` of a single collection, update, delete,
  publish, unpublish, request-review, batch, preview, revisions and their restore, a restore from the trash (an unknown id:
  `"<id>" not found in the trash`), and uploads or copies into its private files. For a `"*"` of contributor or editor that
  is `404 not_found` `Collection "hr-files" not found` with the unknown-collection hint (for an upload or a copy, the `400`
  `There is no collection "hr-files"` an unknown name gets there); a `"*"` reader gets the staff refusal and a table without
  `"*"` the usual `403 This key has no role`, as for any unknown name. Reads answer as for an unknown name too (an entry by
  id, stats and balances: `Collection "hr-files" not found`). There is no restricted hint. The key-caused hint stays: when the user's own
  table names the collection and the key's table does not, the user knows the name.
- **A restricted public collection is not hidden from reads:** visitors read it, so its existence is public, and the hidden
  caller reads it as a visitor (lists, an entry by id, a single). *Acceptance fix (Low-3, owner decision 6: hide):* a write or a
  staff read (revisions, a preview) naming it answers exactly as for an unknown name, as for a non-public hidden one. Before
  the fix a `"*"` editor got `403 This key has no role in "site"` with `Your roles: editor.` (the hidden name left out, so the
  line read as if it had the role); the cause was a public exception in `readsAsUnknown` and `foundBy`. Now every hidden
  name runs the unknown name's flow on writes and staff reads: its role checks see the role `"*"` gives (so every check an
  unknown name meets comes first), and every lookup a write uses (`foundBy`) answers "no such collection" for that caller.
  Entry reads use `readableBy`, which finds a hidden public collection. No read of the collection is needed to decide (the
  memo pre-read `settleHidden` is gone); the authentication statement is unchanged.
- **"Your roles" lines** (refusal hints, the MCP instructions line, an invitation's `within yours (...)`) describe the
  effective table with the hidden names left out (an empty rest is `none`). A name the table writes is described as written:
  `{"*": "editor", "hr-files": "visitor"}` reads `editor in every other collection; none in hr-files`. `users list`, `login`
  and `GET /api/me` show the stored table.
- **Accepted residuals** (not hidden, by design): (a) a collection definition the caller can read may name a hidden collection
  (a reference field's target): definitions are written by admins. (b) The never-wider check for delegated invites and child
  key tables still refuses a table naming a hidden collection (`Wider than yours in: hr-files ...`), which tells the caller
  the name is a restricted collection: the bound must hold, and the caller typed the name. (c) A reference value holding the id of an
  entry in a hidden collection, written into a field that targets another collection, is refused with
  `referenced entry belongs to "hr-files"`: it needs an entry id the caller already holds (ids are random). (d) The log
  rows about the caller's own user keep the table as it was written, so a `user.update` row's `detail.roles` may name a
  collection the caller no longer reaches. (e) Decided (owner, 12-21, option A), no longer a residual: a collection deleted for good (the trash emptied)
  leaves no row to mark its name restricted, so a work role that comes only from `"*"` does not see the log rows of a
  collection that no longer exists (neither live nor in the trash). Admins and managers see every row; a caller whose table
  (the user's or the key's own) names the collection keeps what the rules give it there; rows not about a collection (users,
  keys, site, public files) are unchanged. Accepted: the history of an ordinary collection deleted for good also leaves the
  view of `"*"` editors and contributors. Cost: one probe of the collections name index per walked row, no new statement.
- **Never wider (delegated invites, and child keys in item 6).** Both tables are expanded before `widerKeys` compares them.
  A delegate with `{"*": "editor"}` cannot give `{"hr-files": "reader"}` when `hr-files` is restricted
  (`Wider than yours in: hr-files (reader; you are visitor).`), and an invitee's `"*"` never reaches a restricted collection,
  so it compares as visitor against the delegate's visitor. `widerInvitees` after a narrowing uses the same comparison.
- **Who manages whom** is unchanged: the manager reach reads stored tables. `restricted` only adds what `"*"` does not reach.

### MCP instructions

- Admins get one line in the build notes: `A collection with restricted: true is closed to "*": only users whose roles name it,
  managers and admins reach it. Create a department's private collection with restricted: true, then name it in the roles of
  the people who work in it.`
- The line that says `list_collections` holds what the user may read stays as it is. A restricted collection the user does
  not name is simply absent.

## 2. A contributor reads only its own drafts (approved)

### Rule

Where the caller's role in a collection is **contributor**, it reads the published entries of that collection (as staff do
now: scheduled and expired ones included) and **the drafts it created** (`created_by` = the caller's user, whichever key).
Drafts of others, and drafts with no creator, are not visible to it. Editors, managers and admins are unchanged. Readers are
unchanged (published and live only).

This matches the edit rule: a contributor already edits only its own drafts. It turns a shared collection into an **inbox**.
In `hr-inbox`, departments are contributors and HR is editor, so each sender sees only what it sent and HR sees all (HR-20,
summary a.12).

### Every read path

The two central visibility functions take the caller's id: `visibleWhere` (lists, stats, sitemap) and `canRead` (single reads,
references, embeds, previews). For a contributor's role in the collection they add `(status = 'published' OR created_by = ?)`.
Each path, with what it now does for a contributor:

| Path | 0.37.0 for a contributor in that collection |
|---|---|
| `GET /api/<c>` / `entries list` / `list_entries` | published + own drafts. `status=draft` gives own drafts, `pending` gives own drafts with the review flag, `all` gives published + own drafts. *Planner call:* not refused (item 4 refuses only callers who read no drafts at all). The reference and the instructions say these lists hold only the contributor's own drafts |
| `GET /api/<c>/<id>` / `entries get` / `get_entry` | another's draft: `404 not_found` `Entry "<id>" not found in collection "<c>"` (as for a reader) |
| `expand`, list embeds (`fields=` with references), built-in `href` expand, the embed | a reference to another's draft reads as one the caller cannot see (`null`, left out of a `multiple`), as for a reader |
| `?stats=` / `entries stats` / `get_stats` | over the same entries as the list with the same `status` |
| `?balance=1` / `entries balance` / `get_balance` | **unchanged: counts every line**, others' drafts included. *Planner call:* the balance is the number the rule is checked against. A contributor booking a checkout needs the true room, and a sum shows no line. The reference says: "a balance counts every line; a reader or contributor sees only the lines it may list" |
| Revisions (`entries revisions`, `list_revisions`, `get_revision`, restore) | only for entries it can read. Another's draft: `404` as for the entry. *Planner call:* revisions follow their entry. A published entry's revisions stay readable, including the versions from before it was published |
| Preview URLs (`entries preview`, `get_preview_url`) | only for entries it can read (its own drafts, published entries). Another's draft: `404` |
| `request-review` | another's draft: `404` (was `403`) |
| Writes by id (update, trash, restore, batch update items) | another's draft: `404` (batch: that item's `not_found`), because the draft is not visible; a restore from the trash answers `"<id>" not found in the trash`, exactly as an unknown id (live or trashed), naming neither the draft nor its collection. `A contributor can only edit drafts they created` remains only for a published entry's paths that reach it, and for `PUT` of a single collection over another's draft (a single always exists, and `PUT` is not a write by id). *Planner call:* the builder removes branches that can no longer be reached |
| Trash list (`trash list`, `list_trash`) | trashed entries it could read live: published entries and its own drafts. *Planner call:* the read rule, not the restore rule, so a published entry an editor trashed stays visible, as it was before the trash |
| Activity log | see below |
| Unique values and slugs taken by an entry it cannot read | the submitter's answer: `validation_failed` `Use another value.` / `409` `slug "<s>" is already in use in collection "<c>"` with `Use a different slug.`. No holder id, slug or trash state is named. A holder it can read is named as today. *Planner call* |
| Refusals that name entries (media delete, collection trash, `namedUses`) | name only entries it can read; count the rest without naming them (the 0.36.0 rule for readers, extended) |
| `createdBy`, `updatedBy`, `reviewRequested` | shown on the entries it reads, as for staff |
| Private files of others' drafts | closed by item 3 |
| Usage counts | entries and drafts it can read (the read rule, as 0.36.0 made usage follow it). *Acceptance fix (Med-1):* exactly what it reads, per collection: editor or above everything; contributor published entries and its own drafts (their revisions and trashed ones), and the private files it may open; reader the live published entries and the private files it may open, no draft, revision or trashed entry (it lists none); hidden or unread collections nothing. Files are judged on usage's own scan (uploader, or held by a live entry it reads), no extra statement. A caller that is an editor or above everywhere (`{"*": "editor"}` and up) counts as before |

### Activity log for a contributor

In a collection where the caller is a contributor (not an editor), a row is visible when **its target is readable** to the
caller. This is the log's stated rule ("a row is visible to whoever can read its target"), applied now:

- rows the caller wrote itself (`user_id` = the caller);
- `collection.*` rows of that collection;
- `entry.*` rows whose entry exists (live or trashed) and is published or was created by the caller;
- `media.*` rows whose file the caller may open (item 3).

Entry rows of an entry deleted for good, and media rows of a file deleted for good, show only to the user who wrote them.
In SQL this is one `OR` group, used only for the contributor collections (`collectionsAtLeast(ctx, "contributor")` minus
`collectionsAtLeast(ctx, "editor")`). Each row it checks is one primary-key lookup. A media row adds the open check of item 3.
GA-11 (others' claim messages in a GA assistant's log) goes away.

## 3. Private files open for those who read an entry holding them (approved)

### Rule

A file private to collection `c` opens for a caller (key) when the caller's role in `c` is reader or above **and** one of:

1. the caller's role in `c` is **editor or above** (a manager or admin too), or
2. the caller **uploaded** it (`media.created_by` = the caller's user), or
3. a **live entry of `c` that the caller can read** (item 2's rule: a reader sees published and live entries, a contributor
   sees published entries and its own drafts) **holds** it.

**Holds** means the entry's stored data mentions the id anywhere: a field, a list item, or a Markdown link. This is the
"in use" test of prune, limited to live entries of the file's own collection. *Planner call:* an entry of another collection
never holds a private file (it cannot, by the write rule), and trashed entries and revisions do not count. A file that only a
trashed entry or a revision mentions opens for editors and the uploader.

*Planner call (approved recommendation):* an **unheld** file opens for editors (and above) of its collection, and for its
uploader. A contributor's receipt opens for itself before the claim is saved. A file attached to a draft opens for HR (the
editor) and the uploader, not for a reader.

Submitters still never open anything, not even their own uploads. Preview tokens still open the private files in the fields
of the entry they preview. Visitors and outsiders still get the answer of a missing file (`404`, absent from lists,
`not_found`).

### Where it applies

The rule lives in `mediaOpenSql`, the one SQL condition every media path asks (0.28.0), so it applies to the media URL with a
key (`GET /media/<id>/<name>`), `media get`, `media list`, versions, the trash, copy (the source), making a link
(`media url`, `get_media_url`, `POST /api/media/<id>/url`), the `url` of a private file in an entry answer, Markdown links
with `html=1`, and every error that names media.

```sql
-- m: the media row; :me the caller's user id; :now the request time
m.collection IS NULL
OR m.collection IN (<live collections where the role is editor or above>)
OR (m.collection IN (<live collections where the role is contributor>)
    AND (m.created_by = :me OR EXISTS (SELECT 1 FROM entries e JOIN collections c ON c.id = e.collection_id
         WHERE c.name = m.collection AND e.deleted_at IS NULL AND instr(e.data, m.id) > 0
           AND (e.status = 'published' OR e.created_by = :me))))
OR (m.collection IN (<live collections where the role is reader>)
    AND (m.created_by = :me OR EXISTS (SELECT 1 FROM entries e JOIN collections c ON c.id = e.collection_id
         WHERE c.name = m.collection AND e.deleted_at IS NULL AND instr(e.data, m.id) > 0
           AND e.status = 'published' AND e.published_at <= :now AND (e.unpublish_at IS NULL OR e.unpublish_at > :now))))
OR <preview term, unchanged>
```

- *Planner call:* the `url` of a private file inside an entry answer needs no extra query. The entry being shown is readable
  and holds the file, so `present.ts` may treat the files of that entry as open. Files of other entries (references, embeds)
  are checked as today.
- **Signed links keep working as issued.** A link carries its own signature and is not checked against roles when it is
  opened (0.28.0). Only making a new link asks the rule.

### Learning an id must not open a file

With rule 3, a contributor could put another person's receipt id into its own draft and open the receipt through it. So
**a write may add a file private to the entry's collection only if the writer may open it**:

- On every entry write (create, update, `PUT`, batch, revision restore), the ids private to the entry's collection that the
  new data mentions and the stored data did not mention are checked with `hiddenMedia` (one query). An id the writer may not
  open is `422 validation_failed` on its path, with the message every caller gets for a missing file. *Planner call:* that
  message becomes `media not found (missing, in the trash, private to another collection, or a file you may not open)`, the
  same for every caller, so it still reveals nothing.
- Ids already in the stored data stay (an editor may have put them there). Values that come from a field `default` are exempt
  (an admin chose them).
- *Planner call:* a submitter may add only files it uploaded itself (form uploads), besides public files. Its form flow
  (upload, then a draft naming that id) is unchanged.
- The ids are found with the same scan as prune (`MEDIA_ID_IN_TEXT` over the data), so a Markdown link cannot carry an id
  past the check.

## 4. Asking for drafts without the right is refused (approved)

`status` other than `published` (`draft`, `pending`, `all`), on a list or on stats, from a caller whose role in that
collection reads no drafts (visitor, reader, submitter, or no role) is refused. Before 0.37.0 such a caller got published
entries.

| Caller | Answer |
|---|---|
| no key | `401 unauthorized` `status=<s> needs a key with the contributor role or above in "<c>"`, hint `Without a key you read published entries only. Leave status out, or send a key.` |
| reader, submitter, or no role there (in a collection it can see) | `403 forbidden` `Drafts are not visible to you in "<c>", so status=<s> cannot be used`, hint `Your role in "<c>" is reader: you read published entries only, and whether drafts exist is not shown to you. Leave status out, or ask the people who work in "<c>".` (no role: `You have no role in "<c>": ...`; submitter: `A submitter key reads what a visitor reads.`) |

- The collection is looked up first, so a private collection the caller cannot see stays `404 Collection "<c>" not found`.
- `status=published` stays allowed for everyone, so the embed, feeds, the PHP renderer and any script that names it explicitly
  are unaffected.
- *Planner call:* `403` (`401` without a key), not `400`. The parameter is valid, and the caller's role is what is missing, as
  in every other role refusal.
- HTTP (`GET /api/<c>?status=`, `?stats=&status=`), CLI (`entries list --status`, `entries stats --status`) and MCP
  (`list_entries`, `get_stats` with `status`) all reach the same core check in `listWhere`, so they agree. `?balance=1`
  already refuses `status` (`400`).

## 5. Everyone reads the log rows about their own keys (approved)

- Every caller with a key except a submitter reads the `key.*` rows whose target is one of **their own keys**: `key.create`,
  `key.revoke`, `key.update`, `key.connect`, `key.redeem`, `key.reuse`, `key.rotate` and `key.refuse`. Their child keys and
  app keys are their own keys. In SQL: `a.target_type = 'key' AND a.target_id IN (SELECT id FROM keys WHERE user_id = :me)`
  (index `keys_user`). It is one more `OR` term in the walk, or one more branch in the union for a table read by branches.
- *Planner call:* **and the `user.*` rows about themselves** (`a.target_type = 'user' AND a.target_id = :me`): who added them,
  and every change of their table (FI-15 and FI-03: "my role changed and nobody told me"). It is the same idea (rows about
  yourself) in the same branch. Decided: owner answer 3.
- *Planner call:* these rows show `keyId` and `connection`. They name the caller's own keys.
- **Readers now read the log.** `GET /api/activity` and `femtocms activity` answer `200` for a reader, with only these rows
  (they had `403`). Readers still get no entry, collection or media rows: the other privacy rules are kept, as approved.
  Readers have no MCP, so nothing changes there.
- *Planner call:* **a submitter stays `403`.** Its key is a public form key with no person behind it, and its server reads
  nothing.
- **A delegate** keeps the 0.36.0 branch (the `user.*` and `key.*` rows of their invitees, without `keyId` and `connection`)
  and now also sees their own keys' rows (DR-21: Kobayashi's child key `key.refuse`).
- **Managers and admins on a child key** also get the own-key branch. An admin's own keys are outside a manager's reach, so an
  admin's app key saw no rows about the admin's own keys before.
- The reference's visibility table gains the own-rows column, and the reader row changes from `403` to `200`.

## 6. Child keys with a narrower table (approved)

### Surfaces

- CLI `femtocms keys create --child --label <app> [--roles <table>]`, with the same short form as `users add`:
  `--roles reader`, `--roles reader,expenses=contributor`, `--roles 'reader,payroll=visitor'`.
- HTTP `POST /api/keys` `{ label, expiresAt?, where?, roles? }`. MCP `create_child_key` `{ label, expiresAt?, where?, roles? }`.
- Left out (or `null`), the child has its parent's rights, as today (the default stays).
- `roles` on any other key creation (`POST /api/users/<u>/keys`, invitations, `keys create <user>`) is refused as an unknown
  property (`422`), hint `roles narrow only a child key (keys create --child --roles); a user's table is set with users update.`
  *Planner call.*

### Valid tables and the bound

- The values are `reader`, `contributor`, `editor` and `visitor`, in the "everyone else" shape of 0.36.0 (`visitor` only next
  to a `"*"` of reader or above). *Planner call:* no `manager`, `admin` or `submitter`. A child that keeps a manager's rights
  just leaves `roles` out. Anything else is `422 validation_failed` with issues on `roles.<key>`, message
  `a child key's table takes reader, contributor, editor and visitor`. *Acceptance fix (Low-2):* the hint names only what a
  child key takes: `A child key's table names collections and an optional "*" set to reader, contributor or editor (visitor
  takes one collection out of "*"), no wider than yours: {"*": "reader"} or {"*": "reader", "payroll": "visitor"}. Leave roles
  out for your own rights.` (the generic table hint listed admin, manager and submitter).
- **Never wider**, checked when the key is made: `widerKeys(expand(child), callerTable)` must be empty, where `callerTable` is
  the parent's expanded table. A parent is always a root key, so it has no table of its own. Otherwise
  `403 forbidden` `A child key gets no more than you have`, hint
  `Wider than yours in: payroll (reader; you are visitor). Give a lower role there, or leave roles out for your own rights.`
  Manager and admin parents compare by rank (editor < manager), so `{"*": "editor"}` under a manager passes.
- The `"*"` and visitor comparison is the one delegated invites use, restricted collections included (item 1).

### Storage and enforcement

- `keys.roles TEXT` (canonical JSON, `NULL` = no own table). See Storage.
- **The effective table is computed at every request**:
  `effective = key.roles === null ? expand(userTable) : meet(expand(userTable), expand(key.roles))`.
  `meet` takes, for every key of both tables plus `"*"`, the lower of the two roles (visitor < reader < contributor < editor
  < manager < admin), and writes the result in the stored shape: `"*"` when it is not none, a named entry where it differs
  from `"*"` (a `visitor` entry where it is none and `"*"` is present), and no visitor entries without a `"*"`.
- So a later **narrowing of the user narrows the child at once**, and widening the user never widens the child beyond its
  own table. The bound holds for the key's whole life, not just when it is made. *Planner call:* no guard on the insert
  against a user narrowed meanwhile is needed, since every use computes the meet.
- `ctx.user.roles` is the effective table, and `ctx.role` = `topRole(effective)`. So `/mcp` (a reader-only child gets
  `403 A read key cannot use MCP...`), the MCP tool list and instructions, the media list, usage and the log view all follow
  it. An effective table with no entry (the user lost every collection the child named) reads as a visitor everywhere. The
  builder makes sure nothing assumes a non-empty table (`topRole` of an empty table).
- *Planner call:* **a child key with its own table never invites** (`canInvite` reads as false for it). A narrowed key is for
  a script, and people actions stay with the person's own keys. *Acceptance fix (Low-2):* it is told so:
  `403 A child key with its own roles never invites or manages people`, hint `A child key made with roles never invites,
  whatever your own rights. If you may invite, use your own key or a child key made without roles.` (it was told to ask for
  the invite permission it may already have), and `A child key cannot manage keys` says `A child key made with roles never
  invites people either` to it instead of `a child key may still invite people`.
- The delegate guards (`d.roles = ?`) keep comparing the stored text. `CallerUser` gains the stored table text for those
  guards, next to the effective table.

### Answers and log

- `KeyInfo` gains `roles` (the key's own table, or `null`). `keys list` shows a `roles` column in the short form (`-` for
  none). `key.create` detail gains `roles` when given.
- `GET /api/me` gains `keyRoles` (the calling key's own table) when the key has one. `roles` stays the user's stored table,
  and `role` becomes the strongest role of the effective table. *Planner call.*
- Child keys are not exported, so export and import are unchanged.

## 7. Invitations for tables of readers only (approved)

- `assertInvitable` (core) and the CLI's client-side check stop refusing a table whose strongest role is reader. A submitter
  is still refused.
- **Who:** whoever manages the user. A table of readers only stays outside a manager's and a delegate's reach (0.36.0 call 6),
  so in practice an admin's root key invites a reader (`keys create audit --invite`, or MCP `invite_user` with the admin's
  key in a header). Decided: owner answer 2.
- **The note** for a reader has no MCP connector line (a read key cannot use MCP), and its role line is
  `Readers read published entries, in collections that are not public too, through the CLI or the HTTP API; a read key cannot use MCP.`
  The terminal and app lines stay.
- **The sign-in page** already refuses a reader's ticket before it is used (the ticket is not burned). The refusal gains the
  hint `Exchange it in a terminal (npx femtocms login --url <site> --key <invitation>) or with POST /api/keys/redeem.`
- The "Be invited" row of the reference's own-keys table reads `yes` for reader (by whoever manages them: an admin).
- An invited reader reads their own `key.redeem` and `key.reuse` rows (item 5).
- *Acceptance fix (Low-4):* a manager's refusal to change a reader (`A manager cannot change a reader`) no longer calls every
  reader a service account: hint `A table of readers only (a person who reads, such as an auditor, or a service such as a
  website's server) is invited and looked after only by an admin. Ask the site's administrator.` The `canInvite` problem for
  such a table reads `it works in no collection to invite people into`.

## 8. Small fixes (approved)

| # | Finding | Change |
|---|---|---|
| a | DR-33, HR-21 | `key_expired` hint: `Ask whoever invited you or gave you this key for a new invitation: the delegate who invited you, a manager or an admin.` *Planner call:* generic, so no extra read on the expiry path |
| b | DR-03 | the reader's staff hint `Ask an admin to do this, or to change your role.` becomes `Ask a contributor or editor there to do this, or whoever manages you (a manager or admin, or the delegate who invited you) to change your roles.` |
| c | SA-10, GA-18 | media `not_found` hint: for staff, `See the media you may open with media list, or list_media over MCP. A file private to a collection you cannot read, or one you may not open there, answers the same: ask someone who can open it for a link (femtocms media url <id>, get_media_url over MCP).` For a caller without the media list (a reader), the first sentence is dropped |
| d | HR-08, HR-09 | permanent delete refused when **only revisions or trashed entries** mention the file: hint `Only revisions or trashed entries still mention it, and you cannot remove those: move it to the trash instead (femtocms media delete <id>, delete_media over MCP); it is deleted for good when a manager or admin empties the trash.` Mixed mentions keep the current hint |
| e | DR-06 | CLI: the hint of `401 Invalid API key` is replaced in the CLI (all commands, `login` too) with `Check that you copied the whole key (fcms_ and 32 letters and digits). A revoked key cannot be used: ask whoever gave it to you for a new invitation.` The server's hint (Authorization header) stays for HTTP |
| f | DR-02 | the submitter invitation refusal hint becomes `A submitter gets a key, not an invitation: femtocms keys create <name> makes one for the form's server.` The reader case disappears (item 7) |
| g | GA-12, HR-10, HR-18, SA-12, FI-19 | no `which the public cannot see` warning when the written entry's own collection is `public: false` (no public page shows that entry either). Public collections keep the warning |
| h | HR-03, GA-05 | CLI `media upload` of a private file prints `Uploaded: m_… (version 1, private to <c>)` and `A link that ends: femtocms media url m_…`, never the signed link. *Planner call:* `--json` prints the API answer unchanged (a program asked for it) |
| i | DR-33 | CLI `keys list` state `expired` for an unrevoked key whose expiry has passed (after `revoked`, `invited` and `invite expired`) |
| j | SA-02 | CLI `keys create --invite --json` answers `{ info, invitation, ticket }`, where `ticket` is the `fcmsi_…` text. *Planner call:* added, not renamed (`invitation` stays the note) |

Docs (reference, guide, MCP instructions):

- **Ledgers:** to remove lines that net to zero, trash them pair by pair, the return (the line that adds back) first and then
  its checkout, or leave them. Trashing every checkout first shows phantom stock in between (DR-20, GA-17).
- **Publishing in a `public: false` collection releases the entry inside the company:** readers see it from then on. A draft
  is "in preparation" for readers, who cannot tell it from nothing (DR-04, FI-15, FI-18). This goes in the reference
  (Entries, Role table) and in the MCP workflow step for publishers.
- **HTTP clients send a User-Agent:** Cloudflare may answer a default client signature (Python's `urllib` included) with
  `403 error code: 1010` before femtocms sees the request. That is plain text, not femtocms's JSON (DR-15, SA-11). One line in
  the HTTP API section and in `femtocms guide form`.
- **Dates without a time:** a `date` field stores an instant (a date alone becomes UTC midnight). For a calendar date (a
  birthday, a joining date), use a `text` field with `pattern` `^\d{4}-\d{2}-\d{2}$` (HR-06, SA-13, FI-07, FI-20).
- **Never wider compares `"*"` and visitor entries:** the delegate line in the MCP instructions gains `Your "*" and your none
  entries count too: an invitee's "*" must keep your none entries (payroll=visitor), and restricted collections must be named
  in both tables.` (DR-05)

## Storage and migration

Database version 20, migration `0018_v20.sql`. Two added columns and one partial index. No table rebuild, nothing deleted,
no data moved.

```sql
-- Schema 20 (femtocms 0.37.0): restricted collections (closed to "*") and child keys with a table of their own.
ALTER TABLE collections ADD COLUMN restricted INTEGER NOT NULL DEFAULT 0 CHECK (restricted IN (0, 1));
-- NULL: the key has its user's rights; else a role table (canonical JSON), met with the user's table at every request.
ALTER TABLE keys ADD COLUMN roles TEXT CHECK (roles IS NULL OR (json_valid(roles) AND json_type(roles) = 'object'));
-- Every authenticated request reads the restricted names (live or in the trash): only these rows are read.
CREATE INDEX collections_restricted ON collections (name) WHERE restricted = 1;
UPDATE settings SET value = '20' WHERE key = 'schema_version';
```

- **Authentication stays one statement.** `keyStatement` adds `k.roles AS key_roles` and
  `(SELECT json_group_array(name) FROM collections WHERE restricted = 1) AS restricted`, the predicate `restrictedNames`
  shares (one constant). A restricted collection in the trash is still read: it stays closed while it is there. The subquery
  reads only the partial index, so its cost is the number of restricted collections. *Left to the builder:* skip the subquery
  with a `CASE` on the table's `"*"` when no expansion can apply (no `"*"` of reader, contributor or editor) and the key has
  no table.
- `callerFromKeyRow` builds the effective table (expand, then meet) and keeps the stored text and the hidden names.
- `toCollection` / `CollectionRow` / the collection object gain `restricted`. The zod `baseShape` gains
  `restricted: z.boolean().optional()`.
- Upgrade prints the Action needed below. `dev`, `deploy` and `upgrade` apply it like every migration since version 3.

## Export and import

- A collection in an export carries `restricted` (`true` or `false`). Import: absent is `false` (files from 0.36.x and
  earlier), and anything but a boolean is `validation_failed` on `collections[i].restricted`. The file's `version` stays 1.
- Keys: child keys are not exported (unchanged), so `keys.roles` never appears in a file. Import never makes a child key.
- `deploy` (export then import) carries `restricted`.

## Docs

- **reference.md:** Collections (the `restricted` property); Role table (the lookup with restricted, managers and admins
  still reach it, the expanded table, never wider); Entries ("Drafts are visible only to..." becomes the contributor rule;
  publish in private = release inside the company; the warning skipped in private collections); Private files ("Who can open
  it" rewritten to the three cases, "A reader opens every file of the collection, also one that only a draft holds" removed,
  the write rule for ids); Trash and Revisions (contributor scope); Ledgers (removal order; balances count all lines while the
  caller sees only its lines); Stats (status refused for non-staff); Activity log (the visibility table: own rows for
  everyone but a submitter, contributor rows by target); Users and roles (the rights table row "Read drafts..." becomes "their
  own drafts" for a contributor; the reader row for the log; "Be invited"); Your own keys (child key `--roles`); Invitations
  (readers can be invited, the note without MCP); CLI, HTTP API, MCP tools; Export and import; Database version (20); Upgrade.
- **README:** the use-case table's "a department runs its own part" gains "and keeps its own collections closed"
  (restricted) and "an inbox that only HR reads".
- **MCP instructions:** the restricted line (admins), the contributor's read line (`- read published entries and the drafts
  you created; drafts of others are not shown to you`), the publish-in-private line, the delegate's never-wider line, and the
  "Your roles" line from the expanded/effective table.
- **guide.ts:** the User-Agent line in `guide form`. The form recipes are unchanged.
- **CHANGELOG 0.37.0**, with:

### Action needed (CHANGELOG draft)

- Run `femtocms upgrade` (database version 20). Collections start with `restricted: false`, and keys keep their rights.
- **Contributors now read only the drafts they created** (published entries as before). Where contributors reviewed each
  other's drafts, make the reviewer an editor in that collection. A contributor asking for another's draft gets `404`.
- **Private files open only for someone who can read an entry holding them, an editor (or above) of the collection, or the
  uploader.** A reader key no longer opens a file that only a draft holds. A site's server serving files of published entries
  is unaffected. Links already issued keep working until they end.
- **`status=draft`, `pending` or `all` from a caller who reads no drafts is refused** (`403`, or `401` without a key) instead
  of answering published entries. A script that sent `status=all` with a reader key drops it (or sends `status=published`).
- **A write that adds a file private to the collection which the writer may not open is refused** (`422`, worded as a
  missing file). A submitter's draft may name only files it uploaded.
- Readers now get `200` from `GET /api/activity` (their own key and user rows), where they got `403`.
- Usage (`GET /api/usage`, `femtocms usage`, MCP `get_usage`) now counts only what the caller reads: drafts, revisions and
  trashed entries only where it reads them, and only the private files it may open. A script that needs the whole site's
  numbers uses a manager's or admin's key. (Added by the acceptance fix Med-1.)
- CLI output: `keys list` shows `expired`; `media upload` of a private file no longer prints the link; `keys create --invite
  --json` gains `ticket`. Scripts that parsed the human output may need a look.

## Performance

- **Authentication:** the same single statement, plus one subquery over the partial index (one row read per restricted
  collection) and one more column. The meet and the expansion are in memory.
- **Lists for a contributor:** `(status = 'published' OR created_by = ?)`. With `status=draft` it is
  `status = 'draft' AND created_by = ?` on `entries_status`, the same reads as before or fewer.
- **Opening a private file as a reader or contributor:** the `EXISTS` scans the live (readable) entries of that collection
  until a match. One open (the media URL, `media url`, `media get`) reads at most the collection's entries.
- **Lists of files (acceptance fix):** acceptance measured 1,371 rows for a contributor's 100-file `media list` page (28
  media, 327 entries): the `EXISTS` ran per candidate row, so (page x entries). `mediaOpenSql({ many: true })` (the media list
  and its count, the media of the trash list, the contributor band of the log) makes the held list once per statement
  instead (`heldOnce`, a non-correlated list subquery): it reads each live readable entry of the band's collections that hold
  a file the caller did not upload once, splits its text at every `m_` (quoted as a JSON string, so it becomes a JSON array
  whose items after the first start with `m_`; an id never holds another `m_`, so each place it occurs starts an item) and
  looks the first 14 characters of each item up as a media id. An entry over 200,000 characters is checked with `instr`
  against each file of its collection instead, so no quoted copy nears D1's 2 MB value limit. Rows: the band's private
  files, the collections, those entries once and one lookup per `m_`; no schema change. Local rows read (miniflare) for a
  contributor with 100 files it may not open: media list page 30,236 → 549 (300 entries), 100,236 → 1,249 (1,000 entries);
  log page 39,120 → 1,005 and 229,153 → 2,038. The files the shown entries hold (`held`) now come first in the condition,
  so a reader's page of 100 entries each holding a private file reads 400 rows (5,451 before). An entry-to-media table stays
  unbuilt.
- **Entry answers:** no extra query for the files of the entry shown (see item 3).
- **Writes:** one `hiddenMedia` query, only when new private ids appear in the data.
- **Activity log:** the contributor and own-rows terms are primary-key lookups per row seen. A collection update with
  `restricted` changed runs one query of the affected users.

## Test plan

- **Unit (pure):** `expand` (each `"*"` kind; named restricted collections; no `"*"`; manager/admin/submitter untouched);
  `meet` (every pair of ranks, `"*"` none, visitor entries, an empty result); `checkedKeyRoles` (valid and invalid shapes);
  `widerKeys` over expanded tables (restricted named in one, both or neither); `describeRoles` on an expanded table.
- **Restricted:** `{"*": "reader"}` does not list, read, expand into, stat, open files of, or see log rows of a restricted
  collection; `{"*": "reader", "hr-files": "reader"}` does; a manager and an admin do; `{"*": "editor"}` writing there
  gets exactly what a write into an unknown collection gets (every route side by side, HTTP and MCP), no "Your roles" line
  names it, `{"*": "editor", "hr-files": "visitor"}` gets the ordinary `403` naming it as written, and prune leaves its files
  alone; a restricted public collection reads as public to everyone and is written only by named users (a `"*"` it does not
  reach gets exactly an unknown name's answer); switching on and off takes effect on the next request; the update
  answer's warnings name the right users (20 and more); a delegate cannot give it without naming it, and an invitee's `"*"`
  passes against it; `widerInvitees` with a restricted collection; `collection.update` row; export and import round trip;
  import of a file without `restricted`; a bad value refused.
- **Contributor scope:** two contributors and an editor in one collection. Each contributor's list (`draft`, `pending`,
  `all`), get, stats, expand, embed, preview, revisions, request-review, batch update, trash list and activity show only its
  own drafts plus published entries; the editor sees all; a balance counts all lines for everyone; unique and slug conflicts
  name a readable holder and hide an unreadable one; refusals that name entries skip the unreadable ones; a draft with no
  creator is invisible to contributors.
- **Private files:** reader opens a file held by a published entry, not one held only by a draft, a scheduled or an expired
  entry; contributor opens files of its own drafts and of published entries, not of others' drafts; the uploader opens its
  unheld upload; an editor opens all; a submitter none; a file held only by a revision or a trashed entry opens for editors
  and the uploader only; the same answer on every path (media URL with a key, `media get`, list, versions, trash list, copy,
  `media url`, entry `url`, `html=1` links, error naming); a signed link made before still opens; a preview still opens its
  entry's files; a write adding an unopenable id (field, list, Markdown) is refused, an id already stored is kept, a default
  is exempt, a submitter adds only its own uploads.
- **status refusal:** visitor `401`, reader / submitter / no role `403` on HTTP list and stats, CLI `entries list` and
  `entries stats`, MCP `list_entries` and `get_stats`; `status=published` passes; a contributor's `status=draft` passes;
  an invisible private collection is still `404`.
- **Own log rows:** a reader reads its own `key.redeem`, `key.rotate` and `user.update` rows (`200`) and nothing else; a
  delegate reads its child key's `key.refuse` with `keyId`; an admin's app key reads rows about the admin's own keys; a
  submitter is `403`; the union branches stay within D1's compound limit.
- **Child key tables:** `--roles reader` reads and cannot write (`403`), cannot use `/mcp`, cannot invite; wider refused with
  the hint (named key, `"*"` against a visitor, a restricted collection); invalid values `422`; narrowing the user narrows the
  child on its next request; widening the user does not widen it; an empty effective table reads as a visitor; `roles` on a
  plain key or an invitation is refused; `keys list` and `KeyInfo.roles`; `key.create` detail; `GET /api/me` `keyRoles`.
- **Reader invitations:** an admin invites a table of readers only; the note has no MCP line and the reader line; `login`
  exchanges it; the sign-in page refuses it without burning it and with the hint; a submitter is still refused with the new
  hint; a manager and a delegate are still refused by reach.
- **Small fixes:** each hint and output in item 8, including the CLI `Invalid API key` hint and `media upload --private`.
- **Migration:** a v19 database (collections, child keys, invitations) becomes v20 with `restricted = 0`, `keys.roles` NULL
  and the partial index, and every key still authenticates with the same rights.
- **Reads per request:** the existing query-count tests show the same number of D1 statements for an authenticated read, a
  write and an MCP `tools/list` as on 0.36.1.

### Real Cloudflare acceptance (a throwaway site, destroyed afterwards)

Deploy with the 0.36.1 CLI, set up the trial's shape in small (owner, a manager, two department heads as delegates, a
contributor in each, an auditor with `{"*": "reader"}`), then `upgrade` to 0.37.0.

1. **Upgrade:** database version 20, every old key works with the same reach, collections show `restricted: false`.
2. **Restricted:** the admin creates `hr-files` with `restricted: true`. The `"*"` reader and a GA head do not list it, read
   it or open its files (HTTP, CLI, MCP); HR's head named as editor does; the manager does. Switch `staff` to restricted and
   read the warning naming who lost access. The GA delegate is refused when inviting someone with `hr-files=reader`.
3. **Inbox:** two contributors file drafts in `hr-inbox`. Each lists only its own (`--status all`), gets `404` on the
   other's, cannot open the other's attachment, and is refused when putting the other's file id into its own draft. HR (the
   editor) sees all. Check the log views of both contributors.
4. **Files and drafts:** the auditor opens a published entry's private file over a bearer GET and gets `404` on a draft's
   file. A signed link made before the upgrade still opens.
5. **status:** the auditor's `entries list minutes --status draft` (CLI), `GET ?status=all` (HTTP) and a contributor's MCP
   `list_entries status: "all"` (passes) give the documented answers.
6. **Own rows:** a delegate makes a child key with `--ip 203.0.113.0/24`, uses it from elsewhere, and reads the `key.refuse`
   in their own `activity`. The auditor reads its own `key.redeem`.
7. **Narrow child key:** a head makes `keys create --child --roles reader --label report`, which reads and gets `403` on a
   write and on `/mcp`. A wider table is refused. A manager narrows the head, and the child narrows on its next request.
8. **Reader invitation:** the owner invites `audit2` (reader table). It is exchanged with `login`, and the sign-in page refuses
   the ticket without burning it.
9. **Small fixes:** spot-check the expired-key hint, the media not-found hint, the revision-only permanent delete hint, no
   warning when publishing in a private collection, `media upload --private` output, `keys list` `expired`,
   `--invite --json` `ticket`.
10. **Cost:** compare D1 rows read with the same calls on 0.36.1 (`wrangler d1 insights` or the guarded DB's `meta`): an
    authenticated read (expect + number of restricted collections), a private file open by a reader, a contributor's
    `media list` page over a collection of a few hundred entries, and an activity page for a contributor.

## Risks

- **"Restricted" read as "secret from everyone".** Managers and admins still reach it. Mitigated by the wording in the
  reference, the MCP instructions and the update warning. Owner answer 1 keeps the default `false`.
- **Workflows where contributors read each other's drafts** (peer review, a shared board) stop working. This is in Action
  needed. Such users become editors in that collection, or get a user each (as the reference already advises for agents).
- **Media open cost** on large private collections and contributor media lists (see Performance). Acceptance measured it;
  lists of files now check once per statement. An entry-to-media table stays the remedy for single opens if they prove costly.
- **Hidden-id writes.** The write check must cover every way an id enters data (fields, lists, Markdown, batch, `PUT`,
  revision restore). The test plan lists each one. A gap would reopen item 3.
- **Effective tables in two places.** The stored table (guards, `users list`, export) and the effective table (every access
  check) must never be swapped. `CallerUser` holds both, named apart. Tests cover a delegate guard with a restricted
  collection and with a narrowed child key.
- **A reader-only person versus a service account.** Both are tables of readers only. Invitations now work for both, but only
  an admin manages them (owner answer 2).
- **The status refusal** may surprise a script that sent `status=all` with a reader key. It is in Action needed.

## Left to the builder

- Helper names (`expandTable`, `meetTables`, `checkedKeyRoles`), where the hidden names are kept, how
  `visibleWhere` and `canRead` receive the caller's id, and the test layout.
- The `CASE` that skips the restricted subquery when no expansion can apply.
- Exact wording of the new hints, within the meaning given here, and how the CLI lays out the `restricted` and `roles`
  columns.
- Removing branches that item 2 makes unreachable.

## Decided (owner answers, 2026-12-21)

The owner answered the five questions exactly as recommended.

1. **A new `public: false` collection is not restricted by default.** `restricted` defaults to `false`. The admin
   instructions tell the AI to create a department's collection with `restricted: true`. Company-wide shared data (a staff
   directory, news) is also `public: false`, a closed default would hide it from every `"*"` reader without a word, and a flag
   that is always set explicitly is easier to read in an export (DR-14).
2. **Managers and delegates do not manage tables of readers only in 0.37.0.** `restricted` removes the need in DR-31 (the
   auditor's `"*"` no longer reaches `hr-files`), and the service-account boundary stays simple. Revisit if the next trial
   still needs it.
3. **The log shows the caller's own `user.*` rows** (who added them, every change of their table) as well as the rows about
   their own keys (item 5). Same branch; it answers FI-03 and FI-15 and shows nothing about anyone else.
4. **Balances keep counting every line**, others' drafts included, for readers and contributors too, so a total may not match
   the lines they can list (DR-29). Documented in the reference. The balance is the number the rule protects.
5. **Key tables only on child keys.** A narrower person is a narrower user (a table), and a narrower program is a child key of
   the person who runs it. `roles` on any other key creation or invitation is refused.
6. **Restricted collections stay hidden from callers they do not reach** (owner decision after Task 4, option A). "Your roles"
   descriptions leave them out entirely; a write naming one, on any route, answers as for an unknown collection, never with a
   restricted hint; anything else that would tell such a caller its name or existence behaves the same way. Visitor entries
   an admin wrote explicitly are unchanged and shown as written.
