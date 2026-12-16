"""Google ドライブへの書き出しのジョブ（python -m app.mail_archive.drive_export_job）。

起動専用のジョブ（trigger_job）が、毎朝 EXPORT_HOUR 時（日本時間）から毎時起動する。利用者ごとに書き出すのは
1 日 1 回で、その日（EXPORT_HOUR 時から）の処理を終えた人は次の日まで飛ばす（not_due_reason）。起動に失敗して
抜けた回を、次の毎時の回で取り戻すため。設定で書き出しを有効にした利用者について:

  1. IMAP の受信トレイ・設定で取り込むフォルダにしたもの（送信済み・すべてのメール）・ゴミ箱を
     読み取り専用で開き、
     drive_export.LOOKBACK_DAYS 日前（その日を含む）から届いたメールを探す
  2. 書き出し先のフォルダ（利用者が画面で選んだもの。選んでいなければ書き出さない）で、
     ジョブがこの利用者のために作ってから RETENTION_DAYS 日たったファイルをゴミ箱へ移す
  3. まだ書き出していないメールを、1 通 1 つの JSON と、添付ファイルごとの別のファイルにして書く
     （添付を先に書き、JSON を最後に書く。JSON があれば書き出し済みとみなす）

IMAP 側には手を付けない。Gmail にも触れない（Gmail へ移すのはコピーのジョブ）。
前回の結果は Firestore の drive_export に、使ったフォルダは drive_export_folder_id・
drive_export_folder_drive（共有ドライブの id）に残す（選んだフォルダは drive_export_target）。

書き出し先を変えたら、前のフォルダは drive_export_old_folders に移し、そこにジョブが書いたファイルも
作ってから RETENTION_DAYS 日たったら消す（無くなったらフォルダを忘れる）。
書き出しを無効に戻した（フォルダの選択を外した場合も含む）利用者で、フォルダが残っている人は、古いファイルを消すだけを行う（cleanup_user）。

コピー・削除のジョブの処理中の印は取らない。メールを読むだけで、移したり消したりしないので、
同じ利用者のコピーや削除と同時に動いても互いに困らない。毎時の次の回が、前の回の終わらないうちに
同じ人を処理しないよう、書き出しの処理中の印（drive_export_running_until）を置く。この書き出しが 2 つ同時に動いた
とき（手で起動したときと、Scheduler のやり直しで起動専用のジョブが同じ時刻に 2 回動き、印を置く前に同じ人を読んだとき）は、同じメールを 2 回書くことがあるが、消える日に一緒に消える。
"""

import os
import sys
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from .. import settings_store
from . import common, drive_export, imap, passwords, store

# 1 回の実行で使ってよい時間（秒）。ジョブのタスクの時間の上限（1 時間。deploy.yml）より短くとる。
TIME_BUDGET_SECONDS = 40 * 60
# 設定を消してから、その印を消すまで待つ時間と、処理中の印（drive_export_running_until）が切れるまでの時間。
# ジョブのタスクの時間の上限（deploy.yml の --task-timeout）。
# 手で起動した実行と重なっていると、その実行が作ったフォルダを書き留める前に、印ごと消してしまうため。
REMOVED_GRACE = timedelta(hours=1, minutes=15)  # 時計のずれも見込む
MAX_DELETE_FAILURES = 3  # 1 つのフォルダで消せなかったら、残りの古いファイルは次の回に（Drive の障害で時間を使い切らない）
INBOX = {"name": "INBOX", "label": "受信トレイ", "kind": "inbox"}
TRASH_LABEL = "ゴミ箱"
# 毎朝の書き出しの時刻（日本時間）。deploy.yml の起動専用のジョブの表は、この時から毎時起動する（そろえること）。
EXPORT_HOUR = 6
# 1 日に続けて失敗してよい回数。超えたら次の日まで飛ばす（パスワードが違うときに、毎時 IMAP へのログインに
# 失敗し続けて、メールのサービスに止められないように）。
MAX_TRIES_PER_DAY = 3
# 手で起動するときに、その日の分を終えた人も処理させる環境変数（値は 1。docs/tools/imap-gmail-archive.md）。
FORCE_ENV = "MAIL_ARCHIVE_EXPORT_FORCE"


