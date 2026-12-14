# Shared render fixtures

Each `*.json` file is one case for the embed renderer. The same cases run in the browser renderer's
environment (`worker/test-dom/render-fixtures.test.ts`, happy-dom) and on the server
(`worker/test/site-render.test.ts`, linkedom), so both produce the same markup.

```
{
  "name": "what the case shows",
  "title": "page title before rendering (optional)",
  "htmlAttributes": { "data-date-format": "attributes of <html> (optional)" },
  "html": "<body> markup with data-femtocms / data-femtocms-entry elements",
  "env": { "pageUrl": "https://lp.test/...", "timeZone": "UTC (default)", "route": { "collection": "news", "key": "a" } },
  "data": { "<API path + query, as requestKey() gives it>": <API JSON, or null for a missing entry> },
  "expected": "<body> innerHTML after rendering, whitespace between tags removed",
  "expectedTitle": "document.title after rendering (optional)"
}
```

A request with no entry in `data` fails the case.
