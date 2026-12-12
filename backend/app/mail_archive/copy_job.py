"""コピーのジョブ（python -m app.mail_archive.copy_job）。

Cloud Scheduler が週に 1 回起動する。設定のある利用者のうち、前回のコピーから
設定の間隔（既定 4 週）がたった人（前回が途中で終わった人は間隔を待たずに）について:

  1. 設定したフォルダを読み取り専用で開き、「今日 − 何日」より古いメールのヘッダーを読む
  2. Gmail を新しいほうから、そのいちばん古い Date まで読んで照合キーを集める
  3. Gmail に無いものだけを、元のメールのまま insert する（送信済みは SENT を付ける）

IMAP 側には手を付けない。削除を「コピーの直後に自動」にした人は、終わったら承認済みに
し、全員を処理した後で削除のジョブを起動する（削除は別のジョブ・別の権限）。

Gmail を読む間（初回は何十分にもなる）IMAP の接続は黙ったままになり、サーバーに
切られうるので、ヘッダーを読んだら一度閉じ、取り込む前につなぎ直す。
"""

import sys
import time
from collections import defaultdict
from datetime import UTC, datetime, timedelta

from ..errors import PortalError
from . import common, gmail, imap, jobs, matching, passwords, store

DEFAULT_AGE_DAYS = 30
DEFAULT_INTERVAL_WEEKS = 4


def _now() -> datetime:
    return datetime.now(UTC)


_PROGRESS_EVERY = 100  # 何通ごとに進み具合をログに出すか


def not_due_reason(settings: dict, now: datetime) -> str | None:
    """今回コピーしない理由（ログに出す）。コピーするときは None。"""
    if not settings.get("password_set") or not settings.get("folders"):
        return "パスワードかフォルダが未設定なので飛ばします"
    copy = settings.get("copy") or {}
    if copy.get("incomplete") or copy.get("error"):
        # 途中で終わった・失敗した人は、間隔を待たずに次の回でやり直す。
        return None
    finished = copy.get("finished_at")
    if not finished:
        return None
    weeks = settings.get("interval_weeks") or DEFAULT_INTERVAL_WEEKS
    # Scheduler の起動時刻は少しずれるので、1 日の余裕をみる。
    next_run = finished + timedelta(weeks=weeks) - timedelta(days=1)
    if now >= next_run:
        return None
    return (
        f"前回のコピー（{_day(finished)}）から {weeks} 週たっていないので飛ばします"
        f"（{_day(next_run)} 以降の回で処理します）"
    )


def _day(moment: datetime) -> str:
    return moment.astimezone(common.TOKYO).strftime("%Y-%m-%d")


def is_due(settings: dict, now: datetime) -> bool:
    return not_due_reason(settings, now) is None


def labels_for(candidate: common.Candidate) -> list[str]:
    labels = ["SENT"] if candidate.folder.get("kind") == "sent" else []
    flags = {f.lower() for f in candidate.message.flags}
    if "\\seen" not in flags:
        labels.append("UNREAD")
    if "\\flagged" in flags:
        labels.append("STARRED")
    return labels


def copy_user(email: str, settings: dict, now: datetime, deadline: float) -> dict:
    """1 人分をコピーし、前回の結果（Firestore の copy）を返す。"""
    age = settings.get("age_days") or DEFAULT_AGE_DAYS
    cutoff = now.astimezone(common.TOKYO).date() - timedelta(days=age)
    status = {
        "started_at": now,
        "finished_at": None,
        "cutoff": cutoff.isoformat(),
        "incomplete": False,
        "copied": 0,
        "already": 0,
        "no_message_id": 0,
        "failed": 0,
        "failures": [],
        "error": None,
    }
    try:
        _copy(email, settings, cutoff, deadline, status)
    except gmail.OutOfTime:
        status["incomplete"] = True
    except Exception as e:  # IMAP の接続切れ・ネットワーク・代理トークンなども、この人の失敗として残す
        status["error"] = common.error_text(e)
    status["finished_at"] = _now()
    return status


def _copy(email, settings, cutoff, deadline, status):
    password = passwords.read_password(email)
    mailbox = imap.connect(settings["host"], settings["username"], password)
    validity = {}
    try:
        candidates = common.collect(mailbox, settings["folders"], cutoff, readonly=True, validity=validity)
    finally:
        mailbox.logout()
    keyed = [c for c in candidates if c.message.key is not None]
    for candidate in candidates:
        if candidate.message.key is None:
            status["no_message_id"] += 1
            _note(status, common.issue(candidate, "Message-ID が無いので取り込みませんでした"))
    if not keyed:
        return
    session = gmail.session(email, gmail.COPY_SCOPES)
    by_key = common.index(gmail.scan(session, common.oldest_epoch(keyed), deadline))
    common.report_sizes(by_key, keyed)
    pending = [c for c in keyed if common.find(by_key, c.message, include_trashed=True) is None]
    status["already"] += len(keyed) - len(pending)
    print(f"  Gmail にあるもの {status['already']} 通、コピーするもの {len(pending)} 通")
    if not pending:
        return
    mailbox = imap.connect(settings["host"], settings["username"], password)
    try:
        _insert(mailbox, session, pending, validity, deadline, status)
    finally:
        mailbox.logout()


