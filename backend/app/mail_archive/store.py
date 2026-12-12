"""利用者ごとの設定と前回の結果、処理中の印（Firestore）。

共有設定（settings_store）と同じチャンネルの下に、利用者ごとのドキュメントを置く:

  <チャンネル>/mail_archive/<メールアドレス>
    { host, username, folders, trash_folder, available_folders, age_days,
      interval_weeks, delete_mode, password_set, copy: {...}, delete: {...},
      drive_export_enabled, drive_export_folder_id, drive_export: {...} }

  <チャンネル>/mail_archive_locks/<メールアドレス>
    { kind: "copy" | "delete", until: <期限>, token: <取った実行の印> }   処理中の印（下の acquire）

IMAP のパスワードはここには置かない（passwords.py）。取り込んだメールの一覧も
置かない（Gmail の中だけで判定する。docs/tools/imap-gmail-archive.md）。

画面からの書き込みは merge（指定したフィールドだけを書く）にする。ジョブが書く前回の
結果と、互いのフィールドを消さないようにするため。ジョブは update_existing で書く
（処理中に利用者が設定を消していたら、書かない。merge だとドキュメントを作り直してしまう）。
"""

import uuid

from datetime import UTC, datetime, timedelta

from google.api_core import exceptions as google_exceptions

from .. import settings_store

_USERS = "mail_archive"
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

