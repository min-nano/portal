"""Gmail への insert と、新しいほうからの読み出し（本人の代理。domain-wide delegation）。

スコープはジョブごとに分ける（サービスアカウントも分け、委任にはそれぞれ要るもの
だけを登録する）:

  コピーのジョブ  gmail.insert（足す）+ gmail.metadata（ヘッダーを読む）
  削除のジョブ    gmail.metadata だけ（Gmail に足せない）

本文を読める gmail.readonly は使わない。そのため検索（q。rfc822msgid: など）は
使えず、「Gmail にあるか」は新しいほうから一覧を読んで照合キー（matching.py）を
集めて判定する。読むのは IMAP の候補のうちいちばん古いメールの日付まで（scan）。
"""

import json
import time
from dataclasses import dataclass

from .. import google_drive
from ..errors import PortalError
from . import matching

INSERT_SCOPE = "https://www.googleapis.com/auth/gmail.insert"
METADATA_SCOPE = "https://www.googleapis.com/auth/gmail.metadata"
COPY_SCOPES = [INSERT_SCOPE, METADATA_SCOPE]
DELETE_SCOPES = [METADATA_SCOPE]

_API = "https://gmail.googleapis.com/gmail/v1/users/me"
_UPLOAD = "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages"

# 一覧のページを、まるごとこれより古くなったところで読むのをやめる。一覧の並び順
# （新しいものから）は文書で約束されていないので、1 通古いものが混じっただけでは
# 止めない。2 日はタイムゾーンと Date の読み方の違いの余裕。
STOP_MARGIN_SECONDS = 2 * 24 * 60 * 60
_PAGE_SIZE = 500
_RETRY_STATUSES = (429, 500, 502, 503, 504)
_RETRIES = 5
# これより大きいメールは resumable upload で送る（multipart は 5 MB までの案内のため）。
MULTIPART_LIMIT_BYTES = 5 * 1024 * 1024


class GmailError(PortalError):
    def __init__(self, message: str, status: int = 502):
        super().__init__(message, status)


class OutOfTime(Exception):
    """読んでいる途中で 1 回の実行の時間を使い切った（残りは次の回に回す）。"""


@dataclass(frozen=True)
class GmailMessage:
    id: str
    key: matching.Key
    size: int
    internal_ms: int
    labels: frozenset[str]

    @property
    def trashed(self) -> bool:
        return bool(self.labels & {"TRASH", "SPAM"})


def session(user_email: str, scopes: list[str]):
    return google_drive.delegated_scoped_session(user_email, scopes)


def _sleep(seconds: float):
    time.sleep(seconds)


def _send(session, method: str, url: str, context: str, allow=(), **kwargs):
    """Gmail API を呼び、応答を返す。上限（429）や一時的な失敗は、間を置いて数回やり直す。

    allow に挙げた状態コードは失敗にせず、そのまま返す。
    """
    resp = session.request(method, url, **kwargs)
    attempt = 0
    while resp.status_code in _RETRY_STATUSES and attempt < _RETRIES - 1:
        _sleep(2**attempt)
        attempt += 1
        resp = session.request(method, url, **kwargs)
    if resp.status_code != 200 and resp.status_code not in allow:
        raise GmailError(f"Gmail の{context}に失敗しました（{google_drive.api_error_detail(resp)}）。")
    return resp


def _request(session, method: str, url: str, context: str, **kwargs):
    return _send(session, method, url, context, **kwargs).json()


def _message(session, message_id: str) -> GmailMessage | None:
    resp = _send(
        session,
        "GET",
        f"{_API}/messages/{message_id}",
        "メールの読み出し",
        allow=(404,),
        params={"format": "metadata", "metadataHeaders": list(matching.HEADERS)},
    )
    if resp.status_code == 404:
        # 一覧を読んだ後に完全に消えた（ゴミ箱の自動の削除など）。無いものとして扱う。
        return None
    data = resp.json()
    headers = {h["name"]: h["value"] for h in data.get("payload", {}).get("headers", [])}
    key = matching.key_from_headers(headers)
    if key is None:
        return None
    return GmailMessage(
        id=data["id"],
        key=key,
        size=int(data.get("sizeEstimate", 0)),
        internal_ms=int(data.get("internalDate", 0)),
        labels=frozenset(data.get("labelIds", [])),
    )