def _insert(mailbox, session, pending, validity, deadline, status):
    inserted = defaultdict(list)  # 照合キー -> この回に取り込んだメールの大きさ
    opened = None
    renumbered = set()  # つなぎ直した後に UID が振り直されていたフォルダ
    start = (status["copied"], status["failed"], status["already"])

    def progress(done):
        copied, failed, already = (status[k] - s for k, s in zip(("copied", "failed", "already"), start))
        print(f"  コピー: {done}/{len(pending)} 通（取り込み {copied}、失敗 {failed}、重複 {already}）")

    for done, candidate in enumerate(pending):
        if time.monotonic() > deadline:
            status["incomplete"] = True
            progress(done)
            print("  1 回の実行の時間を使い切ったので、残りは次の回にコピーします")
            return
        if done and done % _PROGRESS_EVERY == 0:
            progress(done)
        message = candidate.message
        # IMAP に同じメールが 2 通あれば（同じフォルダの重複など）、1 通だけ取り込む。
        # 照合キーが同じでも大きさが違えば別のメールとして取り込む（common.find と同じ規則）。
        if any(matching.sizes_match(message.size, size) for size in inserted[message.key]):
            status["already"] += 1
            continue
        name = candidate.folder["name"]
        try:
            if opened != name and name not in renumbered:
                # ヘッダーを読んだ後に UID が振り直されていたら、別のメールを取り込まないよう、
                # そのフォルダは取り込まない（次の回に読み直す）。
                if mailbox.open(name, readonly=True) != validity[name]:
                    renumbered.add(name)
                    status["incomplete"] = True  # 間隔を待たずに、次の回に読み直す
                opened = name
            if name in renumbered:
                raise imap.ImapError("フォルダの UID が振り直されたので、次の回に取り込みます")
            raw = mailbox.fetch_raw(message.uid)
            gmail.insert(session, raw, labels_for(candidate))
        except PortalError as e:
            status["failed"] += 1
            _note(status, common.issue(candidate, str(e)))
            continue
        inserted[message.key].append(message.size)
        status["copied"] += 1
    progress(len(pending))


def _note(status: dict, issue: dict):
    if len(status["failures"]) < common.MAX_ISSUES:
        status["failures"].append(issue)


def run() -> int:
    """設定のある利用者を順に処理する。終了コード（0）を返す。"""
    deadline = time.monotonic() + common.time_budget_seconds()
    auto_delete = False
    for email, listed in store.list_users():
        reason = not_due_reason(listed, _now())
        if reason:
            print(f"{email}: {reason}")
            continue
        if time.monotonic() > deadline:
            print(f"{email}: 1 回の実行の時間を使い切ったので、次の回に回します")
            continue
        token = store.acquire(email, "copy", minutes=common.lock_minutes())
        if not token:
            print(f"{email}: ほかの実行が処理中なので飛ばします")
            continue
        print(f"{email}: コピーを始めます")
        try:
            # 一覧を読んだ後に設定が変わった・消された場合に備え、印を取ってから読み直す。
            settings = store.get(email)
            now = _now()
            reason = not_due_reason(settings, now)
            if reason:
                print(f"{email}: {reason}")
                continue
            # 画面に「コピーしています」と出し、終わるまで削除を承認させない（前回の件数は残す）。
            # ジョブが落ちて finished_at が None のまま残っても、is_due は次の回に拾う。
            store.update_existing(email, {"copy.started_at": now, "copy.finished_at": None})
            status = copy_user(email, settings, now, deadline)
            update = {"copy": status}
            approve = settings.get("delete_mode") == "auto" and not status["error"]
            if approve:
                update["delete.approved_cutoff"] = status["cutoff"]
                update["delete.approved_at"] = _now()
                update["delete.incomplete"] = False
            if not store.update_existing(email, update):
                print(f"{email}: 処理中に設定が消されたので、結果を書きませんでした")
                continue
            auto_delete = auto_delete or approve
            print(
                f"{email}: copied={status['copied']} already={status['already']} "
                f"failed={status['failed']} incomplete={status['incomplete']} error={status['error']}"
            )
        finally:
            store.release(email, token)
    if auto_delete:
        try:
            jobs.start_delete_job()
        except PortalError as e:
            print(f"削除のジョブを起動できませんでした: {e}")
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(common.run_main(run))
