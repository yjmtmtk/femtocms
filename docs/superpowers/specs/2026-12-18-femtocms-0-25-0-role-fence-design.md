# femtocms 0.25.0 — roles as a firm fence: key expiry, key write limits, the submitter role, user scopes

Date: 2026-12-18. Status: approved direction (owner), design for review.

## Intent and the why

The owner reframed femtocms away from "a CMS": **femtocms = AI + DB, schema, role.**
The AI is the interface and the judge, the DB keeps data undoable (trash, revisions), the schema is the shape,
and the role is how far each actor reaches. A role is the 5W2H of what may happen: Who (the key holder),
What (the action), Where (which collections), When (until when), How much (how many), How (which channel),
Why (the recorded purpose). The activity log is the 5W2H of what did happen.

The owner's point: **a firm fence makes operations flexible.** When the system guarantees how far a key reaches,
the owner can safely hand keys to outside writers, temporary staff, a public form, or someone else's AI agent.
Judgments that need the current data ("if the slot still has room", "if two approvals exist") are not roles:
the AI makes them for trusted staff, and for untrusted visitors the flow becomes two steps (request, then the AI or staff confirms).

Two concrete needs drove this release:

1. **Receiving from outside** (inquiries, booking requests, reviews, job applications) without a new "forms" feature:
   a key placed on a public page that can only create drafts in one collection, reads nothing, and is capped (for example 5 a minute and 100 a day).
2. **Assigning collections to people**: on a site with news and columns, A handles news and B handles columns.
   Today a role covers the whole site, so this is impossible.

An inventory of today's mechanisms (roles, owner, local owner key, OAuth child keys, preview URLs, invites,
upload sessions, plan caps) showed every 5W2H axis already exists somewhere, except three on keys:
narrowing, expiry, and per-key limits.

## Goals

1. **Key expiry.** A key may carry `expiresAt`. After it, the key is refused.
2. **Key write limits.** A key may carry up to three limits, each a count per window: a minute, an hour, a day, a month or a year (for example `5/minute` and `100/day`). Over any of them, writes are refused until that window ends.
3. **The `submitter` role.** Creates drafts in its scope's collections. Reads nothing a keyless visitor cannot read. Nothing else.
4. **User scope.** A user may carry `collections`: the collection names it may work in. Outside them the user is treated as a keyless visitor for reads and refused for writes.

## Non-goals