def _now() -> datetime:
    return datetime.now(UTC)


def is_enabled(settings: dict) -> bool:
    """書き出す人か。書き出し先のフォルダを選んでいない人には書き出さない（既定のフォルダは作らない）。"""
    return bool(
        settings.get("drive_export_enabled")
        and settings.get("drive_export_target")
        and settings.get("password_set")
        and settings.get("host")
    )


def day_start(now: datetime) -> datetime:
    """今の回が属する日の始まり（いちばん近い過去の、日本時間の EXPORT_HOUR 時の 30 分前）。

    起動専用のジョブは起動の時刻をいちばん近い 0 分に丸める（trigger_job.slot）ので、EXPORT_HOUR 時の回が
    少し早く始まっても、その日の回として数えるため。
    """
    local = now.astimezone(common.TOKYO)
    start = local.replace(hour=EXPORT_HOUR, minute=0, second=0, microsecond=0) - timedelta(minutes=30)
    return start if start <= local else start - timedelta(days=1)


def not_due_reason(settings: dict, now: datetime) -> str | None:
    """今回この人を処理しない理由（ログに出す）。処理するときは None。

    その日（day_start から）にもう処理を終えた人は、次の日まで飛ばす。その後に設定を保存し直した人（saved_at。
    パスワードを直した・書き出しを有効にした・書き出し先を選び直したなど）と、前回が途中で終わった人は、次の回で
    処理する。失敗した人は、その日に続けて MAX_TRIES_PER_DAY 回失敗するまで次の回でやり直す。
    """
    last = settings.get("drive_export") or {}
    started = last.get("started_at")
    if not isinstance(started, datetime) or started < day_start(now):
        return None
    if _saved_since(settings, started):
        return None
    if last.get("error"):  # 途中で終わった上に失敗した回も、回数で止める
        if (last.get("tries") or 1) < MAX_TRIES_PER_DAY:
            return None
        return f"今日は {MAX_TRIES_PER_DAY} 回続けて失敗したので、次の日まで飛ばします"
    if last.get("incomplete"):
        return None
    return "今日の分は処理を終えているので、次の日まで飛ばします"


def running_reason(settings: dict, now: datetime) -> str | None:
    """ほかの実行がこの人を処理中なら、その理由（ログに出す）。毎時の回が、前の回の終わらないうちに始まったとき。"""
    until = settings.get("drive_export_running_until")
    if isinstance(until, datetime) and until > now:
        return "ほかの実行が処理中なので飛ばします"
    return None


def _saved_since(settings: dict, started: datetime) -> bool:
    """started の後に、画面で設定を保存し直したか。"""
    saved = settings.get("saved_at")
    return isinstance(saved, datetime) and saved > started


def tries_today(settings: dict, now: datetime) -> int:
    """今回が、その日に続けて何回目の試みか（前回がその日の失敗なら、その回数に 1 を足す）。"""
    last = settings.get("drive_export") or {}
    started = last.get("started_at")
    if isinstance(started, datetime) and started >= day_start(now) and last.get("error"):
        if not _saved_since(settings, started):  # 保存し直したら、数え直す
            return (last.get("tries") or 1) + 1
    return 1


def needs_cleanup(settings: dict) -> bool:
    """書き出しをやめた利用者で、Drive にフォルダが残っている（古いファイルを消し続ける）。"""
    # 設定を消した人（removed。パスワードも無い）も、残ったファイルを消すために処理する。
    return bool(not is_enabled(settings) and all_folders(settings))


