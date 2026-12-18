# motionimaging

Motion Imaging の公式サイト（Next.js 16 / Vercel Hobby）と、SNS自動投稿（Vercel Cron）をまとめたリポジトリ。

| パス | 内容 |
|---|---|
| `/` `/migoron` `/about` | 公開ページ |
| `/admin` | 管理画面（パスワード保護。後述） |
| `/api/post-*` | SNS自動投稿（cronから実行） |
| `partyconnect/` | 別アプリ（パーティコネクト）。詳細は `partyconnect/README.md` |

コードはすべて `src/` 配下（2026-09-24 に `app/` から移動）。

---

## 自動投稿一覧

`vercel.json` の schedule は **UTC**。下表は日本時間。

| 時刻(JST) | エンドポイント | 投稿先 | 内容 | 画像 |
|---|---|---|---|---|
| 6:00 | `/api/post-instagram` | Instagram @motion.imaging ＋Threads | 宮古島・石垣島の写真（6投稿ごとに交互） | `post-instagram/images/ig_motion_imaging/` |
| 6:10 | `/api/post-jake-images` | Instagram @jake_images_ ＋Threads | ポートレート（EXIF付き） | `post-instagram/images/ig_jake_images/portrait/` |
| 6:20 | `/api/post-morning-all` | X ミゴロン ＋Threads | 花畑指数（1本） | `post-images/flower/` |
| 18:05 | `/api/post-evening` | X ミゴロン ＋Threads | 星空指数（実際の天気から算出） | `post-images/star/` |
| 21:15 | `/api/post-daily` | X ミゴロン ＋Threads | 翌日の雲海指数・富士山指数（2本） | `post-images/cloud/` `fuji/` |
| 22:40 | `/api/verify-predictions` | （投稿なし） | ミゴロン予報の答え合わせ（下記） | なし |
| 毎週火 3:00 | `/api/refresh-lab-token` | （投稿なし） | Instagram @motion.imaging.lab の長期トークンを自動更新（下記） | なし |
| 8:20 | `/api/check-fuji-camera` | （投稿なし） | 富士山が実際に見えたかをライブカメラで判定（下記） | なし |
| 7:30 | `/api/post-sukuado-morning` | X スクアド ＋Threads | 朝枠 | なし |
| 7:31 | `/api/post-sukuado-morning-question` | X スクアド ＋Threads | 朝の質問 | なし |
| 22:00 | `/api/post-sukuado-night` | X スクアド ＋Threads | 夜枠 | `post-images/scad-night/` |
| 22:01 | `/api/post-sukuado-promo` | X スクアド ＋Threads | 告知 | なし |
| 7:30 | `/api/post-jake-ai-morning` | X jake_images ＋Threads | 生成AI情報（Gemini生成、失敗時は固定文） | なし |
| 22:00 | `/api/post-jake-ai-night` | X jake_images ＋Threads | 生成AI情報 ＋「30日振り返り」（day30で自動停止） | 振り返りのみ `post-images/jake-ai/` |

- Threadsへの投稿はすべて「ついで」の扱い。失敗しても本体（Instagram / X）の投稿には影響しない。
- 廃止済み：英語版 Kanto Bloom Report（2026-09-13）、お出かけ開運指数（2026-09-28）。
- 同じ日に2回投稿しないよう、Redisの `*_posted_date` などで当日分を予約してから投稿する（`SET NX`）。

### 手動実行・確認

一番簡単なのは **Vercel → Settings → Cron Jobs → Run**。キーは不要で、結果は Logs で確認できる。

ブラウザから直接実行する場合は `?key=<CRON_SECRET>` を付ける。対応しているパラメータはエンドポイントごとに違う。

| パラメータ | 意味 |
|---|---|
| `force=1` | 当日投稿済みでも実行する（**実際に投稿される**） |
| `dry=1` | 投稿せず、本文と文字数だけ返す |
| `report=1` | 前回の実行レポートを表示する |
| `noimage=1` | 画像なしで投稿する |

---

## 管理画面 `/admin`

`https://motionimaging.vercel.app/admin`。ユーザー名は何でもよく、パスワードは `ADMIN_PASSWORD`。未設定のときは誰も開けない。

| 項目 | 内容 | データ元 |
|---|---|---|
| 自動投稿の稼働状況 | 上表13本それぞれの「正常／一部注意／失敗／止まっている可能性（26時間以上実行なし）」、エラー内容、最後に成功した日時 | 各cronがRedisの `job_status:<id>` に記録（`src/lib/job-status.js`） |
| ミゴロン予報のレビュー・答え合わせ | 直近14日の判定（合格／様子見／要見直し）、信頼度の表、外れた予測、富士山のライブカメラ判定。直近7日・28日の的中率、Brierスコア、予測とのズレ（点） | Redisの `pred:<種別>:<日付>`（`src/lib/prediction-log.js`） |
| SNSトークン | Instagram 2つ・Threads 3つが今使えるか（開くたびに確認） | Meta API の `/me` |
| パーティコネクト | 主催者・開催予定・開催済み・延べ参加者・成立ペア | Supabase（参加者の個人情報は取得しない） |