def scan(session, oldest_epoch: int | None, deadline: float | None = None) -> list[GmailMessage]:
    """Gmail のメール（ゴミ箱・迷惑メールも）を新しいほうから読み、照合キーのあるものを返す。

    oldest_epoch（IMAP の候補のいちばん古い Date）が与えられれば、1 ページすべてが
    それより STOP_MARGIN_SECONDS 以上古くなったところでやめる。None なら全部読む
    （Date を読めない候補があるとき。Gmail では insert した時刻の位置に並ぶため）。
    deadline（time.monotonic() の値）を過ぎたら、ページの区切りで OutOfTime を投げる
    （初回は何万通にもなり、タスクの時間の上限を超えうるため）。
    """
    stop_ms = None if oldest_epoch is None else (oldest_epoch - STOP_MARGIN_SECONDS) * 1000
    found: list[GmailMessage] = []
    page_token = None
    while True:
        if deadline is not None and time.monotonic() > deadline:
            raise OutOfTime()
        params = {"includeSpamTrash": "true", "maxResults": _PAGE_SIZE}
        if page_token:
            params["pageToken"] = page_token
        page = _request(session, "GET", f"{_API}/messages", "一覧の読み出し", params=params)
        times = []
        for item in page.get("messages", []):
            message = _message(session, item["id"])
            if message is None:
                continue
            found.append(message)
            times.append(message.internal_ms)
        page_token = page.get("nextPageToken")
        if not page_token:
            return found
        if stop_ms is not None and times and max(times) < stop_ms:
            return found


def insert(session, raw: bytes, labels: list[str]) -> str:
    """元のメール（RFC 822）をそのまま Gmail に入れ、メッセージ ID を返す。

    internalDateSource=dateHeader で、Gmail での日付をメールの Date にする（取り込んだ
    メールが元の日付の位置に並ぶので、scan で読む範囲を日付で絞れる）。迷惑メールの
    判定や転送の規則は通らない（insert はそのままメールボックスに入れる）。
    """
    params = {"internalDateSource": "dateHeader"}
    metadata = json.dumps({"labelIds": labels}).encode()
    if len(raw) > MULTIPART_LIMIT_BYTES:
        started = _send(
            session,
            "POST",
            _UPLOAD,
            "取り込み（送り始め）",
            params={**params, "uploadType": "resumable"},
            data=metadata,
            headers={
                "Content-Type": "application/json; charset=UTF-8",
                "X-Upload-Content-Type": "message/rfc822",
                "X-Upload-Content-Length": str(len(raw)),
            },
        )
        location = started.headers.get("Location")
        if not location:
            raise GmailError("Gmail の取り込みに失敗しました（送り先の URL が返りませんでした）。")
        data = _request(
            session, "PUT", location, "取り込み", data=raw, headers={"Content-Type": "message/rfc822"}
        )
        return data["id"]
    boundary = "imap-gmail-archive-boundary"
    while boundary.encode() in raw:
        boundary += "-x"
    body = b"".join(
        [
            f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".encode(),
            metadata,
            f"\r\n--{boundary}\r\nContent-Type: message/rfc822\r\n\r\n".encode(),
            raw,
            f"\r\n--{boundary}--".encode(),
        ]
    )
    data = _request(
        session,
        "POST",
        _UPLOAD,
        "取り込み",
        params={**params, "uploadType": "multipart"},
        data=body,
        headers={"Content-Type": f"multipart/related; boundary={boundary}"},
    )
    return data["id"]
