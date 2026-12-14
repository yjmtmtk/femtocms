# Date formats (`data-date-format`) — short design

## Why

Dates are formatted only by `toLocaleDateString(locale, { timeZone })`. A site can pick the locale and zone, but
not the shape: `2026.11.01`, `11月1日（日）` or `Nov 1, 2026 18:00` cannot be produced. An AI building a page
cannot fix this from outside either: the server render (deploy --site, PHP, `femtocms/render`) writes the text
before any page script runs, so a page script would rewrite it after the first paint and break the no-JS output.
This is a rule from the philosophy: add only what the AI cannot reproduce.

## Goals

- `data-date-format="yyyy.MM.dd"` on a `<time data-field>` (template), on the collection/entry element (also
  covers the built-in list markup), or on `<html>` (site-wide). Nearest wins: the `<time>`, then the element,
  then `<html>`.
- Tokens: `yyyy` (2026), `MM` (01–12), `M` (1–12), `dd` (01–31), `d` (1–31), `HH` (00–23), `H` (0–23),
  `mm` (00–59), `E` (weekday, short, in the locale: 土 for `ja`, Sat for `en`). Every other character is kept
  as is. Longest token first (`yyyy` before nothing shorter; `MM` before `M`; `dd` before `d`; `HH` before `H`).
- Values follow `data-time-zone` (and the UTC server default) exactly as dates do today.
- `datetime` stays the raw ISO value.
- One implementation in `worker/src/render/core.js`, so embed.js, the server render, PHP and the library agree.

## Non-goals

- Quoting or escaping literal letters. A letter that is a token is replaced; put words outside the `<time>`.
- Seconds, 12-hour clocks, month names, relative dates ("3日前"), per-field formats in `data-fields` lists.
- Any format on the API side.

## Anti-goals

- The default output changes. Without `data-date-format`, the text stays byte-for-byte what it is now.
- A bad format or zone throws. An empty format means the default; an unknown zone keeps today's warning.

## Approaches

1. **Token format attribute, parts from `Intl.DateTimeFormat#formatToParts`** (chosen). Small, readable for
   people and AI, zone-correct because Intl does the zone math; weekday comes from Intl in the locale.
2. Intl options as attributes (`data-date-style="long"` etc.). No control over separators such as `.`; cannot
   produce `2026.11.01`.
3. A hook for page scripts. Does not run on the server render; rejected for the reason in Why.

## Design

- `envOf(el)` gains `dateFormat`: `el.getAttribute("data-date-format") || <html>.getAttribute(...) || ""`.
- `bindField` for `<time>`: `format = node.getAttribute("data-date-format") || env.dateFormat`; when set, the
  text is `formatPattern(d, format, locale, timeZone)`, else today's `formatDate`.
- `formatPattern` takes year, month, day, hour, minute (numeric, `hourCycle: "h23"`) and weekday (`short`) from
  `formatToParts` with the zone (falling back to no zone with the same warning when the zone is unknown), then
  replaces tokens in one regex pass: `/yyyy|MM?|dd?|HH?|mm|E/g`. Hour `24` from older engines is normalized to `0`.
- Docs: `docs/reference.md` (embed attributes, templates, server render dates note), CHANGELOG, and one line in
  the guide next to the `data-time-zone` advice.
- Tests: shared fixture(s) in `spec/render/` (ja weekday in Tokyo across the UTC date line, en weekday,
  template `<time>` override over element, `<html>` default, mixed literal text, no attribute = unchanged),
  plus unit cases for each token and the empty format.

## Left to the builder

Exact fixture names, how the weekday part is requested (one formatter or two), and doc wording.