def export_folders(settings: dict, trash: str | None) -> list[dict]:
    """書き出すフォルダ: 受信トレイ（IMAP では名前が INBOX と決まっている）・送信済み・すべてのメール・ゴミ箱。

    読んでから別のフォルダへ移したメールも文脈に入るよう、アーカイブ（すべてのメール）とゴミ箱も読む。
    迷惑メール（\\Junk を名乗るフォルダ）は、取り込むフォルダに選ばれていても読まない。
    同じメールが複数のフォルダにあれば、先に読んだフォルダで 1 回だけ書き出す（drive_export.mail_id）。
    """
    junk = {f.get("name") for f in settings.get("available_folders", []) if f.get("special") == "\\Junk"}
    chosen = [f for f in settings.get("folders", []) if not _is_inbox(f.get("name", "")) and f.get("name") not in junk]
    chosen.sort(key=lambda f: f.get("kind") != "sent")  # 送信済みを、すべてのメールより先に読む
    folders = [INBOX, *chosen]
    if trash and all(not _same_folder(f["name"], trash) for f in folders):
        folders.append({"name": trash, "label": TRASH_LABEL, "kind": "trash"})
    return folders


def _is_inbox(name: str) -> bool:
    return name.upper() == "INBOX"  # IMAP で大文字小文字を区別しない名前は INBOX だけ


def _same_folder(a: str, b: str) -> bool:
    return a == b or (_is_inbox(a) and _is_inbox(b))


def _find_trash(mailbox, settings: dict, status: dict) -> str | None:
    """書き出すゴミ箱。フォルダの一覧を読めなければ、ゴミ箱だけを失敗として残し、ほかのフォルダは書き出す。"""
    try:
        return common.find_trash(mailbox, settings)
    except imap.ImapError as e:
        status["failed"] += 1
        _note(status, {"folder": TRASH_LABEL, "subject": "", "date": "", "reason": str(e)})
        return None


@dataclass(frozen=True)
class Folder:
    """書き出し先のフォルダ: id・共有ドライブの id（マイドライブなら None）。"""

    id: str
    drive: str | None = None

    def as_dict(self) -> dict:
        return {"id": self.id, "drive": self.drive}


def _remembered(settings: dict) -> Folder | None:
    """前回使ったフォルダ。"""
    folder_id = settings.get("drive_export_folder_id")
    if not folder_id:
        return None
    return Folder(folder_id, settings.get("drive_export_folder_drive"))


def _old_folders(settings: dict) -> list[Folder]:
    """前に使っていて、ジョブのファイルがまだ残っているかもしれないフォルダ。"""
    return [
        Folder(item["id"], item.get("drive"))
        for item in settings.get("drive_export_old_folders") or []
        if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]
    ]


def all_folders(settings: dict) -> list[Folder]:
    """ジョブのファイルが残っているかもしれないフォルダ（今のフォルダと前のフォルダ）。"""
    current = _remembered(settings)
    return ([current] if current else []) + _old_folders(settings)


def folder_fields(current: Folder | None, old: list[Folder]) -> dict:
    """Firestore に残す、今のフォルダと前のフォルダ。"""
    return {
        "drive_export_folder_id": current.id if current else None,
        "drive_export_folder_drive": current.drive if current else None,
        "drive_export_old_folders": [f.as_dict() for f in old],
    }


def export_user(email: str, settings: dict, now: datetime, deadline: float) -> tuple[dict, dict]:
    """1 人分を書き出し、前回の結果（Firestore の drive_export）と、Firestore に残すフォルダ（_folder_fields）を返す。

    書き出し先が変わったら、前のフォルダを old に移す。old のフォルダの古いファイルも消す。
    """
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
    before = _remembered(settings)
    resolved = []  # 書き出し先が決まったら _export が入れる（その後で失敗しても、そのフォルダを覚える）
    try:
        _export(email, settings, now, deadline, since, status, resolved)
    except Exception as e:  # IMAP の接続切れ・ネットワーク・代理トークンなども、この人の失敗として残す
        status["error"] = common.error_text(e)
        if not resolved and before:
            _expire_quietly(email, before, now, status)
    current = resolved[0] if resolved else before
    old = _old_folders(settings)
    if before and current and before.id != current.id and all(f.id != before.id for f in old):
        old.append(before)
    old = [f for f in old if not current or f.id != current.id]  # 前のフォルダを選び直した
    old = _retire_old(email, old, now, status)
    status["finished_at"] = _now()
    return status, folder_fields(current, old)


