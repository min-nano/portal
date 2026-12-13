"""コピーのジョブ（copy_job.py）と削除のジョブ（delete_job.py）。

IMAP・Gmail・Secret Manager・Firestore を偽物に差し替え、何を取り込み、何を
ゴミ箱へ移し、何を残すか（特に削除の条件）を 1 つずつ確かめる。
"""

from dataclasses import replace
from datetime import UTC, date, datetime, timedelta

import pytest

from app.mail_archive import copy_job, delete_job, dry_run_job, gmail, imap, jobs, matching, passwords, store
from app.mail_archive.common import Candidate

EMAIL = "me@example.co.jp"
NOW = datetime(2026, 12, 12, 1, 0, tzinfo=UTC)  # 日本時間 12 月 12 日 10 時


def key(n, **headers):
    base = {
        "Message-ID": f"<{n}@example.com>",
        "Date": "Tue, 10 Nov 2026 09:00:00 +0900",
        "From": "t@example.com",
        "Subject": f"件名 {n}",
    }
    base.update(headers)
    return matching.key_from_headers(base)


def mail(uid, k=None, size=1000, flags=("\\Seen",)):
    return imap.Message(uid=uid, key=k, size=size, flags=frozenset(flags))


class FakeMailbox:
    def __init__(self, folders, capabilities=("UIDPLUS",), trash_special=True, validity=7):
        self.folders_data = folders  # name -> [Message]
        self.capabilities = set(capabilities)
        self.trash_special = trash_special
        self.validity = validity
        self.validity_after = None
        self.opened = []
        self.moved = []
        self.raw_fetches = []
        self.fail_raw = set()
        self.fail_move = False
        self.logged_out = False

    def folders(self):
        names = [imap.Folder(n, n, None) for n in self.folders_data]
        if self.trash_special:
            names.append(imap.Folder("Deleted Messages", "Deleted Messages", "\\Trash"))
        return names

    def open(self, name, readonly):
        self.opened.append((name, readonly))
        self.current = name
        if self.validity_after is not None and len(self.opened) > len(self.folders_data):
            return self.validity_after
        return self.validity

    def search_before(self, day):
        self.cutoff = day
        return [m.uid for m in self.folders_data[self.current]]

    def fetch_headers(self, uids):
        return [m for m in self.folders_data[self.current] if m.uid in uids]

    def fetch_raw(self, uid):
        if uid in self.fail_raw:
            raise imap.ImapError("読めません")
        self.raw_fetches.append((self.current, uid))
        return f"raw-{uid}".encode()

    def move_to_trash(self, uids, trash):
        if self.fail_move:
            raise imap.ImapError("移せません")
        self.moved.append((self.current, list(uids), trash))

    def logout(self):
        self.logged_out = True


def in_gmail(k, size=1000, labels=()):
    return gmail.GmailMessage(id=f"g-{k.message_id}", key=k, size=size, internal_ms=0, labels=frozenset(labels))


SETTINGS = {
    "host": "imap.mail.me.com",
    "username": "me@icloud.com",
    "password_set": True,
    "folders": [
        {"name": "Sent Messages", "label": "Sent Messages", "kind": "sent"},
        {"name": "Archive", "label": "Archive", "kind": "archive"},
    ],
    "age_days": 30,
    "interval_weeks": 4,
    "delete_mode": "manual",
}


