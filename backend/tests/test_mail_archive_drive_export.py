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
OWNER = drive_export.owner_tag(EMAIL)


def mine(**item):
    """ジョブがこの利用者のために作ったファイル（印つき）。"""
    return {**item, "properties": {drive_export.OWNER_PROPERTY: OWNER}}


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


def test_mail_id_is_stable_per_message():
    a = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    assert a == drive_export.mail_id("INBOX", mail(99, key(1)), 8)  # UID が違っても Message-ID が同じなら同じ
    assert a == drive_export.mail_id("Archive", mail(5, key(1)), 9)  # アーカイブへ移されても同じ
    assert len(a) == 16 and int(a, 16) >= 0
    # Message-ID を使い回す送り手の、日付の違う別のメールは別の id。
    assert a != drive_export.mail_id("INBOX", mail(2, key(1, Date="Sat, 12 Dec 2026 08:00:00 +0900")), 7)
    # Message-ID が無ければフォルダと UIDVALIDITY・UID で区別する。
    assert drive_export.mail_id("INBOX", mail(1), 7) != drive_export.mail_id("INBOX", mail(1), 8)
    assert drive_export.mail_id("INBOX", mail(1), 7) != drive_export.mail_id("Archive", mail(1), 7)


def test_stamp_uses_the_mail_date_in_tokyo_or_the_fallback():
    assert drive_export.stamp(mail(1, key(1)), NOW) == "20261211-0930"
    assert drive_export.stamp(mail(1, key(1, Date="壊れた日付")), NOW) == "20261212-1000"
    assert drive_export.stamp(mail(1), NOW) == "20261212-1000"


def test_stamp_pads_old_years_so_the_name_is_still_the_jobs():
    ancient = key(1, Date="Mon, 1 Jan 999 00:00:00 +0000")
    name = f"{drive_export.stamp(mail(1, ancient), NOW)}_0123456789abcdef.json"
    assert name.startswith("0999") and drive_export.parse_name(name) == ("0123456789abcdef", True)


def test_parse_name_knows_only_the_job_names():
    assert drive_export.parse_name("20261211-0930_0123456789abcdef.json") == ("0123456789abcdef", True)
    assert drive_export.parse_name("20261211-0930_0123456789abcdef_01_見積書.pdf") == ("0123456789abcdef", False)
    assert drive_export.parse_name("20261211-0930_0123456789abcdef_105_a.pdf") == ("0123456789abcdef", False)
    assert drive_export.parse_name("メモ.txt") is None
    assert drive_export.parse_name("20261211-0930_0123456789abcdef.txt") is None


def test_files_are_the_users_only_with_the_job_name_and_their_mark():
    assert OWNER == drive_export.owner_tag(" Me@Example.co.jp ") and EMAIL not in OWNER
    name = "20261211-0930_0123456789abcdef.json"
    assert drive_export.is_mine(mine(name=name), OWNER)
    assert not drive_export.is_mine(mine(name="メモ.txt"), OWNER)
    assert not drive_export.is_mine({"name": name}, OWNER)
    assert not drive_export.is_mine({"name": name, "properties": None}, OWNER)
    assert not drive_export.is_mine(mine(name=name), drive_export.owner_tag("other@example.co.jp"))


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


def test_html_without_a_closing_head_keeps_the_body():
    # </head> を書かないメールでも、<body> からは読む（<title> の中身は本文に入れない）。
    source = "<html><head><meta charset=utf-8><title>題</title><body><p>大事な本文</p></body></html>"
    assert drive_export.html_to_text(source) == "大事な本文"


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
    # HTML の本文と同じ段（multipart/mixed）にあっても、cid: で参照される画像は飛ばす（大文字・小文字は見ない）。
    flat = plain()
    flat.add_alternative("<p><img src='cid:Logo@x'></p>", subtype="html")
    flat.make_mixed()
    flat.add_attachment(b"\x89PNG", maintype="image", subtype="png", disposition="inline", cid="<logo@X>")
    assert drive_export.build(flat.as_bytes(), "x", mail(1), "p", NOW).document["attachments"] == []


def apple_mail_with_photo():
    """Apple Mail の形: 本文の途中に写真を置くと、inline で Content-ID のある写真の前後で text/plain が分かれる。"""
    message = plain("写真を送ります。")
    message.make_mixed()
    message.add_attachment(
        b"\xff\xd8JPEG", maintype="image", subtype="jpeg", disposition="inline", filename="IMG_0001.jpeg", cid="<p1>"
    )
    message.add_attachment("よろしくお願いします。", subtype="plain", disposition="inline")
    return message


def test_apple_mail_inline_photo_is_written_and_the_body_is_joined():
    exported = drive_export.build(apple_mail_with_photo().as_bytes(), "x", mail(1), "p", NOW)
    assert [e["name"] for e in exported.document["attachments"]] == ["IMG_0001.jpeg"]
    assert [a.name for a in exported.attachments] == ["p_01_IMG_0001.jpeg"]
    assert exported.document["body"] == "写真を送ります。\nよろしくお願いします。"


def test_apple_mail_rich_text_attachments_are_found_under_the_alternative():
    """Apple Mail の HTML のメール: alternative[text/plain, mixed[text/html, 添付, text/html]]。"""
    message = plain("前の文\n\n後ろの文")
    rich = EmailMessage()
    rich.set_content("<p>前の文</p>", subtype="html")
    rich.make_mixed()
    rich.add_attachment(
        b"%PDF", maintype="application", subtype="pdf", disposition="inline", filename="図面.pdf", cid="<d1>"
    )
    rich.add_attachment("<p>後ろの文</p>", subtype="html", disposition="inline")
    message.make_alternative()
    message.attach(rich)
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert [e["name"] for e in exported.document["attachments"]] == ["図面.pdf"]
    assert exported.document["body"] == "前の文\n\n後ろの文"


def test_an_html_body_split_around_an_attachment_is_joined():
    message = EmailMessage()
    message.set_content("<p>前の文</p>", subtype="html")
    message.make_mixed()
    message.add_attachment(b"%PDF", maintype="application", subtype="pdf", filename="a.pdf")
    message.add_attachment("<p>後ろの文</p>", subtype="html", disposition="inline")
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert [e["name"] for e in exported.document["attachments"]] == ["a.pdf"]
    assert exported.document["body"] == "前の文\n後ろの文"


def part(content, subtype, **kwargs):
    piece = EmailMessage()
    if isinstance(content, bytes):
        piece.set_content(content, maintype="application", subtype=subtype, **kwargs)
    else:
        piece.set_content(content, subtype=subtype, **kwargs)
    return piece


def multipart(kind, *children):
    container = EmailMessage()
    container.set_type(f"multipart/{kind}")
    for child in children:
        container.attach(child)
    return container


