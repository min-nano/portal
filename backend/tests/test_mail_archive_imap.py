"""IMAP の読み書き（mail_archive/imap.py）。imaplib の接続を偽物に差し替えて確かめる。"""

import imaplib
import socket
from datetime import date

import pytest

from app.mail_archive import imap
from app.mail_archive.imap import ImapError

HEADER = b"Message-ID: <a@example.com>\r\nDate: Tue, 10 Nov 2026 09:00:00 +0900\r\nFrom: t@example.com\r\nSubject: s\r\n\r\n"


class FakeConn:
    """imaplib.IMAP4_SSL の代役。呼ばれたコマンドを記録し、決めた答えを返す。"""

    def __init__(self, capabilities=b"IMAP4rev1 UIDPLUS", responses=None):
        self.calls = []
        self.capabilities = capabilities
        self.responses = responses or {}
        self.uidvalidity = [b"7"]
        self.logged_out = False

    def capability(self):
        return self.responses.get("CAPABILITY", ("OK", [self.capabilities]))

    def list(self):
        return self.responses["LIST"]

    def select(self, name, readonly=False):
        self.calls.append(("SELECT", name, readonly))
        return self.responses.get("SELECT", ("OK", [b"3"]))

    def response(self, code):
        return code, self.uidvalidity

    def uid(self, command, *args):
        self.calls.append((command, *args))
        answer = self.responses.get(command)
        if isinstance(answer, dict):
            answer = answer.get(args[0])
        return answer or ("OK", [b""])

    def expunge(self):
        self.calls.append(("EXPUNGE",))
        return ("OK", [b""])

    def logout(self):
        if self.responses.get("LOGOUT") == "raise":
            raise OSError("closed")
        self.logged_out = True


def mailbox(**kwargs):
    return imap.Mailbox(FakeConn(**kwargs))


def test_capabilities_are_read_after_login():
    assert mailbox(capabilities=b"IMAP4rev1 move uidplus").capabilities == {"IMAP4REV1", "MOVE", "UIDPLUS"}
    with pytest.raises(ImapError, match="機能の確認"):
        mailbox(responses={"CAPABILITY": ("NO", [b"denied"])})


def test_folders_with_special_use_names_and_literals():
    listing = [
        b'(\\HasNoChildren \\Sent) "/" "Sent Messages"',
        b'(\\HasNoChildren) "/" Archive',
        b'(\\HasNoChildren) "/" "Deleted Messages"',
        b'(\\Noselect \\HasChildren) "/" "[Gmail]"',
        (b'(\\HasNoChildren) "/" {12}', b"&MLQw33ux-"),
        b'(\\HasNoChildren) "/" "Say \\"hi\\""',
        b"garbage",
        b'(\\HasNoChildren) NIL "&ZeVnLIqe-"',
        (b"garbage {3}", b"abc"),
    ]
    folders = mailbox(responses={"LIST": ("OK", listing)}).folders()
    assert [(f.name, f.label, f.special) for f in folders] == [
        ("Sent Messages", "Sent Messages", "\\Sent"),
        ("Archive", "Archive", "\\Archive"),  # 名前から見当を付ける
        ("Deleted Messages", "Deleted Messages", "\\Trash"),
        ("&MLQw33ux-", "ゴミ箱", "\\Trash"),
        ('Say "hi"', 'Say "hi"', None),
        ("&ZeVnLIqe-", "日本語", None),
    ]


def test_a_failed_list_is_an_error():
    with pytest.raises(ImapError, match="フォルダの一覧に失敗しました（busy）"):
        mailbox(responses={"LIST": ("NO", [b"busy"])}).folders()
    with pytest.raises(ImapError, match="（NO）"):
        mailbox(responses={"LIST": ("NO", [None])}).folders()


def test_modified_utf7_names_are_decoded():
    assert imap.decode_mutf7("A&-B") == "A&B"
    assert imap.decode_mutf7("&U,BTFw-") == "台北"
    assert imap.decode_mutf7("&@@@-") == "&@@@-"  # 読めない部分はそのまま
    assert imap.decode_mutf7("&AAA-") == "\x00"
    assert imap.decode_mutf7("&2D0-") == "&2D0-"  # 壊れた UTF-16 もそのまま


