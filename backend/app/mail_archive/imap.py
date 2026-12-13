"""IMAP の読み書き（Python 標準の imaplib。TLS の 993 番だけ）。

  * コピーのジョブは、フォルダを読み取り専用（EXAMINE）でしか開かない。本文は
    BODY.PEEK[] で読むので、既読の印も変わらない
  * 削除のジョブは、メールを**ゴミ箱へ移すだけ**。その場で完全に消す口は持たない
    （move_to_trash。誤って選ばれないよう、設定にも作りにも持たない）

フォルダ名は IMAP が返したまま（修正 UTF-7）を覚えて使い、画面には読める形
（label）で出す。
"""

import base64
import imaplib
import ipaddress
import re
import socket
import ssl
from dataclasses import dataclass
from datetime import date

from ..errors import PortalError
from . import matching

PORT = 993
TIMEOUT_SECONDS = 60
_FETCH_CHUNK = 200

# ホスト名（IP アドレスの直書きは受け付けない）。
_HOST = re.compile(r"^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_LIST_LINE = re.compile(rb'^\((?P<flags>[^)]*)\) (?P<delim>NIL|"(?:[^"\\]|\\.)*") (?P<name>.*)$')

# SPECIAL-USE（RFC 6154）を名乗らないサーバーのための、名前での見当（小文字で比べる）。
_GUESS = {
    "\\Sent": {"sent messages", "sent", "sent items", "sent mail", "送信済み"},
    "\\Archive": {"archive", "アーカイブ"},
    "\\Trash": {"deleted messages", "trash", "deleted items", "ゴミ箱"},
}
SPECIAL_USES = ("\\Sent", "\\Archive", "\\Trash", "\\Drafts", "\\Junk", "\\All", "\\Flagged")


class ImapError(PortalError):
    def __init__(self, message: str, status: int = 502):
        super().__init__(message, status)


@dataclass(frozen=True)
class Folder:
    name: str  # IMAP が返したまま（コマンドに使う）
    label: str  # 画面に出す形
    special: str | None  # \Sent・\Archive・\Trash など（見当を含む）


@dataclass(frozen=True)
class Message:
    uid: int
    key: matching.Key | None  # Message-ID が無ければ None
    size: int
    flags: frozenset[str]


def validate_host(host: str) -> str:
    """接続先のホスト名を確かめる。インターネット上のアドレスだけを許す。

    portal-api やジョブが利用者の入れたホストへ接続するので、社内のネットワークや
    メタデータサーバーなどへ向けさせない（IP の直書きは受けず、名前を引いた
    結果もすべてグローバルなアドレスであること）。
    """
    host = (host or "").strip().lower().rstrip(".")
    if not _HOST.match(host):
        raise ImapError("IMAP サーバーのホスト名の形が違います（例 imap.mail.me.com）。", 400)
    _global_addresses(host)
    return host


def _global_addresses(host: str) -> list[str]:
    try:
        addresses = sorted({info[4][0] for info in socket.getaddrinfo(host, PORT, proto=socket.IPPROTO_TCP)})
    except OSError:
        raise ImapError(f"IMAP サーバー {host} が見つかりません。", 400) from None
    if not addresses or not all(ipaddress.ip_address(a.split("%")[0]).is_global for a in addresses):
        raise ImapError(f"IMAP サーバー {host} はインターネット上のアドレスではありません。", 400)
    return addresses


class _PinnedSSL(imaplib.IMAP4_SSL):
    """確かめたアドレスへ接続する IMAP4_SSL（証明書はホスト名で確かめる）。

    imaplib に任せると名前を引き直すので、確かめた後に DNS の答えが変わると
    （DNS rebinding）社内のアドレスへ接続しうる。それを防ぐため、確かめた IP へ
    つなぎ、TLS の SNI と証明書の確認にはホスト名を使う。
    """

    def __init__(self, host: str, address: str, ssl_context, timeout):
        self._address = address
        super().__init__(host, PORT, ssl_context=ssl_context, timeout=timeout)

    def _create_socket(self, timeout):
        sock = socket.create_connection((self._address, self.port), timeout)
        return self.ssl_context.wrap_socket(sock, server_hostname=self.host)


def decode_mutf7(name: str) -> str:
    """フォルダ名の修正 UTF-7（RFC 3501 5.1.3）を読める形にする。"""

    def part(match: re.Match) -> str:
        body = match.group(1)
        if not body:
            return "&"
        data = body.replace(",", "/")
        data += "=" * (-len(data) % 4)
        try:
            return base64.b64decode(data).decode("utf-16-be")
        except Exception:
            return match.group(0)

    return re.sub(r"&([A-Za-z0-9+,]*)-", part, name)


def _unquote(raw: bytes) -> str:
    text = raw.decode("utf-8", errors="replace")
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        return re.sub(r"\\(.)", r"\1", text[1:-1])
    return text


def quote(name: str) -> str:
    return '"' + name.replace("\\", "\\\\").replace('"', '\\"') + '"'


def imap_date(day: date) -> str:
    """SEARCH BEFORE・SINCE に渡す日付（例 12-Nov-2026）。ロケールに左右されないよう月名は自前で持つ。"""
    return f"{day.day:02d}-{_MONTHS[day.month - 1]}-{day.year}"


def _check(typ: str, data, context: str):
    if typ != "OK":
        detail = b" ".join(d for d in data if isinstance(d, bytes)).decode(errors="replace")
        raise ImapError(f"IMAP の{context}に失敗しました（{detail or typ}）。")


def trash_method(capabilities: set[str]) -> str:
    """ゴミ箱へ移す方法（Mailbox.move_to_trash と同じ選び方。ログに出す）。"""
    if "MOVE" in capabilities:
        return "UID MOVE"
    if "UIDPLUS" in capabilities:
        return "UID COPY と UID EXPUNGE"
    return "UID COPY と EXPUNGE（UIDPLUS が無いので、ほかに \\Deleted の印があれば移さない）"


class Mailbox:
    def __init__(self, conn):
        self._conn = conn
        typ, data = conn.capability()
        _check(typ, data, "機能の確認")
        self.capabilities = {c.upper() for c in data[0].decode(errors="replace").split()}

    def logout(self):
        try:
            self._conn.logout()
        except Exception:
            pass  # 閉じるだけなので、切れていても構わない

    def folders(self) -> list[Folder]:
        typ, data = self._conn.list()
        _check(typ, data, "フォルダの一覧")
        folders = []
        for item in data:
            if isinstance(item, tuple):  # 名前がリテラルで届いた
                line, literal = item
                match = _LIST_LINE.match(line.rsplit(b" ", 1)[0] + b' ""')
                name = literal.decode("utf-8", errors="replace") if match else None
            else:
                match = _LIST_LINE.match(item or b"")
                name = _unquote(match.group("name")) if match else None
            if not match or name is None:
                continue
            flags = match.group("flags").decode(errors="replace").split()
            if any(f.lower() == "\\noselect" for f in flags):
                continue
            special = next((f for f in SPECIAL_USES if f.lower() in {x.lower() for x in flags}), None)
            label = decode_mutf7(name)
            if special is None:
                special = next((s for s, names in _GUESS.items() if label.lower() in names), None)
            folders.append(Folder(name=name, label=label, special=special))
        return folders

    def open(self, name: str, readonly: bool) -> int:
        """フォルダを開き、UIDVALIDITY を返す。"""
        typ, data = self._conn.select(quote(name), readonly=readonly)
        _check(typ, data, f"フォルダ「{decode_mutf7(name)}」を開くの")
        _, values = self._conn.response("UIDVALIDITY")
        return int(values[0]) if values and values[0] else 0

    def search_before(self, day: date) -> list[int]:
        typ, data = self._conn.uid("SEARCH", "BEFORE", imap_date(day))
        _check(typ, data, "検索")
        return [int(u) for u in (data[0] or b"").split()]

    def search_since(self, day: date) -> list[int]:
        """day 以降（INTERNALDATE。その日を含む）に届いたメールの UID（Google ドライブへの書き出し用）。"""
        typ, data = self._conn.uid("SEARCH", "SINCE", imap_date(day))
        _check(typ, data, "検索")
        return [int(u) for u in (data[0] or b"").split()]

    def deleted_uids(self) -> set[int]:
        typ, data = self._conn.uid("SEARCH", "DELETED")
        _check(typ, data, "検索")
        return {int(u) for u in (data[0] or b"").split()}

    def fetch_headers(self, uids: list[int]) -> list[Message]:
        """照合キーのヘッダー・大きさ・印を読む（本文は読まない。既読の印も変わらない）。"""
        fields = " ".join(h.upper() for h in matching.HEADERS)
        messages = []
        for start in range(0, len(uids), _FETCH_CHUNK):
            chunk = ",".join(str(u) for u in uids[start : start + _FETCH_CHUNK])
            typ, data = self._conn.uid(
                "FETCH", chunk, f"(UID RFC822.SIZE FLAGS BODY.PEEK[HEADER.FIELDS ({fields})])"
            )
            _check(typ, data, "ヘッダーの読み出し")
            messages.extend(_parse_fetch(data))
        return messages

    def fetch_raw(self, uid: int) -> bytes:
        typ, data = self._conn.uid("FETCH", str(uid), "(BODY.PEEK[])")
        _check(typ, data, "本文の読み出し")
        for item in data:
            if isinstance(item, tuple):
                return item[1]
        raise ImapError(f"IMAP のメール（UID {uid}）が見つかりません。")

    def move_to_trash(self, uids: list[int], trash: str) -> None:
        """メールをゴミ箱のフォルダへ移す。完全に消す口はここにも、どこにも無い。

        MOVE を名乗るサーバーでは UID MOVE。名乗らなければ、ゴミ箱へ UID COPY して、
        成功したときだけ元のフォルダで消す。消すのは UIDPLUS があれば UID EXPUNGE
        （そのメールだけ）。無ければ EXPUNGE がフォルダの中の \\Deleted の印の付いた
        ほかのメールも消してしまうので、印の付いたメールがあれば何もせずに断る。
        """
        message_set = ",".join(str(u) for u in uids)
        if "MOVE" in self.capabilities:
            typ, data = self._conn.uid("MOVE", message_set, quote(trash))
            _check(typ, data, "ゴミ箱への移動")
            return
        uidplus = "UIDPLUS" in self.capabilities
        if not uidplus and self.deleted_uids():
            raise ImapError(
                "フォルダに削除の印（\\Deleted）の付いたメールがあり、このサーバーではそれも"
                "一緒に消えてしまうため、移しませんでした。メールソフトでフォルダを整理してください。",
                409,
            )
        typ, data = self._conn.uid("COPY", message_set, quote(trash))
        _check(typ, data, "ゴミ箱へのコピー")
        typ, data = self._conn.uid("STORE", message_set, "+FLAGS.SILENT", "(\\Deleted)")
        _check(typ, data, "削除の印付け")
        if uidplus:
            typ, data = self._conn.uid("EXPUNGE", message_set)
        else:
            typ, data = self._conn.expunge()
        _check(typ, data, "元のフォルダからの削除")


def _parse_fetch(data) -> list[Message]:
    records = []  # (メタデータのバイト列, ヘッダーのバイト列)
    for item in data:
        if isinstance(item, tuple):
            records.append([item[0], item[1]])
        elif isinstance(item, bytes) and records:
            records[-1][0] += b" " + item  # リテラルの後ろに続く項目（FLAGS など）
    messages = []
    for meta, header in records:
        uid = re.search(rb"UID (\d+)", meta)
        size = re.search(rb"RFC822\.SIZE (\d+)", meta)
        flags = re.search(rb"FLAGS \(([^)]*)\)", meta)
        if not uid:
            continue
        messages.append(
            Message(
                uid=int(uid.group(1)),
                key=matching.key_from_headers(matching.headers_from_bytes(header or b"")),
                size=int(size.group(1)) if size else 0,
                flags=frozenset(flags.group(1).decode(errors="replace").split()) if flags else frozenset(),
            )
        )
    return messages


_MAX_ADDRESSES = 2


def connect(host: str, username: str, password: str) -> Mailbox:
    """TLS（993 番）で接続してログインする。接続のたびに接続先を確かめ直し、確かめた IP へつなぐ。

    確かめたアドレスを IPv4 から順に、_MAX_ADDRESSES 個まで試す（Cloud Run は既定で IPv6 の
    外向きの通信ができない。試す数を絞るのは、応答の無いアドレスが続いたときに画面を待たせすぎないため）。
    """
    host = validate_host(host)
    addresses = sorted(_global_addresses(host), key=lambda a: (":" in a, a))[:_MAX_ADDRESSES]
    conn = None
    for address in addresses:
        try:
            conn = _PinnedSSL(host, address, ssl_context=ssl.create_default_context(), timeout=TIMEOUT_SECONDS)
            break
        except (OSError, imaplib.IMAP4.error) as e:
            error = e
    if conn is None:
        raise ImapError(f"IMAP サーバー {host} に接続できませんでした（{error}）。") from None
    try:
        conn.login(username, password)
    except imaplib.IMAP4.error:
        try:
            conn.logout()
        except Exception:
            pass  # ログインの失敗を伝えるのが先。閉じられなくても構わない
        raise ImapError(
            "IMAP にログインできませんでした。ユーザー名とアプリ用パスワードを確かめてください。", 400
        ) from None
    try:
        return Mailbox(conn)
    except (OSError, imaplib.IMAP4.error) as e:
        try:
            conn.shutdown()
        except Exception:
            pass  # 切れた接続を閉じるだけなので、失敗しても構わない
        raise ImapError(f"IMAP サーバー {host} との接続が切れました（{e}）。") from None
