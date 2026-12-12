"""IMAP メール取り込みツール（imap-gmail-archive）の中身。

IMAP のメールボックス（iCloud メールなど）の送信済みとアーカイブのメールを、
サインインした社員本人の Gmail へ移す。あわせて、直近のメールを本人の Google ドライブへ
書き出すこともできる（AI のアシスタントなどが読むため）。説明は docs/tools/imap-gmail-archive.md。

  store.py     利用者ごとの設定と前回の結果（Firestore）、処理中の印
  passwords.py IMAP のパスワード（Secret Manager。利用者ごとのシークレット）
  imap.py      IMAP の読み書き（imaplib）
  matching.py  IMAP と Gmail のメールが同じかどうかの照合キー
  gmail.py     Gmail への insert と、新しいほうからの読み出し（代理アクセス）
  jobs.py      削除とドライランのジョブの起動（Cloud Run ジョブ）
  copy_job.py  コピーのジョブの入口（python -m app.mail_archive.copy_job）
  delete_job.py 削除のジョブの入口（python -m app.mail_archive.delete_job）
  dry_run_job.py ドライランのジョブの入口（読むだけ。python -m app.mail_archive.dry_run_job）
  drive_export.py 直近のメールの Google ドライブへの書き出し（中身の組み立てと Drive。選んだフォルダに書くので drive）
  drive_export_job.py 書き出しのジョブの入口（1 日 1 回。python -m app.mail_archive.drive_export_job）

画面とのやり取り（設定の保存・接続の確認・削除の承認・ドライランの依頼）は app/tools/imap_gmail_archive.py。
"""
