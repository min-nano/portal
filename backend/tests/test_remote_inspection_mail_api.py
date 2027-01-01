"""リモート会議 案内メール作成ツールの API のテスト。

このツールのサーバー側は、全員共通の 2 つの設定（案内文の雛形と、Microsoft の
アプリの登録）と、雛形をテキストとして読む口と、Teams 会議を作る口を持つ。
委託元のページの読み取り・メールの組み立ては画面（ブラウザ）が行う。
Graph とのやり取りそのものは test_microsoft_graph.py で確かめる。
"""

import pytest

from app import microsoft_graph

from tests.conftest import GOOGLE_DOC_MIME, TEST_EMAIL

TOOL = "remote-inspection-mail"
URL = f"/api/tools/{TOOL}"
CLIENT_ID = "11111111-2222-3333-4444-555555555555"


def configure(drive, settings=None, mime_type=GOOGLE_DOC_MIME):
    drive.settings[TOOL] = {
        "template_folder_id": "folder-1",
        "template_file_name": "案内文の雛形",
        **(settings or {}),
    }
    drive.doc_template = {"id": "doc-1", "name": "案内文の雛形", "mimeType": mime_type}


def doc_html(*paragraphs):
    """Google ドキュメントの HTML 書き出しの形（段落ごとに <p><span>…</span></p>）。"""
    body = "".join(f'<p class="c1"><span class="c0">{p}</span></p>' for p in paragraphs)
    return f"<html><head><style>p{{margin:0}}</style></head><body>{body}</body></html>".encode()


def test_template_text_is_one_line_per_paragraph(client, drive):
    configure(drive)
    # 空の段落 1 つは、空行 1 つ（Drive の text/plain の書き出しは 2 つにしてしまう）。
    drive.export_bytes = doc_html("件名：ご案内", "", "本文")

    resp = client.get(f"{URL}/template/text")

    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "no-store"
    assert resp.json() == {"fileName": "案内文の雛形", "text": "件名：ご案内\n\n本文"}
    assert drive.exports == [("doc-1", "text/html")]
    # 設定したフォルダ・名前の最新版を、本人の代理で読む。
    assert drive.fetch_calls == [("folder-1", "案内文の雛形")]
    assert drive.delegated_emails == [TEST_EMAIL]


def test_template_text_requires_a_template(client, drive):
    resp = client.get(f"{URL}/template/text")

    assert resp.status_code == 409
    assert "案内文の雛形が未設定です" in resp.json()["error"]


def test_template_text_rejects_a_replaced_file_of_another_type(client, drive):
    configure(drive, mime_type="text/plain")

    resp = client.get(f"{URL}/template/text")

    assert resp.status_code == 409
    assert "Google ドキュメント" in resp.json()["error"]
    assert drive.exports == []


def test_template_status_and_preview(client, drive):
    configure(drive)
    drive.export_bytes = b"%PDF-1.7"

    assert client.get(f"{URL}/template").json() == {
        "configured": True,
        "fileName": "案内文の雛形",
    }
    preview = client.get(f"{URL}/template/preview")
    assert preview.status_code == 200
    assert preview.content == b"%PDF-1.7"


def test_saving_a_template_keeps_the_microsoft_settings(client, drive):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}
    drive.metadata["doc-2"] = {
        "id": "doc-2",
        "name": "新しい雛形",
        "mimeType": GOOGLE_DOC_MIME,
        "parents": ["folder-2"],
    }

    resp = client.put(f"{URL}/template", json={"fileId": "doc-2"})

    assert resp.status_code == 200
    assert drive.settings[TOOL] == {
        "microsoft_client_id": CLIENT_ID,
        "microsoft_tenant": "example.com",
        "template_folder_id": "folder-2",
        "template_file_name": "新しい雛形",
    }


def test_template_must_be_a_google_document(client, drive):
    drive.metadata["word"] = {
        "id": "word",
        "name": "案内.docx",
        "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "parents": ["folder-1"],
    }

    resp = client.put(f"{URL}/template", json={"fileId": "word"})

    assert resp.status_code == 400
    assert "Google ドキュメントに変換" in resp.json()["error"]


