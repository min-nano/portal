"""Gmail（gmail.py）・Secret Manager（passwords.py）・ジョブの起動（jobs.py）・Firestore（store.py）。

どれも HTTP やクライアントを偽物に差し替え、送る中身と、答えの読み方を確かめる。
"""

import base64
import json
import time
from datetime import UTC, datetime, timedelta

import pytest
import requests
from google.api_core import exceptions as google_exceptions
from google.cloud.firestore import DELETE_FIELD

from app import google_drive, settings_store
from app.mail_archive import gmail, jobs, matching, passwords, store


class Resp:
    def __init__(self, status=200, body=None, headers=None):
        self.status_code = status
        self._body = body if body is not None else {}
        self.headers = headers or {}

    def json(self):
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


class FakeSession:
    """AuthorizedSession の代役。(method, url) ごとに答えを順に返す。"""

    def __init__(self, answers):
        self.answers = answers  # (method, url の末尾) -> [Resp, ...] か Resp
        self.calls = []

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        for (m, suffix), answer in self.answers.items():
            if m == method and url.endswith(suffix):
                if isinstance(answer, list):
                    return answer.pop(0) if len(answer) > 1 else answer[0]
                return answer
        raise AssertionError(f"想定していない呼び出し: {method} {url}")

    def get(self, url, **kwargs):
        return self.request("GET", url, **kwargs)

    def post(self, url, **kwargs):
        return self.request("POST", url, **kwargs)

    def delete(self, url, **kwargs):
        return self.request("DELETE", url, **kwargs)


# --- Gmail -----------------------------------------------------------------


def metadata(message_id, internal_ms, mid="<a@example.com>", labels=(), size=1000):
    headers = [
        {"name": "Message-Id", "value": mid},
        {"name": "Date", "value": "Tue, 10 Nov 2026 09:00:00 +0900"},
        {"name": "From", "value": "t@example.com"},
        {"name": "Subject", "value": "s"},
    ]
    if mid is None:
        headers = headers[1:]
    return Resp(
        body={
            "id": message_id,
            "internalDate": str(internal_ms),
            "sizeEstimate": size,
            "labelIds": list(labels),
            "payload": {"headers": headers},
        }
    )


def test_session_is_delegated_with_the_given_scopes(monkeypatch):
    seen = []
    monkeypatch.setattr(google_drive, "delegated_scoped_session", lambda e, s: seen.append((e, s)) or "S")
    assert gmail.session("me@example.co.jp", gmail.DELETE_SCOPES) == "S"
    assert seen == [("me@example.co.jp", ["https://www.googleapis.com/auth/gmail.metadata"])]
    assert gmail.COPY_SCOPES == [
        "https://www.googleapis.com/auth/gmail.insert",
        "https://www.googleapis.com/auth/gmail.metadata",
    ]


def test_delegated_scoped_session_uses_the_cached_delegated_credentials(monkeypatch):
    seen = []
    monkeypatch.setattr(google_drive, "_cached_credentials", lambda scopes, subject: seen.append((scopes, subject)) or "creds")
    monkeypatch.setattr(google_drive, "AuthorizedSession", lambda creds: ("session", creds))
    assert google_drive.delegated_scoped_session("me@example.co.jp", ("a", "b")) == ("session", "creds")
    assert seen == [(["a", "b"], "me@example.co.jp")]


def test_sleep_waits(monkeypatch):
    slept = []
    monkeypatch.setattr(gmail.time, "sleep", slept.append)
    gmail._sleep(3)
    assert slept == [3]


def test_scan_reads_newest_first_and_stops_after_a_page_older_than_the_oldest(capsys):
    day = 24 * 60 * 60 * 1000
    oldest = 1_000_000  # 秒
    session = FakeSession(
        {
            ("GET", "/messages"): [
                Resp(body={"messages": [{"id": "1"}, {"id": "2"}], "nextPageToken": "p2"}),
                Resp(body={"messages": [{"id": "3"}], "nextPageToken": "p3"}),
                Resp(body={"messages": [{"id": "4"}]}),
            ],
            ("GET", "/messages/1"): metadata("1", oldest * 1000 + day, labels=["TRASH"]),
            ("GET", "/messages/2"): metadata("2", oldest * 1000, mid=None),  # Message-ID 無し
            ("GET", "/messages/3"): metadata("3", oldest * 1000 - 3 * day),  # 余裕の 2 日より古い
            ("GET", "/messages/4"): metadata("4", 0),
        }
    )
    found = gmail.scan(session, oldest)
    assert [m.id for m in found] == ["1", "3"]
    assert found[0].trashed and not found[1].trashed
    assert found[0].key.message_id == "<a@example.com>"
    lists = [c for c in session.calls if c[1].endswith("/messages")]
    assert [c[2]["params"].get("pageToken") for c in lists] == [None, "p2"]
    assert lists[0][2]["params"]["includeSpamTrash"] == "true"
    assert session.calls[1][2]["params"]["metadataHeaders"] == list(matching.HEADERS)
    out = capsys.readouterr().out.splitlines()  # 進み具合（ページごと。どこまで遡ったか）
    assert out == [
        "  Gmail: 新しい順に 1970-01-10 ごろまで読みます",
        "  Gmail: 2 通を確かめました（1970-01-13 まで）",
        "  Gmail: 3 通を確かめました（1970-01-09 まで）",
    ]