def _retire_old(email: str, old: list[Folder], now: datetime, status: dict) -> list[Folder]:
    """前のフォルダの古いファイルを消し、まだジョブのファイルが残るフォルダを返す（消せなければ次の回に）。"""
    left = []
    for folder in old:
        try:
            if not _retire(drive_export.session(email), folder, drive_export.owner_tag(email), now, status):
                left.append(folder)
        except Exception as e:  # そのフォルダだけの失敗。書き出しの結果は残す
            left.append(folder)
            reason = f"前の書き出し先のフォルダの古いファイルを消せませんでした（{common.error_text(e)}）"
            _note(status, {"folder": "", "subject": "", "date": "", "reason": reason})
    return left


def _expire_quietly(email: str, folder: Folder, now: datetime, status: dict) -> None:
    """書き出し先を確かめられなかった回にも、前回のフォルダの古いファイルは消す（7 日を守る）。

    フォルダが消された・権限が無いなどで一覧を読めなければ、何もしない（書き出しの失敗として既に残っている）。
    ファイルを消せなかったときは、_delete_old が失敗の一覧に残す。
    """
    try:
        session = drive_export.session(email)
        files = drive_export.list_files(session, folder.id, folder.drive)
        _delete_old(session, files, now, status, drive_export.owner_tag(email))
    except Exception:  # 書き出しの失敗のほうを結果に残す
        pass


def _retire(session, folder: Folder, owner: str, now: datetime, status: dict) -> bool:
    """もう書き出さないフォルダの古いファイルを消す。ジョブのファイルが無くなったら True（フォルダを忘れてよい）。

    フォルダは利用者が選んだものなので、空になっても残す。

    フォルダがゴミ箱にあれば、中のファイルも一緒にゴミ箱にあり、Drive が 30 日で消すので忘れる。
    読めなくなったフォルダ（消された・権限が外された）は、ジョブにはもう片付けられないので、
    結果にそう残して忘れる（毎日やり直しても読めるようにはならず、設定を消した人のドキュメントも消せなくなるため）。
    """
    state = drive_export.folder_state(session, folder.id)
    if state == "trashed":
        return True
    if state == "lost":
        _report(status, LOST_FOLDER)
        return True
    files = drive_export.list_files(session, folder.id, folder.drive)
    kept = _delete_old(session, files, now, status, owner)
    return not any(drive_export.is_mine(item, owner) for item in kept)


def _export(email, settings, now, deadline, since, status, resolved: list) -> None:
    """書き出す。Drive の準備（書き出し先・古いファイルの削除）を先に行い、IMAP に入れなくても古いファイルは消す。"""
    session = drive_export.session(email)
    # 利用者が選んだフォルダ（is_enabled で、選んでいる人だけが来る）。使えなくなっていたら、ほかへは書かずに失敗として残す。
    checked = drive_export.check_folder(session, settings["drive_export_target"]["id"])
    place = Folder(checked["id"], checked.get("driveId"))
    resolved.append(place)
    owner = drive_export.owner_tag(email)
    files = drive_export.list_files(session, place.id, place.drive)
    kept = _delete_old(session, files, now, status, owner)
    done, partial = _written(kept, owner)
    target = _Target(session, place.id, owner)
    password = passwords.read_password(email)
    mailbox = imap.connect(settings["host"], settings["username"], password)
    try:
        for folder in export_folders(settings, _find_trash(mailbox, settings, status)):
            if time.monotonic() > deadline:
                status["incomplete"] = True
                break
            _export_folder(mailbox, target, folder, since, now, done, partial, deadline, status)
    finally:
        mailbox.logout()


