# femtocms

[English (README.md)](README.md)

femtocms は、管理画面のない CMS です。**自分の Cloudflare アカウント**の Workers + D1 + R2 で動き、AI（MCP）、CLI、HTTP API から操作します。「news コレクションを作って、最初のお知らせを公開して」と頼めば AI が作業し、サイト側は2行の HTML か `fetch` で公開済みの内容を読みます。無料枠で動き、サーバの面倒を見る必要はありません。

## クイックスタート: 5分で LP にニュースを出す

まずは自分のパソコンで動かします。手順5まで、Cloudflare のアカウントは要りません。

1. **ローカルで femtocms を動かす。**

   ```sh
   npx femtocms dev
   ```

   サイト全体が `http://127.0.0.1:8787` で動き、URL、MCP の URL、管理キー、ページに貼る2行が表示されます。内容は、今いるフォルダの `.femtocms/` に保存されます（git には入らないよう、femtocms が自動で除外します）。Ctrl-C で止めても、あとで起動し直せば内容はそのままです。初回は `wrangler` を、`cf` が入っていなければ `cf` も、npx のキャッシュにダウンロードします（プロジェクトには何も追加されません）。管理キーは起動のたびに表示され、`.femtocms/` にも保存されます。

2. **Claude Code につなぐ。** 別のターミナルで、`dev` が表示した `claude mcp add ...` をそのまま実行します。次のような形です。

   ```sh
   claude mcp add --transport http femtocms http://127.0.0.1:8787/mcp \
     --header "Authorization: Bearer fcms_admin_..."
   ```

   Cursor や Codex など、ヘッダーを設定できる MCP クライアントなら同じ方法でつなげます。

3. **Claude に頼む。**

   > news コレクションを作って、最初のお知らせを公開して。
   >
   > （英語でも頼めます: "Create a news collection and publish the first announcement."）

   Claude は既存のコレクションを確認し、`title` や `body` などのフィールドを持つ `news` を作り、エントリを書いて公開します。公開する前にプレビュー用のリンクを頼むこともできます。Claude が操作するのはローカルのサイトだけです。インターネットに公開するのは、自分で行います（手順5）。

