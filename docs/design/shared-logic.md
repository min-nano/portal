# 共通のロジックをまとめる

このポータルは「土台（portal）＋ ツール」という作りになっています。
ツールが増えるにつれて、**同じことを別々のツールが別々に書いている**箇所が
できてきました。この文書は、そのうち**土台へ寄せ終えたもの**と、**寄せないと決めたもの**
を、理由とともに並べたものです。

まだ寄せていないもの（条件の評価・雛形を設定する画面）と、その順序は
[plans/shared-logic.md](../plans/shared-logic.md) にあります。

## 分割はやめました

以前は「ツールを 1 つずつ別リポジトリへ出す」という設計
（`docs/plugin-architecture.md`）を置いていましたが、**取り下げました**。
理由は 2 つです。

* **払うものが大きい。** 土台を直すたびに N 個のリポジトリで追従の PR が要り、
  「全ツールの保存ダイアログの文言を直す」のような横断的な変更が
  リポジトリを跨ぎます。ツールが 4 つの今、これは重すぎます
* **得たかったもの（重複の解消）は、分割しなくても取れる。** 読む範囲を狭める
  ことよりも、**同じロジックが 2 か所以上にある状態を無くす**ほうが直接効きます。
  そしてそれは portal の中だけで完結します

分割の下ごしらえとして入れた **「ツールが自分を名乗り、土台がそれを読んで
組み立てる」という形（マニフェストとルーター）はそのまま使います**。
これは分割のためだけの仕組みではなく、「土台にツールの名前が出てこない」
という線引きそのものだからです（[platform.md](platform.md)）。

**フレームワークも作りません。** 3 つのツールを 1 つの汎用エンジン
（レシピの解釈器）にまとめる案も検討しましたが、採りません——今ある 3 つに
合わせた語彙を先に作ると、4 つめが来たときに語彙ごと作り直すことになります。
代わりに、**実際に 2 か所以上で重なっているものだけを、1 つずつ土台へ寄せます**。

---

## 1. すでにまとまっているもの

新しく線を引くのではなく、**すでにある線を延ばす**話です。現在地はここです。

| | 寄せ先 | 中身 |
| --- | --- | --- |
| 失敗の返し方 | `app/errors.py` の `PortalError` | 全ツールが同じ形（`message` + `status`）。`main.py` のハンドラは 1 つ |
| 認証・代理アクセス・共有設定 | `app/portal_sdk.py` | `require_user` / `delegated_session` / `get_settings` |
| 雛形の設定（Drive の「フォルダ + ファイル名」） | `app/portal_sdk.py` の `Template` | 状態（`status`）・保存（`save`）・未設定の 409（`require`）。ツールが渡すのは**許す種類と文言だけ** |
| ファイル名の規則 | `app/portal_sdk.py` ＋ `src/pdf-file-ops.js` | 「使えない文字を落とす・拡張子を付ける・空なら既定値」。サーバと画面が同じ答えを返すことは `backend/tests/file_name_cases.json` を両方のテストが読んで縛る |
| 画面とサーバの突き合わせの外枠 | `app/portal_sdk.py` の `verify_claim` | 材料が届かないときの扱い・版の並記・差の打ち切り。ツールが渡すのは**差の作り方だけ** |
| 生成物の引き渡し | `app/portal_sdk.py` | ダウンロード（`download_response`）・Drive へ保存した応答（`save_pdf`）・PDF の読み戻しのルート（`pdf_parse_routes`） |
| PDF の保存先と保存 | `app/portal_sdk.py` | `resolve_pdf_destination` / `save_pdf` / `open_drive_pdf` / `read_upload` |
| wasm の配り方 | `app/portal_sdk.py` | `wasm_response`（gzip・ETag・キャッシュ） |
| ツールの名乗り | `Tool` / `tool_router` / `tools/__init__.py` | `main.py` にツールの名前は出てこない |
| 画面の見た目 | `src/styles/`（tokens・base・layout・components） | 色・余白・部品。ツールは生の値を書かない |
| 画面の共通部品 | `src/components/` | ヘッダー・読み込み中・サインインゲート・折り畳み節・入力欄と選択肢（`form-field.js`）・PDF のファイル操作欄 |
| PDF のファイル操作 | `src/pdf-file-ops.js` / `src/save-dialogs.js` | 「保存 / 別名で保存 / 未保存の確認」の判断と文言 |
| ファイル選択 | `src/drive-picker.js` | Drive のファイル選択ダイアログ（1 つ / 複数） |

