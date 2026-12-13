"""IMAP と Gmail のメールの照合キー（mail_archive/matching.py）と、ジョブに共通の部品（common.py）。"""

from datetime import date

from app.mail_archive import common, gmail, imap, matching


def key(**headers):
    base = {
        "Message-ID": "<a@example.com>",
        "Date": "Tue, 10 Nov 2026 09:00:00 +0900",
        "From": "Taro <taro@example.com>",
        "Subject": "見積もり",
    }
    base.update(headers)
    return matching.key_from_headers({k: v for k, v in base.items() if v is not None})


def test_the_same_mail_gives_the_same_key_however_the_headers_are_written():
    a = key()
    b = matching.key_from_headers(
        {
            "message-id": " <a@example.com> ",
            "date": "Tue, 10 Nov 2026 00:00:00 +0000",  # 同じ時刻の別の書き方
            "from": "=?UTF-8?B?5aSq6YOO?= <TARO@example.com>",  # 表示名の違い・大文字
            "subject": "=?UTF-8?B?6KaL56mN44KC44KK?=",  # 「見積もり」の MIME エンコード
        }
    )
    assert a == b


def test_any_difference_in_the_four_headers_gives_another_key():
    a = key()
    assert key(**{"Message-ID": "<b@example.com>"}) != a
    assert key(Date="Tue, 10 Nov 2026 09:00:01 +0900") != a
    assert key(From="jiro@example.com") != a
    assert key(Subject="見積もり（再送）") != a


def test_a_mail_without_message_id_has_no_key():
    assert key(**{"Message-ID": None}) is None
    assert key(**{"Message-ID": "   "}) is None


def test_an_unreadable_date_is_kept_as_text_and_has_no_epoch():
    k = key(Date="いつか")
    assert k.date == "raw:いつか"
    assert matching.epoch(k) is None
    assert key(Date=None).date == "raw:"
    assert matching.epoch(key()) == 1794268800


def test_a_date_without_a_zone_is_read_as_utc():
    assert key(Date="Tue, 10 Nov 2026 00:00:00 -0000").date == key().date


def test_a_from_without_an_address_and_a_broken_encoding_are_kept_as_they_are():
    assert key(From="Undisclosed").sender == "undisclosed"
    assert key(Subject="=?bogus?Q?x?=").subject == "=?bogus?Q?x?="


def test_headers_are_read_from_the_imap_fetch_bytes():
    raw = (
        b"Message-ID: <a@example.com>\r\nDate: Tue, 10 Nov 2026 09:00:00 +0900\r\n"
        b"From: Taro <taro@example.com>\r\nSubject: =?UTF-8?B?6KaL56mN44KC44KK?=\r\n\r\n"
    )
    headers = matching.headers_from_bytes(raw)
    assert matching.key_from_headers(headers) == key()
    assert matching.headers_from_bytes(b"Subject: x\r\n\r\n") == {"Subject": "x"}


def test_sizes_match_within_the_tolerance():
    assert matching.sizes_match(10_000, 10_121)  # Gmail が足す Received の分
    assert matching.sizes_match(10_000, 10_000)
    assert matching.sizes_match(10_000, 10_160)
    assert not matching.sizes_match(10_000, 10_161)
    assert not matching.sizes_match(10_000, 9_999)  # Gmail のほうが小さくはならない
    assert not matching.sizes_match(1_000_000, 1_019_000)  # 大きいメールでも幅は同じ


# --- common.py ---------------------------------------------------------------


def message(uid=1, k=None, size=1000, flags=()):
    return imap.Message(uid=uid, key=k, size=size, flags=frozenset(flags))


def gmail_message(k, size=1000, labels=()):
    return gmail.GmailMessage(id="g", key=k, size=size, internal_ms=0, labels=frozenset(labels))


FOLDER = {"name": "Sent Messages", "label": "Sent Messages", "kind": "sent"}


