# femtocms.yjm.app, step 1 (local build) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The femtocms.yjm.app site and its draft content, built and checked on this machine with `femtocms dev --site`.

**Architecture:** A separate git repository `~/Desktop/yjm/git/femtocms-site` holds a plain HTML/CSS site folder (`site/`), the collection definitions (`collections/*.json`) and the draft content as Markdown files (`content/**.md`, fed to `entries create --file`). The local CMS is `npx -y femtocms@0.12.0 dev --site site --port 8790`; its embeds are rendered by the local Worker exactly as production will.

**Tech Stack:** HTML, CSS, a few lines of JS (copy button), femtocms 0.12.0 from npm. No build tool, no web fonts.

**Spec:** docs/superpowers/specs/2026-12-14-femtocms-site-design.md (step 1 of "Launch order" only)

## Global Constraints

- Japanese only; readers are web makers and their clients in Japan.
- The call to action is the prompt 「github.com/yjmtmtk/femtocms を見て、このLPのニュース欄を femtocms でつないで」 with a 「コピー」 button (shows 「コピーしました」 briefly).
- Look A: white, black, large type, generous space, no photos/illustrations; system sans (Hiragino Sans / Noto Sans JP), wordmark in monospace; reading width about 680px; phone first.
- Pages make sense without JS (server rendering) and still work with `embed.js` alone; `<script src="/embed.js" defer>` stays.
- Collections exactly as the spec's content model; `href` on `https://femtocms.yjm.app/...`.
- No Cloudflare actions, no publishing, no pushes. Keys and `.femtocms/` never enter git.
- Must pass `femtocms check --url http://127.0.0.1:8790`.

## Review Focus

1. A list with no published entries (production starts empty until the owner publishes): it shows a calm empty message, not a broken box. Test: open `/` and `/news/` before anything is published.
2. A column whose prompt is not a setup prompt (column 3): the 「この頼み方を試す」 box is not shown. Test: column 3 preview page has no try box.
3. Phone width (375px): the prompt box, the three example cards and long Japanese titles wrap without overflow. Test: screenshot at 375px.
4. `/news/<unknown>` and `/column/<unknown>`: status 404 with the page's empty state, not a blank page. Test: `curl -o /dev/null -w '%{http_code}'`.
5. The copy button without the Clipboard API (non-https local page or old browser): the sentence stays selectable and the button does not throw. Test: the button falls back to selecting the text.

---

### Task 1: Repository, local CMS, collections

**Files:** Create `~/Desktop/yjm/git/femtocms-site/{.gitignore,README.md,collections/news.json,collections/column.json}`

- [ ] `git init`; `.gitignore`: `.femtocms/`, `.env*`, `*.key`, `.DS_Store`, `node_modules/`.
- [ ] `collections/news.json`: name `news`, label 「ニュース」, description for AI (release notes and site news, short, factual), public, href `https://femtocms.yjm.app/news/{slug}`, fields `title` (text, required, maxLength 80), `body` (markdown, required).
- [ ] `collections/column.json`: name `column`, label 「コラム」, description for AI (the "I asked my AI this, this is what happened" shape), href `https://femtocms.yjm.app/column/{slug}`, fields `title` (text, required, maxLength 80), `description` (text, required, maxLength 140), `prompt` (text, required, maxLength 200; description says: the sentence exactly as said to the AI, with `github.com/yjmtmtk/femtocms を見て、` when the AI must learn femtocms first), `body` (markdown, required), `cover` (image).
- [ ] Start `npx -y femtocms@0.12.0 dev --site site --port 8790` in the background (after Task 2 creates `site/`; restart after adding article pages); `collections create --local --file collections/<name>.json` for both.
- [ ] Verify: `collections list --local` shows both with their href. Commit.

### Task 2: Pages

**Files:** Create in `site/`: `index.html`, `news/index.html`, `news/article.html`, `column/index.html`, `column/article.html`, `404.html`, `style.css`, `copy.js`, `robots.txt`, `sitemap.xml`, `favicon.svg`, `og.png`.

- [ ] Shared header/footer markup copied into each page (wordmark → `/`, 「ニュース」 `/news/`, 「コラム」 `/column/`, 「GitHub」). `<html lang="ja" data-time-zone="Asia/Tokyo">`. RSS `<link rel="alternate">` for both feeds (`/feed/news`, `/feed/column`).
- [ ] Top: sections 1–7 of the spec's "Pages", lists via `<div data-femtocms="news" data-limit="3">` / `column` with templates linking to `/news/{slug}` and `/column/{slug}`, `data-empty`.
- [ ] Lists `/news/`, `/column/`: template list, `data-limit="10" data-pager="more"`.
- [ ] Articles: `data-femtocms-entry="news"` / `"column"` with `data-document-title`, `data-empty`, a template; column shows 「コラム」 label, date, the 「AI にこう頼んだ」 box (`data-field="prompt"`), body, the try box only when the prompt contains `github.com/yjmtmtk/femtocms` (decided in the template with a JS-free rule: a boolean is not in the model, so the try box is rendered by `copy.js` only when the prompt text contains the repo; without JS it is absent), prev/next (`publishedAt[lt]`/`[gt]` nested lists) and three other columns (`slug[ne]={slug}`).
- [ ] `copy.js`: buttons `[data-copy]` copy the text of their target via `navigator.clipboard.writeText`; on failure select the text. Also shows the column try box (Review Focus 2, 5).
- [ ] `robots.txt`: allow all; `Sitemap: https://femtocms.yjm.app/sitemap.xml` and `Sitemap: https://femtocms.yjm.app/feed/sitemap.xml`. `sitemap.xml`: `/`, `/news/`, `/column/`.
- [ ] `og.png` 1200×630: wordmark + tagline, rendered from an HTML file with Playwright; `<meta property="og:image">` on static pages (article pages get femtocms's head tags).
- [ ] Verify: restart dev; `/`, `/news/`, `/column/` 200; `/news/nope` 404 (Review Focus 1, 4). Commit.

### Task 3: Draft content

**Files:** Create `content/news/{site-open,v0-12-0}.md`, `content/column/{php-lp,former-slugs}.md`.

- [ ] Front matter carries the fields and `slug`; bodies accurate to femtocms reference (PHP hosting with `--base /lp/`; former slugs rules).
- [ ] `entries create --local <collection> --file <file> --slug <slug>` for each; all stay drafts.
- [ ] `preview --local` for each; open the preview URLs to read them on the real pages.
- [ ] Verify: `entries list --local <c> --status draft` lists them; published lists are empty. Commit.

### Task 4: Check and screenshots

- [ ] `femtocms check site/index.html site/news/index.html site/column/index.html --url http://127.0.0.1:8790` passes (warnings about no published entries are expected).
- [ ] Playwright screenshots (1280px and 375px) of `/`, a column preview, `/news/` into `/private/tmp/claude-501/s/072172784103/scratchpad/site-shots/`; fix what looks wrong (Review Focus 3). Commit.
