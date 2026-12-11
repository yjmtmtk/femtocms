# Formless CMS intro video Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An ~85 s 1920×1080 mp4 that introduces femtocms as a Formless CMS: Japanese narration (Irodori-TTS), burned-in English subtitles, BGM from audio-studio, built and rendered with cut-studio.

**Architecture:** One cut-studio project. `script.json` is the single source of every line (spoken text, subtitle, file); `vid voice --lines` turns it into WAVs; `timing.json` (from `vid transcribe`) gives each line's onset and length; `scene.mjs` lays the seven scenes on that timing, draws all UI as shapes and text, declares voice, BGM and SFX with `engine.audio`, and `vid render` writes the mp4.

**Tech Stack:** cut-studio `vid` (PixiJS 8 on WebGPU/Dawn, GSAP, ffmpeg), Irodori-TTS v4.1-Small, whisper.cpp large-v3-turbo, audio-studio MCP (Stable Audio 3).

**Spec:** docs/superpowers/specs/2026-12-11-femtocms-formless-video-design.md

## Global Constraints

- `vid` means `node /Users/tomotakayajima/Desktop/yjm/git/cut-studio/skills/cut-studio/scripts/vid.mjs`; read that skill's `SKILL.md` and `engine.md` before the first scene code.
- Project folder: `/Users/tomotakayajima/Desktop/yjm/femtocms-video` (made by `vid new`); nothing goes into the femtocms repo.
- Output: 1920×1080, 30 fps, H.264 + AAC, about 85 s (75–95 s is fine); `export const video = { width: 1920, height: 1080, sec: <total>, fps: 30 }`.
- Loudness about −14 LUFS, true peak ≤ −1 dBTP (as `vid render` prints).
- One voice for every line: a reference sample chosen by the owner, then every line with `--ref`.
- Subtitles: English, burned in, bottom third, inside a 5% margin of the frame, one per narration line, on screen while it is spoken.
- On-screen text: what people type or say is Japanese; product words are English (Formless CMS, Draft, Review requested, Published, Scheduled, contributor, editor, owner, terminal text).
- No real screenshots, no third-party logos, no outside images (the shop photo is drawn); AI products are plain-text names.
- Frame 0 is the feed preview and X autoplays muted: frame 0 already shows the form and the scene-1 subtitle.
- Owner checkpoints block: voice + music (Task 1), look (Task 3), draft (Task 4). Put what the owner should open in `review/` with its full path.
- Every outside asset is recorded in `SOURCES.txt` (generated BGM/SFX: audio-studio, prompt, seed; voice: Irodori-TTS v4.1-Small, MIT; fonts: from `vid fonts`, SIL OFL).

## Review Focus

- Latin words in the narration (AI, CMS, URL, MCP, API, CLI, Claude, ChatGPT, Cloudflare, femtocms) — Irodori reads Japanese only, so `say` spells them in katakana and `vid transcribe` must show them heard as intended (Task 2).
- A line's voice onset can lag its file by up to ~0.9 s — subtitles and cuts follow the transcribed onset, not the file start (Task 2 timing, Task 4 placement).
- BGM masking the voice — the final mix is transcribed and every line must still be recognised (Task 5).
- Long subtitles at 1920 px overflowing or wrapping into three lines — stills of the longest subtitle (scene 3) must show at most two lines inside the margin (Task 3).
- An ending that still moves or a state carried between frames — `vid check` must pass before every render (Tasks 3–5).

---

### Task 1: Project, script, voice samples and music candidates (owner checkpoint)

**Files:**
- Create (by `vid new`): `/Users/tomotakayajima/Desktop/yjm/femtocms-video/` with `scene.mjs`, `SOURCES.txt`, `assets/`, `review/`, `out/`
- Create: `script.json`, `assets/voice/ref-a.wav`, `ref-b.wav`, `ref-c.wav`, `assets/bgm/bgm-a.wav`, `assets/bgm/bgm-b.wav`, `review/NN-…` copies for the owner

**Interfaces:**
- Produces: `script.json` = `[{ "id": "s1"|"s2"|"s3"|"s3b"|"s4"|"s5"|"s6"|"s7", "say": <katakana-safe Japanese>, "ja": <Japanese as written>, "en": <subtitle>, "out": "assets/voice/<id>.wav" }]`; the chosen `assets/voice/ref.wav`; the chosen `assets/bgm/bgm.wav` (−14 LUFS, ≥ 95 s).

- [ ] **Step 1:** `vid new /Users/tomotakayajima/Desktop/yjm/femtocms-video`; `vid fonts <project> --all`.
- [ ] **Step 2:** Write `script.json` with the spec's lines; `say` values exactly:
  - s1 `記事を出すたびに、管理画面のフォームを埋めていませんか。`
  - s2 `ヘッドレスシーエムエスは、表示を切り離しました。次は、フォームを外します。`
  - s3 `エーアイに頼むだけ。下書きも、写真も、確認用のユーアールエルも、エーアイがそろえます。公開するかは、あなたが決めます。`
  - s3b `直したいときも、ひとこと。タイトルも、写真も、公開の時間も、話すだけで変わります。`
  - s4 `クロードでも、チャットジーピーティーでも。エムシーピー、エーピーアイ、シーエルアイ、どこからでも同じように使えます。`
  - s5 `寄稿者は下書きまで。公開は、編集者とオーナーが決めます。ゴミ箱と履歴で、いつでも戻せます。`
  - s6 `クラウドフレアの無料枠におさまる、とても小さなシーエムエスです。`
  - s7 `フォームのないシーエムエス、フェムトシーエムエス。`
  `en` values are the spec's subtitles verbatim.
