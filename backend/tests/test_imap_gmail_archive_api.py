"""IMAP メール取り込みツールの API（app/tools/imap_gmail_archive.py）。

設定はいつもサインインした本人の分だけを読み書きする。パスワードは入れたときだけ
IMAP で確かめて Secret Manager へ書き、画面には返さない。
"""

import sys
from datetime import UTC, date, datetime

import pytest

from app.mail_archive import imap, jobs, passwords, store
from app.mail_archive.imap import ImapError

from tests.conftest import TEST_EMAIL

URL = "/api/tools/imap-gmail-archive"
FOLDERS = [
    imap.Folder("Sent Messages", "Sent Messages", "\\Sent"),
    imap.Folder("Archive", "Archive", "\\Archive"),
    imap.Folder("Deleted Messages", "Deleted Messages", "\\Trash"),
]
AVAILABLE = [{"name": f.name, "label": f.label, "special": f.special} for f in FOLDERS]


class FakeMailbox:
    broken = set()  # 開けないフォルダ
    errors = {}  # フォルダ名 -> 開くときに投げる例外

    def __init__(self):
        self.logged_out = False
        self.opened = []

    def folders(self):
        return FOLDERS

    def open(self, name, readonly):
        assert readonly  # 件数を数えるだけなので、読み取り専用で開く
        if name in FakeMailbox.broken:
            raise ImapError("開けません")
        if name in FakeMailbox.errors:
            raise FakeMailbox.errors[name]
        self.opened.append(name)
        self.current = name

    def search_before(self, day):
        FakeMailbox.searched_before = day
        return [1, 2, 3] if self.current == "Sent Messages" else []

    def logout(self):
        self.logged_out = True


@pytest.fixture
def env(monkeypatch):
    class Env:
        docs = {}
        secrets = {}
        connects = []
        mailboxes = []
        login_error = None
        started = 0
        dry_runs = 0
        job_error = None

    e = Env()
    monkeypatch.setattr(imap, "validate_host", lambda host: host.strip().lower())

    def connect(host, username, password):
        e.connects.append((host, username, password))
        if e.login_error:
            raise ImapError(e.login_error, 400)
        e.mailboxes.append(FakeMailbox())
        return e.mailboxes[-1]

    monkeypatch.setattr(imap, "connect", connect)
    monkeypatch.setattr(store, "get", lambda email: dict(e.docs.get(email, {})))

    def merge(email, values):
        e.docs[email] = {**e.docs.get(email, {}), **values}

    monkeypatch.setattr(store, "merge", merge)
    monkeypatch.setattr(store, "delete", lambda email: e.docs.pop(email, None))
    def replace_keeping_folders(email, values, create):
        if email not in e.docs and not create:
            return {}
        kept = {k: v for k, v in e.docs.get(email, {}).items() if k in store.FOLDER_FIELDS}
        e.docs[email] = {**kept, **values}
        return dict(e.docs[email])

    monkeypatch.setattr(store, "replace_keeping_folders", replace_keeping_folders)
    monkeypatch.setattr(passwords, "put_password", lambda email, pw: e.secrets.__setitem__(email, pw))
    monkeypatch.setattr(passwords, "delete", lambda email: e.secrets.pop(email, None))

    def start():
        if e.job_error:
            raise jobs.JobError(e.job_error)
        e.started += 1

    monkeypatch.setattr(jobs, "start_delete_job", start)
    monkeypatch.setenv("MAIL_ARCHIVE_DELETE_JOB", "projects/p/locations/r/jobs/mail-archive-delete")

    def start_dry_run():
        if e.job_error:
            raise jobs.JobError(e.job_error)
        e.dry_runs += 1

    monkeypatch.setattr(jobs, "start_dry_run_job", start_dry_run)
    monkeypatch.setenv("MAIL_ARCHIVE_DRY_RUN_JOB", "projects/p/locations/r/jobs/mail-archive-dry-run")
    FakeMailbox.broken = set()
    FakeMailbox.errors = {}
    return e


def body(**overrides):
    base = {
        "host": "imap.mail.me.com",
        "username": "me@icloud.com",
        "password": "app-pass",
        "folders": [{"name": "Sent Messages", "kind": "sent"}, {"name": "Archive", "kind": "archive"}],
        "trashFolder": "Deleted Messages",
        "ageDays": 30,
        "intervalWeeks": 4,
        "deleteMode": "manual",
    }
    base.update(overrides)
    return {k: v for k, v in base.items() if v is not None}