def test_scan_reads_everything_when_the_oldest_is_unknown(capsys):
    session = FakeSession(
        {
            ("GET", "/messages"): [
                Resp(body={"messages": [{"id": "1"}], "nextPageToken": "p2"}),
                Resp(body={}),
            ],
            ("GET", "/messages/1"): metadata("1", 0),
        }
    )
    assert [m.id for m in gmail.scan(session, None)] == ["1"]
    assert "Gmail: 全部を新しい順に読みます" in capsys.readouterr().out


def test_scan_keeps_going_past_pages_without_keys(capsys):
    session = FakeSession(
        {
            ("GET", "/messages"): [
                Resp(body={"messages": [{"id": "1"}], "nextPageToken": "p2"}),
                Resp(body={"messages": []}),
            ],
            ("GET", "/messages/1"): metadata("1", 0, mid=None),
        }
    )
    assert gmail.scan(session, 10**9) == []
    assert "  Gmail: 1 通を確かめました\n" in capsys.readouterr().out  # 照合キーが無ければ日付は出さない


def test_scan_stops_at_the_deadline(monkeypatch):
    session = FakeSession({("GET", "/messages"): Resp(body={"messages": [], "nextPageToken": "p2"})})
    ticks = iter([0, 10**9])
    monkeypatch.setattr(gmail.time, "monotonic", lambda: next(ticks))
    with pytest.raises(gmail.OutOfTime):
        gmail.scan(session, None, deadline=100)
    assert len(session.calls) == 1


def test_scan_skips_a_message_that_vanished_after_listing():
    session = FakeSession(
        {
            ("GET", "/messages"): Resp(body={"messages": [{"id": "1"}, {"id": "2"}]}),
            ("GET", "/messages/1"): Resp(404, {"error": {"message": "Not Found"}}),
            ("GET", "/messages/2"): metadata("2", 0),
        }
    )
    assert [m.id for m in gmail.scan(session, None)] == ["2"]


def test_requests_are_retried_on_rate_limits(monkeypatch):
    slept = []
    monkeypatch.setattr(gmail, "_sleep", slept.append)
    session = FakeSession({("GET", "/messages"): [Resp(429), Resp(503), Resp(body={})]})
    assert gmail.scan(session, None) == []
    assert slept == [1, 2]


def test_a_lasting_failure_is_an_error(monkeypatch):
    monkeypatch.setattr(gmail, "_sleep", lambda s: None)
    session = FakeSession({("GET", "/messages"): Resp(500, {"error": {"message": "backend"}})})
    with pytest.raises(gmail.GmailError, match="一覧の読み出しに失敗しました"):
        gmail.scan(session, None)
    assert len(session.calls) == 5
    session = FakeSession({("GET", "/messages"): Resp(403, {"error": {"message": "forbidden"}})})
    with pytest.raises(gmail.GmailError, match="forbidden"):
        gmail.scan(session, None)
    assert len(session.calls) == 1


def test_insert_sends_the_raw_message_with_labels_and_the_date_header():
    session = FakeSession({("POST", "/upload/gmail/v1/users/me/messages"): Resp(body={"id": "new"})})
    raw = b"Subject: x\r\n\r\n--imap-gmail-archive-boundary\r\n"  # 本文に境界の文字があっても壊れない
    assert gmail.insert(session, raw, ["SENT", "UNREAD"]) == "new"
    _, _, kwargs = session.calls[0]
    assert kwargs["params"] == {"internalDateSource": "dateHeader", "uploadType": "multipart"}
    boundary = kwargs["headers"]["Content-Type"].split("boundary=")[1]
    assert boundary == "imap-gmail-archive-boundary-x"
    parts = kwargs["data"].split(f"--{boundary}".encode())
    assert json.loads(parts[1].split(b"\r\n\r\n", 1)[1]) == {"labelIds": ["SENT", "UNREAD"]}
    assert parts[2].split(b"\r\n\r\n", 1)[1] == raw + b"\r\n"


