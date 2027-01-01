"""Microsoft Graph へのアクセス（アプリケーションの権限）。

ポータルのバックエンド（Cloud Run）が、Entra ID に登録したアプリとして Graph を
呼ぶ。利用者は Microsoft にサインインしない。Google ドライブの代理アクセス
（domain-wide delegation）と同じく、Clerk で確かめたメールアドレスの社員の
メールボックス（予定表）に、アプリが書き込む。

シークレットは持たない。Entra ID のアプリに「フェデレーション資格情報」を
登録し、Cloud Run のランタイム サービスアカウントが出す Google の ID トークン
（発行者 https://accounts.google.com、サブジェクトはサービスアカウントの固有 ID）を
Microsoft に信頼させる（ワークロード ID フェデレーション）。ID トークンを
client_assertion にして、クライアント資格情報フローでアプリのトークンを得る。

アプリの権限は、そのままでは組織の全員の予定表に届く。どのメールボックスに
届くかは、Exchange Online の「RBAC for Applications」（管理スコープ）で検査を
担当する人のグループに絞る（docs/tools/remote-inspection-mail.md）。

作った会議（オンライン会議）に自動レコーディングを入れ、会議 ID とパスコードを
読むのには、オンライン会議の API を使う。こちらは Entra ID の
OnlineMeetings.ReadWrite.All（アプリケーション）を、Teams の
「アプリケーション アクセス ポリシー」で同じグループに絞る。
"""

import base64
import html
import json
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, quote, urlsplit

import google.auth.exceptions
import requests
from google.auth.transport.requests import Request
from google.oauth2 import id_token

from .errors import PortalError

GRAPH = "https://graph.microsoft.com/v1.0"
GRAPH_SCOPE = "https://graph.microsoft.com/.default"
# Entra ID のフェデレーション資格情報が受け取る、トークン交換の対象（audience）。
TOKEN_EXCHANGE_AUDIENCE = "api://AzureADTokenExchange"
GOOGLE_ISSUER = "https://accounts.google.com"
_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
_TIMEOUT = 30
# トークンの期限より、これだけ前に取り直す（使っている途中で切れないように）。
_REFRESH_MARGIN = 300


class GraphError(PortalError):
    """Microsoft Graph の失敗。message は利用者に表示できる日本語文。"""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message, status)


def google_id_token() -> str:
    """ランタイム サービスアカウントの Google の ID トークン（Microsoft への交換用）。

    Cloud Run ではメタデータサーバーから、ローカル開発では
    GOOGLE_APPLICATION_CREDENTIALS の鍵ファイルから得る。
    """
    try:
        return id_token.fetch_id_token(Request(), TOKEN_EXCHANGE_AUDIENCE)
    except google.auth.exceptions.GoogleAuthError as exc:
        raise GraphError(
            "Microsoft に渡す Google の ID トークンを得られませんでした"
            f"（サービスアカウントで動いているか確かめてください: {exc}）。",
            500,
        ) from exc


def service_account_subject() -> str:
    """ID トークンのサブジェクト（サービスアカウントの固有 ID）。

    Entra ID のフェデレーション資格情報の「サブジェクト識別子」に入れる値。
    自分で取ったトークンの中身を読むだけなので、署名は確かめない。
    """
    payload = google_id_token().split(".")[1]
    payload += "=" * (-len(payload) % 4)
    return str(json.loads(base64.urlsafe_b64decode(payload)).get("sub", ""))


def _error_detail(resp: requests.Response) -> tuple[str, str]:
    """Microsoft の応答から（エラーの種類, 説明）を取り出す。"""
    try:
        body = resp.json()
    except ValueError:
        return "", ""
    if not isinstance(body, dict):
        return "", ""
    error = body.get("error")
    if isinstance(error, dict):  # Graph
        return str(error.get("code") or ""), str(error.get("message") or "")
    # トークンのエンドポイント（OAuth）
    return str(error or ""), str(body.get("error_description") or "")


# アプリのトークンは、アプリの登録（クライアント ID とテナント）ごとに使い回す。
_TOKENS: dict[tuple[str, str], tuple[str, float]] = {}
_tokens_lock = threading.Lock()