def test_open_returns_uidvalidity_and_fails_loudly():
    box = mailbox()
    validity = box.open("Sent Messages", readonly=True)
    assert validity == 7
    assert box._conn.calls[-1] == ("SELECT", '"Sent Messages"', True)  # 空白を含む名前もクォートして渡す
    box._conn.uidvalidity = [None]
    validity = box.open("Archive", readonly=False)
    assert validity == 0
    with pytest.raises(ImapError, match="フォルダ「ゴミ箱」を開くのに失敗しました"):
        mailbox(responses={"SELECT": ("NO", [b"no such"])}).open("&MLQw33ux-", readonly=True)


def test_search_before_uses_an_english_imap_date():
    box = mailbox(responses={"SEARCH": {"BEFORE": ("OK", [b"3 5 8"]), "DELETED": ("OK", [None])}})
    assert box.search_before(date(2026, 3, 1)) == [3, 5, 8]
    assert box._conn.calls[-1] == ("SEARCH", "BEFORE", "01-Mar-2026")
    assert box.deleted_uids() == set()
    with pytest.raises(ImapError, match="検索"):
        mailbox(responses={"SEARCH": ("NO", [b""])}).search_before(date(2026, 3, 1))
    with pytest.raises(ImapError, match="検索"):
        mailbox(responses={"SEARCH": ("NO", [b""])}).deleted_uids()


def test_search_since_includes_the_day():
    box = mailbox(responses={"SEARCH": {"SINCE": ("OK", [b"12 13"])}})
    assert box.search_since(date(2026, 12, 10)) == [12, 13]
    assert box._conn.calls[-1] == ("SEARCH", "SINCE", "10-Dec-2026")
    assert mailbox(responses={"SEARCH": {"SINCE": ("OK", [None])}}).search_since(date(2026, 12, 10)) == []
    with pytest.raises(ImapError, match="検索"):
        mailbox(responses={"SEARCH": ("NO", [b""])}).search_since(date(2026, 12, 10))


def test_fetch_headers_reads_keys_sizes_and_flags_in_chunks(monkeypatch):
    monkeypatch.setattr(imap, "_FETCH_CHUNK", 2)
    data = [
        b"* stray before any record",
        (b"1 (UID 11 RFC822.SIZE 1234 FLAGS (\\Seen) BODY[HEADER.FIELDS (MESSAGE-ID DATE FROM SUBJECT)] {90}", HEADER),
        b")",
        (b"2 (UID 12 BODY[HEADER.FIELDS (MESSAGE-ID DATE FROM SUBJECT)] {2}", b"\r\n"),
        b" RFC822.SIZE 99 FLAGS (\\Flagged \\Seen))",  # リテラルの後ろに続く項目
        (b"3 (BODY[HEADER] {2}", b"\r\n"),  # UID が無いものは捨てる
        b"stray",
    ]
    box = mailbox(responses={"FETCH": ("OK", data)})
    messages = box.fetch_headers([11, 12, 13])
    assert [c[1] for c in box._conn.calls] == ["11,12", "13"]
    first, second = messages[0], messages[1]
    assert (first.uid, first.size, first.flags) == (11, 1234, {"\\Seen"})
    assert first.key.message_id == "<a@example.com>"
    assert (second.uid, second.size, second.key) == (12, 99, None)
    assert second.flags == {"\\Flagged", "\\Seen"}
    assert len(messages) == 4  # 2 回の FETCH で同じ答えが返るため


def test_fetch_headers_without_size_or_flags():
    data = [(b"1 (UID 5 BODY[HEADER.FIELDS (MESSAGE-ID)] {2}", None)]
    [only] = mailbox(responses={"FETCH": ("OK", data)}).fetch_headers([5])
    assert (only.size, only.flags, only.key) == (0, frozenset(), None)
    with pytest.raises(ImapError, match="ヘッダーの読み出し"):
        mailbox(responses={"FETCH": ("NO", [b""])}).fetch_headers([5])


