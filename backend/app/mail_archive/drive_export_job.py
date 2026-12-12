"""Google ドライブへの書き出しのジョブ（python -m app.mail_archive.drive_export_job）。

Cloud Scheduler が 1 日 1 回起動する。設定で書き出しを有効にした利用者について:

  1. IMAP の受信トレイと、設定で「送信済み」にしたフォルダを読み取り専用で開き、
     drive_export.LOOKBACK_DAYS 日前（その日を含む）から届いたメールを探す
  2. 本人の Drive の専用のフォルダ（無ければ作る）で、作ってから RETENTION_DAYS 日たった
     ファイルを消す
  3. まだ書き出していないメールを、1 通 1 つの JSON と、添付ファイルごとの別のファイルにして書く
     （添付を先に書き、JSON を最後に書く。JSON があれば書き出し済みとみなす）

IMAP 側には手を付けない。Gmail にも触れない（Gmail へ移すのはコピーのジョブ）。
前回の結果は Firestore の drive_export に、フォルダの id は drive_export_folder_id に残す。

書き出しを無効に戻した利用者で、フォルダの id が残っている人は、古いファイルを消すだけを行い、
フォルダが空になったらフォルダも消して id を消す（cleanup_user）。

コピー・削除のジョブの処理中の印は取らない。メールを読むだけで、移したり消したりしないので、
同じ利用者のコピーや削除と同時に動いても互いに困らない。この書き出しが 2 つ同時に動いた
とき（手で起動したときだけ起こる）は、同じメールを 2 回書くことがあるが、消える日に一緒に消える。
"""

import sys
import time
from datetime import UTC, datetime, timedelta

from . import common, drive_export, imap, passwords, store

# 1 回の実行で使ってよい時間（秒）。ジョブのタスクの時間の上限（1 時間。deploy.yml）より短くとる。
TIME_BUDGET_SECONDS = 40 * 60
INBOX = {"name": "INBOX", "label": "受信トレイ", "kind": "inbox"}


def _now() -> datetime:
    return datetime.now(UTC)


def is_enabled(settings: dict) -> bool:
    return bool(settings.get("drive_export_enabled") and settings.get("password_set") and settings.get("host"))


def needs_cleanup(settings: dict) -> bool:
    """書き出しをやめた利用者で、Drive にフォルダが残っている（古いファイルを消し続ける）。"""
    return bool(not is_enabled(settings) and settings.get("drive_export_folder_id") and settings.get("password_set"))


def export_folders(settings: dict) -> list[dict]:
    """書き出すフォルダ: 受信トレイ（IMAP では名前が INBOX と決まっている）と、送信済みにしたフォルダ。"""
    sent = [f for f in settings.get("folders", []) if f.get("kind") == "sent" and f.get("name", "").upper() != "INBOX"]
    return [INBOX, *sent]


def export_user(email: str, settings: dict, now: datetime, deadline: float) -> tuple[dict, str | None]:
    """1 人分を書き出し、前回の結果（Firestore の drive_export）と、書き出し先のフォルダの id を返す。"""
    since = now.astimezone(common.TOKYO).date() - timedelta(days=drive_export.LOOKBACK_DAYS - 1)
    status = {
        "started_at": now,
        "finished_at": None,
        "since": since.isoformat(),
        "written": 0,
        "already": 0,
        "failed": 0,
        "deleted": 0,
        "incomplete": False,
        "failures": [],
        "error": None,
    }
    folder_id = settings.get("drive_export_folder_id")
    try:
        folder_id = _export(email, settings, now, deadline, since, status)
    except Exception as e:  # IMAP の接続切れ・ネットワーク・代理トークンなども、この人の失敗として残す
        status["error"] = common.error_text(e)
    status["finished_at"] = _now()
    return status, folder_id


def _export(email, settings, now, deadline, since, status) -> str:
    password = passwords.read_password(email)
    mailbox = imap.connect(settings["host"], settings["username"], password)
    try:
        session = drive_export.session(email)
        folder_id = drive_export.ensure_folder(session, settings.get("drive_export_folder_id"))
        files = drive_export.list_files(session, folder_id)
        kept = _delete_old(session, files, now, status)
        done, partial = _written(kept)
        for folder in export_folders(settings):
            if time.monotonic() > deadline:
                status["incomplete"] = True
                break
            _export_folder(mailbox, session, folder_id, folder, since, now, done, partial, deadline, status)
    finally:
        mailbox.logout()
    return folder_id


def cleanup_user(email: str, settings: dict, now: datetime) -> tuple[dict, str | None]:
    """書き出しをやめた人の、作ってから RETENTION_DAYS 日たったファイルを消す。

    フォルダが空に見えたら、フォルダをゴミ箱へ移して id を忘れる（以後この人は処理しない）。
    drive.file ではジョブの作ったファイルしか見えず、利用者が自分で入れたファイルが残っていても
    空に見えるので、完全には消さずにゴミ箱へ移す（30 日は戻せる）。新しく書き出しはしない。
    """
    status = {"started_at": now, "finished_at": None, "deleted": 0, "stopped": True, "error": None}
    folder_id = settings["drive_export_folder_id"]
    try:
        session = drive_export.session(email)
        kept = _delete_old(session, drive_export.list_files(session, folder_id), now, status)
        if not kept:
            drive_export.trash(session, folder_id)
            folder_id = None
    except Exception as e:  # 消せなかったら次の回にやり直す
        status["error"] = common.error_text(e)
    status["finished_at"] = _now()
    return status, folder_id


