"""IMAP メール取り込みツールの API（/api/tools/imap-gmail-archive/**）。

IMAP（iCloud メールなど）の送信済みとアーカイブのメールを、本人の Gmail へ移すツールの、
**利用者ごとの設定**の画面とのやり取りだけを持つ。実際のコピーと削除は 2 つの
Cloud Run ジョブが行う（app/mail_archive/。設計は docs/tools/imap-gmail-archive.md）。

  GET    /settings    設定と前回の結果
  POST   /connection  IMAP にログインできるか確かめ、フォルダの一覧を返す（保存しない）
  PUT    /settings    設定を保存する。パスワードは Secret Manager へ（書けるが、読めない）
  DELETE /settings    設定とパスワードを消す
  POST   /approve     前回のコピーの分の削除を承認し、削除のジョブを起動する
  POST   /dry-run     ドライラン（コピーする予定の確認。何も書き込まない）を依頼し、そのジョブを起動する

設定には、直近のメールを本人の Google ドライブへ 1 日 1 回書き出すかどうか（driveExport）と、
その書き出し先のフォルダ（driveExportFolder。書き出すときは選ぶ。既定のフォルダは作らない）も含む。
書き出しは別のジョブが行う（app/mail_archive/drive_export_job.py）。

設定はいつもサインインした本人の分だけを読み書きする（URL や本文で人を選ばない）。
保存した後のパスワードは、portal-api には読めない（Secret Manager の版を読む権限を
持たない）。画面にも返さない。
"""

import imaplib
import time
from datetime import UTC, date, datetime, timedelta

import google.auth.exceptions
import requests
from fastapi import Body, Depends

from .. import google_drive, portal_sdk
from ..clerk_auth import User
from ..mail_archive import common, drive_export, drive_export_job, imap, jobs, passwords, store
from ..portal_sdk import Tool, ToolError, require_internal_user

TOOL_ID = "imap-gmail-archive"

router = portal_sdk.tool_router(TOOL_ID)

KINDS = ("sent", "archive")
INTERVALS = (1, 2, 4)
DELETE_MODES = ("manual", "auto")
MIN_AGE_DAYS = 7
MAX_AGE_DAYS = 3650
_MAX_TEXT = 320
_MAX_PASSWORD = 256
_MAX_FOLDERS = 20
_MAX_COUNTED_FOLDERS = 50  # 接続の確認で件数を数えるフォルダの上限（応答を待たせすぎない）
_COUNT_SECONDS = 20  # 接続の確認で件数を数える時間の上限


