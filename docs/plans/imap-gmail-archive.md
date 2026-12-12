# IMAP メール取り込みツールの設計（未実装）

IMAP のメールボックス（iCloud メールなど）の**送信済みとアーカイブ**のメールを、
サインインした社員本人の **Gmail** へ移します。目的は 2 つです。

* IMAP 側（iCloud など）の容量を空ける
* 過去のメールを Gmail に集め、Gemini の検索で参照できるようにする

受信トレイとゴミ箱は扱いません。受信メールをリアルタイムに移すには IMAP IDLE（常駐の
マシンが要る）か転送（MX での転送はヘッダーの偽装と見なされて届かないことが多い）が要るため、
受信トレイの整理は IMAP 側で行い、**整理が済んで動かないメール（送信済み・アーカイブ）だけ**を
月に 1 度取り込みます。

ツールの id は `imap-gmail-archive`、名前は「メールの取り込み」（仮）。社内専用です
（Gmail へは代理アクセスで書くため、外部ユーザーには使えない）。

## 全体の流れ

```
画面（利用者ごとの設定）
  │ IMAP のサーバー・ユーザー名・アプリ用パスワード・取り込むフォルダ
  ▼
portal-api（Cloud Run サービス）
  │ 1. IMAP にログインできるか確かめ、フォルダの一覧を返す
  │ 2. パスワードを Cloud KMS で暗号化して Firestore へ（平文は残さない。以後は復号できない）
  ▼
Firestore  mail_archive/<email>（設定・暗号文・進み具合）と、取り込んだメールの台帳

Cloud Scheduler（毎日 1 回）
  ▼
mail-archive（Cloud Run ジョブ。portal-api と同じイメージ・別のサービスアカウント）
  │ コピー: 予定日の来た利用者について、1 か月より古く台帳に無いメールを Gmail へ insert
  │ 削除  : 削除を承認されたものについて、Gmail にあると確かめたメールだけを IMAP から消す
  ▼
IMAP サーバー  ／  Gmail（本人になりかわって、domain-wide delegation）
```

**コピーと削除は別の段階**です。1 回の処理で移すと、途中の失敗でメールを失いうるためです。
コピーは IMAP 側に手を付けず（既読の印も変えない）、削除はコピーの結果を利用者が確かめてから行います。

## 利用者ごとの設定（画面）

| 項目 | 内容 |
| --- | --- |
| IMAP サーバー | ホスト名とポート（993・TLS のみ）。「iCloud」を選ぶと `imap.mail.me.com:993` が入る |
| ユーザー名 | iCloud なら `@icloud.com` のアドレス |
| パスワード | **アプリ用パスワード**（iCloud は Apple アカウントの「App 用パスワード」）。保存後は画面に出さず「設定済み」とだけ表示。変えるときは入れ直す |
| 取り込むフォルダ | IMAP のフォルダごとに、Gmail での扱いを「送信済み」か「すべてのメール（アーカイブ）」から選ぶ。`SPECIAL-USE`（`\Sent`・`\Archive`）を名乗るフォルダを初期値にする（iCloud は「Sent Messages」「Archive」） |
| 何日より古いもの | 既定 30 日 |
| 削除のしかた | 「ゴミ箱へ移す」（既定。iCloud は 30 日で消える）／「すぐに消す」 |
| 削除の承認 | 「手動」（既定。コピーの結果を見てボタンで承認）／「コピーから 7 日後に自動」 |

保存するとき、portal-api が入力の内容で IMAP にログインしてフォルダの一覧を取り、
ログインできなければ保存しません。画面には、前回のコピー・削除の日時と件数（成功・飛ばした・失敗）と、
失敗したメールの件名・日付・理由を出します。設定を消すと、暗号文も一緒に消えます（台帳は残す。下記）。

取り込み先の Gmail は、**サインインした本人のアカウントだけ**です（選べない）。

## コピー（月 1 回）

ジョブは毎日動き、前回のコピーから 1 か月たった利用者だけを処理します（初回は設定の保存の翌日）。

1. 設定したフォルダごとに `SELECT`（読み取り専用の `EXAMINE`）し、`UIDVALIDITY` を控える
2. `UID SEARCH BEFORE <今日 − 30 日>` で古いメールの UID を取る
3. 台帳（下記）に（フォルダ, `UIDVALIDITY`, UID）が無いものだけを、`BODY.PEEK[]` で取る
   （`PEEK` なので既読の印は変わらない）
4. Gmail の `users.messages.insert` に元のメール（RFC 822）をそのまま渡す
   * `internalDateSource=dateHeader`（Gmail での日付をメールの `Date` にする）
   * ラベル: 送信済みのフォルダは `SENT`、アーカイブは付けない（受信トレイに入らず「すべてのメール」だけに入る）。
     IMAP で未読（`\Seen` が無い）なら `UNREAD`、`\Flagged` なら `STARRED`
   * 5 MB を超えるものは resumable upload