def _delete_old(session, files: list[dict], now: datetime, status: dict) -> list[dict]:
    """作ってから RETENTION_DAYS 日たった（ジョブの作った名前の）ファイルを消し、残りを返す。"""
    limit = now - timedelta(days=drive_export.RETENTION_DAYS)
    kept = []
    for item in files:
        created = _created(item)
        if drive_export.parse_name(item.get("name", "")) is not None and created is not None and created < limit:
            drive_export.delete(session, item["id"])
            status["deleted"] += 1
        else:
            kept.append(item)
    if status["deleted"]:
        print(f"  古いファイルを {status['deleted']} 個消しました")
    return kept


def _created(item: dict) -> datetime | None:
    try:
        return datetime.fromisoformat(item.get("createdTime", ""))
    except ValueError:
        return None


def _written(files: list[dict]) -> tuple[set[str], dict[str, list[str]]]:
    """書き出し済み（JSON がある）メールの id と、JSON が無い（途中で失敗した）添付のファイル（id -> ファイルの id）。"""
    done = set()
    attachments = {}
    for item in files:
        parsed = drive_export.parse_name(item.get("name", ""))
        if parsed is None:
            continue
        mail, is_json = parsed
        if is_json:
            done.add(mail)
        else:
            attachments.setdefault(mail, []).append(item["id"])
    return done, {mail: ids for mail, ids in attachments.items() if mail not in done}


def _export_folder(mailbox, session, folder_id, folder, since, now, done, partial, deadline, status):
    label = folder.get("label") or folder["name"]
    try:
        validity = mailbox.open(folder["name"], readonly=True)
        messages = mailbox.fetch_headers(mailbox.search_since(since))
    except imap.ImapError as e:
        # 送信済みのフォルダの名前が変わったなど、そのフォルダだけの失敗。ほかのフォルダは続ける。
        status["failed"] += 1
        _note(status, {"folder": label, "subject": "", "date": "", "reason": str(e)})
        return
    print(f"  フォルダ「{label}」: {since} から {len(messages)} 通")
    for message in messages:
        if time.monotonic() > deadline:
            status["incomplete"] = True
            print("  1 回の実行の時間を使い切ったので、残りは次の回に書き出します")
            return
        mail = drive_export.mail_id(folder["name"], message, validity)
        if mail in done:
            status["already"] += 1
            continue
        candidate = common.Candidate(folder, message)
        try:
            raw = mailbox.fetch_raw(message.uid)
        except imap.ImapError as e:
            # そのメールだけの失敗。接続が切れたときの例外はここで止めず、この利用者の失敗にする。
            status["failed"] += 1
            _note(status, common.issue(candidate, str(e)))
            continue
        try:
            for file_id in partial.pop(mail, []):
                drive_export.delete(session, file_id)  # 前回の途中で残った添付は、書き直す前に消す
            prefix = f"{drive_export.stamp(message, now)}_{mail}"
            exported = drive_export.build(raw, label, message, prefix, _now())
            for attachment in exported.attachments:
                drive_export.upload(session, folder_id, attachment.name, attachment.content, attachment.mime_type)
            document = drive_export.document_bytes(exported.document)
            drive_export.upload(session, folder_id, f"{prefix}.json", document, drive_export.JSON_MIME)
        except Exception as e:  # 壊れたメールや Drive との通信の失敗は、そのメールだけの失敗にして続ける
            status["failed"] += 1
            _note(status, common.issue(candidate, common.error_text(e)))
            continue
        done.add(mail)
        status["written"] += 1


def _note(status: dict, issue: dict):
    if len(status["failures"]) < common.MAX_ISSUES:
        status["failures"].append(issue)


def run() -> int:
    """書き出しを有効にした利用者を順に処理する。終了コード（0）を返す。"""
    deadline = time.monotonic() + TIME_BUDGET_SECONDS
    for email, listed in store.list_users():
        if not is_enabled(listed) and not needs_cleanup(listed):
            continue
        if time.monotonic() > deadline:
            print(f"{email}: 1 回の実行の時間を使い切ったので、次の回に回します")
            continue
        # 一覧を読んだ後に設定が変わった・消された場合に備え、読み直す。
        settings = store.get(email)
        if is_enabled(settings):
            print(f"{email}: Google ドライブへの書き出しを始めます")
            status, folder_id = export_user(email, settings, _now(), deadline)
        elif needs_cleanup(settings):
            print(f"{email}: 書き出しをやめたので、古いファイルだけを消します")
            status, folder_id = cleanup_user(email, settings, _now())
        else:
            continue
        update = {"drive_export": status, "drive_export_folder_id": folder_id}
        if not store.update_existing(email, update):
            print(f"{email}: 処理中に設定が消されたので、結果を書きませんでした")
            continue
        counts = " ".join(f"{k}={status[k]}" for k in ("written", "already", "failed", "deleted") if k in status)
        print(f"{email}: {counts} incomplete={status.get('incomplete', False)} error={status['error']}")
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(common.run_main(run))
