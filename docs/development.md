# 開発とテスト

手元で動かす方法、テストとカバレッジ、リポジトリの中身の一覧です。[README](../README.md#ローカル開発) にある最低限の手順の詳細版です。

## ローカル開発

Node.js は **24**（同梱の npm 11）を使います。CI・プレビュー・デプロイも Node 24 です。Dependabot が npm 11 で `package-lock.json` を書くため、npm 10（Node 22）とは書き方がずれます。たとえば、optional な peer dependency（jsdom の下の `@noble/hashes@2.4.0`）を、npm 11 は書かず、npm 10 の `npm ci` は「足りない」として落ちます。このずれで Dependabot の PR の CI が落ちないよう、npm を 11 に揃えています。

バックエンドの直接の依存（`backend/requirements.txt` と `requirements-dev.txt`）は、`==` で版を固定しています。範囲指定（`>=x,<y`）だと Dependabot が今の版を読み取れず、minor / patch の更新をグループ（`.github/dependabot.yml` の `backend-google` / `backend-python`）に入れられないため、更新ごとに別の PR が出てしまうからです。固定しておけば、minor / patch は 1 本の PR にまとまり、major だけが別の PR になります。

```bash
# 計算実装（Rust → wasm）。最初に 1 度、そして core/ を触るたびに実行する。
# 要 rustup（toolchain は core/rust-toolchain.toml が指定する）。成果物は
# コミットしていないので、これを作らないとバックエンドもテストも動かない。
./core/build.sh

# バックエンド（要: SA の JSON 鍵 or gcloud ADC。Drive/Firestore を触らない範囲なら無くても起動する）
cd backend
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
CLERK_ISSUER=https://xxxx.clerk.accounts.dev \
ALLOWED_EMAIL_DOMAINS=example.co.jp \
GOOGLE_APPLICATION_CREDENTIALS=~/keys/portal-api-dev.json \
.venv/bin/uvicorn app.main:app --reload --port 8080
# SETTINGS_CHANNEL_PATH は未設定でよい。既定の development チャンネル
# （static-channels/development）を読み書きするため、ADC を持っていても
# 本番の共有設定には触れない。

# フロントエンド（別の端末で、リポジトリのルートから。/api は vite が localhost:8080 へプロキシ）
cd frontend
cp .env.example .env   # VITE_CLERK_PUBLISHABLE_KEY を設定
                       # ポータルの名前とロゴは画面の「設定」から（development チャンネルに入る）
npm install
npm run dev
```

## テスト

CI（`.github/workflows/tests.yml`）が push / PR ごとに実行します。

```bash
# 計算（Rust）: グレー本 3.2・3.3 の式、必要壁量と柱の小径、入力の解釈・表示の桁揃え。
# 計算そのものを検証するのはここだけ（画面もサーバもこの実装を wasm として
# 動かすため）。グレー本の計算例（図 3.2.2 と図 3.3.10）と、必要壁量の
# 表計算ツールに同梱されている入力例も、そのままテストにしてある。
(cd core && cargo test)

# 下の 2 つは、ビルドした .wasm（./core/build.sh）があることが前提。
# 無ければ、その旨のエラーで落ちる。

# バックエンド: API 経由の Excel 生成・証明書 PDF の生成と解析・計算書 PDF の往復と
# 保存時の突き合わせ・雛形設定・JWT 検証、必要壁量ツール（同梱した配布物へ実際に
# 書き込み、触っていない部品が 1 つも欠けないことまで確かめる。さらに配布物の
# 数式・入力例・圧縮基準強度の表と、写した計算を突き合わせる）、
# PDF の結合（Drive の PDF の確かめと、読み取り専用トークンの受け渡し）、
# サイトの設定（名前とロゴ。PNG・SVG 以外と大きすぎる画像を断る）
# （Drive/Docs/Firestore と認証はテスト内でフェイク）
(cd backend && .venv/bin/python -m pytest)

# フロントエンド: フォームの純粋ロジック（バリデーション・数値正規化・ファイル名の組み立て・
# 釘配列図の縮尺）、画面とデータの往復、画面共通の部品（セクションの開閉・
# 各ページが id で探すマークアップ）、Drive のファイル選択ダイアログ、
# サイトの設定（覚えた値を先に出して読み直す流れと、設定画面）、
# ビルドした .wasm を実際に読み込んでの計算、PDF の結合（頁番号の推定・
# 並び・画像の検査・同じ頁の見比べ・文字情報の確かめを合成データで、結合は pdf-lib で作った PDF を pdf.js で
# 読み直して文字情報と頁ラベルが残ることまで。ToUnicode の無い日本語のフォントの文字を、同梱した CMap で読めること）
# （バックエンドの API はテスト内でフェイク）
(cd frontend && npm test)

# Firestore ルール: クライアント SDK からのアクセスが全面拒否されること
# （エミュレータを自動起動する。要 Java 25 以上のランタイム。firebase-tools 16 からの条件）
(cd firestore && npm ci && npm test)
```

### カバレッジ

CI はテストを走らせるついでにカバレッジを測り、[Codecov](https://about.codecov.io/) へ送ります。カバレッジのレポート（PR へのコメント、`codecov/patch` などのチェック、推移やファイル別の閲覧）は Codecov に一本化しています。計測はテストの実行に相乗りするので、テストが 2 度走ることはありません。

| スイート | 計測 | 出力 |
| --- | --- | --- |
| Core（Rust） | `cargo llvm-cov`（cargo-llvm-cov） | `core/coverage.xml` |
| Backend（Python） | `pytest --cov`（pytest-cov） | `backend/coverage.xml` |
| Frontend（JS） | `vitest --coverage`（@vitest/coverage-v8。設定は `frontend/vite.config.js`） | `frontend/coverage/cobertura-coverage.xml` |

手元で測るときは、いつものテストのコマンドに次を足します。

```bash
(cd core     && cargo llvm-cov --summary-only)   # 要 cargo-llvm-cov（cargo install cargo-llvm-cov）
(cd backend  && .venv/bin/python -m pytest --cov=app --cov-branch --cov-report=term-missing)
(cd frontend && npm run test:coverage)
```

3 つの道具はどれも Cobertura XML を出せますが、**書かれるファイルパスの基準がばらばら**（`src/report.rs` / `main.py` / `src/api.js`）です。`.github/scripts/coverage.py` がそれをリポジトリのルート基準（`core/src/report.rs` 等）に直してから（`normalize`）送るので、Codecov は 3 スイートの計測を同じ基準で実際のファイルに突き合わせられます。

- Firestore ルールのテストはエミュレータ上でのルール評価なので行カバレッジという概念がなく、Codecov には送っていません。

**PR の差分は、可能な限り 100%（行・分岐とも）を目指します**（CLAUDE.md）。手元では上のコマンドの結果から、変えたファイルの測られていない行・分岐を確かめます（フロントエンドは表の幅でファイル名が切れるので、`--coverage.reporter=cobertura` の XML を見るほうが確か）。CI では Codecov の `codecov/patch` とコメントに「All modified and coverable lines are covered by tests」と出ていれば達しています。埋められない分岐は、まずその分岐が本当に要るかを疑い、それでも残るものは理由を PR に書きます。

#### Codecov

`tests.yml` の `codecov` ジョブが、3 スイートの計測（正規化済みの Cobertura XML）をスイートごとに flag（`core` / `backend` / `frontend`）を付けて Codecov へ送ります。ここではビルドもテストもしません。Codecov への送信が失敗しても CI は赤くなりません（失敗はジョブのログに出ます）。

有効にするには次の 2 つが要ります。

1. Codecov にこのリポジトリを追加する（Codecov の GitHub App をインストールする）。
2. Codecov のリポジトリ設定で発行される Repository Upload Token を、GitHub のリポジトリシークレット `CODECOV_TOKEN` に登録する。

## リポジトリ構成

```
README.md                     # 全体の説明と最低限のセットアップ
docs/
  setup.md                    # セットアップの詳細
  pr-review.md                # Claude による PR レビュー
  development.md              # 開発とテスト（この文書）
  design/                     # リリース済みの土台の設計（今の挙動とその理由）
  tools/                      # リリース済みのツールごとの説明
  plans/                      # これから作るもの（未実装の設計・ロードマップ）
frontend/                     # Firebase Hosting に載せる SPA (Vite)
  index.html                  # ポータルトップ（ツール一覧はビルド時に組み立てる）
  tools.config.js             # 載せるツールの一覧（ここだけがツールを知っている）
  tools-plugin.js             # マニフェスト → ページ・ツール一覧を組み立てる Vite プラグイン
  tool-frame.html             # ツールのページの外枠（全ツール共通。土台が持つ）
  tools/                      # 組み立てたツールのページ（/tools/<id>/。生成物・コミットしない）
  design/index.html           # デザインシステムの見本（/design/。本番では配らない）
  src/styles.css              # 画面共通スタイルの入口（下の 4 つを読み込むだけ）
  src/styles/                 # デザインシステム（どのツールにも同じように効くものだけ）
    tokens.css                # 色・余白・字送りの原器（明暗テーマもここだけ）
    base.css                  # 素の要素（body・見出し・焦点）の土台
    layout.css                # 骨組み（ヘッダー・ページ幅・入力と結果の 2 列）
    components.css            # 部品（ボタン・入力欄・節・結果・判定）
  src/design-system/          # 見本ページ（/design/）の入口と、そこだけで使う CSS
  src/components/             # 画面共通の部品（Web Components ＋ 組み立ての関数）
    index.js                  # 部品の読み込み口と、部品を足すときの約束事
    page-header.js            # <portal-header>（ヘッダー・アカウント欄）
    loading.js                # <portal-loading>（読み込み中。JS を待たずに出る）
    auth-gate.js              # <portal-auth-gate>（サインインゲート）
    collapsible-section.js    # <portal-section>（折り畳めるセクション）
    section-controls.js       # <portal-section-controls>（一括開閉）
    form-field.js             # 入力欄・選択肢・節の組み立て（全ツールの form-dom.js が使う）
    help-tip.js               # 「?」を押すと開く説明（PDF 結合ツール・傾斜測定の報告フォーム）
    pdf-file-ui.js            # <portal-edit-bar> / <portal-save-bar> / <portal-save-dialogs>
  src/page-start.js           # 各ページの入口の共通の段取り（起動・サインイン・読み込み中・画面を出す）
  src/site-settings.js        # ポータルの名前とロゴを出す（端末に覚えた値を先に出し、/api/site から読み直す）
  src/site-settings-dialog.js # サイトの設定画面（アカウントのメニューの「設定」から開く）
  src/auth.js                 # Clerk（サインインゲート・トークン取得。サインイン画面は必要になってから読む）
  src/account.js              # 社内専用の入口（data-staff-only）を、社内ユーザーと確かめてから見せる
  src/device-storage.js       # この端末の保存場所（localStorage。読めないブラウザでは null）
  src/clerk-frontend-api.js   # Publishable Key から Clerk の接続先を取り出す（preconnect 用）
  src/api.js                  # Bearer 付き fetch ラッパー（バックエンドの起こし方も）
  src/core.js                 # 計算実装（wasm）の読み込みと呼び出し（ツール共通）
  src/drive-picker.js         # Drive のファイル・フォルダ選択ダイアログ（一覧は /api/drive/items。1 つ / 複数）
  src/pdf-file-ops.js         # PDF ツール共通のファイル操作（保存の判断・文言）
  src/save-dialogs.js         # PDF ツール共通の保存 / 未保存確認ダイアログ
  src/template-preview.js     # 雛形のプレビュー（雛形のファイル名を押すと開くポップアップ）
  src/pdf-pages.js            # PDF の頁を canvas に描いて並べる（雛形のプレビュー。pdf.js は開いたときに読む）
  src/pdf-data.js             # pdf.js に渡す CMap・標準フォント・画像の展開の wasm（同梱したもの）
                              # ツール（1 つにつき 1 ディレクトリ。tool.js が名乗り、
                              # page.html が中身、tool.css がそのツールにしか出てこない形、
                              # icon.svg がトップページのツール一覧に出す絵）
  src/excel-report-formatter/ # 傾斜測定の報告フォーム
    photo-reading.js          # 写真から読んだ文字を、物件名と部屋（階・室名）にする
    room-dialog.js            # 読んだ部屋を一覧で確かめるダイアログ
  src/paddle-ocr/             # 写真の文字の読み取り（PaddleOCR の PP-OCRv5 を onnxruntime-web で動かす）
    client.js                 # 写真を画素にして worker に頼む
    ocr-worker.js             # モデルを読み込んで動かす worker
    pipeline.js               # 文字の位置を探す → かたまりごとに読む
    postprocess.js            # モデルの出力 → 文字のかたまり・文字列
    image-ops.js              # 画素 → モデルに渡す形（傾いた長方形の切り出しを含む）
  src/structural-cert-formatter/  # 構造計算安全証明書のフォーム・編集画面
  src/timber-panel-shear-calculator/  # 大壁と面材（釘配列）の入力・結果表示・釘配列図
  src/wall-quantity-calculator/   # 必要壁量 表計算ツールの入力フォームと出力結果
  src/remote-inspection-mail/ # リモート会議の案内メール（ページの読み取りとメールの組み立てはブラウザの中で）
    saved-page.js             # 保存したページ（Web アーカイブ・MHTML・HTML）から HTML を取り出す
    binary-plist.js           # バイナリのプロパティリスト（Web アーカイブの入れ物）の読み手
    page-reading.js           # 委託元の画面の HTML から、読み取りの設定に従って物件・検査・宛先を拾う
    reading-rules.js          # 読み取りの設定（Drive の Google ドキュメント。画面の作りは公開しない）の書式
    teams.js                  # Teams 会議の予定の開始・終了（会議はバックエンドが作る）
    mail-template.js          # 雛形への差し込みと mailto: のリンク
  src/pdf-book-merger/        # PDF の結合（すべてブラウザの中で処理する）
    page-numbers.js           # 余白の頁番号の候補と柱の文字、ハイフンで区切った番号の階層、ファイルの中での番号の推定（歩幅とビタビ法）
    ordering.js               # 1 冊の並び（番号の無いファイルは一覧の位置で）・抜けと重なりの確かめ・頁ラベル
    parts.js                  # 部（刷られた部・編などの番号と、頁番号の振り直し）の推定と、分けたまとまりの置き場所
    image-checks.js           # スキャン画像の検査（傾き・ずれ・すじ・白紙・画像の指紋）と OCR に渡すかたまり
    duplicates.js             # 同じ頁が 2 度入っていないかを、文字情報と画像の指紋で見比べる
    text-quality.js           # 文字情報（OCR の結果）が文字化けしていないか・文として読めるか
    review.js                 # 確認の画面に出す、頁ごとの指摘と一覧の並び
    pdf-source.js             # pdf.js で頁を読む（文字情報・測定用の画像・縮小画像・余白の帯）
    scan-images.js            # 頁が JPEG 1 枚なら、その JPEG をブラウザに展開させて描く
    measure-client.js         # 頁の画像を worker で測る（measure-worker.js）
    ocr.js                    # Tesseract.js で余白の番号を読む（本体と言語データはポータルから配る）
    merge.js                  # pdf-lib で頁をそのまま写して結合（文書の情報・頁ラベル・頁の指紋）
    verify.js                 # 結合した PDF を読み直して、元の頁と突き合わせる
    drive-download.js         # Drive の PDF を読む（読み取り専用のトークンで、Drive から直接）
  src/pdf-book-splitter/      # PDF の分割（PDF の読み書きは pdf-book-merger のものを使う）
    split.js                  # 分けたファイルの頁の範囲・名前・頁ラベル・上限と、「分ける位置」の欄の読み方
    labels.js                 # pdf.js が返す頁ごとの頁ラベルを、頁ラベルの範囲に戻す
    zip.js                    # 分けたファイルを縮めずに 1 つの ZIP にまとめる
backend/                      # Cloud Run サービス (FastAPI)
  app/main.py                 # 組み立て（土台のルート・失敗の返し方・ツールの取り付け）
  app/portal_sdk.py           # 土台がツールへ貸し出すもの（認証・代理・共有設定・雛形の設定・
                              # ファイル名・保存と引き渡し・画面との突き合わせ・wasm）
  app/errors.py               # 利用者に見せられる失敗の共通の形（PortalError）
  app/tools/__init__.py       # 載せるツールの一覧（ここだけがツールを知っている）
  app/tools/<ツール名>.py      # ツールごとの API ルーター（/api/tools/<id>/**）
  app/tools/pdf_book_merger.py # Drive の PDF を確かめ、読み取り専用の代理トークンを渡す（中身は通さない）
  app/tools/pdf_book_splitter.py # 同上（PDF 結合ツールの処理を使う）
  app/tools/remote_inspection_mail.py # 案内文の雛形・読み取りの設定（テキストへの書き出し）・Microsoft の設定・Teams 会議の作成
  app/tools/imap_gmail_archive.py # メールの取り込みの設定・接続の確認・削除の承認
  app/mail_archive/           # メールの取り込みの IMAP・Gmail・Secret Manager と、2 つの Cloud Run ジョブの入口
  app/clerk_auth.py           # Clerk JWT 検証
  app/google_drive.py         # 代理トークン・Drive API
  app/doc_text.py             # Google ドキュメントの HTML 書き出しを、段落ごとに 1 行のテキストに
  app/microsoft_graph.py      # Microsoft Graph（アプリの権限。Google の ID トークンでシークレットなしにトークンを得る。予定と、オンライン会議の自動レコーディング）
  app/settings_store.py       # 共有設定（Firestore）
  app/site_settings.py        # ポータルの名前とロゴ（/api/site。ロゴの確かめと base64 での保存）
  app/excel_report.py         # Excel 生成（書き込み位置は mapping.json）
  app/mapping.json            # セルマッピング（単一の情報源）
  app/structural_cert.py      # 証明書の組版（Typst）・証明者の設定・PDF 解析
  app/structural_cert_mapping.json  # 証明書の記入欄・選択肢・読み戻しの規則（単一の情報源）
  app/pdf_tools.py            # PDF の文字・図形の座標取得と文書情報の読み書き
  app/nail_core.py            # 計算（唯一の実装＝wasm）を呼ぶ薄い口
  app/panel_shear.py          # 計算書 PDF の組み立てと読み戻し・保存時の突き合わせ
  app/pdf_write.py            # 日本語まじりの PDF を組み立てる最小限のライター
  app/wall_quantity.py        # 必要壁量 表計算ツールへの記入（配布物の複製に値を書く）・保存時の突き合わせ
  app/wall_quantity_mapping.json  # 表計算ツールの入力欄・選択肢・条件（単一の情報源）
  app/xlsx_fill.py            # xlsx を壊さずに指定セルだけ書き換える最小限のエディタ
  app/xlsx_preview.py         # Excel の雛形を、プレビューの表（シートごとの JSON）にする
  app/templates/wall-quantity/  # 配布物の表計算ツールとその出所（source.json）
  app/templates/structural-cert/  # 構造計算安全証明書の Typst 雛形（certificate.typ）
  app/fonts/                  # PDF に埋め込む日本語フォント（OFL 1.1）。計算書は Noto Sans JP、構造計算安全証明書は serif/ の Noto Serif JP
  app/wasm/                   # core/ をビルドした .wasm の置き場（コミットしない）
  .gcloudignore               # Cloud Build へ送るものの指定（app/wasm/ を落とさないため）
core/                         # ポータルの計算の唯一の実装（Rust → wasm）
  src/nail_array.rs           # グレー本 3.2 の式（3.2.1〜3.2.7）
  src/wall.rs                 # グレー本 3.3 の式（3.3.1〜3.3.11）と表 3.3.1・3.3.2
  src/wall_quantity.rs        # 必要壁量と柱の小径（配布物の表計算ツールの数式を写したもの）
  src/column_strength.rs      # 柱の圧縮の基準強度 Fc（平成12年建設省告示第1452号の表）
  src/layout.rs               # 釘の割り付け（型・縦材の位置・ピッチ・へりあき → 釘座標）
  src/frame.rs                # 壁の軸組材（1 本ずつ自由な位置）と、釘列の縁端距離
  src/wall_layout.rs          # 壁内の面材配列（配置と計算の突き合わせ・配列図の範囲）
  src/presets.rs              # グレー本 表 3.2.1 の標準的な釘配列（呼び出せる配列）
  src/report.rs               # 入力の解釈と、画面・PDF が共有する結果の組み立て
  src/format.rs               # 有効桁・3 桁区切り（画面と計算書で同じ文字列にする）
  src/json.rs                 # 受け渡しの JSON（外部クレートに依存しないため自前）
  src/abi.rs                  # wasm の呼び出し口（線形メモリの受け渡し）
  build.sh                    # ビルドして backend/app/wasm/ へ置く
firestore/                    # Firestore セキュリティルールとそのテスト
  firestore.rules             # クライアント SDK からのアクセスを全面拒否（deny-all）
  tests/rules.test.js         # エミュレータでルールを検証
firebase.json                 # Hosting 設定（/api/** → Cloud Run リライト）・Firestore ルールの参照
.github/workflows/            # tests.yml（CI）/ deploy.yml（本番 CD）/ preview.yml・preview-cleanup.yml（PR プレビュー）（PR エージェントの review ジョブもここ）
                              # howtec-worksheet-check.yml（表計算ツールの改訂の定期確認）
.github/scripts/              # ワークフロー間で共有するスクリプト
  require-vars.sh             # 必須のリポジトリ変数が空でないことの確認
  claude-review.mjs           # Agent SDK で code-review プラグインを動かす（PR エージェント）
  claude-review-status.sh     # Claude のレビューが付いたか・判定済みか・PR の状態を確認（PR エージェント）
  claude-review-plugin.sh     # 固定した commit から code-review プラグインを取り出す（PR エージェント）
  clerk-issuer.sh             # Publishable Key から CLERK_ISSUER を導出
  auth-smoke-test.py          # 本番デプロイの後に、認証が効いていることを外から確認（テストは backend/tests/）
  coverage.py                 # カバレッジ XML のパス正規化（Codecov へ送る前処理）
  check_howtec_worksheet.py   # 配布ページを見て表計算ツールの改訂を拾う
.github/claude-plugins-official  # code-review プラグインの固定（submodule。チェックアウト不要）
```