def app_token(client_id: str, tenant: str) -> str:
    """アプリとしての Graph のアクセストークン。"""
    key = (client_id, tenant)
    with _tokens_lock:
        cached = _TOKENS.get(key)
    if cached and cached[1] > time.time():
        return cached[0]

    assertion = google_id_token()
    try:
        resp = requests.post(
            f"https://login.microsoftonline.com/{quote(tenant, safe='')}/oauth2/v2.0/token",
            data={
                "client_id": client_id,
                "scope": GRAPH_SCOPE,
                "grant_type": "client_credentials",
                "client_assertion_type": _ASSERTION_TYPE,
                "client_assertion": assertion,
            },
            timeout=_TIMEOUT,
        )
    except requests.RequestException as exc:
        raise GraphError(
            "Microsoft に届きませんでした。しばらくしてからやり直してください。"
        ) from exc
    if not resp.ok:
        _, detail = _error_detail(resp)
        raise GraphError(
            "Microsoft のトークンを得られませんでした。Entra ID のアプリの登録"
            "（クライアント ID・テナント・フェデレーション資格情報）を確かめてください"
            f"（HTTP {resp.status_code}{f': {detail}' if detail else ''}）。"
        )
    body = resp.json()
    token = body["access_token"]
    expires = time.time() + int(body.get("expires_in", 3599)) - _REFRESH_MARGIN
    with _tokens_lock:
        _TOKENS[key] = (token, expires)
    return token


def forget_tokens() -> None:
    """使い回しているアプリのトークンを捨てる（次は取り直す）。

    Graph に断られたとき（401・403）に呼ぶ。管理者がアプリの登録や管理スコープを
    直した後に、古いトークンを期限まで使い続けないように。
    """
    with _tokens_lock:
        _TOKENS.clear()


def _send(
    token: str,
    method: str,
    path: str,
    body: dict | None,
    headers: dict | None,
    forget_on: tuple[int, ...] = (401, 403),
) -> requests.Response:
    """Graph を呼んで応答を返す。forget_on の状態で断られたら、使い回しのトークンを捨てる。"""
    resp = requests.request(
        method,
        f"{GRAPH}{path}",
        headers={"Authorization": f"Bearer {token}", **(headers or {})},
        json=body,
        timeout=_TIMEOUT,
    )
    if resp.status_code in forget_on:
        forget_tokens()
    return resp


def _graph(
    token: str,
    method: str,
    path: str,
    doing: str,
    body: dict | None = None,
    *,
    created: bool = False,
    reading: bool = False,
    headers: dict | None = None,
) -> dict:
    """Graph を呼ぶ。created は、予定をもう作った後の呼び出しか、reading は、読むだけの
    呼び出しか（失敗の伝え方が変わる）。"""
    try:
        resp = _send(token, method, path, body, headers)
    except requests.RequestException as exc:
        if reading:
            raise GraphError(
                f"{doing}の途中で、Microsoft との通信が切れました。しばらくしてからやり直してください。"
            ) from exc
        raise GraphError(
            f"{doing}の途中で、Microsoft との通信が切れました。予定ができているかもしれないので、"
            "Outlook の予定表で確かめてから押し直してください。"
        ) from exc
    if resp.ok:
        return resp.json()
    code, detail = _error_detail(resp)
    if created:
        raise GraphError(
            f"予定は作りましたが、{doing}に失敗しました"
            f"（HTTP {resp.status_code}{f': {detail}' if detail else ''}）。"
            "Outlook の予定表で確かめてください。"
        )
    if resp.status_code == 403 or code == "ErrorAccessDenied":
        raise GraphError(
            f"{doing}に失敗しました。ポータルのアプリが、あなたの予定表に{'届きません' if reading else '書き込めません'}"
            "（Exchange Online の管理スコープに、あなたが入っているか確かめてください）。",
            403,
        )
    if resp.status_code == 404 and code in ("ResourceNotFound", "ErrorItemNotFound", ""):
        raise GraphError(
            f"{doing}に失敗しました。あなたのアドレスの Microsoft 365 のメールボックスが"
            "見つかりません（Google と同じアドレスのメールボックスが要ります）。",
            404,
        )
    raise GraphError(
        f"{doing}に失敗しました（HTTP {resp.status_code}{f': {detail}' if detail else ''}）。"
    )


# Teams が予定の本文に書き込む、会議の案内。新しい形の会議リンクと、パスコードの行。
# リンクの p= はパスコードではない（別の値）ので、パスコードは本文の行から読む。
# 行の見出しはメールボックスの言語で変わる（日本語と英語を読む）。
_MEET_LINK = re.compile(r"https://teams\.microsoft\.com/meet/(\d+)(?:\?[^\s\"'<>]*)?")
_PASSCODE = re.compile(r"(?:パスコード|Passcode)\s*[:：]\s*([^\s<]+)", re.IGNORECASE)


