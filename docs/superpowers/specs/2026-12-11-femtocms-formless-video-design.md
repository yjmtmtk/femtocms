# femtocms intro video: "Formless CMS" — design

## Intent

A short promo video that introduces femtocms as a **Formless CMS**: a CMS with no admin
forms, where your AI is the editor. It goes on X (the owner has a paid account, so a
video longer than the free limit is fine). The aim is that a developer who sees it
remembers the phrase "Formless CMS", understands it in one sentence ("Headless took away
the front end; Formless takes away the forms"), and tries `npx femtocms dev` or opens the
GitHub page.

"Formless" names the category; femtocms is its first implementation. The video must not
suggest "no schema": femtocms has collections and fields. Formless means no forms, not no
structure.

## Goals

- Land the phrase and the idea in the first ~15 seconds.
- Show the core loop concretely: ask an AI → a draft (with a photo) → a preview → it
  appears on a landing page.
- Make the ease felt, for posting and for updating: one sentence replaces a form. Side by
  side, the form needs many fields and clicks; the AI needs one line. Updates (a typo, a
  photo swap, a time to publish) are each one short sentence and show on the page.
- Show that it works from any AI and any route: MCP (Claude Code, Codex, Cursor),
  claude.ai / ChatGPT as a connector (OAuth), the HTTP API, the CLI.
- Show how a teammate joins: the owner's AI adds the user and makes the invite (users and keys go through the CLI or HTTP API, never MCP); the teammate pastes the invite into their own AI.
- Show that it is safe for a team: contributor → review → editor/owner publishes; trash,
  revisions, scheduled publishing.
- Show that it is tiny and cheap: Cloudflare Workers + D1 + R2 on the free tier.
- End on `npx femtocms dev` and `github.com/yjmtmtk/femtocms`.

## Non-goals

- No English voice (Irodori-TTS speaks Japanese only). English is carried by subtitles.
- No vertical (9:16) or square cut in this round.
- No real screenshots or screen recordings: no keys, accounts or personal data can leak.
- No third-party logos: AI products are named in plain text only.

## Anti-goals (a failure even if it renders)

- It reads as a generic "AI-powered" ad, or as a feature list read aloud.
- It claims something femtocms doesn't do (no schema, an AI that publishes on its own
  without a role that allows it, etc.).
- The first seconds only work with sound on: X autoplays muted, so the opening must read
  with subtitles and visuals alone.

## Constraints