def test_a_large_message_is_sent_with_a_resumable_upload(monkeypatch):
    monkeypatch.setattr(gmail, "MULTIPART_LIMIT_BYTES", 10)
    session = FakeSession(
        {
            ("POST", "/upload/gmail/v1/users/me/messages"): Resp(headers={"Location": "https://up/session-1"}),
            ("PUT", "https://up/session-1"): Resp(body={"id": "big"}),
        }
    )
    raw = b"Subject: x\r\n\r\n" + b"a" * 20
    assert gmail.insert(session, raw, ["SENT"]) == "big"
    (_, _, start), (_, _, upload) = session.calls
    assert start["params"] == {"uploadType": "resumable", "internalDateSource": "dateHeader"}
    assert json.loads(start["data"]) == {"labelIds": ["SENT"]}
    assert start["headers"]["X-Upload-Content-Type"] == "message/rfc822"
    assert start["headers"]["X-Upload-Content-Length"] == str(len(raw))
    assert upload["data"] == raw
    assert upload["headers"] == {"Content-Type": "message/rfc822"}


def test_a_resumable_upload_without_a_location_is_an_error(monkeypatch):
    monkeypatch.setattr(gmail, "MULTIPART_LIMIT_BYTES", 10)
    session = FakeSession({("POST", "/upload/gmail/v1/users/me/messages"): Resp()})
    with pytest.raises(gmail.GmailError, match="送り先の URL"):
        gmail.insert(session, b"x" * 20, [])


# --- Secret Manager -----------------------------------------------------------


@pytest.fixture
def secret_session(monkeypatch):
    def install(answers):
        session = FakeSession(answers)
        monkeypatch.setattr(passwords, "_session", lambda: (session, "proj"))
        return session

    return install


def test_secret_names_depend_on_the_channel_and_a_hash_of_the_email(monkeypatch):
    monkeypatch.setenv("SETTINGS_CHANNEL_PATH", "preview-channels/pr-12")
    name = passwords.secret_id("Me@Example.co.jp")
    assert name.startswith("imap-password--pr-12--")
    assert len(name.rsplit("--", 1)[1]) == 40
    assert "example" not in name
    assert name == passwords.secret_id(" me@example.co.jp ")
    monkeypatch.setenv("SETTINGS_CHANNEL_PATH", "static-channels/production")
    assert passwords.secret_id("me@example.co.jp").startswith("imap-password--production--")


def test_put_password_creates_adds_and_destroys_old_versions(secret_session):
    sid = passwords.secret_id("me@example.co.jp")
    secret = f"projects/proj/secrets/{sid}"
    session = secret_session(
        {
            ("POST", "/projects/proj/secrets"): Resp(409),
            ("POST", f"{sid}:addVersion"): Resp(body={"name": f"{secret}/versions/3"}),
            ("GET", f"{sid}/versions"): Resp(
                body={
                    "versions": [
                        {"name": f"{secret}/versions/4"},  # 同時に保存された新しい版は残す
                        {"name": f"{secret}/versions/3"},
                        {"name": f"{secret}/versions/2"},
                    ]
                }
            ),
            ("POST", "versions/2:destroy"): Resp(),
        }
    )
    passwords.put_password("me@example.co.jp", "app-pass")
    create, add, listing, destroy = session.calls
    assert create[2]["params"] == {"secretId": sid}
    assert create[2]["json"]["labels"] == {"portal-channel": "development", "portal-tool": "imap-gmail-archive"}
    assert create[2]["json"]["replication"]["userManaged"]["replicas"] == [{"location": "asia-northeast1"}]
    assert base64.b64decode(add[2]["json"]["payload"]["data"]) == b"app-pass"
    assert listing[2]["params"] == {"filter": "state:ENABLED"}
    assert destroy[1].endswith("versions/2:destroy")


@pytest.mark.parametrize(
    "failing, message",
    [
        (("POST", "/projects/proj/secrets"), "シークレットの作成"),
        (("POST", ":addVersion"), "保存に失敗"),
        (("GET", "/versions"), "古い版の確認"),
        (("POST", ":destroy"), "古い版の破棄"),
    ],
)
def test_put_password_failures(secret_session, failing, message):
    answers = {
        ("POST", "/projects/proj/secrets"): Resp(200),
        ("POST", ":addVersion"): Resp(body={"name": "v/3"}),
        ("GET", "/versions"): Resp(body={"versions": [{"name": "v/2"}]}),
        ("POST", ":destroy"): Resp(),
    }
    answers[failing] = Resp(403, {"error": {"message": "denied"}})
    secret_session(answers)
    with pytest.raises(passwords.SecretError, match=message):
        passwords.put_password("me@example.co.jp", "pw")


