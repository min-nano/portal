"""削除のジョブ（python -m app.mail_archive.delete_job）。

画面の承認ボタンか、コピーのジョブ（削除を「コピーの直後に自動」にした利用者が
いたとき）が起動する。Firestore で削除が承認されている利用者だけを処理し、承認した
日付の境目より前のメールのうち、次を**すべて**満たすものだけを IMAP のゴミ箱へ移す:

  1. Gmail に照合キー（Message-ID・Date・From・Subject）が同じで大きさもほぼ同じ
     メールがあり、それがゴミ箱・迷惑メールに入っていない
  2. IMAP のメールに Message-ID がある

コピーの結果は当てにせず、ここで Gmail を読み直して確かめる。Gmail のスコープは
gmail.metadata だけ（メールを足せない）。消すのはゴミ箱へ移すだけで、完全に消す
口は持たない（imap.Mailbox.move_to_trash）。

コピーのジョブと同じく、Gmail を読む間に IMAP の接続が切られうるので、ヘッダーを
読んだら一度閉じ、移す前につなぎ直す（UID が同じメールを指していることは
UIDVALIDITY で確かめる）。1 回の実行の時間を使い切ったら残りは移さず、承認を
残して次の起動（承認ボタンか、自動のときは次のコピーの後）に回す。
"""

import sys
import time
from datetime import UTC, date, datetime

from ..errors import PortalError
from . import common, gmail, imap, passwords, store

_MOVE_CHUNK = 100


def _now() -> datetime:
    return datetime.now(UTC)


def trash_folder(mailbox: imap.Mailbox, settings: dict) -> str:
    if settings.get("trash_folder"):
        return settings["trash_folder"]
    for folder in mailbox.folders():
        if folder.special == "\\Trash":
            return folder.name
    raise imap.ImapError("IMAP のゴミ箱のフォルダが見つからないので、何も移しませんでした。", 409)


def delete_user(email: str, settings: dict, cutoff: date, deadline: float) -> dict:
    status = {
        "finished_at": None,
        "cutoff": cutoff.isoformat(),
        "incomplete": False,
        "moved": 0,
        "skipped": 0,
        "skips": [],
        "error": None,
    }
    try:
        _delete(email, settings, cutoff, deadline, status)
    except gmail.OutOfTime:
        status["incomplete"] = True
    except Exception as e:  # IMAP の接続切れ・ネットワーク・代理トークンなども、この人の失敗として残す
        status["error"] = common.error_text(e)
    status["finished_at"] = _now()
    return status


def _delete(email, settings, cutoff, deadline, status):
    password = passwords.read_password(email)
    folders = settings["folders"]
    validity = {}
    mailbox = imap.connect(settings["host"], settings["username"], password)
    try:
        trash = trash_folder(mailbox, settings)
        candidates = common.collect(mailbox, folders, cutoff, readonly=True, validity=validity)
    finally:
        mailbox.logout()
    keyed = [c for c in candidates if c.message.key is not None]
    by_key = {}
    if keyed:
        session = gmail.session(email, gmail.DELETE_SCOPES)
        by_key = common.index(gmail.scan(session, common.oldest_epoch(keyed), deadline))
        common.report_sizes(by_key, keyed)

    movable = {}
    for candidate in candidates:
        reason = _reason_to_keep(by_key, candidate.message)
        if reason:
            _skip(status, candidate, reason)
        else:
            movable.setdefault(candidate.folder["name"], []).append(candidate)
    print(f"  ゴミ箱へ移すもの {sum(len(m) for m in movable.values())} 通、残すもの {status['skipped']} 通")
    if not movable:
        return
    mailbox = imap.connect(settings["host"], settings["username"], password)
    try:
        _move(mailbox, movable, validity, trash, deadline, status)
    finally:
        mailbox.logout()


def _move(mailbox, movable, validity, trash, deadline, status):
    for name, mine in movable.items():
        label = mine[0].folder.get("label") or name
        # 確かめた後に UID が別のメールを指していないよう、UIDVALIDITY を確かめ直す。
        if mailbox.open(name, readonly=False) != validity[name]:
            print(f"  フォルダ「{label}」: UID が振り直されていたので移しません")
            for candidate in mine:
                _skip(status, candidate, "フォルダの UID が振り直されたので移しませんでした")
            continue
        moved = 0
        for start in range(0, len(mine), _MOVE_CHUNK):
            if time.monotonic() > deadline:
                status["incomplete"] = True
                print("  1 回の実行の時間を使い切ったので、残りは次の回に移します")
                return
            chunk = mine[start : start + _MOVE_CHUNK]
            try:
                mailbox.move_to_trash([c.message.uid for c in chunk], trash)
            except PortalError as e:
                for candidate in chunk:
                    _skip(status, candidate, str(e))
                print(f"  フォルダ「{label}」: {len(chunk)} 通を移せませんでした（{e}）")
                continue
            status["moved"] += len(chunk)
            moved += len(chunk)
            print(f"  フォルダ「{label}」: {start + len(chunk)}/{len(mine)} 通を確かめ、{moved} 通を移しました")


def _reason_to_keep(by_key, message) -> str | None:
    if message.key is None:
        return "Message-ID が無いので移しませんでした"
    found = common.find(by_key, message, include_trashed=True)
    if found is None:
        return "Gmail に見つからないので移しませんでした"
    if common.find(by_key, message, include_trashed=False) is None:
        return "Gmail ではゴミ箱か迷惑メールに入っているので移しませんでした"
    return None


def _skip(status: dict, candidate, reason: str):
    status["skipped"] += 1
    if len(status["skips"]) < common.MAX_ISSUES:
        status["skips"].append(common.issue(candidate, reason))


def _approved(settings: dict) -> str | None:
    if not settings.get("folders"):
        return None
    return (settings.get("delete") or {}).get("approved_cutoff") or None


def run() -> int:
    deadline = time.monotonic() + common.time_budget_seconds()
    for email, listed in store.list_users():
        if not _approved(listed):
            continue
        if time.monotonic() > deadline:
            print(f"{email}: 1 回の実行の時間を使い切ったので、次の起動に回します")
            continue
        token = store.acquire(email, "delete", minutes=common.lock_minutes())
        if not token:
            print(f"{email}: ほかの実行が処理中なので飛ばします")
            continue
        print(f"{email}: 削除を始めます")
        try:
            # 一覧を読んだ後に承認や設定が変わった・消された場合に備え、印を取ってから読み直す。
            settings = store.get(email)
            approved = _approved(settings)
            if not approved:
                continue
            status = delete_user(email, settings, date.fromisoformat(approved), deadline)
            update = {f"delete.{name}": value for name, value in status.items()}
            # 承認を使い切る（次の承認まで動かない）。途中で終わったときは残して続きに回す。
            # 処理中に別の承認（新しい日付）が入っていれば、それは消さない。
            if not status["incomplete"] and _approved(store.get(email)) == approved:
                update["delete.approved_cutoff"] = None
            if not store.update_existing(email, update):
                print(f"{email}: 処理中に設定が消されたので、結果を書きませんでした")
                continue
            print(f"{email}: moved={status['moved']} skipped={status['skipped']} error={status['error']}")
        finally:
            store.release(email, token)
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(common.run_main(run))