def test_an_apple_rich_mail_inside_another_container_keeps_its_attachments():
    rich = multipart("alternative", part("前\n後", "plain"), multipart(
        "mixed", part("<p>前</p>", "html"), part(b"%PDF", "pdf", filename="図面.pdf", disposition="inline"),
        part("<p>後</p>", "html"),
    ))
    message = multipart("mixed", rich, part(b"%PDF", "pdf", filename="見積.pdf"))
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert [e["name"] for e in exported.document["attachments"]] == ["図面.pdf", "見積.pdf"]
    assert exported.document["body"] == "前\n後"


def test_attachments_in_every_version_of_an_alternative_are_written_once():
    pdf = part(b"%PDF", "pdf", filename="a.pdf")
    message = multipart(
        "alternative",
        multipart("mixed", part("前", "plain"), pdf, part("後", "plain")),
        multipart("mixed", part("<p>前</p>", "html"), part(b"%PDF", "pdf", filename="a.pdf"), part("<p>後</p>", "html")),
    )
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert [e["name"] for e in exported.document["attachments"]] == ["a.pdf"]
    assert exported.document["body"] == "前\n後"  # 見せる版（text/plain のある版）の中で分かれた本文もつなぐ


def test_an_attachment_only_in_the_plain_version_is_still_written():
    message = multipart(
        "alternative",
        multipart("mixed", part("本文", "plain"), part(b"%PDF", "pdf", filename="a.pdf")),
        part("<p>本文</p>", "html"),
    )
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert [e["name"] for e in exported.document["attachments"]] == ["a.pdf"]
    assert exported.document["body"] == "本文"


def test_text_pieces_of_either_kind_are_kept_in_order():
    """HTML の本文の後ろに、メーリングリストが text/plain の文を足したもの。どちらも本文に、表示の順で入れる。"""
    message = multipart(
        "mixed", part("<p>本文</p>", "html"), part(b"%PDF", "pdf", filename="a.pdf"), part("配信停止はこちら", "plain")
    )
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["body"] == "本文\n配信停止はこちら"
    assert [e["name"] for e in exported.document["attachments"]] == ["a.pdf"]


def test_resources_of_a_related_part_are_not_written():
    """related のルート以外は埋め込み（名前があっても）。attachment のものだけを書く。"""
    banner = EmailMessage()
    banner.set_content(b"PNG", maintype="image", subtype="png", disposition="inline")
    logo = EmailMessage()
    logo.set_content(b"PNG", maintype="image", subtype="png", filename="logo.png", disposition="inline", cid="<l@x>")
    named = part(b"%PDF", "pdf", filename="a.pdf", disposition="inline")
    attached = part(b"%PDF2", "pdf", filename="b.pdf")
    html = part('<p>本文</p><img src="cid:l@x">', "html")
    message = multipart("alternative", part("本文", "plain"), multipart("related", html, banner, logo, named, attached))
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert [e["name"] for e in exported.document["attachments"]] == ["b.pdf"]


def test_the_root_of_a_related_part_follows_its_start_parameter():
    image = EmailMessage()
    image.set_content(b"PNG", maintype="image", subtype="png", disposition="inline", cid="<i@x>")
    html = part("<p>本文</p>", "html", cid="<r@x>")
    message = multipart("related", image, html)
    message.set_param("start", "<r@x>")
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["attachments"] == []
    assert exported.document["body"] == "本文"
    # start が指すものが無ければ、最初のパートをルートにする。
    message.set_param("start", "<missing@x>")
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert [e["content_type"] for e in exported.document["attachments"]] == ["image/png"]


def test_the_plain_version_is_the_body_even_when_it_comes_last():
    message = multipart("alternative", multipart("related", part("<p>HTML の版</p>", "html")), part("テキストの版", "plain"))
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["body"] == "テキストの版"


def test_repeated_pieces_of_the_body_are_all_kept():
    message = multipart(
        "mixed", part("写真:", "plain"), part(b"A", "pdf", filename="1.pdf"), part("写真:", "plain"),
        part(b"B", "pdf", filename="2.pdf"), part("\n", "plain"),
    )
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["body"] == "写真:\n写真:"  # 中身の無いかけら（Apple Mail の末尾の改行だけのもの）はつながない


def test_other_versions_of_an_alternative_only_give_files():
    """Apple Watch 向け（text/watch-html）などの版は書かない。"""
    watch = EmailMessage()
    watch.set_content("<b>本文</b>", subtype="watch-html")
    message = multipart("alternative", part("本文", "plain"), watch, part("<p>本文</p>", "html"))
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["body"] == "本文" and exported.document["attachments"] == []


def test_an_empty_plain_version_falls_back_to_the_html_version():
    message = multipart("alternative", part("", "plain"), part("<p>本当の本文</p>", "html"))
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["body"] == "本当の本文"


def test_a_multipart_without_its_boundary_is_written_as_a_file():
    raw = b"Content-Type: multipart/mixed; boundary=zz\n\nhello body text\n"
    exported = drive_export.build(raw, "x", mail(1), "p", NOW)
    assert [e["content_type"] for e in exported.document["attachments"]] == ["multipart/mixed"]


def test_a_named_inline_text_file_is_an_attachment_not_the_body():
    message = multipart(
        "mixed", part("<p>前</p>", "html"), part("LOG", "plain", filename="log.txt", disposition="inline"),
        part("<p>後</p>", "html"),
    )
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["body"] == "前\n後"
    assert [e["name"] for e in exported.document["attachments"]] == ["log.txt"]


def test_a_mail_that_is_only_a_named_text_file_uses_it_as_the_body():
    message = part("メモ", "plain", filename="memo.txt", disposition="inline")
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["body"] == "メモ" and exported.document["attachments"] == []