def cleanup_user(email: str, settings: dict, now: datetime) -> tuple[dict, dict]:
    """書き出しをやめた人の、作ってから RETENTION_DAYS 日たったファイルを、今と前のフォルダから消す（_retire）。

    ジョブがこの人のために作ったファイルが無くなったフォルダは忘れる（すべて忘れたら、以後この人は
    処理しない）。新しく書き出しはしない。
    """
    status = {"started_at": now, "finished_at": None, "deleted": 0, "stopped": True, "failures": [], "error": None}
    current = _remembered(settings)
    left = []
    for folder in all_folders(settings):
        try:
            if not _retire(drive_export.session(email), folder, drive_export.owner_tag(email), now, status):
                left.append(folder)
        except Exception as e:  # 消せなかったら次の回にやり直す
            status["error"] = common.error_text(e)
            left.append(folder)
    current = current if current in left else None
    status["finished_at"] = _now()
    return status, folder_fields(current, [f for f in left if f != current])


@dataclass(frozen=True)
class _Target:
    """書き出し先: 本人の代理のセッション・フォルダの id・ファイルの印。"""

    session: object
    folder_id: str
    owner: str


def _remove(session, file_id: str) -> None:
    """ジョブのファイルをゴミ箱へ移す（30 日は戻せる）。

    書き出し先は利用者が選んだフォルダで、共有ドライブのこともあり、そこでは完全に消すのに管理者の役割が要る。
    """
    drive_export.trash(session, file_id)


def _delete_old(session, files: list[dict], now: datetime, status: dict, owner: str) -> list[dict]:
    """ジョブがこの利用者のために作ってから RETENTION_DAYS 日たったファイルを消し、残りを返す。"""
    limit = now - timedelta(days=drive_export.RETENTION_DAYS)
    kept = []
    removed = 0
    errors = []
    # JSON から先に消す。途中で止まっても、添付の欠けた JSON（読むと無いファイルを指す）が残りにくいように。
    for item in sorted(files, key=lambda item: not _is_json(item)):
        created = _created(item)
        old = drive_export.is_mine(item, owner) and created is not None and created < limit
        if old and len(errors) < MAX_DELETE_FAILURES:
            try:
                _remove(session, item["id"])
            except Exception as e:  # そのファイルだけの失敗。残りは消し、書き出しも続ける（次の回にやり直す）
                kept.append(item)
                errors.append(common.error_text(e))
                continue
            removed += 1
        else:
            kept.append(item)
    if errors:  # まとめて 1 行にする（失敗の一覧を、メールの書き出しの失敗のために空けておく）
        reason = (
            f"古いファイルを消せませんでした（{errors[0]}）。次の回にもう一度試します。"
            "続くときは、フォルダの権限を確かめるか、手で消してください"
        )
        _note(status, {"folder": "", "subject": "", "date": "", "reason": reason})
    if removed:
        status["deleted"] += removed
        print(f"  古いファイルを {removed} 個消しました")
    return kept


def _is_json(item: dict) -> bool:
    parsed = drive_export.parse_name(item.get("name", ""))
    return parsed is not None and parsed[1]


def _created(item: dict) -> datetime | None:
    try:
        return datetime.fromisoformat(item.get("createdTime", ""))
    except ValueError:
        return None


def _written(files: list[dict], owner: str) -> tuple[set[str], dict[str, list[str]]]:
    """この利用者の書き出し済み（JSON がある）メールの id と、JSON が無い（途中で失敗した）添付のファイル（id -> ファイルの id）。"""
    done = set()
    attachments = {}
    for item in files:
        if not drive_export.is_mine(item, owner):
            continue
        mail, is_json = drive_export.parse_name(item["name"])
        if is_json:
            done.add(mail)
        else:
            attachments.setdefault(mail, []).append(item["id"])
    return done, {mail: ids for mail, ids in attachments.items() if mail not in done}


def _export_folder(mailbox, target: _Target, folder, since, now, done, partial, deadline, status):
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
                _remove(target.session, file_id)  # 前回の途中で残った添付は、書き直す前に消す
            prefix = f"{drive_export.stamp(message, now)}_{mail}"
            exported = drive_export.build(raw, label, message, prefix, _now())
            for attachment in exported.attachments:
                drive_export.upload(
                    target.session, target.folder_id, attachment.name, attachment.content, attachment.mime_type, target.owner
                )
            document = drive_export.document_bytes(exported.document)
            drive_export.upload(
                target.session, target.folder_id, f"{prefix}.json", document, drive_export.JSON_MIME, target.owner
            )
        except Exception as e:  # 壊れたメールや Drive との通信の失敗は、そのメールだけの失敗にして続ける
            status["failed"] += 1
            _note(status, common.issue(candidate, common.error_text(e)))
            continue
        done.add(mail)
        status["written"] += 1