@pytest.fixture
def world(monkeypatch):
    """偽物の世界。テストから mailbox・Gmail の中身・設定を入れて、記録を見る。"""

    class World:
        mailbox = FakeMailbox({"Sent Messages": [], "Archive": []})
        gmail_messages = []
        inserted = []
        scans = []
        sessions = []
        users = {}
        merged = []
        locks = set()
        released = []
        started_jobs = 0
        job_error = None
        password_error = None
        scan_out_of_time = False
        markers = []

    w = World()

    def read_password(email):
        if w.password_error:
            raise passwords.SecretError(w.password_error, 404)
        return "app-pass"

    monkeypatch.setattr(passwords, "read_password", read_password)
    monkeypatch.setattr(imap, "connect", lambda host, user, pw: w.mailbox)
    monkeypatch.setattr(gmail, "session", lambda email, scopes: w.sessions.append(scopes) or "session")

    def scan(session, oldest, deadline):
        w.scans.append(oldest)
        if w.scan_out_of_time:
            raise gmail.OutOfTime()
        return list(w.gmail_messages)

    monkeypatch.setattr(gmail, "scan", scan)

    def insert(session, raw, labels):
        if raw == b"raw-99":
            raise gmail.GmailError("大きすぎます")
        w.inserted.append((raw, labels))
        return "new"

    monkeypatch.setattr(gmail, "insert", insert)
    monkeypatch.setattr(store, "list_users", lambda: list(w.users.items()))
    monkeypatch.setattr(store, "get", lambda email: dict(w.users.get(email, {})))

    def update_existing(email, values):
        if email not in w.users:
            return False
        if set(values) == {"copy.started_at", "copy.finished_at"}:
            w.markers.append((email, values))  # 「コピーしています」の印
            return True
        nested = {}
        for name, value in values.items():
            if "." in name:
                parent, leaf = name.split(".", 1)
                nested.setdefault(parent, {})[leaf] = value
            else:
                nested[name] = value
        w.merged.append((email, nested))
        return True

    monkeypatch.setattr(store, "update_existing", update_existing)

    def acquire(email, kind, minutes):
        assert minutes > 7 * 60  # タスクの時間の上限より長い
        if email in w.locks:
            return None
        w.locks.add(email)
        return f"token-{email}"

    def release(email, token):
        assert token == f"token-{email}"
        w.locks.discard(email)
        w.released.append(email)

    monkeypatch.setattr(store, "acquire", acquire)
    monkeypatch.setattr(store, "release", release)

    def start_delete_job():
        if w.job_error:
            raise jobs.JobError(w.job_error)
        w.started_jobs += 1

    monkeypatch.setattr(jobs, "start_delete_job", start_delete_job)
    monkeypatch.setattr(copy_job, "_now", lambda: NOW)
    monkeypatch.setattr(delete_job, "_now", lambda: NOW)
    monkeypatch.setattr(dry_run_job, "_now", lambda: NOW)
    return w


def test_now_is_aware_utc():
    for module in (copy_job, delete_job, dry_run_job):
        assert module._now().tzinfo is UTC


# --- コピー --------------------------------------------------------------------


def test_is_due_follows_the_interval_and_incomplete_runs():
    assert copy_job.is_due(SETTINGS, NOW)  # まだ一度もコピーしていない
    assert not copy_job.is_due({**SETTINGS, "password_set": False}, NOW)
    assert not copy_job.is_due({**SETTINGS, "folders": []}, NOW)
    recent = {**SETTINGS, "copy": {"finished_at": NOW - timedelta(days=20)}}
    assert not copy_job.is_due(recent, NOW)
    assert copy_job.is_due({**recent, "copy": {**recent["copy"], "incomplete": True}}, NOW)
    assert copy_job.is_due({**recent, "copy": {"finished_at": NOW - timedelta(days=27)}}, NOW)  # 1 日の余裕
    weekly = {**recent, "interval_weeks": 1}
    assert copy_job.is_due(weekly, NOW)
    assert copy_job.is_due({**SETTINGS, "interval_weeks": None, "copy": {"finished_at": NOW - timedelta(weeks=5)}}, NOW)


def test_labels_follow_the_folder_and_the_imap_flags():
    sent = SETTINGS["folders"][0]
    archive = SETTINGS["folders"][1]
    assert copy_job.labels_for(Candidate(sent, mail(1))) == ["SENT"]
    assert copy_job.labels_for(Candidate(archive, mail(1, flags=()))) == ["UNREAD"]
    assert copy_job.labels_for(Candidate(archive, mail(1, flags=("\\Seen", "\\Flagged")))) == ["STARRED"]


def test_copy_inserts_only_what_gmail_does_not_have(world):
    a, b, c, d = key("a"), key("b"), key("c"), key("d")
    world.mailbox = FakeMailbox(
        {
            "Sent Messages": [mail(1, a), mail(2, b), mail(3, None)],
            "Archive": [mail(4, c, flags=()), mail(5, d), mail(6, d), mail(7, key("a"), size=90_000)],
        }
    )
    # a はある（大きさもほぼ同じ）。b は Gmail でゴミ箱に入っているが、取り込み直さない。
    # 7 は a と同じヘッダーだが大きさが違うので、別のメールとして取り込む。
    world.gmail_messages = [in_gmail(a), in_gmail(b, labels=["TRASH"])]
    world.users = {EMAIL: SETTINGS}

    assert copy_job.run() == 0

    assert world.inserted == [(b"raw-4", ["UNREAD"]), (b"raw-5", []), (b"raw-7", [])]
    assert world.mailbox.opened[:2] == [("Sent Messages", True), ("Archive", True)]
    assert all(readonly for _, readonly in world.mailbox.opened)  # IMAP は読み取り専用でしか開かない
    assert world.mailbox.cutoff == date(2026, 11, 12)  # 日本時間の今日 − 30 日
    assert world.sessions == [gmail.COPY_SCOPES]
    assert world.scans == [matching.epoch(a)]
    assert world.mailbox.logged_out
    [(email, update)] = world.merged
    status = update["copy"]
    assert email == EMAIL and "delete" not in update  # 手動なので承認しない
    assert (status["copied"], status["already"], status["no_message_id"], status["failed"]) == (3, 3, 1, 0)
    assert status["cutoff"] == "2026-11-12"
    assert status["finished_at"] == NOW and status["error"] is None
    assert status["failures"][0]["reason"] == "Message-ID が無いので取り込みませんでした"
    assert world.released == [EMAIL]
    assert world.markers == [(EMAIL, {"copy.started_at": NOW, "copy.finished_at": None})]


