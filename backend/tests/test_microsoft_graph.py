"""Microsoft Graph へのアクセス（アプリの権限・ワークロード ID フェデレーション）のテスト。

Microsoft と Google への通信は、requests と fetch_id_token を差し替えて確かめる。
"""

import base64
import json

import google.auth.exceptions
import pytest
import requests

from app import microsoft_graph as mg


class Resp:
    def __init__(self, status=200, body=None, text=None):
        self.status_code = status
        self.ok = status < 400
        self._body = body
        self._text = text

    def json(self):
        if self._text is not None:
            raise ValueError(self._text)
        return self._body


def fake_id_token(sub="1234567890"):
    def part(obj):
        return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")

    return f"{part({'alg': 'RS256'})}.{part({'iss': mg.GOOGLE_ISSUER, 'sub': sub})}.sig"


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    mg._TOKENS.clear()
    monkeypatch.setattr(mg.time, "sleep", lambda _s: None)
    audiences = []

    def fetch(_request, audience):
        audiences.append(audience)
        return fake_id_token()

    monkeypatch.setattr(mg.id_token, "fetch_id_token", fetch)
    return audiences


@pytest.fixture
def http(monkeypatch):
    """requests.post / requests.request の呼び出しを記録し、用意した応答を順に返す。"""
    state = {"calls": [], "responses": []}

    def post(url, data, timeout):
        state["calls"].append(("POST", url, data))
        return state["responses"].pop(0)

    def request(method, url, headers, json, timeout):
        state["calls"].append((method, url, json, headers))
        return state["responses"].pop(0)

    monkeypatch.setattr(mg.requests, "post", post)
    monkeypatch.setattr(mg.requests, "request", request)
    return state


# --- Google の ID トークン ----------------------------------------------------


def test_id_token_is_for_the_token_exchange_audience(clean):
    assert mg.google_id_token() == fake_id_token()
    assert clean == ["api://AzureADTokenExchange"]


def test_subject_is_the_service_account_unique_id(monkeypatch):
    # base64 の詰め物（=）が要る長さでも読める。
    monkeypatch.setattr(mg.id_token, "fetch_id_token", lambda *_: fake_id_token("12345678901"))
    assert mg.service_account_subject() == "12345678901"


def test_id_token_failure_is_explained(monkeypatch):
    def fail(*_):
        raise google.auth.exceptions.DefaultCredentialsError("no credentials")

    monkeypatch.setattr(mg.id_token, "fetch_id_token", fail)
    with pytest.raises(mg.GraphError, match="ID トークンを得られませんでした") as caught:
        mg.google_id_token()
    assert caught.value.status == 500


# --- アプリのトークン ----------------------------------------------------------


def test_app_token_uses_the_google_id_token_as_the_client_assertion(http):
    http["responses"] = [Resp(body={"access_token": "t1", "expires_in": 3599})]

    assert mg.app_token("client", "example.com") == "t1"
    # 2 回目は使い回す（Microsoft に取りに行かない）。
    assert mg.app_token("client", "example.com") == "t1"

    [(method, url, data)] = http["calls"]
    assert url == "https://login.microsoftonline.com/example.com/oauth2/v2.0/token"
    assert data == {
        "client_id": "client",
        "scope": "https://graph.microsoft.com/.default",
        "grant_type": "client_credentials",
        "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        "client_assertion": fake_id_token(),
    }


def test_app_token_is_fetched_again_near_expiry(http):
    # 期限の 5 分前を切っていれば取り直す。
    http["responses"] = [
        Resp(body={"access_token": "t1", "expires_in": 200}),
        Resp(body={"access_token": "t2"}),
    ]
    assert mg.app_token("client", "tenant") == "t1"
    assert mg.app_token("client", "tenant") == "t2"


@pytest.mark.parametrize(
    ("resp", "detail"),
    [
        (
            Resp(400, {"error": "invalid_client", "error_description": "AADSTS70021: No matching federated identity record found"}),
            "HTTP 400: AADSTS70021",
        ),
        (Resp(500, text="<html>"), "HTTP 500）"),
        (Resp(400, ["unexpected"]), "HTTP 400）"),
    ],
)
def test_app_token_failure_points_to_the_app_registration(http, resp, detail):
    http["responses"] = [resp]

    with pytest.raises(mg.GraphError, match="フェデレーション資格情報") as caught:
        mg.app_token("client", "tenant")
    assert detail in str(caught.value)


# --- 会議 ---------------------------------------------------------------------