def test_microsoft_settings_are_empty_until_saved(client, drive):
    assert client.get(f"{URL}/microsoft").json() == {"clientId": "", "tenant": ""}


@pytest.mark.parametrize(
    "tenant",
    ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "contoso.onmicrosoft.com", "example.co.jp"],
)
def test_microsoft_settings_are_saved_without_touching_the_template(client, drive, tenant):
    configure(drive)

    resp = client.put(f"{URL}/microsoft", json={"clientId": f" {CLIENT_ID} ", "tenant": tenant})

    assert resp.status_code == 200
    assert resp.json() == {"clientId": CLIENT_ID, "tenant": tenant}
    assert drive.settings[TOOL]["template_file_name"] == "案内文の雛形"
    assert client.get(f"{URL}/microsoft").json() == {"clientId": CLIENT_ID, "tenant": tenant}


def test_microsoft_settings_can_be_cleared(client, drive):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.put(f"{URL}/microsoft", json={})

    assert resp.status_code == 200
    assert resp.json() == {"clientId": "", "tenant": ""}


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ({"clientId": "not-a-guid"}, "クライアント）ID の形が違います"),
        ({"clientId": CLIENT_ID, "tenant": "https://login.microsoftonline.com/x"}, "テナント"),
        ({"clientId": CLIENT_ID, "tenant": "localhost"}, "テナント"),
        ({"tenant": "example.com"}, "クライアント）ID を入れてください"),
        # アプリとしてトークンを得るので、テナントは 1 つに決める。
        ({"clientId": CLIENT_ID}, "テナント）ID を入れてください"),
    ],
)
def test_microsoft_settings_reject_malformed_values(client, drive, body, message):
    resp = client.put(f"{URL}/microsoft", json=body)

    assert resp.status_code == 400
    assert message in resp.json()["error"]
    assert drive.saved == []


MEETING = {
    "subject": "リモート検査 テスト邸",
    "body": "テスト邸",
    "start": "2026-12-24T10:00:00",
    "end": "2026-12-24T11:00:00",
    "transactionId": "tx-1",
}


@pytest.fixture
def graph(monkeypatch):
    """Graph への呼び出しを記録し、決まった会議を返す。"""
    calls = {}

    def app_token(client_id, tenant):
        calls["app"] = (client_id, tenant)
        return "app-token"

    def create(token, mailbox, **event):
        calls["create"] = (token, mailbox, event)
        return {"joinUrl": "https://teams.microsoft.com/meet/1?p=x", "webLink": "", "meetingId": "1", "passcode": "x"}

    def read(token, mailbox, event_id):
        calls["read"] = (token, mailbox, event_id)
        return {"joinUrl": "https://teams.microsoft.com/meet/1", "meetingId": "1", "passcode": "pw"}

    monkeypatch.setattr(microsoft_graph, "app_token", app_token)
    monkeypatch.setattr(microsoft_graph, "create_teams_meeting", create)
    def saved(token, mailbox):
        calls["saved"] = (token, mailbox)
        return [{"eventId": "ev", "saved": "{}"}], False

    monkeypatch.setattr(microsoft_graph, "read_teams_meeting", read)
    monkeypatch.setattr(microsoft_graph, "list_saved_meetings", saved)
    return calls


def test_meeting_is_created_in_the_signed_in_users_calendar(client, drive, graph):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.post(f"{URL}/meeting", json={**MEETING, "subject": " " + "件" * 300})

    assert resp.status_code == 200
    assert resp.json()["meetingId"] == "1"
    assert graph["app"] == (CLIENT_ID, "example.com")
    token, mailbox, event = graph["create"]
    assert (token, mailbox) == ("app-token", TEST_EMAIL)
    assert event == {
        "subject": "件" * 255,
        "body": "テスト邸",
        "start": "2026-12-24T10:00:00",
        "end": "2026-12-24T11:00:00",
        "transaction_id": "tx-1",
        "saved": "",
    }