def test_copy_records_failures_and_keeps_going(world, monkeypatch):
    monkeypatch.setattr(copy_job.common, "MAX_ISSUES", 1)
    world.mailbox = FakeMailbox({"Sent Messages": [mail(98, key("x")), mail(99, key("y"))], "Archive": []})
    world.mailbox.fail_raw = {98}
    world.users = {EMAIL: SETTINGS}
    copy_job.run()
    status = world.merged[0][1]["copy"]
    assert status["failed"] == 2 and status["copied"] == 0
    assert [f["reason"] for f in status["failures"]] == ["読めません"]  # 上限で切る


def test_copy_stops_at_the_deadline_and_continues_next_time(world, monkeypatch, capsys):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a")), mail(2, key("b"))], "Archive": []})
    world.users = {EMAIL: SETTINGS}
    ticks = iter([0, 0, 0, 10**9])  # 実行の始め・利用者の前・1 通目・2 通目
    monkeypatch.setattr(copy_job.time, "monotonic", lambda: next(ticks))
    copy_job.run()
    status = world.merged[0][1]["copy"]
    assert status["incomplete"] and status["copied"] == 1
    out = capsys.readouterr().out
    assert "コピー: 1/2 通（取り込み 1、失敗 0、重複 0）" in out
    assert "時間を使い切ったので、残りは次の回にコピーします" in out


def test_copy_with_nothing_to_match_does_not_read_gmail(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, None)], "Archive": []})
    world.users = {EMAIL: SETTINGS}
    copy_job.run()
    assert world.scans == [] and world.sessions == []


def test_copy_errors_are_recorded_and_do_not_approve_deletion(world):
    world.password_error = "IMAP のパスワードが保存されていません。"
    world.users = {EMAIL: {**SETTINGS, "delete_mode": "auto"}}
    copy_job.run()
    [(_, update)] = world.merged
    assert update["copy"]["error"] == "IMAP のパスワードが保存されていません。"
    assert "delete" not in update and world.started_jobs == 0


def test_auto_delete_is_approved_and_the_delete_job_started_once(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []})
    world.users = {EMAIL: {**SETTINGS, "delete_mode": "auto"}, "other@example.co.jp": {**SETTINGS, "delete_mode": "auto"}}
    copy_job.run()
    assert [u["delete"]["approved_cutoff"] for _, u in world.merged] == ["2026-11-12", "2026-11-12"]
    assert world.started_jobs == 1


def test_a_failing_delete_job_start_is_only_logged(world, capsys):
    world.job_error = "起動できません"
    world.users = {EMAIL: {**SETTINGS, "delete_mode": "auto"}}
    assert copy_job.run() == 0
    assert "起動できません" in capsys.readouterr().out


def test_users_who_are_not_due_or_locked_are_skipped(world, capsys):
    world.users = {
        EMAIL: {**SETTINGS, "copy": {"finished_at": NOW}},
        "busy@example.co.jp": SETTINGS,
    }
    world.locks.add("busy@example.co.jp")
    world.users["new@example.co.jp"] = {**SETTINGS, "password_set": False}
    copy_job.run()
    assert world.merged == []
    out = capsys.readouterr().out
    assert "busy@example.co.jp: ほかの実行が処理中" in out
    assert f"{EMAIL}: 前回のコピー（2026-12-12）から 4 週たっていないので飛ばします（2027-01-08 以降の回で処理します）" in out
    assert "new@example.co.jp: パスワードかフォルダが未設定なので飛ばします" in out


# --- 削除 --------------------------------------------------------------------

APPROVED = {**SETTINGS, "delete": {"approved_cutoff": "2026-11-12"}}