EVENT = dict(subject="件名", body="本文", start="2026-12-24T10:00:00", end="2026-12-24T11:00:00")
OLD_LINK = "https://teams.microsoft.com/l/meetup-join/19%3ameeting/0?context=%7b%7d"
MEET = "https://teams.microsoft.com/meet/123456789012345?p=AbCdEfGh&amp;x=1"
# Teams が予定の本文に書き込む案内（形は実物に合わせ、値は架空）。
INVITE_HTML = (
    '<div class="PlainText">本文<br>\r\nMicrosoft Teams 会議<br>\r\n'
    f'参加する: <a href="{MEET}">{MEET}</a><br>\r\n'
    "会議 ID: 123 456 789 012 345<br>\r\nパスコード: Xy7pQ2wE<br>\r\n"
    f'システム参照: <a href="{OLD_LINK}">{OLD_LINK}</a><br></div>'
)


def test_meeting_is_created_without_attendees_in_the_users_calendar(http):
    http["responses"] = [
        Resp(
            201,
            {
                "id": "ev/1",
                "webLink": "https://outlook/ev",
                "onlineMeeting": {"joinUrl": OLD_LINK},
                "body": {"contentType": "text", "content": "本文"},
            },
        )
    ]

    meeting = mg.create_teams_meeting("tok", "taro@example.com", transaction_id="tx", **EVENT)

    # 会議 ID とパスコードは、Teams が後から本文に書き込む（画面が読み直す）。
    assert meeting == {
        "eventId": "ev/1",
        "joinUrl": OLD_LINK,
        "webLink": "https://outlook/ev",
        "meetingId": "",
        "passcode": "",
    }
    [(method, url, body, headers)] = http["calls"]
    assert (method, url) == ("POST", "https://graph.microsoft.com/v1.0/users/taro@example.com/events")
    assert headers == {"Authorization": "Bearer tok"}
    assert body == {
        "subject": "件名",
        "body": {"contentType": "text", "content": "本文"},
        "start": {"dateTime": "2026-12-24T10:00:00", "timeZone": "Tokyo Standard Time"},
        "end": {"dateTime": "2026-12-24T11:00:00", "timeZone": "Tokyo Standard Time"},
        "isOnlineMeeting": True,
        "onlineMeetingProvider": "teamsForBusiness",
        "transactionId": "tx",
    }
    assert "attendees" not in body


def test_meeting_link_is_read_again_until_it_appears(http):
    http["responses"] = [
        Resp(201, {"id": "ev/1", "onlineMeeting": None}),
        Resp(200, {}),
        Resp(200, {"onlineMeeting": {"joinUrl": OLD_LINK}, "body": {"content": INVITE_HTML}}),
    ]

    meeting = mg.create_teams_meeting("tok", "taro@example.com", **EVENT)

    # 本文に案内が入っていれば、新しい形のリンク・会議 ID・パスコードを返す。
    assert meeting == {
        "eventId": "ev/1",
        "joinUrl": "https://teams.microsoft.com/meet/123456789012345?p=AbCdEfGh&x=1",
        "webLink": "",
        "meetingId": "123456789012345",
        "passcode": "Xy7pQ2wE",
    }
    assert "transactionId" not in http["calls"][0][2]
    assert http["calls"][1][1] == (
        "https://graph.microsoft.com/v1.0/users/taro@example.com/events/ev%2F1"
        "?$select=onlineMeeting,body"
    )
    # 本文は文字で受け取る（HTML のタグが見出しと値を隔てないように）。
    assert http["calls"][1][3] == {
        "Authorization": "Bearer tok",
        "Prefer": 'outlook.body-content-type="text"',
    }


def test_meeting_is_read_again_later(http):
    http["responses"] = [Resp(200, {"onlineMeeting": {"joinUrl": OLD_LINK}, "body": {"content": "本文"}})]
    assert mg.read_teams_meeting("tok", "taro@example.com", "ev") == {
        "joinUrl": OLD_LINK,
        "meetingId": "",
        "passcode": "",
    }
    http["responses"] = [Resp(200, {"body": {"content": INVITE_HTML}})]
    assert mg.read_teams_meeting("tok", "taro@example.com", "ev")["passcode"] == "Xy7pQ2wE"


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        (
            "Join: https://teams.microsoft.com/meet/42?p=zz\nMeeting ID: 42\nPasscode: Ab3\n",
            {"joinUrl": "https://teams.microsoft.com/meet/42?p=zz", "meetingId": "42", "passcode": "Ab3"},
        ),
        (
            "参加する: https://teams.microsoft.com/meet/42\nパスコード：x&amp;y",
            {"joinUrl": "https://teams.microsoft.com/meet/42", "meetingId": "42", "passcode": "x&y"},
        ),
        # パスコードの無い会議。
        (
            "https://teams.microsoft.com/meet/42",
            {"joinUrl": "https://teams.microsoft.com/meet/42", "meetingId": "42", "passcode": ""},
        ),
        (f"Passcode: 1 {OLD_LINK}", None),
        ("", None),
    ],
)
def test_meeting_from_the_body(content, expected):
    assert mg.meeting_from_body(content) == expected