def test_settings_start_empty(client, env):
    resp = client.get(f"{URL}/settings")
    assert resp.status_code == 200
    view = resp.json()
    assert view["configured"] is False and view["passwordSet"] is False
    assert (view["ageDays"], view["intervalWeeks"], view["deleteMode"]) == (30, 4, "manual")
    assert view["deleteJobAvailable"] is True


def test_check_connection_lists_folders_and_counts_without_saving(client, env, monkeypatch):
    monkeypatch.setattr(sys.modules["app.tools.imap_gmail_archive"], "_today", lambda: date(2026, 12, 12))
    FakeMailbox.broken = {"Archive"}
    resp = client.post(
        f"{URL}/connection", json={"host": "IMAP.mail.me.com", "username": "me", "password": "pw", "ageDays": 10}
    )
    assert resp.status_code == 200
    counted = [dict(f) for f in AVAILABLE]
    counted[0]["oldCount"] = 3
    counted[1]["oldCount"] = None  # 開けないフォルダは数えない
    assert resp.json() == {"folders": counted, "cutoff": "2026-12-02"}  # ゴミ箱は数えない
    assert FakeMailbox.searched_before == date(2026, 12, 2)
    assert env.connects == [("imap.mail.me.com", "me", "pw")]
    assert env.docs == {} and env.secrets == {}


@pytest.mark.parametrize(
    "payload, message",
    [
        ({"username": "me", "password": "pw"}, "IMAP サーバーを入れてください"),
        ({"host": "h.example.com", "password": "pw"}, "ユーザー名を入れてください"),
        ({"host": "h.example.com", "username": "me"}, "アプリ用パスワードを入れてください"),
        ({"host": "h.example.com", "username": "u" * 400, "password": "pw"}, "ユーザー名が長すぎます"),
        ({"host": "h.example.com", "username": "me", "password": "p" * 300}, "パスワードが長すぎます"),
    ],
)
def test_check_connection_validates_input(client, env, payload, message):
    resp = client.post(f"{URL}/connection", json=payload)
    assert resp.status_code == 400
    assert message in resp.json()["error"]


def test_a_login_failure_is_shown(client, env):
    env.login_error = "IMAP にログインできませんでした。"
    resp = client.post(f"{URL}/connection", json={"host": "h.example.com", "username": "me", "password": "pw"})
    assert resp.status_code == 400 and "ログインできません" in resp.json()["error"]


def test_save_with_a_password_checks_it_and_stores_it_in_secret_manager(client, env):
    resp = client.put(f"{URL}/settings", json=body())
    assert resp.status_code == 200
    view = resp.json()
    assert view["passwordSet"] is True and "password" not in str(view).lower().replace("passwordset", "")
    assert env.secrets == {TEST_EMAIL: "app-pass"}
    saved = env.docs[TEST_EMAIL]
    assert "app-pass" not in str(saved)  # Firestore にパスワードは置かない
    assert saved["folders"] == [
        {"name": "Sent Messages", "label": "Sent Messages", "kind": "sent"},
        {"name": "Archive", "label": "Archive", "kind": "archive"},
    ]
    assert saved["available_folders"] == AVAILABLE
    assert isinstance(saved["saved_at"], datetime)  # 書き出しのジョブが、保存し直した人を次の回で処理する
    assert (saved["trash_folder"], saved["age_days"], saved["interval_weeks"], saved["delete_mode"]) == (
        "Deleted Messages",
        30,
        4,
        "manual",
    )


def test_save_without_a_password_keeps_the_stored_one(client, env):
    client.put(f"{URL}/settings", json=body())
    env.connects.clear()
    resp = client.put(f"{URL}/settings", json=body(password=None, intervalWeeks=1, deleteMode="auto", ageDays=60))
    assert resp.status_code == 200
    assert env.connects == []  # パスワードが無いので IMAP には触れない
    saved = env.docs[TEST_EMAIL]
    assert (saved["interval_weeks"], saved["delete_mode"], saved["age_days"]) == (1, "auto", 60)