def test_read_password(secret_session):
    data = base64.b64encode("ぱす".encode()).decode()
    secret_session({("GET", "/versions/latest:access"): Resp(body={"payload": {"data": data}})})
    assert passwords.read_password("me@example.co.jp") == "ぱす"
    secret_session({("GET", "/versions/latest:access"): Resp(404)})
    with pytest.raises(passwords.SecretError, match="保存されていません"):
        passwords.read_password("me@example.co.jp")
    secret_session({("GET", "/versions/latest:access"): Resp(403, ValueError("not json"))})
    with pytest.raises(passwords.SecretError, match="読み出しに失敗しました（Secret Manager: HTTP 403）"):
        passwords.read_password("me@example.co.jp")


def test_delete_password(secret_session):
    sid = passwords.secret_id("me@example.co.jp")
    session = secret_session({("DELETE", sid): Resp(404)})
    passwords.delete("me@example.co.jp")
    assert session.calls[0][1].endswith(f"/projects/proj/secrets/{sid}")
    secret_session({("DELETE", sid): Resp(500)})
    with pytest.raises(passwords.SecretError, match="削除"):
        passwords.delete("me@example.co.jp")


def test_the_secret_manager_session_is_made_once(monkeypatch):
    calls = []
    monkeypatch.setattr(passwords, "_state", {})
    monkeypatch.setattr(passwords.google.auth, "default", lambda scopes: calls.append(scopes) or ("cred", "proj"))
    monkeypatch.setattr(passwords, "AuthorizedSession", lambda c: ("session", c))
    assert passwords._session() == (("session", "cred"), "proj")
    assert passwords._session() == (("session", "cred"), "proj")
    assert calls == [["https://www.googleapis.com/auth/cloud-platform"]]


def test_without_a_project_the_secret_manager_cannot_be_used(monkeypatch):
    monkeypatch.setattr(passwords, "_state", {})
    monkeypatch.setattr(passwords.google.auth, "default", lambda scopes: ("cred", None))
    with pytest.raises(passwords.SecretError, match="プロジェクト ID"):
        passwords._session()


# --- 削除のジョブの起動 ---------------------------------------------------------

JOB = "projects/proj/locations/asia-northeast1/jobs/mail-archive-delete"


def test_start_delete_job_runs_the_named_job(monkeypatch):
    session = FakeSession({("POST", f"{JOB}:run"): Resp()})
    monkeypatch.setattr(jobs, "_session", lambda: session)
    monkeypatch.setenv("MAIL_ARCHIVE_DELETE_JOB", f" {JOB} ")
    jobs.start_delete_job()
    assert session.calls == [("POST", f"https://run.googleapis.com/v2/{JOB}:run", {"json": {}})]


def test_start_delete_job_failures(monkeypatch):
    monkeypatch.delenv("MAIL_ARCHIVE_DELETE_JOB", raising=False)
    with pytest.raises(jobs.JobError, match="この環境にはありません"):
        jobs.start_delete_job()
    monkeypatch.setenv("MAIL_ARCHIVE_DELETE_JOB", JOB)
    monkeypatch.setattr(jobs, "_session", lambda: FakeSession({("POST", ":run"): Resp(403)}))
    with pytest.raises(jobs.JobError) as raised:
        jobs.start_delete_job()
    assert str(raised.value) == "削除のジョブを起動できませんでした（HTTP 403）。承認は残したので、もう一度押してください。"

    class Unreachable:
        def post(self, url, json):
            raise requests.ConnectionError("down")

    monkeypatch.setattr(jobs, "_session", Unreachable)
    with pytest.raises(jobs.JobError, match="（ConnectionError）。承認は残したので"):
        jobs.start_delete_job()


def test_start_dry_run_job(monkeypatch):
    dry = "projects/proj/locations/asia-northeast1/jobs/mail-archive-dry-run"
    session = FakeSession({("POST", f"{dry}:run"): Resp()})
    monkeypatch.setattr(jobs, "_session", lambda: session)
    monkeypatch.setenv("MAIL_ARCHIVE_DRY_RUN_JOB", dry)
    jobs.start_dry_run_job()
    assert session.calls[0][1] == f"https://run.googleapis.com/v2/{dry}:run"
    monkeypatch.delenv("MAIL_ARCHIVE_DRY_RUN_JOB")
    with pytest.raises(jobs.JobError, match="ドライランのジョブがこの環境にはありません（依頼は残した）"):
        jobs.start_dry_run_job()


def test_start_job_runs_the_given_job(monkeypatch):
    copy = "projects/proj/locations/asia-northeast1/jobs/mail-archive-copy"
    session = FakeSession({("POST", f"{copy}:run"): [Resp(), Resp(500)]})
    monkeypatch.setattr(jobs, "_session", lambda: session)
    jobs.start_job(copy)
    assert session.calls == [("POST", f"https://run.googleapis.com/v2/{copy}:run", {"json": {}})]
    with pytest.raises(jobs.JobError, match="HTTP 500"):
        jobs.start_job(copy)
    with pytest.raises(jobs.JobError, match="名前が正しくありません"):
        jobs.start_job("mail-archive-copy")


