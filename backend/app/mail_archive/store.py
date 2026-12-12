"""利用者ごとの設定と前回の結果、処理中の印（Firestore）。

共有設定（settings_store）と同じチャンネルの下に、利用者ごとのドキュメントを置く:

  <チャンネル>/mail_archive/<メールアドレス>
    { host, username, folders, trash_folder, available_folders, age_days,
      interval_weeks, delete_mode, password_set, copy: {...}, delete: {...},
      drive_export_enabled, drive_export_target: {id, name}|None, drive_export_folder_id, drive_export_folder_default,
      drive_export_folder_drive, drive_export_old_folders: [{id, default, drive}],
      drive_export: {...}, removed, removed_at }
    設定を消したとき、書き出したファイルが Drive に残っていそうなら（書き出しを使っていた人も）、
    フォルダのフィールドと removed: true（と消した時刻）だけを残す（書き出しのジョブが古いファイルを消し終えたら、
    delete_if_removed で消す）。

  <チャンネル>/mail_archive_locks/<メールアドレス>
    { kind: "copy" | "delete", until: <期限>, token: <取った実行の印> }   処理中の印（下の acquire）

IMAP のパスワードはここには置かない（passwords.py）。取り込んだメールの一覧も
置かない（Gmail の中だけで判定する。docs/tools/imap-gmail-archive.md）。

画面からの書き込みは merge（指定したフィールドだけを書く）にする。ジョブが書く前回の
結果と、互いのフィールドを消さないようにするため。ジョブは update_existing で書く
（処理中に利用者が設定を消していたら、書かない。merge だとドキュメントを作り直してしまう）。
"""

import time
import uuid

from datetime import UTC, datetime, timedelta

from google.api_core import exceptions as google_exceptions
from google.cloud import firestore

from .. import settings_store

_USERS = "mail_archive"
# 書き出しのジョブが書く、書き出し先のフォルダのフィールド（ジョブのファイルが残っているかもしれない場所）。
FOLDER_FIELDS = (
    "drive_export_folder_id",
    "drive_export_folder_default",
    "drive_export_folder_drive",
    "drive_export_old_folders",
)
_REPLACE_TRIES = 5
_LOCKS = "mail_archive_locks"

# この実行が持っている（取ろうとしている）印。終了の合図（SIGTERM）を受けたときに、後片付け
# （IMAP の LOGOUT など、待たされうる）より先に外せるよう覚えておく（release_all）。
_held: dict[str, str] = {}


def _user_path(collection: str, email: str) -> str:
    # メールアドレスはドキュメント ID になる。"/" が入るとパスの区切りになって
    # しまうので弾く（Workspace のアドレスには入らない）。
    if not email or "/" in email:
        raise settings_store.SettingsError(f"メールアドレスが正しくありません: {email!r}", 400)
    return f"{settings_store._channel_path()}/{collection}/{email}"


def get(email: str) -> dict:
    return settings_store._get(_user_path(_USERS, email))


def merge(email: str, values: dict) -> None:
    path = _user_path(_USERS, email)
    try:
        settings_store._client().document(path).set(values, merge=True)
    except Exception as e:
        raise settings_store._wrap_error(e) from e


def replace_keeping_folders(email: str, values: dict, create: bool) -> dict:
    """ドキュメントを values と、今ある書き出し先のフォルダのフィールド（FOLDER_FIELDS）だけにし、書いた中身を返す。

    フォルダのフィールドは、読んだ時点のものを書き戻さず、そのまま残す（書き出しのジョブが同時に書いた
    フォルダを消さないため）。読んでから書くまでに書き換えられたら、読み直してやり直す。ドキュメントが
    無ければ、create のときだけ作る（作らなければ {} を返す）。
    """
    client = settings_store._client()
    document = client.document(_user_path(_USERS, email))
    try:
        for attempt in range(_REPLACE_TRIES):
            if attempt:
                time.sleep(0.1 * attempt)  # 同時の書き込みが落ち着くのを少し待つ
            held = document.get()
            if not held.exists:
                if not create:
                    return {}
                try:
                    document.create(values)
                except google_exceptions.AlreadyExists:
                    continue  # 同時に作られた
                return dict(values)
            data = held.to_dict() or {}
            gone = {name: firestore.DELETE_FIELD for name in data if name not in FOLDER_FIELDS and name not in values}
            try:
                document.update({**gone, **values}, option=client.write_option(last_update_time=held.update_time))
            except (google_exceptions.FailedPrecondition, google_exceptions.NotFound):
                continue  # 読んだ後に書き換えられた・消された
            return {**{k: data[k] for k in FOLDER_FIELDS if k in data}, **values}
    except Exception as e:
        raise settings_store._wrap_error(e) from e
    raise settings_store.SettingsError("設定が同時に書き換えられています。もう一度試してください。", 409)


