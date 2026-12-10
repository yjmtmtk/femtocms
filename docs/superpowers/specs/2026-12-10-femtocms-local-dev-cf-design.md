# femtocms: ローカルで始めて cf でデプロイする — 設計書

2026-12-10。もとの設計は `2026-11-26-femtocms-design.md`。この文書は、その「導入・運用」（§9）を置き換える。

## 1. なぜ変えるか

0.1.0 の `femtocms init` は、いきなり利用者の Cloudflare の本番に D1・R2・Worker を作る。利用者（オーナー）の判断は次のとおり。

- **ローカルで動かしてから、人がデプロイする流れのほうがいい。** 試すだけなら Cloudflare のアカウントはいらないし、AI が本番を勝手に作ることもない。
- **wrangler は古い。これからは `cf`（Cloudflare 公式 CLI。2026-12-08 に 1.0.0 が正式公開）を使う。**
- **ツールは、できるだけインストールさせず `npx` で使わせる。** 0.1.0 は wrangler を依存に持つため、`npx femtocms` だけで約 324MB が入っていた（femtocms 本体は 388KB）。

## 2. ゴール・非ゴール・アンチゴール

ゴール
- `npx femtocms dev` だけで、Cloudflare のアカウントなしに、API・MCP・embed.js がローカルで動く。
- 人が `npx femtocms deploy` を実行すると本番ができ、ローカルで作った中身（コレクション・エントリ・画像）が本番に移る。
- Cloudflare への操作（作成・デプロイ・削除・本番 D1 への SQL）はすべて `cf` で行う。
- femtocms パッケージの依存から wrangler と、Worker に組み込み済みのライブラリを外す。

非ゴール
- ローカルと本番の中身を、何度も同期すること（中身を移すのは最初の deploy だけ）。
- `cloudflare.config.ts` を利用者のプロジェクトに置くこと。
- ステージング環境などの複数環境。

アンチゴール（こうなったら失敗）
- 利用者のプロジェクトに wrangler・cf・Vite などがインストールされる。
- 2回目以降の deploy で、ローカルの古い中身が本番を上書きする。
- 自分で `cf` を入れている利用者が、`npx` のせいで動かなくなる（下の §5 を参照）。
- 0.1.0 で作ったサイトが、`upgrade`・`destroy` できなくなる。

## 3. 試験で確かめたこと（2026-12-10、cf 1.0.0）

- **ビルド済み Worker を cf で出せる。** `cf deploy --prebuilt` は `.cloudflare/output/v1/` の「ビルド成果物」を読む。femtocms の `dist/worker/index.js` から次の3ファイルを手で書いたフォルダ（`cloudflare.config.ts` も `node_modules` もない）で、`cf deploy --prebuilt --dry-run` が通り、DB・MEDIA・SITE_NAME を正しく読み取った。
  - `config.json`: `{"producer":{"name":"femtocms","version":"<版>"},"buildContext":{"isPreview":false}}`
  - `workers/default/worker.config.json`: `{"name", "compatibilityDate", "compatibilityFlags", "env": {"DB":{"type":"d1","name"}, "MEDIA":{"type":"r2","name"}, "SITE_NAME":{"type":"text","value"}}, "manifest":{"type":"complete","mainModule":"index.js","modules":{"index.js":{"type":"esm"}}}}`
  - `workers/default/bundle/index.js`: Worker 本体
  - 形式は `cf` 同梱の `@cloudflare/build-output-utils`（`index.d.mts`）が定義している。本物の見本は wrangler 経由の `cf build` で作って照合した。
- **cf の `--local` と wrangler dev は、同じローカルデータを共有できる。**
  - `cf d1 migrations apply <UUID> --local --persist-to <dir> --dir <migrations>` で準備した D1 を、`npx wrangler@4 dev --persist-to <dir>`（D1 の `database_id` に同じ UUID）が読めた。
  - `cf d1 raw <UUID> --local --persist-to <dir> --sql` で入れた管理キーで、wrangler dev 上の API が認証できた。
  - API で作ったコレクションを、`cf d1 raw --local` から読めた。
- **ローカルの D1 も UUID 形式の ID が必要**（名前は受け付けない）。
- **`cf dev` は自分でサーバーを動かさない。** プロジェクトに入っている Vite のプラグインか wrangler に任せる。そのため、ローカルサーバーには wrangler を使う（§4）。
- **`npx cf@1` は、npm の `min-release-age` 設定で失敗することがある。** オーナーのマシン（`min-release-age=7`）では、公開2日後の 1.0.0 を npx が選べず失敗した。自分で入れた `cf` 1.0.0 は動いた。
- **未確認のこと**：本番への実際の `cf deploy`（D1・R2 の自動作成、出力される URL の形）は、まだ試していない。実装後、オーナーの許可を得て試す。

