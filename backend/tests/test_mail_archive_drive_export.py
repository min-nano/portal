"""直近のメールの Google ドライブへの書き出し（drive_export.py と drive_export_job.py）。

メールの中身の組み立て（本文のテキスト・添付）と Drive の呼び方は本物の email で、
ジョブは IMAP・Drive・Secret Manager・Firestore を偽物に差し替えて確かめる。
"""

import json
from datetime import UTC, date, datetime, timedelta
from email.message import EmailMessage

import pytest

from app.mail_archive import drive_export, drive_export_job, gmail, imap, matching, passwords, store

EMAIL = "me@example.co.jp"
NOW = datetime(2026, 12, 12, 1, 0, tzinfo=UTC)  # 日本時間 12 月 12 日 10 時


def key(n, **headers):
    base = {
        "Message-ID": f"<{n}@example.com>",
        "Date": "Fri, 11 Dec 2026 09:30:00 +0900",
        "From": "Taro <t@example.com>",
        "Subject": f"件名 {n}",
    }
    base.update(headers)
    return matching.key_from_headers(base)


def mail(uid, k=None, flags=("\\Seen",)):
    return imap.Message(uid=uid, key=k, size=1000, flags=frozenset(flags))


def plain(text="本文です。", subject="件名", **headers):
    message = EmailMessage()
    message["From"] = "Taro <t@example.com>"
    message["To"] = "me@icloud.com"
    message["Subject"] = subject
    message["Date"] = "Fri, 11 Dec 2026 09:30:00 +0900"
    message["Message-ID"] = "<1@example.com>"
    for name, value in headers.items():
        message[name.replace("_", "-")] = value
    message.set_content(text)
    return message


# ---------------------------------------------------------------- 名前


def test_mail_id_is_stable_per_folder_and_message():
    a = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    assert a == drive_export.mail_id("INBOX", mail(99, key(1)), 8)  # UID が違っても Message-ID が同じなら同じ
    assert a != drive_export.mail_id("Sent Messages", mail(1, key(1)), 7)
    assert len(a) == 16 and int(a, 16) >= 0
    # Message-ID を使い回す送り手の、日付の違う別のメールは別の id。
    assert a != drive_export.mail_id("INBOX", mail(2, key(1, Date="Sat, 12 Dec 2026 08:00:00 +0900")), 7)
    # Message-ID が無ければ UIDVALIDITY と UID で区別する。
    assert drive_export.mail_id("INBOX", mail(1), 7) != drive_export.mail_id("INBOX", mail(1), 8)


def test_stamp_uses_the_mail_date_in_tokyo_or_the_fallback():
    assert drive_export.stamp(mail(1, key(1)), NOW) == "20261211-0930"
    assert drive_export.stamp(mail(1, key(1, Date="壊れた日付")), NOW) == "20261212-1000"
    assert drive_export.stamp(mail(1), NOW) == "20261212-1000"


def test_parse_name_knows_only_the_job_names():
    assert drive_export.parse_name("20261211-0930_0123456789abcdef.json") == ("0123456789abcdef", True)
    assert drive_export.parse_name("20261211-0930_0123456789abcdef_01_見積書.pdf") == ("0123456789abcdef", False)
    assert drive_export.parse_name("20261211-0930_0123456789abcdef_105_a.pdf") == ("0123456789abcdef", False)
    assert drive_export.parse_name("メモ.txt") is None
    assert drive_export.parse_name("20261211-0930_0123456789abcdef.txt") is None


def test_safe_name_removes_path_separators_and_control_characters():
    assert drive_export.safe_name("a/b\\c\x00d.pdf", "x") == "a b c d.pdf"
    assert drive_export.safe_name("  ", "attachment-1") == "attachment-1"
    assert drive_export.safe_name(None, "attachment-2") == "attachment-2"
    assert len(drive_export.safe_name("あ" * 300, "x")) == 100