def test_a_mail_that_is_only_a_file_writes_the_file():
    exported = drive_export.build(part(b"%PDF", "pdf", filename="a.pdf").as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["body"] == ""
    assert [e["name"] for e in exported.document["attachments"]] == ["a.pdf"]


def test_an_empty_multipart_is_skipped():
    raw = (
        b"Content-Type: multipart/mixed; boundary=a\n\n--a\nContent-Type: multipart/alternative; boundary=b\n\n--b--\n"
        b"--a\nContent-Type: text/plain\n\nhi\n--a--\n"
    )
    exported = drive_export.build(raw, "x", mail(1), "p", NOW)
    assert exported.document["body"] == "hi" and exported.document["attachments"] == []


def test_a_percent_encoded_cid_still_marks_the_logo_as_embedded():
    message = EmailMessage()
    message.set_content("<p>本文</p><img src=\"cid:logo%40x.example\">", subtype="html")
    message.make_mixed()
    message.add_attachment(
        b"PNG", maintype="image", subtype="png", disposition="inline", filename="logo.png", cid="<logo@x.example>"
    )
    exported = drive_export.build(message.as_bytes(), "x", mail(1), "p", NOW)
    assert exported.document["attachments"] == []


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
        if self.text and not self.text.startswith(("{", "[")):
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


def test_session_uses_the_drive_scope(monkeypatch):
    seen = []
    monkeypatch.setattr(
        drive_export.google_drive, "delegated_scoped_session", lambda email, scopes: seen.append((email, scopes))
    )
    drive_export.session(EMAIL)
    assert seen == [(EMAIL, ["https://www.googleapis.com/auth/drive"])]


def test_a_chosen_folder_is_checked():
    ok = {
        "id": "f9",
        "name": "メールの受け箱",
        "mimeType": drive_export._FOLDER_MIME,
        "trashed": False,
        "capabilities": {"canAddChildren": True},
    }
    session = FakeSession(ok)
    assert drive_export.check_folder(session, "f9") == {"id": "f9", "name": "メールの受け箱", "driveId": None}
    assert session.calls[0][2]["params"]["supportsAllDrives"] == "true"
    for answer, message in [
        (Resp(404), "見つかりません"),
        (Resp(403), "見つかりません"),
        ({**ok, "mimeType": "application/pdf"}, "フォルダを選んで"),
        ({**ok, "trashed": True}, "ゴミ箱"),
        ({**ok, "capabilities": {"canAddChildren": False}}, "書き込む権限"),
        ({k: v for k, v in ok.items() if k != "capabilities"}, "書き込む権限"),
        ({**ok, "driveId": "d1"}, "コンテンツ管理者"),  # 共有ドライブの投稿者はファイルを消せない
    ]:
        with pytest.raises(drive_export.DriveExportError, match=message) as caught:
            drive_export.check_folder(FakeSession(answer), "f9")
        assert caught.value.status == 400
    shared = {**ok, "driveId": "d1", "capabilities": {"canAddChildren": True, "canTrashChildren": True}}
    assert drive_export.check_folder(FakeSession(shared), "f9") == {"id": "f9", "name": "メールの受け箱", "driveId": "d1"}
    with pytest.raises(drive_export.DriveExportError, match="正しくありません"):
        drive_export.check_folder(FakeSession(), "../files")


def test_folder_state():
    assert drive_export.folder_state(FakeSession({"id": "f1", "trashed": False}), "f1") == "ok"
    assert drive_export.folder_state(FakeSession({"id": "f1", "trashed": True}), "f1") == "trashed"
    assert drive_export.folder_state(FakeSession(Resp(404)), "f1") == "lost"


def test_a_rate_limit_that_lasts_is_not_taken_for_a_missing_folder():
    # 上限の 403 がやり直しても続くときは、「消された・権限が無い」ではなく、一時的な失敗として止める。
    limit = Resp(403, {"error": {"errors": [{"reason": "rateLimitExceeded"}]}})
    with pytest.raises(drive_export.DriveExportError) as caught:
        drive_export.folder_state(FakeSession(*[limit] * drive_export._RETRIES), "f1")
    assert caught.value.status == 502
    with pytest.raises(drive_export.DriveExportError) as caught:
        drive_export.check_folder(FakeSession(*[limit] * drive_export._RETRIES), "f9")
    assert caught.value.status == 502


def test_list_files_follows_pages():
    session = FakeSession(
        {"files": [{"id": "a"}], "nextPageToken": "t"},
        {"files": [{"id": "b"}]},
    )
    assert drive_export.list_files(session, "f1") == [{"id": "a"}, {"id": "b"}]
    assert session.calls[1][2]["params"]["pageToken"] == "t"
    assert "'f1' in parents" in session.calls[0][2]["params"]["q"]
    assert "corpora" not in session.calls[0][2]["params"]
    session = FakeSession({"files": []})
    drive_export.list_files(session, "f1", "d1")
    assert (session.calls[0][2]["params"]["corpora"], session.calls[0][2]["params"]["driveId"]) == ("drive", "d1")


def test_upload_sends_metadata_and_content_in_one_request():
    session = FakeSession({"id": "new"})
    assert drive_export.upload(session, "f1", "見積書.pdf", b"%PDF", "application/pdf", OWNER) == "new"
    method, url, kwargs = session.calls[0]
    assert method == "POST" and kwargs["params"]["uploadType"] == "multipart"
    boundary = kwargs["headers"]["Content-Type"].split("boundary=")[1]
    body = kwargs["data"]
    assert body.startswith(f"--{boundary}\r\n".encode()) and body.endswith(f"--{boundary}--\r\n".encode())
    assert '"name": "見積書.pdf"'.encode() in body and b'"parents": ["f1"]' in body
    assert b"Content-Type: application/pdf\r\n\r\n%PDF\r\n" in body
    assert f'"properties": {{"{drive_export.OWNER_PROPERTY}": "{OWNER}"}}'.encode() in body


def test_trash_moves_to_the_trash_and_ignores_files_that_are_gone():
    session = FakeSession({"id": "f1"}, Resp(404))
    drive_export.trash(session, "f1")
    drive_export.trash(session, "f2")
    method, url, kwargs = session.calls[0]
    assert method == "PATCH" and url.endswith("/f1") and kwargs["json"] == {"trashed": True}
    assert kwargs["params"]["supportsAllDrives"] == "true"


def test_drive_rate_limits_sent_as_403_are_retried():
    limit = Resp(403, {"error": {"errors": [{"reason": "userRateLimitExceeded"}]}})
    session = FakeSession(limit, {"id": "ok"})
    assert drive_export.upload(session, "f1", "a", b"", "text/plain", OWNER) == "ok"
    for other in (
        Resp(403, {"error": {"errors": [{"reason": "insufficientPermissions"}, "x"]}}),
        Resp(403, text="Forbidden"),
        Resp(403, ["denied"]),
        Resp(403, {"error": "denied"}),
        Resp(403, {"error": {"errors": "denied"}}),
    ):
        session = FakeSession(other)
        with pytest.raises(drive_export.DriveExportError):
            drive_export.upload(session, "f1", "a", b"", "text/plain", OWNER)
        assert len(session.calls) == 1


def test_drive_calls_retry_and_then_fail_readably():
    session = FakeSession(Resp(503), {"id": "ok"})
    assert drive_export.upload(session, "f1", "a", b"", "text/plain", OWNER) == "ok"
    session = FakeSession(*[Resp(429)] * 5)
    with pytest.raises(drive_export.DriveExportError, match="Google ドライブのファイルの作成に失敗しました"):
        drive_export.upload(session, "f1", "a", b"", "text/plain", OWNER)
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
        self.listed = []  # folders() が返すフォルダ（ImapError なら投げる）

    def folders(self):
        if isinstance(self.listed, Exception):
            raise self.listed
        return self.listed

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
    "drive_export_target": {"id": "f1", "name": "選んだフォルダ", "driveId": None},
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
        files_in = {}
        listed = []
        marks = []
        list_errors = {}
        unreadable = set()
        binned = set()
        uploads = []
        deleted = []
        folders = []
        checked = []
        users = {}
        updates = []
        password_error = None
        upload_error = None
        target_error = None

    w = World()

    def read_password(email):
        if w.password_error:
            raise passwords.SecretError(w.password_error, 404)
        return "app-pass"

    monkeypatch.setattr(passwords, "read_password", read_password)
    monkeypatch.setattr(imap, "connect", lambda host, user, pw: w.mailbox)
    monkeypatch.setattr(drive_export, "session", lambda email: "session")

    def check_folder(session, folder_id):
        if w.target_error:
            raise drive_export.DriveExportError(w.target_error, 400)
        w.checked.append(folder_id)
        return {"id": folder_id, "name": "選んだフォルダ", "driveId": "shared-1" if folder_id.startswith("team") else None}

    monkeypatch.setattr(drive_export, "check_folder", check_folder)
    def list_files(session, folder_id, drive_id=None):
        if folder_id in w.list_errors:
            raise drive_export.DriveExportError(w.list_errors[folder_id])
        w.listed.append((folder_id, drive_id))
        return list(w.files_in.get(folder_id, w.files))

    monkeypatch.setattr(drive_export, "list_files", list_files)
    monkeypatch.setattr(
        drive_export,
        "folder_state",
        lambda session, folder_id: "lost" if folder_id in w.unreadable else "trashed" if folder_id in w.binned else "ok",
    )

    def upload(session, folder_id, name, content, mime_type, owner):
        if w.upload_error and w.upload_error in name:
            raise drive_export.DriveExportError("書けません")
        assert owner == OWNER
        w.uploads.append((folder_id, name, mime_type, content))
        return f"id-{len(w.uploads)}"

    monkeypatch.setattr(drive_export, "upload", upload)
    monkeypatch.setattr(drive_export, "trash", lambda session, file_id: w.deleted.append(file_id))  # ゴミ箱へ
    monkeypatch.setattr(store, "list_users", lambda: list(w.users.items()))
    monkeypatch.setattr(store, "get", lambda email: dict(w.users.get(email, {})))

    def update_existing(email, values):
        if email not in w.users:
            return False
        if list(values) == ["drive_export_running_until"]:
            w.marks.append((email, values["drive_export_running_until"]))  # 処理中の印（結果とは別に数える）
        else:
            w.updates.append((email, values))
        return True

    monkeypatch.setattr(store, "update_existing", update_existing)
    monkeypatch.setattr(drive_export_job, "_now", lambda: NOW)
    return w


def json_uploads(w):
    return [json.loads(content) for _, name, _, content in w.uploads if name.endswith(".json")]


def test_export_folders_are_the_inbox_the_chosen_folders_and_the_trash():
    archive_first = {"folders": list(reversed(SETTINGS["folders"]))}
    assert drive_export_job.export_folders(archive_first, "Deleted Messages") == [
        drive_export_job.INBOX,
        {"name": "Sent Messages", "label": "Sent Messages", "kind": "sent"},  # 送信済みを先に
        {"name": "Archive", "label": "Archive", "kind": "archive"},
        {"name": "Deleted Messages", "label": "ゴミ箱", "kind": "trash"},
    ]
    inbox_as_sent = {"folders": [{"name": "inbox", "kind": "sent"}]}
    assert drive_export_job.export_folders(inbox_as_sent, "Inbox") == [drive_export_job.INBOX]  # 2 回読まない
    assert drive_export_job.export_folders({}, None) == [drive_export_job.INBOX]
    # 迷惑メールは、取り込むフォルダに選ばれていても読まない。
    junk = {
        "folders": [{"name": "Junk", "label": "Junk", "kind": "archive"}],
        "available_folders": [{"name": "Junk", "label": "Junk", "special": "\\Junk"}],
    }
    assert drive_export_job.export_folders(junk, None) == [drive_export_job.INBOX]
    # INBOX のほかは大文字小文字を区別する（Trash と TRASH は別のフォルダ）。
    trash_like = {"folders": [{"name": "Trash", "label": "Trash", "kind": "archive"}]}
    assert [f["name"] for f in drive_export_job.export_folders(trash_like, "TRASH")] == ["INBOX", "Trash", "TRASH"]


def test_the_other_folders_are_written_when_the_trash_cannot_be_found(world):
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1))]})
    world.mailbox.listed = imap.ImapError("IMAP のフォルダの一覧に失敗しました（NO）。")
    world.users = {EMAIL: dict(SETTINGS)}
    assert drive_export_job.run() == 0
    ((email, update),) = world.updates
    status = update["drive_export"]
    assert (status["written"], status["failed"], status["error"]) == (1, 1, None)
    assert status["failures"] == [
        {"folder": "ゴミ箱", "subject": "", "date": "", "reason": "IMAP のフォルダの一覧に失敗しました（NO）。"}
    ]


