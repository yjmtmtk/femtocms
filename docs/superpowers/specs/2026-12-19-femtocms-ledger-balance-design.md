# femtocms 0.26.0 — ledgers: a number field whose sum per group has a bound

## Intent and the why

Some numbers change from many hands at once: stock, the seats left at an event, points. Today an AI (or a page) does
read → compute → write on one stored number. A local experiment on 0.25.1 (20 buyers each taking one from a stock of 10)
ended with stock 9 and twenty `200` answers: nineteen sales vanished without an error. femtocms's guarded UPDATE only
protects the server's own read; the client's read is not part of it, and "write 9" over "9" is a valid write.

The owner's answer: do not keep the number at all. Keep a **ledger**: every change is a line (`+10 入荷`, `−1 販売`,
`−2 予約 山田さん`), and the balance is the sum of the lines. Lines are only ever added (or trashed), so nothing is
overwritten and nothing drifts, the history is the ledger itself, and it fits the submitter role exactly: a public form
key can only add a line.

femtocms needs two things for that, and nothing else:

1. **Refuse a line that takes the balance out of its range** (sold out, over capacity), atomically, even when many lines
   arrive at once.
2. **Read the balance** in one request, including lines the reader cannot see (form submissions are drafts).

## Goals

- A ledger is an ordinary `list` collection. A `number` field declares `balance`: the sum of that field over the
  collection's lines, per value of another field (`by`), stays within `min` / `max`.
- Every write that changes a group's sum is checked atomically, in the same D1 batch that writes, like `unique`.
- The balance can be read by anyone who can read the collection (a visitor of a public collection, a reader key scoped
  to it), and it counts drafts. So a reader key in a page shows "残り 3 席" while the reservations (drafts, with names)
  stay invisible to that key.