def test_delete_moves_only_mails_confirmed_in_gmail(world):
    a, b, c, d, e = (key(n) for n in "abcde")
    world.mailbox = FakeMailbox(
        {
            "Sent Messages": [mail(1, a), mail(2, b), mail(3, None)],
            "Archive": [mail(4, c), mail(5, d), mail(6, e, size=50_000)],
        }
    )
    world.gmail_messages = [
        in_gmail(a),  # ある → 移す
        in_gmail(b, labels=["TRASH"]),  # Gmail でゴミ箱 → 残す
        in_gmail(replace(c, subject="違う件名")),  # ヘッダーが違う → 残す
        in_gmail(d, labels=["SPAM"]),
        in_gmail(d),  # 迷惑メールでない同じものもある → 移す
        in_gmail(e),  # 大きさが違う → 残す
    ]
    world.users = {EMAIL: APPROVED}

    assert delete_job.run() == 0

    assert world.mailbox.moved == [
        ("Sent Messages", [1], "Deleted Messages"),
        ("Archive", [5], "Deleted Messages"),
    ]
    assert world.sessions == [gmail.DELETE_SCOPES]  # Gmail に足せないスコープ
    assert world.mailbox.cutoff == date(2026, 11, 12)
    status = world.merged[0][1]["delete"]
    assert (status["moved"], status["skipped"]) == (2, 4)
    assert status["approved_cutoff"] is None  # 承認を使い切る
    assert sorted(s["reason"] for s in status["skips"]) == sorted(
        [
            "Gmail ではゴミ箱か迷惑メールに入っているので移しませんでした",
            "Message-ID が無いので移しませんでした",
            "Gmail に見つからないので移しませんでした",
            "Gmail に見つからないので移しませんでした",
        ]
    )


def test_delete_uses_the_configured_trash_folder(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []}, trash_special=False)
    world.gmail_messages = [in_gmail(key("a"))]
    world.users = {EMAIL: {**APPROVED, "trash_folder": "Trash"}}
    delete_job.run()
    assert world.mailbox.moved == [("Sent Messages", [1], "Trash")]


def test_delete_without_a_trash_folder_moves_nothing(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []}, trash_special=False)
    world.gmail_messages = [in_gmail(key("a"))]
    world.users = {EMAIL: APPROVED}
    delete_job.run()
    assert world.mailbox.moved == []
    assert "ゴミ箱のフォルダが見つからない" in world.merged[0][1]["delete"]["error"]


def test_delete_skips_a_folder_whose_uids_were_renumbered(world, capsys):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []})
    world.mailbox.validity_after = 8
    world.gmail_messages = [in_gmail(key("a"))]
    world.users = {EMAIL: APPROVED}
    delete_job.run()
    assert world.mailbox.moved == []
    assert world.merged[0][1]["delete"]["skips"][0]["reason"] == "フォルダの UID が振り直されたので移しませんでした"
    assert "フォルダ「Sent Messages」: UID が振り直されていたので移しません" in capsys.readouterr().out


def test_delete_moves_in_chunks_and_records_move_failures(world, monkeypatch, capsys):
    monkeypatch.setattr(delete_job, "_MOVE_CHUNK", 1)
    monkeypatch.setattr(delete_job.common, "MAX_ISSUES", 1)
    keys = [key(n) for n in "ab"]
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, keys[0]), mail(2, keys[1])], "Archive": []})
    world.mailbox.fail_move = True
    world.gmail_messages = [in_gmail(k) for k in keys]
    world.users = {EMAIL: APPROVED}
    delete_job.run()
    status = world.merged[0][1]["delete"]
    assert status["moved"] == 0 and status["skipped"] == 2 and len(status["skips"]) == 1
    out = capsys.readouterr().out
    assert f"{EMAIL}: 削除を始めます" in out
    assert "ゴミ箱へ移すもの 2 通、残すもの 0 通" in out
    assert "フォルダ「Sent Messages」: 1 通を移せませんでした" in out


def test_delete_with_only_unmatchable_mails_does_not_read_gmail(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, None)], "Archive": []})
    world.users = {EMAIL: APPROVED}
    delete_job.run()
    assert world.scans == [] and world.mailbox.moved == []


def test_delete_runs_only_for_approved_unlocked_users(world, capsys):
    world.users = {
        EMAIL: SETTINGS,  # 承認が無い
        "nofolders@example.co.jp": {**APPROVED, "folders": []},
        "busy@example.co.jp": APPROVED,
    }
    world.locks.add("busy@example.co.jp")
    delete_job.run()
    assert world.merged == []
    assert "busy@example.co.jp: ほかの実行が処理中" in capsys.readouterr().out


def test_delete_errors_are_recorded(world):
    world.password_error = "読めません"
    world.users = {EMAIL: APPROVED}
    delete_job.run()
    status = world.merged[0][1]["delete"]
    assert status["error"] == "読めません" and status["approved_cutoff"] is None
    assert world.released == [EMAIL]


