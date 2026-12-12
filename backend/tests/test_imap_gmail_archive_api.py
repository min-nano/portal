"""IMAP メール取り込みツールの API（app/tools/imap_gmail_archive.py）。

設定はいつもサインインした本人の分だけを読み書きする。パスワードは入れたときだけ
IMAP で確かめて Secret Manager へ書き、画面には返さない。
"""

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
    def __init__(self):
        self.logged_out = False

    def folders(self):
        return FOLDERS

    def logout(self):
        self.logged_out = True


@pytest.fixture
def env(monkeypatch):
    class Env:
        docs = {}
        secrets = {}
        connects = []
        login_error = None
        started = 0
        job_error = None

    e = Env()
    monkeypatch.setattr(imap, "validate_host", lambda host: host.strip().lower())

    def connect(host, username, password):
        e.connects.append((host, username, password))
        if e.login_error:
            raise ImapError(e.login_error, 400)
        return FakeMailbox()

    monkeypatch.setattr(imap, "connect", connect)
    monkeypatch.setattr(store, "get", lambda email: dict(e.docs.get(email, {})))

    def merge(email, values):
        e.docs[email] = {**e.docs.get(email, {}), **values}

    monkeypatch.setattr(store, "merge", merge)
    monkeypatch.setattr(store, "delete", lambda email: e.docs.pop(email, None))
    monkeypatch.setattr(passwords, "put_password", lambda email, pw: e.secrets.__setitem__(email, pw))
    monkeypatch.setattr(passwords, "delete", lambda email: e.secrets.pop(email, None))

    def start():
        if e.job_error:
            raise jobs.JobError(e.job_error)
        e.started += 1

    monkeypatch.setattr(jobs, "start_delete_job", start)
    monkeypatch.setenv("MAIL_ARCHIVE_DELETE_JOB", "projects/p/locations/r/jobs/mail-archive-delete")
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


def test_check_connection_lists_folders_without_saving(client, env):
    resp = client.post(f"{URL}/connection", json={"host": "IMAP.mail.me.com", "username": "me", "password": "pw"})
    assert resp.status_code == 200
    assert resp.json() == {"folders": AVAILABLE}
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
    resp = client.post(f"{URL}/approve")
    assert resp.status_code == 200
    view = resp.json()
    assert view["delete"]["approved_cutoff"] == "2026-11-12"
    assert view["delete"]["incomplete"] is False  # 時間切れの続きを待つ表示に戻す
    assert view["copy"]["finished_at"] == "2026-12-12T02:00:00+00:00"  # 日時は ISO 8601 で返す
    assert view["copy"]["failures"] == [{"date": "2026-11-01"}]
    assert env.started == 1


def test_approve_needs_a_finished_successful_copy(client, env):
    resp = client.post(f"{URL}/approve")
    assert resp.status_code == 409 and "まだコピーが終わっていない" in resp.json()["error"]
    env.docs[TEST_EMAIL] = {"copy": finished_copy(error="ログインできません")}
    resp = client.post(f"{URL}/approve")
    assert resp.status_code == 409 and "失敗した" in resp.json()["error"]
    assert env.started == 0


def test_approval_is_kept_when_the_job_cannot_start(client, env):
    env.docs[TEST_EMAIL] = {"copy": finished_copy()}
    env.job_error = "削除のジョブを起動できませんでした。"
    resp = client.post(f"{URL}/approve")
    assert resp.status_code == 503
    assert env.docs[TEST_EMAIL]["delete"]["approved_cutoff"] == "2026-11-12"


def test_without_a_delete_job_the_page_is_told(client, env, monkeypatch):
    monkeypatch.delenv("MAIL_ARCHIVE_DELETE_JOB")
    assert client.get(f"{URL}/settings").json()["deleteJobAvailable"] is False
    env.docs[TEST_EMAIL] = {"copy": finished_copy()}
    resp = client.post(f"{URL}/approve")
    assert resp.status_code == 409 and "削除のジョブが無い" in resp.json()["error"]
    assert "delete" not in env.docs[TEST_EMAIL]  # 動かない承認は残さない


def test_external_users_cannot_use_the_tool(external_client, env):
    assert external_client.get(f"{URL}/settings").status_code == 403