# ---------------------------------------------------------------- メールの中身


def test_build_writes_headers_body_and_flags():
    message = plain(Cc="c@example.com", Reply_To="r@example.com")
    exported = drive_export.build(
        message.as_bytes(), "受信トレイ", mail(5, key(1), flags=("\\Flagged",)), "p", NOW
    )
    doc = exported.document
    assert doc["folder"] == "受信トレイ"
    assert doc["message_id"] == "<1@example.com>"
    assert doc["date"] == "2026-12-11T09:30:00+09:00"
    assert doc["from"] == "Taro <t@example.com>" and doc["to"] == "me@icloud.com"
    assert (doc["cc"], doc["reply_to"], doc["subject"]) == ("c@example.com", "r@example.com", "件名")
    assert doc["unread"] is True and doc["flagged"] is True
    assert (doc["body"], doc["body_truncated"]) == ("本文です。", False)
    assert doc["attachments"] == [] and exported.attachments == []
    assert doc["exported_at"] == NOW.isoformat()
    assert json.loads(drive_export.document_bytes(doc).decode("utf-8")) == doc


def test_build_without_a_key_reads_the_message_id_from_the_mail():
    doc = drive_export.build(plain().as_bytes(), "受信トレイ", mail(5), "p", NOW).document
    assert doc["message_id"] == "<1@example.com>" and doc["date"] == "" and doc["unread"] is False


def test_html_only_mail_becomes_text():
    message = EmailMessage()
    message["Subject"] = "お知らせ"
    message.set_content(
        "<html><head><style>p{color:red}</style></head><body><p>一行目&amp; &amp;lt;tag&amp;gt;</p>"
        "<script>alert(1)</script><div>二行目</div><br><br><br><p>三行目</p></body></html>",
        subtype="html",
    )
    doc = drive_export.build(message.as_bytes(), "受信トレイ", mail(1), "p", NOW).document
    assert doc["body"] == "一行目& &lt;tag&gt;\n\n二行目\n\n三行目"


def test_plain_text_is_preferred_over_html():
    message = plain("テキストの本文")
    message.add_alternative("<p>HTML の本文</p>", subtype="html")
    assert drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW).document["body"] == "テキストの本文"


def test_a_long_body_is_cut(monkeypatch):
    monkeypatch.setattr(drive_export, "MAX_BODY_CHARS", 5)
    doc = drive_export.build(plain("0123456789").as_bytes(), "x", mail(1), "p", NOW).document
    assert (doc["body"], doc["body_truncated"]) == ("01234", True)


def test_a_mail_without_a_text_body_has_an_empty_body():
    message = EmailMessage()
    message["Subject"] = "画像だけ"
    message.set_content(b"\x89PNG", maintype="image", subtype="png")
    doc = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW).document
    assert (doc["body"], doc["body_truncated"]) == ("", False)


def test_an_unknown_charset_is_read_as_utf8():
    raw = (
        "Subject: s\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=x-unknown\r\n"
        "Content-Transfer-Encoding: 8bit\r\n\r\n本文\r\n"
    ).encode("utf-8")
    assert drive_export.build(raw, "x", mail(1), "p", NOW).document["body"] == "本文"


def test_a_broken_header_is_left_empty(monkeypatch):
    class Broken:
        def __getitem__(self, name):
            raise ValueError("broken")

    assert drive_export._header(Broken(), "To") == ""


