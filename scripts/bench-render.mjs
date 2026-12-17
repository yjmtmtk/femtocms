// CPU cost of one server render (what a cache miss costs the Worker, without the D1 reads).
// A generated page of about 30 KB with 3 embeds: a 10-item template list, an entry with Markdown, and a single.
// Usage: node scripts/bench-render.mjs [runs]   (default 200; prints median and p95 in ms)
import { parseHTML } from "linkedom";
import { createRenderer } from "../worker/src/render/core.js";
import { renderDocument } from "../worker/src/render/document.js";

const runs = Number(process.argv[2]) || 200;

const filler = Array.from({ length: 115 }, (_, i) =>
  `<section class="s${i}"><h2>Section ${i}</h2><p>Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris.</p><a href="/p/${i}">More</a></section>`,
).join("\n");
const page = `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><title>Bench</title><link rel="stylesheet" href="/site.css"></head><body>
<header><nav><a href="/">Home</a><a href="/news.html">News</a></nav></header>
<main>
${filler.slice(0, filler.length / 2)}
<div data-femtocms="news" data-limit="10" data-pager="more"><template><li class="card" data-class="status"><a data-href="/news/{slug}"><time data-field="publishedAt"></time><h3 data-field="title"></h3><img data-field="cover"><p data-if="lead" data-field="lead"></p></a></li></template></div>
<div data-femtocms-entry="news" data-document-title></div>
${filler.slice(filler.length / 2)}
<div data-femtocms-entry="about" data-fields="title,body"></div>
</main><footer>footer</footer></body></html>`;

const item = (i) => ({
  id: `e_${String(i).padStart(12, "0")}`, slug: `s${i}`, status: "published", createdAt: "2026-11-25T00:00:00.000Z",
  updatedAt: "2026-11-25T00:00:00.000Z", publishedAt: `2026-11-${String(10 + i).padStart(2, "0")}T00:00:00.000Z`,
  data: { title: `News ${i} <b>bold</b>`, lead: `Lead text for item ${i}`, cover: { url: `https://cms.test/media/m_${i}/c.jpg`, alt: "", width: 800, height: 600 } },
  html: {},
});
const body = Array.from({ length: 40 }, (_, i) => `<p>Paragraph ${i} with <strong>bold</strong> and <a href="https://example.com/${i}">a link</a>.</p>`).join("");
const data = {
  "/api/news?limit=10&sort=-publishedAt&fields=cover%2Clead%2CpublishedAt%2Cslug%2Cstatus%2Ctitle&html=1": { items: Array.from({ length: 10 }, (_, i) => item(i)), limit: 10, offset: 0, hasMore: true },
  "/api/news/s1?html=1": { ...item(1), data: { ...item(1).data, body: "markdown source" }, html: { body } },
  "/api/about?limit=1&html=1": { ...item(99), slug: "about", data: { title: "About", body: "x" }, html: { body: "<p>We <em>make</em> things.</p>" } },
};
const keyOf = createRenderer({ document: null }).requestKey;

async function once() {
  const { document } = parseHTML(page);
  await renderDocument(document, {
    pageUrl: "https://lp.test/news/s1", route: { collection: "news", key: "s1" }, timeZone: "UTC",
    load: async (req) => structuredClone(data[keyOf(req)]),
  });
  return document.toString();
}

const out = await once();
for (let i = 0; i < 20; i++) await once(); // warm up
const times = [];
for (let i = 0; i < runs; i++) {
  const t = process.hrtime.bigint();
  await once();
  times.push(Number(process.hrtime.bigint() - t) / 1e6);
}
times.sort((a, b) => a - b);
const at = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))];
console.log(`page ${page.length} B -> ${out.length} B, ${runs} runs: median ${at(0.5).toFixed(2)} ms, p95 ${at(0.95).toFixed(2)} ms, max ${times[times.length - 1].toFixed(2)} ms`);