@pytest.mark.parametrize(
    "settings, enabled, cleanup",
    [
        (SETTINGS, True, False),
        ({**SETTINGS, "drive_export_enabled": False}, False, False),
        ({**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f"}, False, True),
        ({"removed": True, "drive_export_folder_id": "f"}, False, True),  # 設定を消した人も片付ける
        ({"drive_export_enabled": True, "password_set": True}, False, False),
        ({**SETTINGS, "drive_export_target": None}, False, False),  # フォルダを選んでいなければ書き出さない
    ],
)
def test_who_is_processed(settings, enabled, cleanup):
    assert drive_export_job.is_enabled(settings) is enabled
    assert drive_export_job.needs_cleanup(settings) is cleanup


def test_new_mail_is_written_with_its_attachments_last_json(world):
    attached = plain()
    attached.add_attachment(b"%PDF", maintype="application", subtype="pdf", filename="図面.pdf")
    world.mailbox = FakeMailbox(
        {
            "INBOX": [mail(1, key(1), flags=()), mail(2, key(2))],
            "Sent Messages": [mail(3, key(3))],
            "Archive": [mail(4, key(4)), mail(5, key(2))],  # 5 は 2 と同じメール（移す途中など）
            "Deleted Messages": [mail(6, key(6))],
            "Junk": [mail(7, key(7))],
        }
    )
    world.mailbox.listed = [
        imap.Folder("Deleted Messages", "Deleted Messages", "\\Trash"),
        imap.Folder("Junk", "Junk", "\\Junk"),
    ]
    world.mailbox.raws[1] = attached.as_bytes()
    world.users = {EMAIL: dict(SETTINGS)}  # ゴミ箱を選んでいなければ \\Trash を名乗るフォルダ
    assert drive_export_job.run() == 0
    names = [name for _, name, _, _ in world.uploads]
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    assert names[:2] == [f"20261211-0930_{one}_01_図面.pdf", f"20261211-0930_{one}.json"]  # 添付が先、JSON が後
    assert len(names) == 6 and all(folder == "f1" for folder, *_ in world.uploads)
    docs = json_uploads(world)
    assert [d["folder"] for d in docs] == ["受信トレイ", "受信トレイ", "Sent Messages", "Archive", "ゴミ箱"]
    assert docs[0]["unread"] is True and docs[0]["attachments"][0]["file"].endswith("図面.pdf")
    assert world.mailbox.since == date(2026, 12, 10)  # 3 日前（その日を含む）から
    # 迷惑メールは読まない。
    assert world.mailbox.opened == ["INBOX", "Sent Messages", "Archive", "Deleted Messages"] and world.mailbox.logged_out
    ((email, update),) = world.updates
    status = update["drive_export"]
    assert update["drive_export_folder_id"] == "f1" and world.checked == ["f1"]
    assert (status["written"], status["already"], status["failed"], status["deleted"]) == (5, 1, 0, 0)
    assert status["since"] == "2026-12-10" and status["error"] is None and status["incomplete"] is False
    assert status["finished_at"] == NOW


def test_written_mail_is_skipped_old_files_are_deleted_and_partial_attachments_rewritten(world):
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    two = drive_export.mail_id("INBOX", mail(2, key(2)), 7)
    old = (NOW - timedelta(days=8)).isoformat().replace("+00:00", "Z")
    recent = (NOW - timedelta(days=1)).isoformat().replace("+00:00", "Z")
    world.files = [
        mine(id="j1", name=f"20261211-0930_{one}.json", createdTime=recent),
        mine(id="a1", name=f"20261211-0930_{one}_01_a.pdf", createdTime=recent),
        mine(id="a2", name=f"20261211-0930_{two}_01_a.pdf", createdTime=recent),  # JSON の無い添付
        mine(id="old", name="20261201-0900_ffffffffffffffff.json", createdTime=old),
        {"id": "other", "name": "メモ.txt", "createdTime": old},  # ジョブの名前でないものは消さない
        {"id": "copy", "name": "20261201-0900_dddddddddddddddd.json", "createdTime": old},  # 印の無いものも
        mine(id="odd", name="20261201-0900_eeeeeeeeeeeeeeee.json", createdTime="?"),
    ]
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1)), mail(2, key(2))]})
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    assert world.deleted == ["old", "a2"]
    assert [name for _, name, _, _ in world.uploads] == [f"20261211-0930_{two}.json"]
    status = world.updates[0][1]["drive_export"]
    assert (status["written"], status["already"], status["deleted"]) == (1, 1, 1)


