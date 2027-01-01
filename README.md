# 社内ポータル

社内向けツールをまとめる Web ポータルです。

ポータルは **「土台 ＋ ツール」** という作りです。土台はサインイン・Drive への代理アクセス・共有設定・画面のデザインシステムと共通の部品・CI/CD といった、どのツールにも同じように効くものだけを持ちます。ツールは自分で自分を名乗り、土台がそれを読んで組み立てます（[docs/design/platform.md](docs/design/platform.md)）。

## ツール

| ツール | 内容 |
| --- | --- |
| [現況検査レポート作成ツール](docs/tools/excel-report-formatter.md) | 傾斜測定の報告フォームから、Drive の雛形に記入した Excel を作る |
| [構造計算安全証明書 作成ツール](docs/tools/structural-cert-formatter.md) | 第四号書式の証明書の PDF を作る |
| [面材張り大壁 計算ツール](docs/tools/timber-panel-shear-calculator.md) | グレー本 3.3・3.2 の計算をして、計算書の PDF を作る |
| [小規模木造建築物 必要壁量 計算ツール](docs/tools/wall-quantity-calculator.md) | 日本住宅・木材技術センターの表計算ツールに記入した Excel を作る |
| [PDF 結合ツール](docs/tools/pdf-book-merger.md) | PDF をいくつも 1 つに結合して確かめる |
| [PDF 分割ツール](docs/tools/pdf-book-splitter.md) | 大きな PDF を、上限（40 MB）に収まるように分け、位置を手で直して保存する |
| [リモート会議 案内メール作成ツール](docs/tools/remote-inspection-mail.md) | Teams 会議を作り、Drive の雛形から案内メールの作成画面を開く |
| [メールの取り込み](docs/tools/imap-gmail-archive.md) | iCloud などの IMAP の送信済みとアーカイブを、本人の Gmail へ移す（直近のメールを Google ドライブへ書き出すこともできる） |

これから作るものは [docs/plans/roadmap.md](docs/plans/roadmap.md) にあります。

## システム構成

| レイヤー | 技術 | 役割 |
| --- | --- | --- |
| フロントエンド | **Firebase Hosting** + Vite (vanilla JS) | モバイル最適化の入力フォーム。`/api/**` は Hosting のリライトで Cloud Run へ転送（同一オリジン） |
| 認証 | **Clerk**（Google ログインのみ） | サインインとセッション JWT の発行 |
| バックエンド | **Cloud Run**（FastAPI / Python） | Clerk JWT の検証、Drive への代理アクセス、ツールの API（Excel・PDF の生成と解析など） |
| 計算 | **Rust → wasm**（`core/`） | ツールの計算の唯一の実装。**同じ .wasm を画面とバックエンドの両方が動かす**（[docs/design/core.md](docs/design/core.md)） |
| データ保存 | **Google Workspace の Drive** / **Firestore** | Drive: 雛形と生成した書類。Firestore: 全利用者共通の設定（雛形の場所、ポータルの名前とロゴ） |

```
ブラウザ (Firebase Hosting)
  │  Authorization: Bearer <Clerk セッション JWT>
  ▼
Firebase Hosting  ──  /api/** リライト  ──▶  Cloud Run (portal-api)
                                              │ 1. Clerk JWKS で JWT 検証 → email 確定
                                              │ 2. 共有設定（雛形の場所など）を Firestore から取得
                                              │ 3. email の代理トークンで Drive を読み書き
                                              │ 4. ツールが生成物を作って返す / Drive へ保存する
                                              ▼
                                Google Workspace Drive / Firestore
```

### 認証と権限

* バックエンドは Clerk のセッション JWT を検証し、トークンのメールアドレスで利用者を決めます。許可したドメイン（`ALLOWED_EMAIL_DOMAINS`）のアカウントが**社内ユーザー**です。
* Drive には、サービスアカウントが **domain-wide delegation でその社内ユーザーになりかわって**アクセスします。見られるのは本人が Drive で見られるものだけです。
* 組織外のアカウント（**外部ユーザー**）は既定では通しません。通すと決めた場合も、使えるのは Drive を使わないツールだけです。
* 共有設定は Firestore に置き、バックエンドだけが触ります（クライアント SDK からは全面拒否）。

詳しくは [docs/design/security.md](docs/design/security.md) にあります。外部ユーザーを通す前に満たす前提（Google 管理コンソールと Clerk の設定）もそちらです。