未実装：各アプリのアクセス数（Hobbyプランでは取得APIに制限あり）、API使用量（Gemini・X）。

---

## ミゴロン指数の算出・投稿文・答え合わせ

指数（星空・雲海・富士山・花畑）の点数はGeminiではなく**コードで決まる**。Geminiが書くのは「ミゴロンメモ」の一文だけ。

- **算出**: `src/app/api/_lib/migoron-scoring.js`（Open-Meteoの天気から計算。係数はここに集約）。スポットと花の見頃期間は `src/app/api/_lib/spots.json`。上限は95%。雲海は全国11か所の候補を毎日採点し、上位3か所だけを投稿する（`rankCloudSpots`）。
- **投稿文（P5）**: `src/app/api/_lib/migoron-format.js`。1行目は点数から決まる結論型のフック（例「明日の朝、竹田城跡で雲海が出そう☁️」）。見出しの末尾に「出現期待度」（星空・雲海）／「見え期待度」（富士山）／「見頃期待度」（花畑）を付けて、%が何の数字か分かるようにしている。X の重み付き280字に収まるよう各routeの `plans` で段階的に削る。
- **予測ログ（P4）**: 実際に投稿した回だけ、対象日・スポット・点数・元の天気要素をRedisの `pred:<star|cloud|fuji|flower>:<対象日>` に保存する（120日保持）。dry run では保存しない。
- **答え合わせ（P4）**: `/api/verify-predictions`（毎晩22:40 JST）が、対象日が昨日以前で未検証の予測を、Open-Meteoの過去値から**同じ式で再計算**して判定する。対象日の7日前まで遡って再試行する。
  - 実測値は観測所のデータではなく予報モデルの解析値。降水確率は実測がないため、降水量0.1mm以上の時間があれば100%、なければ0%として扱う。
  - 「指数60以上＝見られる」とみなし、予測と結果が一致すれば**的中**。
  - **Brierスコア**は `(予測点/100 − 結果(0か1))²` の平均。0に近いほど良く、常に50%と答えると0.25になるので、0.25を下回れば当て推量より上。
  - 週次の的中率はこのAPIの `?report=1`（`&days=7|28`）で取得できる。JSONの `snsText` はSNS発信用の下書き（自動投稿はしていない）。
  - `?dry=1` は検証結果を表示するだけで保存しない。
- **定期レビュー**: 2週間ごとを目安に `/admin` の「ミゴロン予報のレビュー」を見る。直近14日と前の14日を合格ライン（`prediction-log.js` の `TARGETS`）と照らして「合格／様子見／要見直し」を出し、信頼度の表（出した指数の帯ごとに結果が良かった割合）と外れた予測の一覧を並べている。JSONは `?review=1`。判定の基準・目標値・式を直すときの手順は [`docs/migoron_accuracy_review.md`](docs/migoron_accuracy_review.md)。
- **ライブカメラ判定（富士山）**: 上の的中率は予報モデルの解析値との比較で、実際に見えたかではない。`/api/check-fuji-camera`（毎朝8:20 JST）が自治体の公開ライブカメラ画像（静岡県「ライブカメラ富士山ビュー」富士宮の午前8時の写真→田貫湖、山梨県観光サイト掲載の精進湖のカメラの現在画像→新道峠・山中湖パノラマ台）をGeminiで判定し、「実際に見えたか」として予測ログに記録する。画像は保存・再配布しない。カメラの設定は `src/app/api/_lib/fuji-cameras.js`、ページ内の画像一覧は `?debug=1` で確認できる。
- **GitHubへの記録**: GitHub Actions（`.github/workflows/migoron-monitoring.yml`、毎日9:00 JST）が `?export=1` の結果を **`migoron-monitoring` ブランチ**の `predictions.csv` に追記し、毎月1日・15日はレビューを `reviews/YYYY-MM-DD.md` と `latest-review.md` に書く。mainには書かない（Vercelはこのブランチをデプロイしない設定）。リポジトリのActions secretに `CRON_SECRET`（Vercelと同じ値）が必要。

---

## 画像

