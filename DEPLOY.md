# Vercel デプロイ手順

このアプリ (`health-app-next/`) を Vercel に GitHub 連携でデプロイする手順。
許可リスト方式のマルチユーザ対応（許可した複数アカウントが各自別データを持つ）。
本番公開すると Google OAuth のテストモード制約 (refresh token 7日失効) が解消できる。

---

## 0. 前提: リポジトリ構成

`health-app-next/` は独自の `.git` を持つ単独リポジトリとして扱う（親ディレクトリ
`design_handoff_health_app` はデザイン資料・旧Vite版を含む作業場で、デプロイ対象外）。

```bash
cd health-app-next
git remote -v          # remote 未設定なら GitHub に新規リポジトリを作って add する
git remote add origin git@github.com:<you>/<repo>.git   # 例
git add -A && git commit -m "..."   # 未コミット作業をコミット
git push -u origin master
```

Vercel の **New Project → Import** でこのリポジトリを選ぶ。Root Directory は
リポジトリ直下（`health-app-next` が単独リポなので `./`）。Framework は Next.js
が自動検出される。

---

## 1. 環境変数 (Vercel → Project → Settings → Environment Variables)

ローカルの `.env.local` の値をすべて Production (必要なら Preview にも) に登録する。
`NEXT_PUBLIC_*` はクライアントに露出してよいもの。それ以外はサーバー専用。

| 変数 | 用途 | 備考 |
|---|---|---|
| `DATABASE_URL` | Neon 接続文字列 | Pooled 接続推奨 |
| `NEXT_PUBLIC_APP_URL` | 本番URL | **`https://<your-app>.vercel.app`** を明示設定。OAuthリダイレクトの基点 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth | |
| `GOOGLE_REDIRECT_URI` | Google コールバック | **`https://<your-app>.vercel.app/api/auth/google/callback`**。Console登録値と完全一致必須 |
| `FATSECRET_CONSUMER_KEY` / `FATSECRET_CONSUMER_SECRET` | FatSecret OAuth1 | |
| `GEMINI_API_KEY` | LLM (Gemini 無料枠 / Google AI Studio) | 旧 `GROQ_API_KEY` からの移行で新規登録 |
| `GEMINI_MODEL` / `GROQ_TPD_LIMIT` / `GROQ_BOOTSTRAP_TOKENS` | LLM 調整 | 任意。未設定で既定値（`GEMINI_MODEL` 既定 `gemini-3.8-flash`） |
| `GEMINI_RPD_LIMIT` / `GEMINI_PHOTO_BOOTSTRAP_TOKENS` | 無料枠メーター調整 | 任意。`GEMINI_RPD_LIMIT` に 1 日のリクエスト上限を入れると、その上限でも残り回数を制限する。`GEMINI_PHOTO_BOOTSTRAP_TOKENS` は写真登録 1 回あたりの平均トークンの初期値（既定 3000、履歴が溜まると実測平均に置き換わる）。無料枠の残りは **本アプリの記録に基づく目安**。集計の区切りは Gemini のリセットに合わせ太平洋時間 0 時（日本時間 17 時、夏時間は 16 時） |
| `TOKEN_ENCRYPTION_KEY` | トークン暗号化鍵 | **ローカルと同じ値**にしないと既存暗号化行を復号できない |
| `FIREBASE_SERVICE_ACCOUNT` | Admin SDK 鍵JSON | サービスアカウントJSONの中身まるごと。`private_key`の改行はコード側で復元 |
| `ALLOWED_EMAILS` | 許可するユーザのGmail（カンマ区切り） | 例 `me@gmail.com, wife@gmail.com`。ここに無いアカウントは403。`email_verified` 必須 |
| `ALLOWED_UIDS` | 許可するFirebase UID（カンマ区切り、任意） | email の代わりに UID で許可したい場合 |
| `ALLOWED_UID` | （旧）単一オーナーUID | 後方互換で引き続き許可リストに加算される。新規は `ALLOWED_EMAILS` を推奨 |
| `LEGACY_OWNER_UID` | 既存データの所有UID（移行時のみ） | 単一ユーザDBを移行する際、既存行の `user_id` をこの値で埋める（未設定時は `ALLOWED_UID` を使用） |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | Firebase client | |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | Firebase client | **`<your-app>.vercel.app`(アプリ本体と同一ドメイン、`https://`は付けない素のホスト名)を推奨**。デフォルトの `<project-id>.firebaseapp.com` のままだと一部ユーザーでサインインが無言で失敗する（下記参照）。`https://`を付けて設定すると内部でURLが二重になり `unauthorized-domain` / `redirect_uri_mismatch` エラーになるので要注意 |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | Firebase client | |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | Firebase client | |

> `NEXT_PUBLIC_APP_URL` 未設定時はコードが `VERCEL_URL` (デプロイ毎に変わる) に
> フォールバックするが、OAuth の redirect_uri は固定値一致が必要なので、本番は
> 必ず `NEXT_PUBLIC_APP_URL` と `GOOGLE_REDIRECT_URI` を明示設定すること。

---

## 2. 外部サービス側の本番設定