以下に挙げるのは、**この表に入っていないのに 2 か所以上で同じことをしている**ものです。

---

## 2. 寄せたもの — API 側

### 2.1 雛形の設定（Drive の「フォルダ + ファイル名」）〔第 1 段 · 済〕

> **済**: `portal_sdk.Template` に寄せました（下の記述は寄せる前の状況です）。
> ツールに残るのは `Template(...)` の宣言（種類と文言）と、それを呼ぶだけの
> ルート 2 本です。安全証明書の `GET /settings` は `GET /template` へ揃えました。

現況検査レポートと構造計算安全証明書は、どちらも雛形を Drive に置き、
**ファイルの ID ではなく「親フォルダの ID + ファイル名」**で覚えています
（同じフォルダへ同名で置き直せば、それが自動的に最新版になるため）。

ファイル選択ダイアログで選ばれた `fileId` を受け取り、**ゴミ箱・種類・親フォルダを確かめて
共有設定へ保存する**という段取りが、`tools/excel_report_formatter.py` と
`tools/structural_cert_formatter.py` に**ほぼ同じ形で 2 つ**あります
（合わせて 90 行ほど）。違うのは**許す種類（.xlsx / Google ドキュメント）と、
違うものが選ばれたときの文言だけ**です。

未設定のときに 409 を返す `_require_template` も同じものが 2 つあります。

**寄せ先**: `portal_sdk`。種類と文言だけをツールが渡す形にします。

> **1 か所だけ、応答の形がずれています。** 雛形の設定状態を、
> 現況検査レポートは `GET /template` → `{ configured, fileName }`、
> 安全証明書は `GET /settings` → `{ template: { configured, fileName } }` と、
> **同じものを違う名前・違う形で**出しています。寄せるときに `GET /template`
> の側へ揃えるので、安全証明書の画面が 1 か所変わります。

### 2.2 ファイル名の組み立て〔第 2 段 · 済〕

> **済**: `portal_sdk` の `sanitize_file_name` / `ensure_file_name` /
> `build_file_name` と、画面側 `pdf-file-ops.js` の同じ 3 つに寄せました
> （下の記述は寄せる前の状況です）。画面にも 2 つあった「雛形から既定の
> ファイル名を作る」（`suggestedFileName`）も 1 つになっています。
> サーバと画面がずれていないことは `backend/tests/file_name_cases.json`
> を両方のテストが読んで確かめます。

同じ規則が **4 か所**にあります。

| 場所 | 中身 |
| --- | --- |
| `structural_cert.py` の `_UNSAFE_FILE_NAME_CHARS` / `ensure_pdf_extension` | 正規表現も関数の中身も次と 1 文字違わない |
| `panel_shear.py` の `_UNSAFE_FILE_NAME_CHARS` / `ensure_pdf_extension` | 同上 |
| `wall_quantity.py` の `_sanitize` | **落とす文字が少し違う**（制御文字を落とさない） |
| `src/pdf-file-ops.js` の `sanitizeFileName` / `ensurePdfExtension` | 画面側。「バックエンドの整形と同じ規則」と書いてある |

`default_file_name`（雛形からファイル名を組み立て、空なら既定値へ倒す）も、
証明書・計算書・必要壁量の 3 つにそれぞれあります。

**寄せ先**: `portal_sdk`。「使えない文字を落とす」「拡張子を付ける」
「空なら既定値」の 3 つを 1 つにし、ツールが渡すのは雛形と既定値だけにします。
**画面側の規則がサーバと同じであることは、テストで縛ります**（今は
コメントで「同じ規則」と書いてあるだけです）。

### 2.3 画面とサーバの突き合わせ（verify）〔第 3 段 · 済〕

> **済**: 外枠を `portal_sdk.verify_claim` に置きました（下の記述は寄せる前の
> 状況です）。ツールが渡すのは、届いた材料から差の一覧を作る関数だけです。
> 両方にあった `MAX_REPORTED_DIFFERENCES = 20` も、土台の 1 つだけになりました。

必要壁量と面材張り大壁は、どちらも「画面（wasm）が出した値」と
「サーバが同じ wasm で出した値」を保存のたびに突き合わせます。