def delete_if_removed(email: str, removed_before: datetime) -> None:
    """設定を消した利用者（removed）の、書き出しの片付けが終わったドキュメントを消す。

    読んだ後に設定し直された・書き換えられたものは消さない（最後に書かれた時刻を条件にする）。
    removed_before より後に消したもの（removed_at）も消さない（書き出しの途中だった実行が、作ったフォルダを
    まだ書き留めるかもしれないため）。
    """
    try:
        client = settings_store._client()
        document = client.document(_user_path(_USERS, email))
        held = document.get()
        data = (held.to_dict() or {}) if held.exists else {}
        if not data.get("removed") or data.get("drive_export_folder_id") or data.get("drive_export_old_folders"):
            return
        removed_at = data.get("removed_at")
        if isinstance(removed_at, datetime) and removed_at >= removed_before:
            return
        document.delete(option=client.write_option(last_update_time=held.update_time))
    except (google_exceptions.FailedPrecondition, google_exceptions.NotFound):
        pass  # 読んだ後に書き換えられた・消された
    except Exception as e:
        raise settings_store._wrap_error(e) from e


def update_existing(email: str, values: dict) -> bool:
    """ドキュメントがあるときだけ、指定したフィールドを書き換える（"delete.moved" のような
    ドット区切りで入れ子の 1 つだけを書ける）。無ければ何もせず False。"""
    path = _user_path(_USERS, email)
    try:
        settings_store._client().document(path).update(values)
    except google_exceptions.NotFound:
        return False
    except Exception as e:
        raise settings_store._wrap_error(e) from e
    return True


def delete(email: str) -> None:
    path = _user_path(_USERS, email)
    try:
        settings_store._client().document(path).delete()
    except Exception as e:
        raise settings_store._wrap_error(e) from e


def list_users() -> list[tuple[str, dict]]:
    """設定のある利用者すべて（メールアドレスと設定）。ジョブが使う。"""
    path = f"{settings_store._channel_path()}/{_USERS}"
    try:
        snapshots = list(settings_store._client().collection(path).stream())
    except Exception as e:
        raise settings_store._wrap_error(e) from e
    return [(s.id, s.to_dict() or {}) for s in snapshots]


def _now() -> datetime:
    return datetime.now(UTC)


def acquire(email: str, kind: str, minutes: int) -> str | None:
    """処理中の印を取り、取れたらその印（release に渡す）を返す。ほかの実行が持っていれば None。

    コピーのジョブと削除のジョブ（承認ボタンからも起動する）が同じ利用者を
    同時に処理しないようにする。印は create（既にあれば失敗する）で取り、
    期限を過ぎた印（ジョブが落ちて残ったもの）は消して取り直す。消すのは、読んだ
    ときから変わっていない場合だけ（最後に書かれた時刻を条件にする）なので、2 つの
    実行が同時に期限切れの印を見つけても、片方しか取れない。
    """
    token = uuid.uuid4().hex
    # 作っている途中で終了の合図が来ても外せるよう、作る前に覚える（取れなければ忘れる）。
    _held[email] = token
    try:
        got = _acquire(email, kind, minutes, token)
    except BaseException:  # 終了の合図なら、印はもう外してある（common._terminate）
        _held.pop(email, None)
        raise
    if got is None:
        _held.pop(email, None)
    return got


def _acquire(email: str, kind: str, minutes: int, token: str) -> str | None:
    client = settings_store._client()
    document = client.document(_user_path(_LOCKS, email))
    lock = {"kind": kind, "until": _now() + timedelta(minutes=minutes), "token": token}
    try:
        document.create(lock)
        return token
    except google_exceptions.Conflict:
        pass
    held = document.get()
    if held.exists:
        until = (held.to_dict() or {}).get("until")
        if until is not None and until > _now():
            return None
        try:
            document.delete(option=client.write_option(last_update_time=held.update_time))
        except (google_exceptions.FailedPrecondition, google_exceptions.NotFound):
            return None
    try:
        document.create(lock)
    except google_exceptions.Conflict:
        return None
    return token


def release(email: str, token: str) -> None:
    """自分が取った印だけを消す（期限切れでほかの実行に取り直された印は消さない）。"""
    if _held.get(email) == token:
        del _held[email]
    client = settings_store._client()
    document = client.document(_user_path(_LOCKS, email))
    held = document.get()
    if not held.exists or (held.to_dict() or {}).get("token") != token:
        return
    try:
        document.delete(option=client.write_option(last_update_time=held.update_time))
    except (google_exceptions.FailedPrecondition, google_exceptions.NotFound):
        pass  # 読んだ後にほかの実行が取り直した・消えた印は、消さない


def release_all() -> None:
    """この実行が持っている印をすべて外す（終了の合図を受けたとき）。失敗しても続ける。"""
    for email, token in list(_held.items()):
        try:
            release(email, token)
        except Exception as e:  # 外せなかった印は期限で外れる。ほかの印は外し続ける
            print(f"{email}: 処理中の印を外せませんでした（{e}）")

