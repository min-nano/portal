"""直近のメールの Google ドライブへの書き出し（読むのは AI のアシスタントなど。docs/tools/imap-gmail-archive.md）。

Gmail へ移すのは 1 か月より古い送信済み・アーカイブだけなので、届いたばかりのメールは IMAP
（iCloud メールなど）にしか無い。それを、利用者が画面で選んだ Drive のフォルダへ、メール 1 通を 1 つの
JSON（件名・差出人・宛先・日付・本文のテキスト）と、添付ファイルごとの別のファイルとして
書き出す（drive_export_job.py が 1 日 1 回）。IMAP 側には手を付けない（読み取り専用で開き、
本文も BODY.PEEK[] で読む）。

  * Drive へは本人の代理（domain-wide delegation）で、スコープは drive。利用者が画面で選んだ
    （ジョブが作っていない）フォルダに書くため、drive.file では足りない。消すのは、ジョブがその
    利用者のために作った印（OWNER_PROPERTY）のあるファイルだけで、完全には消さずにゴミ箱へ移す。
    同じフォルダをほかの利用者と共有していても、互いのファイルには触れない。フォルダを選ばなければ
    書き出さない（ジョブがフォルダを作ることはない）
  * 書き出したファイルは、作ってから RETENTION_DAYS 日たったらジョブが消す（読む側は、自分が
    作っていないファイルを消せないことが多いため）。読む範囲は LOOKBACK_DAYS 日で、
    RETENTION_DAYS より短いので、消したメールを書き出し直すことはない
  * 書き出し済みかどうかは、フォルダのファイル名と印で判断する（Firestore に一覧を持たない）。
    ファイル名の id はフォルダ名と Message-ID から作るので、同じメールは同じ名前になる
"""

import hashlib
import json
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from email import message_from_bytes, policy
from html.parser import HTMLParser
from urllib.parse import unquote

from .. import google_drive
from ..errors import PortalError
from . import gmail, imap, matching

# 利用者が選んだ（ジョブが作っていない）フォルダにも書くため、drive.file ではなく drive が要る。
SCOPES = [google_drive.DRIVE_SCOPE]
# 何日前（その日を含む）からのメールを書き出すか。1 日 1 回のジョブが 1〜2 回動かなくても取りこぼさない幅。
LOOKBACK_DAYS = 3
# 書き出したファイルを、作ってから何日で消すか。LOOKBACK_DAYS より長くとる（消したものを書き出し直さない）。
RETENTION_DAYS = 7
# 本文のテキストの上限（文字数）。これより長いものは切って、切ったことを JSON に書く。
MAX_BODY_CHARS = 100_000
# 添付ファイルの上限。超えるものは書き出さず、JSON に名前と大きさだけを書く。
MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
MAX_ATTACHMENTS = 20

_FILES = "https://www.googleapis.com/drive/v3/files"
_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"
_FOLDER_MIME = google_drive.FOLDER_MIME
JSON_MIME = "application/json"
_RETRY_STATUSES = (429, 500, 502, 503, 504)
# Drive は書き込みの上限を 403 で返すことがある。この理由のときだけ、429 と同じくやり直す。
_RATE_LIMIT_REASONS = {"rateLimitExceeded", "userRateLimitExceeded"}
_RETRIES = 5

# ジョブが作るファイルの名前: <日時>_<id>.json（メール）と <日時>_<id>_<連番>_<元の名前>（添付）。
_NAME = re.compile(r"^\d{8}-\d{4}_(?P<id>[0-9a-f]{16})(?:(?P<json>\.json)|_\d{2,}_.*)$", re.DOTALL)
# ジョブが作ったファイルに付ける印（Drive の properties）。値は利用者のメールアドレスのハッシュ。
OWNER_PROPERTY = "portalMailExport"
_FILE_ID = re.compile(r"^[A-Za-z0-9_-]{1,200}$")
_UNSAFE = re.compile(r"[\x00-\x1f\x7f/\\]")


class DriveExportError(PortalError):
    def __init__(self, message: str, status: int = 502):
        super().__init__(message, status)