## 4. 方式（決定済み）

| 案 | 中身 | 判断 |
|---|---|---|
| **A（採用）** | Cloudflare への操作はすべて `cf`、ローカルサーバーだけ wrangler | 利用者のプロジェクトに何も入らず、cf の方針にも合う |
| B | 全部 `cf`。`cf dev` のために、隠しフォルダへ Vite と Cloudflare プラグインをインストール | 「インストールさせない」に反する |
| C | 全部 wrangler（npx） | 「cf の時代」という方針に合わない |

`cf` にプロジェクト不要のローカルサーバー機能が入ったら、wrangler の部分だけを cf に替える。そのため、ローカルサーバーの起動は1か所にまとめておく。

## 5. 外部ツールの呼び出し方

- **cf**：`PATH` にある `cf` の `--version` が 1.x ならそれを使う。そうでなければ `npx -y cf@1` を使う。
- **wrangler**（ローカルサーバーだけ）：`PATH` にある `wrangler` が 4.x ならそれを使う。そうでなければ `npx -y wrangler@4` を使う。
- 判定は1回の実行につき1度だけ行う。
- npx が `min-release-age` などで失敗したときは、エラーの中で、次の2つを案内する。
  - 自分で `cf` を入れる方法（`npm i -g cf@1` など）
  - 環境変数 `FEMTOCMS_CF`・`FEMTOCMS_WRANGLER` で、使うコマンドを直接指定できること
- ログインは `cf` のものだけを使う。cf のログイン情報は利用者ごとの設定フォルダにあるので、自分で入れた cf でも npx の cf でも共通。wrangler へのログインは不要になる（ローカルでしか使わないため）。
- 子プロセスはシェルを通さず、引数の配列で起動する（0.1.0 と同じ）。

## 6. コマンド

### `femtocms dev`（新規）
1. 今いるフォルダに `.femtocms/` を作る。中に `.gitignore`（中身は `*`）を置き、git に入らないようにする。
2. 初回だけ、ローカル D1 用の UUID と管理キーを作り、`.femtocms/` に保存する。
3. `cf d1 migrations apply <UUID> --local --persist-to .femtocms/state --dir <同梱の migrations>` を実行する（毎回。適用済みなら何もしない）。
4. 初回だけ、管理キーを `cf d1 raw --local` で登録する。
5. `.femtocms/` に wrangler の設定ファイルを書き、wrangler dev をフォアグラウンドで起動する。`--persist-to .femtocms/state`、既定のポートは 8787（`--port` で変更可）。
6. 起動したら、次の情報を表示する。
   - URL・MCP の URL・管理キー
   - サイトに貼る2行
   - 「本番に出すときは `femtocms deploy`」という案内
- `--json` のときは、接続情報を JSON で1行出してから起動する。AI が読み取りやすくするため。

### `femtocms deploy`（新規）
人が実行する前提だが、**技術的には止めない**（オーナーの決定、2026-12-10）。0.1.0 の `init` と同じく、`--account` などを付ければ対話なしで動き、`--json` にも対応する。CI からの自動デプロイも可能。「本番に出すのは人」という方針は、README と AI への案内（MCP の説明など）で伝える。初回は `cf` へのブラウザでのログインが必要なので、AI が最初の本番を勝手に作ることは実際上できない。`--account`・`--name`・`--domain`・`--cors-origins` は 0.1.0 の `init` と同じ意味。
1. `cf` のログインを確かめる。未ログインなら、`cf auth login`（npx の場合は `npx cf@1 auth login`）を案内して止まる。
2. アカウントを決める。`--account`、環境変数 `CLOUDFLARE_ACCOUNT_ID`、使えるアカウントが1つならそれ、の順。複数あって決まらないときは、対話なら選ばせ、対話でなければエラーにする。
3. 一時フォルダにビルド成果物（§3）を書き、`cf deploy --prebuilt` で出す。D1・R2 は名前（`femtocms-<name>`）で指定し、なければ cf に自動で作らせる。
4. 作られた D1 の ID を `cf d1 list` で調べる。
5. `cf d1 migrations apply <ID>`（本番）を実行する。
6. 管理キーを用意する。保存済みのキーが本番で使えれば使い回す（0.1.0 の init と同じ。作り直すと MCP の設定が壊れ、キーも増え続けるため）。なければ新しく作り、`cf d1 raw <ID>` で登録する。
7. 接続情報をプロファイルに保存する（0.1.0 と同じ形。プロファイル名はサイト名）。`.femtocms/` には本番のプロファイル名を記録する。全体の「今のプロファイル」（`current`）は変えない。
8. **本番が空なら**、ローカルの中身を本番に移す。「空」とは、コレクションが1つもないこと（ゴミ箱の中も含む）。中身は 0.1.0 の export / import と同じ形で、コレクション・エントリ・画像を移す。空の本番に入れるので、実質は置き換えになる。ローカルのサーバーが動いていなければ、deploy が一時的に起動して読み出す。
   - 本番が空でなければ、移さない。理由と、手で移す方法（`export --local` と `import`）を表示する。これが「ローカルの古い中身で本番を上書きしない」（アンチゴール）を守る本体になる。`.femtocms/` が消えたときや、別のパソコンから deploy したときでも効く。
   - 移したら、`.femtocms/` に「移し済み」の印を残す。印がある場合は、本番が空かどうかを調べる前に、移さないと判断してよい（補助）。