`wall_quantity.verify` と `panel_shear.verify` は、**外枠が完全に同じ**です。

* 材料が届かない（古い画面）なら `{checked: False, ok: True, differences: []}`
* `coreVersion` の client / server を並べる
* 差分が無く、かつ版が同じときだけ `ok`
* `differences[:20]` と `omittedDifferences`（`MAX_REPORTED_DIFFERENCES = 20`
  という同じ定数が両方にある）

違うのは**差分の作り方だけ**です（必要壁量は「key → 表示文字列」の突き合わせ、
面材張り大壁は壁と面材の 2 系統）。

**寄せ先**: `portal_sdk`。外枠を土台に置き、ツールは差分の一覧だけを渡します。

### 2.4 生成物の引き渡し〔第 4 段 · 済〕

> **済**: ダウンロードの応答を `portal_sdk.download_response`、Drive へ保存した
> ときの応答を `portal_sdk.save_pdf`（保存と応答の組み立てを 1 つにした）、
> `/parse` 系を `portal_sdk.pdf_parse_routes`（ルートごと生やす）に寄せました。
> URL も応答の形も変わっていません（下の記述は寄せる前の状況です）。

| | 今 |
| --- | --- |
| ダウンロード（xlsx） | `tools/excel_report_formatter.py` と `tools/wall_quantity_calculator.py` に、`Content-Disposition: attachment; filename*=UTF-8''{quote(...)}` を組み立てる同じ 4 行 |
| Drive へ保存（PDF） | 証明書・計算書の応答 `{mode, fileId, fileName, webViewLink, …}` の組み立てが 2 か所 |
| PDF の読み戻し | `/parse`（アップロード）と `/parse-drive`（Drive）の 2 本が、証明書・計算書で**ほぼ同一**。違うのは解析関数と、既定のファイル名だけ |

**寄せ先**: `portal_sdk`。`save_pdf` の隣に応答の組み立てを置き、
`/parse` 系はルートごと生やせる形にします。

---

## 3. 寄せたもの — 画面側

### 3.1 入力欄の組み立て〔第 5 段 · 済〕

> **済**: `src/components/form-field.js` に寄せました（下の記述は寄せる前の
> 状況です）。`buildField` / `buildChoiceGroup` / `buildChoiceOption` /
> `buildFieldGroup` / `buildSection` の 5 つで、3 つの `form-dom.js` が
> 作っていた形は 1 つになっています。**別々の中身を持っていた同名の定数
> （`NUMERIC_UNITS` / `DECIMAL_UNITS`）も 1 つの表になりました**——
> 3 つのツールの単位を突き合わせても食い違いは無く、そのまま重ねられました。
>
> ツールに残るのは、その画面にしか無い印だけです（証明書は
> 「その選択肢を選んだときだけ入力できる」の対応、必要壁量は連動プルダウンの
> 役、面材張り大壁は `data-panel-field` と面材ごとに分けた id）。

`form-dom.js` が 3 つあり（証明書 402 行・必要壁量 350 行・面材張り大壁 886 行）、
**骨格が同じ**です。

* ラベル + `<div class="field-row">` + 入力 + 単位 + 注意書き
* 単位から入力モードを決める（`NUMERIC_UNITS` / `DECIMAL_UNITS` という
  **同じ名前の定数が別々の中身で**それぞれにある）
* 必須の印、入力できない状態の切り替え、節を開いて示す

違うのは型の扱いです（証明書は末尾の 0 を保つため `type=text` のまま、
必要壁量は `type=number` と `step` / `min` を使う）。これは**部品の引数**に
なる違いで、部品そのものを分ける理由にはなりません。

**寄せ先**: `src/components/`。**「節・入力欄・選択肢」までを部品にし、
ツール固有の振る舞いはツールの `main.js` に残します**（部屋の見出しの追従・
和暦の組み立て・釘配列図・出力結果の表など）。

### 3.2 デザインシステムに漏れているツール固有の名前〔第 5 段 · 済〕