def test_meeting_keeps_the_saved_inputs(client, drive, graph):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.post(f"{URL}/meeting", json={**MEETING, "saved": '{"v":1}'})

    assert resp.status_code == 200
    assert graph["create"][2]["saved"] == '{"v":1}'


@pytest.mark.parametrize(
    ("saved", "message"),
    [
        ({"v": 1}, "残す入力内容の形が違います"),
        ({}, "残す入力内容の形が違います"),
        ("x" * 10001, "残す入力内容が大きすぎます"),
    ],
)
def test_meeting_rejects_malformed_saved_inputs(client, drive, graph, saved, message):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.post(f"{URL}/meeting", json={**MEETING, "saved": saved})

    assert resp.status_code == 400
    assert message in resp.json()["error"]
    assert "create" not in graph


def test_saved_meetings_come_from_the_signed_in_users_calendar(client, drive, graph):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.get(f"{URL}/meetings")

    assert resp.status_code == 200
    assert resp.json() == {"meetings": [{"eventId": "ev", "saved": "{}"}], "more": False}
    assert graph["saved"] == ("app-token", TEST_EMAIL)


def test_saved_meetings_need_the_microsoft_settings(client, drive, graph):
    resp = client.get(f"{URL}/meetings")

    assert resp.status_code == 409
    assert graph == {}


def test_saved_meetings_are_for_staff_only(external_client, drive, graph):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = external_client.get(f"{URL}/meetings")

    assert resp.status_code == 403
    assert graph == {}


def test_meeting_needs_the_microsoft_settings(client, drive, graph):
    resp = client.post(f"{URL}/meeting", json=MEETING)

    assert resp.status_code == 409
    assert "Microsoft の設定がまだありません" in resp.json()["error"]
    assert graph == {}


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"start": "2026-12-24 10:00"}, "開始の日時の形が違います"),
        ({"end": None}, "終了の日時の形が違います"),
        ({"subject": "  "}, "件名がありません"),
        ({"end": "2026-12-24T10:00:00"}, "終了は開始より後"),
        # 文字ではなく日時として比べる（桁を詰めない書き方でも）。
        ({"start": "2026-12-24T9:00:00", "end": "2026-12-24T8:00:00"}, "終了は開始より後"),
    ],
)
def test_meeting_rejects_malformed_events(client, drive, graph, change, message):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.post(f"{URL}/meeting", json={**MEETING, **change})

    assert resp.status_code == 400
    assert message in resp.json()["error"]
    assert graph == {}


def test_meeting_times_are_sent_in_a_fixed_form(client, drive, graph):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.post(
        f"{URL}/meeting", json={**MEETING, "start": "2026-12-24T9:00:00", "end": "2026-12-24T10:00:00"}
    )

    assert resp.status_code == 200
    event = graph["create"][2]
    assert (event["start"], event["end"]) == ("2026-12-24T09:00:00", "2026-12-24T10:00:00")


def test_meeting_is_for_staff_only(external_client, drive, graph):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = external_client.post(f"{URL}/meeting", json=MEETING)

    assert resp.status_code == 403
    assert graph == {}


def test_meeting_is_read_again_from_the_signed_in_users_calendar(client, drive, graph):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.get(f"{URL}/meeting", params={"eventId": "AAk/ev="})

    assert resp.status_code == 200
    assert resp.json()["passcode"] == "pw"
    assert graph["read"] == ("app-token", TEST_EMAIL, "AAk/ev=")


@pytest.mark.parametrize(
    ("params", "message"),
    [({}, "予定の ID がありません"), ({"eventId": "x" * 513}, "予定の ID が長すぎます")],
)
def test_reading_a_meeting_needs_an_event_id(client, drive, graph, params, message):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = client.get(f"{URL}/meeting", params=params)

    assert resp.status_code == 400
    assert message in resp.json()["error"]
    assert graph == {}


def test_reading_a_meeting_needs_the_microsoft_settings(client, drive, graph):
    resp = client.get(f"{URL}/meeting", params={"eventId": "ev"})

    assert resp.status_code == 409
    assert graph == {}


