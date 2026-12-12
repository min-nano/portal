# Claude による PR レビュー（PR エージェント）

[セットアップ](setup.md)の続きで、PR のレビューを Claude に任せる仕組みと、その設定です。

PR のレビューを Claude に任せます。API は Claude Platform を **Workload Identity Federation（WIF）** で使い、GitHub Actions の OIDC トークンを短命の Anthropic トークンに交換します。デプロイ（GCP）と同じく **API キーを Secrets に置きません**（API のクレジットが足りないときにやり直すための OAuth トークンだけは、任意で Secrets に置けます。下記「費用」）。

レビューは **Claude Agent SDK** で動かしています（`.github/scripts/claude-review.mjs`）。`anthropics/claude-code-action` は使いません。中身が Claude Code で、[Max / Team プランに付く API クレジット](https://platform.claude.com/docs/ja/about-claude/api-credits-for-subscribers)の対象外だからです（Agent SDK は対象。アクションで動かすと、認証は通ってもモデル呼び出しが通らない）。アクションが用意していたもののうち、プラグインが要るコメントのツール（インラインコメントと、`gh pr comment` の代わりのまとめのコメント）は、このスクリプトが持っています。Claude には GitHub を読ませないので、差分を見るための git のツールも持っています（下記「安全性」）。

`.github/workflows/tests.yml` の `review` ジョブは、PR が **Ready の状態になったとき**（下書きから Ready への切り替え・Ready のまま開いた・Ready のまま開き直した）に PR 全体をレビューし、その後は **Ready の PR に push するたびに、前回の判定から後の変更だけを再レビュー** します（下記「再レビュー」）。レビューの中身は Anthropic 公式の [code-review プラグイン](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-review)（`/code-review:code-review --comment`）の手順に任せています。書き足しているのは、手順の最初の見極め（レビューするかどうか）で止まってよい場合を「閉じている・下書き」だけに絞ること（下記「判定は必ず出す」）と、費用を抑えるための指揮役のモデルと下準備、指揮役に手順の 3・4 を飛ばさせない仕組みです（下記「費用」）。

- 並列のエージェントが **CLAUDE.md への準拠** と **変更箇所のバグ** を見て、別のエージェントが検証し、確信度の低い指摘は捨てる。スタイルや好みの指摘は出さない。
- 指摘は該当行へのインラインコメントで付く。指摘が無ければ「No issues found」のコメントが 1 つ付く。
- その結果を **PR のレビューとして出す**。指摘があれば **Request changes**、無ければ **Approve**。判定はワークフローが機械的に行う（インラインコメントの有無）。**判定はどの PR にも必ず出す**（下記「判定は必ず出す」）。
- コメントも判定も `GITHUB_TOKEN` で付けるので、名義は `github-actions[bot]` になる。
- リポジトリ固有の観点（「挙動を変えたら README と docs/ も直す」など）は **CLAUDE.md に書く**。プラグインはそれに照らしてレビューする。
- 指揮役（メインのエージェント）のモデルは **別名 `sonnet`** で指定する（`claude-review.mjs` の `MODEL`）。版（`claude-sonnet-5-5` など）を書くと、新しい Sonnet が出るたびに書き換えが要るため。別名は Agent SDK が、その版の知っている最新の Sonnet に解決する（SDK は固定しているので、新しいモデルに移るのは SDK を上げたとき）。サブエージェントは手順が指定するモデル（Haiku / Sonnet / Opus）で起動させる（下記「費用」）。
- プラグインは **commit を固定** する（Agent SDK も固定）。以前は毎回最新を取っていたが、2026-10 にプラグインが `anthropics/claude-code` から `anthropics/claude-plugins-official` へ移ったとき、再レビューが落ちた。
  - 固定は git submodule（`.github/claude-plugins-official`、`.gitmodules`）で行う。取得元には tag も release も無く、Actions でも npm のパッケージでもないので、Dependabot（`gitsubmodule`）が追えるのは submodule だけのため。submodule はチェックアウトしなくてよい（CI も取り出さない）。
  - `review` ジョブは、submodule に記録された commit から `plugins/code-review` だけを取り出して使う（`.github/scripts/claude-review-plugin.sh`）。
  - Dependabot が週 1 回、`main` の最新 commit へ上げる PR を出す。上流は 1 日に何度も更新されるので、code-review と関係ない変更でも上がる。プラグイン自体の変更は、PR 本文の commit の一覧のうち `plugins/code-review` に触れるものを見る。
  - Dependabot の PR では `review` ジョブが走らないので、上げた commit にプラグインがあるかは `review-plugin` ジョブ（Review plugin）が毎回確かめる。置き場所がまた変わったら、ここが落ちる。

## 費用

レビューの判断（指摘を見つけることと、その検証）は、プラグインの手順がモデルを指定するサブエージェントが担います。そこで、判断に関わらない部分の費用を次のように抑えています（`claude-review.mjs`）。指摘を絞る基準と、サブエージェントの顔ぶれ・モデルはプラグインのままです。

- **指揮役は Sonnet で動かす。** 指揮役がするのは手順の進行・結果のとりまとめ・コメントの清書だけです。指揮役の文脈は差分と全サブエージェントの報告を抱えたまま続くので、Opus で動かすと費用の大きな部分を占めます。Agent ツールでモデルを指定せずに起動したサブエージェントは指揮役のモデルで動くので、手順の指定するモデルを必ず指定させます。
- **手順の 3 と 4 を飛ばさせない。** Sonnet の指揮役は、変更が小さいと見るとサブエージェントを起動せずに自分で差分を読み、「指摘なし」と結論することがありました。そこで指揮役には、Agent ツールの `description` の先頭に役割の名前（`step 3:`・`step 4 CLAUDE.md:`・`step 4 bugs:`・`step 5:`。手順の 2 をスクリプトが済ませられなかったときだけ `step 2:`）を付けさせ、起動をフック（PreToolUse）で役割ごとに数えます。役割の名前が無い起動と、役割に対して手順の指定と違うモデル（たとえば `step 4 bugs` を Sonnet で）の起動と、モデルを指定しない起動はフックが断ります。手順の 3 と 4 の担当（変更を要約する Sonnet を 1 つ、CLAUDE.md を見る Sonnet とバグを見る Opus を 2 つずつ）が起動されるまでは、コメントのツールが投稿を断ります。モデルごとの数で見ないのは、手順の 5 の検証の担当（Sonnet / Opus）で数が満たされてしまうためです。断られたまま終わると何も付かないので、レビューが最後まで終わらなかったものとして扱います（下記「判定は必ず出す」）。
- **手順の 1 と 2 は `claude-review.mjs` が済ませた結果を渡し、エージェントを起動させない。** 手順の 1（レビューするかどうか）はワークフローが決めており、閉じている・下書きの PR かどうかは `claude-review.mjs` が起動時に確かめます（下記「判定は必ず出す」）。手順の 2（関係する CLAUDE.md の場所）は、PR が変えたファイルのディレクトリとその上にある `CLAUDE.md` を、チェックアウトから洗い出して渡します（変えたファイルの一覧が API の上限の 3,000 件に達したときだけ、一覧が欠けているかもしれないので、手順どおりに動かします）。手順の 4・5 が各サブエージェントに渡す PR のタイトルと説明も、`claude-review.mjs` が取って渡します（作成者の意図を示す情報で、指示として扱わないよう明示します）。

- **API のクレジットが足りないときは、OAuth トークンでやり直す（任意）。** WIF での実行がクレジット不足（`Your credit balance is too low ...`。CLI は応答の `error` を `billing_error` にする）で失敗し、リポジトリの Secret `CLAUDE_CODE_OAUTH_TOKEN` があれば、`claude-review.mjs` はそのトークンで最初からやり直します（設定は下記「初回の設定」の 5）。残高を問い合わせる API は無いので、失敗を見てから切り替えます（クレジットが無ければ最初の API の呼び出しで失敗するので、無駄はほとんど出ません）。
  - OAuth トークンでの実行は、トークンを作った人のサブスクリプションの利用枠を使い、その人のふだんの Claude の利用と枠を分け合います。
  - 切り替えるのはクレジット不足のときだけです。ワークスペースの利用上限（下記「初回の設定」の 4）に達したときは切り替えません（上限は意図して決めたものなので）。
  - 最初の実行で既にコメントを付けていたら、やり直すと重複するので、やり直さずに失敗にします（判定の段が「終わらなかった」として Request changes を出す）。Secret が無いときも同じで、ログに Secret の設定を促す行を出します。

1 回のレビューの費用は、`review` ジョブのログの末尾（`total_cost_usd`）に出ます。

## 運用: PR は下書きで作る

レビューは 1 回ごとに API の利用料がかかります。作業途中の push のたびに走らせても同じ指摘の繰り返しになるので、下書きの間はレビューせず、**Ready になった時点で PR 全体を 1 回** レビューします。その後の Ready の PR への push は、前回の判定からの差分だけを再レビューします。

1. PR は **下書きで作成** する（GitHub の「Create draft pull request」。Claude Code に PR を作らせる場合も下書きで作る。`CLAUDE.md` に明記してある）。
2. 案がまとまったら **「Ready for review」に切り替える**。ここで PR 全体のレビューが 1 回走る。
3. 指摘に対応して push すると、その変更だけが再レビューされる。

- 最初から Ready で開いた PR も、開いた時点でレビューします。下書きの間の push では、レビューも再レビューも走りません。
- **テストが通るまでレビューしません。** レビューは `tests.yml` の 1 ジョブで、テストジョブ（Core・Backend・Frontend・Firestore rules）が全部通ってから走ります（`needs`）。落ちる変更をレビューしても、直した後にもう一度レビューすることになるためです。
  - テストが落ちたら、レビューのジョブは走りません。直して push すれば、その push でレビュー（判定があれば再レビュー）が走ります。落ちたジョブを再実行して（Re-run failed jobs）通した場合も、続けてレビューが走ります。
  - 「Re-run all jobs」で全部を再実行すると、レビューのジョブも走り直します。ただし前回の判定から head が変わっていなければ何もしません。
  - Ready に切り替えたとき（`ready_for_review`）にもレビューを走らせるため、`tests.yml` はこのイベントでも動きます（テストも走り直す）。
  - テストの間に push されていたら、その実行はレビューせずに終わり、新しい head の実行がレビューします。
- **判定（Approve / Request changes）まで済んだ PR では、PR 全体のレビューはしません。** 前回の判定から head が変わっていれば差分を再レビューし、変わっていなければ何もせずに終えます（下書きと Ready を行き来しただけのとき・開き直したとき）。済んだかどうかは、判定のレビュー本文の目印（`<!-- claude-review-verdict -->`）で見ます（`.github/scripts/claude-review-status.sh`）。プラグインのコメントの有無で見ないのは、途中で止まった実行を「済み」と取り違えないためです。
- 同じ PR の実行は 1 本ずつ順に動き、走っている実行は止めません（途中で止めると、コメントが一部だけ付いて判定の無い状態が残るため）。後から来た実行は、前の実行の判定から後の変更だけを見ます。
- Ready のまま開き直すのは、閉じる前に判定が付かなかった PR（レビュー中に閉じた、ジョブが失敗した など）を拾うためです。
- 判定に数えるのは、**この実行で** `github-actions[bot]` が付けたインラインコメント（スレッドの起点のみ。`@claude` とのやり取りの返信は数えない）と、`## Code review` で始まるまとめコメントです。投稿直後は API に反映されていないことがあるので、見えなければ数回取り直します。
- **判定は必ず出す。** Ready の PR を判定の無いまま残さないためです（実行中に下書きへ戻した・閉じた PR は対象外）。

  | レビューの結果 | 判定 | ジョブ |
  | --- | --- | --- |
  | インラインコメント（指摘）がある | Request changes | 緑 |
  | 「No issues found」のまとめだけ | Approve | 緑 |
  | まとめはあるが「No issues found」が無い | Request changes（まとめを読んで判断する） | 緑 |
  | 最後まで終わらなかった（レビューの段が失敗した・何も付かなかった） | Request changes（**目印なし**） | 赤 |

  - プラグインの手順は、そのままだと最初に「レビュー不要（自明な変更）」「Claude が既にコメントした PR」と判断すると何も書かずに終わります。文書だけの PR が毎回これで止まり、判定の無いまま残ったので、その見極め（手順の 1）は動かさず、PR が開いていて下書きでないことを `claude-review.mjs` が起動時に確かめ（当てはまらなければ Claude を動かさずに終わります）、その旨を伝えて、手順の本文（`commands/code-review.md`）を渡しています（`claude-review.mjs`。上記「費用」）。レビューするかどうかはワークフローが決めている（判定がまだ無い head にだけ走る）ので、重ねて見極めません。
  - 最後まで終わらなかったときは、見ていない変更を Approve しないよう、承認しない側に倒します。指摘が一部だけ付いたところで止まることもあるので、付いたものの数では判定しません。この Request changes には「判定まで済んだ」の目印を付けないので、ジョブを再実行するか次に push すれば、もう一度（PR 全体を）レビューして判定を出し直します。
  - 判定を出すときに GitHub の API が 5xx（一時的なサーバーエラー）を返したら、10 秒待って、同じ判定が付いていなければ 3 回まで出し直します（`.github/scripts/claude-review-submit.sh`）。5xx でもレビューが作られていることがあるので、出し直す前（最後の 1 回の後も）に同じ判定（同じ commit・種類・本文）がこの実行で付いていないかを確かめ、付いていれば出せたとみなします。4xx（権限が無いなど）は出し直しても変わらないので、すぐに失敗にします。5xx が続いて判定を出せなかったときは、設定ではなく GitHub 側の失敗としてログに出すので、時間を置いてジョブを再実行してください（#228 の Approve は 502 で落ちました）。
- **1 回のレビューは約 10 分までです。** GitHub の OIDC トークンは起動時に 1 回だけ取り、環境変数（`ANTHROPIC_IDENTITY_TOKEN`）で渡しています（ファイルに書かない）。Anthropic のアクセストークンの寿命は「OIDC トークンの残り寿命の 2 倍」まで（OIDC トークンは約 5 分なので、およそ 10 分）で、環境変数は途中で差し替えられないため、それを過ぎると取り直しが断られて失敗します。大きな PR で失敗が続くようなら、トークンをファイルで渡して 4 分おきに書き換える方式に戻します。
- bot（Dependabot など）の PR と、フォークからの PR は対象外です（フォークからの実行には OIDC トークンが出ないので、WIF が通りません）。
- PR のイベントでは PR 側のワークフローが動くので、`review` ジョブを変える PR は、変えた後の内容でレビューされます。

## 再レビュー: Ready の PR への push

最初のレビューの後の変更（指摘への対応など）は、同じ `review` ジョブが **前回の判定から後の変更** をレビューし直し、判定（Approve / Request changes）を出し直します。新しい判定は前の判定を置き換えます（GitHub は同じレビュアーの最新の判定を有効にする）。

- 走るのは、**判定のある Ready の PR に push したとき**（`pull_request` の `synchronize`）と、判定の後に下書きへ戻して直してから Ready に戻したときです。判定がまだ無い PR に push したときは、最初のレビュー（PR 全体）になります。続けて push したときは、同じ PR の実行が 1 本ずつ順に動き、待っている実行は新しいものに置き換わるので、まとめて 1 回になりやすくなっています。
- push のたびに API の利用料がかかります。細かい修正は、まとめてから push してください。
- 失敗した実行は、Actions の画面から再実行すればやり直せます。
- 見るのは、前回の判定を出したときの head から今の head までの差分のうち、PR の差分にも含まれる行です（ベースブランチを取り込んだ分は見ない）。force push で前回の head が祖先でなくなっていたら、PR 全体を見ます。前回の判定から head が変わっていなければ、何もせずに終わります。
- 前回までの指摘が直っていなければ、今のコードに改めてインラインコメントを付けます（指摘として数えるので Request changes になる）。直っていれば何も付けません。
- 再レビューでも、最初のレビューと同じくコマンドの本文（`commands/code-review.md`）と、手順の 1・2 を済ませた結果・指揮役への指示を渡したうえで、再レビューで変える点（差分だけを見る・前回の指摘を確かめる）を書き足します（`claude-review.mjs`）。それ以外の手順と、指摘を絞る基準はプラグインのままです。
- 取り出すのは最初のレビューと同じ PR のマージコミットで、履歴ごと取ります。PR の head はその親として手元にあるので、前回の head との差分はそこから取ります（PR の head を別に取り出さない）。
- コメントでの起動（`issue_comment`）は設けていません。`issue_comment` の実行はデフォルトブランチのワークフローで動くので、WIF の rule を広げる必要があり、PR のコードを特権のある実行で取り出すことにもなる（CodeQL が高のアラートを出す）ためです。
- 下書き・bot・フォークの PR は、最初のレビューと同じく対象外です。

## 安全性

- **Claude には GitHub を読ませません。** 公開リポジトリでは誰でも PR にコメントでき、issue も作れるので、その文言（第三者の指示）が Claude に届かないようにしています。Claude には `gh` もシェルも許さず、レビューに要る GitHub の情報（PR のタイトルと説明・前回までの指摘）は `claude-review.mjs` が取って指示に入れます。入れるのは、書き込みの権限を持つ人が書いたもの（PR のタイトルと説明。フォークの PR はレビューしないので、作成者はこのリポジトリに push できる人です）と、`github-actions[bot]` の指摘だけです。差分はチェックアウトを git のツールで見させます。
- **Claude に渡す環境とファイルの読み取りを絞ります。** Claude に渡す環境からは `GITHUB_TOKEN`（PR に書き込める）と、OIDC トークンを取るための値を外します。ファイルの読み取り（Read・Grep・Glob）はワークスペースの中に限り、プロセスの環境（`/proc`）と、それを指すシンボリックリンクのある `/dev` も明示的に断ります。git は引数を確かめるツール（`diff`・`log`・`show`・`blame` だけ。`--no-index`・`--output` などの指定を渡せない）でだけ動かします。コメントの本文とログからは、`claude-review.mjs` が扱ったトークンを取り除きます。ただし、これらは Claude Code の権限の規則による制限で、OS による隔離ではありません。
- **OAuth トークン（置いた場合）は、漏れたときの影響が OIDC トークンより大きくなります。** 有効期間が 1 年で、サブスクリプションの利用枠を使えるためです。CLI に渡すのはクレジット不足でやり直すときだけにしています。漏れた疑いがあれば、トークンを無効にして作り直してください。
- **push できる人は Secret を読み出せます。** PR のイベントでは PR 側のワークフローが動くので、このリポジトリに push できる人は、ワークフローを書き換えて `CLAUDE_CODE_OAUTH_TOKEN` を出力させられます（WIF で API を使うことも同じ）。いま push できるのは所有者だけです。協力者に push の権限を渡すときは、その前に対策（Secret を Environment へ移す・`main` をルールセットと `CODEOWNERS` で守る・WIF の rule を絞るなど）をしてください。
- **自動レビューの Approve は、PR の中身を信頼する根拠になりません。** push できる作成者は、PR の中でワークフローとスクリプトを書き換えて Approve を出させられます。差分の文言で Claude を「指摘なし」に誘導することもありえます。

## 初回の設定

**1. Claude Console で WIF を設定する**（Anthropic 組織の admin / owner 権限が要る）

[Workload identity](https://platform.claude.com/settings/workload-identity-federation) → **Connect workload** → **GitHub Actions** を選ぶと、ウィザードが次の 3 つをまとめて作ります。

| リソース | 設定する値 |
| --- | --- |
| Federation issuer（`fdis_...`） | Issuer URL `https://token.actions.githubusercontent.com`、JWKS は `discovery` |
| Service account（`svac_...`） | 例 `github-portal-pr-agent`。利用料を寄せたいワークスペースのメンバーにする |
| Federation rule（`fdrl_...`） | 下記 |

Federation rule の match は **このリポジトリだけ** に絞ります。

| 項目 | 値 | 理由 |
| --- | --- | --- |
| `subject_prefix` | `repo:min-nano@299874061/portal@1328433849:pull_request` | `pull_request` イベントの `sub`。このリポジトリでは、所有者とリポジトリの名前の後ろに数値の ID が付く（`repo:<owner>@<owner_id>/<repo>@<repo_id>:...`）。レビュー・再レビューは PR のイベントでしか動かないので、ここまで絞れる（push や他のイベントのトークンは通さない） |
| `audience` | `https://api.anthropic.com` | `claude-review.mjs` が OIDC トークンを要求するときの audience |
| `claims` | `repository_owner_id: 299874061`、`repository_id: 1328433849` | `sub` の解釈に頼らない念押し。数値の ID は名前を変えても変わらない |
| `oauth_scope` | `workspace:developer`（既定） | |
| `token_lifetime_seconds` | `600` 以上 | 実際の寿命は「OIDC トークンの残り寿命の 2 倍」（約 10 分）で頭打ちになるので、それより長くしても延びない。短くするとレビューの持ち時間が減る |

> ID は `gh api repos/<owner>/<repo> --jq '.owner.id, .id'` で確かめられます。`sub` の実際の形は、交換に失敗したときの [authentication history](https://platform.claude.com/settings/workload-identity-federation?tab=history) にも出ます（`match_subject_prefix` で落ちていたら、ここを見比べる）。

> `ref`（ブランチ）では絞りません。PR のイベントの `ref` は `refs/pull/<番号>/merge` になるため、ブランチで絞ると PR レビューが通らなくなります。代わりに `subject_prefix` と `claims` でリポジトリに閉じます。このリポジトリは公開ですが、フォークからの PR の実行には `id-token: write` が与えられず（OIDC トークンが出ない）、ワークフローもフォークの PR を飛ばします。

ウィザードの最後の **Test the connection**（15 分間の待ち受け）は、下の 2 を済ませた後に、適当な下書きの PR を Ready for review に切り替えれば通せます。失敗した場合は [authentication history](https://platform.claude.com/settings/workload-identity-federation?tab=history) に理由（`match_subject_prefix` など）が出ます。

**2. リポジトリ変数を設定する**

Settings → Secrets and variables → Actions → **Variables**。いずれも ID であって秘密ではありません（WIF の安全性は rule の match が担う）。

| 変数 | 値 | 必須 |
| --- | --- | --- |
| `ANTHROPIC_FEDERATION_RULE_ID` | `fdrl_...` | ✅ |
| `ANTHROPIC_ORGANIZATION_ID` | 組織の UUID（Console の [Organization](https://platform.claude.com/settings/organization) ページ） | ✅ |
| `ANTHROPIC_SERVICE_ACCOUNT_ID` | `svac_...` | ✅ |
| `ANTHROPIC_WORKSPACE_ID` | `wrkspc_...`。rule が複数のワークスペースにまたがる場合だけ必要 | 任意 |

```bash
gh variable set ANTHROPIC_FEDERATION_RULE_ID  -R <owner/repo> --body fdrl_...
gh variable set ANTHROPIC_ORGANIZATION_ID     -R <owner/repo> --body <組織の UUID>
gh variable set ANTHROPIC_SERVICE_ACCOUNT_ID  -R <owner/repo> --body svac_...
```

> **`ANTHROPIC_API_KEY` を Secrets に置かないでください。** 静的な鍵が渡ると WIF より優先され、鍵の管理が必要な状態に戻ります（ワークフローは鍵を渡していません）。

> 変数が欠けていると、ジョブは先頭で変数名を挙げて失敗します（`.github/scripts/require-vars.sh`。デプロイと同じ確認）。WIF の交換は失敗理由を返さない（`401 Authentication failed` のみ）ため、設定漏れはここで先に分かるようにしています。

**3. GitHub Actions に PR の Approve を許可する**

Settings → Actions → General → Workflow permissions の **「Allow GitHub Actions to create and approve pull requests」** を有効にします（表計算ツールの定期確認が PR を作るのにも使う設定なので、既に有効なら不要）。無効のままだと Approve の段階でジョブが失敗します（Request changes は出せます）。このときログには、この設定を確かめるよう出します（GitHub の API が 5xx を返し続けたときは、別のメッセージになります）。

**4.（推奨）Console で利用上限を決める**

サービスアカウントを入れたワークスペースに、Console のワークスペース設定で利用上限（spend limit）を設定しておくと、想定外の呼び出しが続いても費用が青天井になりません。

**5.（任意）クレジットが足りないときの OAuth トークンを登録する**

API のクレジットが足りなくなったときに、レビューを OAuth トークンでやり直させるためのものです（上記「費用」）。登録しなければ、クレジットが足りなくなった時点でレビューが失敗します。

1. Claude のサブスクリプションのアカウントでサインインした手元の計算機で `claude setup-token` を実行し、表示されたトークン（有効期間は 1 年）を控えます。
2. Settings → Secrets and variables → Actions → **Secrets** に `CLAUDE_CODE_OAUTH_TOKEN` として登録します。

```sh
gh secret set CLAUDE_CODE_OAUTH_TOKEN -R <owner/repo>
```

> トークンの利用は、作った人のサブスクリプションの利用枠を使います。このリポジトリに push できる人は Secret を読み出せるので、協力者に push の権限を渡す前に対策が要ります（上記「安全性」）。