def test_changing_the_account_needs_the_password_again(client, env):
    resp = client.put(f"{URL}/settings", json=body(password=None))
    assert resp.status_code == 400 and "アプリ用パスワードを入れてください" in resp.json()["error"]
    client.put(f"{URL}/settings", json=body())
    resp = client.put(f"{URL}/settings", json=body(password=None, username="other@icloud.com"))
    assert resp.status_code == 400 and "入れ直してください" in resp.json()["error"]


@pytest.mark.parametrize(
    "overrides, message",
    [
        ({"folders": []}, "1 つ以上選んで"),
        ({"folders": "Sent"}, "1 つ以上選んで"),
        ({"folders": [{"name": "Nope", "kind": "sent"}]}, "IMAP にありません"),
        ({"folders": ["Sent Messages"]}, "IMAP にありません"),
        ({"folders": [{"name": ["Sent Messages"], "kind": "sent"}]}, "IMAP にありません"),
        ({"folders": [{"name": "Archive", "kind": "inbox"}]}, "送信済み"),
        ({"folders": [{"name": "Archive", "kind": "archive"}] * 2}, "重複"),
        ({"folders": [{"name": "Archive", "kind": "archive"}] * 21}, "多すぎます"),
        ({"trashFolder": "Nope"}, "ゴミ箱のフォルダは IMAP にある"),
        ({"trashFolder": 3}, "ゴミ箱のフォルダは IMAP にある"),
        ({"trashFolder": "Archive"}, "取り込むフォルダにできません"),
        ({"intervalWeeks": 3}, "1・2・4 週"),
        ({"deleteMode": "now"}, "手動"),
        ({"ageDays": 3}, "7〜3650 日"),
        ({"ageDays": "30"}, "7〜3650 日"),
        ({"ageDays": True}, "7〜3650 日"),
    ],
)
def test_save_validates_the_settings(client, env, overrides, message):
    resp = client.put(f"{URL}/settings", json=body(**overrides))
    assert resp.status_code == 400
    assert message in resp.json()["error"]
    assert env.secrets == {}  # 確かめに通らなければパスワードも書かない


def test_an_empty_trash_folder_is_allowed(client, env):
    resp = client.put(f"{URL}/settings", json=body(trashFolder=""))
    assert resp.status_code == 200 and resp.json()["trashFolder"] == ""


def test_delete_removes_settings_and_the_password(client, env):
    client.put(f"{URL}/settings", json=body())
    resp = client.delete(f"{URL}/settings")
    assert resp.status_code == 200 and resp.json()["configured"] is False
    assert env.docs == {} and env.secrets == {}


def test_delete_keeps_only_the_drive_folders_until_the_job_cleans_up(client, env):
    client.put(f"{URL}/settings", json=body())
    old_folders = [{"id": "team", "default": False, "drive": "d1"}]
    env.docs[TEST_EMAIL].update(drive_export_folder_id="f1", drive_export_old_folders=old_folders)
    resp = client.delete(f"{URL}/settings")
    assert resp.status_code == 200 and resp.json()["configured"] is False and env.secrets == {}
    removed_at = env.docs[TEST_EMAIL].pop("removed_at")
    assert removed_at.tzinfo is UTC
    assert env.docs[TEST_EMAIL] == {"removed": True, "drive_export_folder_id": "f1", "drive_export_old_folders": old_folders}
    # 画面には、消した設定として出す。設定し直すと、片付けを待っていたフォルダも引き継ぐ。
    assert client.get(f"{URL}/settings").json()["configured"] is False
    # 消した間にほかのジョブが書いたもの（削除の承認など）は、持ち込まない。
    env.docs[TEST_EMAIL]["delete"] = {"approved_cutoff": "2026-11-01"}
    view = client.put(f"{URL}/settings", json=body()).json()
    assert view["configured"] is True
    doc = env.docs[TEST_EMAIL]
    assert doc["removed"] is False and "delete" not in doc and doc["drive_export_folder_id"] == "f1"
    assert doc["drive_export_old_folders"] == old_folders and doc["host"] == "imap.mail.me.com"


def allow_any_folder(monkeypatch):
    from app import google_drive
    from app.mail_archive import drive_export

    monkeypatch.setattr(google_drive, "delegated_scoped_session", lambda email, scopes: "session")
    monkeypatch.setattr(drive_export, "check_folder", lambda session, folder_id: {"id": folder_id, "name": "受け箱"})