- [ ] **Step 3:** Three reference samples (20–30 s each, the s3 + s5 + s7 text joined, read calmly) with three captions: `落ち着いた30代の女性が、やわらかく、はっきりと話す` / `落ち着いた30代の男性が、穏やかに、はっきりと話す` / `明るく親しみやすい20代の女性が、テンポよく話す`. Record each seed.
- [ ] **Step 4:** Two BGM candidates with audio-studio `generate_audio` (`audio_type: music`, ~100 s, bpm 96–104): (a) calm minimal electronic, soft keys and light pulse; (b) warm lo-fi with mellow piano and soft drums. Then `vid music <in> assets/bgm/bgm-a.wav --dur 100` (and b).
- [ ] **Step 5: Verify** `vid measure` on each BGM: about −14 LUFS; `vid transcribe` on each ref: the text is heard as written.
- [ ] **Step 6:** Copy the five files into `review/` (numbered), record sources in `SOURCES.txt`, and stop: give the owner the full paths and ask them to pick one voice and one track. Rename the picks to `assets/voice/ref.wav` and `assets/bgm/bgm.wav`.

### Task 2: Narration lines and timing

**Files:**
- Create: `assets/voice/s1.wav` … `s7.wav` (8 files), `timing.json`

**Interfaces:**
- Consumes: `script.json`, `assets/voice/ref.wav` (Task 1).
- Produces: `timing.json` = `{ "<id>": { "file": "assets/voice/<id>.wav", "onset": <s into the file where the voice starts>, "end": <s where it stops>, "dur": <file length> } }`.

- [ ] **Step 1:** `vid voice --lines` with every `script.json` entry, `ref` = `assets/voice/ref.wav`, one fixed seed.
- [ ] **Step 2: Verify** `vid transcribe <line> --lang ja --json` per line: the words match `ja` (Latin words heard as their katakana); regenerate a line with another seed if not.
- [ ] **Step 3:** Write `timing.json` from the transcriptions (onset = first word start, end = last word end).
- [ ] **Step 4:** Record the voice source in `SOURCES.txt`.

### Task 3: Look — scenes 2, 3b and 7 as stills (owner checkpoint)

**Files:**
- Modify: `scene.mjs` (structure for all seven scenes; scenes 2, 3b, 7 built in full, others as placeholders with their subtitle)

**Interfaces:**
- Consumes: `script.json`, `timing.json`, `assets/bgm/bgm.wav`.
- Produces: `scene.mjs` with `export const video = { width: 1920, height: 1080, sec: <total>, fps: 30 }`; a timeline built from `timing.json` where each scene starts at its line's slot and holds ≥ 0.6 s after the line's `end`; a `subtitle(id)` drawn from `script.json.en`.

- [ ] **Step 1:** Build the timeline, subtitles and scenes 2, 3b, 7 per the spec (Headless → Formless; split screen with field/click counter vs one chat line, then three updates; terminal `npx femtocms dev` and the end card with `github.com/yjmtmtk/femtocms`).
- [ ] **Step 2: Verify** `vid check <project>` passes.
- [ ] **Step 3:** `vid still <project>` at: mid scene 2 (title visible), mid 3b split screen, 3b after the photo swap, the end card, and the moment the s3 subtitle is on screen; `vid sheet` them into one image in `review/`.
- [ ] **Step 4: Verify** in the stills: subtitles ≤ 2 lines inside the 5% margin; Japanese and English glyphs render (no tofu).
- [ ] **Step 5:** Stop: give the owner the sheet's full path; apply their notes on colour, type and layout before Task 4.

### Task 4: Every scene, sound effects, draft render (owner checkpoint)

**Files:**
- Modify: `scene.mjs`; create `assets/sfx/*.wav`

**Interfaces:**
- Consumes: Task 3 look and timeline.

- [ ] **Step 1:** Build scenes 1, 3, 4, 5, 6 per the spec (s1 field/click counter rising from frame 0; s3 chat → Draft card with drawn shop photo → preview link → "公開して" → news list; s4 text labels with a "deployed site" tag on claude.ai/ChatGPT; s5 contributor → Review requested → editor publishes, trash and revisions rewind; s6 Workers + D1 + R2 blocks, "free tier").
- [ ] **Step 2:** A few SFX from audio-studio (`audio_type: sfx`: soft UI click, light whoosh, gentle pop), each through `vid sfx`; record in `SOURCES.txt`.
- [ ] **Step 3:** Audio: BGM at gain ~1 with fades, ducked under each line's onset→end; voice lines at their slots; SFX at 0.5–1.0.
- [ ] **Step 4: Verify** `vid check` passes; frame-0 still shows the form and the s1 subtitle.
- [ ] **Step 5:** `vid render <project> --quality draft`; `vid sheet <draft> --fps 1`; `vid measure <draft>`.
- [ ] **Step 6:** Stop: give the owner the draft and sheet full paths; apply notes.

### Task 5: Final render and handover

- [ ] **Step 1: Verify** `vid check` passes.
- [ ] **Step 2:** `vid render <project>` → `out/`; it prints loudness and true peak (about −14 LUFS, ≤ −1 dBTP).
- [ ] **Step 3: Verify** `vid transcribe out/<file>.mp4 --lang ja`: every line recognised over the music; `vid sheet out/<file>.mp4 --fps 1` shows every scene.
- [ ] **Step 4:** Hand over the mp4's full path with the measured loudness, the transcription and the sheet path; note that posting waits for femtocms 0.5.0 on npm.