def test_attachments_are_written_as_separate_files(monkeypatch):
    monkeypatch.setattr(drive_export, "MAX_ATTACHMENT_BYTES", 10)
    message = plain()
    message.add_attachment(b"%PDF-1", maintype="application", subtype="pdf", filename="見積書.pdf")
    message.add_attachment(b"0123456789AB", maintype="application", subtype="zip", filename="big.zip")
    message.add_attachment(b"no-name", maintype="application", subtype="octet-stream")
    forwarded = plain("転送された本文", subject="転送")
    message.add_attachment(forwarded)
    exported = drive_export.build(message.as_bytes(), "受信トレイ", mail(1), "20261211-0930_abc", NOW)
    entries = exported.document["attachments"]
    assert [e["name"] for e in entries] == ["見積書.pdf", "big.zip", "attachment-3", "forwarded.eml"]
    assert entries[0] == {
        "name": "見積書.pdf",
        "content_type": "application/pdf",
        "size": 6,
        "file": "20261211-0930_abc_01_見積書.pdf",
    }
    assert entries[1]["file"] is None and "MB を超える" in entries[1]["note"]
    assert entries[2]["file"] == "20261211-0930_abc_03_attachment-3"
    assert entries[3]["content_type"] == "message/rfc822" and entries[3]["file"] is None  # 10 バイトを超える
    assert [(a.name, a.mime_type, a.content) for a in exported.attachments] == [
        ("20261211-0930_abc_01_見積書.pdf", "application/pdf", b"%PDF-1"),
        ("20261211-0930_abc_03_attachment-3", "application/octet-stream", b"no-name"),
    ]


def test_a_forwarded_mail_is_written_as_eml():
    message = plain()
    message.add_attachment(plain("転送された本文", subject="転送"))
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    (attachment,) = exported.attachments
    assert attachment.name == "p_01_forwarded.eml" and attachment.mime_type == "message/rfc822"
    assert b"Subject:" in attachment.content and b"Message-ID: <1@example.com>" in attachment.content


def test_too_many_attachments_and_unreadable_ones_are_listed_only(monkeypatch):
    monkeypatch.setattr(drive_export, "MAX_ATTACHMENTS", 1)
    monkeypatch.setattr(drive_export, "_attachment_bytes", lambda part: None if part.get_filename() == "c" else b"x")
    message = plain()
    for name in ("a", "b", "c"):
        message.add_attachment(b"x", maintype="application", subtype="octet-stream", filename=name)
    entries = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW).document["attachments"]
    assert [e["file"] for e in entries] == ["p_01_a", None, None]
    assert "1 個を超える" in entries[1]["note"] and "読めなかった" in entries[2]["note"]


def test_inline_images_are_not_written():
    message = plain()
    message.add_alternative("<p>本文<img src='cid:logo'></p>", subtype="html")
    message.get_payload()[1].add_related(b"\x89PNG", maintype="image", subtype="png", cid="<logo>")
    message.make_mixed()
    message.add_attachment(b"%PDF", maintype="application", subtype="pdf", filename="a.pdf")
    entries = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW).document["attachments"]
    assert [e["name"] for e in entries] == ["a.pdf"]
    # 添付の印（Content-Disposition: inline）で Content-ID のある部分も飛ばす。
    other = plain()
    other.add_attachment(b"\x89PNG", maintype="image", subtype="png", disposition="inline", cid="<x>")
    assert drive_export.build(other.as_bytes(), "x", mail(1), "p", NOW).document["attachments"] == []


def test_a_forwarded_part_without_a_payload_is_unreadable():
    class Part:
        def get_payload(self, decode=False):
            return None if decode else []

        def get_content_type(self):
            return "message/rfc822"

    assert drive_export._attachment_bytes(Part()) is None


# ---------------------------------------------------------------- Drive


class Resp:
    def __init__(self, status_code=200, data=None, text=None):
        self.status_code = status_code
        self._data = data or {}
        self.text = json.dumps(self._data) if text is None else text

    def json(self):
        if self.text and not self.text.startswith("{"):
            raise ValueError("not json")
        return self._data


class FakeSession:
    def __init__(self, *answers):
        self.answers = list(answers)
        self.calls = []

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        answer = self.answers.pop(0)
        return answer if isinstance(answer, Resp) else Resp(200, answer)


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch):
    monkeypatch.setattr(gmail, "_sleep", lambda seconds: None)


