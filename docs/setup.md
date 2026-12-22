# セットアップ

新しい環境（GCP プロジェクト・Clerk・GitHub リポジトリ）にポータルを立ち上げる手順の詳細です。手順の要約は [README](../README.md#セットアップ) にあります。認証と権限の考え方は [design/security.md](design/security.md) を見てください。

## 1. Clerk

1. Clerk でアプリケーションを作成する。**本番（production）インスタンス** は `main` のデプロイに、**開発（development）インスタンス** は PR プレビューに使う。
2. **両インスタンス** で以下を設定する:
   - **SSO connections で Google のみを有効化** し、**Use custom credentials** で自分の GCP プロジェクトの OAuth クライアントを使う（開発インスタンスの既定は Clerk 共有の認証情報で、どの Google アカウントでも通り、同意画面も自分では変えられない）。そのうえで、パスワードなどその他のサインイン手段はすべて無効にする。**Email** は、外部ユーザーを使わせるインスタンスでは「Sign-up with email」と「Require email address」をオン、「**Sign-in with email」はオフ**にする（「Create user」のため。理由は「[外部ユーザー（組織外のアカウント）](design/security.md#外部ユーザー組織外のアカウント)」）。社員だけで使うインスタンスでは Email も無効でよい。サインイン画面に Google のボタンだけが出ることを確かめる。
   - **Sessions → Customize session token** に以下を設定する（バックエンドがメールアドレスを取り出すために必須）:
     ```json
     {"email": "{{user.primary_email_address}}"}
     ```
   - その OAuth クライアントの同意画面は、社員だけで使うなら **「内部」** にする（Workspace のアカウントしか通らないので、「[外部ユーザー（組織外のアカウント）](design/security.md#外部ユーザー組織外のアカウント)」の前提は要らない。「内部」を選べるのは、OAuth クライアントの GCP プロジェクトがその Workspace の組織に属しているときだけ）。組織外のアカウント（外部ユーザー）も使わせる場合に限り、同意画面を **「外部」**（公開状態は「本番」でも「テスト」でもよい。理由は「[外部ユーザー（組織外のアカウント）](design/security.md#外部ユーザー組織外のアカウント)」）にし、**Access mode を Invite-only** にする。**変える前に、「[外部ユーザー（組織外のアカウント）](design/security.md#外部ユーザー組織外のアカウント)」の前提 1〜7 を満たし、開発インスタンスでは Test mode をオフにしておく**（とくに 6 を先にしないと、社員が第三者アプリの制限で締め出されることがある）。
3. API Keys から **Publishable Key** を控える。本番（`pk_live_...`）はリポジトリ変数 `CLERK_PUBLISHABLE_KEY`、開発（`pk_test_...`）は `CLERK_PUBLISHABLE_KEY_TEST` に設定する（ローカル開発ではどちらかを `VITE_CLERK_PUBLISHABLE_KEY` として渡す）。
4. 本番ドメイン（Firebase Hosting の URL / カスタムドメイン）を本番インスタンスに登録する。開発インスタンスにはプレビュー URL のパターン（後述の「PR プレビュー」参照）を Allowed origins に登録する。

> Secret Key はこの構成では使いません（バックエンドは JWKS 公開鍵で検証するだけ）。

## 2. GCP プロジェクト

```bash
PROJECT_ID=<your-gcp-project-id>
REGION=asia-northeast1

# 必要な API を有効化
# docs.googleapis.com（Google Docs API）は使わない。以前は構造計算安全証明書 作成ツールが
# 雛形の置換に使っていたが、今は証明書をサーバーで組版するので要らない（有効のままでも害はない）。
gcloud services enable run.googleapis.com iamcredentials.googleapis.com \
  drive.googleapis.com firestore.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com \
  --project "$PROJECT_ID"

# ランタイム用サービスアカウント（Cloud Run にアタッチし、代理トークンにも使う）
gcloud iam service-accounts create portal-api --project "$PROJECT_ID"
SA=portal-api@"$PROJECT_ID".iam.gserviceaccount.com

# 鍵ファイルなしで代理トークンを作るため、SA が自分自身の署名権限を持つようにする
gcloud iam service-accounts add-iam-policy-binding "$SA" \
  --member "serviceAccount:$SA" \
  --role roles/iam.serviceAccountTokenCreator \
  --project "$PROJECT_ID"

# ソースデプロイ（gcloud run deploy --source）のビルドは既定で Compute Engine の
# デフォルト SA として実行される。新しめのプロジェクトではこの SA に Editor が
# 付かないため、ビルドに必要なロールを明示的に付与する（ソース zip の読み取り・
# ログ書き込み・Artifact Registry への push をカバー。CI からのデプロイにも効く）。
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
  --role roles/cloudbuild.builds.builder
```

## 3. Domain-wide delegation（代理アクセス）

1. サービスアカウントの詳細画面で **一意の ID（クライアント ID）** を控える。
2. Google Workspace 管理コンソール → セキュリティ → アクセスとデータ管理 → **API の制御 → ドメイン全体の委任** で、そのクライアント ID に対して次のスコープを登録する:
   ```
   https://www.googleapis.com/auth/drive.readonly
   https://www.googleapis.com/auth/drive
   ```

   スコープの使い分けは次のとおりです。読むだけの操作は `drive.readonly` のトークン（`google_drive.delegated_session`）、書き込む操作は `drive` のトークン（`delegated_write_session`）を取ります。

   | スコープ | 使う場面 |
   | --- | --- |
   | `drive.readonly` | 選ばれたファイルの確認と雛形の取得、編集する PDF の読み込み、ファイル選択ダイアログに出す一覧（現況検査レポート作成ツールはこれだけで完結） |
   | `drive` | PDF の Drive への保存（構造計算安全証明書・面材張り大壁の計算書に共通）。メールの取り込みツールの、書き出し先に選んだフォルダの確認（`drive` だけのセッションで行う） |

   ※ 書き込みスコープは代理するユーザー本人の権限の範囲でしか効きません（本人が書けない場所へは保存できません）。PDF を保存するツールも、メールの取り込みツールの書き出し先のフォルダの指定も使わない場合は、`drive.readonly` だけの登録で構いません。**PDF を Drive へ保存するツール（構造計算安全証明書・面材張り大壁）を使うなら、`drive` も登録してください。**

   **`documents` スコープは要りません。** 以前は構造計算安全証明書の雛形（Google ドキュメント）の置換に使っていましたが、今は証明書をサーバーで組版するため、どのツールも要求しません。すでに登録してある場合は、そのままでも害はありません（要求しないスコープは使われません）。

   **スコープを登録したのに HTTP 403 になる場合**: スコープ不足ではなく、GCP プロジェクトで API 自体が有効になっていない（`SERVICE_DISABLED`）ことがあります。「2. GCP プロジェクト」の `gcloud services enable` に `drive.googleapis.com` が含まれているか確認してください。画面に出るエラーには Google からの応答がそのまま添えられるので、そちらでどちらの原因かを判別できます。

## 4. Drive のファイル選択（設定不要）

雛形・開く PDF・保存先フォルダを選ぶ画面は、ポータル自前のダイアログです（`frontend/src/drive-picker.js`）。**追加の設定は要りません**（API キーも OAuth クライアントも使いません）。一覧も読み書きも、実行ユーザー本人の代理アクセスでバックエンドが行います。仕組みは [design/platform.md](design/platform.md#drive-のファイル選択) にあります。

> 以前の Google Picker 用に作ったもの（リポジトリ変数 `GOOGLE_PICKER_API_KEY` / `GOOGLE_PICKER_APP_ID`、Picker 用の API キー、`picker.googleapis.com` の有効化）は使わなくなったので、削除して構いません。Cloud Run の同名の環境変数は、次のデプロイで自動的に外れます（`--set-env-vars` は環境変数をまるごと置き換えるため）。

## 5. 共有設定（Firestore）

全利用者共通の設定置き場です。人が直接編集できるファイルに置くと管理ユーザーの誤操作で設定が壊れる恐れがあるため、Firestore を使います。手動でのデータ投入は不要で、画面のタイトル右にある雛形の「設定」ボタン（ツールごと）と、アカウントのメニューの「設定」（ポータルの名前とロゴ）から保存されます。

```bash
# Firestore データベース（Native モード）を作成し、ランタイム SA に読み書き権限を付与
gcloud firestore databases create --location "$REGION" --project "$PROJECT_ID"
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$SA" \
  --role roles/datastore.user
```

### 保存先（チャンネル）

同じデータベースの中を **チャンネル** 単位で分け、本番・開発・PR プレビューが互いのデータを踏まないようにしています。

| チャンネル | `SETTINGS_CHANNEL_PATH` | 使う環境 |
| --- | --- | --- |
| production | `static-channels/production` | `main`（本番の Cloud Run） |
| development | `static-channels/development` | **既定**。ローカル開発 |
| プレビュー | `preview-channels/pr-<番号>` | PR プレビュー（PR ごと） |

環境変数で指定するのは **チャンネルのドキュメントパスまで** です。その下に何を置くかはアプリ側の都合なので、`tool_settings/<ツール名>` と `site_settings/site` は `settings_store.py` が付けます。実際の保存先は例えばこうなります:

```
static-channels/production/tool_settings/excel-report-formatter
static-channels/production/tool_settings/structural-cert-formatter
static-channels/production/site_settings/site
preview-channels/pr-29/tool_settings/excel-report-formatter
```

ポータル全体の設定（`site_settings/site`）は次の形です（[design/platform.md](design/platform.md#サイトの設定ポータルの名前とロゴ) の「サイトの設定」参照）。

| キー | 中身 |
| --- | --- |
| `title` | ポータルの名前（空なら画面が「社内ポータル」を出す） |
| `logo` | ロゴ。`{"mime_type": "image/png" か "image/svg+xml", "data": "<base64>"}`。無ければキーごと無い |

ツールごとに保存する内容は次のとおりです（いずれも画面から保存され、手動でのデータ投入は不要）。

| ツール | キー |
| --- | --- |
| `excel-report-formatter` | `template_folder_id` / `template_file_name` |
| `structural-cert-formatter` | `certifier`（証明書の右上に刷る証明者。[ツールの説明](tools/structural-cert-formatter.md#証明者の設定)）。以前の雛形の設定（`template_folder_id` / `template_file_name`）が残っていても使わない |
| `timber-panel-shear-calculator` | （なし。雛形を使わないので共有設定を持たない） |

**未設定のときは development** を指し、本番を指すのは `SETTINGS_CHANNEL_PATH=static-channels/production` を明示的に設定した Cloud Run サービスだけです。環境変数の設定漏れ・ローカル開発・壊れたワークフローのいずれからも本番データに到達できないため、設定ミスの症状は必ず「設定が空に見える」であり、「本番を汚す」は起こりません。

値がチャンネル（ドキュメント）になっていない場合 — セグメント数が奇数、`tool_settings` まで含めてしまった、空 — は、Firestore に触る前にエラーで止まります。

`preview-channels` と `static-channels` を分けているのは後片付けのためでもあります。プレビューの削除（`preview-cleanup.yml`）は `preview-channels/pr-<番号>` の再帰削除だけを行い、本番データのある `static-channels` は削除処理の射程の外にあります。

**セキュリティルール**: Firestore にアクセスするのはバックエンド（IAM 認可のサーバークライアント。ルールの対象外）だけなので、クライアント SDK からのアクセスは `firestore/firestore.rules` で **全面拒否** しています。ルールは CI（`main` への push）で Hosting と一緒に自動デプロイされ、deny-all であることをエミュレータのテストで検証しています。ルールは `match /{document=**}` でネストしたパスまで覆うため、チャンネルを増やしてもルールの変更は不要です。

### 既存データの移行（チャンネル導入時に一度だけ）

チャンネル分割の前は、共有設定がコレクション `tool_settings` の直下（`tool_settings/<ツール名>`）にありました。新しい配置へ移すには、**本番へデプロイする前に** 次の順で作業します。

1. 既存のドキュメントを `static-channels/production/tool_settings/` 配下へコピーする（ツールごとに 1 ドキュメントなので Firebase コンソールでの手作業で十分）。
2. その後に PR をマージする。`SETTINGS_CHANNEL_PATH=static-channels/production` は `deploy.yml` が本番サービスに渡すため、コードと設定は同じデプロイで同時に切り替わります。

順序が重要です。1 を先に済ませておけば、新コードが出た瞬間から正しいパスに中身があります。逆にコピーが後になると、本番が空のチャンネルを読み、雛形設定が消えたように見えます（データは失われず、コピーすれば復帰します）。移行が済んだら、旧パスの `tool_settings` コレクションは削除して構いません。

雛形ファイル自体は Drive で管理します: ネイティブ .xlsx のままフォルダ内に置き、社内の閲覧可能者だけに共有する（SA への共有は不要。読むのは常に利用者本人の代理トークン）。

## 6. Cloud Run 初回デプロイ

初回だけ、**サービスの器を作る** ために手で 1 回デプロイします。ランタイム環境変数は CI（`deploy.yml`）が毎回渡すので、ここでは指定しません（「ランタイム環境変数の出どころ」参照）。

```bash
# Hosting のサイト ID（https://<SITE_ID>.web.app の <SITE_ID> 部分）。
# 通常はプロジェクト ID と同じだが、別のサブドメインになった場合はその値を使う。
# プレビュー URL（https://<SITE_ID>--pr-N-xxxx.web.app）もサイト ID が基準になる。
SITE_ID=<Hosting のサイト ID>

gcloud run deploy portal-api \
  --source backend \
  --region "$REGION" \
  --project "$PROJECT_ID" \
  --service-account "$SA" \
  --no-invoker-iam-check
```

* Firebase Hosting のリライトは Cloud Run を匿名で呼ぶため、呼び出しを許可する設定が要ります。ここでは **`--no-invoker-iam-check`（呼び出し側の IAM チェックの無効化）** を使い、`--allow-unauthenticated`（`allUsers` に `roles/run.invoker` を束縛する方式）は使いません。組織ポリシー `constraints/iam.allowedPolicyMemberDomains`（ドメイン制限共有）がある環境では、IAM ポリシーに `allUsers` を書けず `FAILED_PRECONDITION` で拒否されるためです。この構成では `gcloud run services get-iam-policy` は空（`etag` のみ）になります — バインディングが無いのが正常です。
* サービスは Cloud Run の URL からも到達できますが、認可はアプリ層の Clerk JWT 検証で行うため、JWT が無ければ 401 ですこれは本番デプロイのたびに外から確かめます（「8. GitHub Actions（CI/CD）」の「デプロイ後の認証の確認」）。
* この時点ではまだ環境変数が空なので、Clerk の検証設定が無い状態で起動します。**`main` への最初の push で CI が環境変数を設定** し、そこから本番として機能します（認証不要の `/api/healthz` はこの時点でも応答します）。
* 動作確認:
  ```bash
  curl -s "https://$SITE_ID.web.app/api/healthz"   # → {"status":"ok"}
  ```

### 古いコンテナイメージの自動削除（Artifact Registry）

`gcloud run deploy --source` はデプロイのたびに Cloud Build でイメージを作り、Artifact Registry のリポジトリ `cloud-run-source-deploy`（`--source` を使った初回デプロイで自動的にできる）へ積みます。本番は `main` への push ごと、プレビューは PR への push ごとに 1 つずつ増え、**放っておくと消えないので保存料金が増え続けます**（無料枠は 0.5 GB まで）。Artifact Registry は中身の同じ層を 1 つにまとめて保存しますが、Cloud Build は既定ではキャッシュを使わずに毎回ビルドし直すため、依存パッケージの層も中身（ダイジェスト）が変わり、デプロイのたびに新しく保存されることが多いです。

そこで、リポジトリにクリーンアップポリシーを設定します。ポリシーは [`artifact-registry/cleanup-policy.json`](../artifact-registry/cleanup-policy.json) にあり、内容は次のとおりです。

* イメージ（パッケージ）ごとに **最新の 1 つだけを残す**（Keep が Delete より優先される）
* それ以外は **作られた日によらずすべて消す**

**設定は本番のデプロイ（`deploy.yml`）が自動で行います。** Cloud Run へのデプロイの後に、毎回この JSON の内容をリポジトリへ当てます（同じ内容なら何も変わりません）。リポジトリの JSON が唯一の情報源なので、手で設定する必要はなく、JSON を変えたら `main` に入れるだけで反映されます。プロジェクトを作り直したときも、最初の `main` への push で同じ設定になります。そのために、デプロイ用 SA にはポリシーを設定する権限（「8. GitHub Actions」のカスタムロール）を付けておきます。

ポリシーを変えるときは、消える対象を前もって dry run で確かめられます（任意）。dry run の間は何も消えません。

1. dry run の結果は Cloud Logging のデータアクセス監査ログにしか出ないため、先に Google Cloud コンソールの「IAM と管理」→「監査ログ」で **Artifact Registry API** の **データ書き込み** を有効にします（有効にしないと、dry run を設定しても結果をどこにも確かめられません）。
2. 変えた JSON を、手で dry run として設定します。
   ```bash
   gcloud artifacts repositories set-cleanup-policies cloud-run-source-deploy \
     --location "$REGION" --project "$PROJECT_ID" \
     --policy artifact-registry/cleanup-policy.json --dry-run
   ```
3. **1 日以上待ってから** 結果を見ます。ポリシーは Artifact Registry の裏で定期的に（反映まで約 1 日）実行されるため、設定直後に見ても何も出ません。消える予定のバージョンは、`validateOnly` が真の `BatchDeleteVersions` として記録されます。
   ```bash
   gcloud logging read \
     "protoPayload.serviceName=\"artifactregistry.googleapis.com\" AND protoPayload.request.parent=\"projects/$PROJECT_ID/locations/$REGION/repositories/cloud-run-source-deploy/packages/-\" AND protoPayload.request.validateOnly=true" \
     --project "$PROJECT_ID" --freshness 2d
   ```
4. 問題なければ JSON の変更を `main` に入れます。デプロイが `--no-dry-run` で設定し直すので、dry run は自動で解除されます（dry run の間に `main` へ push があった場合も、その時点で本番適用に戻ります。確かめ終えるまでは `main` への push を控えてください）。

* トラフィックを受けているリビジョンは、Cloud Run がデプロイ時に作ったイメージのコピーで動くため（Cloud Run はそのコピーを、リビジョンがトラフィックを受けている間は保持する）、レジストリからイメージが消えても動いているサービスには影響しません。
* 「最新」は **イメージを作った順** で決まるので、今動いているリビジョンのイメージとは限りません。イメージはデプロイの前に作られるため、ビルド後にデプロイが失敗した場合（起動確認の失敗など）は、失敗した方が最新として残り、動いているリビジョンのイメージは消えます（動いている間は上のとおり影響しません）。
* **ロールバックはトラフィックの切り替えではなく、デプロイし直しで行います。** 一つ前のリビジョンのイメージは残らず、イメージが消えたリビジョンへトラフィックを戻せる保証はありません（Cloud Run の文書はこの場合の挙動を定めていません）。前の状態へ戻すときは、戻したいコミットを `main` に入れて（`git revert` など）CI にデプロイさせてください。
* 本番のデプロイ（`deploy.yml`）は `concurrency` で同時に 1 つだけ走らせています。並行して走ると、デプロイ中の古い方のイメージが「最新でない」として消され、デプロイが失敗することがあるためです（古いコミットが後から出て本番を巻き戻すことも防げます）。
* PR プレビューのイメージ（`portal-api-pr-<番号>`）も同じポリシーの対象です。開いたままの PR の古いイメージもこれで片付きます。開いている PR でも最新の 1 つしか残りません。PR を閉じたときは `preview-cleanup.yml` がそのイメージを丸ごと消します（「9. PR プレビュー」）。
* ポリシーはリポジトリ単位で効きます。同じプロジェクト・リージョンで、ほかのサービスも `--source` でデプロイしている場合は、そのイメージも同じ規則で消えます。
* ポリシーによる削除は Artifact Registry 側で定期的に非同期で行われるため、設定してすぐには容量が減りません（反映まで約 1 日）。
* ポリシーの設定には `artifactregistry.repositories.update` 権限が要ります。デプロイ用 SA の `roles/artifactregistry.repoAdmin` にはこの権限が無く、`roles/artifactregistry.admin` ではリポジトリの削除や IAM の変更までできてしまうため、この権限だけを持つカスタムロールを付けます（「8. GitHub Actions」）。

### ランタイム環境変数の出どころ

バックエンドの環境変数は **本番・プレビューとも GitHub のリポジトリ変数を唯一の情報源** とし、デプロイのたびにワークフローが `--set-env-vars` で渡します（`deploy.yml` / `preview.yml`）。GCP 側に手で設定して覚えさせておく値はありません。

| 環境変数 | 用途 | 本番（`deploy.yml`）での値 |
| --- | --- | --- |
| `CLERK_ISSUER` | 許可する Clerk の Frontend API URL（JWT の `iss`。カンマ区切りで複数可）。本番サービスには **本番インスタンスのみ**（プレビューは PR ごとの別サービスが開発インスタンスを受け持つ） | `CLERK_PUBLISHABLE_KEY` から導出 |
| `CLERK_AUTHORIZED_PARTIES` | 許可するフロントエンドのオリジン（JWT の `azp` 検証。カンマ区切り、`*` ワイルドカード可） | `CANONICAL_HOST`（設定時のみ）と `SITE_ID` から組み立て。`https://<カスタムドメイン>,https://<サイトID>.web.app` |
| `ALLOWED_EMAIL_DOMAINS` | 利用を許可するメールドメイン（カンマ区切り）。ここに当たるアカウントが社内ユーザー。Workspace の別名ドメイン・セカンダリドメインも、社員がサインインに使うものはすべて書く（漏れていると、`ALLOW_EXTERNAL_USERS` が `true` の環境ではその社員が外部ユーザーになり、Drive を使えない）。**必須**（未設定だと誰もサインインできない。判定を飛ばすと組織外のアカウントまで社内ユーザーになるため。ローカル開発でも渡す） | 同名のリポジトリ変数 |
| `ALLOW_EXTERNAL_USERS` | （任意）`true` のとき、社内ドメイン以外でサインインした人を外部ユーザー（Drive を使わない機能だけ）として通す。誰がサインインできるかは Clerk（Invite-only）が決める。それ以外の値・未設定なら社内ドメイン以外は 403 | 同名のリポジトリ変数（プレビューは `ALLOW_EXTERNAL_USERS_PREVIEW`）。未設定なら渡さない |
| `DWD_SERVICE_ACCOUNT_EMAIL` | 代理トークンに使う SA のメール（省略時は ADC から推定） | `RUNTIME_SA_EMAIL` |
| `SETTINGS_CHANNEL_PATH` | 共有設定を置くチャンネルの Firestore ドキュメントパス。**未設定だと development チャンネルを指す**（「共有設定（Firestore）」参照） | `static-channels/production` 固定（環境の別はワークフローが決めるので変数にしない） |
| `FIRESTORE_DATABASE` | （任意）共有設定の Firestore データベース名。既定 `(default)` | 同名のリポジトリ変数。未設定なら渡さない |
| `CORS_ALLOWED_ORIGINS` | （任意）CORS 許可オリジン。既定 `http://localhost:5173` | 渡さない（Hosting のリライトで同一オリジンになるため本番では不要。ローカル開発用） |
| `MAIL_ARCHIVE_DELETE_JOB` | （任意）[メールの取り込み](tools/imap-gmail-archive.md)の削除のジョブのリソース名（`projects/…/locations/…/jobs/mail-archive-delete`）。承認ボタンがこれを起動する。未設定なら承認ボタンは使えない | `MAIL_ARCHIVE_COPY_SA_EMAIL`・`MAIL_ARCHIVE_DELETE_SA_EMAIL`・`MAIL_ARCHIVE_SCHEDULER_SA_EMAIL` の 3 つが置かれていれば組み立てて渡す |
| `MAIL_ARCHIVE_DRY_RUN_JOB` | （任意）[メールの取り込み](tools/imap-gmail-archive.md)のドライランのジョブのリソース名。ドライランのボタンがこれを起動する。未設定ならボタンは使えない | `MAIL_ARCHIVE_COPY_SA_EMAIL`・`MAIL_ARCHIVE_DELETE_SA_EMAIL`・`MAIL_ARCHIVE_SCHEDULER_SA_EMAIL` の 3 つが置かれていれば組み立てて渡す |

`CLERK_ISSUER` と `CLERK_AUTHORIZED_PARTIES` に専用の変数を作らないのは、**同じ事実を 2 か所に書かない** ためです。issuer は Publishable Key から一意に決まり（`pk_<live|test>_<base64>` をデコードすると Frontend API のホスト名になる。`.github/scripts/clerk-issuer.sh`）、許可オリジンはフロントエンドが配信されるホスト名そのものです。プレフィックス（`pk_live_` / `pk_test_`）が期待と違えば、デプロイはエラーで止まります — 本番が開発インスタンスのトークンを受け付けたり、プレビューが本番インスタンスを向いたりしないように。

Hosting は `https://<サイトID>.firebaseapp.com` でも同じアプリを配信しますが、**許可オリジンには含めません**（使う入口を絞り、許可リストを実際に案内している URL に留めるため）。カスタムドメインを設定していれば、そちらへ来たアクセスは Clerk のロード前にリダイレクトされます（`frontend/src/canonical-host.js`）。設定していない場合、`.firebaseapp.com` から入るとサインインが `azp` の検証で弾かれます — `.web.app` を案内してください。

> **`--set-env-vars` は既存の環境変数を置き換えます。** そのため GCP コンソールや `gcloud run services update` で足した変数は、次のデプロイで消えます。値を変えるときは必ずリポジトリ変数側を直してください（`gh variable set <名前> --body <値>` の後、`main` に push するか `deploy.yml` を再実行）。
>
> **デプロイにシークレット（GitHub の Secrets）は使っていません**（Secret は、カバレッジを Codecov へ送る `CODECOV_TOKEN` だけ。[development.md](development.md#codecov)）。上記はいずれも秘匿値ではないからです（Clerk の Publishable Key は公開前提でフロントエンドにも埋め込まれ、バックエンドの GCP 認証は WIF とランタイム SA の ADC で行うため API キーの類がありません）。将来どうしても秘匿値が要る場合は、GitHub Secrets から環境変数として渡すのではなく **Secret Manager に置いて `--set-secrets` で参照** してください。Cloud Run の環境変数はサービスの閲覧権限があれば誰でも読めます（`--set-env-vars` は `--set-secrets` の設定を消しません）。

## 7. Firebase Hosting

1. **同じ GCP プロジェクト** に Firebase を追加し、Hosting の既定サイトを作成する。コンソールからでも、CLI（Cloud Shell 等）からでもよい:
   ```bash
   firebase login --no-localhost   # 初回のみ（gcloud とは認証が別）
   firebase projects:addfirebase "$PROJECT_ID"
   gcloud services enable firebasehosting.googleapis.com
   firebase hosting:sites:create "$PROJECT_ID" --project "$PROJECT_ID"  # 既定サイト（通常はプロジェクト ID と同名）
   ```
   > **2026-10-15 以降に作成したプロジェクトでは、Firebase の追加時に既定サイトが自動作成されません**（初回デプロイ等のタイミングでオンデマンドに作られる方式に変わった）。上の `hosting:sites:create` を省くと CI のデプロイが `404 Site Not Found` で失敗しうるため、必ず実行すること。CI 側もデプロイ先を既定サイトの自動解決に任せず、リポジトリ変数 `SITE_ID` で明示している（`firebase.json` の `hosting.site` をデプロイ時に差し込む）。

   サイト ID はグローバルに一意のため、プロジェクト ID が使えず **別のサブドメインになる場合がある**。実際のサイト ID は `firebase hosting:sites:list` で確認し、`CLERK_AUTHORIZED_PARTIES` のプレビュー URL パターン等にはその値を使うこと。プロジェクトに複数サイトを作る場合は `firebase.json` の `hosting` に `"site": "<サイトID>"` を明示する（1 サイトのみなら省略可）。
2. `.firebaserc` の `default` をプロジェクト ID に書き換える。
3. 初回は手動デプロイで確認できる:
   ```bash
   cd frontend && VITE_CLERK_PUBLISHABLE_KEY=pk_... npm ci && npm run build && cd ..
   npx firebase-tools deploy --only hosting,firestore:rules --project "$PROJECT_ID"
   ```
4. カスタムドメインを使う場合は、Firebase コンソール → Hosting → 「カスタムドメインを追加」で接続する（所有権確認と DNS 設定はコンソールのみ）。接続したら、リポジトリ変数 `CANONICAL_HOST` にそのホスト名（例 `portal.example.com`）を設定する。本番ビルドに埋め込まれ、`<サイトID>.web.app` / `.firebaseapp.com` へのアクセスをカスタムドメインへリダイレクトする（`frontend/src/canonical-host.js`）。

   > Firebase Hosting のリダイレクト設定はパスにしかマッチできずホスト名で振り分けられないため、この寄せ替えはフロントエンド側で行っている。PR プレビュー（`<サイトID>--pr-N-xxxx.web.app`）とローカル開発はリダイレクト対象外。

`firebase.json` の `rewrites` により `/api/**` が Cloud Run の `portal-api`（asia-northeast1）へ転送されます。サービス名やリージョンを変えた場合はここも合わせてください。

### キャッシュの寿命（`firebase.json` の `headers`）

ビルドされた JS / CSS はファイル名に内容のハッシュが入る（中身が変われば URL も変わる）ため、`/assets/**` は 1 年 + `immutable` で配信します。一方、入口の HTML（`/` と `/tools/**`）は URL が固定で、その中に読み込む資産のハッシュが書かれています。ここが長くキャッシュされると、配信し直しても古い HTML が古い資産を指し続け、画面だけ古いまま API が新しい、という食い違いが起きます。そのため入口の HTML だけ `max-age=60` にしてあります（デプロイ後、最大 1 分で新しい画面に入れ替わります）。

`cleanUrls` で URL から拡張子が落ちるため、`headers` の `source` は拡張子ではなくページの場所（`/` と `/tools/**`）で指定しています。ページを増やす場所を変えたときは、ここも合わせてください。

## 8. GitHub Actions（CI/CD）

`main` への push で本番デプロイ（`.github/workflows/deploy.yml`）、PR で Hosting のプレビューデプロイ（`.github/workflows/preview.yml`。後述）が走ります。

`main` はマージキューを通してマージします。キューは自分で作る一時ブランチ（`gh-readonly-queue/main/…`）のコミットに必須チェックが揃うのを待つので、必須チェックを出すワークフローは `merge_group` でも動くようにしてあります。

| 必須チェック | マージキューでの扱い |
| --- | --- |
| `Backend (pytest)` / `Frontend (vitest + build)` | `tests.yml` がキューのコミットでテストを走らせる（PR だけの Claude のレビューは飛ぶ） |
| `codecov/patch` | `tests.yml` の `codecov` ジョブがキューのコミットの計測も Codecov へ送り、Codecov がそのコミットに付ける |
| `Preview environment` | `preview.yml` はキューでも起動するが、プレビューは作らずジョブを飛ばす（飛んだジョブは必須チェックとして成功に数えられる） |

必須チェックを増やすときは、そのワークフローにも `merge_group` を足すこと（足さないとキューが結果を待ち続け、時間切れで PR がキューから外れる）。Settings → Secrets and variables → Actions に以下の **Variables** を設定してください。**デプロイに Secrets は使いません**（理由は「ランタイム環境変数の出どころ」）。

フロントエンドのビルドとバックエンドのランタイム設定は、本番・プレビューともこの表の値だけから決まります。GCP 側に手で設定しておく値はありません。

| 変数 | 用途 | 使う環境 |
| --- | --- | --- |
| `PROJECT_ID` | デプロイ先 GCP プロジェクト ID | 両方 |
| `WIF_PROVIDER` | Workload Identity プールのプロバイダ名（`projects/.../providers/...`） | 両方 |
| `SA_EMAIL` | デプロイ実行用サービスアカウントのメール | 両方 |
| `RUNTIME_SA_EMAIL` | Cloud Run のランタイム SA のメール。サービスのランタイム SA と `DWD_SERVICE_ACCOUNT_EMAIL` に渡す | 両方 |
| `SITE_ID` | Hosting のサイト ID。許可オリジン（本番は `https://<サイトID>.web.app` 等、プレビューは `https://<サイトID>--pr-<番号>-*.web.app`）の組み立てに使う | 両方 |
| `ALLOWED_EMAIL_DOMAINS` | 利用を許可するメールドメイン（カンマ区切り）。**必須**（未設定だとデプロイが止まり、バックエンドも誰も通さない） | 両方 |
| `ALLOW_EXTERNAL_USERS_PREVIEW` | （任意）PR プレビューで外部ユーザーを試すときだけ `true`。プレビューにはまだレビューされていないコードが載るので、本番の `ALLOW_EXTERNAL_USERS` とは分ける。未設定ならプレビューに外部ユーザーはいない（開発インスタンスにも「[外部ユーザー（組織外のアカウント）](design/security.md#外部ユーザー組織外のアカウント)」の前提 4〜7 が要る） | プレビュー |
| `ALLOW_EXTERNAL_USERS` | （任意）外部ユーザー（組織外のアカウント）を使わせるときだけ `true`。「[外部ユーザー（組織外のアカウント）](design/security.md#外部ユーザー組織外のアカウント)」参照。未設定なら外部ユーザーはいない | 本番 |
| `CLERK_PUBLISHABLE_KEY` | Clerk Publishable Key（**本番インスタンス** `pk_live_...`）。本番ビルドに埋め込み、バックエンドの `CLERK_ISSUER` もここから導出する | 本番 |
| `CLERK_PUBLISHABLE_KEY_TEST` | Clerk Publishable Key（**開発インスタンス** `pk_test_...`）。プレビュービルドに埋め込み、プレビュー用バックエンドの `CLERK_ISSUER` もここから導出する | プレビュー |
| `CANONICAL_HOST` | 本番のカスタムドメイン（例 `portal.example.com`）。`.web.app` へのアクセスをここへリダイレクトし、許可オリジンにも加える。未設定ならどちらも行わない | 本番 |
| `FIRESTORE_DATABASE` | （任意）共有設定の Firestore データベース名。未設定なら既定の `(default)` | 本番 |
| `MAIL_ARCHIVE_COPY_SA_EMAIL` / `MAIL_ARCHIVE_DELETE_SA_EMAIL` / `MAIL_ARCHIVE_SCHEDULER_SA_EMAIL` | （任意）メールの取り込みのコピー・削除のジョブと、Scheduler と起動専用のジョブの SA。3 つとも置いたときだけジョブと Scheduler を作る（「11. IMAP メール取り込みツール」） | 本番 |
| `MAIL_ARCHIVE_EXPORT_SA_EMAIL` | （任意）直近のメールを Google ドライブへ書き出すジョブの SA。上の 3 つとあわせて置いたときだけ、書き出しのジョブを作り、起動専用のジョブの表に毎日の書き出しを足す（「11. IMAP メール取り込みツール」の「直近のメールの Google ドライブへの書き出し」） | 本番 |
| `ANTHROPIC_FEDERATION_RULE_ID` / `ANTHROPIC_ORGANIZATION_ID` / `ANTHROPIC_SERVICE_ACCOUNT_ID` / `ANTHROPIC_WORKSPACE_ID` | PR エージェント（Claude）の WIF。値と作り方は[pr-review.md](pr-review.md) | PR エージェント |

`CLERK_ISSUER` と `CLERK_AUTHORIZED_PARTIES` に対応する変数が無いのは、他の変数から導出しているためです（「ランタイム環境変数の出どころ」参照）。

> **未設定・不正な変数があるとデプロイは失敗します**（設定の壊れに気付けるよう、意図的にスキップしない）。本番・プレビューとも、ワークフローの先頭で必要な変数が揃っているかを確認し、足りなければ変数名を挙げて落とします（`.github/scripts/require-vars.sh`）。**未設定の変数は空文字として展開され、`gcloud` はそれを「未指定」として受け入れてしまう** ためです（`--service-account ''` なら Compute 既定 SA が使われ、`CLERK_ISSUER=` なら認証設定が空のまま起動してしまう）。

### デプロイ後の認証の確認

`portal-api` は `--no-invoker-iam-check` で公開していて、守りはアプリ層の Clerk JWT 検証だけです。設定の取り違えで検証が外れてもデプロイ自体は成功するので、本番デプロイの最後（`deploy.yml` の `auth-smoke-test` ジョブ）で、**サインインしていない状態で外から叩き**、認証が効いていなければジョブを落とします。確かめるのは次のとおりです（`.github/scripts/auth-smoke-test.py`）。

| 入口 | パス | 期待 |
| --- | --- | --- |
| `https://<SITE_ID>.web.app`（と、あれば `https://<CANONICAL_HOST>`） | `/api/healthz` | 200（リライトが届いている） |
| 同上 | `/api/me`（JWT なし） | 401 |
| 同上 | `/api/me`（でたらめな `Authorization: Bearer`） | 401 |
| Cloud Run の URL（Hosting を通らない） | `/api/me`（JWT なし / でたらめな Bearer） | 401 |

* リダイレクトは追わず、ステータスを厳密に比べます。
* でたらめな Bearer を別に確かめるのは、JWT なしはヘッダーを見た時点で 401 になり、認証の設定を読まないためです。でたらめなトークンは設定を読んでから断るので、`CLERK_ISSUER` が空なら 500 になってここで分かります。`ALLOWED_EMAIL_DOMAINS` の誤りは本物のトークンでしか通らない道なので、ここでは分かりません（デプロイの先頭の `require-vars.sh` が空かどうかだけを止めます）。
* デプロイ直後はリライトの反映待ちで 404 などが返ることがあるので、合格しないものは 10 秒おきに約 3 分まで取り直します（PR プレビューの疎通確認と同じ）。JWT なしで 200（認証が丸ごと外れている）は待っても直らないので、その場で落とします。
* ログには 1 行ずつ `PASS` / `FAIL` と理由（200 なら認証が外れている、5xx なら認証の設定が抜けている、など）が出ます。
* `portal-api` のデプロイが済んでいれば、後ろのステップ（メールのジョブなど）やフロントエンドのデプロイが失敗していても行います。GCP の認証は使いません。

JSON キーは使わず WIF（キーレス）で認証します。WIF とデプロイ用 SA は以下のように作成できます（Cloud Shell 等）:

```bash
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
GITHUB_REPO=<owner/repo>

# デプロイ専用 SA とロール
gcloud iam service-accounts create deployer --display-name "GitHub Actions deployer" --project "$PROJECT_ID"
DEPLOY_SA=deployer@"$PROJECT_ID".iam.gserviceaccount.com
# run.admin は run.developer の上位。プレビュー用サービスを CI から新規作成する
# 際の --no-invoker-iam-check に必要（このフラグは invoker-iam-disabled
# アノテーションを変更するため run.services.setIamPolicy を要求する。
# run.developer では PERMISSION_DENIED になる）。
# artifactregistry.repoAdmin と datastore.user は、PR クローズ時にイメージと
# プレビューの共有設定を削除するために必要（writer / なし では消せない）。
for role in roles/run.admin roles/storage.admin roles/cloudbuild.builds.editor \
  roles/artifactregistry.repoAdmin \
  roles/datastore.user \
  roles/serviceusage.serviceUsageConsumer roles/firebasehosting.admin \
  roles/firebaserules.admin roles/firebase.viewer; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member "serviceAccount:$DEPLOY_SA" --role "$role" --condition=None
done
gcloud iam service-accounts add-iam-policy-binding "portal-api@$PROJECT_ID.iam.gserviceaccount.com" \
  --member "serviceAccount:$DEPLOY_SA" --role roles/iam.serviceAccountUser --project "$PROJECT_ID"

# deploy.yml が Artifact Registry のクリーンアップポリシーを設定するための権限。
# repoAdmin には無く、artifactregistry.admin ではリポジトリの削除や IAM の変更まで
# できてしまうため、ポリシーの設定に要る権限だけを持つカスタムロールを作って付ける。
gcloud iam roles create artifactRegistryCleanupPolicySetter --project "$PROJECT_ID" \
  --title "Artifact Registry cleanup policy setter" \
  --permissions artifactregistry.repositories.get,artifactregistry.repositories.update
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$DEPLOY_SA" \
  --role "projects/$PROJECT_ID/roles/artifactRegistryCleanupPolicySetter" --condition=None

# ソースデプロイのビルドは Compute デフォルト SA として実行されるため、
# deployer にはビルド SA を使う権限（actAs）も必要
gcloud iam service-accounts add-iam-policy-binding \
  "${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
  --member "serviceAccount:$DEPLOY_SA" --role roles/iam.serviceAccountUser --project "$PROJECT_ID"

# Workload Identity プール + GitHub OIDC プロバイダ（このリポジトリからのみに制限）
gcloud services enable iamcredentials.googleapis.com sts.googleapis.com --project "$PROJECT_ID"
gcloud iam workload-identity-pools create github --location global \
  --display-name "GitHub Actions" --project "$PROJECT_ID"
gcloud iam workload-identity-pools providers create-oidc github-actions \
  --location global --workload-identity-pool github \
  --issuer-uri "https://token.actions.githubusercontent.com" \
  --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.repository_owner=assertion.repository_owner" \
  --attribute-condition "assertion.repository == '$GITHUB_REPO'" \
  --project "$PROJECT_ID"
gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA" \
  --member "principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/$GITHUB_REPO" \
  --role roles/iam.workloadIdentityUser --project "$PROJECT_ID"

# リポジトリ変数に設定する値
echo "WIF_PROVIDER = projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/providers/github-actions"
echo "SA_EMAIL     = $DEPLOY_SA"
```

リポジトリ変数は GitHub の Settings 画面のほか、`gh` CLI（`gh variable set <名前> -R <owner/repo> --body <値>`）でも設定できます。

## 9. PR プレビュー（`.github/workflows/preview.yml`）

PR を開く・push するたびに、その PR 専用の **プレビュー環境一式** を作り、URL を PR コメントに掲示します。フロントエンドだけでなくバックエンドと共有設定も本番から切り離されるため、プレビューでの操作が本番に影響することはありません。

| 環境 | Hosting | Clerk | バックエンド | 共有設定（Firestore） |
| --- | --- | --- | --- | --- |
| `main`（本番） | 本番チャンネル（`deploy.yml`） | 本番インスタンス（`CLERK_PUBLISHABLE_KEY`） | Cloud Run `portal-api` | `static-channels/production/…` |
| PR プレビュー | `pr-<番号>` チャンネル（`preview.yml`） | 開発インスタンス（`CLERK_PUBLISHABLE_KEY_TEST`） | Cloud Run `portal-api-pr-<番号>` | `preview-channels/pr-<番号>/…` |
| ローカル開発 | Vite dev サーバー | 開発インスタンス | ローカルの uvicorn | `static-channels/development/…`（既定） |

`preview.yml` の流れ:

1. フロントエンドを開発インスタンスのキーでビルドする。
2. **Cloud Run に `portal-api-pr-<番号>` をデプロイする。** 本番と同じく、ランタイム SA・環境変数を毎回すべて渡します（環境ごとに違うのは値だけ）。サービスが無ければ作成・あれば更新となるため、**初回に手動でサービスを作る必要はありません**。`SETTINGS_CHANNEL_PATH` にはこの PR 専用のチャンネル（`preview-channels/pr-<番号>`）を渡し、呼び出しは本番と同じく `--no-invoker-iam-check` で許可します。
3. `firebase.json` の `/api/**` リライト先をこの PR のサービスに書き換える。チャンネルのデプロイはそのときの `firebase.json` をリリースに焼き込むため、この書き換えはこの PR のチャンネルにだけ効きます（リポジトリの `firebase.json` は本番の `portal-api` を指したまま）。
4. プレビューチャンネル `pr-<番号>` へデプロイし、URL を PR にコメントする（最終デプロイから 7 日で失効）。

順序に意味があります。Hosting のリライト先サービスはチャンネルのデプロイ時点で存在している必要があるため、Cloud Run が先です。プレビュー URL のハッシュ部分はデプロイするまで分かりませんが、`https://<サイトID>--pr-<番号>-*.web.app` というパターンは PR 番号だけから決まるので、その PR のチャンネルだけに絞った `CLERK_AUTHORIZED_PARTIES` を先に設定できます。

PR クローズ時は `preview-cleanup.yml` が、チャンネル・Cloud Run サービス・そのサービスのコンテナイメージ・`preview-channels/pr-<番号>` 配下の Firestore データをまとめて削除します。開いている間に push ごとに増えるイメージは、Artifact Registry のクリーンアップポリシーが最新の 1 つを残して片付けます（「[古いコンテナイメージの自動削除](#古いコンテナイメージの自動削除artifact-registry)」）。

ただし `pull_request` は PR のマージ用の ref の上で走るため、**競合のある PR を閉じたときはワークフローが起動しません**（新しい版に置き換わった Dependabot の PR などで起こる）。ベースブランチの上で走る `pull_request_target` なら起動しますが、リポジトリの権限で走るため、公開リポジトリでは GitHub が既定で禁じています。この制限は緩めず、代わりに **毎日 1 回（日本時間 03:17）の回収** で拾います。プレビューの Cloud Run サービスとイメージ（`portal-api-pr-<番号>`）を一覧し、その PR が閉じていれば、クローズ時と同じ手順で消します。開いている PR の環境には触れません。そのため、競合したまま閉じた PR の環境は、遅くとも翌日には片付きます。

急ぐときは、Actions の「Preview cleanup」を **Run workflow** から PR 番号を指定して手で実行しても片付きます（閉じた PR だけに使ってください。開いている PR に使うと、そのプレビューが消えます。次の push で作り直されます）。

削除は **「もともと無い」と「消せなかった」を区別** します。既に失効・削除済みのものは正常として続行し、権限不足などで消せなかった場合はジョブを失敗させます。前者を正常扱いにしたことでワークフローは冪等になっているので、失敗した場合は原因を直して再実行すれば残りが片付きます（既に消えた分は素通りします）。

プレビューを動かすための前提:

1. **Clerk 開発インスタンス** にも本番と同じ設定を行う（Google のみ有効化・セッショントークンの `email` クレーム。外部ユーザーをプレビューでも試すなら、「[外部ユーザー（組織外のアカウント）](design/security.md#外部ユーザー組織外のアカウント)」の前提 1〜3（Workspace 全体）と、開発インスタンスでの 4〜7・Test mode のオフを満たしてから（本番と同じ GCP プロジェクトの OAuth クライアントなら、本番にも 4〜7 を満たしてから）、Google 接続の同意画面を「外部」にする。試す人は Clerk にユーザーを作っておく。「1. Clerk」）。開発インスタンスは既定で任意のオリジンからの利用を許可するため、プレビュー URL のための追加設定は通常不要。オリジンを明示的に制限したい場合のみ、**Allowed origins** を Backend API で設定する（ダッシュボードに UI は無い。渡した配列で全置換される点に注意）:
   ```bash
   curl -X PATCH https://api.clerk.com/v1/instance \
     -H "Authorization: Bearer <開発インスタンスの Secret Key (sk_test_...)>" \
     -H "Content-Type: application/json" \
     -d '{"allowed_origins": ["https://<サイトID>--pr-*.web.app", "http://localhost:5173"]}'
   ```
   （サイト ID は Hosting の既定サイトのサブドメイン。プロジェクト ID と異なる場合がある。）
2. リポジトリ変数 `CLERK_PUBLISHABLE_KEY_TEST` / `SITE_ID` / `RUNTIME_SA_EMAIL` / `ALLOWED_EMAIL_DOMAINS` を設定する（前掲の表）。本番と同じく、`CLERK_ISSUER` は `CLERK_PUBLISHABLE_KEY_TEST` から導出されるので別途の設定は不要です。
3. デプロイ用 SA に `roles/run.admin`・`roles/artifactregistry.repoAdmin`・`roles/datastore.user` があること（前掲のコマンドで付与済み）。`run.admin` は `--no-invoker-iam-check` に必要です — **このフラグは `run.services.setIamPolicy` を要求します**（`--allow-unauthenticated` と同じ権限。`roles/run.developer` では新規サービスの作成が `Changes to invoker_iam_disabled require run.services.setIamPolicy permissions` で失敗します）。残り 2 つは PR クローズ時の後片付けに使います。

   > 本番の `deploy.yml` は環境変数とランタイム SA こそ毎回渡しますが、このフラグだけは渡さず、サービスに設定済みの値をそのまま引き継ぎます（初回セットアップから変わらない値のため）。アノテーションを変更しないので `setIamPolicy` は不要です。

> プレビュー用サービスも本番と同じく `--no-invoker-iam-check` で呼び出しを許可します（「Cloud Run 初回デプロイ」参照）。`--allow-unauthenticated` は組織ポリシー `constraints/iam.allowedPolicyMemberDomains` のある環境では `FAILED_PRECONDITION: One or more users named in the policy do not belong to a permitted customer` で拒否されるため使いません。リライトが実際に届いているかは、ワークフローが毎回 `/api/healthz` への疎通確認で検証します。

> リポジトリ変数が未設定・不正な間は、プレビューのジョブは失敗します（本番と同じ確認。「GitHub Actions（CI/CD）」参照）。壊れたプレビューが「成功」として出来上がるのを防ぐためです。

> 同じ理由で、デプロイの成否だけでなく **プレビュー URL から `/api/healthz` に実際に届くか** を毎回確かめます。`gcloud run deploy` が成功しても、リライト先が届かなければプレビューは使い物になりません。それを URL を渡された人が最初に踏むのではなく、ジョブの失敗として先に出します。

> **注意**: 分離されるのは Hosting・Clerk・バックエンド・共有設定です。**Drive 上の雛形ファイルは本番と共有** されます（同じ Workspace の同じファイルのため）。プレビューの共有設定は空の状態から始まるので、雛形フォルダはプレビュー内で改めて指定してください。テスト用のフォルダを指定すれば、Drive も実質的に分離できます。

> PR ごとにコンテナをビルドするため、プレビューのデプロイは push ごとに数分かかります（`gcloud run deploy --source` が Cloud Build を経由するため）。

## 10. Claude による PR レビュー（任意）

PR のレビューを Claude に任せる場合の設定は [pr-review.md](pr-review.md) にあります。

## 11. IMAP メール取り込みツール（任意）

[メールの取り込み](tools/imap-gmail-archive.md)を使うときだけ行います。使わない環境では、下のリポジトリ変数を
置かなければジョブは作られず、画面からの設定の保存もできません（Secret Manager の権限が無いため失敗します）。
権限の考え方はツールの文書の「権限（IAM）」にあります。

```bash
PROJECT_ID=<your-gcp-project-id>
REGION=asia-northeast1
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
API_SA=portal-api@"$PROJECT_ID".iam.gserviceaccount.com
DEPLOY_SA=<デプロイ用 SA のメール（リポジトリ変数 SA_EMAIL）>

gcloud services enable secretmanager.googleapis.com gmail.googleapis.com \
  cloudscheduler.googleapis.com --project "$PROJECT_ID"

# ジョブごとのサービスアカウント（portal-api とは分ける）
gcloud iam service-accounts create mail-archive-copy --project "$PROJECT_ID"
gcloud iam service-accounts create mail-archive-delete --project "$PROJECT_ID"
gcloud iam service-accounts create mail-archive-scheduler --project "$PROJECT_ID"
COPY_SA=mail-archive-copy@"$PROJECT_ID".iam.gserviceaccount.com
DELETE_SA=mail-archive-delete@"$PROJECT_ID".iam.gserviceaccount.com
SCHED_SA=mail-archive-scheduler@"$PROJECT_ID".iam.gserviceaccount.com

for sa in "$COPY_SA" "$DELETE_SA"; do
  # 代理トークン（Gmail）に自分で署名する
  gcloud iam service-accounts add-iam-policy-binding "$sa" \
    --member "serviceAccount:$sa" --role roles/iam.serviceAccountTokenCreator \
    --project "$PROJECT_ID"
  # 設定・結果・ロックを Firestore に読み書きする
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member "serviceAccount:$sa" --role roles/datastore.user --condition None
  # パスワードを読む（imap-password-- で始まるシークレットだけ）
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member "serviceAccount:$sa" --role roles/secretmanager.secretAccessor \
    --condition "expression=resource.name.startsWith(\"projects/$PROJECT_NUMBER/secrets/imap-password--\"),title=imap-password-only"
  # デプロイ用 SA がジョブにこの SA を付けられるようにする
  gcloud iam service-accounts add-iam-policy-binding "$sa" \
    --member "serviceAccount:$DEPLOY_SA" --role roles/iam.serviceAccountUser \
    --project "$PROJECT_ID"
done

# portal-api: パスワードを書く・消すだけ（読まない）。versions.access を含めない
gcloud iam roles create mailArchivePasswordWriter --project "$PROJECT_ID" \
  --title "IMAP password writer" \
  --permissions secretmanager.secrets.create,secretmanager.secrets.delete,secretmanager.versions.add,secretmanager.versions.list,secretmanager.versions.destroy
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$API_SA" \
  --role "projects/$PROJECT_ID/roles/mailArchivePasswordWriter" \
  --condition "expression=resource.name.startsWith(\"projects/$PROJECT_NUMBER/secrets/imap-password--\"),title=imap-password-only"

# デプロイ用 SA: PR を閉じたときにプレビューのシークレットを消す。
# 一覧（secrets.list）はプロジェクトに対して判定されるので条件なし、消すのは imap-password-- だけ
gcloud iam roles create mailArchivePreviewLister --project "$PROJECT_ID" \
  --title "IMAP preview secret lister" --permissions secretmanager.secrets.list
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$DEPLOY_SA" \
  --role "projects/$PROJECT_ID/roles/mailArchivePreviewLister" --condition None
gcloud iam roles create mailArchivePreviewCleaner --project "$PROJECT_ID" \
  --title "IMAP preview secret cleaner" --permissions secretmanager.secrets.delete
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$DEPLOY_SA" \
  --role "projects/$PROJECT_ID/roles/mailArchivePreviewCleaner" \
  --condition "expression=resource.name.startsWith(\"projects/$PROJECT_NUMBER/secrets/imap-password--\"),title=imap-password-only"

# デプロイ用 SA: 本番デプロイのたびに起動専用のジョブの Scheduler を作る・そろえる。
# 読む・作る・変えるだけ（消す・止めるは付けない）。Scheduler のジョブと起動専用のジョブに Scheduler の SA を
# 付けるので actAs も要る
gcloud iam roles create mailArchiveScheduleDeployer --project "$PROJECT_ID" \
  --title "Mail archive schedule deployer" \
  --permissions cloudscheduler.jobs.get,cloudscheduler.jobs.create,cloudscheduler.jobs.update
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$DEPLOY_SA" \
  --role "projects/$PROJECT_ID/roles/mailArchiveScheduleDeployer" --condition None
gcloud iam service-accounts add-iam-policy-binding "$SCHED_SA" \
  --member "serviceAccount:$DEPLOY_SA" --role roles/iam.serviceAccountUser \
  --project "$PROJECT_ID"
```

* 名前の条件は `secrets.create` にも効きます（作るシークレットの名前で判定される。確かめ済み）。`secrets.list` は
  プロジェクトに対して判定されるので、デプロイ用 SA の一覧のロールだけは条件なしで付けます（一覧で見えるのは
  名前とラベルだけで、中身は読めません）
* 先に `mailArchivePreviewCleaner` を一覧と削除の両方を持つロールとして作っていた場合は、
  `gcloud iam roles update mailArchivePreviewCleaner --project "$PROJECT_ID" --permissions secretmanager.secrets.delete`
  で削除だけにし、条件なしのバインディングを外して（`remove-iam-policy-binding … --condition None`）上の条件付きに付け直します
* portal-api と 2 つのジョブ、Scheduler の SA の間に `serviceAccountUser`・`serviceAccountTokenCreator` を付けないこと
  （互いになりすませると、権限を分けた意味がなくなります）。
  `gcloud iam service-accounts get-iam-policy "$COPY_SA"` などで確かめます

### Gmail の代理アクセス

「3. Domain-wide delegation」と同じ画面で、**ジョブのサービスアカウントのクライアント ID ごとに**登録します
（portal-api のクライアント ID には足しません）。

| クライアント ID | スコープ |
| --- | --- |
| `mail-archive-copy` | `https://www.googleapis.com/auth/gmail.insert`、`https://www.googleapis.com/auth/gmail.metadata` |
| `mail-archive-delete` | `https://www.googleapis.com/auth/gmail.metadata` |

### リポジトリ変数

リポジトリ変数 `MAIL_ARCHIVE_COPY_SA_EMAIL`・`MAIL_ARCHIVE_DELETE_SA_EMAIL`・`MAIL_ARCHIVE_SCHEDULER_SA_EMAIL` に
上の 3 つのメールを置きます（一部だけだとデプロイが止まります）。**上の IAM（とくにデプロイ用 SA の
`mailArchiveScheduleDeployer` と Scheduler の SA への `serviceAccountUser`）を済ませてから置いてください。**

次の本番デプロイから、デプロイのたびに次が同じ状態にそろえられます。

* `mail-archive-copy`・`mail-archive-delete` のジョブと、ドライランの `mail-archive-dry-run` のジョブ（削除のジョブの SA で動く）、
  起動専用の `mail-archive-trigger` のジョブ（Scheduler の SA で動く）。
  portal-api には `MAIL_ARCHIVE_DELETE_JOB`・`MAIL_ARCHIVE_DRY_RUN_JOB` が渡ります
* ジョブを起動する権限（`run.invoker`）。削除のジョブは portal-api（承認ボタン）とコピーのジョブ、ドライランのジョブは
  portal-api（ドライランのボタン）、コピーのジョブと起動専用のジョブは Scheduler の SA が起動できます
  （付け足すだけで、ほかのメンバーは外しません）
* 起動専用のジョブを毎時 0 分に起動する Scheduler のジョブ `mail-archive-trigger-hourly`。無ければ作り、あれば同じ設定に
  そろえます（手で一時停止したものは止まったままです）。起動専用のジョブが、コピーのジョブを週 1 回（月曜 3:00 JST）起動します

以前の手順（ジョブを起動する権限と Scheduler を手で作る）で設定済みの環境は、上の IAM のうちデプロイ用 SA の 2 つを付け、
`MAIL_ARCHIVE_SCHEDULER_SA_EMAIL` を置きます。手で付けたジョブを起動する権限はそのままで構いません。手で作った Scheduler の
ジョブ `mail-archive-copy-weekly` は、下の「起動専用のジョブへの移行」で消します。

利用者ごとの間隔（1・2・4 週）は、コピーのジョブが前回の実行日を見て、その週に処理するかを決めます。
コピーのジョブの頻度（`deploy.yml` の `MAIL_ARCHIVE_TRIGGERS`）は週 1 回のままにしてください。

#### 起動専用のジョブへの移行

起動専用のジョブを入れる前（Scheduler がコピーのジョブを直接起動していたころ）に設定した環境は、新しい版を最初にデプロイした後に、
古い Scheduler のジョブを一度だけ手で消します（デプロイ用 SA には消す権限を付けていないため。残すと、コピーのジョブが
月曜に 2 回起動されます。利用者ごとのロックがあるので同じメールを 2 度入れることはありませんが、無駄に動きます）。

```bash
gcloud scheduler jobs delete mail-archive-copy-weekly --location asia-northeast1 --project "$PROJECT_ID"
```

古い `mail-archive-copy-weekly` を一時停止していた（コピーを止めていた）ときは、新しく作る Scheduler のジョブが動いている状態で
始まってしまうので、デプロイは Scheduler のジョブを作らずに失敗します。止めたまま移すには、デプロイの前に次を行います
（作った後のデプロイは設定をそろえるだけで、一時停止はそのまま残ります）。

```bash
SCHED_SA=mail-archive-scheduler@"$PROJECT_ID".iam.gserviceaccount.com
gcloud scheduler jobs create http mail-archive-trigger-hourly --location asia-northeast1 --project "$PROJECT_ID" \
  --schedule "0 * * * *" --time-zone "Asia/Tokyo" --http-method POST \
  --uri "https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/asia-northeast1/jobs/mail-archive-trigger:run" \
  --oauth-service-account-email "$SCHED_SA" \
  --max-retry-attempts 3 --min-backoff 30s --max-backoff 2m
gcloud scheduler jobs pause mail-archive-trigger-hourly --location asia-northeast1 --project "$PROJECT_ID"
gcloud scheduler jobs delete mail-archive-copy-weekly --location asia-northeast1 --project "$PROJECT_ID"
```

* （推奨）IAM と管理 → 監査ログで Secret Manager の「データ読み取り」を有効にすると、パスワードを誰がいつ
  読んだかが残ります

### 直近のメールの Google ドライブへの書き出し（任意）

[直近のメールの書き出し](tools/imap-gmail-archive.md#直近のメールの-google-ドライブへの書き出し)を使うときだけ、上に加えて行います。
書き出しのジョブは、ほかのジョブとは別のサービスアカウントで動かします（Drive 全体を扱う委任のスコープを、Gmail のスコープを持つジョブと分けるため）。

```bash
gcloud services enable drive.googleapis.com --project "$PROJECT_ID"
gcloud iam service-accounts create mail-archive-export --project "$PROJECT_ID"
EXPORT_SA=mail-archive-export@"$PROJECT_ID".iam.gserviceaccount.com

# 代理トークン（Drive）に自分で署名する
gcloud iam service-accounts add-iam-policy-binding "$EXPORT_SA" \
  --member "serviceAccount:$EXPORT_SA" --role roles/iam.serviceAccountTokenCreator \
  --project "$PROJECT_ID"
# 設定を読み、結果を書く
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$EXPORT_SA" --role roles/datastore.user --condition None
# IMAP のパスワードを読む（imap-password-- で始まるシークレットだけ）
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$EXPORT_SA" --role roles/secretmanager.secretAccessor \
  --condition "expression=resource.name.startsWith(\"projects/$PROJECT_NUMBER/secrets/imap-password--\"),title=imap-password-only"
# デプロイ用 SA がジョブにこの SA を付けられるようにする
gcloud iam service-accounts add-iam-policy-binding "$EXPORT_SA" \
  --member "serviceAccount:$DEPLOY_SA" --role roles/iam.serviceAccountUser \
  --project "$PROJECT_ID"
```

管理コンソールのドメイン全体の委任に、`mail-archive-export` のクライアント ID を
`https://www.googleapis.com/auth/drive` **だけ**で登録します（Gmail のスコープは付けない）。
利用者が画面で選んだフォルダに書くため、`drive.file` では足りません。`drive` はドメインの全員の Drive を読み書きできる
権限なので、このクライアント ID はこのジョブの SA だけに使い、portal-api などがこの SA になりすませないこと（`serviceAccountUser`・
`serviceAccountTokenCreator` を付けていないこと）を確かめます。

最後にリポジトリ変数 `MAIL_ARCHIVE_EXPORT_SA_EMAIL` に `EXPORT_SA` のメールを置きます（上の 3 つの変数も要ります）。
次の本番デプロイから、ジョブ `mail-archive-drive-export` と、それを起動する権限（Scheduler の SA。上と同じ）が、デプロイのたびに
そろえられ、起動専用のジョブの表（`MAIL_ARCHIVE_TRIGGERS`）に毎日 6:00〜23:00 JST の毎時の書き出しが足されます（利用者ごとには 1 日 1 回。Scheduler のジョブは足しません）。
各利用者が画面の「直近のメールの Google ドライブへの書き出し」を「する」にし、書き出し先のフォルダを選んで保存すると、次の毎時の回（6:00〜23:00）から書き出されます
（既定のフォルダは無いので、選ばないと「する」にできません）。
書き出しをやめるときは、先に各利用者に書き出しを「しない」にしてもらい（または設定を消してもらい）、古いファイルが消え終わる
まで（最後の書き出しから 7 日と 1 回）待ってから、変数を消して本番デプロイします。表から書き出しが外れ、起動されなくなります。
先に変数を消すと、書き出したメールが利用者の Drive に残ったままになります（ジョブが起動されないので消えない）。
変数を消した後も、設定を消した人の印（Firestore の `mail_archive/<メールアドレス>` で `removed` が true のもの）が残ることが
あります。ジョブが動かないと消えないので、気になるときは手で消します。作ったジョブは
残るので、要らなければ `gcloud run jobs delete mail-archive-drive-export --region asia-northeast1` で消します。
portal-api に渡すジョブの名前（画面の「書き出し」を出すかどうかを決める）は、変数があればジョブのデプロイに失敗しても
設定されます。その場合は、起動専用のジョブが書き出しを起動できず、6:00 から毎時、実行が失敗として残ります。デプロイのログを見て直し、
もう一度デプロイしてください。