FOLDER = {"id": "f1", "name": "受け箱"}


def test_delete_keeps_a_mark_while_the_export_is_on_even_without_a_folder_yet(client, env, monkeypatch):
    """初めての書き出しの途中で消されても、ジョブが書いたフォルダを書き留められるように、印を残す。"""
    allow_any_folder(monkeypatch)
    client.put(f"{URL}/settings", json=body(driveExport=True, driveExportFolder=FOLDER))
    # 書き出しのジョブが無い環境では、片付ける人がいないので残さない。
    client.delete(f"{URL}/settings")
    assert env.docs == {}
    monkeypatch.setenv("MAIL_ARCHIVE_DRIVE_EXPORT_JOB", "projects/p/locations/r/jobs/mail-archive-drive-export")
    client.delete(f"{URL}/settings")  # 設定が無ければ、印も作らない
    assert env.docs == {}
    client.put(f"{URL}/settings", json=body(driveExport=True, driveExportFolder=FOLDER))
    client.delete(f"{URL}/settings")
    removed_at = env.docs[TEST_EMAIL]["removed_at"]
    assert removed_at.tzinfo is UTC and env.docs[TEST_EMAIL] == {"removed": True, "removed_at": removed_at}
    # もう一度消しても、待つ時間を延ばさない。
    client.delete(f"{URL}/settings")
    assert env.docs[TEST_EMAIL]["removed_at"] is removed_at
    # 「しない」に戻していても、書き出したことがあれば残す。書き出しを使っていない人は残さない。
    client.put(f"{URL}/settings", json=body())
    env.docs[TEST_EMAIL]["drive_export"] = {"finished_at": None}
    client.delete(f"{URL}/settings")
    assert env.docs[TEST_EMAIL]["removed"] is True
    env.docs.clear()
    client.put(f"{URL}/settings", json=body())
    client.delete(f"{URL}/settings")
    assert env.docs == {}


def test_a_failed_delete_keeps_the_password(client, env, monkeypatch):
    from app import settings_store

    client.put(f"{URL}/settings", json=body())

    def refuse(email):
        raise settings_store.SettingsError("Firestore に書けません")

    monkeypatch.setattr(store, "delete", refuse)
    resp = client.delete(f"{URL}/settings")
    assert resp.status_code == 500
    assert env.secrets == {TEST_EMAIL: "app-pass"}


def finished_copy(**overrides):
    copy = {
        "started_at": datetime(2026, 12, 12, 1, tzinfo=UTC),
        "finished_at": datetime(2026, 12, 12, 2, tzinfo=UTC),
        "cutoff": "2026-11-12",
        "copied": 3,
        "error": None,
        "failures": [{"date": date(2026, 11, 1)}],
    }
    copy.update(overrides)
    return copy


def test_approve_records_the_cutoff_and_starts_the_delete_job(client, env):
    env.docs[TEST_EMAIL] = {"host": "h", "copy": finished_copy()}
    resp = client.post(f"{URL}/approve", json={"cutoff": "2026-11-12"})
    assert resp.status_code == 200
    view = resp.json()
    assert view["delete"]["approved_cutoff"] == "2026-11-12"
    assert view["delete"]["incomplete"] is False  # 時間切れの続きを待つ表示に戻す
    assert view["copy"]["finished_at"] == "2026-12-12T02:00:00+00:00"  # 日時は ISO 8601 で返す
    assert view["copy"]["failures"] == [{"date": "2026-11-01"}]
    assert env.started == 1


def test_approve_needs_a_finished_successful_copy(client, env):
    resp = client.post(f"{URL}/approve", json={"cutoff": "2026-11-12"})
    assert resp.status_code == 409 and "まだコピーが終わっていない" in resp.json()["error"]
    env.docs[TEST_EMAIL] = {"copy": finished_copy(error="ログインできません")}
    resp = client.post(f"{URL}/approve", json={"cutoff": "2026-11-12"})
    assert resp.status_code == 409 and "失敗した" in resp.json()["error"]
    assert env.started == 0