def test_session_uses_only_drive_file(monkeypatch):
    seen = []
    monkeypatch.setattr(
        drive_export.google_drive, "delegated_scoped_session", lambda email, scopes: seen.append((email, scopes))
    )
    drive_export.session(EMAIL)
    assert seen == [(EMAIL, ["https://www.googleapis.com/auth/drive.file"])]


def test_a_remembered_folder_is_used_when_it_is_still_there():
    session = FakeSession({"id": "f1", "trashed": False})
    assert drive_export.ensure_folder(session, "f1") == "f1"
    assert len(session.calls) == 1


def test_a_trashed_or_missing_folder_is_found_by_name_or_created():
    session = FakeSession({"id": "f1", "trashed": True}, {"files": [{"id": "f2"}]})
    assert drive_export.ensure_folder(session, "f1") == "f2"
    assert drive_export.FOLDER_NAME in session.calls[1][2]["params"]["q"]
    session = FakeSession(Resp(404), {"files": []}, {"id": "f3"})
    assert drive_export.ensure_folder(session, "f1") == "f3"
    method, url, kwargs = session.calls[2]
    assert method == "POST" and kwargs["json"]["parents"] == ["root"]
    session = FakeSession({"files": []}, {"id": "f4"})
    assert drive_export.ensure_folder(session, None) == "f4"


def test_list_files_follows_pages():
    session = FakeSession(
        {"files": [{"id": "a"}], "nextPageToken": "t"},
        {"files": [{"id": "b"}]},
    )
    assert drive_export.list_files(session, "f1") == [{"id": "a"}, {"id": "b"}]
    assert session.calls[1][2]["params"]["pageToken"] == "t"
    assert "'f1' in parents" in session.calls[0][2]["params"]["q"]


def test_upload_sends_metadata_and_content_in_one_request():
    session = FakeSession({"id": "new"})
    assert drive_export.upload(session, "f1", "見積書.pdf", b"%PDF", "application/pdf") == "new"
    method, url, kwargs = session.calls[0]
    assert method == "POST" and kwargs["params"]["uploadType"] == "multipart"
    boundary = kwargs["headers"]["Content-Type"].split("boundary=")[1]
    body = kwargs["data"]
    assert body.startswith(f"--{boundary}\r\n".encode()) and body.endswith(f"--{boundary}--\r\n".encode())
    assert '"name": "見積書.pdf"'.encode() in body and b'"parents": ["f1"]' in body
    assert b"Content-Type: application/pdf\r\n\r\n%PDF\r\n" in body


def test_delete_ignores_files_that_are_already_gone():
    session = FakeSession(Resp(204), Resp(404))
    drive_export.delete(session, "a")
    drive_export.delete(session, "b")
    assert [c[0] for c in session.calls] == ["DELETE", "DELETE"]


def test_trash_moves_to_the_trash_and_ignores_files_that_are_gone():
    session = FakeSession({"id": "f1"}, Resp(404))
    drive_export.trash(session, "f1")
    drive_export.trash(session, "f2")
    method, url, kwargs = session.calls[0]
    assert method == "PATCH" and url.endswith("/f1") and kwargs["json"] == {"trashed": True}


def test_drive_rate_limits_sent_as_403_are_retried():
    limit = Resp(403, {"error": {"errors": [{"reason": "userRateLimitExceeded"}]}})
    session = FakeSession(limit, {"id": "ok"})
    assert drive_export.upload(session, "f1", "a", b"", "text/plain") == "ok"
    for other in (
        Resp(403, {"error": {"errors": [{"reason": "insufficientPermissions"}, "x"]}}),
        Resp(403, text="Forbidden"),
    ):
        session = FakeSession(other)
        with pytest.raises(drive_export.DriveExportError):
            drive_export.upload(session, "f1", "a", b"", "text/plain")
        assert len(session.calls) == 1