### Google Cloud (OAuth)
- 承認済みリダイレクトURIに **`https://<your-app>.vercel.app/api/auth/google/callback`** を追加
- OAuth同意画面を **「公開 (本番)」に切り替え** → これで refresh token の7日失効が解消
  （審査が要る場合あり。個人利用なら test ユーザー継続でも可だが7日再連携が必要なまま）
  - 手順: Google Cloud Console → APIとサービス → OAuth同意画面（Google Auth Platform → 対象）→
    公開ステータスが「テスト」なら **「アプリを公開」** を押して「本番環境」にする
  - 使用スコープ (`googlehealth.*.readonly`) が機密/制限付きスコープの場合、未検証アプリ警告が出るが
    本人利用なら「詳細 → 安全でないページに移動」で承認すれば refresh token は失効しない
  - 公開後は **一度だけ設定画面から Google を再連携** する（テスト中に発行された refresh token は
    7日制限が付いたままのため）
  - 失効した場合は同期時に `invalid_grant` を検知して連携を解除扱いにし、UI から再連携を促す
  - 同意画面の「アプリのホームページ / プライバシーポリシー / 利用規約」URL には次を登録する
    （いずれもログイン不要で公開されている）:
    - ホームページ: `https://<your-domain>/`（サインイン画面にアプリ説明とリンクあり）
    - プライバシーポリシー: `https://<your-domain>/privacy`
    - 利用規約: `https://<your-domain>/terms`
  - 「承認済みドメイン」に `<your-domain>` を追加する。**`*.vercel.app` は公開サフィックスのため
    Google にドメイン所有確認(Search Console)ができない** → 検証(審査)まで進めるなら独自ドメインが必要。
    検証せず「本番」公開だけなら未検証アプリ扱い(ユーザー上限100人・警告表示)で、個人利用なら問題なし
  - `NEXT_PUBLIC_CONTACT_EMAIL` を設定すると、プライバシーポリシー/利用規約の問い合わせ先にメールが表示される
    （未設定なら汎用文言。公開ページに載るので載せたいアドレスだけ設定する）

### FatSecret
- ダッシュボードの IP allowlist に **Vercel の出力IP** を登録する必要がある。
  Vercel のサーバーレスIPは固定でないため、Hobbyでは難しい。回避策:
  - 当面は手元(固定IP)からの同期に留める、または
  - FatSecret の IP制限を緩める／プロキシ経由にする（要検討）。
  ⚠️ ここはデプロイ後の既知の課題。Google同期は影響なし。

### Firebase
- Authentication → Settings → 承認済みドメインに **`<your-app>.vercel.app`** を追加
- **`NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` はデフォルト値ではなく `<your-app>.vercel.app` を設定する**
  （下記「authDomain を自ドメインにする理由」を参照）

#### authDomain を自ドメインにする理由（一部ユーザーでサインインが無言失敗する不具合の対策）

`authDomain` をデフォルトの `<project-id>.firebaseapp.com` のままにすると、サインイン
（ポップアップ・リダイレクトいずれも）はアプリ本体のドメインとは別オリジンとの間で
認証状態をやり取りすることになり、**サードパーティストレージアクセス**に依存する。
Safari（デフォルトでITP有効）・Firefoxの厳格なトラッキング防止・プライベートブラウジング
などではこれがブロックされ、`getRedirectResult()` やポップアップの完了が**エラーも出ずに
静かに失敗**し、ユーザーはサインイン画面に戻り続ける（開発者の環境では再現しないことが多い）。

`next.config.ts` の `rewrites()` で `/__/auth/:path*` を
`https://<project-id>.firebaseapp.com/__/auth/:path*` にプロキシしているため、
`NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` をアプリ自身のドメイン（`<your-app>.vercel.app` や
カスタムドメイン）に設定すれば、認証ハンドラも同一オリジンとして扱われ、上記の
サードパーティストレージ問題が構造的に解消する。

**切り替え時に必要な設定はこの4つ（すべて揃わないとエラーになる）**:
1. Vercel の `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` を素のホスト名（`https://`なし）で設定
   （`NEXT_PUBLIC_*` はビルド時に埋め込まれるため、**値を保存しただけでは反映されず
   再デプロイが必要**）
2. Firebase Console → Authentication → Settings → 承認済みドメイン に同じドメインを追加
3. Firebase Console → Authentication → Sign-in method → Google → ウェブ SDK の構成 から
   Google Cloud Console のOAuthクライアント設定を開き、「承認済みのリダイレクト URI」に
   `https://<your-app>.vercel.app/__/auth/handler` を追加（authDomain 変更で
   redirect_uri も変わるため。未設定だと `redirect_uri_mismatch` エラーになる）
4. `NEXT_PUBLIC_FIREBASE_PROJECT_ID` が正しいこと（プロキシ先の算出に使う）

---

## 3. デプロイ後の確認

1. `https://<your-app>.vercel.app` で Google サインイン
2. 設定タブ → データ連携で Google 連携（state往復・コールバック確認）
3. 同期ボタン → daily_data 取得
4. ホームの AI アドバイザー（週次自動 + 手動）
5. 目標達成日の DatePicker 保存・残り日数表示

---

## 4. DB マイグレーション

本番が新しい Neon DB を使う場合は、一度だけスキーマ適用:

```bash
# .env.local の DATABASE_URL を本番用にして
node scripts/migrate.mjs
```

**単一ユーザ版から移行する場合（既存データを残す）**: 全テーブルに `user_id` を追加し、
既存行を従来オーナーのUIDで埋めてから主キー/一意制約を貼り替える。移行前に
`LEGACY_OWNER_UID`（=従来の `ALLOWED_UID`）を設定してから実行する:

```bash
# .env.local に LEGACY_OWNER_UID=<従来オーナーのFirebase UID> を入れて
node scripts/migrate.mjs
```

移行は冪等（再実行可）。既存行が残っているのに `LEGACY_OWNER_UID`/`ALLOWED_UID` が
未設定だと、空のオーナーで埋めないよう明示エラーで停止する。
移行後は `ALLOWED_EMAILS` に利用者のGmailを追加すれば、その人が自分専用データで使える。