def test_approval_is_kept_when_the_job_cannot_start(client, env):
    env.docs[TEST_EMAIL] = {"copy": finished_copy()}
    env.job_error = "削除のジョブを起動できませんでした。"
    resp = client.post(f"{URL}/approve", json={"cutoff": "2026-11-12"})
    assert resp.status_code == 503
    assert env.docs[TEST_EMAIL]["delete"]["approved_cutoff"] == "2026-11-12"


def test_without_a_delete_job_the_page_is_told(client, env, monkeypatch):
    monkeypatch.delenv("MAIL_ARCHIVE_DELETE_JOB")
    assert client.get(f"{URL}/settings").json()["deleteJobAvailable"] is False
    env.docs[TEST_EMAIL] = {"copy": finished_copy()}
    resp = client.post(f"{URL}/approve", json={"cutoff": "2026-11-12"})
    assert resp.status_code == 409 and "削除のジョブが無い" in resp.json()["error"]
    assert "delete" not in env.docs[TEST_EMAIL]  # 動かない承認は残さない


def test_external_users_cannot_use_the_tool(external_client, env):
    assert external_client.get(f"{URL}/settings").status_code == 403


def test_dry_run_is_requested_and_its_job_started(client, env):
    env.docs[TEST_EMAIL] = {"password_set": True, "folders": [{"name": "Sent Messages"}]}
    resp = client.post(f"{URL}/dry-run")
    assert resp.status_code == 200
    view = resp.json()
    assert view["dryRun"]["pending"] is True and view["dryRun"]["requested_at"]
    assert view["dryRunJobAvailable"] is True
    assert env.dry_runs == 1


def test_dry_run_needs_saved_settings_and_a_job(client, env, monkeypatch):
    resp = client.post(f"{URL}/dry-run")
    assert resp.status_code == 409 and "先に設定を保存" in resp.json()["error"]
    env.docs[TEST_EMAIL] = {"password_set": True, "folders": []}
    assert client.post(f"{URL}/dry-run").status_code == 409
    monkeypatch.delenv("MAIL_ARCHIVE_DRY_RUN_JOB")
    env.docs[TEST_EMAIL] = {"password_set": True, "folders": [{"name": "Sent Messages"}]}
    resp = client.post(f"{URL}/dry-run")
    assert resp.status_code == 409 and "ドライランのジョブがありません" in resp.json()["error"]
    assert client.get(f"{URL}/settings").json()["dryRunJobAvailable"] is False
    assert env.dry_runs == 0


def test_a_dry_run_request_is_kept_when_the_job_cannot_start(client, env):
    env.docs[TEST_EMAIL] = {"password_set": True, "folders": [{"name": "Sent Messages"}]}
    env.job_error = "ドライランのジョブを起動できませんでした。"
    assert client.post(f"{URL}/dry-run").status_code == 503
    assert env.docs[TEST_EMAIL]["dry_run"]["pending"] is True


def test_today_is_the_date_in_tokyo():
    module = sys.modules["app.tools.imap_gmail_archive"]
    assert module._today() == datetime.now(module.common.TOKYO).date()
    assert module._clock() <= module._clock()


def _counts(client, monkeypatch, folders, **body):
    monkeypatch.setattr(FakeMailbox, "folders", lambda self: folders)
    payload = {"host": "h.example.com", "username": "me", "password": "pw", **body}
    resp = client.post(f"{URL}/connection", json=payload)
    assert resp.status_code == 200
    return resp.json()


def test_a_broken_connection_stops_counting_but_still_lists_folders(client, env, monkeypatch):
    import imaplib

    many = [imap.Folder(f"F{i}", f"F{i}", None) for i in range(4)]
    FakeMailbox.errors = {"F0": imaplib.IMAP4.error("BAD"), "F1": imaplib.IMAP4.abort("bye")}
    result = _counts(client, monkeypatch, many)
    assert [f["oldCount"] for f in result["folders"]] == [None, None, None, None]  # F1 で切れたので F2・F3 は数えない
    FakeMailbox.errors = {"F0": TimeoutError("timed out")}
    result = _counts(client, monkeypatch, many)
    assert [f["oldCount"] for f in result["folders"]] == [None, None, None, None]