def test_drive_calls_retry_and_then_fail_readably():
    session = FakeSession(Resp(503), {"id": "ok"})
    assert drive_export.upload(session, "f1", "a", b"", "text/plain") == "ok"
    session = FakeSession(*[Resp(429)] * 5)
    with pytest.raises(drive_export.DriveExportError, match="Google ドライブのファイルの作成に失敗しました"):
        drive_export.upload(session, "f1", "a", b"", "text/plain")
    assert len(session.calls) == 5
    with pytest.raises(drive_export.DriveExportError, match="ファイルの一覧"):
        drive_export.list_files(FakeSession(Resp(403, {"error": {"message": "denied"}})), "f1")


# ---------------------------------------------------------------- ジョブ


class FakeMailbox:
    def __init__(self, folders):
        self.folders_data = folders  # name -> [Message]
        self.raws = {}
        self.fail_open = set()
        self.fail_raw = set()
        self.opened = []
        self.logged_out = False

    def open(self, name, readonly):
        assert readonly  # 書き出しは読むだけ
        if name in self.fail_open:
            raise imap.ImapError(f"フォルダ「{name}」を開けません")
        self.opened.append(name)
        self.current = name
        return 7

    def search_since(self, day):
        self.since = day
        return [m.uid for m in self.folders_data.get(self.current, [])]

    def fetch_headers(self, uids):
        return [m for m in self.folders_data.get(self.current, []) if m.uid in uids]

    def fetch_raw(self, uid):
        if uid in self.fail_raw:
            raise imap.ImapError("読めません")
        return self.raws.get(uid, plain(f"本文 {uid}").as_bytes())

    def logout(self):
        self.logged_out = True


SETTINGS = {
    "host": "imap.mail.me.com",
    "username": "me@icloud.com",
    "password_set": True,
    "drive_export_enabled": True,
    "folders": [
        {"name": "Sent Messages", "label": "Sent Messages", "kind": "sent"},
        {"name": "Archive", "label": "Archive", "kind": "archive"},
    ],
}


@pytest.fixture
def world(monkeypatch):
    class World:
        mailbox = FakeMailbox({"INBOX": [], "Sent Messages": []})
        files = []
        uploads = []
        deleted = []
        trashed = []
        folders = []
        users = {}
        updates = []
        password_error = None
        upload_error = None
        folder_error = None

    w = World()

    def read_password(email):
        if w.password_error:
            raise passwords.SecretError(w.password_error, 404)
        return "app-pass"

    monkeypatch.setattr(passwords, "read_password", read_password)
    monkeypatch.setattr(imap, "connect", lambda host, user, pw: w.mailbox)
    monkeypatch.setattr(drive_export, "session", lambda email: "session")

    def ensure_folder(session, folder_id):
        if w.folder_error:
            raise drive_export.DriveExportError(w.folder_error)
        w.folders.append(folder_id)
        return folder_id or "new-folder"

    monkeypatch.setattr(drive_export, "ensure_folder", ensure_folder)
    monkeypatch.setattr(drive_export, "list_files", lambda session, folder_id: list(w.files))

    def upload(session, folder_id, name, content, mime_type):
        if w.upload_error and w.upload_error in name:
            raise drive_export.DriveExportError("書けません")
        w.uploads.append((folder_id, name, mime_type, content))
        return f"id-{len(w.uploads)}"

    monkeypatch.setattr(drive_export, "upload", upload)
    monkeypatch.setattr(drive_export, "delete", lambda session, file_id: w.deleted.append(file_id))
    monkeypatch.setattr(drive_export, "trash", lambda session, file_id: w.trashed.append(file_id))
    monkeypatch.setattr(store, "list_users", lambda: list(w.users.items()))
    monkeypatch.setattr(store, "get", lambda email: dict(w.users.get(email, {})))

    def update_existing(email, values):
        if email not in w.users:
            return False
        w.updates.append((email, values))
        return True

    monkeypatch.setattr(store, "update_existing", update_existing)
    monkeypatch.setattr(drive_export_job, "_now", lambda: NOW)
    return w


