# Discord 認証ボタンBot

認証チャンネルのボタンを押した人に「認証済み」ロールを付け、非公開のログチャンネルに
「誰が・いつ認証したか」を記録するBot。Cloudflare Workers（無料枠）で動くので、
常時オンラインのサーバーは不要。ボタンをもう一度押してもロールは外れない。

## 仕様
- ボタン押下 → ロール付与 → 押した人にだけ「✅ 認証が完了しました」と表示
- ログチャンネルに ユーザー名／ユーザーID／ロール／日時 を投稿
- 認証済みの人が押しても二重にログは出ない
- 任意: `MIN_ACCOUNT_AGE_DAYS` を設定すると、作成直後のアカウントは認証できない

## 準備（Discord側）
1. サーバーに「認証済み」ロール、認証用チャンネル、非公開の「認証ログ」チャンネルを作る
2. チャンネル権限: 認証チャンネルは @everyone が閲覧可（送信は不可でよい）、
   ほかのチャンネルは @everyone 閲覧不可＋認証済みロール閲覧可、
   ログチャンネルは管理者とBotだけ閲覧可
3. 設定 → 詳細設定 → 開発者モードをオンにして、サーバーID・ロールID・
   ログチャンネルID・認証チャンネルIDをコピーしておく（IDは秘密ではない）
4. Discord Developer Portal で New Application → Bot を追加
   - General Information の Public Key と Application ID を控える
   - Bot の Reset Token でトークンをコピーする（チャットには送らない）

## 配置（Cloudflare Workers）
1. Cloudflare → Workers & Pages → Create → Worker を作り、Edit code に `worker.js` を貼って Deploy
2. Settings → Variables and Secrets に登録:
   `DISCORD_PUBLIC_KEY` / `DISCORD_BOT_TOKEN`（Secret）/ `GUILD_ID` /
   `VERIFY_ROLE_ID` / `LOG_CHANNEL_ID` / `SETUP_SECRET`（長いランダム文字列）
3. Developer Portal → General Information → Interactions Endpoint URL に
   `https://<workerのURL>/interactions` を入れて保存（緑になれば接続OK）

## Botをサーバーに入れる
`https://discord.com/oauth2/authorize?client_id=<Application ID>&scope=bot&permissions=268454912`
（権限は チャンネル閲覧・メッセージ送信・埋め込みリンク・ロールの管理 のみ。管理者は不要）
入れたら、サーバー設定 → ロール で Bot のロールを「認証済み」より上に置く。
ここが下だとロールを付けられない。

## パネル設置とテスト
1. ブラウザで `https://<workerのURL>/setup?key=<SETUP_SECRET>&channel=<認証チャンネルID>` を開く
2. 認証パネル（ボタン付きメッセージ）が投稿される。`SETUP_SECRET` は削除してよい
3. ボタンを押して、ロールが付くこと・ログチャンネルに記録が出ることを確認する

## チケット機能
「チケットを作成」ボタンで、本人と管理人だけが見える非公開チャンネルを作る。
1人が同時に開けるのは1つまで。閉じてもチャンネルは消えず、本人の閲覧権限を
外して管理人だけが見られる状態（名前は `closed-…`）で残る。
`TICKET_CLOSED_CATEGORY_ID` を設定すると、閉じたチケットはそのカテゴリへ移動する。
作成・終了の通知は `TICKET_LOG_CHANNEL_ID`（未設定なら認証ログ）へ送られる。
閉じたチャンネルが増えたら管理人が手動で消す
（カテゴリ内の上限は50チャンネル）。

設定:
1. チケット用カテゴリと管理人ロールを作り、IDを `wrangler.toml` の
   `TICKET_CATEGORY_ID` / `TICKET_STAFF_ROLE_IDS`（複数はカンマ区切り）に入れる
   （`DISCORD_APPLICATION_ID` も必要。Bot自身のユーザーID）
2. Botのロールに「チャンネルの管理」権限を追加する
   （招待URLの権限は `permissions=268454928`）
3. パネル設置: `/setup?key=<SETUP_SECRET>&channel=<パネル用チャンネルID>&type=ticket`

## Twitter ID提示モード（採用中）
環境変数に `VERIFY_MODE=twitter_id` を入れると、ボタン → TwitterのID／リンク入力 →
即ロール付与、という流れになる。本人確認はしないので他人のIDでも通るが、
ログチャンネルに「Discordユーザー／Discord ID／Twitterリンク／日時」が残るため、
なりすましが分かったらログから該当のDiscordアカウントを特定してBANできる。

## Twitterモード（ID提示＋本人確認＋管理者承認）
環境変数に `VERIFY_MODE=twitter` と `VERIFY_CODE_SECRET`（長いランダム文字列）を足すと、
ボタン一発ではなく次の流れになる。

1. ボタン → TwitterのID／リンクを入力するフォームが出る
2. Botが本人確認コード（例: `YUKI-XXXXXX`）を本人にだけ表示する
3. 本人がそのコードをTwitterのプロフィール欄か投稿に書いて「書いたので申請する」を押す
4. ログチャンネルに申請（Discordユーザー／Twitterリンク／コード／日時）と
   「承認する」「却下する」ボタンが届く
5. 管理者がTwitterを開いてコードを確認し、承認を押すとロールが付き、
   申請メッセージ自体が認証ログに書き換わる（承認者・日時入り）

コードを書けるのはそのTwitterアカウントの持ち主だけなので、他人のIDを
提示しても通らない。鍵アカウントは管理者がプロフィールを見られないため、
一時的に鍵を外すか、コード入りの投稿を見せてもらう運用になる。
同じTwitter IDを複数のDiscordアカウントで使い回すのを自動で防ぎたい場合は、
Cloudflare KV を `VERIFY_KV` という名前でバインドする（任意）。