def test_start_job_reports_auth_and_network_failures(monkeypatch, capsys):
    import google.auth.exceptions

    for error in (google.auth.exceptions.RefreshError("no token"), requests.ConnectionError("down")):

        class Broken:
            def post(self, url, json, error=error):
                raise error

        monkeypatch.setattr(jobs, "_session", Broken)
        with pytest.raises(jobs.JobError) as raised:
            jobs.start_job("projects/p/locations/r/jobs/j")
        # 画面に出す文言には例外の種類だけを入れ、例外の文はログに残す
        assert str(raised.value) == f"ジョブを起動できませんでした（{type(error).__name__}）。"
        assert repr(error) in capsys.readouterr().err


def test_the_run_session_is_made_once(monkeypatch):
    calls = []
    monkeypatch.setattr(jobs, "_state", {})
    monkeypatch.setattr(jobs.google.auth, "default", lambda scopes: calls.append(scopes) or ("cred", "p"))
    monkeypatch.setattr(jobs, "AuthorizedSession", lambda c: ("session", c))
    assert jobs._session() == ("session", "cred")
    assert jobs._session() == ("session", "cred")
    assert len(calls) == 1


# --- Firestore ---------------------------------------------------------------


class Snapshot:
    def __init__(self, doc_id, data, update_time=None):
        self.id = doc_id
        self._data = data
        self.update_time = update_time

    @property
    def exists(self):
        return self._data is not None

    def to_dict(self):
        return self._data


class Document:
    def __init__(self, client, path):
        self.client = client
        self.path = path

    def get(self):
        return Snapshot(self.path.rsplit("/", 1)[1], self.client.docs.get(self.path), self.client.versions.get(self.path))

    def _write(self, values):
        self.client.docs[self.path] = values
        self.client.clock += 1
        self.client.versions[self.path] = self.client.clock

    def set(self, values, merge=False):
        if self.client.fail:
            raise RuntimeError("down")
        current = dict(self.client.docs.get(self.path) or {}) if merge else {}
        current.update(values)
        self._write(current)

    def update(self, values, option=None):
        if self.client.fail:
            raise RuntimeError("down")
        if self.path not in self.client.docs:
            raise google_exceptions.NotFound("missing")
        if option is not None and self.client.versions.get(self.path) != option:
            raise google_exceptions.FailedPrecondition("changed")
        current = dict(self.client.docs[self.path])
        for name, value in values.items():
            target = current
            *parents, leaf = name.split(".")
            for parent in parents:
                target[parent] = dict(target.get(parent) or {})
                target = target[parent]
            if value is DELETE_FIELD:
                target.pop(leaf, None)
            else:
                target[leaf] = value
        self._write(current)

    def create(self, values):
        if self.path in self.client.docs or self.client.always_conflict:
            raise google_exceptions.AlreadyExists("exists")
        self._write(values)

    def delete(self, option=None):
        if self.client.fail:
            raise RuntimeError("down")
        if option is not None:
            if self.path not in self.client.docs:
                raise google_exceptions.NotFound("missing")
            if self.client.versions.get(self.path) != option:
                raise google_exceptions.FailedPrecondition("changed")
        self.client.docs.pop(self.path, None)
        self.client.versions.pop(self.path, None)


class Collection:
    def __init__(self, client, path):
        self.client = client
        self.path = path

    def stream(self):
        if self.client.fail:
            raise RuntimeError("down")
        prefix = self.path + "/"
        return [
            Snapshot(p[len(prefix):], d)
            for p, d in self.client.docs.items()
            if p.startswith(prefix) and "/" not in p[len(prefix):]
        ]


class Client:
    def __init__(self):
        self.docs = {}
        self.versions = {}
        self.clock = 0
        self.fail = False
        self.always_conflict = False

    def document(self, path):
        return Document(self, path)

    def collection(self, path):
        return Collection(self, path)

    def write_option(self, last_update_time):
        return last_update_time


@pytest.fixture
def firestore(monkeypatch):
    client = Client()
    monkeypatch.setattr(settings_store, "_client", lambda: client)
    return client


USER_DOC = "static-channels/development/mail_archive/me@example.co.jp"
LOCK_DOC = "static-channels/development/mail_archive_locks/me@example.co.jp"


def test_user_documents_merge_and_delete(firestore):
    assert store.get("me@example.co.jp") == {}
    store.merge("me@example.co.jp", {"host": "h"})
    store.merge("me@example.co.jp", {"copy": {"copied": 1}})
    assert firestore.docs[USER_DOC] == {"host": "h", "copy": {"copied": 1}}
    assert store.list_users() == [("me@example.co.jp", {"host": "h", "copy": {"copied": 1}})]
    store.delete("me@example.co.jp")
    assert store.get("me@example.co.jp") == {}


