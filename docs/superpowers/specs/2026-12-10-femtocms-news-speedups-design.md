# femtocms: LP にお知らせを付ける時間を縮める — 設計書

2026-12-10。前提は `2026-12-10-femtocms-local-dev-cf-design.md`（0.2.0、ブランチ `feat/local-dev-cf`）。

## 1. なぜ

ロールプレイ（Opus 5.5、素の HTML の LP、2026-12-10）では、お知らせ欄と記事ページを付けて確かめるまで 128.8 秒かかった。femtocms 自体の作業は 30 秒足らずで、残りは README を読む時間、HTML/CSS を書く時間、ブラウザでの確認（約 53 秒）だった。AI はコレクション定義の書き方を推測していた。

オーナーは、提案のうち次の3つを選んだ。
1. ブラウザを開かずに埋め込みを確かめる `femtocms check`
2. お知らせ用のひな形 `collections create --preset news`
3. AI 向けの短い手引き `femtocms guide news`

## 2. ゴール・非ゴール・アンチゴール

ゴール
- AI がブラウザを開かずに「埋め込みが動く」と判断できる。
- お知らせのコレクションを、定義ファイルを書かずに1コマンドで作れる。
- AI が README（約400行）を読まずに、数十行の手引きだけで作業を終えられる。
- 同じロールプレイで、時間・ツール呼び出し回数・トークンが前回より減る。

非ゴール
- 利用者のファイルを femtocms が書き換えること（手引きは貼る HTML を示すだけ）。
- サンプル記事の自動投入（`--with-samples`）。サンプルは店や業種に合わせて AI が書くほうがよく、前回も 12 秒で済んだので作らない。
- 一覧の見た目のひな形（提案の 4）、記事ページのひな形コマンド（提案の 5）。
- MCP の `create_collection` へのプリセット追加。今回は CLI だけ（あとで足せる）。
- HTML を本物のブラウザで動かして確かめること。`check` は静的に読むだけ。

アンチゴール
- `check` が「OK」と言ったのに、ブラウザでは何も出ない（偽の成功）。
- 手引きの HTML を貼っても `check` が通らない（手引きと check の食い違い）。
- 新しい依存パッケージが増える。

## 3. 選んだ方法

ほかに考えたもの:
- check をヘッドレスブラウザで行う → 依存が数百MB増えるので不採用。静的に読み、公開 API を実際に呼ぶ方式にした。
- 手引きを README の一節にする → AI が README 全体を読む点が変わらないので不採用。CLI から短く出す。
- ひな形をファイルとして書き出す（`collections init-file`） → 1コマンド増えるので不採用。`--preset` で直接作る。

## 4. 決めたこと

### 4.1 `femtocms check <file...>`

- 引数は LP の HTML ファイル（1つ以上）。新しい依存は使わず、正規表現で属性を読む。
- **見に行く先は、ページの `<script src=".../embed.js">` の URL**。キーは使わず、訪問者と同じ公開 API で確かめる（ブラウザで見えるものと同じ結果になる）。接続先の設定（プロファイル）は使わない。
- 確かめること（✗ はエラー、! は警告、✓ は合格）:
  - `data-femtocms` / `data-femtocms-entry` があるのに embed.js の `<script>` がない → ✗
  - embed.js の URL に届かない → ✗「Cannot reach <url>. Is `femtocms dev` running?」
  - コレクションがない、または非公開 → ✗
  - 一覧のコレクションに公開済みのエントリが1件もない → !（下書きだけでは何も出ない、と添える）
  - `data-fields`、`<template>` 内の `data-field`、`data-sort`、`data-filter`、`data-href` の `{name}` で、コレクションにない項目名 → ✗（`id` `slug` `status` `publishedAt` `createdAt` `updatedAt` は常にある）
  - `data-href` が相対パスのローカルファイルを指すとき: そのファイルがない → ✗。そのファイルに同じコレクションの `data-femtocms-entry` がない → ✗。`?param={…}` の param 名が記事ページの `data-param`（既定 `slug`）と違う → ✗。記事ページは自動で同じ確認にかける。
  - embed.js の URL が `127.0.0.1` / `localhost` → !「本番に出す前に本番の URL に置き換える」
- 出力は1行ずつ ✓ / ! / ✗。✗ が1つでもあれば終了コード 1、警告だけなら 0。`--json` で `{ ok, checks: [{ level: "ok"|"warn"|"error", file, message }] }`。

### 4.2 `collections create --preset news`

- 組み込みのひな形は `news` の1つだけ。中身:
  - name `news`、label `News`、description は README の例と同じ趣旨
  - fields: `title`（text、必須、maxLength 80）、`photo`（image）、`body`（markdown）
- カテゴリは店ごとに選択肢が違うので入れない（手引きで足し方を示す）。
- `--name`・`--label` など既存のフラグはひな形より優先。`--field` を付けると項目を置き換える（`--file` と同じ規則）。
- `--preset` と `--file` は同時に使えない（エラー）。知らない名前はエラーにし、使える名前を示す。

### 4.3 `femtocms guide [topic]`

- `femtocms guide news` が英語の Markdown を標準出力に出す。目安 60 行以内。topic なしなら使える topic の一覧。
- 中身（この順）:
  1. `femtocms dev` を裏で動かす方法と止め方（femtocms のプロセスに SIGTERM/SIGINT）
  2. `femtocms collections create --preset news`
  3. エントリを作って公開するコマンド（`entries create … --publish` 相当の実際のフラグ）
  4. 一覧の HTML（`data-href="news.html?slug={slug}"` 付き）と記事ページの HTML（`data-femtocms-entry`、`data-prevnext`）
  5. 見た目を整えるための主な CSS クラス（`fcms-list` `fcms-item` `fcms-date` `fcms-title` `fcms-entry` `fcms-body` `fcms-prevnext` など、embed.js が実際に出すもの）
  6. `femtocms check index.html` で確かめる
  7. 本番へは人が `femtocms deploy` を実行する（AI は実行しない）
- URL は、今のフォルダから `.femtocms` のローカルサイトが見つかればその URL を埋め込み、なければ `http://127.0.0.1:8787` と「`femtocms dev` が表示した URL に置き換える」旨を書く。
- **手引きの HTML をそのまま貼ったページは `check` を通る**ことをテストで保証する。
- `femtocms dev` の起動表示の最後に「Next: `femtocms guide news` shows the steps to add news to a page.」を足す。README にも3機能を短く書く。

## 5. 作る人に任せること

- HTML を読む正規表現の具体的な形（コメントや `<template>` の入れ子への配慮を含む）。
- check の各行の英語の文言（上の趣旨を守ること）。
- 手引きの文面（上の順と中身を守ること）。

## 6. 確かめ方

- 単体テスト（check は偽の API を立てて、手引きの HTML、壊した HTML の両方で）。
- ローカルの `femtocms dev` に対する通し確認。
- 前回と同じ条件のロールプレイを Opus 5.5 でやり直し、時間・ツール回数・トークンを比べる。
