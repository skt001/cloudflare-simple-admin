# cloudflare-simple-admin

[cloudflare-simple-uploader](https://github.com/skt001/cloudflare-simple-uploader) と
[cloudflare-simple-2ch](https://github.com/skt001/cloudflare-simple-2ch) と
kizuna (絆板の Worker 版) のための GUI 管理 Worker です。
各アプリ本体には管理画面を持たせず、この Worker に集約します。

## 認証について

HTTP Basic 認証をかけています。

- ID: メールアドレスっぽい文字列なら何でも構いません(形の判定は
  cloudflare-simple-ai と同じく、HTML 仕様(WHATWG)の「valid email address」の
  正規表現で確認します)。許可リストはありません
- パスワード: デプロイ時に `wrangler secret put ADMIN_PASSWORD` で設定した
  ものと照合します。**実質はパスワードのみの認証です。** ID は、誰が入ったかを
  ログに残すための名乗りとして扱います(admin や root の固定 ID よりはマシ、
  という位置づけです)
- シークレットが未設定の場合、この Worker は全てのリクエストを 503 で拒否します
- ログイン試行(資格情報を持ったリクエスト)は admin 専用の D1 `simple-admin-db` の
  `access_log` に記録され、ダッシュボードの「アクセスログ」で最新100件を見られます
- Basic 認証のため、ログアウトはできません。総当たりへのレート制限もありません
  (失敗は全件ログに残ります)

## 特徴

- ダッシュボード: uploader のファイル一覧(最新100件)と 2ch のレス一覧(最新100件)
- uploader
  - 強制ダウンロード: ダウンロードパスワードの有無にかかわらず、公開済みファイルを取得します
    (チャンクを分割して取得し、欠損があれば失敗します)
  - 強制削除: 削除キーの有無にかかわらず削除します。処理は uploader の ADMIN.md と同じで、
    files の行を消し、file_chunks / file_download_tokens / file_auth_attempts は
    ON DELETE CASCADE で消えます
  - 初期化: 全ファイルを削除して空に戻します(確認画面あり)。次のアップロードは No.1 からです
- 2ch
  - あぼーん: 2ch の ADMIN.md のテンプレートどおり、posts の名前・メール・日付・ID・本文を
    書き換えます。dat キャッシュ(dat_lines)には触れません(アプリが読み取り時に直します)。
    1 番は対象外です
  - 物理削除: **2 番以降の末尾のレスのみ**対象です。posts と dat_lines の両方から行を消します。
    途中を消すと欠番になり、番号を持たない dat の行位置とレス番号がずれるため、
    末尾でない番号は指定しても拒否されます。1 番はあぼーんと同じく対象外で、
    1 番ごと消す場合は「1含めて初期化」を使います
  - 1以外初期化: 2 番以降を全て削除し、タイトルと 1 番だけを残します(確認画面あり)
  - 1含めて初期化: 全レスとスレッドを削除し、初期化前の状態に戻します(確認画面あり)
  - 1 番の作成: スレッドがないときだけダッシュボードにフォームが出ます。init.sql と同じく
    thread と 1 番(名無しさん / ID: Admin001)を作成します。日付は実行時点の JST です
- kizuna
  - 板の作成: ファイル一式(subject.txt / テンプレート / CSS / setting.json)を投入します
  - レス削除: dat の該当行をあぼーんに書き換えます(1 番は対象外)
  - 倉庫: スレッドを kako へ移し、subject.txt から外します
  - スレッド削除: dat と subject.txt の行を消します
  - subject.txt 復帰: dat 一覧から作り直します
  - 取り込み: https の dat を取り込みます(1 番のみも可)
  - 板の論理は本体の board-core.js のコピー(src/kizuna/)を使います。
    本体側を変えたら kizuna-worker の scripts/sync-admin.mjs で再コピーしてください。
    管理操作は D1 へ直接書くため、投稿と同時実行すると競合し得ます。
    板が静かなときに実行してください
- アクセスログ: ログイン試行の記録(日時・ID・成功/失敗・IP・パス・User-Agent)を
  ダッシュボードに表示します(最新100件)

## セットアップ

前提: uploader と 2ch と kizuna がデプロイ済みで、D1 データベース
`simple-uploader-db` と `simple-2ch-db` と `kizuna` が存在すること。2ch 側のマイグレーションは
最新まで適用してください。投稿削除時の更新時刻には `0003_posts_delete_modified.sql` が必要です。

Node.js、npm、Cloudflare アカウントが必要です。リポジトリのルートで依存をインストールし、
Wrangler にログインします。

```sh
npm install
npx wrangler login
```

次に設定ファイルをコピーし、アクセスログ用の D1 を作ります。作成の際、
Wrangler が `wrangler.jsonc` へ `d1_databases` を追記するので、提案を受け入れて
ください(バインディング名は DB 名から生成される `simple_admin_db` で、
コードはこの名前を使います)。その後、スキーマを適用します。

```sh
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler d1 create simple-admin-db
npx wrangler d1 execute simple-admin-db --remote --file ./admin-db.sql
npx wrangler d1 list   # 既存の2つのデータベースの id を確認する
```

`wrangler.jsonc` の `d1_databases` に残っている3か所の `database_id` の
プレースホルダを、確認した id に置き換えます
(データベースを取り違えないよう注意)。
追記された `simple_admin_db` のエントリは実 ID 入りなので、そのまま使います。

使わないものがある、または id が間違っている場合、その側はダッシュボードで
「未対応」と表示され、その側の操作は 503 になります。他はそのまま使えます。

最後に、パスワードのシークレットを設定してデプロイします。

```sh
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

## テスト

```sh
npm test
```

テスト用のスキーマは test/schema/ にあり、各プロジェクトの実際のマイグレーションの
コピーです(uploader: 0001〜0003、2ch: 0001〜0003)。

## ライセンス

[MIT License](./LICENSE)