- Works over HTTP, CLI and MCP, in batches, and survives export / import.
- **Keys that write a ledger live on a server** (the site's own Worker, PHP, a back office program), never in a page.
  The server enforces the business rules of a line (party size 1–4, no positive lines from the public); femtocms
  enforces only what nobody else can: the range of the sum under concurrent writes. A key in a page can send any
  amount (`+100` seats, `-50` to take all), so the docs say so plainly. Owner's framing: `embed.js` and keys in pages
  are not the main path; production forms are server processing.

## Non-goals

- A new collection kind. The owner chose "a field rule" (approach 1): no `kind: "ledger"`.
- A general `sum` / aggregation for lists (sales totals, hours). An AI can page through and add; only the balance
  needs the server (atomic refusal, counting rows the reader cannot see).
- A "public balance" switch. A scoped reader key in the page reproduces it (owner's call).
- Showing balances through `embed.js` / server render attributes. A page script with a reader key does it; revisit
  when a real site asks.
- Reservations of time slots, overlapping ranges, waiting lists, payments.
- Fences for ledger keys held in a browser (a sign rule for submitters, a per-role line cap, split "in" and "out"
  ledgers). Considered after the builder check (a page key could post `+100` or `-50`) and dropped: the key belongs on
  a server. If static sites without a server need ledgers later, splitting in/out ledgers by collection (scopes then
  decide who may add) is the recorded way forward.
- Fixing silent overwrites of ordinary edits (read → PATCH of articles, kanban cards). Separate issue, recorded.

## Anti-goals

- A stored running total that must be kept in step with the lines. The balance is always computed from the lines.
- Any path that lets a sum leave its range: create, update, batch, trash, restore, revision restore, import.
- A balance read that reveals anything about drafts beyond the group sums (no filtering by other fields).

## Approaches considered

1. **A field rule on `number`** (chosen): `"balance": { "by": "item", "min": 0 }`. Same family as `unique` and `index`;
   no new concept; the ledger can carry any other fields (reason, name, email).
2. **`kind: "ledger"`** with fixed fields: easy to explain, but adds a kind and is cramped for real lines.
3. **A bound on the referenced entry** (event.seats ≥ count of reservations): fits capacity only; cannot express
   stock coming in. Leaves the ledger idea.

## Design

### Definition

On a top-level `number` field:

```json
{ "name": "qty", "type": "number", "integer": true, "balance": { "by": "item", "min": 0 } }
```

- `balance.by` (optional) names a top-level field of the same collection whose value forms the group: `reference`
  or `select`, not `multiple` (not `text`: group values are listed to readers who cannot see drafts, see below). Without `by`, the whole collection is one group (a points bank).
- `balance.min` and/or `balance.max`: integers; at least one; `min ≤ max` when both.
- The field must be `integer: true` (sums stay exact).
- At most one `balance` field per collection.
- Defining `balance` builds its own index that answers a group's sum from the index alone: `(collection_id, <by>,
  deleted_at, <qty>)` in the expressions the check and the read use (without `by`: `(collection_id, deleted_at,
  <qty>)`). Each check and read still visits every line of the group in the index: fine for thousands of lines per
  group; the reference says so.
- Refused (`validation_failed`, naming the path): on any other type, inside a `list`, without `integer`, with neither
  bound, `min > max`, a `by` that is missing, is the field itself, has another type, or is `multiple`, a second
  `balance` field, `kind: "single"`.
- Removing or renaming a field that a `balance.by` names is refused unless the `balance` changes in the same update
  (`renamedFrom` on the `by` field carries the name into `balance.by`).

### What a line is

- A line is any entry of the collection not in the trash, **whatever its status** (draft, published, scheduled,
  past `unpublishAt`). Publishing is about who sees a line, not whether it happened.
- **Status can carry the business state** (owner's framing): in a reservations ledger a draft is a provisional
  booking (仮予約; a submitter can only make drafts, so the form makes exactly that), publishing is confirming it
  (本予約; `publishedAt` is when, the activity log says who), trashing is cancelling it. Both hold their seats, so
  confirming never fails for lack of room and the ledger cannot be overbooked. "Published" in a non-public
  collection shows nothing to visitors: who sees a line is decided by the collection's `public` and by keys, not by
  the status. The docs say this in the Ledgers section.
- An empty `qty` counts as 0. A line with a `qty` but no `by` value is `validation_failed` on the `by` field when the
  collection has `by` (every line belongs to a group).
- The group's balance is `SUM(qty)` over its lines.

### The check

- Every write that changes some group's sum checks that each group it touches ends within `[min, max]`:
  - create (single, batch, submitter form),
  - update (a new `qty`, or a new `by` value: both the old and the new group),
  - moving to the trash (the line leaves its group), restoring from the trash (it comes back), restoring a revision,
  - trashing or restoring a whole collection does not check (the ledger leaves or returns as a whole),
  - emptying the trash and deleting for good change nothing (trashed lines already count as gone).
- **The end state is checked**, not each step: a batch `[-1, +10]` on a balance of 0 is fine (it ends at 9), as
  import already is. Atomic: after the writes, the same D1 batch runs one assertion statement over the touched groups
  that fails the batch when any group is out of range (the `assertChanged` pattern in write-plan.ts). D1 runs a batch
  as one transaction, so concurrent writes cannot slip between the writes and the check.
- **Refused** with `409 conflict`: `This would take the balance of qty for item "e_abc" below 0 (it is 1)` / `above 30`.
  The hint says what to do (`Nothing is left for e_abc.` / for an admin trashing the opening line: `Lines still use
  it.`). For a caller who cannot read the collection (a submitter on a private ledger) the message names neither the
  group nor the current balance: `No room left for this line`.
- A batch is all or nothing already: a refusal refuses the batch; the error names the group and the `index` of the
  first item that touches it.
- Import: after the import, every group must be within range, else the import is refused with `conflict` naming the
  first group out of range (nothing imported).
- Changing a `balance` (adding it, moving `min` / `max`, changing `by`) on a collection whose lines already break the
  new range is refused with `conflict`, naming up to 5 groups and their balances.

### Reading the balance

- HTTP: `GET /api/<collection>?balance=1` answers `{ items: [{ <by>: <value>, <field>: <sum> }], limit, offset,
  hasMore }` (plus `nextOffset`), one item per group that has lines, ordered by the group value. Without `by`:
  `{ items: [{ <field>: <sum> }] }`.
- `filter[<by>]=<value>` narrows to that group and always answers one item, with sum 0 when it has no lines.
  `filter[<by>][in]=a,b` answers those groups. **No other list parameter** is allowed with `balance=1` (other filters,
  `sort`, `fields`, `expand`, `html`, `total`): `bad_request`. This keeps drafts from being probed by other fields.
- Who: anyone who can list the collection (a visitor of a public one, a scoped reader, staff). The sums count every
  line, drafts included, as defined above.
- CLI: `femtocms entries balance <collection> [<by value>]` prints a table (`--json` as the HTTP answer).
- MCP: `get_balance { collection, by? }`.
- `GET /api/collections/<name>` shows the `balance` in the field definition, so an AI knows the ledger rules.

### Documentation

- reference.md: the `balance` option in the field table and its own section "Ledgers" (what a line is, the check, the
  read, the 仮予約 / 本予約 / cancel reading of draft / published / trash, where the keys live: the writing key on a
  server that checks each line; any key that reads the ledger (a reader sees published lines, so confirmed bookings
  with names) also lives on the server, which shows the visitor only the balance).
- `femtocms guide form`: a reservation variant done the server way (an `events` collection, a `reservations` ledger
  with `seats` as `balance` by `event`, an opening `+capacity` line per event written by staff, bookings as negative
  lines sent by the site's server, which answers the visitor `409` as "full").
- MCP instructions and the `create_entry` / `save_entries` descriptions mention the 409 for ledgers.
- The column `contact-form` and the news post come after the release.

## Calls made after the builder check

- `by` is `reference` or `select` only. Group values are listed to anyone who can read the collection, drafts
  included; a `text` group (an email, a name) would list personal values from form drafts.
- The end state of a write or batch is checked, not each line in order (one assertion statement after the writes).
- The balance has its own covering index; no stored total (anti-goal), so cost grows with lines per group.
- Already true today, kept: a revision cannot be restored onto a trashed entry (`not_found`); a write the key's limits
  let through counts even when the balance refuses it.

## Review focus (most likely to bite)

1. Two lines for the same group in one batch, and many concurrent requests: the final balance never leaves the range
   (test with concurrent creates against `min: 0`).
2. Trash and restore paths (single entry, `trash` restore by id, revision restore onto a trashed line?) each re-check.
3. Changing `by` on an existing line checks both groups.
4. A submitter on a private ledger learns nothing beyond "no room".
5. `balance=1` combined with any other parameter is refused, not silently ignored.

## Left to the builder

- The exact SQL of the guard and the read (one `GROUP BY` over the index), and where it plugs into `write-plan.ts`
  next to `uniqueGuard`.
- Error message wording beyond the shapes above.
- How the CLI prints groups whose `by` is a reference (the id, or the referenced title if cheap).
