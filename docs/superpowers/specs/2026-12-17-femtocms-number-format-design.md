# Number formats (`data-number-format`) — short design

## Why

A price stored as the JSON number `9570` is shown as `9570`. A page wants `9,570` or `¥9,570`. As with dates, the AI
cannot fix this from outside: the server render (deploy --site, PHP, `femtocms/render`) writes the text before any
page script runs. Storing the price as the string `"¥9,570"` breaks sorting and filtering. So the renderer formats it.

## Decisions (fixed by the owner)

- Attribute `data-number-format`, two values only:
  - `number`: digits grouped by the locale (`9570` → `9,570` in `en` and `ja`).
  - `currency:<ISO 4217 code>`: currency style (`currency:JPY` in `ja` → `￥9,570`, the full-width sign CLDR gives; `currency:USD` in `en-US` →
    `$9,570.00`). Whatever `Intl.NumberFormat` gives.
- Placement and precedence exactly like `data-date-format`: the element with `data-field` in a template, the list or
  article element (also covers the built-in markup), `<html>` for the site. Nearest wins; an empty value is not set.
- Locale: the one dates use (`data-locale`, else `<html lang>`).
- Only a JSON number filled as text by `data-field`. Strings (even all digits), arrays, file sizes (`file.size`,
  shown as `12.3 KB` already), attribute placeholders, `data-if` and `data-class` are untouched.
- Without the attribute nothing changes. Numbers are never formatted on their own (years, product codes).
- An unknown value (`bytes`, `currency` with no code, a code Intl rejects) leaves the number as it is and warns once
  per distinct value: `ignored data-number-format: bytes`, like `ignored data-time-zone`.

## Why it mirrors dates

One rule for people and AI to learn: the same three places, the same precedence, the same locale, the same "Intl does
the work", the same warning for a value that cannot be used. The implementation follows: `envOf` gains `numberFormat`,
`bindField` reads the field's own attribute first, and formatters are cached per (format, locale) for the renderer.
A bad locale falls back to the runtime locale (as dates do) and only a format that fails on its own is reported.
`femtocms check` does not validate `data-date-format`, so it does not validate this either.

## Left out

`bytes`, decimal places or precision, percent, units, compact notation, per-field formats in `data-fields`, and any
formatting on the API side. Each can be added later if real pages need it; none can be removed once used.