- Per-key What or Where (narrowing a key below its user's role or scope). The axes live on the user (role, scope) and the key (expiry, limit) only.
- Folding preview URLs, invites, OAuth child keys or the owner key into one model. Possible toward 1.0; not now.
- Different roles in different collections for one user ("editor in news, contributor in columns"). Use two users.
- Row-level permissions (per store, per field). The existing hard-coded "own only" and "unused media" rules stay as they are.
- Turnstile or other bot checks, posting from plain HTML forms without JavaScript, file uploads by submitters,
  notifications on new submissions, automatic deletion after a retention period. Each can come later from a real request.
- Rolling windows, windows of arbitrary length ("per 15 minutes"), per-action limits, read limits. Limits count writes in fixed calendar windows.
- Changing a key's expiry or limit after creation. Rotate the key instead (`keys create --replace`).

## Anti-goals

- A public key that can read anything a keyless visitor cannot (drafts, media list, trash, revisions, usage, users, activity, private collections, MCP).
- A submitter that can write anywhere because its scope was forgotten.
- Personal data from submissions readable by staff whose scope does not include that collection.
- A spammer exhausting the site's D1 write quota through a public key.
- Existing sites changing behavior on upgrade: no scope means the whole site, no expiry means forever, no limit means no limit.

## Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | Expiry and write limits on keys; `submitter` role; scope (collection list) on users | Four small additions; reuses roles, drafts, publish, trash, activity log; scope also replaces a "this collection accepts submissions" flag and protects personal data | **Chosen** |
| B | Full 5W2H per key (What and Where per key), and fold preview, invite, OAuth children into it | Cleanest model, but a large rewrite of auth before any real need | Later, toward 1.0 |
| C | A collection flag "accepts submissions" plus a visitor role | Needs a second mechanism for "A does news, B does columns" and a separate rule for who reads submissions | Rejected: scope covers both |
| D | Cloudflare Workers Rate Limiting binding for limits | Limits fixed in the deploy config, per location and approximate; cannot be set per key at runtime | Rejected: a D1 counter per key and day |

## Design

### The five-plus-one roles

`submitter` joins `admin`, `manager`, `editor`, `contributor`, `reader`. It sits beside `reader`, not below it:
reader reads and writes nothing; submitter writes drafts and reads nothing beyond the public.

| | reader | submitter | contributor |
|---|---|---|---|
| Read what a keyless visitor reads | yes | yes | yes |
| Read private collections | yes (in scope) | no | yes (in scope) |
| Read drafts, media list, trash, revisions, usage, preview | no | no | yes (in scope) |
| Create a draft | no | yes (in scope only) | yes (in scope) |
| Anything else (edit, request review, upload, MCP, preview URLs) | no | no | as today |

A submitter:

- creates entries only as drafts (a `status` of published, or publish fields, are refused, not ignored);
- may send `slug` and every schema field; the schema validates the data as for anyone else;
- gets back only `{ id }` (no entry body, no `createdBy`, no warnings that reveal other entries);
- is refused, not silently narrowed, on every other route and every out-of-scope collection, with a hint;
- cannot use `/mcp` (like reader) and cannot connect by OAuth;
- may hit a `unique` conflict. That answer says only that the value is taken. This is intended: a one-per-slot booking uses a `unique` field.

### User scope

`users.collections`: `NULL` (the whole site, as today) or a non-empty list of collection names.

- **Who may have one:** submitter (required, never `NULL`), reader, contributor, editor. A manager or admin never has a scope: their work spans the site (emptying the trash, people, the shape of the site). Setting a scope on them, or giving the manager/admin role to a scoped user, is refused unless the scope is cleared in the same call.
- **The one rule:** outside its scope, a scoped user is a keyless visitor for reads and is refused for writes.
  This covers entries (list, get, drafts, create, update, publish, unpublish, trash, restore, revisions, request review, preview URLs, batch writes), collection definitions (lists show only scope collections), the trash list and restore, private collections, and reference expansion (an out-of-scope entry expands as a visitor would see it).
- **Media for a scoped user:** media is shared across collections, so a scoped editor or contributor gets contributor media rights: upload; trash, restore or delete for good only its own uploads that no entry uses; no `force`, no prune, no alt-text edits on others' media. The media list stays readable as today (it is metadata).
- **Names, not ids:** collection names cannot change, so the list holds names. A name that does not exist (yet, or any more) is allowed and simply matches nothing; listing users shows each scope as stored.
- **Who sets it:** whoever may manage that user (`canManageRole`): a manager for editors and contributors (managers have no scope), an admin for anyone. Submitter and reader users are managed by admins only, like readers today.
- **MCP:** a scoped contributor's or editor's MCP session lists and describes only its scope's collections, and the instructions say which collections it works in.
  `invite_user` and `update_user` accept `collections` (and `null` to clear).

### Key expiry

`keys.expires_at`: `NULL` (never) or a time.

- Set when the key is created: CLI `keys create <user> --expires <date|duration>` (an ISO date or date-time, or `7d`, `12h`; a bare date means the end of that day in UTC), HTTP and MCP `invite_user` `expiresAt`. A time in the past is refused; there is no upper bound.
- An expired key is refused like a revoked one, with its own error code `key_expired` and a hint ("ask a manager or admin for a new key").
- **OAuth children:** a child key gets its parent's `expires_at`. Revoking or expiry of the parent ends the children, as revoking does today.
- The owner's keys may have an expiry, but the owner's last key that has no expiry cannot be revoked, and creating the owner's key with an expiry while it has no other non-expiring key is refused (nobody locks the site out).
- `keys list` shows `expiresAt` and marks expired keys.

### Key write limits

`keys.limits`: `NULL` (no limit) or a list of one to three limits, each `{ count, per }`, where `per` is `minute`, `hour`, `day`, `month` or `year` and `count` a positive integer. At most one limit per window. Written as `<count>/<per>`: `5/minute`, `100/day`, `3000/month`.
A counter table holds `(key_id, per, window_start, count)`.

- **Windows are fixed and in UTC.** A `day` runs from 00:00 UTC (09:00 in Japan), a `month` from the first of the month 00:00 UTC, a `minute` and an `hour` from the start of the UTC minute or hour. Not rolling: a burst at a window's edge may reach twice a limit across two windows, which is accepted. The reference says so plainly.
- **What counts:** every request that writes (create, update, publish, unpublish, trash, restore, batch, upload, people and key changes). Reads never count. A batch counts its items, not 1.
- **How:** before the write, one batch of conditional increments, one per limit, each raising its window's counter only while it is below the limit. If any did not change, the write is refused with `rate_limited` (HTTP 429), `Retry-After` until the end of the window that is full, and the error names that limit (`"100/day"`). Counts already raised for the other limits, and the count of a write that then fails, are not given back: conservative.
- **Combining is the flexibility:** `5/minute` and `100/day` stop a burst and cap a day; `3000/month` alone fits a partner service billed monthly; `20/hour` fits an AI agent working through a backlog.
- **OAuth children share their parent's counters** (counted on the root key), so connecting apps cannot multiply a limit.
- **Submitter keys must have at least one limit**; a submitter key created without one gets `5/minute` and `100/day`.
- Counter rows of windows that have ended are removed opportunistically; they never matter for the check.
- Set with CLI `keys create <user> --limit 5/minute --limit 100/day` (repeatable), HTTP and MCP `invite_user` `limits: ["5/minute", "100/day"]`. A malformed limit, a duplicate window, or more than three are refused.
- `keys list` shows the limits and the current count of each window.

### Storage, export, upgrade

- Schema 12, migration `0010_v12.sql`: the role CHECK gains `submitter` (rebuilding `users` the way 0007 did), `users.collections` (TEXT JSON, NULL), `keys.expires_at`, `keys.limits` (TEXT JSON, NULL), table `key_counts(key_id, per, window_start, count, PRIMARY KEY(key_id, per, window_start))`.
- Export and import carry `collections`, `expires_at`, `limits`; not counters.
- `upgrade` prints no Action needed: unscoped users, keys without expiry or limit behave as before. `femtocms/render` is unaffected.

### Documentation

- Reference, Users and roles: one short paragraph of the model (role and scope on the user; expiry and write limits on the key; what each axis means), the table with the `submitter` column and the scope rule, and a worked example for each driving need: a contact form (`users add contact-form --role submitter --collections inquiries`, `keys create contact-form --label "contact form on /contact" --limit 5/minute --limit 100/day`, a `fetch` with the key from the page), and "A does news, B does columns".
- The note "there are no per-key permissions" becomes: keys add only expiry and write limits; what a key may do comes from its user.
- Security notes: a submitter key is meant to be public; what it can and cannot do; a spammer can use up its limits and stop the form until the window ends (rotate the key, or lower the limit), never the site's quota.
- Guide and MCP instructions: tell the AI that a form key is a submitter with a scope and write limits, and that a person can be scoped to collections.

## Calls made after the builder check

These were open after a builder read the design; each is decided here and marked as the designer's call.

1. **Changing a role to or from `submitter`** is refused while the user has active keys, with a hint to revoke them first (`keys revoke`, or `users remove` then `users add`). A submitter key is public, so it must never silently gain reads; and a key made without limits must never silently become a public form key. No other role change is affected.
2. **Restoring a removed user** (`users add` with its name): a scope given in the call replaces the stored one. With none given, the stored scope stays if the new role may have one, and is cleared if the new role is manager or admin (they are site-wide by definition). Restoring as submitter with no scope stored and none given is refused.
3. **What uses up a write limit:** every write, whatever the channel (HTTP, CLI, MCP tool calls). An upload counts once when it starts (a single `PUT`, or creating an upload session); its parts and its completion do not count. A batch of n items needs n left in every window, or the whole batch is refused (batches are all or nothing already); nothing overshoots.
4. **A scoped editor's or contributor's media rights are exactly a contributor's:** upload with alt text; trash, restore or delete for good its own uploads that no entry uses. No alt-text edits, no replace, no version restore, no prune, no `force`, even on its own uploads. No new "own" rule in the media checks.
5. **The owner's keys cannot have limits** (refused when creating one). Expiry on owner keys keeps the guard above: the owner always keeps one key with no expiry.

6. **A key with write limits or an expiry cannot create keys** (found in the Task 5 review). Otherwise a limited or expiring manager or admin key could mint an unlimited, never-expiring key, so limits and expiry would not narrow. Comparing limit sets would not be enough either: each new key has its own counters. OAuth children are unaffected: they copy the expiry and share the root's counters.

## Review focus (most likely to bite)

1. **Role checks written as "anything but reader/public".** Every `isStaff`, `canPublish`, role rank or role list must be checked so that `submitter` passes none of them except creating a draft in scope.
2. **Scope leaks through side doors:** reference expansion, `fields=`/`expand=`, `/api/render` with a key, feeds and sitemaps (public, so fine), activity labels, unique-conflict messages, batch writes mixing collections, the trash list.
3. **A scoped editor and media in use by another collection.**
4. **Expiry and limits on OAuth children**, and the owner lock-out guard with expiring owner keys.
5. **Counter correctness under concurrent writes** (the conditional increments), several limits at once, batches, and window edges (UTC month and year ends).

## Left to the builder

- Exact error codes besides `key_expired` and `rate_limited`, hint wording, CLI flag for changing a scope (`users set-collections <name> <list|--all>` is a suggestion).
- How the scope check is threaded through core (one helper is expected, e.g. `inScope(ctx, collectionName)`).
- Test layout.