def json_uploads(w):
    return [json.loads(content) for _, name, _, content in w.uploads if name.endswith(".json")]


def test_export_folders_are_the_inbox_and_the_sent_folders():
    assert drive_export_job.export_folders(SETTINGS) == [
        drive_export_job.INBOX,
        {"name": "Sent Messages", "label": "Sent Messages", "kind": "sent"},
    ]
    inbox_as_sent = {"folders": [{"name": "inbox", "kind": "sent"}]}
    assert drive_export_job.export_folders(inbox_as_sent) == [drive_export_job.INBOX]  # 2 回読まない
    assert drive_export_job.export_folders({}) == [drive_export_job.INBOX]


@pytest.mark.parametrize(
    "settings, enabled, cleanup",
    [
        (SETTINGS, True, False),
        ({**SETTINGS, "drive_export_enabled": False}, False, False),
        ({**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f"}, False, True),
        ({**SETTINGS, "password_set": False, "drive_export_folder_id": "f"}, False, False),
        ({"drive_export_enabled": True, "password_set": True}, False, False),
    ],
)
def test_who_is_processed(settings, enabled, cleanup):
    assert drive_export_job.is_enabled(settings) is enabled
    assert drive_export_job.needs_cleanup(settings) is cleanup


def test_new_mail_is_written_with_its_attachments_last_json(world):
    attached = plain()
    attached.add_attachment(b"%PDF", maintype="application", subtype="pdf", filename="図面.pdf")
    world.mailbox = FakeMailbox(
        {"INBOX": [mail(1, key(1), flags=()), mail(2, key(2))], "Sent Messages": [mail(3, key(3))]}
    )
    world.mailbox.raws[1] = attached.as_bytes()
    world.users = {EMAIL: dict(SETTINGS)}
    assert drive_export_job.run() == 0
    names = [name for _, name, _, _ in world.uploads]
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    assert names[:2] == [f"20261211-0930_{one}_01_図面.pdf", f"20261211-0930_{one}.json"]  # 添付が先、JSON が後
    assert len(names) == 4 and all(folder == "new-folder" for folder, *_ in world.uploads)
    docs = json_uploads(world)
    assert [d["folder"] for d in docs] == ["受信トレイ", "受信トレイ", "Sent Messages"]
    assert docs[0]["unread"] is True and docs[0]["attachments"][0]["file"].endswith("図面.pdf")
    assert world.mailbox.since == date(2026, 12, 10)  # 3 日前（その日を含む）から
    assert world.mailbox.opened == ["INBOX", "Sent Messages"] and world.mailbox.logged_out
    ((email, update),) = world.updates
    status = update["drive_export"]
    assert update["drive_export_folder_id"] == "new-folder"
    assert (status["written"], status["already"], status["failed"], status["deleted"]) == (3, 0, 0, 0)
    assert status["since"] == "2026-12-10" and status["error"] is None and status["incomplete"] is False
    assert status["finished_at"] == NOW


def test_written_mail_is_skipped_old_files_are_deleted_and_partial_attachments_rewritten(world):
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    two = drive_export.mail_id("INBOX", mail(2, key(2)), 7)
    old = (NOW - timedelta(days=8)).isoformat().replace("+00:00", "Z")
    recent = (NOW - timedelta(days=1)).isoformat().replace("+00:00", "Z")
    world.files = [
        {"id": "j1", "name": f"20261211-0930_{one}.json", "createdTime": recent},
        {"id": "a1", "name": f"20261211-0930_{one}_01_a.pdf", "createdTime": recent},
        {"id": "a2", "name": f"20261211-0930_{two}_01_a.pdf", "createdTime": recent},  # JSON の無い添付
        {"id": "old", "name": "20261201-0900_ffffffffffffffff.json", "createdTime": old},
        {"id": "other", "name": "メモ.txt", "createdTime": old},  # ジョブの名前でないものは消さない
        {"id": "odd", "name": "20261201-0900_eeeeeeeeeeeeeeee.json", "createdTime": "?"},
    ]
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1)), mail(2, key(2))]})
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    assert world.folders == ["f1"]
    assert world.deleted == ["old", "a2"]
    assert [name for _, name, _, _ in world.uploads] == [f"20261211-0930_{two}.json"]
    status = world.updates[0][1]["drive_export"]
    assert (status["written"], status["already"], status["deleted"]) == (1, 1, 1)