def meeting_from_body(content: str) -> dict | None:
    """予定の本文（HTML か文字）から、会議のリンク・会議 ID・パスコードを読む。

    Teams は、予定を作ってから少し後（1〜2 分）に本文へ案内を書き込む。
    まだ書き込まれていなければ None。
    """
    link = _MEET_LINK.search(content)
    if not link:
        return None
    passcode = _PASSCODE.search(content)
    return {
        "joinUrl": html.unescape(link.group(0)),
        "meetingId": link.group(1),
        "passcode": html.unescape(passcode.group(1)) if passcode else "",
    }


def _event_join_url(event: dict) -> str:
    """予定の会議リンク（古い形）。オンライン会議を探すのにも使う。"""
    return (event.get("onlineMeeting") or {}).get("joinUrl") or ""


def _meeting(event: dict) -> dict:
    """予定から会議の情報を取り出す。本文に案内があればそれを、無ければリンクだけ。"""
    found = meeting_from_body(str((event.get("body") or {}).get("content") or ""))
    if found:
        return found
    return {"joinUrl": _event_join_url(event), "meetingId": "", "passcode": ""}


def _event_path(mailbox: str, event_id: str = "") -> str:
    path = f"/users/{quote(mailbox, safe='@')}/events"
    return f"{path}/{quote(event_id, safe='')}" if event_id else path


def _read_event(token: str, mailbox: str, event_id: str) -> dict:
    return _graph(
        token,
        "GET",
        f"{_event_path(mailbox, event_id)}?$select=onlineMeeting,body",
        "予定の読み直し",
        created=True,
        # 本文は文字で受け取る。HTML だと見出しと値のあいだにタグや &nbsp; が入ることがある。
        headers={"Prefer": 'outlook.body-content-type="text"'},
    )


def read_teams_meeting(token: str, mailbox: str, event_id: str) -> dict:
    """作った予定を読み直し、会議の情報を返す（会議 ID・パスコードはまだ空のこともある）。"""
    return _meeting(_read_event(token, mailbox, event_id))


# --- オンライン会議（自動レコーディング・会議 ID とパスコード） ---------------

_OBJECT_ID = re.compile(r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}")


def _organizer_id(join_url: str) -> str:
    """予定の会議リンク（古い形）の context にある、主催者のオブジェクト ID。

    オンライン会議の API は、利用者をオブジェクト ID で指す（公式の説明はアドレスに
    触れていないので、アドレスでは指さない）。会議リンクに入っている主催者の ID を
    使えば、ID を引くための権限（User.Read.All）が要らない。予定は本人の予定表に
    作るので、主催者は本人。
    """
    for context in parse_qs(urlsplit(join_url).query).get("context", []):
        try:
            oid = json.loads(context).get("Oid")
        except (ValueError, AttributeError):
            continue
        if isinstance(oid, str) and _OBJECT_ID.fullmatch(oid):
            return oid
    return ""


class _MeetingSetupError(Exception):
    """オンライン会議の読み出し・更新の失敗（会議の作成そのものは成功している）。"""


class _MeetingNotYet(_MeetingSetupError):
    """オンライン会議がまだ見つからない（予定を作った直後。少し待てば見つかることがある）。"""


def _online_meeting_call(token: str, method: str, path: str, body: dict | None = None) -> dict:
    try:
        # 403 ではトークンを捨てない。アクセス ポリシーがまだ無い間は毎回 403 になるが、
        # 予定表の権限は効いているので、そのたびにトークンを取り直すことはない。
        resp = _send(token, method, path, body, None, forget_on=(401,))
    except requests.RequestException as exc:
        raise _MeetingSetupError("Microsoft との通信が切れました") from exc
    if resp.ok:
        return resp.json()
    code, detail = _error_detail(resp)
    reason = f"HTTP {resp.status_code}{f': {detail or code}' if detail or code else ''}"
    if resp.status_code == 404:
        raise _MeetingNotYet(f"オンライン会議が見つかりません（{reason}）")
    if resp.status_code == 403:
        raise _MeetingSetupError(
            "ポータルのアプリが、あなたのオンライン会議を変えられません（Entra ID の"
            " OnlineMeetings.ReadWrite.All・Teams のアプリケーション アクセス ポリシー・"
            f"録画を許す会議ポリシーを管理者に確かめてもらってください。{reason}）"
        )
    raise _MeetingSetupError(reason)