def test_fetch_raw_returns_the_whole_message():
    box = mailbox(responses={"FETCH": ("OK", [(b"1 (UID 5 BODY[] {3}", b"raw"), b")"])})
    assert box.fetch_raw(5) == b"raw"
    assert box._conn.calls[-1] == ("FETCH", "5", "(BODY.PEEK[])")
    with pytest.raises(ImapError, match="見つかりません"):
        mailbox(responses={"FETCH": ("OK", [None])}).fetch_raw(5)
    with pytest.raises(ImapError, match="本文の読み出し"):
        mailbox(responses={"FETCH": ("NO", [b""])}).fetch_raw(5)


def test_move_uses_uid_move_when_the_server_has_it():
    box = mailbox(capabilities=b"IMAP4rev1 MOVE")
    box.move_to_trash([1, 2], 'Deleted "Messages"')
    assert box._conn.calls == [("MOVE", "1,2", '"Deleted \\"Messages\\""')]
    with pytest.raises(ImapError, match="ゴミ箱への移動"):
        mailbox(capabilities=b"MOVE", responses={"MOVE": ("NO", [b""])}).move_to_trash([1], "T")


def test_move_with_uidplus_copies_then_expunges_only_those_uids():
    box = mailbox(capabilities=b"IMAP4rev1 UIDPLUS")
    box.move_to_trash([1, 2], "Deleted Messages")
    assert box._conn.calls == [
        ("COPY", "1,2", '"Deleted Messages"'),
        ("STORE", "1,2", "+FLAGS.SILENT", "(\\Deleted)"),
        ("EXPUNGE", "1,2"),
    ]


def test_move_without_uidplus_refuses_when_other_mails_are_marked_deleted():
    box = mailbox(capabilities=b"IMAP4rev1", responses={"SEARCH": ("OK", [b"9"])})
    with pytest.raises(ImapError, match="削除の印"):
        box.move_to_trash([1], "Trash")
    assert [c[0] for c in box._conn.calls] == ["SEARCH"]  # コピーもしていない

    box = mailbox(capabilities=b"IMAP4rev1", responses={"SEARCH": ("OK", [b""])})
    box.move_to_trash([1], "Trash")
    assert [c[0] for c in box._conn.calls] == ["SEARCH", "COPY", "STORE", "EXPUNGE"]


def test_trash_method_names_the_way_move_to_trash_chooses():
    from app.mail_archive.imap import trash_method

    assert trash_method({"MOVE", "UIDPLUS"}) == "UID MOVE"
    assert trash_method({"UIDPLUS"}) == "UID COPY と UID EXPUNGE"
    assert trash_method({"IMAP4REV1"}).startswith("UID COPY と EXPUNGE（UIDPLUS が無い")


def test_move_stops_when_the_copy_fails():
    box = mailbox(responses={"COPY": ("NO", [b"over quota"])})
    with pytest.raises(ImapError, match="ゴミ箱へのコピーに失敗しました（over quota）"):
        box.move_to_trash([1], "Trash")
    assert [c[0] for c in box._conn.calls] == ["COPY"]  # 元のフォルダには手を付けない


def test_logout_ignores_errors():
    box = mailbox(responses={"LOGOUT": "raise"})
    box.logout()
    good = mailbox()
    good.logout()
    assert good._conn.logged_out


def test_quote():
    assert imap.quote('a\\b"c') == '"a\\\\b\\"c"'


# --- 接続先の確認と接続 --------------------------------------------------------


def fake_dns(monkeypatch, addresses):
    def getaddrinfo(host, port, proto=0):
        if addresses is None:
            raise socket.gaierror("no such host")
        return [(socket.AF_INET, socket.SOCK_STREAM, proto, "", (a, port)) for a in addresses]

    monkeypatch.setattr(imap.socket, "getaddrinfo", getaddrinfo)