def test_oldest_epoch_is_the_oldest_date_or_none_when_one_is_unreadable():
    older = key(Date="Mon, 09 Nov 2026 09:00:00 +0900")
    candidates = [common.Candidate(FOLDER, message(k=key())), common.Candidate(FOLDER, message(k=older))]
    assert common.oldest_epoch(candidates) == matching.epoch(older)
    candidates.append(common.Candidate(FOLDER, message(k=key(Date="?"))))
    assert common.oldest_epoch(candidates) is None


def test_find_needs_the_same_key_and_a_close_size_and_can_leave_out_the_trash():
    k = key()
    by_key = common.index([gmail_message(k, size=50_000), gmail_message(k, labels=["TRASH"])])
    assert common.find(by_key, message(k=k), include_trashed=True).labels == {"TRASH"}
    assert common.find(by_key, message(k=k), include_trashed=False) is None
    assert common.find(by_key, message(k=key(Subject="別")), include_trashed=True) is None


def test_an_issue_names_the_folder_subject_and_tokyo_time():
    issue = common.issue(common.Candidate(FOLDER, message(k=key())), "理由")
    assert issue == {
        "folder": "Sent Messages",
        "subject": "見積もり",
        "date": "2026-11-10 09:00",
        "reason": "理由",
    }
    no_key = common.issue(common.Candidate({"name": "X"}, message(k=None)), "理由")
    assert no_key["folder"] == "X" and no_key["subject"] == "" and no_key["date"] == ""
    assert common.issue(common.Candidate(FOLDER, message(k=key(Date="?"))), "r")["date"] == ""


def test_the_time_budget_comes_from_the_environment(monkeypatch):
    monkeypatch.delenv("MAIL_ARCHIVE_TIME_BUDGET_MINUTES", raising=False)
    assert common.time_budget_seconds() == 360 * 60
    monkeypatch.setenv("MAIL_ARCHIVE_TIME_BUDGET_MINUTES", "10")
    assert common.time_budget_seconds() == 600
    monkeypatch.setenv("MAIL_ARCHIVE_TIME_BUDGET_MINUTES", "0")
    assert common.time_budget_seconds() == 60
    monkeypatch.setenv("MAIL_ARCHIVE_TIME_BUDGET_MINUTES", "x")
    assert common.time_budget_seconds() == 360 * 60


class FakeMailbox:
    def __init__(self, folders):
        self.folders = folders  # name -> [Message]
        self.opened = []
        self.capabilities = {"IMAP4REV1"}

    def open(self, name, readonly):
        self.opened.append((name, readonly))
        self.current = name
        return 1

    def search_before(self, day):
        self.day = day
        return [m.uid for m in self.folders[self.current]]

    def fetch_headers(self, uids):
        return [m for m in self.folders[self.current] if m.uid in uids]


def test_collect_reads_each_folder_before_the_cutoff():
    box = FakeMailbox({"A": [message(1)], "B": [message(2), message(3)]})
    folders = [{"name": "A"}, {"name": "B"}]
    found = common.collect(box, folders, date(2026, 11, 1), readonly=True)
    assert [(c.folder["name"], c.message.uid) for c in found] == [("A", 1), ("B", 2), ("B", 3)]
    assert box.opened == [("A", True), ("B", True)]
    assert box.day == date(2026, 11, 1)


def test_raw_utf8_headers_match_the_text_gmail_returns():
    raw = "Message-ID: <a@b>\r\nSubject: 日本語の件名\r\nFrom: 山田 <Taro@Example.jp>\r\n\r\n".encode()
    imap_key = matching.key_from_headers(matching.headers_from_bytes(raw))
    gmail_key = matching.key_from_headers(
        {"Message-ID": "<a@b>", "Subject": "日本語の件名", "From": "山田 <taro@example.jp>"}
    )
    assert imap_key == gmail_key
    assert imap_key.subject == "日本語の件名"