def test_counting_stops_at_the_folder_and_time_limits(client, env, monkeypatch):
    module = sys.modules["app.tools.imap_gmail_archive"]
    many = [imap.Folder("Sent Messages", "Sent", None)] * 3
    monkeypatch.setattr(module, "_MAX_COUNTED_FOLDERS", 2)
    result = _counts(client, monkeypatch, many)
    assert [f["oldCount"] for f in result["folders"]] == [3, 3, None]
    ticks = iter([0, 0, 100, 100])
    monkeypatch.setattr(module, "_clock", lambda: next(ticks))
    result = _counts(client, monkeypatch, many)
    assert [f["oldCount"] for f in result["folders"]] == [3, None, None]


def test_connection_without_a_valid_age_skips_the_counts(client, env, monkeypatch):
    result = _counts(client, monkeypatch, FOLDERS, ageDays=0)
    assert result["cutoff"] is None
    assert all("oldCount" not in f for f in result["folders"])


def test_approve_refuses_a_cutoff_that_changed_since_the_page_was_shown(client, env):
    env.docs[TEST_EMAIL] = {"copy": finished_copy(cutoff="2026-11-29")}
    for body in ({"cutoff": "2026-11-12"}, {}):
        resp = client.post(f"{URL}/approve", json=body)
        assert resp.status_code == 409 and "読み込み直して" in resp.json()["error"]
    assert "delete" not in env.docs[TEST_EMAIL] and env.started == 0


def test_a_failing_folder_list_is_a_readable_error(client, env, monkeypatch):
    import imaplib

    def broken(self):
        raise imaplib.IMAP4.abort("socket error: EOF")

    monkeypatch.setattr(FakeMailbox, "folders", broken)
    resp = client.post(f"{URL}/connection", json={"host": "h.example.com", "username": "me", "password": "pw"})
    assert resp.status_code == 502 and "フォルダの一覧を読めませんでした" in resp.json()["error"]
    assert env.mailboxes[-1].logged_out  # 失敗しても接続は閉じる


def test_drive_export_is_off_until_chosen_and_kept_when_not_sent(client, env, monkeypatch):
    allow_any_folder(monkeypatch)
    view = client.get(f"{URL}/settings").json()
    assert (view["driveExport"], view["driveExportResult"], view["driveExportFolderId"]) == (False, None, "")
    view = client.put(f"{URL}/settings", json=body()).json()
    assert view["driveExport"] is False and env.docs[TEST_EMAIL]["drive_export_enabled"] is False
    view = client.put(f"{URL}/settings", json=body(password=None, driveExport=True, driveExportFolder=FOLDER)).json()
    assert view["driveExport"] is True and env.docs[TEST_EMAIL]["drive_export_enabled"] is True
    # 送られてこなければ（古い画面など）、今の選択のまま。
    client.put(f"{URL}/settings", json=body(password=None))
    assert env.docs[TEST_EMAIL]["drive_export_enabled"] is True
    env.docs[TEST_EMAIL]["drive_export"] = {"finished_at": datetime(2026, 12, 12, tzinfo=UTC), "written": 3}
    env.docs[TEST_EMAIL]["drive_export_folder_id"] = "folder-1"
    view = client.get(f"{URL}/settings").json()
    assert view["driveExportResult"] == {"finished_at": "2026-12-12T00:00:00+00:00", "written": 3}
    assert view["driveExportFolderId"] == "folder-1"


def test_drive_export_must_be_a_yes_or_no(client, env):
    resp = client.put(f"{URL}/settings", json=body(driveExport="yes"))
    assert resp.status_code == 400 and "Google ドライブへの書き出し" in resp.json()["error"]
    assert env.docs == {} and env.secrets == {}


def test_the_view_says_whether_the_drive_export_job_exists(client, env, monkeypatch):
    env.docs[TEST_EMAIL] = {"password_set": True, "folders": []}
    assert client.get(f"{URL}/settings").json()["driveExportJobAvailable"] is False
    monkeypatch.setenv("MAIL_ARCHIVE_DRIVE_EXPORT_JOB", "projects/p/locations/r/jobs/mail-archive-drive-export")
    assert client.get(f"{URL}/settings").json()["driveExportJobAvailable"] is True