def test_failures_are_noted_and_the_rest_continues(world):
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1)), mail(2, key(2)), mail(3, key(3))]})
    world.mailbox.fail_open = {"Sent Messages"}
    world.mailbox.fail_raw = {1}
    two = drive_export.mail_id("INBOX", mail(2, key(2)), 7)
    world.upload_error = two
    world.users = {EMAIL: dict(SETTINGS)}
    drive_export_job.run()
    status = world.updates[0][1]["drive_export"]
    assert (status["written"], status["failed"]) == (1, 3)
    reasons = [(f["folder"], f["subject"], f["reason"]) for f in status["failures"]]
    assert reasons == [
        ("受信トレイ", "件名 1", "読めません"),
        ("受信トレイ", "件名 2", "書けません"),
        ("Sent Messages", "", "フォルダ「Sent Messages」を開けません"),
    ]


def test_an_unexpected_error_on_one_mail_does_not_stop_the_rest(world, monkeypatch):
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1)), mail(2, key(2))]})
    real_build = drive_export.build

    def build(raw, label, message, prefix, exported_at):
        if message.uid == 1:
            raise AttributeError("broken mime")
        return real_build(raw, label, message, prefix, exported_at)

    monkeypatch.setattr(drive_export, "build", build)
    world.users = {EMAIL: {**SETTINGS, "folders": []}}
    drive_export_job.run()
    status = world.updates[0][1]["drive_export"]
    assert (status["written"], status["failed"], status["error"]) == (1, 1, None)
    assert "AttributeError: broken mime" in status["failures"][0]["reason"]


def test_a_lost_imap_connection_ends_the_users_run(world, monkeypatch):
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1)), mail(2, key(2))]})

    def lost(uid):
        raise OSError("connection reset")

    monkeypatch.setattr(world.mailbox, "fetch_raw", lost)
    world.users = {EMAIL: {**SETTINGS, "folders": []}}
    drive_export_job.run()
    status = world.updates[0][1]["drive_export"]
    assert "connection reset" in status["error"] and status["failed"] == 0
    assert world.mailbox.logged_out


def test_the_failure_list_is_capped(world, monkeypatch):
    monkeypatch.setattr(drive_export_job.common, "MAX_ISSUES", 1)
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1)), mail(2, key(2))]})
    world.mailbox.fail_raw = {1, 2}
    world.users = {EMAIL: {**SETTINGS, "folders": []}}
    drive_export_job.run()
    status = world.updates[0][1]["drive_export"]
    assert status["failed"] == 2 and len(status["failures"]) == 1


def test_a_user_wide_failure_is_kept_as_the_error(world):
    world.password_error = "パスワードがありません"
    world.users = {EMAIL: {**SETTINGS, "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export"]["error"] == "パスワードがありません"
    assert update["drive_export_folder_id"] == "f1"  # 覚えていた id は忘れない


def test_a_drive_failure_still_logs_out_of_imap(world):
    world.folder_error = "Drive に触れません"
    world.users = {EMAIL: dict(SETTINGS)}
    drive_export_job.run()
    assert "Drive に触れません" in world.updates[0][1]["drive_export"]["error"]
    assert world.mailbox.logged_out


def test_running_out_of_time_stops_and_marks_it_incomplete(world, monkeypatch):
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1)), mail(2, key(2))], "Sent Messages": [mail(3, key(3))]})
    world.users = {EMAIL: dict(SETTINGS)}
    clock = iter([0, 0, 0, 0, 10**9])  # 1 通目の後で時間切れ
    monkeypatch.setattr(drive_export_job.time, "monotonic", lambda: next(clock, 10**9))
    drive_export_job.run()
    status = world.updates[0][1]["drive_export"]
    assert status["written"] == 1 and status["incomplete"] is True
    assert world.mailbox.opened == ["INBOX"]