- **Tool:** cut-studio (`~/Desktop/yjm/git/cut-studio`, `vid` = `node <skill>/scripts/vid.mjs`).
  `vid doctor` passes on this Mac: engine, GPU, whisper (large-v3-turbo), Irodori-TTS.
  The scene is `scene.mjs` written in PixiJS (read the skill's `engine.md` first);
  `vid render` writes the mp4.
- **Project folder:** `/Users/tomotakayajima/Desktop/yjm/femtocms-video` made by
  `vid new` (outside the femtocms repo, so no audio or video ends up in the npm package).
- **Output:** 1920×1080, 30 fps, H.264 + AAC mp4, about 95 s (80–100 s is fine).
- **Voice:** Japanese, Irodori-TTS v4.1-Small via `vid voice` (MIT). One voice for every
  line: make a 20–30 s reference sample from a caption, have the owner pick it, then
  generate every line with `--ref`. Confirm each line with `vid transcribe`.
- **Music:** BGM from audio-studio (`generate_audio`, `audio_type: music`, instrumental),
  then `vid music` to cut and normalise (−14 LUFS). Sound effects from audio-studio
  (`audio_type: sfx`), trimmed with `vid sfx`. Music sits under the voice (ducked).
- **Subtitles:** English, burned in, bottom third, always inside the safe area; one
  subtitle per narration line, on screen while the line is spoken.
- **Fonts:** from `vid fonts` (Noto Sans CJK JP for Japanese and body text; a display
  face for the title).
- **Facts:** every claim must match femtocms as of 0.5.0 (OAuth connectors land in 0.5.0;
  the video is posted only after 0.5.0 is on npm).

## Approaches

- **A. pixi-effects (browser, declarative).** One HTML file, rendered with
  `pixi-effects render`. Good for showing off pixi-effects, but the agent has fewer ways
  to check sound and timing.
- **B. cut-studio (chosen by the owner).** Renders on this Mac with PixiJS, ships the
  voice (Irodori-TTS) and the tools an agent needs to judge what it cannot watch or hear
  (contact sheets, stills, `vid check`, loudness, transcription). Same PixiJS underneath.
- **C. Screen recordings edited together.** The most "real", but recordings show keys and
  accounts and need much retouching; real UIs can be added later as stills inside B if
  wanted.

## Story (draft narration; Japanese is spoken, English is the subtitle)

| # | Time | Picture | Narration (ja) | Subtitle (en) |
|---|------|---------|----------------|---------------|
| 1 | 0–8 s | An admin form with many fields being filled in, slowly, by a cursor; a counter of fields and clicks keeps rising | 記事を出すたびに、管理画面のフォームを埋めていませんか。 | Still filling in admin forms every time you post? |
| 2 | 8–18 s | A CMS block: its "head" (the site) detaches — label *Headless*; then the form fields dissolve — title **Formless CMS** | ヘッドレスCMSは、表示を切り離しました。次は、フォームを外します。 | Headless CMS took away the front end. Formless takes away the forms. |
| 3 | 18–34 s | A chat bubble: "新店舗オープンのお知らせを書いて。写真もつけて" → the AI answers → an entry card (Draft, with photo) → a preview link → the person replies "公開して" (visible human beat) → the item appears in a landing page's news list | AIに頼むだけ。下書きも、写真も、確認用のURLも、AIがそろえます。公開するかは、あなたが決めます。 | Just ask your AI. It writes the draft, adds the photo and sends a preview link. You decide when it goes live. |
| 3b | 34–46 s | Split screen for one beat: left, the old form with its field and click count; right, one chat line. Then three quick updates, each a chat line and the page changing at once: "タイトルをもっと短くして" → the headline shortens; "写真を夜の外観に差し替えて" → the photo swaps; "明日の朝9時に公開して" → a clock, the item marked Scheduled | 直したいときも、ひとこと。タイトルも、写真も、公開の時間も、話すだけで変わります。 | Need a change? Just say it. The title, the photo, the time it goes live. |
| 4 | 46–57 s | Text labels around the CMS: Claude Code, Codex, Cursor (MCP) · claude.ai, ChatGPT (connector, with a small "deployed site" tag) · HTTP API · CLI | ClaudeでもChatGPTでも。MCP、API、CLI、どこからでも同じように使えます。 | Claude or ChatGPT. MCP, API or CLI. The same CMS from anywhere. |
| 5a | before 5 | The owner asks their AI (a terminal, e.g. Claude Code): "花子さんを寄稿者として追加して、招待文を作って" → the terminal runs `femtocms users add hanako --role contributor` and `femtocms keys create hanako --invite` → the invite message card (CMS URL, key shown masked `fcms_••••`, docs link, role line) → sent to Hanako → she pastes it into her own AI, which starts a draft (leads into scene 5) | 仲間を増やすのも、ひとこと。招待文を渡せば、相手のAIが、すぐに書き始めます。 | Adding a teammate takes one sentence too. Hand over the invite, and their AI starts writing. |
| 5 | 57–69 s | Three roles: contributor writes → "review requested" → editor publishes; a trash can and a revision list rewind a change | 寄稿者は下書きまで。公開は、編集者とオーナーが決めます。ゴミ箱と履歴で、いつでも戻せます。 | Contributors write drafts. Editors and owners decide what goes live. Trash and history undo anything. |
| 6 | 69–77 s | Cloudflare Workers + D1 + R2 as three small blocks; "free tier"; the word *femto* shrinking | Cloudflareの無料枠におさまる、とても小さなCMSです。 | A tiny CMS, small enough for Cloudflare's free tier. |
| 7 | 77–87 s | A terminal types `npx femtocms dev`; end card **femtocms — a Formless CMS** and `github.com/yjmtmtk/femtocms` | フォームのないCMS、femtocms。 | femtocms. The Formless CMS. |

The timings are targets; the spoken length of each line decides the final cut.

## Calls made after the builder check (the owner handed over the how)

- **On-screen text language:** what a person types or says (chat bubbles, the news item)
  is Japanese, like the narration; product words stay English as femtocms itself is
  English (*Formless CMS*, Draft, Review requested, Published, contributor, editor,
  owner, the terminal). The English subtitle carries the meaning for non-Japanese
  viewers. Cost if wrong: re-typing the UI copy; layout and timing stay.
- **Scene 3 shows the human approval:** the viewer is the owner or an editor; the AI
  stops at the preview link and publishes only after the person says so. This keeps the
  anti-goal "no AI that publishes on its own".
- **Scene 4 tags the connector route "deployed site":** claude.ai and ChatGPT reach only a
  deployed site, not `femtocms dev`.
- **The photo in scene 3 is drawn** (simple shapes: a shop front), so no outside image or
  licence is needed.
- **Free tier wording:** "fits / small enough for the free tier" rather than "runs
  free", since R2 needs a payment method on the Cloudflare account.
- **Checkpoints block:** voice, music and look are picked by the owner before scenes are
  timed; the draft gets the owner's notes before the final. The owner is reachable in the
  same session.

## Look (builder's call within these lines)

- One calm background colour and one accent colour; plenty of space; motion that eases
  rather than bounces. No stock "AI glow" clichés.
- UI elements (form, chat, entry card, terminal, landing page) are simple drawn shapes
  with real text, not imitations of a particular product's UI.

## Checkpoints with the owner (direction before the build)

1. **Voice:** 3 reference samples from different captions → the owner picks one.
2. **Music:** 2 BGM candidates (about 80 s) → the owner picks one.
3. **Look:** stills of scenes 2, 3b and 7 (`vid still`) → the owner approves the look.
4. **Draft render** (`vid render --quality draft`) → the owner's notes.
5. **Final render** → handed over with its full path and what was measured (loudness,
   transcription of every line, contact sheet).

## Left to the builder

- Exact layout, colours, typefaces from `vid fonts`, motion and transitions.
- BGM and SFX prompts, ducking amounts, exact timings per line.
- Small wording changes in narration or subtitles that keep the meaning (report them).
