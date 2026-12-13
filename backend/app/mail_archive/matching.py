"""IMAP と Gmail のメールが同じかどうかの照合キー。

Message-ID は送る側のソフトが付けるもので、一意である保証はない（使い回すソフトや
迷惑メールがある）。そこで Message-ID・Date・From・Subject の 4 つのヘッダーがすべて
同じで、大きさも合う（Gmail が足す分だけ大きい）ときだけ同じメールとみなす。どれも Gmail の
gmail.metadata（本文は読めない）で読める。

  * 比べる前にそろえる: Subject と From は MIME のエンコード（=?UTF-8?B?…?=）を解いて
    空白を詰める。Date は時刻（UTC の秒）にする。From は表示名を除いたアドレスだけを、
    大文字小文字を区別せずに比べる
  * 合わなければ「Gmail に無い」とみなす。コピーでは取り込み（重複しても失われない
    側に倒す）、削除では消さない
  * Message-ID の無いメールは照合できないので、キーを作らない（取り込まない・消さない）
"""

import email.parser
import email.policy
import email.utils
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, timedelta, timezone
from email.header import decode_header, make_header

# 照合に使うヘッダー。IMAP の FETCH と Gmail の metadataHeaders の両方に渡す。
HEADERS = ("Message-ID", "Date", "From", "Subject")

TOKYO = timezone(timedelta(hours=9))  # 画面とログの日付。夏時間は無いので固定でよい（tzdata に頼らない）

# 大きさの許容幅。IMAP の RFC822.SIZE は正確なバイト数、Gmail の sizeEstimate は、API で取り込んだ
# メールでは元のメールに Gmail が足す Received の 1 行（gmailapi.google.com。実測 121 バイト）の分だけ
# 大きい。日付や ID の桁で数バイト変わりうる分だけ幅をとる。Gmail のほうが小さくなることは無い
# （docs/tools/imap-gmail-archive.md）。
SIZE_TOLERANCE_BYTES = 160


@dataclass(frozen=True)
class Key:
    message_id: str
    date: str  # UTC の秒（読めなければ "raw:" + そろえた文字）
    sender: str
    subject: str


def _collapse(value: str) -> str:
    return " ".join(value.split())


def _decode(value: str) -> str:
    try:
        return str(make_header(decode_header(value)))
    except Exception:
        return value


def _date(value: str) -> str:
    try:
        parsed = email.utils.parsedate_to_datetime(value)
    except (TypeError, ValueError, IndexError):
        return "raw:" + _collapse(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return str(int(parsed.timestamp()))


def key_from_headers(headers: Mapping[str, str]) -> Key | None:
    """ヘッダー（名前は大文字小文字を区別しない）から照合キーを作る。Message-ID が無ければ None。"""
    lowered = {name.lower(): value or "" for name, value in headers.items()}
    message_id = _collapse(lowered.get("message-id", ""))
    if not message_id:
        return None
    sender = _decode(lowered.get("from", ""))
    address = email.utils.parseaddr(sender)[1]
    return Key(
        message_id=message_id,
        date=_date(lowered.get("date", "")),
        sender=(address or _collapse(sender)).lower(),
        subject=_collapse(_decode(lowered.get("subject", ""))),
    )


def headers_from_bytes(raw: bytes) -> dict[str, str]:
    """IMAP の BODY.PEEK[HEADER.FIELDS (...)] の中身を、名前 → 値にする。

    MIME でエンコードせずに UTF-8 のまま書かれたヘッダー（Subject: 日本語 など）も、
    Gmail が返す文字と同じになるよう、UTF-8 として読んでから解く（バイトのまま解くと
    8 ビットの文字が U+FFFD に化け、Gmail のコピーと突き合わなくなる）。
    UTF-8 として読めない文字は U+FFFD にする（合わなければ取り込む側・消さない側に倒れる）。
    """
    text = raw.decode("utf-8", errors="replace")
    message = email.parser.HeaderParser(policy=email.policy.compat32).parsestr(text)
    return {name: str(message[name]) for name in HEADERS if message[name] is not None}


def epoch(key: Key) -> int | None:
    """照合キーの Date（UTC の秒）。読めなかったものは None。"""
    return None if key.date.startswith("raw:") else int(key.date)


def sizes_match(imap_size: int, gmail_size: int) -> bool:
    """Gmail のほうが、0 から SIZE_TOLERANCE_BYTES バイトまで大きいときだけ合うとみなす。"""
    return 0 <= gmail_size - imap_size <= SIZE_TOLERANCE_BYTES
