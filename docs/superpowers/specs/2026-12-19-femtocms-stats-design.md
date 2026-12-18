# femtocms 0.27.0: `?stats=` — count, sum, average, min and max of number fields

Status: approved by the owner on 2026-12-19 ("statsオススメでGO").

## Why

People ask an AI for totals: "December's sales", "the average price of these products", "the largest order".
Today the AI reads every entry and adds them up itself. The cost grows with the number of entries. It also means
many requests on a large collection.

The database can answer in one statement. This is something an AI cannot reproduce cheaply, which is the bar
femtocms sets for new features.

## Goals

- One read that answers count, sum, average, minimum and maximum of one or more number fields. It covers the
  entries a list with the same `filter` and `status` would match.
- The same visibility as the list. A visitor's stats cover only what the visitor's list would show.
- The same shape on HTTP, the CLI and MCP.

## Non-goals (this release)

- Grouped stats (per author, per month, per category). If needed later, they follow the ledger's rule: group only
  by a `reference` or `select` field.
- Stats of dates (oldest/newest), text or booleans.
- Showing stats in pages (`data-*` in embed.js or server render).
- Stats inside a nested `list` field.

## Anti-goals

- A second query language (`aggregate=sum(price)`, expressions). One parameter, one fixed set of numbers.
- Silently ignoring a parameter the stats read does not use.

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **A. `?stats=<fields>` answers stats only, like `?balance=1`** | Takes only `filter` and `status`. The answer holds no items | **Chosen**: an AI asking for a total gets just the total |
| B. `stats` added next to the page, like `total=1` | `limit` is at least 1, so a total always comes with items; `limit`/`sort` would apply to items but not to stats, which confuses | Dropped |
| C. Separate `sum=`, `avg=`, `min=`, `max=` parameters | Four names to learn; `min`/`max` read like bounds | Dropped |
| D. A balance without `min`/`max` as a plain total | Mixes a range rule with reporting; only one field per collection; drafts always count | Dropped (balance stays a range rule) |

## The read

```
GET /api/<collection>?stats=amount,qty&filter[date][gte]=2026-12-01&status=published
```

```json
{
  "entries": 128,
  "stats": {
    "amount": { "count": 128, "sum": 452000, "avg": 3531.25, "min": 500, "max": 28000 },
    "qty":    { "count": 120, "sum": 310, "avg": 2.5833333333333335, "min": 1, "max": 9 }
  }
}
```

- `stats=<field>[,<field>…]`: 1 to 10 distinct top-level fields of type `number`. These are refused with
  `bad_request`, naming the field and saying what to do: an unknown name, a field of another type, a duplicate,
  more than 10, or an empty value.
- `entries`: the number of entries the filters match (the same count `total=1` gives).
- Per field:
  - `count`: matched entries whose value for that field is a number. An empty value is not counted.
  - `sum`: the sum of those values, `0` when `count` is 0.
  - `avg`: `sum / count`, `null` when `count` is 0.
  - `min` / `max`: `null` when `count` is 0.
- Only values stored as JSON numbers count. If a value is stored as text (from before the field was a number),
  it is not counted. Use SQLite's `json_type` to tell the two apart.
- Allowed together with `stats`: `filter[...]` (every operator a list takes) and `status`. Every other list
  parameter (`limit`, `offset`, `sort`, `fields`, `expand`, `total`, `html`, `balance`) is `400 bad_request`
  naming it. Names starting with `_` are skipped, as on every read.
- Visibility and roles: exactly the list's. A visitor sees only public collections and published, live entries. A
  scoped key sees only its collections. `status` works as on the list for whoever may use it.
- Caching: a keyless answer is cached like a keyless list (`public, max-age=60`); keyed answers are not.
- A `single` collection: `bad_request` (stats are for lists).
- Numbers: SQLite computes in 64-bit floats for `avg` and for sums of non-integers. Sums of integers stay exact
  up to 2^53. The answer carries numbers as JSON numbers.

## CLI

`femtocms entries stats <collection> <field>[,<field>…] [--filter <expr>…] [--status <s>]`

- Filters take the same form the CLI's `entries list` uses. Reuse its parsing.
- Human output: a table, one row per field, with columns `field count sum avg min max`, then `entries: <n>`.
  `--json` prints the HTTP answer.

## MCP

`get_stats { collection, fields: string[], filter?, status? }`, for every staff role, with the `READ` annotation.

- `filter` takes the same shape `list_entries` takes.
- The description says it is for totals and averages, so the AI should not page through `list_entries` to add
  numbers. It also says `avg`/`min`/`max` are `null` when nothing matched.

## Docs

- reference.md: a "Stats" part of the list read, the CLI and MCP table rows, and one line in the Ledgers
  section on the difference between the two reads. `?balance=1` always counts drafts and groups by `by`;
  `?stats=` follows `status` and does not group.
- CHANGELOG `## 0.27.0`.

## Cost

One statement reads every matching row, like `total=1`. A field index on a filtered field narrows the rows; the
aggregate still visits each matching row. This is fine for tens of thousands of entries. Say so in the reference.

## Left to the builder

- Where the code lives. Reuse the list's `whereSql` builder rather than copying it.
- The exact wording of errors and hints, in the house style.
- Whether `entries` and the field aggregates come from one statement (preferred) or two.