- GitHubのraw URL（`https://raw.githubusercontent.com/<owner>/<repo>/main/src/app/api/...`）からXやInstagramに渡している。**フォルダを移動したり名前を変えたりすると、コード内のURLも直さないと画像が404になる**。
- X用の画像は**長辺2048px以下**にする。カメラ原寸だとアップロード自体は通るが、投稿時に「Your media IDs are invalid」で失敗する。
- ファイル名は大文字・小文字を区別する（`.JPG` と `.jpg` は別物）。

| フォルダ | ファイル名 | 枚数 | 枚数の環境変数 |
|---|---|---|---|
| `post-images/flower/` | `花00201.jpg`〜 | 17 | `FLOWER_IMAGE_COUNT` |
| `post-images/fuji/` | `富士山00101.jpg`〜 | 11 | `FUJI_IMAGE_COUNT` |
| `post-images/star/` | `星00301.jpg`〜 | 8 | `STAR_IMAGE_COUNT` |
| `post-images/cloud/` | `雲海0001.JPG`〜（4桁・大文字） | 11 | `CLOUD_IMAGE_COUNT` |
| `post-images/scad-night/` | `01.jpg`〜 | 8 | `SCAD_NIGHT_IMAGE_COUNT` |
| `post-images/jake-ai/` | `AI00001.JPG`〜 | 8 | `JAKE_AI_IMAGE_COUNT` |
| `post-instagram/images/ig_motion_imaging/miyakojima/` | `01.jpg`〜`47.jpg` | 46（16.jpgが欠番） | `MIYAKOJIMA_IMAGE_COUNT`（既定47） |
| `post-instagram/images/ig_motion_imaging/ishigaki/` | `01.jpg`〜`106.jpg` | 106 | `ISHIGAKI_IMAGE_COUNT`（既定106） |
| `post-instagram/images/ig_jake_images/portrait/` | `01.jpg`〜`61.jpg` ＋ `exif.csv` | 61 | `JAKE_IMAGE_COUNT` |

写真を追加したら、枚数の環境変数も合わせて更新する。@motion.imaging のInstagramは、番号の写真が無い（欠番・枚数の設定ミス）場合は自動で次の番号に進む（最大10枚まで）。

---

## 環境変数（Vercel）

| 用途 | 変数 |
|---|---|
| 共通 | `CRON_SECRET` `KV_REST_API_URL` `KV_REST_API_TOKEN`（Upstash Redis） `GEMINI_API_KEY` `GITHUB_REPO_OWNER` `GITHUB_REPO_NAME` `GITHUB_BRANCH` |
| X ミゴロン | `X_API_KEY` `X_API_SECRET` `X_ACCESS_TOKEN` `X_ACCESS_SECRET` |
| X スクアド | `SCAD_X_API_KEY` `SCAD_X_API_SECRET` `SCAD_X_ACCESS_TOKEN` `SCAD_X_ACCESS_SECRET` |
| X jake_images | `JAKE_X_API_KEY` `JAKE_X_API_SECRET` `JAKE_X_ACCESS_TOKEN` `JAKE_X_ACCESS_SECRET` |
| Instagram | `INSTAGRAM_ACCESS_TOKEN` `INSTAGRAM_BUSINESS_ACCOUNT_ID`（motion） / `JAKE_IMAGES_ACCESS_TOKEN` `JAKE_IMAGES_ACCOUNT_ID`（jake） |
| Instagram .lab（リール） | `IG_LAB_USER_ID` `IG_LAB_TOKEN` `POST_SECRET`（`/api/post-lab-reel` の認証）／Facebookログイン方式のトークンのときだけ `META_APP_ID` `META_APP_SECRET`（自動更新に使う） |
| Threads | `THREADS_MOTION_TOKEN`（ミゴロン・motion） `THREADS_JAKE_TOKEN`（jake） `THREADS_SUKUADO_TOKEN`（スクアド） |
| 管理画面 | `ADMIN_PASSWORD` `PARTYCONNECT_SUPABASE_SECRET_KEY`（`PARTYCONNECT_SUPABASE_URL` は省略可） |
| 画像枚数 | 上の画像表を参照 |

環境変数を変えたら **Redeploy しないと反映されない**。

---

## Meta（Instagram / Threads）トークンの更新手順

Metaのトークンは**約60日で切れる**。また、Facebook側のパスワード変更やセキュリティ判定で**期限前でも無効になる**（エラー `code=190`）。@motion.imaging / @jake_images_ には自動延長の仕組みがまだ無いので、管理画面の「SNSトークン」が「無効」になったら次の手順で更新する（@motion.imaging.lab は下の「リール投稿」の自動更新がある）。