5. insert が成功したら、台帳に Gmail のメッセージ ID を書く

`messages.insert` は Gmail の迷惑メールの判定や転送の規則を通らず、そのままメールボックスに入ります
（SMTP で送り直すのと違い、ヘッダーも書き換わらない）。

失敗したメールは台帳に失敗として残し、次回また試します。1 回のジョブで処理する量に上限を設け、
残りは次の日のジョブが続きを行います（初回は年単位のメールがあるため。Gmail API の利用者ごとの
上限は insert で毎秒 10 通程度）。

### 「まだ Gmail に無いもの」の判定

**ポータルが自分で取り込んだかどうか**を、Firestore の台帳で判定します。

```
mail_archive/<email>/messages/<フォルダ名のハッシュ>_<UIDVALIDITY>_<UID>
  { mailbox, uidvalidity, uid, message_id, size, internal_date,
    gmail_id, copied_at, state: "copied" | "failed" | "deleted", error }
```

Gmail を `rfc822msgid:` で検索すれば、ポータルを通らずに Gmail へ入ったメールも見つけられますが、
検索には `gmail.readonly`（**全社員の全メールの本文を読める**スコープ）が要ります。台帳で判定すれば
`gmail.metadata`（本文は読めない）で足りるので、こちらを採ります。代わりに次の 2 つは受け入れます。

* ポータルを通さずに同じメールが Gmail にあれば、重複する（Gmail からも送っていた、など）
* insert の成功と台帳の書き込みの間でジョブが落ちると、次回もう一度 insert して重複する（まれ）

重複はメールが増えるだけで失われはしないので、検索のスコープを持たないほうを選びます。

## 削除

削除は、コピーとは別に承認されたものだけを行います（設定の「削除の承認」）。
承認は「その時点で台帳に `copied` とあるもの」に対して行い、承認の後にコピーしたものは含みません。

1 通ごとに、次を**すべて**確かめてから消します。どれかが合わなければ消さずに飛ばし、画面で知らせます。

1. Gmail: 台帳の Gmail のメッセージ ID を `messages.get(format=minimal)` で引いて、あること、
   `TRASH` と `SPAM` のラベルが無いこと（利用者が Gmail で消したものは IMAP からも消さない）
2. IMAP: フォルダの `UIDVALIDITY` が台帳と同じで、その UID のメールの `Message-ID`・大きさ・
   `INTERNALDATE` が台帳と同じこと（UID が別のメールを指していないか）

消し方は設定に従います。

* ゴミ箱へ移す: ゴミ箱のフォルダ（`\Trash`）へ `UID COPY` してから、元のフォルダで消す
* すぐに消す: 元のフォルダで消す

「元のフォルダで消す」は `UID STORE +FLAGS (\Deleted)` と、サーバーが `UIDPLUS` を名乗れば
`UID EXPUNGE <UID>`（消すのはそのメールだけ）です。名乗らないサーバーでは、`EXPUNGE` が
**フォルダの中の `\Deleted` の印の付いたほかのメールも消す**ので、印の付いたメールがほかに無いときだけ
`EXPUNGE` し、あれば消さずに知らせます。iCloud は `MOVE` を名乗らないことが知られているので、
`UIDPLUS` を名乗るかは実装の前に確かめます。

消したら台帳を `deleted` にします。台帳は設定を消しても残します（同じ IMAP をもう一度設定したとき、
取り込み済みのものを重複させないため）。

## IMAP のパスワードの保存

IMAP のパスワードは**ジョブが毎月使うので、預かるしかありません**。次のように守ります。

### 預かるもの

**アプリ用パスワード**に限ります（画面でそう案内する）。Apple アカウントの本当のパスワードと違い、
Apple アカウントの設定の変更には使えず、利用者が `account.apple.com` でいつでも取り消せます。
取り消せばポータルからは何もできなくなります（ジョブは失敗を記録し、画面に「パスワードを入れ直してください」と出す）。

### 暗号化（Cloud KMS）

```
画面 ──HTTPS──▶ portal-api ── KMS Encrypt（暗号化だけできる） ──▶ Firestore に暗号文
                                                                    │
                    mail-archive ジョブ ◀── KMS Decrypt（復号だけできる）──┘
```

* パスワードは Cloud KMS の対称鍵（`mail-archive/imap-password`）で暗号化し、**暗号文だけを Firestore** に置く。
  パスワードは短い（KMS が直接暗号化できる 64 KiB に収まる）ので、データ鍵を挟む封筒暗号化は要らない
