"""構造計算安全証明書 作成ツールの API テスト。

Drive・共有設定・認証は conftest のフェイクに差し替え、ルートハンドラの
ロジック（証明者の設定・組版と保存の流れ・保存方法の切り替え・PDF の解析）を
実際に通して検証する。組版（Typst）は本物を使う。
"""

import importlib
import json

from app import pdf_tools, structural_cert
from tests.conftest import (
    CERT_TOOL,
    FOLDER_MIME,
    GOOGLE_DOC_MIME,
    PDF_MIME,
    SAMPLE_CERTIFIER,
    TEST_EMAIL,
)
from tests.pdf_util import SAMPLE_FIELDS

BASE = "/api/tools/structural-cert-formatter"
CONFIG_URL = f"{BASE}/config"
CERTIFIER_URL = f"{BASE}/certifier"
PREVIEW_URL = f"{BASE}/preview"
CERTIFICATES_URL = f"{BASE}/certificates"
PARSE_URL = f"{BASE}/certificates/parse"
PARSE_DRIVE_URL = f"{BASE}/certificates/parse-drive"

VALID_CHOICES = {
    "building_category": "2",
    "calc_type": "1",
    "calc_method": "2",
    "program_certified": "有",
}


# 新規保存の保存先は、そのつど画面のファイル選択ダイアログで選ばれたフォルダが送られてくる。
NEW_SAVE = {"mode": "new", "folderId": "out-folder"}


def valid_body(**overrides):
    body = {
        "fields": dict(SAMPLE_FIELDS),
        "choices": dict(VALID_CHOICES),
        "save": dict(NEW_SAVE),
    }
    body.update(overrides)
    return body


# --- フォーム定義 -----------------------------------------------------------

def test_config_is_derived_from_the_mapping(client, drive):
    resp = client.get(CONFIG_URL)

    assert resp.status_code == 200
    body = resp.json()
    assert body["default_file_name"] == "構造計算安全証明書.pdf"
    assert {g["key"] for g in body["choice_groups"]} == {
        "building_category",
        "calc_type",
        "calc_method",
        "program_certified",
    }


def test_config_requires_auth(anon_client):
    assert anon_client.get(CONFIG_URL).status_code == 401


# --- 証明者（共有設定） -------------------------------------------------------

def test_certifier_status_unconfigured(client, drive):
    resp = client.get(CERTIFIER_URL)

    assert resp.status_code == 200
    body = resp.json()
    assert body["configured"] is False
    assert body["certifier"]["name"] == ""


def test_certifier_status_configured(client, drive):
    drive.configure_certificate()

    body = client.get(CERTIFIER_URL).json()

    assert body == {"configured": True, "certifier": SAMPLE_CERTIFIER}


def test_save_certifier_keeps_the_other_settings(client, drive):
    drive.settings[CERT_TOOL] = {"something_else": "残す"}
    sent = {key: f"  {value}  " for key, value in SAMPLE_CERTIFIER.items()}

    resp = client.put(CERTIFIER_URL, json=sent)

    assert resp.status_code == 200
    # 前後の空白は落として保存し、保存した値を返す。
    assert resp.json() == {"configured": True, "certifier": SAMPLE_CERTIFIER}
    assert drive.saved == [
        (CERT_TOOL, {"something_else": "残す", "certifier": SAMPLE_CERTIFIER})
    ]
    assert client.get(CERTIFIER_URL).json()["configured"] is True


def test_save_certifier_rejects_missing_items(client, drive):
    resp = client.put(CERTIFIER_URL, json={**SAMPLE_CERTIFIER, "name": " "})

    assert resp.status_code == 400
    assert "氏名" in resp.json()["error"]
    assert drive.saved == []


def test_save_certifier_rejects_an_unknown_class(client, drive):
    resp = client.put(CERTIFIER_URL, json={**SAMPLE_CERTIFIER, "architectClass": "三級"})

    assert resp.status_code == 400
    assert drive.saved == []


# --- 見本（何も記入していない証明書） -----------------------------------------