def _find_online_meeting(token: str, path: str, join_url: str, retries: int, delay: float) -> dict:
    """会議リンクでオンライン会議を探す。予定を作った直後は見つからないことがあるので、待って探し直す。"""
    query = quote("JoinWebUrl eq '{}'".format(join_url.replace("'", "''")), safe="")
    for attempt in range(retries + 1):
        if attempt:
            time.sleep(delay)
        try:
            found = _online_meeting_call(token, "GET", f"{path}?$filter={query}").get("value")
        except _MeetingNotYet as exc:
            missing = str(exc)
            continue
        if found:
            return found[0]
        missing = "オンライン会議が見つかりません"
    raise _MeetingSetupError(missing)


def setup_online_meeting(token: str, join_url: str, *, retries: int = 4, delay: float = 1.5) -> dict:
    """予定の会議（オンライン会議）に自動レコーディングを入れ、会議 ID とパスコードを返す。

    予定（event）には自動レコーディングの項目が無いので、会議リンクでオンライン会議を
    探して更新する。失敗しても会議はもうできているので、例外にせず理由を返す
    （画面が知らせ、会議 ID とパスコードは予定の本文から読む従来の方法に戻る）。
    """
    result = {"meetingId": "", "passcode": "", "recordAutomatically": False, "recordingError": ""}
    try:
        user = _organizer_id(join_url)
        if not user:
            raise _MeetingSetupError("会議リンクから主催者が分かりません")
        path = f"/users/{user}/onlineMeetings"
        meeting = _find_online_meeting(token, path, join_url, retries, delay)
        settings = meeting.get("joinMeetingIdSettings") or {}
        result["meetingId"] = str(settings.get("joinMeetingId") or "")
        result["passcode"] = str(settings.get("passcode") or "")
        if not meeting.get("recordAutomatically"):
            meeting_id = quote(str(meeting.get("id") or ""), safe="")
            if not meeting_id:
                raise _MeetingSetupError("オンライン会議の ID がありません")
            _online_meeting_call(token, "PATCH", f"{path}/{meeting_id}", {"recordAutomatically": True})
        result["recordAutomatically"] = True
    except _MeetingSetupError as exc:
        result["recordingError"] = str(exc)
    return result


TIME_ZONE = "Tokyo Standard Time"
# 予定に残す、画面の入力内容（ツールが作った予定の印も兼ねる）。予定の拡張プロパティ
# （名前付きの MAPI プロパティ）で、Outlook の画面には出ない。GUID はこのツールのもの。
SAVED_PROPERTY = "String {6f0b8a52-3c1e-4d7a-9b25-8e4f1c2d7a60} Name PortalRemoteMeeting"


def create_teams_meeting(
    token: str,
    mailbox: str,
    *,
    subject: str,
    body: str,
    start: str,
    end: str,
    transaction_id: str = "",
    saved: str = "",
    retries: int = 4,
    delay: float = 1.5,
) -> dict:
    """mailbox の予定表に Teams 会議付きの予定を作り、会議の情報を返す。

    saved は、画面の入力内容（画面が作る JSON の文字）。予定の拡張プロパティに残し、
    後で list_saved_meetings から画面へ戻す（前日に開き直してメールを作るため）。

    出席者は入れない（入れると Outlook が招待を自動で送る。案内は利用者が
    メールの作成画面から自分で送る）。予定を作った直後は会議のリンクが
    まだ付いていないことがあるので、少し待って読み直す。

    リンクが付いたら、オンライン会議に自動レコーディングを入れ、会議 ID と
    パスコードを読む（setup_online_meeting）。それができなかったときの会議 ID と
    パスコードは、Teams が 1〜2 分後に本文へ書き込むのを、画面が read_teams_meeting で
    読み直す。新しい形の短いリンクも本文にしか無いので、画面はそのためにも読み直す。
    """
    created = _graph(
        token,
        "POST",
        _event_path(mailbox),
        "Teams 会議の予定の作成",
        {
            "subject": subject,
            "body": {"contentType": "text", "content": body},
            "start": {"dateTime": start, "timeZone": TIME_ZONE},
            "end": {"dateTime": end, "timeZone": TIME_ZONE},
            "isOnlineMeeting": True,
            "onlineMeetingProvider": "teamsForBusiness",
            # 同じ transactionId なら、Graph は 2 つ目の予定を作らない。画面は、失敗の後に
            # 同じ中身で押し直したとき同じ ID を送る（成功の後の押し直しは画面が確かめる）。
            **({"transactionId": transaction_id} if transaction_id else {}),
            **(
                {"singleValueExtendedProperties": [{"id": SAVED_PROPERTY, "value": saved}]}
                if saved
                else {}
            ),
        },
    )
    event = created
    for _ in range(retries):
        if _event_join_url(event):
            break
        time.sleep(delay)
        event = _read_event(token, mailbox, created["id"])
    meeting = _meeting(event)
    if not meeting["joinUrl"]:
        raise GraphError(
            "予定は作りましたが、Teams 会議のリンクを受け取れませんでした。"
            "Outlook の予定表で確かめてください（組織の設定で Teams 会議が使えない可能性があります）。"
        )
    online = setup_online_meeting(token, _event_join_url(event), retries=retries, delay=delay)
    return {
        "eventId": created["id"],
        "webLink": created.get("webLink", ""),
        **meeting,
        # 本文の案内が先にあれば、そちらを使う（同じ会議の同じ値）。
        **({} if meeting["meetingId"] else {k: online[k] for k in ("meetingId", "passcode")}),
        "recordAutomatically": online["recordAutomatically"],
        "recordingError": online["recordingError"],
    }