> **済**: 汎用の名前に置き換えました（下の記述は直す前の状況です）。
> 数えてみると `.wq-field` / `.cert-field` だけではなく、`.wq-block` /
> `.wq-toggle` / `.wq-table` / `.wq-result-section` / `.cert-section` /
> `.cert-choices` / `.room` / `.wall-panel` / `.wall-panels` / `.pattern-bar` /
> `.panel-size` / `.panel-group` / `.result-heading` / `#removeWallBtn` /
> `#addWallPanelBtn` / `.add-room` と、`styles/` の 3 枚に広がっていました。
>
> | 直したもの | 直した先 |
> | --- | --- |
> | `.cert-field` / `.wq-field` | `.field` |
> | `.cert-choices` / `.wq-toggle` | `.choices` / `.choice-option` |
> | `.wq-block` / `.panel-group`（中身が 1 文字違わなかった） | `.field-group` |
> | `.cert-section` | 節そのもの（`portal-section`）。中身を桝目にする節だけ `.form-section` |
> | `.room` / `.wall-panel` / `.pattern-bar`（カードの下地） | `portal-section` と `.card` |
> | `#removeWallBtn` / `[data-remove-wall-panel]` / `.room .remove` | `button.danger` |
> | `#addWallPanelBtn` / `.add-room` | `button.add` |
> | `.wq-result-section` / `.panel-size` / `.result-heading` ほか（桝目の中で 1 行を使い切るものの数え上げ） | 数え上げをやめ、「桝目に入るのは `.field` だけ」と裏返した |
> | `.pattern-bar`（印刷では出さない） | ツールの `tool.css` へ |
>
> 最後の 2 つが効いています。**「並べるものを数え上げる」書き方をやめた**ので、
> ツールが節に新しいものを置くたびに土台へ名前を足す必要が無くなりました
> （名前が漏れていた原因そのものです）。
>
> 目で見ても分からない決めごとなので、**`tests/design-system-vocabulary.test.js`
> で数えるようにしました**——`src/styles/` の選択子に出てくる名前のうち、
> 使っているのが 1 つのツールだけのものがあれば落ちます。直す前の状態に当てると
> 11 個を挙げます。

`src/styles/components.css` に **`.wq-field` と `.cert-field`**（＝必要壁量と
証明書のクラス名）が 14 行ほど出てきます。「デザインシステムにツールの名前は
出てこない」という決めごとが、ここだけ破れています。

**寄せ先**: 3.1 と同じ 1 つの仕事の裏表です。入力欄を部品にすれば、
クラス名は 1 つの汎用の名前になります。

---

## 4. まとめないもの（理由つき）

無理に 1 つにすると壊れるものを、先に書いておきます。

### 4.1 xlsx への書き込み — 2 通りのままにする

| | 現況検査レポート | 必要壁量 |
| --- | --- | --- |
| 使うもの | openpyxl（ブックを読み直して書き出す） | `xlsx_fill.py`（zip の中の触る場所だけ書き換える） |
| 失うもの | チェックボックス・図・VML・印刷設定は復元されない | 何も失わない |
| 保護シート | ロックされたセルへは**黙って書かない** | 確認しない |

一見すると `xlsx_fill` へ一本化できそうですが、**できません**。
保護シートの確認は事故ではなく、**意図された仕組み**です——
`mapping.json` の覚え書きに「入力例ブロック（グレーアウトされた最初の部屋）の
セルはロックされたまま維持し、実際の記入ブロックのセルだけ `locked=False` に
設定することで書き込み可否を制御できる」と書いてあり、雛形の作り手が
ロックによって「ここは書くな」を指示しています。しかもこれは
`test_reports.py` の **4 本のテスト**が明示的に守っています。

**選ぶのは雛形の性質です**——「配布物そのものを返す（何ひとつ失えない）」なら
`xlsx_fill`、「書ける場所が雛形側で指示されている」なら openpyxl。

### 4.2 その他

* **NFKC 正規化が 2 か所**（`excel_report._to_cell_value` と
  `pdf_tools.normalize_char`）にありますが、**用途が違います**——前者は
  「Excel に数値として認識させる」ため、後者は「PDF の文字を突き合わせる」ため。
  同じ関数名で括ると、片方の都合がもう片方を壊します
* **配布物の番人**（`wall_quantity_mapping.json` の `guard`）… 配布物が改訂
  されたら気付くための検査で、ツール固有の資産です
* **面材張り大壁は雛形を持ちません**（PDF をゼロから組み立てる）。
  2.1 の話は最初から関係しません
* **画面固有の振る舞い**… 和暦の組み立て・部屋の見出しの追従・釘配列図の縮尺・
  出力結果の表。これらは 3.1 の部品には入れません