def test_validate_host_accepts_internet_hosts(monkeypatch):
    fake_dns(monkeypatch, ["17.42.251.41", "2620:149:a44::1"])
    assert imap.validate_host(" IMAP.mail.me.com. ") == "imap.mail.me.com"


@pytest.mark.parametrize("host", ["", "localhost", "10.0.0.1", "imap .example.com", "a" * 300 + ".com"])
def test_validate_host_rejects_odd_names(monkeypatch, host):
    fake_dns(monkeypatch, ["17.42.251.41"])
    with pytest.raises(ImapError, match="ホスト名の形"):
        imap.validate_host(host)


def test_validate_host_rejects_private_and_unknown_addresses(monkeypatch):
    fake_dns(monkeypatch, ["17.42.251.41", "169.254.169.254"])
    with pytest.raises(ImapError, match="インターネット上のアドレスではありません"):
        imap.validate_host("imap.example.com")
    fake_dns(monkeypatch, ["fe80::1%eth0"])
    with pytest.raises(ImapError, match="インターネット上"):
        imap.validate_host("imap.example.com")
    fake_dns(monkeypatch, None)
    with pytest.raises(ImapError, match="見つかりません"):
        imap.validate_host("imap.example.com")


class FakeSSL(FakeConn):
    instances = []
    fail_connect = False
    fail_login = False

    fail_addresses = set()

    def __init__(self, host, address, ssl_context=None, timeout=None):
        FakeSSL.tried.append(address)
        if FakeSSL.fail_connect or address in FakeSSL.fail_addresses:
            raise OSError("refused")
        super().__init__()
        self.args = (host, address, timeout)
        self.ssl_context = ssl_context
        FakeSSL.instances.append(self)

    def login(self, user, password):
        if FakeSSL.fail_login:
            raise imaplib.IMAP4.error("AUTHENTICATIONFAILED")
        self.login_args = (user, password)


@pytest.fixture
def fake_ssl(monkeypatch):
    FakeSSL.instances = []
    FakeSSL.tried = []
    FakeSSL.fail_addresses = set()
    FakeSSL.fail_connect = FakeSSL.fail_login = False
    monkeypatch.setattr(imap, "_PinnedSSL", FakeSSL)
    fake_dns(monkeypatch, ["17.42.251.41"])
    return FakeSSL


def test_connect_uses_tls_on_993_and_logs_in(fake_ssl):
    box = imap.connect("IMAP.mail.me.com", "me@icloud.com", "app-pass")
    conn = fake_ssl.instances[0]
    assert conn.args == ("imap.mail.me.com", "17.42.251.41", 60)  # 確かめた IP へつなぐ
    assert conn.ssl_context.verify_mode.name == "CERT_REQUIRED"
    assert conn.login_args == ("me@icloud.com", "app-pass")
    assert box.capabilities


def test_connect_failures_do_not_show_the_password(fake_ssl):
    fake_ssl.fail_connect = True
    with pytest.raises(ImapError, match="接続できませんでした（refused）"):
        imap.connect("imap.mail.me.com", "me", "secret-pass")
    fake_ssl.fail_connect = False
    fake_ssl.fail_login = True
    with pytest.raises(ImapError, match="ログインできませんでした") as caught:
        imap.connect("imap.mail.me.com", "me", "secret-pass")
    assert "secret-pass" not in str(caught.value)
    assert fake_ssl.instances[-1].logged_out


def test_a_login_failure_survives_a_failing_logout(fake_ssl, monkeypatch):
    fake_ssl.fail_login = True
    monkeypatch.setattr(FakeSSL, "logout", lambda self: (_ for _ in ()).throw(OSError("x")))
    with pytest.raises(ImapError, match="ログインできませんでした"):
        imap.connect("imap.mail.me.com", "me", "pw")


def test_connect_checks_the_host_again(fake_ssl, monkeypatch):
    fake_dns(monkeypatch, ["10.0.0.5"])  # 保存した後に DNS の答えが変わった
    with pytest.raises(ImapError, match="インターネット上"):
        imap.connect("imap.example.com", "me", "pw")
    assert fake_ssl.instances == []