@dataclass(frozen=True)
class Attachment:
    name: str  # Drive に作るファイルの名前
    mime_type: str
    content: bytes


@dataclass
class Exported:
    document: dict  # JSON に書く中身
    attachments: list[Attachment] = field(default_factory=list)


# ---------------------------------------------------------------- 名前


def mail_id(folder_name: str, message: imap.Message, validity: int) -> str:
    """書き出したファイルの名前に入れる id（16 桁）。同じフォルダの同じメールは同じ id になる。

    Message-ID に Date（の秒）も合わせるので、Message-ID を使い回す送り手の別のメールも別々に書き出す。
    Message-ID の無いメールは、フォルダの UIDVALIDITY と UID で区別する（UID が振り直されると
    書き出し直すが、まれで、重複しても失われはしない）。
    """
    if message.key is not None:
        source = f"{folder_name}\0{message.key.message_id}\0{message.key.date}"
    else:
        source = f"{folder_name}\0uid:{validity}:{message.uid}"
    return hashlib.sha256(source.encode("utf-8")).hexdigest()[:16]


def stamp(message: imap.Message, fallback: datetime) -> str:
    """ファイル名の頭の日時（日本時間の YYYYMMDD-HHMM）。並べたときにメールの日付順になる。"""
    seconds = matching.epoch(message.key) if message.key else None
    when = datetime.fromtimestamp(seconds, matching.TOKYO) if seconds is not None else fallback
    when = when.astimezone(matching.TOKYO)
    # %Y は 1000 年より前を 4 桁に埋めないことがあり、名前の形（_NAME）から外れるので、年は自分で埋める。
    return f"{when.year:04d}" + when.strftime("%m%d-%H%M")


def parse_name(name: str) -> tuple[str, bool] | None:
    """ジョブが作ったファイルの名前なら (id, JSON か) を、ほかの名前なら None を返す。"""
    match = _NAME.match(name)
    if not match:
        return None
    return match.group("id"), bool(match.group("json"))


def owner_tag(user_email: str) -> str:
    """ジョブが利用者のために作ったファイルの印の値（メールアドレスそのものは書かない）。"""
    return hashlib.sha256(user_email.strip().lower().encode("utf-8")).hexdigest()[:16]


def is_mine(item: dict, owner: str) -> bool:
    """ジョブがこの利用者のために作ったファイルか（名前の付け方と印の両方で見る）。"""
    return parse_name(item.get("name", "")) is not None and (item.get("properties") or {}).get(OWNER_PROPERTY) == owner


def safe_name(name: str | None, fallback: str) -> str:
    cleaned = " ".join(_UNSAFE.sub(" ", name or "").split())[:100]
    return cleaned or fallback


# ---------------------------------------------------------------- メールの中身