def test_meeting_without_a_link_is_reported(http):
    http["responses"] = [Resp(201, {"id": "ev"})] + [Resp(200, {}) for _ in range(2)]

    with pytest.raises(mg.GraphError, match="リンクを受け取れませんでした"):
        mg.create_teams_meeting("tok", "taro@example.com", retries=2, **EVENT)


@pytest.mark.parametrize(
    ("resp", "status", "message"),
    [
        (Resp(403, {"error": {"code": "ErrorAccessDenied", "message": "denied"}}), 403, "管理スコープ"),
        (Resp(400, {"error": {"code": "ErrorAccessDenied"}}), 403, "管理スコープ"),
        (Resp(404, {"error": {"code": "ResourceNotFound", "message": "x"}}), 404, "メールボックスが見つかりません"),
        (Resp(404, text="none"), 404, "メールボックスが見つかりません"),
        (Resp(404, {"error": {"code": "Other", "message": "gone"}}), 502, "HTTP 404: gone"),
        (Resp(500, {"error": {"code": "x"}}), 502, "HTTP 500）"),
    ],
)
def test_graph_failures_are_explained(http, resp, status, message):
    http["responses"] = [resp]

    with pytest.raises(mg.GraphError, match="Teams 会議の予定の作成に失敗しました") as caught:
        mg.create_teams_meeting("tok", "taro@example.com", **EVENT)
    assert caught.value.status == status
    assert message in str(caught.value)


def test_failures_after_the_event_was_created_say_so(http):
    # 予定を作った後の読み直しの失敗は、「メールボックスが無い」ではなく、予定はあると伝える。
    http["responses"] = [
        Resp(201, {"id": "ev"}),
        Resp(404, {"error": {"code": "ErrorItemNotFound", "message": "not yet"}}),
    ]

    with pytest.raises(mg.GraphError) as caught:
        mg.create_teams_meeting("tok", "taro@example.com", **EVENT)
    assert str(caught.value) == (
        "予定は作りましたが、予定の読み直しに失敗しました（HTTP 404: not yet）。"
        "Outlook の予定表で確かめてください。"
    )
    http["responses"] = [Resp(201, {"id": "ev"}), Resp(500, text="x")]
    with pytest.raises(mg.GraphError, match=r"（HTTP 500）。Outlook"):
        mg.create_teams_meeting("tok", "taro@example.com", **EVENT)


@pytest.mark.parametrize("status", [401, 403])
def test_refused_tokens_are_forgotten(http, status):
    http["responses"] = [
        Resp(body={"access_token": "t1", "expires_in": 3599}),
        Resp(status, {"error": {"code": "InvalidAuthenticationToken"}}),
        Resp(body={"access_token": "t2", "expires_in": 3599}),
    ]
    token = mg.app_token("client", "tenant")
    with pytest.raises(mg.GraphError):
        mg.create_teams_meeting(token, "taro@example.com", **EVENT)
    # 次は取り直す（管理者が直した後に、古いトークンを使い続けない）。
    assert mg.app_token("client", "tenant") == "t2"


def test_other_failures_keep_the_token(http):
    http["responses"] = [
        Resp(body={"access_token": "t1", "expires_in": 3599}),
        Resp(500, {"error": {"code": "x"}}),
    ]
    token = mg.app_token("client", "tenant")
    with pytest.raises(mg.GraphError):
        mg.create_teams_meeting(token, "taro@example.com", **EVENT)
    assert mg.app_token("client", "tenant") == "t1"


def test_network_failures_are_explained(monkeypatch):
    def down(*_args, **_kwargs):
        raise requests.ConnectionError("down")

    monkeypatch.setattr(mg.requests, "post", down)
    monkeypatch.setattr(mg.requests, "request", down)
    with pytest.raises(mg.GraphError, match="Microsoft に届きませんでした"):
        mg.app_token("client", "tenant")
    with pytest.raises(mg.GraphError, match="Outlook の予定表で確かめてから押し直して"):
        mg.create_teams_meeting("tok", "taro@example.com", **EVENT)