def test_store_failures_are_wrapped(firestore):
    firestore.fail = True
    for call in (
        lambda: store.merge("me@example.co.jp", {}),
        lambda: store.delete("me@example.co.jp"),
        store.list_users,
    ):
        with pytest.raises(settings_store.SettingsError, match="Firestore"):
            call()


def test_an_email_with_a_slash_is_refused(firestore):
    with pytest.raises(settings_store.SettingsError, match="メールアドレス"):
        store.get("a/b@example.co.jp")
    with pytest.raises(settings_store.SettingsError):
        store.get("")


def test_locks_are_exclusive_until_they_expire(firestore, monkeypatch):
    now = datetime(2026, 12, 1, tzinfo=UTC)
    monkeypatch.setattr(store, "_now", lambda: now)
    first = store.acquire("me@example.co.jp", "copy", minutes=10)
    assert first
    assert store.acquire("me@example.co.jp", "delete", minutes=10) is None
    now += timedelta(minutes=11)
    second = store.acquire("me@example.co.jp", "delete", minutes=10)  # 期限切れは取り直す
    assert second and second != first
    assert firestore.docs[LOCK_DOC]["kind"] == "delete"
    store.release("me@example.co.jp", first)  # 取り直された印は、前の持ち主には消せない
    assert LOCK_DOC in firestore.docs
    store.release("me@example.co.jp", second)
    assert LOCK_DOC not in firestore.docs
    store.release("me@example.co.jp", second)  # 無ければ何もしない


def test_a_lock_without_a_deadline_is_taken_over(firestore):
    firestore.docs[LOCK_DOC] = {}
    assert store.acquire("me@example.co.jp", "copy", minutes=10)


def test_losing_the_race_after_an_expired_lock(firestore):
    firestore.always_conflict = True
    assert store.acquire("me@example.co.jp", "copy", minutes=10) is None


def test_an_expired_lock_changed_by_another_run_is_not_deleted(firestore, monkeypatch):
    firestore.docs[LOCK_DOC] = {"until": datetime(2000, 1, 1, tzinfo=UTC)}
    firestore.versions[LOCK_DOC] = 1
    real_get = Document.get

    def get_then_someone_else_retakes(self):
        snapshot = real_get(self)
        firestore.versions[LOCK_DOC] = 2  # 読んだ後に、ほかの実行が取り直した
        return snapshot

    monkeypatch.setattr(Document, "get", get_then_someone_else_retakes)
    assert store.acquire("me@example.co.jp", "copy", minutes=10) is None
    assert LOCK_DOC in firestore.docs


def test_an_expired_lock_that_vanished_is_retaken(firestore, monkeypatch):
    def get_after_it_was_released(self):
        return Snapshot("x", None)

    firestore.docs[LOCK_DOC] = {"until": datetime(2000, 1, 1, tzinfo=UTC)}

    calls = []

    def create_conflicts_once(self, values):
        calls.append(1)
        if len(calls) == 1:
            raise google_exceptions.AlreadyExists("exists")
        firestore.docs[self.path] = values

    monkeypatch.setattr(Document, "get", get_after_it_was_released)
    monkeypatch.setattr(Document, "create", create_conflicts_once)
    assert store.acquire("me@example.co.jp", "copy", minutes=10)


def test_release_ignores_a_lock_changed_meanwhile(firestore, monkeypatch):
    token = store.acquire("me@example.co.jp", "copy", minutes=10)
    real_get = Document.get

    def get_then_change(self):
        snapshot = real_get(self)
        firestore.versions[LOCK_DOC] += 1
        return snapshot

    monkeypatch.setattr(Document, "get", get_then_change)
    store.release("me@example.co.jp", token)
    assert LOCK_DOC in firestore.docs


def test_replace_keeping_folders_drops_the_rest_but_keeps_the_jobs_folders(firestore):
    assert store.replace_keeping_folders("me@example.co.jp", {"removed": True}, create=False) == {}
    assert USER_DOC not in firestore.docs  # 無ければ作らない
    folders = {"drive_export_folder_id": "f1", "drive_export_old_folders": [{"id": "f0"}]}
    store.merge("me@example.co.jp", {"host": "h", "delete": {"approved_cutoff": "d"}, **folders})
    written = store.replace_keeping_folders("me@example.co.jp", {"removed": True}, create=False)
    assert written == firestore.docs[USER_DOC] == {"removed": True, **folders}
    store.delete("me@example.co.jp")
    assert store.replace_keeping_folders("me@example.co.jp", {"host": "h"}, create=True) == {"host": "h"}
    assert firestore.docs[USER_DOC] == {"host": "h"}