def _jsonable(value):
    if isinstance(value, datetime | date):
        return value.isoformat()
    if isinstance(value, dict):
        return {k: _jsonable(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_jsonable(v) for v in value]
    return value


def _view(settings: dict) -> dict:
    if settings.get("removed"):  # 消した設定の、書き出しの片付けのために残しているもの
        settings = {}
    return {
        "configured": bool(settings),
        "host": settings.get("host", ""),
        "username": settings.get("username", ""),
        "passwordSet": bool(settings.get("password_set")),
        "folders": settings.get("folders", []),
        "trashFolder": settings.get("trash_folder", ""),
        "availableFolders": settings.get("available_folders", []),
        "ageDays": settings.get("age_days", 30),
        "intervalWeeks": settings.get("interval_weeks", 4),
        "deleteMode": settings.get("delete_mode", "manual"),
        "copy": _jsonable(settings.get("copy")),
        "delete": _jsonable(settings.get("delete")),
        "dryRun": _jsonable(settings.get("dry_run")),
        "driveExport": bool(settings.get("drive_export_enabled")),
        "driveExportResult": _jsonable(settings.get("drive_export")),
        "driveExportFolderId": settings.get("drive_export_folder_id") or "",
        "driveExportTarget": settings.get("drive_export_target"),
        "deleteJobAvailable": bool(jobs.delete_job_name()),
        "dryRunJobAvailable": bool(jobs.dry_run_job_name()),
        "driveExportJobAvailable": bool(jobs.drive_export_job_name()),
    }


def _text(body: dict, name: str, label: str, limit: int = _MAX_TEXT) -> str:
    value = body.get(name)
    value = value.strip() if isinstance(value, str) else ""
    if not value:
        raise ToolError(f"{label}を入れてください。")
    if len(value) > limit:
        raise ToolError(f"{label}が長すぎます。")
    return value


def _password(body: dict) -> str:
    value = body.get("password")
    if not isinstance(value, str) or not value:
        return ""
    if len(value) > _MAX_PASSWORD:
        raise ToolError("パスワードが長すぎます。")
    return value


def _folder_views(folders: list[imap.Folder]) -> list[dict]:
    return [{"name": f.name, "label": f.label, "special": f.special} for f in folders]


def _list_folders(host: str, username: str, password: str, count_before: date | None = None) -> list[dict]:
    """フォルダの一覧。count_before があれば、ゴミ箱以外のフォルダの、その日より前のメールの件数
    （oldCount）も数える（IMAP のメールの UID を数えるだけ。中身もヘッダーも読まない）。

    数えるのは画面を待たせすぎない範囲だけ（フォルダは _MAX_COUNTED_FOLDERS 個、時間は
    _COUNT_SECONDS 秒まで）。数えられなかったフォルダの oldCount は None にする（一覧は返す）。
    接続が切れたら、残りは数えない。
    """
    mailbox = imap.connect(host, username, password)
    try:
        try:
            folders = mailbox.folders()
        except (imaplib.IMAP4.error, OSError) as e:
            raise imap.ImapError(f"IMAP のフォルダの一覧を読めませんでした（{e}）。") from None
        views = _folder_views(folders)
        if count_before is not None:
            _count_old(mailbox, folders, views, count_before)
        return views
    finally:
        mailbox.logout()


def _clock() -> float:
    return time.monotonic()


def _count_old(mailbox, folders, views, count_before: date) -> None:
    started = _clock()
    alive = True
    for index, (folder, item) in enumerate(zip(folders, views, strict=True)):
        if folder.special == "\\Trash":
            continue
        item["oldCount"] = None
        if not alive or index >= _MAX_COUNTED_FOLDERS or _clock() - started > _COUNT_SECONDS:
            continue
        try:
            mailbox.open(folder.name, readonly=True)
            item["oldCount"] = len(mailbox.search_before(count_before))
        except (imap.ImapError, imaplib.IMAP4.error) as e:
            # そのフォルダだけの失敗（開けない・BAD など）。接続が切れたときは残りを数えない。
            alive = not isinstance(e, imaplib.IMAP4.abort)
        except OSError:
            alive = False


@router.get("/settings")
def get_settings(user: User = Depends(require_internal_user)):
    return _view(store.get(user.email))


@router.post("/connection")
def check_connection(body: dict = Body(default={}), user: User = Depends(require_internal_user)):
    """入力の内容で IMAP にログインし、フォルダの一覧と、フォルダごとの取り込みの対象の件数
    （何日より古いか、の設定より前のメールの数）を返す。何も保存しない。

    件数は IMAP 側だけの数で、Gmail に既にあるかは突き合わせない（portal-api は Gmail に
    触れない。突き合わせた予定はドライランのジョブが出す）。プレビューでも動く。
    """
    host = imap.validate_host(_text(body, "host", "IMAP サーバー"))
    username = _text(body, "username", "ユーザー名")
    password = _password(body)
    if not password:
        raise ToolError("アプリ用パスワードを入れてください。")
    try:
        cutoff = _today() - timedelta(days=_age_days(body))
    except ToolError:
        # 日数が空や範囲外でも、接続の確認はできるようにする（件数を数えないだけ）。
        return {"folders": _list_folders(host, username, password), "cutoff": None}
    return {"folders": _list_folders(host, username, password, cutoff), "cutoff": cutoff.isoformat()}


def _validated_folders(body: dict, available: list[dict]) -> tuple[list[dict], str]:
    names = {f["name"]: f for f in available}
    raw = body.get("folders")
    if not isinstance(raw, list) or not raw:
        raise ToolError("取り込むフォルダを 1 つ以上選んでください。")
    if len(raw) > _MAX_FOLDERS:
        raise ToolError("フォルダが多すぎます。")
    folders = []
    for item in raw:
        name = item.get("name") if isinstance(item, dict) else None
        kind = item.get("kind") if isinstance(item, dict) else None
        if not isinstance(name, str) or name not in names:
            raise ToolError(f"フォルダ「{name}」は IMAP にありません。接続を確かめ直してください。")
        if kind not in KINDS:
            raise ToolError("フォルダの扱いは「送信済み」か「すべてのメール」から選んでください。")
        if any(f["name"] == name for f in folders):
            raise ToolError(f"フォルダ「{names[name]['label']}」が重複しています。")
        folders.append({"name": name, "label": names[name]["label"], "kind": kind})

    trash = body.get("trashFolder") or ""
    if not isinstance(trash, str) or (trash and trash not in names):
        raise ToolError("ゴミ箱のフォルダは IMAP にあるものから選んでください。")
    if trash and any(f["name"] == trash for f in folders):
        raise ToolError("ゴミ箱のフォルダは、取り込むフォルダにできません。")
    return folders, trash


def _choice(body: dict, name: str, choices: tuple, default, message: str):
    value = body.get(name, default)
    if value not in choices:
        raise ToolError(message)
    return value


def _drive_target(body: dict, current: dict, email: str, enabled: bool):
    """書き出し先のフォルダ。送られなければ今のまま、null なら選ばない（書き出せない）、{id} なら本人の代理で確かめる。

    今と同じフォルダなら確かめ直さない（フォルダが消されても、ほかの設定を保存できるように。
    使えなくなったことは、ジョブの結果に出る）。書き出しを「しない」のままなら、確かめずに覚える
    （ほかの設定の保存を妨げない。「する」にした後は、ジョブが書く前に確かめる）。
    """
    if "driveExportFolder" not in body:
        return current.get("drive_export_target")
    chosen = body["driveExportFolder"]
    if chosen is None:
        return None
    if not isinstance(chosen, dict) or not isinstance(chosen.get("id"), str) or not chosen["id"].strip():
        raise ToolError("書き出し先のフォルダが正しくありません。選び直してください。")
    folder_id = chosen["id"].strip()
    previous = current.get("drive_export_target")
    if previous and previous.get("id") == folder_id:
        return previous
    if not enabled:
        if not drive_export.is_file_id(folder_id):  # 確かめずに残すので、形だけは見る
            raise ToolError("書き出し先のフォルダが正しくありません。選び直してください。")
        name = chosen.get("name")
        return {"id": folder_id, "name": name[:200] if isinstance(name, str) else ""}
    try:
        # 書き込めるかを見るので、drive のスコープのセッションで確かめる（読み取り専用では capabilities が
        # 書き込めない側に出ることがある）。PDF を保存するツールと同じ、portal-api に登録する drive だけを取る。
        session = google_drive.delegated_scoped_session(email, [google_drive.DRIVE_SCOPE])
        return drive_export.check_folder(session, folder_id)
    except (google.auth.exceptions.GoogleAuthError, requests.RequestException) as error:
        raise ToolError(f"Google ドライブのフォルダを確かめられませんでした（{error}）。", 502) from error


def _today() -> date:
    return datetime.now(common.TOKYO).date()


def _age_days(body: dict) -> int:
    value = body.get("ageDays", 30)
    if isinstance(value, bool) or not isinstance(value, int) or not MIN_AGE_DAYS <= value <= MAX_AGE_DAYS:
        raise ToolError(f"何日より古いメールを取り込むかは、{MIN_AGE_DAYS}〜{MAX_AGE_DAYS} 日で入れてください。")
    return value


@router.put("/settings")
def save_settings(body: dict = Body(default={}), user: User = Depends(require_internal_user)):
    """設定を保存する。パスワードは入れたときだけ確かめて Secret Manager へ書く。"""
    current = store.get(user.email)
    host = imap.validate_host(_text(body, "host", "IMAP サーバー"))
    username = _text(body, "username", "ユーザー名")
    password = _password(body)
    interval = _choice(body, "intervalWeeks", INTERVALS, 4, "コピーの間隔は 1・2・4 週から選んでください。")
    delete_mode = _choice(body, "deleteMode", DELETE_MODES, "manual", "削除の承認は「手動」か「自動」から選んでください。")
    age_days = _age_days(body)
    drive_export = body.get("driveExport", bool(current.get("drive_export_enabled")))
    if not isinstance(drive_export, bool):
        raise ToolError("Google ドライブへの書き出しは、する・しないで選んでください。")

    drive_target = _drive_target(body, current, user.email, drive_export)
    if drive_export and not drive_target:
        raise ToolError("Google ドライブへ書き出すときは、書き出し先のフォルダを選んでください。")

    if password:
        available = _list_folders(host, username, password)
    else:
        if not current.get("password_set"):
            raise ToolError("アプリ用パスワードを入れてください。")
        if (host, username) != (current.get("host"), current.get("username")):
            raise ToolError("IMAP サーバーかユーザー名を変えたときは、アプリ用パスワードも入れ直してください。")
        available = current.get("available_folders", [])
    folders, trash = _validated_folders(body, available)

    if password:
        passwords.put_password(user.email, password)
    values = {
        "host": host,
        "username": username,
        "folders": folders,
        "trash_folder": trash,
        "available_folders": available,
        "age_days": age_days,
        "interval_weeks": interval,
        "delete_mode": delete_mode,
        "drive_export_enabled": drive_export,
        "drive_export_target": drive_target,
        "password_set": True,
        # 書き出しのジョブは、その日の分を終えた人を次の日まで飛ばす。その後に保存し直した人（パスワードを直した・
        # 書き出し先を選び直したなど）は、この時刻を見て次の毎時の回で処理する（drive_export_job.not_due_reason）。
        "saved_at": datetime.now(UTC),
        "removed": False,  # 保存の途中で設定を消されても、印の上に書いた設定をふつうの設定に戻す
    }
    if current.get("removed"):
        # 消した設定の印の上に設定し直すときは、片付け待ちのフォルダだけを引き継ぐ（消した間にほかのジョブが
        # 書いた結果や削除の承認を、新しい設定に持ち込まない）。
        return _view(store.replace_keeping_folders(user.email, values, create=True))
    store.merge(user.email, values)
    return _view({**current, **values})


@router.delete("/settings")
def delete_settings(user: User = Depends(require_internal_user)):
    """設定とパスワードを消す。

    Google ドライブに書き出したファイルが残っていそうなら、フォルダのフィールドだけを残して removed にする
    （書き出しのジョブが 7 日で消し終えてから、ドキュメントも消す）。消すとジョブがこの人を知らなくなるため。
    書き出しのジョブがある環境で書き出しを使っていた（「する」にした・書き出したことがある）人も、まだフォルダが
    無くても残す（初めての書き出しの途中で消されると、ジョブが書いたフォルダを書き留められなくなるため。片付けるものが
    無ければ、ジョブが後で消す）。パスワードは設定を消してから消す（設定を消せなかったときに、パスワードの無い
    設定が残らないように）。
    """
    current = store.get(user.email)
    used_export = current.get("drive_export_enabled") or current.get("drive_export")
    if current.get("removed"):
        pass  # もう消してある（片付けを待っている）
    elif (used_export and jobs.drive_export_job_name()) or drive_export_job.all_folders(current):
        # フォルダのフィールドは、書き出しのジョブが同時に書いたものも残す。
        store.replace_keeping_folders(user.email, {"removed": True, "removed_at": datetime.now(UTC)}, create=False)
    else:
        store.delete(user.email)
    passwords.delete(user.email)
    return _view({})


@router.post("/approve")
def approve_delete(body: dict = Body(default={}), user: User = Depends(require_internal_user)):
    """前回のコピーで対象にした日付より前のメールの削除を承認し、削除のジョブを起動する。

    ジョブを起動できなくても承認は残す（画面のボタンは承認済みでも押せるので、もう一度
    押せば起動し直す）。削除のジョブは、承認された利用者の分だけを、Gmail で確かめ直して
    から IMAP のゴミ箱へ移す。削除のジョブが無い環境（PR プレビュー・ローカル）では、
    動かない承認を残さないよう、承認しない。
    """
    if not jobs.delete_job_name():
        raise ToolError("この環境には削除のジョブが無いので、削除は承認できません。", 409)
    settings = store.get(user.email)
    copy = settings.get("copy") or {}
    if not copy.get("finished_at") or not copy.get("cutoff"):
        raise ToolError("まだコピーが終わっていないので、削除を承認できません。", 409)
    if copy.get("error"):
        raise ToolError("前回のコピーが失敗したので、削除を承認できません。", 409)
    # 画面で確かめた日付と、いま承認する日付が同じこと（画面を開いている間にコピーが動くと、
    # 境目が新しくなり、確かめたより多くのメールを消してしまう）。
    if body.get("cutoff") != copy["cutoff"]:
        raise ToolError("画面を開いている間にコピーが動きました。読み込み直して、日付を確かめてから承認してください。", 409)
    store.merge(
        user.email,
        # incomplete を下ろすのは、時間切れの続きを待っている表示に戻すため。
        {"delete": {"approved_cutoff": copy["cutoff"], "approved_at": datetime.now().astimezone(), "incomplete": False}},
    )
    jobs.start_delete_job()
    return _view(store.get(user.email))


@router.post("/dry-run")
def request_dry_run(user: User = Depends(require_internal_user)):
    """ドライランを依頼し、そのジョブを起動する。

    ジョブは IMAP と Gmail を読むだけで、何も書き込まない（app/mail_archive/dry_run_job.py）。
    起動できなくても依頼は残す（もう一度押せば起動し直す）。ジョブが無い環境（PR プレビュー・
    ローカル）では依頼しない。
    """
    if not jobs.dry_run_job_name():
        raise ToolError("この環境にはドライランのジョブがありません。", 409)
    settings = store.get(user.email)
    if not settings.get("password_set") or not settings.get("folders"):
        raise ToolError("先に設定を保存してください。", 409)
    store.merge(user.email, {"dry_run": {"pending": True, "requested_at": datetime.now().astimezone()}})
    jobs.start_dry_run_job()
    return _view(store.get(user.email))


TOOL = Tool(
    id=TOOL_ID,
    name="メールの取り込み",
    router=router,
)