# 登録した会議を探す範囲（今日の 0 時から）と、読む予定の数の上限。
SAVED_DAYS = 120
_PAGE_SIZE = 100
_MAX_PAGES = 10
_JST = timezone(timedelta(hours=9))


def _local(value: dict | None) -> str:
    """予定の日時（Prefer で日本時間にしたもの）を、秒までの形にする。"""
    return str((value or {}).get("dateTime") or "")[:19]


def list_saved_meetings(token: str, mailbox: str, *, now: datetime | None = None) -> tuple[list[dict], bool]:
    """mailbox の予定表から、このツールで作って入力内容を残した、これからの会議を返す。

    2 つ目は、予定が多すぎて範囲の全部を読めなかったか（先の会議が抜けていることがある）。

    予定表の範囲（calendarView）を読み、入力内容の拡張プロパティがある予定だけを選ぶ
    （拡張プロパティでの絞り込みは長い文字に使えないため、展開して確かめる）。
    日時は日本時間、本文は文字で受け取る（会議のリンク・会議 ID・パスコードを本文から読む）。
    """
    today = (now or datetime.now(_JST)).astimezone(_JST).replace(hour=0, minute=0, second=0, microsecond=0)

    # 範囲は UTC で渡す（時間帯の無い日時は UTC とみなされる。Prefer の時間帯は応答だけに効く）。
    def utc(moment: datetime) -> str:
        return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    query = "&".join(
        [
            f"startDateTime={utc(today)}",
            f"endDateTime={utc(today + timedelta(days=SAVED_DAYS))}",
            "$select=subject,start,end,body,onlineMeeting",
            "$expand=singleValueExtendedProperties($filter=id eq '{}')".format(SAVED_PROPERTY),
            "$orderby=start/dateTime",
            f"$top={_PAGE_SIZE}",
        ]
    )
    path = f"/users/{quote(mailbox, safe='@')}/calendarView?{quote(query, safe='=&$/,():')}"
    headers = {"Prefer": f'outlook.timezone="{TIME_ZONE}", outlook.body-content-type="text"'}
    meetings = []
    for _ in range(_MAX_PAGES):
        page = _graph(token, "GET", path, "登録した会議の読み出し", reading=True, headers=headers)
        for event in page.get("value") or []:
            saved = next(
                (
                    prop.get("value")
                    for prop in event.get("singleValueExtendedProperties") or []
                    if str(prop.get("id") or "").lower() == SAVED_PROPERTY.lower()
                ),
                None,
            )
            if not saved:
                continue
            meetings.append(
                {
                    "eventId": event.get("id", ""),
                    "subject": event.get("subject", ""),
                    "start": _local(event.get("start")),
                    "end": _local(event.get("end")),
                    "saved": saved,
                    **_meeting(event),
                }
            )
        next_link = str(page.get("@odata.nextLink") or "")
        if not next_link.startswith(GRAPH):
            return meetings, False
        path = next_link[len(GRAPH):]
    return meetings, True