# --- 途中の失敗・時間の上限・処理中の変更 -------------------------------------


def test_is_due_retries_a_failed_copy_next_time():
    failed = {**SETTINGS, "copy": {"finished_at": NOW - timedelta(days=1), "error": "ログインできません"}}
    assert copy_job.is_due(failed, NOW)


def test_copy_reconnects_to_imap_after_reading_gmail(world, monkeypatch):
    connects = []
    monkeypatch.setattr(imap, "connect", lambda host, user, pw: connects.append(host) or world.mailbox)
    z = key("z")
    world.mailbox = FakeMailbox(
        {"Sent Messages": [mail(8, z), mail(9, z, size=90_000), mail(10, z)], "Archive": []}
    )
    world.users = {EMAIL: SETTINGS}
    copy_job.run()
    assert len(connects) == 2  # ヘッダーを読む接続と、取り込む接続
    # 同じキーでも大きさが違えば別のメール。同じ大きさの 2 通目は 1 通だけ取り込む。
    assert [raw for raw, _ in world.inserted] == [b"raw-8", b"raw-9"]
    status = world.merged[0][1]["copy"]
    assert (status["copied"], status["already"]) == (2, 1)


def test_copy_does_not_reconnect_when_gmail_has_everything(world, monkeypatch):
    connects = []
    monkeypatch.setattr(imap, "connect", lambda host, user, pw: connects.append(host) or world.mailbox)
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []})
    world.gmail_messages = [in_gmail(key("a"))]
    world.users = {EMAIL: SETTINGS}
    copy_job.run()
    assert len(connects) == 1 and world.inserted == []
    assert world.merged[0][1]["copy"]["already"] == 1


def test_unexpected_errors_are_recorded_and_the_next_user_still_runs(world, monkeypatch):
    def connect(host, user, pw):
        if user == "broken":
            raise OSError("connection reset")
        return world.mailbox

    monkeypatch.setattr(imap, "connect", connect)
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []})
    world.users = {"broken@example.co.jp": {**SETTINGS, "username": "broken"}, EMAIL: SETTINGS}
    copy_job.run()
    statuses = {email: update["copy"] for email, update in world.merged}
    assert statuses["broken@example.co.jp"]["error"] == "予期しない失敗（OSError: connection reset）"
    assert statuses[EMAIL]["copied"] == 1
    assert world.released == ["broken@example.co.jp", EMAIL]


def test_copy_leaves_users_for_the_next_run_after_the_deadline(world, monkeypatch, capsys):
    ticks = iter([0, 10**9])
    monkeypatch.setattr(copy_job.time, "monotonic", lambda: next(ticks))
    world.users = {EMAIL: SETTINGS}
    copy_job.run()
    assert world.merged == [] and world.released == []
    assert "次の回に回します" in capsys.readouterr().out


def test_copy_rereads_the_settings_after_taking_the_lock(world, monkeypatch, capsys):
    world.users = {EMAIL: SETTINGS, "gone@example.co.jp": SETTINGS}
    listed = list(world.users.items())
    monkeypatch.setattr(store, "list_users", lambda: listed)
    # 一覧を読んだ後に、1 人目はコピーを終え、2 人目は設定を消した。
    world.users = {EMAIL: {**SETTINGS, "copy": {"finished_at": NOW}}}
    deleted = {"gone@example.co.jp": SETTINGS}
    monkeypatch.setattr(store, "get", lambda email: dict(world.users.get(email) or deleted.get(email, {})))
    copy_job.run()
    assert world.merged == []
    assert "gone@example.co.jp: 処理中に設定が消された" in capsys.readouterr().out
    assert world.released == [EMAIL, "gone@example.co.jp"]


def test_delete_reconnects_and_keeps_the_approval_when_time_runs_out(world, monkeypatch, capsys):
    connects = []
    monkeypatch.setattr(imap, "connect", lambda host, user, pw: connects.append(host) or world.mailbox)
    ticks = iter([0, 0, 10**9])  # 実行の始め・利用者の前・最初の塊
    monkeypatch.setattr(delete_job.time, "monotonic", lambda: next(ticks))
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []})
    world.gmail_messages = [in_gmail(key("a"))]
    world.users = {EMAIL: APPROVED}
    delete_job.run()
    assert len(connects) == 2
    assert world.mailbox.opened == [("Sent Messages", True), ("Archive", True), ("Sent Messages", False)]
    status = world.merged[0][1]["delete"]
    assert status["incomplete"] and status["moved"] == 0
    assert "approved_cutoff" not in status  # 承認を残して続きに回す
    assert "時間を使い切ったので、残りは次の回に移します" in capsys.readouterr().out


