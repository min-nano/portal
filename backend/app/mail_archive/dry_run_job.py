"""ドライランのジョブ（python -m app.mail_archive.dry_run_job）。

画面のドライランのボタン（portal-api）が起動する。依頼のある利用者だけについて、
コピーのジョブと同じように IMAP のヘッダーと Gmail を読んで突き合わせ、

  * コピーする予定のメール（Gmail に無いもの）の件数と一覧（最大 100 件）
  * Gmail に既にあるメールの件数と、そのうち Gmail でゴミ箱・迷惑メールに入っていない件数
    （削除の対象になりうるもの。実際に移すのは、承認した日付の境目より前のものだけ）

を前回の結果（Firestore の dry_run）に残す。**何も書き込まない**: Gmail に insert せず、
IMAP は読み取り専用（EXAMINE）でしか開かない。

サービスアカウントは削除のジョブのもの（Gmail は gmail.metadata だけ）を使い、
メールを足す権限を持たない。
"""

import sys
import time
from collections import defaultdict
from datetime import UTC, datetime, timedelta

from . import common, copy_job, gmail, imap, matching, passwords, store

_PASSES = 3


def _now() -> datetime:
    return datetime.now(UTC)


def pending(settings: dict) -> bool:
    if not settings.get("password_set") or not settings.get("folders"):
        return False
    return bool((settings.get("dry_run") or {}).get("pending"))


def dry_run_user(email: str, settings: dict, now: datetime, deadline: float) -> dict:
    age = settings.get("age_days") or copy_job.DEFAULT_AGE_DAYS
    cutoff = now.astimezone(common.TOKYO).date() - timedelta(days=age)
    status = {
        "pending": False,
        "started_at": now,
        "finished_at": None,
        "cutoff": cutoff.isoformat(),
        "incomplete": False,
        "to_copy": 0,
        "already": 0,
        "deletable": 0,
        "no_message_id": 0,
        "copies": [],
        "error": None,
    }
    try:
        _dry_run(email, settings, cutoff, deadline, status)
    except gmail.OutOfTime:
        status["incomplete"] = True
    except Exception as e:  # IMAP の接続切れ・ネットワーク・代理トークンなども、この人の失敗として残す
        status["error"] = common.error_text(e)
    status["finished_at"] = _now()
    return status


def _dry_run(email, settings, cutoff, deadline, status):
    password = passwords.read_password(email)
    mailbox = imap.connect(settings["host"], settings["username"], password)
    try:
        candidates = common.collect(mailbox, settings["folders"], cutoff, readonly=True)
    finally:
        mailbox.logout()
    keyed = [c for c in candidates if c.message.key is not None]
    status["no_message_id"] = len(candidates) - len(keyed)
    if not keyed:
        return
    session = gmail.session(email, gmail.DELETE_SCOPES)
    by_key = common.index(gmail.scan(session, common.oldest_epoch(keyed), deadline))
    common.report_sizes(by_key, keyed)
    planned = defaultdict(list)  # コピーのジョブと同じく、IMAP の同じメールは 1 通だけ数える
    for candidate in keyed:
        message = candidate.message
        if common.find(by_key, message, include_trashed=True) is not None:
            status["already"] += 1
            if common.find(by_key, message, include_trashed=False) is not None:
                status["deletable"] += 1
            continue
        if any(matching.sizes_match(message.size, size) for size in planned[message.key]):
            status["already"] += 1
            continue
        planned[message.key].append(message.size)
        status["to_copy"] += 1
        if len(status["copies"]) < common.MAX_ISSUES:
            status["copies"].append(common.issue(candidate, ""))


def run() -> int:
    deadline = time.monotonic() + common.time_budget_seconds()
    # 数えている間にもう一度押された依頼は、ほかに起動するものが無いので、この実行の中で
    # 数え直す（何度も押され続けても終わるよう、回数に上限を設ける）。
    for _ in range(_PASSES):
        if not _run_once(deadline):
            break
    return 0


def _run_once(deadline: float) -> bool:
    """依頼のある利用者を 1 巡する。処理中にもう一度押された依頼を残したら True。"""
    again = False
    for email, listed in store.list_users():
        if not pending(listed):
            continue
        if time.monotonic() > deadline:
            print(f"{email}: 1 回の実行の時間を使い切ったので、次の起動に回します")
            continue
        token = store.acquire(email, "dry-run", minutes=common.lock_minutes())
        if not token:
            print(f"{email}: ほかの実行が処理中なので飛ばします（依頼は残します）")
            continue
        print(f"{email}: ドライランを始めます")
        try:
            settings = store.get(email)  # 印を取ってから読み直す
            if not pending(settings):
                continue
            requested = (settings.get("dry_run") or {}).get("requested_at")
            status = dry_run_user(email, settings, _now(), deadline)
            status["requested_at"] = requested
            # 処理中にもう一度押されていたら、その依頼は残す（次の起動で数え直す）。
            latest = (store.get(email).get("dry_run") or {}).get("requested_at")
            if latest != requested:
                status["pending"] = True
                status["requested_at"] = latest
            if not store.update_existing(email, {"dry_run": status}):
                print(f"{email}: 処理中に設定が消されたので、結果を書きませんでした")
                continue
            again = again or status["pending"]
            print(
                f"{email}: to_copy={status['to_copy']} already={status['already']} "
                f"deletable={status['deletable']} error={status['error']}"
            )
        finally:
            store.release(email, token)
    return again


if __name__ == "__main__":  # pragma: no cover
    sys.exit(common.run_main(run))