def test_typesetting_runs_off_the_event_loop(client, drive, monkeypatch):
    """組版は CPU を使うので、見本も保存もスレッドで行う（イベントループを止めない）。"""
    # app.tools はツールを同名の Tool として公開するので、モジュールはこう取る。
    structural_cert_formatter = importlib.import_module("app.tools.structural_cert_formatter")
    calls = []
    original = structural_cert_formatter.run_in_threadpool

    async def recording(func, *args, **kwargs):
        calls.append(func)
        return await original(func, *args, **kwargs)

    monkeypatch.setattr(structural_cert_formatter, "run_in_threadpool", recording)
    drive.configure_certificate()

    assert client.get(PREVIEW_URL).status_code == 200
    assert client.post(CERTIFICATES_URL, json=valid_body()).status_code == 200
    assert calls == [structural_cert.blank_pdf, structural_cert.build_pdf]


def test_preview_is_a_blank_certificate(client, drive):
    drive.configure_certificate()

    resp = client.get(PREVIEW_URL)

    assert resp.status_code == 200
    assert resp.headers["content-type"] == PDF_MIME
    # 証明者を設定し直せばすぐ変わるので、キャッシュさせない。
    assert resp.headers["cache-control"] == "no-store"
    page = pdf_tools.read_layout(resp.content)[0]
    assert page.find("見本太郎") != []
    assert page.curves == []
    # 見本は保存用ではないので、読み戻し用の文書情報を持たない。
    assert pdf_tools.read_metadata_value(resp.content, "/PortalStructuralCert") is None


def test_preview_requires_the_certifier(client, drive):
    resp = client.get(PREVIEW_URL)

    assert resp.status_code == 409
    assert "証明者" in resp.json()["error"]


# --- 生成と保存 -------------------------------------------------------------

def test_create_certificate_saves_a_new_file(client, drive):
    drive.configure_certificate()

    resp = client.post(CERTIFICATES_URL, json=valid_body())

    assert resp.status_code == 200
    body = resp.json()
    assert body["mode"] == "new"
    assert body["fileId"] == "new-file"
    # 組版はリポジトリの雛形で行うので、Drive に一時ファイルを作らない。
    assert drive.deleted == []
    assert drive.exports == []
    # 保存先フォルダに、名称から組み立てた名前で作られる。
    folder_id, name, content, mime = drive.created[0]
    assert (folder_id, name, mime) == (
        "out-folder",
        "構造計算安全証明書_サンプル邸.pdf",
        PDF_MIME,
    )
    assert content.startswith(b"%PDF-")
    # 書き込みは実行ユーザーの代理で行う。
    assert drive.write_emails == [TEST_EMAIL]


def test_created_certificate_prints_the_form_and_the_certifier(client, drive):
    drive.configure_certificate()

    client.post(CERTIFICATES_URL, json=valid_body())

    page = pdf_tools.read_layout(drive.created[0][2])[0]
    for text in ("サンプル邸", "株式会社サンプル", "見本太郎", "東京都千代田区見本町一丁目2番3号"):
        assert page.find(text) != [], text


def test_create_certificate_honours_an_explicit_file_name(client, drive):
    drive.configure_certificate()

    resp = client.post(
        CERTIFICATES_URL, json=valid_body(save={**NEW_SAVE, "fileName": "別名の証明書"})
    )

    assert resp.status_code == 200
    assert drive.created[0][1] == "別名の証明書.pdf"


def test_created_certificate_can_be_read_back(client, drive):
    drive.configure_certificate()

    client.post(CERTIFICATES_URL, json=valid_body())

    content = drive.created[0][2]
    parsed = structural_cert.parse_pdf(content)
    assert parsed["source"] == "metadata"
    assert parsed["choices"] == VALID_CHOICES
    assert parsed["fields"]["building_name"] == "サンプル邸"
    # 文書情報がなくても、本文に描いた印から同じ選択を読み戻せる。
    without_metadata = pdf_tools.with_metadata(content, {"/PortalStructuralCert": ""})
    assert structural_cert.parse_pdf(without_metadata)["choices"] == VALID_CHOICES