def test_old_json_is_deleted_before_its_attachments(world):
    # 途中で消せなくなっても、添付の無い JSON が残らないように、JSON から先に消す。
    old = (NOW - timedelta(days=8)).isoformat().replace("+00:00", "Z")
    world.files = [
        mine(id="att", name="20261201-0900_ffffffffffffffff_01_a.pdf", createdTime=old),
        mine(id="json", name="20261201-0900_ffffffffffffffff.json", createdTime=old),
    ]
    world.mailbox = FakeMailbox({"INBOX": []})
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    assert world.deleted == ["json", "att"]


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


def test_the_chosen_folder_is_checked_and_written_to(world):
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1))]})
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_target": {"id": "mine", "name": "受け箱"}}}
    drive_export_job.run()
    assert world.checked == ["mine"]
    assert {folder for folder, *_ in world.uploads} == {"mine"}
    update = world.updates[0][1]
    assert (update["drive_export_folder_id"], update["drive_export_folder_drive"]) == ("mine", None)


def test_a_chosen_folder_that_is_gone_is_not_replaced(world):
    world.target_error = "書き出し先のフォルダはゴミ箱に入っています。選び直してください。"
    settings = {**SETTINGS, "drive_export_target": {"id": "mine", "name": "受け箱"}}
    world.users = {EMAIL: {**settings, "drive_export_folder_id": "mine"}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert "ゴミ箱" in update["drive_export"]["error"] and world.uploads == []
    assert update["drive_export_folder_id"] == "mine"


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


def test_a_drive_failure_stops_before_imap(world):
    world.target_error = "Drive に触れません"
    world.users = {EMAIL: dict(SETTINGS)}
    drive_export_job.run()
    assert "Drive に触れません" in world.updates[0][1]["drive_export"]["error"]
    assert world.mailbox.opened == [] and not world.mailbox.logged_out


def test_old_files_are_deleted_even_when_imap_fails(world):
    """IMAP に入れない日が続いても、書き出したファイルは 7 日で消す。"""
    old = (NOW - timedelta(days=8)).isoformat()
    world.files = [mine(id="old", name="20261201-0900_ffffffffffffffff.json", createdTime=old)]
    world.password_error = "パスワードがありません"
    world.users = {EMAIL: {**SETTINGS, "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    assert world.deleted == ["old"]
    assert world.updates[0][1]["drive_export"]["error"] == "パスワードがありません"


def test_a_new_folder_is_remembered_even_if_the_run_then_fails(world):
    recent = (NOW - timedelta(days=1)).isoformat()
    world.files_in = {"f1": [mine(id="new", name="20261211-0900_ffffffffffffffff.json", createdTime=recent)]}
    world.password_error = "パスワードがありません"
    target = {"id": "mine", "name": "受け箱"}
    world.users = {EMAIL: {**SETTINGS, "drive_export_folder_id": "f1", "drive_export_target": target}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] == "mine"
    assert update["drive_export_old_folders"] == [{"id": "f1", "drive": None}]


def test_when_the_chosen_folder_cannot_be_used_the_last_folder_still_expires(world):
    old = (NOW - timedelta(days=8)).isoformat()
    world.files = [mine(id="old", name="20261201-0900_ffffffffffffffff.json", createdTime=old)]
    world.target_error = "書き出し先のフォルダが見つかりません"
    target = {"id": "gone", "name": "消えたフォルダ"}
    world.users = {EMAIL: {**SETTINGS, "drive_export_folder_id": "f1", "drive_export_target": target}}
    drive_export_job.run()
    assert world.deleted == ["old"] and world.updates[-1][1]["drive_export_folder_id"] == "f1"
    # 前のフォルダも読めなければ、何もしない（書き出しの失敗だけを残す）。
    world.list_errors = {"f1": "一覧を読めません"}
    drive_export_job.run()
    assert "見つかりません" in world.updates[-1][1]["drive_export"]["error"]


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


def test_stopped_users_only_have_old_files_deleted_then_the_folder_is_forgotten(world):
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    old = (NOW - timedelta(days=8)).isoformat()
    recent = (NOW - timedelta(days=1)).isoformat()
    world.files = [
        mine(id="old", name=f"20261201-0900_{one}.json", createdTime=old),
        mine(id="new", name=f"20261211-0900_{one}_01_a", createdTime=recent),
    ]
    stopped = {**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f1"}
    world.users = {EMAIL: dict(stopped)}
    drive_export_job.run()
    assert world.deleted == ["old"] and world.uploads == []
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] == "f1" and update["drive_export"]["stopped"] is True
    assert update["drive_export"]["deleted"] == 1
    # 残りも古くなれば消して、フォルダの id を忘れる（フォルダは利用者が選んだものなので残す）。
    world.files = [mine(id="new", name=f"20261211-0900_{one}_01_a", createdTime=old)]
    world.updates.clear()
    drive_export_job.run()
    assert world.deleted == ["old", "new"]
    assert world.updates[0][1]["drive_export_folder_id"] is None


def test_cleanup_leaves_the_users_own_files_alone(world):
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    old = (NOW - timedelta(days=8)).isoformat()
    world.files = [
        mine(id="old", name=f"20261201-0900_{one}.json", createdTime=old),
        {"id": "memo", "name": "メモ.txt", "createdTime": old},
    ]
    world.users = {EMAIL: {**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    assert world.deleted == ["old"]
    assert world.updates[-1][1]["drive_export_folder_id"] is None

def test_other_users_files_in_a_shared_folder_are_left_alone(world):
    """同じフォルダに書き出す別の人のファイルは、書き出し済みとも、消すものとも見ない。"""
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    old = (NOW - timedelta(days=8)).isoformat()
    theirs = {drive_export.OWNER_PROPERTY: drive_export.owner_tag("you@example.co.jp")}
    world.files = [
        {"id": "their-json", "name": f"20261211-0930_{one}.json", "createdTime": old, "properties": theirs},
        {"id": "their-file", "name": f"20261211-0930_{one}_01_a.pdf", "createdTime": old, "properties": theirs},
    ]
    world.mailbox = FakeMailbox({"INBOX": [mail(1, key(1))]})
    target = {"id": "team", "name": "共有の受け箱"}
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_target": target}}
    drive_export_job.run()
    assert world.deleted == []
    assert [name for _, name, _, _ in world.uploads] == [f"20261211-0930_{one}.json"]
    # 書き出しをやめたら、自分のファイルが無いので、すぐにフォルダを忘れる。
    world.users = {EMAIL: {**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "team"}}
    world.updates.clear()
    drive_export_job.run()
    assert world.deleted == []
    assert world.updates[0][1]["drive_export_folder_id"] is None


def test_old_and_partial_files_go_to_the_trash(world):
    two = drive_export.mail_id("INBOX", mail(2, key(2)), 7)
    old = (NOW - timedelta(days=8)).isoformat()
    recent = (NOW - timedelta(days=1)).isoformat()
    world.files = [
        mine(id="old", name="20261201-0900_ffffffffffffffff.json", createdTime=old),
        mine(id="a2", name=f"20261211-0930_{two}_01_a.pdf", createdTime=recent),
    ]
    world.mailbox = FakeMailbox({"INBOX": [mail(2, key(2))]})
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_target": {"id": "mine", "name": "受け箱"}}}
    drive_export_job.run()
    assert world.deleted == ["old", "a2"]  # 消すのはゴミ箱へ（fixture の trash）
    assert [name for _, name, _, _ in world.uploads] == [f"20261211-0930_{two}.json"]


def test_a_failed_cleanup_keeps_the_folder_for_the_next_run(world):
    world.list_errors = {"f1": "一覧を読めません"}
    world.users = {EMAIL: {**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] == "f1" and "一覧を読めません" in update["drive_export"]["error"]


def test_files_in_the_previous_folder_are_still_deleted_after_a_change(world, monkeypatch):
    """書き出し先を変えても、前のフォルダにジョブが書いたファイルは 7 日で消し、無くなったら忘れる。"""
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    old = (NOW - timedelta(days=8)).isoformat()
    recent = (NOW - timedelta(days=1)).isoformat()
    world.files_in = {
        "f1": [
            mine(id="f1-old", name=f"20261201-0900_{one}.json", createdTime=old),
            mine(id="f1-new", name=f"20261211-0900_{one}.json", createdTime=recent),
        ],
        "team": [],
    }
    # マイドライブのフォルダ f1 から、共有ドライブのフォルダ team に変えた。
    target = {"id": "team", "name": "共有の受け箱"}
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_folder_id": "f1", "drive_export_target": target}}
    drive_export_job.run()
    assert world.deleted == ["f1-old"] and ("team", "shared-1") in world.listed
    update = world.updates[-1][1]
    assert (update["drive_export_folder_id"], update["drive_export_folder_drive"]) == ("team", "shared-1")
    assert update["drive_export_old_folders"] == [{"id": "f1", "drive": None}]
    # 残りも古くなれば消して、前のフォルダを忘れる（フォルダそのものは残す）。
    world.files_in["f1"] = [mine(id="f1-new", name=f"20261211-0900_{one}.json", createdTime=old)]
    world.users[EMAIL] = {**world.users[EMAIL], **update}
    monkeypatch.setattr(drive_export_job, "_now", lambda: NOW + timedelta(days=1))  # 次の日の回
    drive_export_job.run()
    assert world.deleted == ["f1-old", "f1-new"]
    assert world.updates[-1][1]["drive_export_old_folders"] == []


def test_a_previous_folder_that_cannot_be_read_is_kept_and_noted(world):
    world.list_errors = {"gone": "一覧を読めません"}
    old_folders = [{"id": "gone", "drive": None}, "broken", {"id": ""}]
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_old_folders": old_folders}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_old_folders"] == [{"id": "gone", "drive": None}]
    assert update["drive_export"]["error"] is None
    assert "前の書き出し先" in update["drive_export"]["failures"][0]["reason"]


def test_a_previous_folder_that_is_gone_or_in_the_trash_is_forgotten(world):
    world.unreadable = {"lost"}
    world.binned = {"binned"}
    old_folders = [{"id": "lost", "drive": None}, {"id": "binned", "drive": None}]
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_old_folders": old_folders}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_old_folders"] == [] and world.deleted == []
    assert update["drive_export"]["failures"][0]["reason"] == drive_export_job.LOST_FOLDER


def test_a_stopped_users_lost_folder_is_reported_and_forgotten(world):
    world.unreadable = {"f1"}
    world.users = {EMAIL: {**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] is None
    # 「次の回にやり直す」エラーではなく、失敗の一覧に出す（もうやり直さないため）。
    assert update["drive_export"]["error"] is None
    assert update["drive_export"]["failures"][0]["reason"] == drive_export_job.LOST_FOLDER


def test_choosing_a_previous_folder_again_makes_it_current(world):
    old_folders = [{"id": "mine", "drive": None}]
    target = {"id": "mine", "name": "受け箱"}
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_old_folders": old_folders, "drive_export_target": target}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] == "mine" and update["drive_export_old_folders"] == []


def test_stopped_users_with_only_previous_folders_are_cleaned_up(world):
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    recent = (NOW - timedelta(days=1)).isoformat()
    world.files_in = {"old": [mine(id="x", name=f"20261211-0900_{one}.json", createdTime=recent)]}
    stopped = {**SETTINGS, "drive_export_enabled": False}
    old_folders = [{"id": "old", "drive": None}]
    assert drive_export_job.needs_cleanup({**stopped, "drive_export_old_folders": old_folders})
    assert not drive_export_job.needs_cleanup({**stopped, "drive_export_old_folders": []})
    world.users = {EMAIL: {**stopped, "drive_export_old_folders": old_folders}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] is None and update["drive_export_old_folders"] == old_folders


def test_a_removed_users_document_goes_once_the_cleanup_is_done(world, monkeypatch):
    removed = []
    monkeypatch.setattr(store, "delete_if_removed", lambda email, before: removed.append((email, before)))
    world.users = {EMAIL: {"removed": True, "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    assert world.listed == [("f1", None)] and world.updates[0][1]["drive_export_folder_id"] is None
    assert removed == [(EMAIL, NOW - drive_export_job.REMOVED_GRACE)]


def test_a_removed_user_with_nothing_to_clean_up_is_deleted_without_work(world, monkeypatch):
    """書き出す前に設定を消した人（印だけが残る）は、ジョブがドキュメントを消す。"""
    removed = []
    monkeypatch.setattr(store, "delete_if_removed", lambda email, before: removed.append((email, before)))
    world.users = {EMAIL: {"removed": True, "drive_export_folder_id": None, "drive_export_old_folders": []}}
    drive_export_job.run()
    # 消したばかりの印は store が残す（手で起動した実行が、まだ書き出している途中かもしれない）。
    assert removed == [(EMAIL, NOW - drive_export_job.REMOVED_GRACE)]
    assert world.updates == [] and world.listed == []


def test_a_mark_that_cannot_be_deleted_does_not_stop_the_others(world, monkeypatch):
    from app import settings_store

    def refuse(email, before):
        raise settings_store.SettingsError("Firestore に書けません")

    monkeypatch.setattr(store, "delete_if_removed", refuse)
    world.users = {
        "gone@example.co.jp": {"removed": True, "drive_export_folder_id": None},
        EMAIL: {**SETTINGS, "folders": []},
    }
    drive_export_job.run()
    assert [email for email, _ in world.updates] == [EMAIL]


def test_an_old_file_that_cannot_be_deleted_does_not_stop_the_export(world, monkeypatch):
    one = drive_export.mail_id("INBOX", mail(1, key(1)), 7)
    old = (NOW - timedelta(days=8)).isoformat()
    world.files = [mine(id="old", name=f"20261201-0901_{one}.json", createdTime=old)] + [
        mine(id=f"stuck{n}", name=f"20261201-0900_{one}_0{n}_a", createdTime=old) for n in range(1, 5)
    ]
    tried = []

    def trash(session, file_id):
        tried.append(file_id)
        if file_id.startswith("stuck"):
            raise drive_export.DriveExportError("消せません")
        world.deleted.append(file_id)

    monkeypatch.setattr(drive_export, "trash", trash)
    world.mailbox = FakeMailbox({"INBOX": [mail(2, key(2))]})
    world.users = {EMAIL: {**SETTINGS, "folders": [], "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    status = world.updates[0][1]["drive_export"]
    # 1 つのフォルダで 3 個消せなければ、残りは次の回に（Drive の障害で時間を使い切らない）。
    assert world.deleted == ["old"] and tried == ["old", "stuck1", "stuck2", "stuck3"]
    assert status["deleted"] == 1 and status["written"] == 1 and status["failed"] == 0
    assert status["error"] is None and [f["reason"] for f in status["failures"]] == [
        "古いファイルを消せませんでした（消せません）。次の回にもう一度試します。"
        "続くときは、フォルダの権限を確かめるか、手で消してください"
    ]
    # 書き出しをやめた人の片付けでも、そのフォルダを忘れずに次の回にやり直す。
    world.updates.clear()
    world.users = {EMAIL: {**SETTINGS, "drive_export_enabled": False, "drive_export_folder_id": "f1"}}
    drive_export_job.run()
    update = world.updates[0][1]
    assert update["drive_export_folder_id"] == "f1" and "消せません" in update["drive_export"]["failures"][0]["reason"]


def test_now_is_aware():
    assert drive_export_job._now().tzinfo is UTC


TODAY = datetime(2026, 12, 11, 21, 0, tzinfo=UTC)  # NOW の日の 6 時の回（日本時間 12 月 12 日 6 時）
DAY_START = TODAY - timedelta(minutes=30)  # その日の始まり（5 時 30 分）
DONE_TODAY = {"started_at": TODAY, "finished_at": TODAY, "error": None, "incomplete": False, "tries": 1}
DONE_SETTINGS = {**SETTINGS, "drive_export_folder_id": "f1", "drive_export": DONE_TODAY}
FAILED_TODAY = {**DONE_TODAY, "error": "パスワードがありません"}


def test_the_day_starts_half_an_hour_before_the_export_hour():
    assert drive_export_job.day_start(NOW) == DAY_START  # 10 時は、その日の 5 時 30 分から
    assert drive_export_job.day_start(DAY_START) == DAY_START
    early = DAY_START - timedelta(seconds=1)  # 5 時 29 分 59 秒は、前の日の 5 時 30 分から
    assert drive_export_job.day_start(early) == DAY_START - timedelta(days=1)


def test_a_slightly_early_six_oclock_run_counts_for_its_own_day():
    early = TODAY - timedelta(seconds=10)  # 6 時の回が 5 時 59 分 50 秒に始まった
    yesterday = {**DONE_SETTINGS, "drive_export": {**DONE_TODAY, "started_at": TODAY - timedelta(days=1)}}
    assert drive_export_job.not_due_reason(yesterday, early) is None  # 前の日の分は、その日の分ではない
    done_early = {**DONE_SETTINGS, "drive_export": {**DONE_TODAY, "started_at": early}}
    assert drive_export_job.not_due_reason(done_early, TODAY + timedelta(hours=1))  # 7 時の回は飛ばす


@pytest.mark.parametrize(
    "settings",
    [
        SETTINGS,  # まだ書き出したことが無い
        {**DONE_SETTINGS, "drive_export": {**DONE_TODAY, "started_at": DAY_START - timedelta(seconds=1)}},  # 前の日の分
        {**DONE_SETTINGS, "drive_export": {**DONE_TODAY, "started_at": "2026-12-12"}},  # 日時でない
        {**DONE_SETTINGS, "drive_export": {**DONE_TODAY, "incomplete": True}},  # 途中で終わった
        {**DONE_SETTINGS, "drive_export": FAILED_TODAY},  # 失敗した（1 回目）
        {**DONE_SETTINGS, "drive_export": {**FAILED_TODAY, "tries": None}},  # 回数の無い失敗
        {**DONE_SETTINGS, "drive_export": {**FAILED_TODAY, "tries": 2}},  # 失敗した（2 回目）
        {**DONE_SETTINGS, "saved_at": TODAY + timedelta(hours=3)},  # その後に設定を保存し直した
        # 失敗し続けていても、設定を保存し直せば次の回で
        {**DONE_SETTINGS, "saved_at": TODAY + timedelta(hours=3), "drive_export": {**FAILED_TODAY, "tries": 3}},
    ],
)
def test_who_is_due_today(settings):
    assert drive_export_job.not_due_reason(settings, NOW) is None


def test_who_is_done_for_today():
    assert "処理を終えている" in drive_export_job.not_due_reason(DONE_SETTINGS, NOW)
    saved_before = {**DONE_SETTINGS, "saved_at": TODAY - timedelta(hours=1)}  # 保存は、その日の回より前
    assert drive_export_job.not_due_reason(saved_before, NOW)
    failed = {**DONE_SETTINGS, "drive_export": {**FAILED_TODAY, "tries": 3}}
    assert "3 回続けて失敗" in drive_export_job.not_due_reason(failed, NOW)
    assert drive_export_job.not_due_reason(failed, NOW + timedelta(days=1)) is None  # 次の日はまた試す
    # 書き出しをやめた人の片付けも、その日に済んでいれば次の日まで飛ばす。
    stopped = {"drive_export_folder_id": "f1", "drive_export": {"started_at": TODAY, "stopped": True, "error": None}}
    assert drive_export_job.not_due_reason(stopped, NOW)
    assert drive_export_job.not_due_reason(stopped, NOW + timedelta(days=1)) is None


def test_tries_count_the_failures_in_a_row_on_the_same_day():
    assert drive_export_job.tries_today(SETTINGS, NOW) == 1
    assert drive_export_job.tries_today({"drive_export": FAILED_TODAY}, NOW) == 2
    assert drive_export_job.tries_today({"drive_export": {**FAILED_TODAY, "tries": None}}, NOW) == 2
    assert drive_export_job.tries_today({"drive_export": {**FAILED_TODAY, "tries": 2}}, NOW) == 3
    assert drive_export_job.tries_today({"drive_export": DONE_TODAY}, NOW) == 1  # 前回は失敗していない
    assert drive_export_job.tries_today({"drive_export": FAILED_TODAY}, NOW + timedelta(days=1)) == 1  # 次の日


def test_the_hourly_runs_skip_whoever_is_done_for_today(world, capsys):
    world.users = {EMAIL: DONE_SETTINGS}
    assert drive_export_job.run() == 0
    assert world.updates == [] and world.checked == []
    assert "次の日まで飛ばします" in capsys.readouterr().out


def test_a_user_another_run_finished_after_the_list_is_skipped(world, monkeypatch, capsys):
    """一覧を読んだ後に、重なったほかの実行がその人を終えていたら、読み直した設定で飛ばす。"""
    world.users = {EMAIL: SETTINGS}
    monkeypatch.setattr(store, "get", lambda email: dict(DONE_SETTINGS))
    assert drive_export_job.run() == 0
    assert world.updates == [] and world.checked == []
    assert "次の日まで飛ばします" in capsys.readouterr().out


def test_a_forced_run_does_whoever_is_done_for_today(world, monkeypatch, capsys):
    monkeypatch.setenv(drive_export_job.FORCE_ENV, "1")
    world.users = {EMAIL: DONE_SETTINGS}
    assert drive_export_job.run() == 0
    assert world.checked == ["f1"] and "その日の分を終えた人も処理します" in capsys.readouterr().out
    assert "tries" not in world.updates[0][1]["drive_export"]  # 失敗したときだけ数える


def test_a_failure_records_how_many_times_in_a_row_it_failed(world):
    world.password_error = "パスワードがありません"
    world.users = {EMAIL: {**DONE_SETTINGS, "drive_export": {**FAILED_TODAY, "tries": 2}}}
    drive_export_job.run()
    status = world.updates[0][1]["drive_export"]
    assert status["error"] == "パスワードがありません" and status["tries"] == 3


def test_a_user_another_run_is_still_working_on_is_skipped(world, capsys):
    """毎時の次の回が、前の回の終わらないうちに始まったら、処理中の人は飛ばす。"""
    world.users = {EMAIL: {**SETTINGS, "drive_export_running_until": NOW + timedelta(minutes=1)}}
    assert drive_export_job.run() == 0
    assert world.updates == [] and world.marks == [] and world.checked == []
    assert "ほかの実行が処理中なので飛ばします" in capsys.readouterr().out


def test_the_running_mark_is_set_first_and_cleared_with_the_result(world):
    # 切れた印（落ちた実行が残したもの）は気にしない。
    world.users = {EMAIL: {**SETTINGS, "drive_export_running_until": NOW - timedelta(minutes=1)}}
    drive_export_job.run()
    assert world.marks == [(EMAIL, NOW + drive_export_job.REMOVED_GRACE)]
    assert world.updates[0][1]["drive_export_running_until"] is None


def test_no_mark_is_left_when_the_settings_go_after_the_reread(world, monkeypatch):
    world.users = {EMAIL: SETTINGS}
    monkeypatch.setattr(store, "update_existing", lambda email, values: False)  # 読み直した後に消された
    assert drive_export_job.run() == 0
    assert world.checked == []


def test_a_user_who_is_neither_exporting_nor_cleaning_up_after_the_reread_gets_no_mark(world, monkeypatch):
    world.users = {EMAIL: SETTINGS}
    monkeypatch.setattr(store, "get", lambda email: {**SETTINGS, "drive_export_enabled": False})  # 読み直したら、やめていた
    assert drive_export_job.run() == 0
    assert world.marks == [] and world.updates == []


def test_saving_again_starts_the_count_of_failures_over():
    saved = {"saved_at": TODAY + timedelta(hours=1), "drive_export": {**FAILED_TODAY, "tries": 3}}
    assert drive_export_job.tries_today(saved, NOW) == 1


def test_a_run_that_ran_out_of_time_and_failed_is_still_limited():
    both = {**DONE_SETTINGS, "drive_export": {**FAILED_TODAY, "incomplete": True, "tries": 3}}
    assert "3 回続けて失敗" in drive_export_job.not_due_reason(both, NOW)


def test_settings_removed_during_the_run_get_no_result(world, monkeypatch, capsys):
    world.users = {EMAIL: SETTINGS}
    monkeypatch.setattr(store, "update_existing", lambda email, values: "drive_export" not in values)  # 印の後に消された
    assert drive_export_job.run() == 0
    assert "結果を書きませんでした" in capsys.readouterr().out