1. [Meta for Developers](https://developers.facebook.com/) → マイアプリ
   - Instagram：**motionimaging_v2** → Instagram → APIのセットアップ → 「アクセストークンを生成」
   - Threads：**migoron_threads** → Threads → 「アクセストークンを生成」
2. 対象アカウントの行で生成し、表示された長い文字列（Instagramは `IGAA…`、Threadsは `THAA…`）をコピーする。数字だけの値はアカウントIDなので違う。
3. Vercelの該当する環境変数を書き換えて **Redeploy**。
4. 管理画面で「有効」になっていることを確認する。

**注意（Threads）**：同意画面には、ブラウザでThreadsにログインしているアカウントが出る。「jake_images_として続行」と出ているときに進むと、どの行のボタンを押してもjake用のトークンになる。motion用を作るときは、その画面に motion.imaging が表示されることを必ず確認する。

---

## Instagram @motion.imaging.lab へのリール投稿

`POST /api/post-lab-reel`（cronではなく外部から呼ぶ）。ヘッダー `x-post-secret` が `POST_SECRET` と一致した時だけ動く。

- 入力(JSON): `video_url`（公開mp4のhttps URL）, `caption`（任意）, `cover_url`（任意）
- 処理: `/{IG_LAB_USER_ID}/media`（`media_type=REELS`, `share_to_feed=true`）→ `status_code` が `FINISHED` になるまで10秒おきに確認 → `/media_publish` → パーマリンク取得
- 返り値: `{ ok, media_id, permalink }`。失敗時は `{ ok:false, stage, error }`（`stage` は input / config / create / status / publish / timeout）
- 動画の処理待ちはVercelの実行時間上限（300秒）に収めるため約4分半で打ち切り、HTTP 202 と `container_id` を返す。少し待ってから同じAPIに `{"container_id":"..."}` を送ると続きから公開できる
- 前回の結果は Redis の `last_lab_reel_report` に30日残る
- トークンは `IGAA…`（Instagramログイン方式、`graph.instagram.com`）と `EAA…`（Facebookログイン方式、`graph.facebook.com`）のどちらでも動く（`src/lib/ig-lab-token.js`）

**トークンの自動更新**: `/api/refresh-lab-token`（毎週火曜 3:00 JST）が長期トークンを更新し、Redis の `ig_lab_token` に保存する。以後はそちらを使う。`IG_LAB_TOKEN` を手で新しい値に差し替えた場合は、それを検知して環境変数の値に戻る。`IGAA…` はアプリシークレット不要、`EAA…` は `META_APP_ID` `META_APP_SECRET` が必要。期限切れ（60日間一度も更新できなかった場合）や、パスワード変更などで無効になった場合は自動では戻らないので、管理画面の「SNSトークン」と「自動投稿の稼働状況」で確認する。

---

## 既知の課題

- **Threads（ミゴロン用）のトークンが 2026-09-15 から期限切れのまま**。上の同意画面の問題で motion.imaging のトークンを再発行できていない。本体の投稿には影響なし。jake用は 2026-09-28 に再発行した。スクアド用は未確認（管理画面で確認できる）。
- Metaトークンの自動延長が未実装。
- 管理画面のアクセス数・API使用量は未実装。

---

## 障害の記録

| 時期 | 症状 | 原因 | 対応 |
|---|---|---|---|
| 2026-09-13 | 雲海指数が内容違いで2回投稿された | 「投稿済みか確認→投稿→フラグを立てる」の間にcronが二重起動 | 投稿前に `SET NX` で当日分を予約する方式に変更（朝・夕・夜すべて） |
| 2026-09 | 富士山指数で「Your media IDs are invalid」 | 画像がカメラ原寸（最大9504px） | 全画像を長辺2048pxに縮小 |
| 2026-10-16 | 星空指数が全地点35%に張り付いた | 夜間9時間の天気コードの最悪値で上限を掛けていた（1時間の曇りで全地点が頭打ち） | 時間別に評価し、最も条件の良い連続3時間で採点するよう変更 |
| 2026-09 | 星空指数が雨の日に95% | 星空指数が天気を見ていなかった | open-meteo の雲量・天気から算出するよう変更 |
| 2026-09-15頃〜09-28 | Instagram 2アカウントの投稿が止まっていた | Metaトークンの無効化（code=190） | トークンを再発行。気づけなかった反省から管理画面を追加 |
| 2026-09-24〜09-25 | 全アカウントで画像が付かない／Instagramが投稿できない | `app/`→`src/app/` 移動で画像URLが404 | 全7ファイルのURLを `src/app/...` に修正 |
| 2026-10-05（未発生） | 宮古島 `16.jpg` 欠番、石垣島の枚数設定が実際より3枚多い | 該当番号の日にInstagram投稿が失敗する状態だった | 欠番を飛ばす処理を追加、石垣島の既定枚数を106に修正 |