LOST_FOLDER = (
    "前の書き出し先のフォルダを読めなくなったので、片付けをやめました"
    "（消されたか、権限が外されました。中にファイルが残っていれば、手で消してください）"
)


def _report(status: dict, reason: str) -> None:
    """失敗の一覧に残す（エラーにすると、画面が「次の回にやり直します」と出すため）。"""
    _note(status, {"folder": "", "subject": "", "date": "", "reason": reason})


def _note(status: dict, issue: dict):
    if len(status["failures"]) < common.MAX_ISSUES:
        status["failures"].append(issue)


def _forget(email: str) -> None:
    """設定を消した人の印を消す（片付けが終わっていて、消してから REMOVED_GRACE たっていれば）。

    消せなくてもほかの利用者は続ける（印は次の回に消す）。
    """
    try:
        store.delete_if_removed(email, _now() - REMOVED_GRACE)
    except settings_store.SettingsError as e:
        print(f"{email}: 消した設定の印を消せませんでした（{e}）。次の回にやり直します")


def run() -> int:
    """書き出しを有効にした利用者を順に処理する。終了コード（0）を返す。"""
    deadline = time.monotonic() + TIME_BUDGET_SECONDS
    force = os.environ.get(FORCE_ENV, "").strip() == "1"
    if force:
        print("その日の分を終えた人も処理します（手で起動したとき）")
    for email, listed in store.list_users():
        if not is_enabled(listed) and not needs_cleanup(listed):
            if listed.get("removed"):
                _forget(email)  # 書き出す前に設定を消した人（片付けるファイルが無い）
            continue
        reason = None if force else not_due_reason(listed, _now())
        if reason:
            print(f"{email}: {reason}")
            continue
        if time.monotonic() > deadline:
            print(f"{email}: 1 回の実行の時間を使い切ったので、次の回に回します")
            continue
        # 一覧を読んだ後に設定が変わった・消された場合に備え、読み直す。
        settings = store.get(email)
        reason = running_reason(settings, _now()) or (None if force else not_due_reason(settings, _now()))
        if reason:  # 重なったほかの実行が処理中か、一覧を読んだ後に終えた
            print(f"{email}: {reason}")
            continue
        exporting = is_enabled(settings)
        if not exporting and not needs_cleanup(settings):
            continue
        # 処理中の印（毎時の次の回が、終わらないうちに同じ人を処理しないように）。結果と一緒に外す。
        # 落ちて外せなくても、タスクの時間の上限の後には切れる。
        if not store.update_existing(email, {"drive_export_running_until": _now() + REMOVED_GRACE}):
            continue  # 読み直した後に設定が消された
        if exporting:
            print(f"{email}: Google ドライブへの書き出しを始めます")
            status, folders = export_user(email, settings, _now(), deadline)
        else:
            print(f"{email}: 書き出しをやめたので、古いファイルだけを消します")
            status, folders = cleanup_user(email, settings, _now())
        if status["error"]:  # その日に続けて何回目の失敗か（not_due_reason が見る）
            status["tries"] = tries_today(settings, status["started_at"])
        update = {"drive_export": status, "drive_export_running_until": None, **folders}
        if not store.update_existing(email, update):
            print(f"{email}: 処理中に設定が消されたので、結果を書きませんでした")
            continue
        if settings.get("removed"):
            _forget(email)  # 設定を消した人の片付けが終わっていれば、ドキュメントも消す
        counts = " ".join(f"{k}={status[k]}" for k in ("written", "already", "failed", "deleted") if k in status)
        print(f"{email}: {counts} incomplete={status.get('incomplete', False)} error={status['error']}")
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(common.run_main(run))
