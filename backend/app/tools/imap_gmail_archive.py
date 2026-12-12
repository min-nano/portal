"""IMAP メール取り込みツールの API（/api/tools/imap-gmail-archive/**）。

IMAP（iCloud メールなど）の送信済みとアーカイブのメールを、本人の Gmail へ移すツールの、
**利用者ごとの設定**の画面とのやり取りだけを持つ。実際のコピーと削除は 2 つの
Cloud Run ジョブが行う（app/mail_archive/。設計は docs/tools/imap-gmail-archive.md）。

  GET    /settings    設定と前回の結果
  POST   /connection  IMAP にログインできるか確かめ、フォルダの一覧を返す（保存しない）
  PUT    /settings    設定を保存する。パスワードは Secret Manager へ（書けるが、読めない）
  DELETE /settings    設定とパスワードを消す
  POST   /approve     前回のコピーの分の削除を承認し、削除のジョブを起動する

設定はいつもサインインした本人の分だけを読み書きする（URL や本文で人を選ばない）。
保存した後のパスワードは、portal-api には読めない（Secret Manager の版を読む権限を
持たない）。画面にも返さない。
"""

from datetime import date, datetime

from fastapi import Body, Depends

from .. import portal_sdk
from ..clerk_auth import User
from ..mail_archive import imap, jobs, passwords, store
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


def _jsonable(value):
    if isinstance(value, datetime | date):
        return value.isoformat()
    if isinstance(value, dict):
        return {k: _jsonable(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_jsonable(v) for v in value]
    return value


def _view(settings: dict) -> dict:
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
        "deleteJobAvailable": bool(jobs.delete_job_name()),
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


def _list_folders(host: str, username: str, password: str) -> list[dict]:
    mailbox = imap.connect(host, username, password)
    try:
        return _folder_views(mailbox.folders())
    finally:
        mailbox.logout()


@router.get("/settings")
def get_settings(user: User = Depends(require_internal_user)):
    return _view(store.get(user.email))


@router.post("/connection")
def check_connection(body: dict = Body(default={}), user: User = Depends(require_internal_user)):
    """入力の内容で IMAP にログインし、フォルダの一覧を返す。何も保存しない。"""
    host = imap.validate_host(_text(body, "host", "IMAP サーバー"))
    username = _text(body, "username", "ユーザー名")
    password = _password(body)
    if not password:
        raise ToolError("アプリ用パスワードを入れてください。")
    return {"folders": _list_folders(host, username, password)}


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
        "password_set": True,
    }
    store.merge(user.email, values)
    return _view({**current, **values})


@router.delete("/settings")
def delete_settings(user: User = Depends(require_internal_user)):
    passwords.delete(user.email)
    store.delete(user.email)
    return _view({})


@router.post("/approve")
def approve_delete(user: User = Depends(require_internal_user)):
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
    store.merge(
        user.email,
        # incomplete を下ろすのは、時間切れの続きを待っている表示に戻すため。
        {"delete": {"approved_cutoff": copy["cutoff"], "approved_at": datetime.now().astimezone(), "incomplete": False}},
    )
    jobs.start_delete_job()
    return _view(store.get(user.email))


TOOL = Tool(
    id=TOOL_ID,
    name="メールの取り込み",
    router=router,
)