9. 今のフォルダの HTML・JS などから `127.0.0.1:<port>` を含むファイルを探して一覧にし、本番の URL への置き換えを案内する。自動では書き換えない。
10. MCP の接続先も本番に替えるよう、新しい URL とキーを表示する。

R2 が有効になっていないアカウントでは、0.1.0 と同じく、有効にするための案内を出して止まる。

### `femtocms upgrade` / `femtocms destroy`
- 中身は cf に置き換える。upgrade は 0.1.0 と同じ順で、**本番のデータベースを準備してから**、ビルド成果物を `cf deploy --prebuilt` で出す。新しい Worker が古い表の形で動く時間を作らないため（古い Worker は、表や列が増えても動く）。destroy は、Worker・D1・R2 を cf で消す。
- **0.1.0 で（wrangler で）作ったサイトにも、そのまま使える。** 名前の付け方が同じで、プロファイルに D1 の ID があるため。upgrade のビルド成果物では、D1 を ID で指定する。
- `destroy --confirm` など、0.1.0 の対話なしの指定は残す。

### `femtocms init`
- 「ローカルを経ずに、最初から本番に作る」コマンドとして残す。中身は deploy の 1〜7 と 10 と同じで、ローカルの中身は移さない。

### 接続先の決め方（CLI の各コマンド）
- 順番は、環境変数 → `--profile` → `femtocms.json` → **`.femtocms/`** → 今のプロファイル（`current`）。
- `.femtocms/` は、`femtocms.json` と同じく、今のフォルダから親へさかのぼって探す。
- `.femtocms/` に本番のプロファイル名が記録されていれば（deploy 後）、本番に接続する。記録がなければ、ローカルに接続する。
- `--local` を付けると、記録があってもローカルに接続する。
- これで、プロジェクトのフォルダの中で `reset` や `import --replace` を打ったときに、どちらにつながるかが決まる。deploy は全体の `current` を変えないので、ほかのフォルダの接続先は変わらない。
- `init` は 0.1.0 どおり `current` を変える（互換のため）。

## 7. パッケージ
- 依存から外す：`wrangler`。加えて、Worker のファイルに組み込み済みでCLI が使っていない `hono`・`marked`・`@modelcontextprotocol/sdk`・`@cfworker/json-schema`（と、CLI が使っていなければ `zod`）。これらはビルド用の依存に移す。
- Node の条件を、cf に合わせて `^22.23.0 || ^24.22.0 || >=26.12.0` 程度に上げる。
- 版は 0.2.0。

## 8. テストと確認
- 外部ツールの呼び出しは、0.1.0 の `WranglerRunner` と同じく差し替え可能な形にして、偽物の runner でテストする。対象は dev・deploy・upgrade・destroy・init の流れ、ツールの選び方（§5）、「移し済み」の印による2回目の deploy で中身を移さないこと。
- ビルド成果物の書き出しは、`cf deploy --prebuilt --dry-run` が通ることを、cf が入っている環境での確認手順に入れる。
- ローカルは、実際に `femtocms dev` を起動して、API・MCP・embed.js・画像のアップロードを確かめる。
- 本番は、実装後にオーナーの許可を得て、`deploy` → `upgrade` → `destroy` を本物のアカウントで通す。その後、cf で何も残っていないことを確かめる（0.1.0 のときと同じ手順）。

## 9. ドキュメント
- README（英語・日本語）のクイックスタートを、「`npx femtocms dev` → サイトを作る → `npx femtocms deploy`」に書き換える。
- 「cf のログインが必要なのは deploy のときだけ」と書く。
- npx が `min-release-age` で失敗する場合の対処を書く。
- 0.1.0 で `init` した人向けに、`upgrade` で cf に移れることを書く。

## 10. 作る人に任せること
- `.femtocms/` の中のファイル名と形。
- ローカルサーバーを一時的に起動して読み出す方法（deploy の 8）。
- cf の出力からの URL・ID の読み取り方。ただし、cf の JSON 出力があればそれを使う。
- 偽物の runner の作り。
