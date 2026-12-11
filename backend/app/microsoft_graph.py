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
"""

import base64
import json
import threading
import time
from urllib.parse import parse_qs, quote, urlparse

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


def _graph(
    token: str,
    method: str,
    path: str,
    doing: str,
    body: dict | None = None,
    *,
    created: bool = False,
) -> dict:
    """Graph を呼ぶ。created は、予定をもう作った後の呼び出しか（失敗の伝え方が変わる）。"""
    try:
        resp = requests.request(
            method,
            f"{GRAPH}{path}",
            headers={"Authorization": f"Bearer {token}"},
            json=body,
            timeout=_TIMEOUT,
        )
    except requests.RequestException as exc:
        raise GraphError(
            f"{doing}の途中で、Microsoft との通信が切れました。予定ができているかもしれないので、"
            "Outlook の予定表で確かめてから押し直してください。"
        ) from exc
    if resp.ok:
        return resp.json()
    if resp.status_code in (401, 403):
        forget_tokens()
    code, detail = _error_detail(resp)
    if created:
        raise GraphError(
            f"予定は作りましたが、{doing}に失敗しました"
            f"（HTTP {resp.status_code}{f': {detail}' if detail else ''}）。"
            "Outlook の予定表で確かめてください。"
        )
    if resp.status_code == 403 or code == "ErrorAccessDenied":
        raise GraphError(
            f"{doing}に失敗しました。ポータルのアプリが、あなたの予定表に書き込めません"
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


def meeting_from_join_url(url: str) -> dict | None:
    """新しい形の会議リンク（https://teams.microsoft.com/meet/<会議ID>?p=<パスコード>）
    から、会議 ID とパスコードを読む。古い形のリンクなら None。"""
    parsed = urlparse(url)
    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) != 2 or parts[0] != "meet" or not parts[1].isdigit():
        return None
    passcode = parse_qs(parsed.query).get("p", [""])[0]
    return {"meetingId": parts[1], "passcode": passcode}


TIME_ZONE = "Tokyo Standard Time"


def create_teams_meeting(
    token: str,
    mailbox: str,
    *,
    subject: str,
    body: str,
    start: str,
    end: str,
    transaction_id: str = "",
    retries: int = 4,
    delay: float = 1.5,
) -> dict:
    """mailbox の予定表に Teams 会議付きの予定を作り、会議の情報を返す。

    出席者は入れない（入れると Outlook が招待を自動で送る。案内は利用者が
    メールの作成画面から自分で送る）。予定を作った直後は会議のリンクが
    まだ付いていないことがあるので、少し待って読み直す。
    """
    user = f"/users/{quote(mailbox, safe='@')}"
    created = _graph(
        token,
        "POST",
        f"{user}/events",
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
        },
    )
    join_url = (created.get("onlineMeeting") or {}).get("joinUrl")
    for _ in range(retries):
        if join_url:
            break
        time.sleep(delay)
        again = _graph(
            token,
            "GET",
            f"{user}/events/{quote(created['id'], safe='')}?$select=onlineMeeting",
            "予定の読み直し",
            created=True,
        )
        join_url = (again.get("onlineMeeting") or {}).get("joinUrl")
    if not join_url:
        raise GraphError(
            "予定は作りましたが、Teams 会議のリンクを受け取れませんでした。"
            "Outlook の予定表で確かめてください（組織の設定で Teams 会議が使えない可能性があります）。"
        )
    meeting = meeting_from_join_url(join_url) or {"meetingId": "", "passcode": ""}
    return {"joinUrl": join_url, "webLink": created.get("webLink", ""), **meeting}