* 暗号化には**追加認証データ（AAD）にチャンネルとメールアドレス**を入れる。Firestore を書き換えられる人が
  ほかの人の暗号文を自分の設定へ写しても、復号できない
* **portal-api のサービスアカウントには暗号化（`roles/cloudkms.cryptoKeyEncrypter`）だけ**を、その鍵に限って付ける。
  インターネットに面した portal-api は、保存した後のパスワードを復号できない。画面にも返さない
* **ジョブのサービスアカウントには復号（`roles/cloudkms.cryptoKeyDecrypter`）だけ**を、その鍵に限って付ける
* 鍵は自動ローテーション（例 90 日）。古い版で暗号化したものも復号できる
* 平文はログ・例外の文言・Firestore のどこにも書かない（テストで確かめる）

Secret Manager に利用者ごとのシークレットを作る方法も同じ「書けるが読めない」分け方ができますが、
portal-api にシークレットを作る権限（プロジェクトの単位。IAM の条件で名前の接頭辞に絞る）が要り、
利用者の数だけシークレットが増えます。KMS なら権限は鍵 1 本に付けるだけで、暗号文は設定と同じ
Firestore のドキュメントに置けるので、こちらを採ります（鍵 1 本で月 0.06 ドル程度）。

### 残るリスク

* **プロジェクトの管理者**（Firestore を読め、復号の権限を自分に付けられる人）は、パスワードを取り出せる。
  これは KMS でも Secret Manager でも同じ。鍵の使用は Cloud Audit Logs のデータアクセスログに残せる
* ジョブのサービスアカウントが乗っ取られると、全利用者のパスワードを復号でき、Gmail（下記）にも書ける。
  鍵ファイルは作らず、ジョブとして動くときだけ使う（Workload Identity・ADC）

## サービスアカウントと権限

ジョブは **portal-api と別のサービスアカウント**（`mail-archive`）で動かします。

| | portal-api（サービス） | mail-archive（ジョブ） |
| --- | --- | --- |
| Firestore | 読み書き（既存） | 読み書き |
| KMS の鍵 `imap-password` | **暗号化だけ** | **復号だけ** |
| Domain-wide delegation | Drive・Docs（既存）。**Gmail は足さない** | **`gmail.insert` と `gmail.metadata` だけ**。Drive は無し |
| 自分自身の署名（代理トークン用） | 既存 | 付ける |

* Gmail のスコープは、ジョブのサービスアカウントのクライアント ID にだけ登録します（管理コンソールの
  ドメイン全体の委任）。portal-api のクライアント ID には足さないので、インターネットに面した側は
  Gmail に触れません
* **domain-wide delegation はドメインの全員に効きます**（設定をした人だけに絞れない）。ジョブは設定のある
  利用者だけを処理しますが、権限としては全社員の Gmail にメールを足し、件名などのヘッダーを読めます
  （本文は読めない）。`gmail.insert` で足せるだけで、消すことや送ることはできません
* portal-api のサービスアカウントが、ジョブのサービスアカウントになりすませない（`serviceAccountUser`
  や `serviceAccountTokenCreator` を付けない）ことを、セットアップの手順で確かめます

## デプロイ

* ジョブのコードは `backend/` に置き、portal-api と同じイメージを `python -m app.mail_archive.job` で動かす
  （IMAP は Python 標準の `imaplib`、Gmail は既存の代理アクセスの仕組み `google_drive.py` を Gmail のスコープでも使えるように寄せる）
* `deploy.yml` が本番のデプロイのたびに `gcloud run jobs deploy mail-archive` で同じイメージを載せる
  （タスクの時間の上限は長めにとり、1 回の量の上限で区切る）
* Cloud Scheduler（毎日 1 回、深夜）からジョブを起動する。Scheduler の設定は初回だけ手で行う
* PR プレビューにはジョブを作らない（プレビューでは設定の保存と接続の確認までを試せる）

## 作るもの

| 場所 | 中身 |
| --- | --- |
| `backend/app/tools/imap_gmail_archive.py` | 設定の読み書き・接続の確認・削除の承認の API |
| `backend/app/mail_archive/` | IMAP の読み書き、Gmail への insert と確認、台帳、KMS、ジョブの入口 |
| `frontend/src/imap-gmail-archive/` | 設定の画面と、前回の結果の表示 |
| `docs/tools/imap-gmail-archive.md`・`docs/setup.md` | リリース時にこの文書から移す（KMS の鍵・ジョブの SA・委任のスコープ・Scheduler の手順） |

テストでは IMAP サーバーと Gmail・KMS を偽物に差し替え、特に**削除の条件**（Gmail に無い・ゴミ箱にある・
`UIDVALIDITY` が変わった・`Message-ID` が違う・`UIDPLUS` が無くほかに `\Deleted` がある、のどれでも消さない）を
1 つずつ確かめます。