def test_reading_a_meeting_is_for_staff_only(external_client, drive, graph):
    drive.settings[TOOL] = {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"}

    resp = external_client.get(f"{URL}/meeting", params={"eventId": "ev"})

    assert resp.status_code == 403
    assert graph == {}


def test_federation_values_for_the_entra_app(client, monkeypatch):
    monkeypatch.setattr(microsoft_graph, "service_account_subject", lambda: "1234567890")

    assert client.get(f"{URL}/microsoft/federation").json() == {
        "issuer": "https://accounts.google.com",
        "subject": "1234567890",
        "audience": "api://AzureADTokenExchange",
    }


# --- 読み取りの設定（委託元の画面のどこに何があるか） ----------------------------
#
# 委託元のシステムの画面の作りを公開リポジトリに載せないため、雛形と同じく Drive の
# Google ドキュメントに置く。共有設定では雛形と別の名前（reader_…）で覚える。


def configure_reader(drive):
    drive.settings[TOOL] = {
        "reader_folder_id": "folder-r",
        "reader_file_name": "読み取りの設定",
    }
    drive.doc_template = {"id": "doc-r", "name": "読み取りの設定", "mimeType": GOOGLE_DOC_MIME}


def test_reader_is_unset_until_chosen_even_with_a_template(client, drive):
    configure(drive)

    assert client.get(f"{URL}/reader").json() == {"configured": False, "fileName": ""}
    resp = client.get(f"{URL}/reader/text")
    assert resp.status_code == 409
    assert "読み取りの設定が未設定です" in resp.json()["error"]


def test_reader_text_is_exported_by_the_user(client, drive):
    configure_reader(drive)
    drive.export_bytes = doc_html("物件名：名称")

    resp = client.get(f"{URL}/reader/text")

    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "no-store"
    assert resp.json() == {"fileName": "読み取りの設定", "text": "物件名：名称"}
    assert drive.fetch_calls == [("folder-r", "読み取りの設定")]
    assert drive.delegated_emails == [TEST_EMAIL]
    assert client.get(f"{URL}/reader").json() == {"configured": True, "fileName": "読み取りの設定"}


def test_reader_preview(client, drive):
    configure_reader(drive)
    drive.export_bytes = b"%PDF-1.7"

    assert client.get(f"{URL}/reader/preview").content == b"%PDF-1.7"


def test_saving_the_reader_keeps_the_template_and_microsoft_settings(client, drive):
    configure(drive, {"microsoft_client_id": CLIENT_ID, "microsoft_tenant": "example.com"})
    drive.metadata["doc-r"] = {
        "id": "doc-r",
        "name": "読み取りの設定",
        "mimeType": GOOGLE_DOC_MIME,
        "parents": ["folder-r"],
    }

    resp = client.put(f"{URL}/reader", json={"fileId": "doc-r"})

    assert resp.status_code == 200
    assert drive.settings[TOOL] == {
        "template_folder_id": "folder-1",
        "template_file_name": "案内文の雛形",
        "microsoft_client_id": CLIENT_ID,
        "microsoft_tenant": "example.com",
        "reader_folder_id": "folder-r",
        "reader_file_name": "読み取りの設定",
    }
    # 雛形の設定はそのまま。
    assert client.get(f"{URL}/template").json()["fileName"] == "案内文の雛形"


def test_reader_must_be_a_google_document(client, drive):
    drive.metadata["txt"] = {
        "id": "txt",
        "name": "設定.txt",
        "mimeType": "text/plain",
        "parents": ["folder-r"],
    }

    resp = client.put(f"{URL}/reader", json={"fileId": "txt"})

    assert resp.status_code == 400
    assert "読み取りの設定には Google ドキュメント" in resp.json()["error"]


def test_reader_in_my_drive_root_is_explained_as_the_reader(client, drive):
    drive.metadata["root-doc"] = {
        "id": "root-doc",
        "name": "読み取りの設定",
        "mimeType": GOOGLE_DOC_MIME,
        "parents": [],
    }

    resp = client.put(f"{URL}/reader", json={"fileId": "root-doc"})

    assert resp.status_code == 400
    assert "フォルダ内に読み取りの設定を置いてください" in resp.json()["error"]