def test_create_certificate_overwrites_with_version_history(client, drive):
    drive.configure_certificate()
    drive.metadata["old-pdf"] = {
        "id": "old-pdf",
        "name": "構造計算安全証明書_サンプル邸.pdf",
        "mimeType": PDF_MIME,
    }

    resp = client.post(
        CERTIFICATES_URL,
        json=valid_body(save={"mode": "overwrite", "fileId": "old-pdf"}),
    )

    assert resp.status_code == 200
    assert resp.json()["mode"] == "overwrite"
    # 上書きは「同じファイルの内容差し替え」で行う。Drive はこれで新しい
    # リビジョンを作るため、直前の内容は版履歴から復元できる（作り直して
    # 置き換えると版履歴が途切れてしまう）。
    file_id, content, mime = drive.updated[0]
    assert (file_id, mime) == ("old-pdf", PDF_MIME)
    assert content.startswith(b"%PDF-")
    assert drive.created == []


def test_overwrite_rejects_a_non_pdf_target(client, drive):
    drive.configure_certificate()
    drive.metadata["a-doc"] = {"id": "a-doc", "name": "文書", "mimeType": GOOGLE_DOC_MIME}

    resp = client.post(
        CERTIFICATES_URL, json=valid_body(save={"mode": "overwrite", "fileId": "a-doc"})
    )

    assert resp.status_code == 400
    assert "PDF" in resp.json()["error"]
    assert drive.updated == []


def test_overwrite_without_file_id_returns_400(client, drive):
    drive.configure_certificate()

    resp = client.post(CERTIFICATES_URL, json=valid_body(save={"mode": "overwrite"}))

    assert resp.status_code == 400


def test_create_certificate_requires_the_certifier(client, drive):
    drive.metadata["out-folder"] = {"id": "out-folder", "name": "証明書", "mimeType": FOLDER_MIME}

    resp = client.post(CERTIFICATES_URL, json=valid_body())

    assert resp.status_code == 409
    assert "証明者" in resp.json()["error"]
    # 証明者が決まらないうちは、代理セッションも作らない。
    assert drive.write_emails == []
    assert drive.created == []


def test_create_certificate_refuses_a_half_filled_certifier(client, drive):
    drive.configure_certificate(certifier={**SAMPLE_CERTIFIER, "officeAddress": ""})

    resp = client.post(CERTIFICATES_URL, json=valid_body())

    assert resp.status_code == 409


def test_create_certificate_refuses_an_over_long_field_before_typesetting(
    client, drive, monkeypatch
):
    drive.configure_certificate()

    def must_not_render(*_args, **_kwargs):
        raise AssertionError("長すぎる入力を組版してはいけない")

    monkeypatch.setattr(structural_cert, "render_pdf", must_not_render)
    body = valid_body()
    body["fields"]["remarks"] = "長" * (structural_cert.FIELD_MAX_LENGTH * 1000)

    resp = client.post(CERTIFICATES_URL, json=body)

    assert resp.status_code == 400
    assert "備考" in resp.json()["error"]
    assert drive.created == []


def test_create_certificate_requires_a_destination_folder(client, drive, monkeypatch):
    # 新規保存は保存のたびにファイル選択ダイアログでフォルダを選ぶ。選ばずに送られてきたら
    # 保存しようがないので、組版する前に断る。
    drive.configure_certificate()
    rendered = []
    monkeypatch.setattr(
        structural_cert, "build_pdf", lambda *args: rendered.append(args) or b"%PDF-"
    )

    resp = client.post(CERTIFICATES_URL, json=valid_body(save={"mode": "new"}))

    assert resp.status_code == 400
    assert "保存先のフォルダ" in resp.json()["error"]
    assert rendered == []


def test_create_certificate_rejects_a_destination_that_is_not_a_folder(client, drive):
    drive.configure_certificate()
    drive.metadata["a-pdf"] = {"id": "a-pdf", "name": "証明書.pdf", "mimeType": PDF_MIME}

    resp = client.post(
        CERTIFICATES_URL, json=valid_body(save={"mode": "new", "folderId": "a-pdf"})
    )

    assert resp.status_code == 400
    assert "フォルダ" in resp.json()["error"]
    assert drive.created == []