def test_delete_does_not_clear_a_newer_approval(world, monkeypatch):
    world.mailbox = FakeMailbox({"Sent Messages": [], "Archive": []})
    world.users = {EMAIL: APPROVED}
    reads = iter([APPROVED, {**SETTINGS, "delete": {"approved_cutoff": "2026-11-20"}}])
    monkeypatch.setattr(store, "get", lambda email: next(reads))
    delete_job.run()
    assert "approved_cutoff" not in world.merged[0][1]["delete"]


def test_delete_records_unexpected_errors(world, monkeypatch):
    monkeypatch.setattr(imap, "connect", lambda host, user, pw: (_ for _ in ()).throw(TimeoutError("timed out")))
    world.users = {EMAIL: APPROVED}
    delete_job.run()
    status = world.merged[0][1]["delete"]
    assert status["error"] == "予期しない失敗（TimeoutError: timed out）"
    assert status["approved_cutoff"] is None


def test_delete_rereads_after_the_lock_and_respects_the_deadline(world, monkeypatch, capsys):
    world.users = {EMAIL: APPROVED, "gone@example.co.jp": APPROVED, "late@example.co.jp": APPROVED}
    listed = list(world.users.items())
    monkeypatch.setattr(store, "list_users", lambda: listed)
    world.mailbox = FakeMailbox({"Sent Messages": [], "Archive": []})
    # 1 人目は承認を取り消した。2 人目は設定を消した（結果を書かない）。3 人目は時間切れ。
    answers = {EMAIL: [SETTINGS], "gone@example.co.jp": [APPROVED, {}]}
    monkeypatch.setattr(store, "get", lambda email: answers[email].pop(0))
    monkeypatch.setattr(store, "update_existing", lambda email, values: False)
    ticks = iter([0, 0, 0, 10**9])
    monkeypatch.setattr(delete_job.time, "monotonic", lambda: next(ticks))
    delete_job.run()
    out = capsys.readouterr().out
    assert "gone@example.co.jp: 処理中に設定が消された" in out
    assert "late@example.co.jp: 1 回の実行の時間を使い切った" in out
    assert world.released == [EMAIL, "gone@example.co.jp"]


def test_running_out_of_time_while_reading_gmail_leaves_the_rest_for_later(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []})
    world.scan_out_of_time = True
    world.users = {EMAIL: {**APPROVED, "delete_mode": "auto"}}
    copy_job.run()
    copy = world.merged[0][1]["copy"]
    assert copy["incomplete"] and copy["error"] is None and copy["copied"] == 0
    world.merged.clear()
    delete_job.run()
    status = world.merged[0][1]["delete"]
    assert status["incomplete"] and "approved_cutoff" not in status
    assert world.mailbox.moved == []


# --- ドライラン ----------------------------------------------------------------

REQUESTED = {**SETTINGS, "dry_run": {"pending": True, "requested_at": NOW}}


def test_dry_run_is_pending_only_when_requested_for_saved_settings():
    assert dry_run_job.pending(REQUESTED)
    assert not dry_run_job.pending(SETTINGS)
    assert not dry_run_job.pending({**REQUESTED, "password_set": False})
    assert not dry_run_job.pending({**REQUESTED, "folders": []})
    assert not dry_run_job.pending({**REQUESTED, "dry_run": {"pending": False}})


def test_dry_run_counts_what_would_be_copied_and_writes_nothing(world, capsys):
    a, b, c, d = key("a"), key("b"), key("c"), key("d")
    world.mailbox = FakeMailbox(
        {
            "Sent Messages": [mail(1, a), mail(2, b), mail(3, None)],
            "Archive": [mail(4, c), mail(5, d), mail(6, d), mail(7, d, size=90_000)],
        }
    )
    world.gmail_messages = [in_gmail(a), in_gmail(b, labels=["TRASH"])]
    world.users = {EMAIL: REQUESTED}
    assert dry_run_job.run() == 0
    assert world.inserted == [] and world.mailbox.moved == []
    assert all(readonly for _, readonly in world.mailbox.opened)
    assert world.sessions == [gmail.DELETE_SCOPES]  # Gmail に足せないスコープ
    status = world.merged[0][1]["dry_run"]
    assert (status["to_copy"], status["already"], status["deletable"], status["no_message_id"]) == (3, 3, 1, 1)
    assert [c["subject"] for c in status["copies"]] == ["件名 c", "件名 d", "件名 d"]
    assert status["pending"] is False and status["requested_at"] == NOW
    assert status["cutoff"] == "2026-11-12" and status["finished_at"] == NOW and status["error"] is None
    assert world.released == [EMAIL]
    out = capsys.readouterr().out
    assert f"{EMAIL}: ドライランを始めます" in out and "フォルダ「Archive」: 読み終えました" in out
    assert "IMAP の機能: UIDPLUS（ゴミ箱へ移す方法: UID COPY と UID EXPUNGE）" in out
    # a・b は大きさも合い、d（3 通）は Gmail に無いので数えない
    assert "照合キーが合った 2 通のうち、大きさも合った 2 通、合わなかった 0 通" in out