def test_running_out_of_time_between_folders(world, monkeypatch):
    world.mailbox = FakeMailbox({"INBOX": [], "Sent Messages": [mail(3, key(3))]})
    world.users = {EMAIL: dict(SETTINGS)}
    clock = iter([0, 0, 0, 10**9])  # 受信トレイの後で時間切れ
    monkeypatch.setattr(drive_export_job.time, "monotonic", lambda: next(clock, 10**9))
    drive_export_job.run()
    status = world.updates[0][1]["drive_export"]
    assert status["incomplete"] is True and world.mailbox.opened == ["INBOX"]


def test_later_users_wait_for_the_next_run_when_time_is_up(world, monkeypatch):
    world.users = {EMAIL: dict(SETTINGS)}
    clock = iter([0, 10**9])
    monkeypatch.setattr(drive_export_job.time, "monotonic", lambda: next(clock, 10**9))
    drive_export_job.run()
    assert world.updates == []


def test_users_without_the_export_are_skipped_and_changed_settings_are_reread(world, monkeypatch):
    world.users = {
        "off@example.co.jp": {**SETTINGS, "drive_export_enabled": False},
        EMAIL: dict(SETTINGS),
    }
    # 一覧を読んだ後に書き出しをやめた。
    monkeypatch.setattr(store, "get", lambda email: {**SETTINGS, "drive_export_enabled": False})
    drive_export_job.run()
    assert world.updates == [] and world.uploads == []


def test_results_are_not_written_when_the_settings_were_deleted(world, monkeypatch):
    world.users = {EMAIL: dict(SETTINGS)}
    monkeypatch.setattr(store, "update_existing", lambda email, values: False)
    drive_export_job.run()  # 落ちずに終わる


def test_stopped_users_only_have_old_files_deleted_then_the_folder(world):
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    old = (NOW - timedelta(days=8)).isoformat()
    recent = (NOW - timedelta(days=1)).isoformat()
    world.files = [
        {"id": "old", "name": f"20261201-0900_{one}.json", "createdTime": old},
        {"id": "new", "name": f"20261211-0900_{one}_01_a", "createdTime": recent},
    ]
    stopped = {**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f1"}
    world.users = {EMAIL: dict(stopped)}
    drive_export_job.run()
    assert world.deleted == ["old"] and world.uploads == []
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] == "f1" and update["drive_export"]["stopped"] is True
    assert update["drive_export"]["deleted"] == 1
    # 残りも古くなれば、フォルダも消して id を忘れる。
    world.files = [{"id": "new", "name": f"20261211-0900_{one}_01_a", "createdTime": old}]
    world.updates.clear()
    drive_export_job.run()
    assert world.deleted[-1] == "new" and world.trashed == ["f1"]  # フォルダは完全には消さず、ゴミ箱へ
    assert world.updates[0][1]["drive_export_folder_id"] is None


def test_a_failed_cleanup_keeps_the_folder_for_the_next_run(world, monkeypatch):
    def broken(session, folder_id):
        raise drive_export.DriveExportError("一覧を読めません")

    monkeypatch.setattr(drive_export, "list_files", broken)
    world.users = {EMAIL: {**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] == "f1" and "一覧を読めません" in update["drive_export"]["error"]


def test_now_is_aware():
    assert drive_export_job._now().tzinfo is UTC