def test_the_drive_export_folder_can_be_chosen_and_reset(client, env, monkeypatch):
    from app import google_drive
    from app.mail_archive import drive_export

    checked = []
    monkeypatch.setattr(google_drive, "delegated_scoped_session", lambda email, scopes: f"session:{email}")

    def check_folder(session, folder_id):
        checked.append((session, folder_id))
        if folder_id == "gone":
            raise drive_export.DriveExportError("書き出し先のフォルダが見つかりません", 400)
        return {"id": folder_id, "name": "受け箱"}

    monkeypatch.setattr(drive_export, "check_folder", check_folder)
    view = client.put(f"{URL}/settings", json=body()).json()
    assert view["driveExportTarget"] is None
    # 書き出しが「しない」のままなら、確かめずに覚える。
    view = client.put(f"{URL}/settings", json=body(password=None, driveExportFolder={"id": "f1", "name": "前"})).json()
    assert view["driveExportTarget"] == {"id": "f1", "name": "前"} and checked == []
    client.put(f"{URL}/settings", json=body(password=None, driveExportFolder={"id": "f2", "name": 3}))
    assert env.docs[TEST_EMAIL]["drive_export_target"] == {"id": "f2", "name": ""}
    view = client.put(
        f"{URL}/settings", json=body(password=None, driveExport=True, driveExportFolder={"id": " f9 "})
    ).json()
    assert view["driveExportTarget"] == {"id": "f9", "name": "受け箱"}
    assert checked == [(f"session:{TEST_EMAIL}", "f9")]
    # 送られてこなければ今のまま、null なら選ばない。
    client.put(f"{URL}/settings", json=body(password=None))
    assert env.docs[TEST_EMAIL]["drive_export_target"] == {"id": "f9", "name": "受け箱"}
    # 同じフォルダなら確かめ直さない（消されていても、ほかの設定を保存できる）。
    resp = client.put(f"{URL}/settings", json=body(password=None, driveExport=False, driveExportFolder={"id": "f9"}))
    assert resp.status_code == 200 and len(checked) == 1
    assert env.docs[TEST_EMAIL]["drive_export_target"] == {"id": "f9", "name": "受け箱"}
    view = client.put(f"{URL}/settings", json={**body(password=None), "driveExportFolder": None}).json()
    assert view["driveExportTarget"] is None and env.docs[TEST_EMAIL]["drive_export_target"] is None
    # 既定のフォルダは無いので、フォルダを選ばずに「する」にはできない。
    for sent in (body(password=None, driveExport=True), {**body(password=None, driveExport=True), "driveExportFolder": None}):
        resp = client.put(f"{URL}/settings", json=sent)
        assert resp.status_code == 400 and "フォルダを選んでください" in resp.json()["error"]
    assert env.docs[TEST_EMAIL]["drive_export_enabled"] is False
    # 使えないフォルダ・形の違うものは保存しない。
    resp = client.put(f"{URL}/settings", json=body(password=None, driveExport=True, driveExportFolder={"id": "gone"}))
    assert resp.status_code == 400 and "見つかりません" in resp.json()["error"]
    for bad in ("f9", {"id": ""}, {"id": 3}, {}, {"id": "../x"}, {"id": "a" * 201}):
        resp = client.put(f"{URL}/settings", json=body(password=None, driveExportFolder=bad))
        assert resp.status_code == 400 and "正しくありません" in resp.json()["error"]
    assert env.docs[TEST_EMAIL]["drive_export_target"] is None


def test_a_drive_sign_in_failure_while_checking_the_folder_is_readable(client, env, monkeypatch):
    import google.auth.exceptions
    import requests

    from app import google_drive

    def refuse(email, scopes):
        raise google.auth.exceptions.RefreshError("unauthorized_client")

    monkeypatch.setattr(google_drive, "delegated_scoped_session", refuse)
    client.put(f"{URL}/settings", json=body())
    resp = client.put(f"{URL}/settings", json=body(password=None, driveExport=True, driveExportFolder={"id": "f9"}))
    assert resp.status_code == 502 and "確かめられませんでした" in resp.json()["error"]

    def unreachable(email, scopes):
        raise requests.ConnectionError("network down")

    monkeypatch.setattr(google_drive, "delegated_scoped_session", unreachable)
    resp = client.put(f"{URL}/settings", json=body(password=None, driveExport=True, driveExportFolder={"id": "f9"}))
    assert resp.status_code == 502 and "network down" in resp.json()["error"]