## セットアップ

新しい環境に立ち上げるときの、最低限の手順です。コマンドと各設定の理由は [docs/setup.md](docs/setup.md) にあります（見出しの番号は同じです）。

前提として、**Google Workspace**（管理コンソールの特権管理者）、**GCP プロジェクト**、**Clerk** のアカウント、**GitHub** のリポジトリが要ります。

1. **[Clerk](docs/setup.md#1-clerk)** — アプリケーションを作り、本番インスタンス（`main` のデプロイ）と開発インスタンス（PR プレビュー・ローカル開発）を使います。両方で次を設定します。
   * サインインは **Google だけ**にし、**自分の GCP プロジェクトの OAuth クライアント**を使います（Use custom credentials）。社員だけで使うなら、同意画面は「内部」にします。
   * **Sessions → Customize session token** に `{"email": "{{user.primary_email_address}}"}` を入れます（バックエンドはこのメールアドレスで判定します）。
   * 本番のドメインを本番インスタンスに、プレビューの URL のパターンを開発インスタンスの Allowed origins に登録します。
2. **[GCP プロジェクト](docs/setup.md#2-gcp-プロジェクト)** — 必要な API を有効にし、ランタイム用のサービスアカウント（`portal-api`）を作って、自分自身の署名権限（`roles/iam.serviceAccountTokenCreator`）を付けます。
3. **[Domain-wide delegation](docs/setup.md#3-domain-wide-delegation代理アクセス)** — 管理コンソールで、ランタイム SA のクライアント ID に Drive のスコープを登録します（`drive.readonly` は必須。PDF を Drive へ保存するツールを使うなら `drive` も）。
4. **[Drive のファイル選択](docs/setup.md#4-drive-のファイル選択設定不要)** — 設定は要りません。
5. **[共有設定（Firestore）](docs/setup.md#5-共有設定firestore)** — Native モードのデータベースを作り、ランタイム SA に `roles/datastore.user` を付けます。データは画面から入れるので、手で入れるものはありません。
6. **[Cloud Run](docs/setup.md#6-cloud-run-初回デプロイ)** — サービスの器を作るため、初回だけ手でデプロイします（サービス名とリージョンは `firebase.json` のリライト先と CI に合わせます）。環境変数は CI が毎回渡します。

   ```bash
   gcloud run deploy portal-api --source backend --region asia-northeast1 \
     --project "$PROJECT_ID" --service-account "portal-api@$PROJECT_ID.iam.gserviceaccount.com" \
     --no-invoker-iam-check
   ```

   デプロイのたびに積まれるコンテナイメージが溜まり続けないよう、Artifact Registry のクリーンアップポリシー（[`artifact-registry/cleanup-policy.json`](artifact-registry/cleanup-policy.json)）は本番のデプロイが毎回自動で設定します（手での設定は不要。[詳細](docs/setup.md#古いコンテナイメージの自動削除artifact-registry)）。
7. **[Firebase Hosting](docs/setup.md#7-firebase-hosting)** — 同じ GCP プロジェクトに Firebase を足し、既定のサイトを `firebase hosting:sites:create` で明示的に作り（2026-10-15 以降に作ったプロジェクトでは自動で作られないため）、`.firebaserc` の `default` をプロジェクト ID にします。
8. **[GitHub Actions](docs/setup.md#8-github-actionscicd)** — デプロイ用の SA と Workload Identity Federation を作り（JSON キーは使いません）、リポジトリ変数を設定します。デプロイに Secrets は使いません（使う Secret は、カバレッジを Codecov へ送るときの `CODECOV_TOKEN` だけです）。

   | 変数 | 値 |
   | --- | --- |
   | `PROJECT_ID` / `SITE_ID` | GCP プロジェクト ID / Hosting のサイト ID |
   | `WIF_PROVIDER` / `SA_EMAIL` | Workload Identity のプロバイダ名 / デプロイ用 SA のメール |
   | `RUNTIME_SA_EMAIL` | ランタイム SA のメール |
   | `ALLOWED_EMAIL_DOMAINS` | 社内ユーザーとして通すメールのドメイン（カンマ区切り） |
   | `CLERK_PUBLISHABLE_KEY` / `CLERK_PUBLISHABLE_KEY_TEST` | Clerk の本番（`pk_live_`）/ 開発（`pk_test_`）の Publishable Key |

   ここまで済んだら `main` へ push します。本番がデプロイされ、`https://<SITE_ID>.web.app/api/healthz` が `{"status":"ok"}` を返せば動いています。デプロイの最後には、サインインしていない状態で API が断られること（認証が効いていること）も自動で確かめます（[詳細](docs/setup.md#デプロイ後の認証の確認)）。

PR ごとのプレビュー環境（[9.](docs/setup.md#9-pr-プレビューgithubworkflowspreviewyml)）は、上の変数がそろえば動きます。Claude による PR レビューを使うなら、別の設定（Claude Console の WIF とリポジトリ変数。任意で、クレジットが足りないときの OAuth トークン）が要ります（[docs/pr-review.md](docs/pr-review.md)）。

## ローカル開発

Node.js 24、Python（版は `backend/Dockerfile` の `FROM` と同じもの）、rustup が要ります。

```bash
# 計算実装（Rust → wasm）。最初に 1 度と、core/ を触るたびに。成果物はコミットしていない
./core/build.sh

# バックエンド（Drive・Firestore を触るには gcloud の ADC か、SA の JSON 鍵を
# GOOGLE_APPLICATION_CREDENTIALS で渡す）
cd backend
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
CLERK_ISSUER=https://xxxx.clerk.accounts.dev \
ALLOWED_EMAIL_DOMAINS=example.co.jp \
.venv/bin/uvicorn app.main:app --reload --port 8080

# フロントエンド（別の端末で、リポジトリのルートから。/api は vite が localhost:8080 へ転送する）
cd frontend
cp .env.example .env   # VITE_CLERK_PUBLISHABLE_KEY を入れる
npm install && npm run dev
```

共有設定は、何も指定しなければ開発用のチャンネルを読み書きするので、本番の設定には触れません。

テストは次のとおりです（CI も同じものを push と PR ごとに走らせます）。

```bash
(cd core      && cargo test)
(cd backend   && .venv/bin/python -m pytest)  # ビルドした .wasm が要る
(cd frontend  && npm test)                    # 同上
(cd firestore && npm ci && npm test)          # Java 25 以上のランタイムが要る
```

カバレッジの測り方とリポジトリの中身の一覧は [docs/development.md](docs/development.md)、バックエンドの環境変数の一覧は [docs/setup.md](docs/setup.md#ランタイム環境変数の出どころ) にあります。

## 文書

`docs/plans/` 以外は**リリース済みのもの**（今の挙動とその理由）を書いています。挙動を変えたら、合わせて直します。

| 文書 | 内容 |
| --- | --- |
| [docs/setup.md](docs/setup.md) | セットアップの詳細（Clerk・GCP・代理アクセス・Firestore・Cloud Run・Hosting・CI/CD・PR プレビュー） |
| [docs/pr-review.md](docs/pr-review.md) | Claude による PR レビューの仕組みと設定 |
| [docs/development.md](docs/development.md) | ローカル開発・テスト・カバレッジ・リポジトリ構成 |
| **docs/design/** | **土台の設計** |
| [docs/design/platform.md](docs/design/platform.md) | 土台とツール（プラグイン構成）、雛形のプレビュー、Drive のファイル選択、サイトの設定 |
| [docs/design/security.md](docs/design/security.md) | 認証と権限、外部ユーザー |
| [docs/design/ui.md](docs/design/ui.md) | デザインシステム、画面共通の部品、読み込み中の表示 |
| [docs/design/core.md](docs/design/core.md) | 計算の一元管理（Rust → wasm） |
| [docs/design/shared-logic.md](docs/design/shared-logic.md) | 土台へ寄せた共通のロジックと、寄せないもの |
| **docs/tools/** | **ツールごとの説明**（上の「ツール」の表から） |
| **docs/plans/** | **これから作るもの** |
| [docs/plans/roadmap.md](docs/plans/roadmap.md) | ロードマップ |
| [docs/plans/contract-formatter.md](docs/plans/contract-formatter.md) | 見積書・契約書等 作成ツールの設計（未実装） |
| [docs/plans/external-resources.md](docs/plans/external-resources.md) | 事務所オリジナルの係数とロジックを Drive から差し込む仕組み（未実装） |
| [docs/plans/shared-logic.md](docs/plans/shared-logic.md) | 共通のロジックを寄せる作業の残り |