def test_dry_run_keeps_the_list_short(world, monkeypatch):
    monkeypatch.setattr(dry_run_job.common, "MAX_ISSUES", 1)
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a")), mail(2, key("b"))], "Archive": []})
    world.users = {EMAIL: REQUESTED}
    dry_run_job.run()
    status = world.merged[0][1]["dry_run"]
    assert status["to_copy"] == 2 and len(status["copies"]) == 1


def test_dry_run_without_matchable_mail_does_not_read_gmail(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, None)], "Archive": []})
    world.users = {EMAIL: REQUESTED}
    dry_run_job.run()
    assert world.scans == [] and world.merged[0][1]["dry_run"]["no_message_id"] == 1


def test_dry_run_records_running_out_of_time_and_errors(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []})
    world.scan_out_of_time = True
    world.users = {EMAIL: REQUESTED}
    dry_run_job.run()
    assert world.merged[0][1]["dry_run"]["incomplete"]
    world.merged.clear()
    world.password_error = "読めません"
    dry_run_job.run()
    assert world.merged[0][1]["dry_run"]["error"] == "読めません"


def test_dry_run_skips_users_not_requested_locked_changed_deleted_or_late(world, monkeypatch, capsys):
    world.users = {
        "none@example.co.jp": SETTINGS,
        "busy@example.co.jp": REQUESTED,
        "changed@example.co.jp": REQUESTED,
        "gone@example.co.jp": REQUESTED,
        "late@example.co.jp": REQUESTED,
    }
    world.locks.add("busy@example.co.jp")
    world.mailbox = FakeMailbox({"Sent Messages": [], "Archive": []})
    listed = list(world.users.items())
    monkeypatch.setattr(store, "list_users", lambda: listed)
    answers = {"changed@example.co.jp": SETTINGS, "gone@example.co.jp": REQUESTED}
    monkeypatch.setattr(store, "get", lambda email: answers[email])
    monkeypatch.setattr(store, "update_existing", lambda email, values: False)
    ticks = iter([0, 0, 0, 0, 10**9])
    monkeypatch.setattr(dry_run_job.time, "monotonic", lambda: next(ticks))
    dry_run_job.run()
    out = capsys.readouterr().out
    assert "busy@example.co.jp: ほかの実行が処理中" in out
    assert "gone@example.co.jp: 処理中に設定が消された" in out
    assert "late@example.co.jp: 1 回の実行の時間を使い切った" in out
    assert world.released == ["changed@example.co.jp", "gone@example.co.jp"]


def test_copy_skips_a_folder_renumbered_after_reading_gmail(world):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a")), mail(2, key("b"))], "Archive": []})
    world.mailbox.validity_after = 8  # つなぎ直した後に開くと、UIDVALIDITY が変わっている
    world.users = {EMAIL: SETTINGS}
    copy_job.run()
    status = world.merged[0][1]["copy"]
    assert world.inserted == [] and world.mailbox.raw_fetches == []
    assert status["failed"] == 2 and status["copied"] == 0
    assert status["incomplete"]  # 間隔を待たずに次の回で読み直す
    assert status["failures"][0]["reason"] == "フォルダの UID が振り直されたので、次の回に取り込みます"
    assert world.mailbox.opened.count(("Sent Messages", True)) == 2  # 振り直しが分かった後は開き直さない


def test_a_dry_run_requested_again_is_counted_again_in_the_same_run(world, monkeypatch):
    world.mailbox = FakeMailbox({"Sent Messages": [], "Archive": []})
    later = NOW + timedelta(minutes=5)
    again = {**REQUESTED, "dry_run": {"pending": True, "requested_at": later}}
    world.users = {EMAIL: REQUESTED}
    lists = iter([[(EMAIL, REQUESTED)], [(EMAIL, again)]])
    reads = iter([REQUESTED, again, again, again])
    monkeypatch.setattr(store, "list_users", lambda: next(lists))
    monkeypatch.setattr(store, "get", lambda email: next(reads))
    dry_run_job.run()
    assert [m[1]["dry_run"]["pending"] for m in world.merged] == [True, False]
    assert world.merged[1][1]["dry_run"]["requested_at"] == later