def test_replace_keeping_folders_keeps_a_folder_written_meanwhile(firestore, monkeypatch):
    """読んだ後に書き出しのジョブがフォルダを書いたら、読み直して、そのフォルダを残す。"""
    store.merge("me@example.co.jp", {"host": "h"})
    real_get = Document.get
    calls = []

    def get_then_job_writes(self):
        snapshot = real_get(self)
        if not calls:
            store.update_existing("me@example.co.jp", {"drive_export_folder_id": "new"})
        calls.append(1)
        return snapshot

    monkeypatch.setattr(Document, "get", get_then_job_writes)
    store.replace_keeping_folders("me@example.co.jp", {"removed": True}, create=False)
    assert firestore.docs[USER_DOC] == {"removed": True, "drive_export_folder_id": "new"} and len(calls) == 2


def test_replace_keeping_folders_retries_a_create_that_raced(firestore, monkeypatch):
    real_create = Document.create

    def someone_else_first(self, values):
        monkeypatch.setattr(Document, "create", real_create)
        real_create(self, {"drive_export_folder_id": "f1"})
        raise google_exceptions.AlreadyExists("exists")

    monkeypatch.setattr(Document, "create", someone_else_first)
    store.replace_keeping_folders("me@example.co.jp", {"host": "h"}, create=True)
    assert firestore.docs[USER_DOC] == {"host": "h", "drive_export_folder_id": "f1"}


def test_replace_keeping_folders_gives_up_and_wraps_failures(firestore, monkeypatch):
    pauses = []
    monkeypatch.setattr(store.time, "sleep", pauses.append)
    store.merge("me@example.co.jp", {"host": "h"})
    real_get = Document.get

    def always_changed(self):
        snapshot = real_get(self)
        firestore.versions[USER_DOC] += 1
        return snapshot

    monkeypatch.setattr(Document, "get", always_changed)
    with pytest.raises(settings_store.SettingsError, match="同時に") as raised:
        store.replace_keeping_folders("me@example.co.jp", {"removed": True}, create=False)
    assert raised.value.status == 409 and pauses == pytest.approx([0.1, 0.2, 0.3, 0.4])
    monkeypatch.setattr(Document, "get", real_get)
    firestore.fail = True
    with pytest.raises(settings_store.SettingsError, match="Firestore"):
        store.replace_keeping_folders("me@example.co.jp", {"removed": True}, create=False)


def test_folder_fields_are_the_ones_the_export_job_writes():
    from app.mail_archive import drive_export_job

    assert tuple(drive_export_job.folder_fields(None, [])) == store.FOLDER_FIELDS


LATER = datetime(2026, 12, 12, 12, tzinfo=UTC)


def test_delete_if_removed_waits_for_the_cleanup(firestore):
    store.delete_if_removed("me@example.co.jp", LATER)  # 無ければ何もしない
    store.merge("me@example.co.jp", {"host": "h"})
    store.delete_if_removed("me@example.co.jp", LATER)  # 消していない設定は残す
    assert USER_DOC in firestore.docs
    for left in ({"drive_export_folder_id": "f1"}, {"drive_export_old_folders": [{"id": "f0"}]}):
        store.merge("me@example.co.jp", {"removed": True, "drive_export_folder_id": None, **left})
        store.delete_if_removed("me@example.co.jp", LATER)  # フォルダが残っていれば、まだ片付けの途中
        assert USER_DOC in firestore.docs
    # 消したばかり（removed_before より後に消した）なら、書き出しの途中の実行のために残す。
    empty = {"removed": True, "drive_export_folder_id": None, "drive_export_old_folders": []}
    store.merge("me@example.co.jp", {**empty, "removed_at": LATER})
    store.delete_if_removed("me@example.co.jp", LATER)
    assert USER_DOC in firestore.docs
    store.merge("me@example.co.jp", {**empty, "removed_at": LATER - timedelta(seconds=1)})
    store.delete_if_removed("me@example.co.jp", LATER)
    assert USER_DOC not in firestore.docs
    store.merge("me@example.co.jp", empty)  # 時刻の無い印も消す
    store.delete_if_removed("me@example.co.jp", LATER)
    assert USER_DOC not in firestore.docs


def test_delete_if_removed_keeps_a_document_changed_meanwhile(firestore, monkeypatch):
    store.merge("me@example.co.jp", {"removed": True})
    real_get = Document.get

    def get_then_change(self):
        snapshot = real_get(self)
        firestore.versions[USER_DOC] += 1
        return snapshot

    monkeypatch.setattr(Document, "get", get_then_change)
    store.delete_if_removed("me@example.co.jp", LATER)
    assert USER_DOC in firestore.docs


def test_delete_if_removed_wraps_failures(firestore):
    store.merge("me@example.co.jp", {"removed": True})
    firestore.fail = True
    with pytest.raises(settings_store.SettingsError, match="Firestore"):
        store.delete_if_removed("me@example.co.jp", LATER)