def test_create_certificate_validates_the_form(client, drive):
    drive.configure_certificate()
    body = valid_body()
    body["fields"]["building_name"] = ""

    resp = client.post(CERTIFICATES_URL, json=body)

    assert resp.status_code == 400
    assert "建築物の名称" in resp.json()["error"]
    assert drive.write_emails == []


def test_create_certificate_rejects_an_unknown_save_mode(client, drive):
    drive.configure_certificate()

    resp = client.post(CERTIFICATES_URL, json=valid_body(save={"mode": "append"}))

    assert resp.status_code == 400


# --- 解析（編集機能） -------------------------------------------------------

def _generated_pdf():
    data = structural_cert.normalize_data(
        {"fields": dict(SAMPLE_FIELDS), "choices": dict(VALID_CHOICES)}
    )
    return structural_cert.build_pdf(data, SAMPLE_CERTIFIER)


def test_parse_uploaded_pdf(client, drive):
    resp = client.post(
        PARSE_URL,
        files={"file": ("証明書.pdf", _generated_pdf(), PDF_MIME)},
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["source"] == "metadata"
    assert body["fields"]["building_name"] == "サンプル邸"
    assert body["choices"] == VALID_CHOICES
    # アップロードした PDF は Drive 上のファイルではないので上書き先にできない。
    assert body["file"] == {"id": "", "name": "証明書.pdf"}


def test_parse_uploaded_non_pdf_returns_400(client, drive):
    resp = client.post(PARSE_URL, files={"file": ("メモ.txt", b"hello", "text/plain")})

    assert resp.status_code == 400
    assert "PDF" in resp.json()["error"]


def test_parse_drive_pdf_returns_the_overwrite_target(client, drive):
    drive.metadata["pdf-1"] = {
        "id": "pdf-1",
        "name": "構造計算安全証明書_サンプル邸.pdf",
        "mimeType": PDF_MIME,
    }
    drive.download_bytes = _generated_pdf()

    resp = client.post(PARSE_DRIVE_URL, json={"fileId": "pdf-1"})

    assert resp.status_code == 200
    body = resp.json()
    assert body["source"] == "metadata"
    assert body["file"] == {"id": "pdf-1", "name": "構造計算安全証明書_サンプル邸.pdf"}
    assert body["suggestedFileName"] == "構造計算安全証明書_サンプル邸.pdf"


def test_parse_drive_rejects_a_non_pdf(client, drive):
    drive.metadata["doc-9"] = {"id": "doc-9", "name": "文書", "mimeType": GOOGLE_DOC_MIME}

    resp = client.post(PARSE_DRIVE_URL, json={"fileId": "doc-9"})

    assert resp.status_code == 400


def test_parse_drive_without_file_id_returns_400(client, drive):
    resp = client.post(PARSE_DRIVE_URL, json={})

    assert resp.status_code == 400


def test_edit_round_trip_overwrites_the_source_file(client, drive):
    """読み込み → 一部を編集 → 上書き保存、という編集機能の一連の流れ。"""
    drive.configure_certificate()
    drive.metadata["pdf-1"] = {
        "id": "pdf-1",
        "name": "構造計算安全証明書_サンプル邸.pdf",
        "mimeType": PDF_MIME,
    }
    drive.download_bytes = _generated_pdf()

    loaded = client.post(PARSE_DRIVE_URL, json={"fileId": "pdf-1"}).json()
    loaded["fields"]["building_use"] = "共同住宅"
    loaded["choices"]["building_category"] = "3"

    resp = client.post(
        CERTIFICATES_URL,
        json={
            "fields": loaded["fields"],
            "choices": loaded["choices"],
            "save": {"mode": "overwrite", "fileId": loaded["file"]["id"]},
        },
    )

    assert resp.status_code == 200
    assert drive.updated[0][0] == "pdf-1"
    stored = json.loads(
        structural_cert.pdf_tools.read_metadata_value(
            drive.updated[0][1], structural_cert.load_mapping()["metadata_key"]
        )
    )
    assert stored["fields"]["building_use"] == "共同住宅"
    assert stored["choices"]["building_category"] == "3"