4. **サイトを作る。** 作業中は、LP に2行貼ってローカルのサイトを指します。

   ```html
   <div data-femtocms="news" data-limit="5"></div>
   <script src="http://127.0.0.1:8787/embed.js" defer></script>
   ```

   公開したお知らせが、日付とタイトルの素の `<ul>` リストとして表示されます。見た目は `fcms-*` のクラス名で変えられます（[埋め込み](#埋め込み)を参照）。

5. **インターネットに公開する。**

   ```sh
   npx femtocms deploy
   ```

   これは自分で実行してください。Cloudflare にまだログインしていなければ、ログインを始めます（ブラウザが開きます）。続けて、D1 データベースと R2 バケットの作成、Worker のデプロイ、マイグレーションの適用、管理キーの作成を行い、本番の URL と新しい `claude mcp add ...` を表示します。初回で、しかも本番がまだ空のときだけ、ローカルの内容（コレクション・エントリ・画像）を本番にコピーします。すでに内容のある本番を上書きすることはありません。フォルダの中で `127.0.0.1:<ポート>` を指したままのファイルは一覧で表示しますが、書き換えません。URL を本番のもの（たとえば `https://femtocms.<サブドメイン>.workers.dev/embed.js`）に、自分で直してください。

   > **事前の注意:** R2 は Cloudflare のダッシュボードで一度だけ有効にする必要があり、無料枠だけを使う場合でも支払い方法の登録を求められます（無料枠の範囲内であれば課金されません）。R2 が未有効なら、`deploy` がダッシュボードの URL を表示し、有効になるまで待ちます。

   `deploy` のあと、このフォルダで実行するコマンドは本番につながります。ローカルのサイトに戻るには `--local` を付けます（例: `npx femtocms --local entries list news`）。

ローカルを使わず、最初から本番を作ることもできます。`npx femtocms init` は、ローカルの内容をコピーしない点を除いて `deploy` と同じです。

### Cloudflare へのログインと、femtocms が使うツール

- **ローカルで使うだけならログインは要りません。** Cloudflare へのログインが必要なのは、`deploy`・`init`・`upgrade`・`destroy` のときだけです。これらは Cloudflare 公式の `cf` CLI を使い、ログインは `cf` が自分で保存します。ログインしていないとき、ターミナルがあれば femtocms が `cf auth login` を始めます。ターミナルがない場合（AI や CI）は、先に `cf auth login` を実行するよう案内して止まります。`wrangler` のログインは使いません。
- **使うツール:** `PATH` に `cf` 1.x があればそれを使い、なければ `npx -y cf@1` を使います。`wrangler` 4.x（ローカルのサーバーを動かすためだけに使います）も同じです。どちらも初回に npx のキャッシュへダウンロードされ、プロジェクトには入りません。環境変数 `FEMTOCMS_CF` と `FEMTOCMS_WRANGLER` で、代わりに実行するコマンドを指定できます。
- **npm が `npx cf@1` を拒否するとき:** `.npmrc` の `min-release-age` の設定によって、公開されて間もないバージョンを npm が受け付けないことがあります（エラーに `ETARGET` や `notarget` と出ます）。その場合は `cf` を自分でインストールする（`npm install -g cf@1`）か、`FEMTOCMS_CF` でそのコマンドを指定してください。
- **0.1.0 で作ったサイト**もそのまま使えます。`wrangler` で作ったものなので、`npx femtocms@latest upgrade` を一度実行すると `cf` に移ります。

### 埋め込みを使わず `fetch` で取得する

公開コレクションの公開済みエントリは、キーなしで読めます（CORS 許可済み）。そのままコピペして使えます。

```html
<ul id="news"></ul>
<script>
  fetch("https://femtocms.<サブドメイン>.workers.dev/api/news?limit=5&sort=-publishedAt")
    .then((res) => res.json())
    .then(({ items }) => {
      const ul = document.getElementById("news");
      for (const item of items) {
        const li = document.createElement("li");
        li.textContent = `${new Date(item.publishedAt).toLocaleDateString()} ${item.data.title}`;
        ul.appendChild(li);
      }
    });
</script>
```

プレーンテキストのフィールドは、上のように `innerHTML` ではなく `textContent` で入れてください。Markdown フィールドは、原文が `data.<フィールド名>`、HTML が `html.<フィールド名>` に入って返ります（Markdown 内の生の HTML はエスケープされます）。

---

## 基本の考え方

### コレクション

コレクションは、コンテンツの種類です。例: `news`、`works`、`faq`、`site`。

| 項目 | 内容 |
|---|---|
| `name` | 識別子。英小文字・数字・ハイフン、先頭は英小文字、40 文字まで。作成後は変更できません。`collections`、`media`、`trash`、`keys`、`export`、`import`、`reset`、`openapi.json` は使えません。 |
| `label` | 表示名。 |
| `description` | このコレクションの用途。AI が読む前提で書きます（AI はコンテンツを書く前にこれを読みます）。 |
| `kind` | `list`（複数件。既定）か `single`（1件だけ。サイト設定や LP の文言など）。 |
| `public` | 公開済みエントリをキーなしで読めるかどうか（既定 `true`）。 |
| `fields` | フィールド定義の配列。 |

### フィールド

どのフィールドも `name`（英字で始まり、英数字とアンダースコア。`id`・`slug`・`status` は使えません）と `type` を持ち、任意で `label`、`description`（AI 向けの説明）、`required`、`default` を指定できます。

| 型 | 内容 | オプション |
|---|---|---|
| `text` | 1行テキスト | `maxLength` |
| `textarea` | 複数行のプレーンテキスト | `maxLength` |
| `markdown` | Markdown 本文。原文と HTML の両方で返る | `maxLength` |
| `number` | 数値 | `min`, `max`, `integer` |
| `boolean` | 真偽 | なし |
| `datetime` | ISO 8601 の日時 | なし |
| `select` | 選択肢から1つまたは複数 | `options`, `multiple` |
| `image` | アップロード済みメディアへの参照。読み出しでは `{ id, url, width, height, alt, mimeType }` | `multiple` |
| `reference` | 他コレクションのエントリへの参照（読み出しでは id。`expand` を付けるとエントリ本体。参照先が存在しないかゴミ箱にあれば `null`） | `collection`, `multiple` |
| `list` | 同じ形の小さな項目の繰り返し（FAQ の Q&A、料金表の行など）。入れ子は1段まで | `fields` |
| `json` | 自由な JSON（逃げ道） | なし |

`femtocms collections create --file news.json` に渡す定義ファイルの例です（YAML でも同じ形で書けます）。`kind` と `public` は省略できます。

```json
{
  "name": "news",
  "label": "News",
  "description": "Announcements on the landing page: a short title, an optional photo and a markdown body.",
  "fields": [
    { "name": "title", "type": "text", "required": true, "maxLength": 80 },
    { "name": "category", "type": "select", "options": ["info", "event", "closed"] },
    { "name": "photo", "type": "image" },
    { "name": "body", "type": "markdown" }
  ]
}
```

スキーマを変えたとき: フィールドを追加すると、既存のエントリは値なし（`default` があればそれ）になります。フィールドを削除すると、保存済みのデータは残りますが API からは返りません。型や名前の変更は「削除 + 追加」として扱い、データは自動では変換されません。

### エントリ・下書き・公開

エントリは、`id`（`e_...`）、任意の `slug`、`status`（`draft` か `published`）、`data`（フィールドの値）、`createdAt`・`updatedAt`・`publishedAt` を持ちます。取得は id でも slug でもできます。

- 新しいエントリは**下書き**になります。型・長さ・範囲などは書き込みのたびに検証されるので、AI が下書きを少しずつ書き進められます。
- **`required` は公開するときに強制**されます（下書きの保存では強制されません）。足りないフィールドはエラーに一覧されます。
- フィールドに `null` を指定すると、その値を消します。
- 書き込みに失敗すると、`{ "error": { "code", "message", "issues": [{ "path", "message", "expected", "received" }], "hint" } }` という構造化されたエラーが返り、呼び出し側が自分で直せます。エラーの文面は、CLI の表示と同じく英語です（AI は利用者の言語に直して伝えます）。プログラムで判定するときは、決まった値の `code` を使ってください。
- 下書きが見えるのは、管理キーか、期限付きのプレビュートークンを使ったときだけです（`preview` を参照）。

### ゴミ箱

削除はすべて**ゴミ箱へ移す**操作です（エントリ・メディア・コレクション）。コレクションを削除すると、その中のエントリもまとめてゴミ箱に入ります。ゴミ箱の中身は API・埋め込み・プレビューのどこにも出ません。参照先が存在しないかゴミ箱にある画像・参照フィールドは `null` を返し（`multiple` のフィールドでは配列から除かれます）、ゴミ箱の画像の URL は 404 になります。

- `trash restore <id>` で、元の状態（下書き・公開）のまま戻せます。
- `trash empty` と `trash delete <id>` は本当に消します（D1 の行と R2 のファイル）。確認のため**サイト名**の入力が必要です。ゴミ箱の中身は、空にするまで残ります。
- サイト名は `deploy` か `init` の `--name` に指定した値です（既定 `femtocms`）。どちらも最後に表示され、`GET /` の `site` でも確認できます。
- エントリがゴミ箱にある間、その slug は他のエントリに使えません（復元できるようにするためです）。

## CLI

`npx femtocms <コマンド>`。どのコマンドにも `--json`（機械が読める出力）と、保存済みのサイトを選ぶ `--profile <name>`、`dev` で起動したこのフォルダのローカルのサイトを使う `--local` を付けられます。

| コマンド | 内容 |
|---|---|
| `dev [--port <n>]` | Cloudflare のアカウントなしで、このパソコン上の `http://127.0.0.1:8787`（`--port` で変更）にサイトを起動します。内容は `.femtocms/`（git には自動で除外）に保存されます。初回に管理キーを作ります。Ctrl-C で止めます。裏で動かしている場合（AI エージェントが起動した場合など）は、`femtocms` のプロセスに SIGTERM か SIGINT を送れば、femtocms が起動したローカルサーバーも一緒に止まります。 |
| `deploy [--name <name>] [--account <id>] [--domain <host>] [--cors-origins <a,b>]` | `cf` で Cloudflare に本番を作り、接続情報を保存します。実行するのは AI ではなく人です。初回で本番が空のときだけ、ローカルの内容を本番にコピーします。`127.0.0.1:<ポート>` を含むファイルは一覧で表示しますが、書き換えません。そのあと、このフォルダのコマンドは本番につながります。オプションの意味は `init` と同じで、CI からも実行できます。 |
| `init [--name <name>] [--account <id>] [--domain <host>] [--cors-origins <a,b>]` | ローカルを経ずに、最初から本番を作ります。自分の Cloudflare アカウントに femtocms をデプロイし、接続情報を保存します。`--name`（既定 `femtocms`）は Worker・D1・R2・プロファイルの名前で、同じアカウントに複数のサイトを置けます。`--domain` は独自ドメインの割り当てです（そのドメインが Cloudflare にあること）。`--cors-origins` は API を呼べるブラウザのオリジンを絞ります（[キャッシュ](#キャッシュ)を参照）。もう一度 `init` を実行しても、指定しなかった `--domain` と `--cors-origins` は保存済みの値のままです。 ログインで使える Cloudflare アカウントが複数あると、どれを使うか聞かれます。`--account <id>`（または環境変数 `CLOUDFLARE_ACCOUNT_ID`）で先に指定すれば聞かれないので、AI や CI からも実行できます。 |
| `upgrade [--cors-origins <a,b>]` | 新しいデータベースのマイグレーションを適用してから、インストールしたパッケージに同梱の Worker を（`cf` で）デプロイします。0.1.0 で作ったサイトも、これで `cf` に移ります。 |
| `reset [--confirm <サイト名>]` | すべてのコンテンツ（エントリ・メディア・コレクション）をゴミ箱へ移します。API キーは残ります。完全には消えません（消すには `trash empty --confirm <サイト名>`）。 |
| `destroy [--confirm <Worker名>]` | Worker・D1・R2 を削除します（[アンインストール](#アンインストール)を参照）。Worker 名の入力を求めます。`--confirm <Worker名>` で先に渡せば、AI や CI からも実行できます（一致しなければ何も消しません）。 |
| `login --url <url> --key <key> [--name <profile>]` | 既存のサイトをこのマシンに登録します。 |
| `logout [--name <profile>]` | 保存済みのプロファイルを削除します。 |
| `keys create --name <name> [--role admin\|read]` / `keys list` / `keys revoke <id>` | API キーの管理。 |
| `collections list \| get <name> \| create \| update <name> \| delete <name>` | スキーマの管理。`create` は `--file`（JSON か YAML）、または `--name`・`--label`・`--kind` と、繰り返し指定できる `--field name:type[:required]` で指定します。 |
| `entries list <collection>` | オプション: `--limit`、`--offset`、`--sort`、`--filter k=v`、`--fields`、`--expand`、`--status draft\|published\|all`、`--after <id\|slug>`、`--before <id\|slug>`。既定は公開済みのみです。 |
| `entries get <collection> [id]` | 1件を id か slug で取得（`single` のコレクションは id 省略可）。 |
| `entries create <collection>` / `entries update <collection> <id>` | 本文は `--data <json>`、`--file post.md`（先頭の YAML front matter がフィールドに、本文が `--body-field` に入る）、`--set k=v` のいずれかで渡します。`--slug`、`--published-at <iso>`、`--publish` も使えます。 |
| `entries delete \| publish \| unpublish <collection> <id>` | ゴミ箱へ移す／公開する／下書きに戻す。 |
| `media upload <file> [--alt <text>] [--filename <name>]` / `media upload --url <url> [--alt <text>] [--filename <name>]` | ローカルのファイルをアップロードするか、URL のファイルをサーバに取得させます（1ファイル 20MB まで）。 |
| `media update <id> --alt <text>` / `media list` / `media delete <id>` | 代替テキストの変更・一覧・ゴミ箱へ移す。 |
| `preview <collection> <id> [--ttl <秒>]` | 下書き確認用の、期限付きプレビュー URL を出力します（既定 24 時間、最長 2592000 秒 = 30 日）。 |
| `trash list \| restore <id> \| delete <id> \| empty` | ゴミ箱の管理。`delete` と `empty` は `--confirm <サイト名>` を取ります。 |
| `export [--out <dir>]` / `import <dir> [--replace --confirm <サイト名>]` | バックアップと移行（[export と import](#export-と-import)を参照）。 |

接続情報は `~/.config/femtocms/config.json`（権限 0600）にサイトごとのプロファイルとして保存されます。コマンドが使うサイトは、次の順で決まります。環境変数 `FEMTOCMS_URL` と `FEMTOCMS_KEY`（CI で便利です）、`--profile`、`--local`（`dev` で起動したローカルのサイト）、カレントディレクトリ（または親）の `femtocms.json`、同じ場所の `.femtocms/`（ローカルのサイト。`deploy` を実行したあとは本番）、現在のプロファイル。

## HTTP API

ベース: `https://<サイト>/api`。リクエストも応答も JSON です。現在のコレクション定義から自動生成した仕様（OpenAPI）を **`/api/openapi.json`** で配信しています。

- 認証は `Authorization: Bearer <キー>`。**管理キー**（`fcms_admin_...`）はすべての操作ができ、**読み取りキー**（`fcms_read_...`）は、非公開のものも含むすべてのコレクションの公開済みエントリを読めます（下書きは読めません）。
- 公開コレクションの公開済みエントリは、キーなしで読めます。
- コレクション: `GET/POST /api/collections`、`GET/PATCH/DELETE /api/collections/:name`
- エントリ: `GET/POST /api/:collection`、`GET/PATCH/DELETE /api/:collection/:idOrSlug`、`POST /api/:collection/:id/publish`、`POST /api/:collection/:id/unpublish`、`POST /api/:collection/:id/preview`。`single` のコレクションは `GET/PUT /api/:collection` です。
- 一覧のパラメータ: `limit`（既定 10、最大 100）、`offset`、`sort`（`-publishedAt` など。既定は公開日の新しい順）、`filter[フィールド]=値` または `filter[フィールド][gte]=1000`（演算子は `eq ne lt lte gt gte contains in`）、`fields`、`expand`（1段まで。置き換えたフィールド名は記事の `expanded` に入ります）、`status`（`draft`・`published`・`all`。管理キーのみ、既定は `published`）、`after` / `before`（エントリの id か slug。その並び順でそれより後ろ・前のものだけを返すので、`limit=1` なら次・前の1件。同じ値どうしの順番も一覧と同じで、`total` はその先の件数）。応答は `{ items, total, limit, offset }` です。
- メディア: `POST /api/media`（multipart の `file`、または JSON の `{ url }` / `{ base64, filename }`）、`GET /api/media`、`PATCH /api/media/:id`（`{ alt }`）、`DELETE /api/media/:id`。ファイルは `/media/:id/:filename` で配信されます。
- ゴミ箱: `GET /api/trash`、`POST /api/trash/:id/restore`、`DELETE /api/trash/:id?confirm=<サイト名>`、`DELETE /api/trash?confirm=<サイト名>`
- 管理: `GET/POST/DELETE /api/keys`、`GET /api/export`、`POST /api/import`、`POST /api/reset`
- `GET /` は、サイトの簡単な紹介（名前・バージョン・API/MCP/OpenAPI の URL）を JSON で返します。

## MCP ツール

MCP のエンドポイントは `https://<サイト>/mcp`（Streamable HTTP、ステートレス）で、管理キーが必要です。破壊的なツールには MCP の `destructiveHint` が付くので、クライアント側で確認を出せます。

| 分類 | ツール |
|---|---|
| コレクション | `list_collections`、`get_collection`、`create_collection`、`update_collection`、`delete_collection` |
| エントリ | `list_entries`、`get_entry`、`create_entry`、`update_entry`、`delete_entry`、`publish_entry`、`unpublish_entry`、`get_preview_url` |
| メディア | `upload_media`（URL または base64）、`update_media`（代替テキスト）、`list_media`、`delete_media` |
| ゴミ箱 | `list_trash`、`restore_from_trash`、`delete_permanently`、`empty_trash` |
| キー | `create_key`、`list_keys`、`revoke_key` |
| データ | `export_data`、`import_data`、`reset_site` |

`delete_*` はゴミ箱へ移すだけです。`delete_permanently`、`empty_trash`、`reset_site`、置き換えモードの `import_data` は、`confirm` にサイト名を指定する必要があります。

## 埋め込み

```html
<div data-femtocms="news" data-limit="5" data-href="/news/{slug}"></div>
<script src="https://<サイト>/embed.js" defer></script>
```

| 属性 | 内容 |
|---|---|
| `data-femtocms` | コレクション名（必須）。 |
| `data-limit` | 件数。1〜100（既定 5）。 |
| `data-sort` | 並び順。API の `sort` と同じ書き方で、フィールド名をカンマ区切り、`-` を付けると降順（例: `order`、`-price,title`）。既定は `-publishedAt`（公開日の新しい順）。 |
| `data-fields` | 表示するフィールドをカンマ区切りで、表示順に指定。既定は `publishedAt,title`。`publishedAt`・`createdAt`・`updatedAt` は日付として表示します。データのフィールドは、値が文字列か数値なら（text・textarea・number・datetime・単一の select、Markdown の原文）テキストとして、image なら `<img>` として表示し、それ以外の値（list・複数選択・参照・JSON）は表示しません。 |
| `data-href` | リンク先の型。`/news.html?slug={slug}` や `/news?id={id}` のように書きます。`{}` の中にはどのフィールド名も書け、値は URL エンコードされます。指定しなければリンクしません。femtocms は記事ページ自体は配信しません。自分のページに[詳細の埋め込み](#記事ページ)を置いてください。 |
| `data-locale` | 日付のロケール（既定はページの `<html lang>`）。 |
| `data-empty` | エントリがないときに表示するメッセージ。 |
| `data-filter` | 条件に合うエントリだけを出します。例: `category=menu`、`category=event&price[gte]=1000`（演算子は API の `filter` と同じ `eq ne lt lte gt gte contains in`）。 |
| `data-pager` | `pages`: 一覧の下にページ番号を出し、ページ URL の `?page=N` で切り替えます（1ページあたり `data-limit` 件）。`more`: 「もっと見る」ボタンを出し、押すと次の `data-limit` 件を下に追加します。 |
| `data-page-param` | `pages` で使う URL パラメータ名（既定 `page`）。1ページにページ送りの一覧を2つ置くときは別の名前にします。 |
| `data-prev-label`・`data-next-label`・`data-more-label` | ボタンの文言。既定はロケールに合わせて、日本語なら `‹ 前へ`・`次へ ›`・`もっと見る`、それ以外は `‹ Prev`・`Next ›`・`Load more`。 |

スクリプトは `<ul class="fcms-list">` と `<li class="fcms-item">` を描画します。リンクは `.fcms-link`、タイトルは `.fcms-title`、日付は `<time class="fcms-date">`、そのほかのフィールドは `.fcms-field` と `.fcms-field-<フィールド名>`、画像は `.fcms-image`、空メッセージは `.fcms-empty` です。ページ番号は `<nav class="fcms-pager">` の中に `.fcms-pager-prev`・`.fcms-pager-next`・`.fcms-pager-page`・`.fcms-pager-current`（`aria-current="page"`）・`.fcms-pager-gap`（…）、「もっと見る」は `button.fcms-more` です。標準の CSS は最小限で `:where()` を使っているので、自分で書いたルールが必ず優先されます。別のホストから読み込むときは、先に `window.FEMTOCMS_BASE = "https://<サイト>"` を設定してください。新しい要素を追加したあとなどは `window.femtocms.refresh()` で再描画できます。

### 記事ページ

自分のサイトにページを1枚（たとえば `news.html`）用意して、次を貼ります。

```html
<div data-femtocms-entry="news" data-empty="記事が見つかりません"></div>
<script src="https://<サイト>/embed.js" defer></script>
```

一覧のほうには `data-href="news.html?slug={slug}"` を付けます。このページは自分の URL の `?slug=` を読み取って公開済みの記事を取得し、`<article class="fcms-entry">` の中にタイトル（`<h1 class="fcms-title">`）・日付（`<time class="fcms-date">`）・Markdown のフィールド（`<div class="fcms-body fcms-field-<フィールド名>">` に HTML で）を描画します。

| 属性 | 内容 |
|---|---|
| `data-femtocms-entry` | コレクション名（必須）。 |
| `data-slug` | URL から読まずに、この slug または id の記事を表示します。 |
| `data-param` | slug または id が入っている URL パラメータ名（既定 `slug`）。 |
| `data-fields` | 表示するフィールドを表示順に。既定は `title`・`publishedAt`・すべての Markdown フィールド。Markdown は HTML として、それ以外は一覧と同じように表示します。 |
| `data-heading` | タイトルの要素。`h1`〜`h6`（既定 `h1`）。 |
| `data-document-title` | 付けると、ページの `<title>` を「記事タイトル \| 元のタイトル」にします。 |
| `data-locale` | 日付のロケール。 |
| `data-empty` | 記事がない・下書き・slug の指定がないときに表示するメッセージ。 |
| `data-prevnext` | 付けると、記事の下に、公開日が1つ前（古い）の記事 `a.fcms-prev` と1つ後（新しい）の記事 `a.fcms-next` へのリンクを `<nav class="fcms-prevnext">` で出します。 |
| `data-href` | そのリンク先の型（例: `/news/{slug}`）。既定はこのページの `?slug=` を差し替えた URL。 |
| `data-filter` | 前後の記事を探す範囲を絞ります（例: `category=menu` で同じカテゴリの中だけ）。 |

slug を指定しないとき、`single` のコレクションならその1件を表示します。会社概要などは `<div data-femtocms-entry="about"></div>` だけで出せます。下書きは表示されません。下書きを実際のページのデザインで確認したいときは、`femtocms preview`（MCP なら `get_preview_url`）で得たトークンをページの URL に付けます: `news.html?slug=<slug>&preview=<トークン>`。Markdown の HTML は CMS が生成したもので、生の HTML はエスケープされ、危険なリンクは取り除かれています。スクリプトが HTML として差し込むのはこれだけです。本文は JavaScript で描画するので、サーバで描画するページに比べると検索エンジンには拾われにくいことがあります。

### テンプレートで見た目を自分で決める

一覧（`data-femtocms`）にも記事ページ（`data-femtocms-entry`）にも、中に `<template>` を1つ置けます。置くと標準の表示のかわりに、そのテンプレートを記事ごとに複製して描画します。

```html
<div data-femtocms="news" data-limit="6" data-pager="more">
  <template>
    <a class="card" data-href="news.html?slug={slug}">
      <span class="badge" data-class="category"></span>
      <time data-field="publishedAt"></time>
      <img data-field="thumbnail">
      <h3 data-field="title"></h3>
      <p data-if="author.name">by <span data-field="author.name"></span></p>
    </a>
  </template>
</div>
```

| 属性 | 内容 |
|---|---|
| `data-field="項目名"` | 値を入れます。文字・数値はテキストとして入れ、複数選択は「, 」でつなぎます。`<img>` には画像の `src`・`alt`・`width`・`height`・`loading="lazy"` を入れます（テンプレートに書いた属性が優先）。値がない画像の `<img>` は取り除きます。`<time>` には `datetime` 属性と読みやすい日付を入れます。Markdown のフィールドは CMS が変換した HTML を入れます。`author.body` のような参照先の記事も同じです。HTML になるのは API が返した記事だけで、`list`・`json` の中に同じ形のデータを保存しても文字のまま入ります。 |
| `data-if="項目名"` | 値が空・`false`・`null`・空の配列なら要素ごと取り除きます（`0` は残します）。`data-if="!soldOut"` のように `!` を付けると逆になります。 |
| `data-class="項目名 …"` | 値をクラスとして付けます。`category` が `menu` なら `category-menu`、`true` なら項目名そのもの（`soldOut`）。英数字・`_`・`-` 以外の文字は取り除きます。 |
| `data-href="…{項目名}…"` | `href` を作ります。`{slug}`（slug がなければ id）・`{id}`・ほかの項目名が使え、値は URL エンコードします。`http(s)` と相対 URL 以外は付けません。 |
| `<template data-each="項目名">` | `list` 型や複数の画像・参照を1件ずつ繰り返します。中では、その1件の項目を読みます（入れ子もできます）。`data-field="."` はその値そのもの（画像の一覧なら `<img data-field=".">`）。 |

項目名には `id`・`slug`・`status`・`publishedAt`・`createdAt`・`updatedAt` も使えます。`author.name` のように参照フィールドの先を書くと、スクリプトが自動で `expand=author` を付けて取得します。展開できるのは記事の直下にある参照フィールドだけで、`list` の中の参照や2段先は空になり、コンソールに警告が出ます。

テンプレートの中身が `<li>` なら `<ul class="fcms-items">`、それ以外は `<div class="fcms-items">` で包みます。グリッドなどのレイアウトはこの `.fcms-items` に指定します。テンプレートを使うときは、一覧の要素に付けた `data-fields`・`data-href`・`data-heading` は使いません。ページ送り・「もっと見る」・`data-filter`・`data-empty`・`data-document-title` はそのまま使えます。値は常にテキストとして入るので、データに HTML が含まれていてもそのまま表示され、HTML としては解釈されません。

#### ページ送りのテンプレート

`data-pager` を付けた一覧には、`<template data-pager>` をもう1つ置けます。置くと標準のページ送りのかわりに、それを `<div class="fcms-pager-custom">` に入れて一覧の下に出します。中では記事のテンプレートと同じ `data-field`・`data-if`・`data-class`・`<template data-each>` が使え、リンクには `data-page`、ボタンには `data-more` を付けます。

```html
<div data-femtocms="news" data-limit="10" data-pager="pages">
  <template> …記事1件ぶん… </template>
  <template data-pager>
    <nav class="pager">
      <a data-page="prev">←</a>
      <template data-each="pages">
        <span data-if="gap">…</span>
        <a data-if="!gap" data-page data-field="number" data-class="current"></a>
      </template>
      <a data-page="next">→</a>
      <p>全 <span data-field="total"></span> 件</p>
    </nav>
  </template>
</div>

<div data-femtocms="news" data-limit="6" data-pager="more">
  <template> …記事1件ぶん… </template>
  <template data-pager>
    <button data-more>もっと見る（あと <span data-field="remaining"></span> 件）</button>
  </template>
</div>
```

| 使える値 | 内容 |
|---|---|
| `pages` のとき | `current`（今のページ）・`totalPages`・`total`（全件数）・`hasPrev`・`hasNext`・`pages`（ページ番号の並び。各要素は `number`・`current`・`gap`） |
| `more` のとき | `loaded`（表示済みの件数）・`total`・`remaining`（残りの件数） |

`data-page="prev"`・`"next"`・`"first"`・`"last"`、`data-each="pages"` の中の値なしの `data-page` には、リンク先（今の URL のほかのパラメータを残したもの）が入ります。前後のページがないときは `href` を外して `aria-disabled="true"` を付けるので、CSS で薄くしたり隠したりできます。今のページへのリンクには `aria-current="page"` が付きます。`data-more` を付けた要素を押すと次の分を読み込み（リンクでもページは移動しません）、読み込み中は `disabled` が付き、全部読み込むとページ送りの部分ごと消えます。1ページに収まるときは何も出しません。

#### 前後の記事のテンプレート

`<template data-prevnext>` を置くと、標準の前後リンクのかわりにそれを使います（テンプレートがあれば `data-prevnext` 属性は省略できます）。中では `prev` が古いほう、`next` が新しいほうの記事で、`data-field="prev.title"` や `data-if="next"` のように書けます。`data-page="prev"`・`"next"` を付けた要素にはリンク先が入り、該当する記事がなければ `href` を外して `aria-disabled="true"` を付けます。記事の下に `<div class="fcms-prevnext-custom">` で入ります。前後を探すのは公開済みの記事を表示しているときだけです。公開日時が同じ記事どうしも、一覧と同じ順番でつながります。

```html
<div data-femtocms-entry="news">
  <template> …記事… </template>
  <template data-prevnext>
    <nav>
      <a data-if="prev" data-page="prev">← <span data-field="prev.title"></span></a>
      <a data-if="next" data-page="next"><span data-field="next.title"></span> →</a>
    </nav>
  </template>
</div>
```

#### 読み込み中・空・エラーの表示

要素の中にテンプレート以外のもの（たとえば `<p>読み込み中…</p>`）を書いておくと、中身が届くまでそれが表示されます。`<template data-empty>` は、一覧が0件のときや記事が見つからないときに `data-empty` のメッセージのかわりに出ます。`<template data-error>` は読み込みに失敗したときに出ます（ないときは要素をそのままにして、コンソールにエラーを出します）。テンプレートの役割は属性で決まるので、並べる順番は自由です。

```html
<div data-femtocms="news">
  <p>読み込み中…</p>
  <template> …記事1件ぶん… </template>
  <template data-empty><p>まだお知らせはありません。<a href="/">トップへ</a></p></template>
  <template data-error><p>お知らせを読み込めませんでした。</p></template>
</div>
```

## キャッシュ

- **workers.dev（既定）:** 公開の読み出しに `Cache-Control: public, max-age=60` と `ETag` を付けます（条件付きリクエストには 304 を返します）。数件程度なら、毎回 D1 を読んでも十分速いからです。
- **独自ドメイン（`deploy --domain` か `init --domain`）:** さらに Cloudflare のエッジキャッシュにも保存します。キャッシュのキーに、書き込みのたびに上がる版番号を含めるので、古い内容が出ることはなく、purge も不要です。
- キー付きのリクエストと `?preview=` 付きのリクエストは `private, no-store` です。
- メディア（`/media/...`）は `public, max-age=31536000, immutable`、`embed.js` は 5 分キャッシュされます。
- `/api/*` と `/media/*` の CORS は、既定ですべてのオリジンを許可します。自分のサイトだけに絞るには、`deploy`・`init`・`upgrade` のどれかに `--cors-origins https://www.example.com,https://example.com` を渡してください（一覧はプロファイルに保存され、Worker の `CORS_ORIGINS` 変数としてデプロイされます。フラグを付けない `upgrade` は保存済みの一覧を保ち、`--cors-origins ""` で再びすべてのオリジンを許可します）。CORS が制限するのはブラウザだけで、公開コンテンツはブラウザ以外のクライアントからは誰でも読めます。

## export と import

```sh
npx femtocms export --out ./backup          # data.json（スキーマ・エントリ・メディア情報）と media/（ファイル本体）
npx femtocms import ./backup                # マージ: id で追加・上書き
npx femtocms import ./backup --replace --confirm <サイト名>   # 既存のデータを先にゴミ箱へ移す
```

エントリとメディアの id は保たれるので、参照や画像の URL は移行先でもそのまま使えます。API キーは export にも import にも含まれません。

`import` は、まず `media/` のファイルを送り（`PUT /api/media/<id>`）、そのあとで `data.json` を送ります。サーバは D1 に書き込む前に `data.json` 全体を検証します。検証に失敗した場合、送ったファイルはその id のまま残りますが、もう一度 import すれば上書きされます。`--replace` のときは、何かを送る前に CLI が `--confirm` の値をサイト名（`GET /` の `site`）と照合します。

## アップグレード

```sh
npx femtocms@latest upgrade
```

新しいデータベースのマイグレーションがあれば先に適用し、そのバージョンのパッケージに同梱の Worker を、`cf` を使って自分のアカウントにデプロイします。femtocms 0.1.0 で（`wrangler` で）作ったサイトも、これで `cf` に移り、そのまま使えます。

## アンインストール

```sh
npx femtocms destroy
```

Worker 名を入力すると、サイトを空にし（すべてをゴミ箱へ移してからゴミ箱を空にするので、R2 のファイルも消えます）、R2 バケット・Worker・D1 データベースを削除して、保存済みのプロファイルも消します。元には戻せないので、必要なら先に `export` を取ってください。どのメディアにも属さないファイル（途中で失敗したアップロードなど）がバケットに残っている場合、`destroy` は Worker とデータベースを削除する前に止まり、プロファイルを残したまま、そのファイルの消し方（`cf r2 objects delete <key> --bucket-name <bucket> --force` かダッシュボード）を表示します。消してからもう一度実行してください。これを行えるのは CLI だけです。動いている CMS 自身には、Cloudflare アカウントを操作する権限がありません。

## セキュリティ

- **キー:** サーバには各キーの SHA-256 ハッシュだけを保存します。管理キーは、`dev` では起動のたびに表示され、`deploy`・`init`・`keys create` では1回だけ表示されます。秘密にして、Web ページには置かないでください。最後の有効な管理キーは無効にできないので、AI が自分を締め出すことはありません。
- **公開の読み出しは誰でも読める:** `public: true`（既定）のコレクションの公開済みエントリは誰でも読めます。LP のブラウザから API を呼べるのはこのためです。非公開にしたい内容は `public: false` のコレクションに入れ、読み取りキーを使ってサーバ側から読んでください（ブラウザには置かないでください）。
- **下書き**が見えるのは、管理キーかプレビュートークンを使ったときだけです。プレビュートークンは署名つきで期限があり（既定 24 時間、最長 30 日）、1つのエントリだけを読めます。
- **破壊的な操作**（完全削除・ゴミ箱を空にする・reset・置き換え import）はサイト名の入力（`confirm`）が必要です。それ以外の削除はゴミ箱から戻せます。
- CLI は `cf` と `wrangler` にシェルを介さず引数を渡し、保存する設定ファイルは自分だけが読める権限（0600）にします。

## 動作要件

- Node.js は、22 系なら 22.23 以上、24 系なら 24.22 以上、それ以外なら 26.12 以上（`cf` の要件です）。
- `dev` でローカルで動かすだけなら、ほかに必要なものはありません。Cloudflare のアカウントも不要です。
- インターネットに公開する（`deploy`、`init`）には Cloudflare アカウントが必要です。すべて無料枠の範囲で動きます。R2 は一度だけ有効にする必要があり、支払い方法の登録が必要です。

## ライセンス

MIT
