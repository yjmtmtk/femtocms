# femtocms 0.38.0: reading the log from where you left off (`after`)

Status: approved by the owner (2026-12-22); built in 0.38.0. A refused `after` is `400 bad_request` (as every refused query value), not `validation_failed` (422). Branch `after0380`.

## Intent

femtocms is shared by people and AIs ("api, data, schema, role, log"). An AI that works with others needs to notice what
changed since it last looked. The owner decided (2026-12-22) that femtocms does not push notifications: each AI looks at
the log at a sensible moment by itself, which every AI can already do. femtocms only makes that look correct and cheap.

Today the log is shaped for a person browsing it: newest first, paged by `offset`, narrowed by time (`since`). Polling with
it can miss or repeat rows (rows sharing a time, rows written between pages shift the offsets), and a caller who sees few
rows re-reads the same invisible rows on every look. `after` fixes that with one parameter.

## Goals

- `after=<row id>` returns the log rows after that row, **oldest first**, that the caller may read (the same visibility rule
  as today, unchanged).
- Each answer says where to continue: `nextAfter`. Passing it back next time gives every later row exactly once, never a
  row twice, never a gap, however many rows arrive meanwhile.
- A look that finds nothing new is cheap; a look's cost is bounded however much happened since.
- Same on every channel: HTTP API `GET /api/activity?after=`, CLI `femtocms activity --after <id>`, MCP `list_activity`
  with `after`.

## Non-goals and anti-goals

- No push: no webhooks per key, no WebSocket, no Durable Objects, no email, no Cron work. (Anti-goal: anything an AI
  must keep running to receive.)
- No cursor stored on the server per key or user. The caller keeps its `nextAfter` (in its memory, a file, or a femtocms
  entry it writes); losing it only means looking at the latest rows again.
- No change to who may read which row.

## Approaches considered

1. **Push (webhook per key / WebSocket).** Rejected by the owner: most AIs (a chat session) cannot be woken from outside,
   only always-on programs could use it, and it adds delivery, retry and target-safety rules. Not something only femtocms
   can do.
2. **Keep polling with `since` (time).** No change, but ties and page shifts make it lossy, and the caller must dedupe.
3. **`after` (row id cursor), chosen.** Row ids only grow (`INTEGER PRIMARY KEY`; retention deletes only the oldest rows,
   and D1 serializes writes, so a row committed later always has a larger id). Smallest addition that makes polling exact.

## The design

- **Parameter.** `after`: a non-negative integer (a row `id`). `after=0` starts at the oldest row kept. Anything else (a
  negative number, a fraction, text) is `400 validation_failed`, never ignored.
- **Order.** With `after`, rows come oldest first (`ORDER BY id ASC`). Without it, nothing changes (newest first).
- **Combines with** `user`, `action`, `collection`, `target`, `since`, `until` and `limit` (each narrows as today).
  **Refused with** `offset` (`400`, hint: "after continues from nextAfter; drop offset").
- **Bounded look (scan window).** One request examines at most a fixed number of rows past `after` (proposal: the site's
  list maximum, 1,000 on Paid / 100 on Free, or a smaller fixed window if measurement says so), returns the visible ones
  among them up to `limit`, and answers:
  - `items`: the visible rows, oldest first;
  - `nextAfter`: the id of the last returned row if the page filled up (`items.length == limit`), otherwise the id of
    the last row the request examined (so invisible rows are never examined again), or `after` itself when there was
    nothing past it;
  - `hasMore`: whether rows past `nextAfter` existed when the request ran (call again right away if true);
  - `limit`, `after` echoed. No `offset`/`nextOffset` in this mode.
- **Visibility.** Exactly the current rule per caller (visitors `401`, submitters `403`, readers their own key and user
  rows, contributors/editors by their table, managers by reach, admins all). Hidden restricted collections stay hidden: a
  row the caller may not read is never returned and nothing about it is described.
- **What `nextAfter` reveals.** It may be the id of a row the caller cannot read. Row ids are already visible on readable
  rows, so their gaps already show how many unreadable rows lie between; `nextAfter` adds only the trailing gap (that
  something happened, never where or what). Accepted and documented.
- **Retention.** Rows older than 365 days are removed as today; an `after` older than the oldest row kept simply
  continues from the oldest row. An `after` beyond the newest row is refused (`400 bad_request`, owner 2026-12-22): it comes from a log started again (a recreated site), and answering nothing would let the caller wait in silence.
- **CLI.** `femtocms activity --after <id>` prints rows oldest first and, last, `Next: --after <nextAfter>` (and that
  `hasMore` is true when it is). `--json` gives the answer as is. `--after` with `--offset` is refused like the API.
- **MCP.** `list_activity` gains `after`; the answer includes `nextAfter` and `hasMore`. The instructions add one line:
  to see what changed since you last looked, call `list_activity` with the `nextAfter` you kept, then keep the new one.
- **Docs (reference, README, guide).** A short "Checking for changes" passage: femtocms does not notify; an AI in a chat
  looks at the start of its work, an always-on program every few minutes; keep `nextAfter` where you keep other notes
  (never in a public place); `hasMore` means look again now.

## Constraints

- No database version change expected (`id` is the rowid; the scan uses the primary key). If measurement shows a role
  branch needs a new index, that is a schema change and comes back to the owner first.
- Rows read per look: about the rows examined (≤ the window) plus the visibility lookups they already need; a look with
  nothing new reads almost nothing. Pinned by tests on the 1,000-entry rows-read site for an admin, a `"*"` contributor
  and a table without `"*"`.
- Same rules on HTTP, CLI and MCP; unknown or mistaken input is refused, never ignored.

## Left to the builder

- The window size within the bound above, chosen by measurement (miniflare rows read) and stated in the reference.
- How the existing branch reads (tables without `"*"`) are expressed in `after` mode, as long as each branch is bounded
  by the window and the visibility rule is the same function as today's.
- Exact wording of hints and the CLI's last line.