def test_update_existing_writes_nested_fields_only_when_the_document_exists(firestore):
    assert store.update_existing("me@example.co.jp", {"copy": {"copied": 1}}) is False
    assert USER_DOC not in firestore.docs
    store.merge("me@example.co.jp", {"host": "h", "delete": {"approved_cutoff": "d", "moved": 0}})
    assert store.update_existing("me@example.co.jp", {"delete.moved": 3}) is True
    assert firestore.docs[USER_DOC] == {"host": "h", "delete": {"approved_cutoff": "d", "moved": 3}}
    firestore.fail = True
    with pytest.raises(settings_store.SettingsError, match="Firestore"):
        store.update_existing("me@example.co.jp", {"x": 1})


def test_release_all_frees_what_this_run_holds(firestore, capsys):
    token = store.acquire("me@example.co.jp", "copy", minutes=10)
    assert store._held == {"me@example.co.jp": token}
    store.release_all()
    assert LOCK_DOC not in firestore.docs and store._held == {}
    store.release("me@example.co.jp", token)  # 後から finally で外しても何もしない


def test_a_lock_not_taken_is_not_remembered(firestore):
    firestore.always_conflict = True
    assert store.acquire("me@example.co.jp", "copy", minutes=10) is None
    assert store._held == {}


def test_release_all_keeps_going_after_a_failure(firestore, monkeypatch, capsys):
    store._held.update({"a@example.co.jp": "t1", "b@example.co.jp": "t2"})
    released = []

    def release(email, token):
        if email == "a@example.co.jp":
            raise RuntimeError("down")
        released.append(email)

    monkeypatch.setattr(store, "release", release)
    try:
        store.release_all()
    finally:
        store._held.clear()
    assert released == ["b@example.co.jp"]
    assert "a@example.co.jp: 処理中の印を外せませんでした（down）" in capsys.readouterr().out


def test_a_failed_acquire_is_not_remembered(firestore, monkeypatch):
    def broken(self, values):
        raise RuntimeError("down")

    monkeypatch.setattr(Document, "create", broken)
    with pytest.raises(RuntimeError):
        store.acquire("me@example.co.jp", "copy", minutes=10)
    assert store._held == {}


def test_pacer_spaces_out_the_starts(monkeypatch):
    now = [100.0]
    slept = []
    monkeypatch.setattr(gmail.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(gmail, "_sleep", slept.append)
    pacer = gmail._Pacer(4)
    pacer.wait()
    pacer.wait()
    pacer.wait()
    assert slept == [0.25, 0.5]  # 毎秒 4 回まで（2 回目は 0.25 秒後、3 回目は 0.5 秒後に始める）
    now[0] = 200.0
    pacer.wait()  # 間が空いていれば待たない
    assert slept == [0.25, 0.5]


def test_a_failure_in_a_page_stops_the_rest_of_it(monkeypatch):
    import threading

    started = []
    release = threading.Event()

    def message(session, message_id):
        started.append(message_id)
        if message_id == "2":
            raise gmail.GmailError("down")
        release.wait(5)  # 1 本目（先に並んだもの）は、失敗が返ってくるまで動いたまま

    monkeypatch.setattr(gmail, "_message", message)
    monkeypatch.setattr(gmail, "_WORKERS", 2)
    with pytest.raises(gmail.GmailError):
        gmail._read_page("session", [str(i) for i in range(1, 50)], gmail._Pacer(10**6))
    release.set()
    assert len(started) <= 3  # 残りは取りやめる（49 通を読み切るまで待たない）


def test_a_page_keeps_the_order(monkeypatch):
    def message(session, message_id):
        time.sleep(0.01 * (5 - int(message_id)))  # 後のほうが先に終わる
        return message_id

    monkeypatch.setattr(gmail, "_message", message)
    assert gmail._read_page("session", ["1", "2", "3", "4"], gmail._Pacer(10**6)) == ["1", "2", "3", "4"]


class _Creds:
    def __init__(self, expiry):
        self.expiry = expiry
        self.refreshed = 0

    def refresh(self, request):
        self.refreshed += 1


class _CredSession:
    def __init__(self, expiry):
        self.credentials = _Creds(expiry)


def test_the_token_is_refreshed_before_reading_in_parallel_only_when_it_runs_short():
    soon = _CredSession(datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=5))
    later = _CredSession(datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=50))
    unknown = _CredSession(None)
    for session in (soon, later, unknown):
        gmail._refresh_if_needed(session)
    assert (soon.credentials.refreshed, later.credentials.refreshed, unknown.credentials.refreshed) == (1, 0, 1)
    gmail._refresh_if_needed("no-credentials")  # 偽物のセッションには何もしない