def test_dry_run_passes_are_limited(world, monkeypatch):
    world.mailbox = FakeMailbox({"Sent Messages": [], "Archive": []})
    calls = []
    monkeypatch.setattr(dry_run_job, "_run_once", lambda deadline: calls.append(1) or True)
    dry_run_job.run()
    assert len(calls) == dry_run_job._PASSES


def test_cancel_releases_the_lock(world, monkeypatch):
    # Cloud Run のキャンセル（SIGTERM）でも、処理中の印は外れる（残ると期限まで飛ばされ続ける）
    import os
    import signal

    from app.mail_archive import common

    def cancelled(*args):
        os.kill(os.getpid(), signal.SIGTERM)

    monkeypatch.setattr(dry_run_job, "dry_run_user", cancelled)
    released_first = []
    monkeypatch.setattr(store, "release_all", lambda: released_first.append(set(world.locks)))
    world.users = {EMAIL: REQUESTED}
    previous = signal.getsignal(signal.SIGTERM)
    try:
        with pytest.raises(SystemExit) as exited:
            common.run_main(dry_run_job.run)
    finally:
        signal.signal(signal.SIGTERM, previous)
    assert exited.value.code == 128 + signal.SIGTERM
    assert released_first == [{EMAIL}]  # 後片付けより先に、持っている印を外しに行く
    assert world.released == [EMAIL] and not world.locks
    assert world.merged == []  # 途中の結果は書かない（依頼は残り、次に押せば数え直す）


def test_progress_is_logged_while_it_runs(world, monkeypatch, capsys):
    # 実行中の様子が Cloud Run のログで分かる（件名などメールの中身は出さない）
    from app.mail_archive import common

    monkeypatch.setattr(copy_job, "_PROGRESS_EVERY", 1)
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a")), mail(2, key("b"))], "Archive": []})
    world.users = {EMAIL: SETTINGS}
    assert common.run_main(copy_job.run) == 0
    out = capsys.readouterr().out
    assert out.startswith("始めます\n") and out.endswith("終わりました\n")
    assert f"{EMAIL}: コピーを始めます" in out
    assert "フォルダ「Sent Messages」: 2026-11-12 より前 2 通のヘッダーを読みます" in out
    assert "Gmail にあるもの 0 通、コピーするもの 2 通" in out
    assert "コピー: 1/2 通（取り込み 1、失敗 0、重複 0）" in out
    assert "件名" not in out


def test_size_differences_are_logged_without_the_contents(world, monkeypatch, capsys):
    monkeypatch.setattr(delete_job.common, "_SIZE_SAMPLES", 1)
    a, b, c, d, e = key("a"), key("b"), key("c"), key("d"), key("e")
    world.mailbox = FakeMailbox(
        {
            "Sent Messages": [mail(1, a, size=10_000), mail(2, b, size=10_000), mail(3, None)],
            "Archive": [mail(4, c, size=10_000), mail(5, d, size=0), mail(6, e)],
        },
        capabilities=("IMAP4rev1", "MOVE"),
    )
    world.gmail_messages = [
        in_gmail(a, size=10_000),
        in_gmail(b, size=10_150),
        in_gmail(b, size=50_000),  # 合うほう（差 150）と比べる
        in_gmail(b, size=9_990),  # 差は小さいが、Gmail のほうが小さいので合わない
        in_gmail(c, size=20_000),
        in_gmail(d, size=5_000),
    ]
    world.users = {EMAIL: {**SETTINGS, "delete": {"approved_cutoff": "2026-11-12"}}}
    assert delete_job.run() == 0
    out = capsys.readouterr().out
    assert "IMAP の機能: IMAP4rev1 MOVE（ゴミ箱へ移す方法: UID MOVE）" in out
    assert "照合キーが合った 4 通のうち、大きさも合った 2 通、合わなかった 2 通" in out
    assert "最小 0・中央 75・最大 150 バイト、差 0 は 1 通" in out
    assert "大きさが合わなかったもの: フォルダ「Archive」UID 4、IMAP 10000 バイト・Gmail 20000 バイト（差 10000）" in out
    assert "ほか 1 通" in out
    assert "件名" not in out and "example.com" not in out


def test_size_report_when_nothing_matches(world, capsys):
    world.mailbox = FakeMailbox({"Sent Messages": [mail(1, key("a"))], "Archive": []})
    world.users = {EMAIL: SETTINGS}
    copy_job.run()
    out = capsys.readouterr().out
    assert "照合キーが合った 0 通のうち、大きさも合った 0 通、合わなかった 0 通" in out
    assert "大きさの差" not in out