def test_an_empty_dns_answer_is_refused(monkeypatch):
    fake_dns(monkeypatch, [])
    with pytest.raises(ImapError, match="インターネット上"):
        imap.validate_host("imap.example.com")


def test_the_pinned_connection_uses_the_checked_ip_and_the_host_name_for_tls(monkeypatch):
    seen = {}

    class Context:
        def wrap_socket(self, sock, server_hostname):
            seen["wrap"] = (sock, server_hostname)
            return "tls-socket"

    monkeypatch.setattr(imap.socket, "create_connection", lambda addr, timeout: seen.setdefault("addr", (addr, timeout)) and "raw")
    conn = object.__new__(imap._PinnedSSL)
    conn._address, conn.port, conn.host, conn.ssl_context = "17.42.251.41", 993, "imap.mail.me.com", Context()
    assert conn._create_socket(60) == "tls-socket"
    assert seen["addr"] == (("17.42.251.41", 993), 60)
    assert seen["wrap"] == ("raw", "imap.mail.me.com")


def test_the_pinned_class_passes_tls_settings_to_imaplib(monkeypatch):
    seen = {}

    def init(self, host, port, ssl_context=None, timeout=None):
        seen.update(host=host, port=port, ssl_context=ssl_context, timeout=timeout)

    monkeypatch.setattr(imap.imaplib.IMAP4_SSL, "__init__", init)
    conn = imap._PinnedSSL("imap.mail.me.com", "17.42.251.41", ssl_context="ctx", timeout=60)
    assert conn._address == "17.42.251.41"
    assert seen == {"host": "imap.mail.me.com", "port": 993, "ssl_context": "ctx", "timeout": 60}


def test_connect_tries_ipv4_first_and_falls_back(fake_ssl, monkeypatch):
    fake_dns(monkeypatch, ["2603:1046::1", "40.99.1.1", "40.99.1.2"])
    fake_ssl.fail_addresses = {"40.99.1.1"}
    imap.connect("imap.example.com", "me", "pw")
    assert fake_ssl.tried == ["40.99.1.1", "40.99.1.2"]
    assert fake_ssl.instances[-1].args[1] == "40.99.1.2"
    fake_ssl.tried = []
    fake_ssl.fail_addresses = {"40.99.1.1", "40.99.1.2"}
    with pytest.raises(ImapError, match="接続できませんでした"):
        imap.connect("imap.example.com", "me", "pw")
    assert fake_ssl.tried == ["40.99.1.1", "40.99.1.2"]  # 試すのは 2 つまで


def test_a_connection_lost_right_after_login_is_a_readable_error(fake_ssl, monkeypatch):
    def lost(conn):
        raise imaplib.IMAP4.abort("EOF")

    monkeypatch.setattr(imap, "Mailbox", lost)
    closed = []
    monkeypatch.setattr(FakeSSL, "shutdown", lambda self: closed.append(self), raising=False)
    with pytest.raises(ImapError, match="接続が切れました"):
        imap.connect("imap.mail.me.com", "me", "pw")
    assert closed == [fake_ssl.instances[-1]]
    monkeypatch.setattr(FakeSSL, "shutdown", lambda self: (_ for _ in ()).throw(OSError("x")), raising=False)
    with pytest.raises(ImapError, match="接続が切れました"):
        imap.connect("imap.mail.me.com", "me", "pw")


def test_quoted_names_pass_through_imaplib_unchanged():
    # imaplib（3.13 以降）は名前を自分でもクォートするが、クォート済みならそのまま送る（二重にならない）
    import imaplib

    conn = imaplib.IMAP4.__new__(imaplib.IMAP4)
    conn._encoding = "utf-8"
    for name in ["Sent Messages", 'a"b', "a\\b", "Trash"]:
        assert conn._astring(imap.quote(name)) == imap.quote(name).encode()