class _TextOnly(HTMLParser):
    """HTML の本文から文字だけを取り出す（script・style・title の中は捨て、段落や改行は改行にする）。

    head はまるごとは捨てない。</head> を書かないメールがあり、HTMLParser は要素を自分では閉じないので、
    head で捨て始めると本文まで捨ててしまう。<body> が来たら、閉じていないものがあっても捨てるのをやめる。
    """

    _BREAKS = {"br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"}
    _SKIP = {"script", "style", "title"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self._skipping = 0

    def handle_starttag(self, tag, attrs):
        if tag == "body":
            self._skipping = 0
        elif tag in self._SKIP:
            self._skipping += 1
        elif tag in self._BREAKS:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self._SKIP:
            self._skipping = max(0, self._skipping - 1)
        elif tag in self._BREAKS:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self._skipping:
            self.parts.append(data)


def html_to_text(source: str) -> str:
    parser = _TextOnly()
    parser.feed(source)
    parser.close()
    lines = [" ".join(line.split()) for line in "".join(parser.parts).splitlines()]
    text = "\n".join(lines)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _content(part) -> str:
    try:
        content = part.get_content()
    except (LookupError, ValueError, AssertionError):
        # 知らない文字コード名などは、UTF-8 として読める範囲で読む。
        content = (part.get_payload(decode=True) or b"").decode("utf-8", errors="replace")
    return content if isinstance(content, str) else ""


def body_text(texts: list[str]) -> tuple[str, bool]:
    """本文のかけら（_split_parts）をつないだテキストと、切ったかどうか。"""
    text = "\n".join(piece.rstrip("\r\n") for piece in texts)
    text = text.replace("\r\n", "\n").strip()
    if len(text) > MAX_BODY_CHARS:
        return text[:MAX_BODY_CHARS], True
    return text, False


def _as_text(part) -> str:
    text = _content(part)
    return html_to_text(text) if part.get_content_type() == "text/html" else text


_CID = re.compile(r"cid:([^\s\"'<>)]+)", re.IGNORECASE)


def _referenced_cids(message) -> set[str]:
    """HTML の本文が cid: で参照している Content-ID（<> を外し、小文字にしたもの）。"""
    cids = set()
    for part in message.walk():
        if part.get_content_type() == "text/html":
            # cid: の URL は % で符号化されていることがある（RFC 2392。cid:logo%40x は <logo@x>）。
            cids.update(unquote(cid).lower() for cid in _CID.findall(_content(part)))
    return cids


def _content_id(part) -> str:
    return str(part["Content-ID"] or "").strip().strip("<>").lower()


def _is_embedded(part, cids: set[str]) -> bool:
    """HTML の本文に埋め込まれた画像（署名のロゴなど）か。

    Content-ID があるだけでは決めない。Apple Mail は、写真や PDF の添付にも Content-ID と inline を付けるため、
    HTML の本文が cid: で参照しているものだけを埋め込みとみなす。
    """
    return part.get_content_disposition() != "attachment" and _content_id(part) in cids


def _is_text_piece(part) -> bool:
    """本文のかけらか（名前の無い、添付でない text/plain・text/html）。添付としては書き出さない。"""
    return (
        part.get_content_type() in ("text/plain", "text/html")
        and part.get_content_disposition() != "attachment"
        and part.get_filename() is None
    )


def _all_leaves(part):
    """末端のパート（版も選ばず、すべて）。転送されたメールの中はたどらない。"""
    if part.get_content_type() == "message/rfc822" or not part.is_multipart():
        yield part
        return
    for child in part.iter_parts():
        yield from _all_leaves(child)


def _has_plain_text(part) -> bool:
    return any(_is_text_piece(leaf) and leaf.get_content_type() == "text/plain" for leaf in _all_leaves(part))


def _related_root(part, children):
    start = part.get_param("start")
    if start:
        for child in children:
            if _content_id(child) == str(start).strip().strip("<>").lower():
                return child
    return children[0]


def _leaves(part, cids: set[str], shown: bool = True):
    """末端のパートを、表示の順に (パート, 本文として見せる版の中か) で返す。

    * multipart/alternative は同じ内容の版違い。本文として見せるのは、名前の無い text/plain のある最初の版
      （無ければいちばん後ろの版）で、ほかの版の文は捨てる。添付はどの版からも返す（同じものは _split_parts が
      1 つにする）。Apple Mail の alternative[text/plain, mixed[text/html, 添付, text/html]] では、添付は後ろの版にしか無い
    * multipart/related のルート（start で指すもの、無ければ最初）以外は HTML に埋め込むものなので、添付（attachment）か、
      名前があって cid: で参照されていないものだけを返す
    * 転送されたメール（message/rfc822）は、中をたどらず 1 つの添付として返す。中身の無い multipart は何も返さない
    """
    if part.get_content_type() == "message/rfc822" or not part.is_multipart():
        if part.get_content_maintype() != "multipart":
            yield part, shown
        return
    children = list(part.iter_parts())
    kind = part.get_content_type()
    if kind == "multipart/alternative":
        chosen = next((child for child in children if _has_plain_text(child)), children[-1])
        for child in children:
            yield from _leaves(child, cids, shown and child is chosen)
        return
    root = _related_root(part, children) if kind == "multipart/related" else None
    for child in children:
        if root is not None and child is not root and _is_resource(child, cids):
            continue
        yield from _leaves(child, cids, shown)


def _is_resource(part, cids: set[str]) -> bool:
    """multipart/related の中の、HTML に埋め込むもの（添付でなく、名前が無いか cid: で参照されているもの）か。"""
    if part.is_multipart() or part.get_content_disposition() == "attachment":
        return False
    return part.get_filename() is None or _content_id(part) in cids


def _split_parts(parsed) -> tuple[list[str], list]:
    """本文のかけらのテキスト（表示の順）と、添付として書き出すパート。

    本文は、見せる版の中の名前の無い text/plain・text/html を表示の順につないだもの（Apple Mail は本文の途中に添付を
    置くと前後の文を別のパートに分け、メーリングリストは末尾に文を足す）。同じ文のかけら（mixed に text/plain と
    text/html の両方を入れたメールなど）は 1 つにする。名前の無いテキストが無ければ get_body の本文にする。
    HTML の本文が cid: で参照している画像と、中身も名前も同じ添付の二つ目は書き出さない。
    """
    cids = _referenced_cids(parsed)
    texts, seen_texts, parts, seen_parts = [], set(), [], set()
    for part, shown in _leaves(parsed, cids):
        if _is_text_piece(part):
            text = _as_text(part)
            key = " ".join(text.split())
            if shown and key not in seen_texts:
                seen_texts.add(key)
                texts.append(text)
            continue
        if _is_embedded(part, cids):
            continue
        data = _attachment_bytes(part)
        key = (part.get_content_type(), part.get_filename(), hashlib.sha256(data).hexdigest() if data else id(part))
        if key not in seen_parts:
            seen_parts.add(key)
            parts.append(part)
    if not texts:
        body = parsed.get_body(preferencelist=("plain", "html"))
        if body is not None:
            texts = [_as_text(body)]
            parts = [part for part in parts if part is not body]
    return texts, parts


def _header(message, name: str) -> str:
    try:
        value = message[name]
    except Exception:  # 壊れたヘッダーは、無いものとして扱う（ほかの欄は書き出す）
        return ""
    return " ".join(str(value).split()) if value is not None else ""


def _attachment_bytes(part) -> bytes | None:
    data = part.get_payload(decode=True)
    if data is None and part.get_content_type() == "message/rfc822":
        # 転送されたメール（.eml）。中身はメールのまま書き出す。
        inner = part.get_payload()
        if isinstance(inner, list) and inner:
            data = inner[0].as_bytes(policy=policy.default)
    return data


def build(raw: bytes, folder_label: str, message: imap.Message, prefix: str, exported_at: datetime) -> Exported:
    """IMAP のメール（RFC 822）から、書き出す JSON の中身と添付ファイルを作る。"""
    parsed = message_from_bytes(raw, policy=policy.default)
    texts, parts = _split_parts(parsed)
    body, truncated = body_text(texts)
    flags = {f.lower() for f in message.flags}
    seconds = matching.epoch(message.key) if message.key else None
    document = {
        "folder": folder_label,
        "message_id": message.key.message_id if message.key else _header(parsed, "Message-ID"),
        "date": datetime.fromtimestamp(seconds, matching.TOKYO).isoformat() if seconds is not None else "",
        "date_header": _header(parsed, "Date"),
        "from": _header(parsed, "From"),
        "to": _header(parsed, "To"),
        "cc": _header(parsed, "Cc"),
        "reply_to": _header(parsed, "Reply-To"),
        "subject": _header(parsed, "Subject"),
        "unread": "\\seen" not in flags,
        "flagged": "\\flagged" in flags,
        "body": body,
        "body_truncated": truncated,
        "attachments": [],
        "exported_at": exported_at.isoformat(),
    }
    exported = Exported(document)
    for part in parts:  # 何を添付として書き出すかは _split_parts
        index = len(document["attachments"]) + 1
        mime_type = part.get_content_type()
        default = "forwarded.eml" if mime_type == "message/rfc822" else f"attachment-{index}"
        original = safe_name(part.get_filename(), default)
        data = _attachment_bytes(part)
        entry = {"name": original, "content_type": mime_type, "size": len(data or b""), "file": None}
        if data is None:
            entry["note"] = "中身を読めなかったので書き出していません"
        elif len(data) > MAX_ATTACHMENT_BYTES:
            entry["note"] = f"{MAX_ATTACHMENT_BYTES // (1024 * 1024)} MB を超えるので書き出していません"
        elif len(exported.attachments) >= MAX_ATTACHMENTS:
            entry["note"] = f"添付が {MAX_ATTACHMENTS} 個を超えるので書き出していません"
        else:
            entry["file"] = f"{prefix}_{index:02d}_{original}"
            exported.attachments.append(Attachment(entry["file"], mime_type, data))
        document["attachments"].append(entry)
    return exported


def document_bytes(document: dict) -> bytes:
    return json.dumps(document, ensure_ascii=False, indent=1).encode("utf-8")


# ---------------------------------------------------------------- Drive（本人の代理。drive）


def session(user_email: str):
    return google_drive.delegated_scoped_session(user_email, SCOPES)


def _send(session, method: str, url: str, context: str, allow=(), **kwargs):
    """Drive API を呼ぶ。上限（429）や一時的な失敗は、間を置いて数回やり直す。allow の状態コードはそのまま返す。"""
    resp = session.request(method, url, **kwargs)
    attempt = 0
    while _should_retry(resp) and attempt < _RETRIES - 1:
        gmail._sleep(2**attempt)
        attempt += 1
        resp = session.request(method, url, **kwargs)
    # やり直しても上限（403 の rateLimitExceeded など）のままなら、allow に 403 があっても一時的な失敗として止める
    # （「権限が無い」と取り違えて、フォルダを忘れたり選び直しを求めたりしないため）。
    if (resp.status_code not in (200, 204) and resp.status_code not in allow) or _should_retry(resp):
        raise DriveExportError(f"Google ドライブの{context}に失敗しました（{google_drive.api_error_detail(resp)}）。")
    return resp


def _should_retry(resp) -> bool:
    if resp.status_code in _RETRY_STATUSES:
        return True
    if resp.status_code != 403:
        return False
    try:
        body = resp.json()
    except ValueError:
        return False
    error = body.get("error") if isinstance(body, dict) else None
    errors = error.get("errors", []) if isinstance(error, dict) else []
    if not isinstance(errors, list):
        return False
    return any(isinstance(e, dict) and e.get("reason") in _RATE_LIMIT_REASONS for e in errors)


def is_file_id(value: str) -> bool:
    """Drive のファイル id の形か（URL とクエリに入れるので、id の形だけを受ける）。"""
    return bool(_FILE_ID.match(value))


def check_folder(session, folder_id: str) -> dict:
    """利用者が選んだ書き出し先のフォルダを確かめ、{id, name} を返す（使えなければ DriveExportError(400)）。

    画面での保存のとき（portal-api の本人の代理、drive）と、ジョブが書き出す前の両方で使う。
    共有ドライブのフォルダも選べるが、古いファイルをゴミ箱へ移せる役割（コンテンツ管理者以上）が要る。
    """
    if not is_file_id(folder_id):
        raise DriveExportError("書き出し先のフォルダが正しくありません。選び直してください。", 400)
    resp = _send(
        session,
        "GET",
        f"{_FILES}/{folder_id}",
        "フォルダの確認",
        allow=(403, 404),
        params={
            "fields": "id,name,mimeType,trashed,driveId,capabilities(canAddChildren,canTrashChildren)",
            "supportsAllDrives": "true",
        },
    )
    if resp.status_code != 200:
        raise DriveExportError("書き出し先のフォルダが見つかりません（消されたか、権限がありません）。選び直してください。", 400)
    meta = resp.json()
    if meta.get("mimeType") != _FOLDER_MIME:
        raise DriveExportError("書き出し先にはフォルダを選んでください。", 400)
    if meta.get("trashed"):
        raise DriveExportError("書き出し先のフォルダはゴミ箱に入っています。選び直してください。", 400)
    capabilities = meta.get("capabilities", {})
    if not capabilities.get("canAddChildren"):
        raise DriveExportError("書き出し先のフォルダに書き込む権限がありません。選び直してください。", 400)
    # 共有ドライブでは、ファイルを作れても消せない役割（投稿者）がある。canTrashChildren は共有ドライブでだけ返る。
    if meta.get("driveId") and not capabilities.get("canTrashChildren"):
        raise DriveExportError(
            "書き出し先のフォルダの古いファイルを消す権限がありません（共有ドライブでは「コンテンツ管理者」以上が要ります）。"
            "選び直してください。",
            400,
        )
    # driveId は共有ドライブの中を一覧するのに要る（list_files）。マイドライブでは None を入れる
    # （設定に保存するとき、前に選んだ共有ドライブの driveId が残らないように、いつもキーを持たせる）。
    return {"id": meta["id"], "name": meta.get("name", ""), "driveId": meta.get("driveId")}


def folder_state(session, folder_id: str) -> str:
    """フォルダの今: "ok"（読める）・"trashed"（ゴミ箱にある）・"lost"（消された・権限が外された）。

    読めないと中のファイルの一覧は空で返るため、片付けの前に確かめる。Drive は、権限の無いファイルにも
    404 を返すので、消されたのか権限を外されたのかは区別できない。
    """
    resp = _send(
        session,
        "GET",
        f"{_FILES}/{folder_id}",
        "フォルダの確認",
        allow=(403, 404),
        params={"fields": "id,trashed", "supportsAllDrives": "true"},
    )
    if resp.status_code != 200:
        return "lost"
    return "trashed" if resp.json().get("trashed") else "ok"


def list_files(session, folder_id: str, drive_id: str | None = None) -> list[dict]:
    """フォルダの中のファイル（利用者やほかの人が置いたものも含む）。id・name・createdTime・properties。

    共有ドライブのフォルダなら drive_id（check_folder の driveId）を渡す。その共有ドライブの中を探す。
    """
    files = []
    params = {
        "q": f"'{folder_id}' in parents and trashed = false",
        "fields": "nextPageToken,files(id,name,createdTime,properties)",
        "pageSize": 1000,
        "supportsAllDrives": "true",
        "includeItemsFromAllDrives": "true",
    }
    if drive_id:
        params |= {"corpora": "drive", "driveId": drive_id}
    while True:
        data = _send(session, "GET", _FILES, "ファイルの一覧", params=params).json()
        files.extend(data.get("files", []))
        token = data.get("nextPageToken")
        if not token:
            return files
        params = {**params, "pageToken": token}


def upload(session, folder_id: str, name: str, content: bytes, mime_type: str, owner: str) -> str:
    """ファイルを 1 回の呼び出し（multipart）で作る（途中で失敗しても、中身の無いファイルが残らない）。

    owner（owner_tag）を印として付ける。消すのは印の合うファイルだけ。
    """
    boundary = uuid.uuid4().hex
    metadata = {"name": name, "parents": [folder_id], "properties": {OWNER_PROPERTY: owner}}
    metadata = json.dumps(metadata, ensure_ascii=False).encode("utf-8")
    body = b"".join(
        [
            f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".encode(),
            metadata,
            f"\r\n--{boundary}\r\nContent-Type: {mime_type}\r\n\r\n".encode(),
            content,
            f"\r\n--{boundary}--\r\n".encode(),
        ]
    )
    resp = _send(
        session,
        "POST",
        _UPLOAD,
        "ファイルの作成",
        params={"uploadType": "multipart", "fields": "id", "supportsAllDrives": "true"},
        data=body,
        headers={"Content-Type": f"multipart/related; boundary={boundary}"},
    )
    return resp.json()["id"]


def trash(session, file_id: str) -> None:
    """ファイルやフォルダをゴミ箱へ移す（30 日は戻せる）。既に無ければ何もしない。"""
    _send(
        session,
        "PATCH",
        f"{_FILES}/{file_id}",
        "ゴミ箱への移動",
        allow=(404,),
        params={"supportsAllDrives": "true"},
        json={"trashed": True},
    )
