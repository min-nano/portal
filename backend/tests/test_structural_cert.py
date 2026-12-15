"""構造計算安全証明書の生成・解析ロジックのテスト。

生成は Typst の雛形（app/templates/structural-cert/certificate.typ）で実際に
組版し、できた PDF を pdf_tools（pdfminer）で読み戻して、刷られた文字と
選択肢の印（○・レ点）を確かめる。印の判定には、本文から選択を読み戻す
_detect_choices をそのまま使う（組版 → 本文からの解析 → 同じ選択、の往復）。

以前の Google ドキュメントの雛形から作った PDF の読み戻しは、同じレイアウトの
PDF を tests/pdf_util.py がその場で組み立てて確かめる。
"""

import io
import json
import os

import pytest
import typst
from pypdf import PdfReader

from app import pdf_tools, structural_cert
from app.structural_cert import CertificateError
from tests.conftest import SAMPLE_CERTIFIER
from tests.pdf_util import (
    SAMPLE_FIELDS,
    certificate_lines,
    make_certificate_pdf,
    make_pdf,
    mark_ops,
)

SAMPLE_CHOICES = {
    "building_category": "2",
    "calc_type": "1",
    "calc_method": "2",
    "program_certified": "有",
}


def sample_data(fields=None, choices=None):
    merged_fields = dict(SAMPLE_FIELDS)
    merged_fields.update(fields or {})
    merged_choices = dict(SAMPLE_CHOICES)
    merged_choices.update(choices or {})
    return structural_cert.normalize_data(
        {"fields": merged_fields, "choices": merged_choices}
    )


# --- フォーム定義 -----------------------------------------------------------

def fields_of(item) -> list[str]:
    """画面の 1 項目が受け持つ記入欄のキー。

    日付ピッカー（date）は年号年・月・日の 3 欄をまとめて入力する。
    """
    if "field" in item:
        return [item["field"]]
    if "date" in item:
        return [item["date"][key] for key in ("era_year", "month", "day")]
    return []


def test_form_config_covers_every_field_and_choice():
    config = structural_cert.form_config()

    field_keys = {f["key"] for f in config["text_fields"]}
    choice_keys = {g["key"] for g in config["choice_groups"]}
    assert "building_name" in field_keys
    assert choice_keys == {
        "building_category",
        "calc_type",
        "calc_method",
        "program_certified",
    }

    # 画面の並び（sections）が参照するキーはすべて定義済みでなければならない。
    for section in config["sections"]:
        for item in section["items"]:
            if "choice" in item:
                assert item["choice"] in choice_keys
            else:
                keys = fields_of(item)
                assert keys, f"未知の項目です: {item}"
                for key in keys:
                    assert key in field_keys


def test_form_config_gives_every_field_the_length_limit():
    config = structural_cert.form_config()

    assert {f["max_length"] for f in config["text_fields"]} == {
        structural_cert.FIELD_MAX_LENGTH
    }


def test_form_config_lists_every_field_in_some_section():
    config = structural_cert.form_config()
    placed = {
        key
        for section in config["sections"]
        for item in section["items"]
        for key in fields_of(item)
    }

    assert placed == {f["key"] for f in config["text_fields"]}


# --- 入力の正規化と検証 -----------------------------------------------------

def test_normalize_drops_unknown_keys_and_invalid_choices():
    data = structural_cert.normalize_data(
        {
            "fields": {"building_name": " サンプル邸 ", "unknown": "x"},
            "choices": {"building_category": "9", "unknown": "1"},
        }
    )

    assert data["fields"]["building_name"] == "サンプル邸"
    assert "unknown" not in data["fields"]
    # 定義に無い選択肢は未選択として扱う。
    assert data["choices"]["building_category"] == ""
    assert "unknown" not in data["choices"]


def test_normalize_clears_fields_of_unselected_options():
    # 「６ その他」を選んでいなければ、その内容は証明書に残さない。
    data = sample_data(fields={"other_calc_type": "限界耐力計算"}, choices={"calc_type": "1"})

    assert data["fields"]["other_calc_type"] == ""


def test_normalize_keeps_fields_of_selected_options():
    data = sample_data(fields={"other_calc_type": "限界耐力計算"}, choices={"calc_type": "6"})

    assert data["fields"]["other_calc_type"] == "限界耐力計算"


def test_normalize_clears_the_certification_without_a_program_name():
    # プログラムを使っていない（名称が空）なら、認定の有無も認定番号も残さない。
    data = sample_data(fields={"program_name": ""}, choices={"program_certified": "有"})

    assert data["choices"]["program_certified"] == ""
    assert data["fields"]["program_cert_number"] == ""


def test_normalize_clears_the_certification_number_when_not_certified():
    data = sample_data(choices={"program_certified": "無"})

    assert data["fields"]["program_cert_number"] == ""


def test_normalize_keeps_the_certification_number_when_certified():
    data = sample_data(choices={"program_certified": "有"})

    assert data["fields"]["program_cert_number"] == "TPRG-1234"


def test_validate_requires_the_certification_when_a_program_is_named():
    data = sample_data(choices={"program_certified": ""})

    with pytest.raises(CertificateError) as excinfo:
        structural_cert.validate(data)

    assert "国土交通大臣の認定" in str(excinfo.value)


def test_validate_skips_the_certification_without_a_program_name():
    # 名称が空欄なら、認定の有無は選ばなくてよい（選べもしない）。
    structural_cert.validate(sample_data(fields={"program_name": ""}))


def test_validate_requires_the_certification_number_when_certified():
    data = sample_data(
        choices={"program_certified": "有"}, fields={"program_cert_number": ""}
    )

    with pytest.raises(CertificateError) as excinfo:
        structural_cert.validate(data)

    assert "プログラムの認定番号" in str(excinfo.value)


def test_validate_skips_the_certification_number_when_not_certified():
    structural_cert.validate(sample_data(choices={"program_certified": "無"}))


def test_validate_reports_every_missing_item_at_once():
    data = sample_data(fields={"building_name": "", "structure": ""}, choices={"calc_type": ""})

    with pytest.raises(CertificateError) as excinfo:
        structural_cert.validate(data)

    message = str(excinfo.value)
    assert "建築物の名称" in message
    assert "構造" in message
    assert "構造計算の種類" in message


def test_validate_refuses_a_field_over_the_length_limit():
    limit = structural_cert.FIELD_MAX_LENGTH
    data = sample_data(fields={"remarks": "あ" * (limit + 1), "building_name": "い" * (limit + 1)})

    with pytest.raises(CertificateError) as excinfo:
        structural_cert.validate(data)

    message = str(excinfo.value)
    assert f"{limit} 文字まで" in message
    assert "備考" in message and "建築物の名称" in message


def test_validate_allows_a_field_at_the_length_limit():
    limit = structural_cert.FIELD_MAX_LENGTH

    structural_cert.validate(sample_data(fields={"remarks": "あ" * limit}))


def test_validate_requires_the_eaves_height():
    data = sample_data(fields={"eaves_height": ""})

    with pytest.raises(CertificateError) as excinfo:
        structural_cert.validate(data)

    assert "最高の軒の高さ" in str(excinfo.value)


def test_validate_allows_an_empty_remarks():
    structural_cert.validate(sample_data(fields={"remarks": ""}))


def test_validate_requires_the_field_of_the_selected_option():
    data = sample_data(choices={"calc_type": "6"}, fields={"other_calc_type": ""})

    with pytest.raises(CertificateError) as excinfo:
        structural_cert.validate(data)

    assert "その他の構造計算の種類" in str(excinfo.value)


def test_validate_passes_for_complete_input():
    structural_cert.validate(sample_data())


# --- ファイル名 -------------------------------------------------------------

def test_default_file_name_uses_the_building_name():
    assert structural_cert.default_file_name(sample_data()) == "構造計算安全証明書_サンプル邸.pdf"


def test_default_file_name_without_building_name():
    data = sample_data(fields={"building_name": ""})

    assert structural_cert.default_file_name(data) == "構造計算安全証明書.pdf"


def test_default_file_name_strips_path_separators():
    data = sample_data(fields={"building_name": "A/B:C"})

    assert structural_cert.default_file_name(data) == "構造計算安全証明書_ABC.pdf"


@pytest.mark.parametrize(
    "given, expected",
    [
        ("証明書", "証明書.pdf"),
        ("証明書.pdf", "証明書.pdf"),
        ("証明書.PDF", "証明書.PDF"),
        ("", "構造計算安全証明書.pdf"),
        ("  ", "構造計算安全証明書.pdf"),
        ("a/b", "ab.pdf"),
    ],
)
def test_ensure_pdf_extension(given, expected):
    assert structural_cert.ensure_pdf_extension(given) == expected




# --- 証明者（共有設定） -------------------------------------------------------

def test_normalize_certifier_trims_and_keeps_known_keys():
    raw = {key: f"  {value}  " for key, value in SAMPLE_CERTIFIER.items()}
    raw["unknown"] = "x"

    certifier = structural_cert.normalize_certifier(raw)

    assert certifier == SAMPLE_CERTIFIER


def test_normalize_certifier_drops_the_affixes_of_registration_numbers():
    # 「第」「号」は雛形が添えるので、入力に含まれていても二重にしない。
    certifier = structural_cert.normalize_certifier(
        {**SAMPLE_CERTIFIER, "architectNumber": "第 12345 号", "officeNumber": "第00000号"}
    )

    assert certifier["architectNumber"] == "12345"
    assert certifier["officeNumber"] == "00000"


def test_normalize_certifier_allows_an_empty_phone():
    certifier = structural_cert.normalize_certifier({**SAMPLE_CERTIFIER, "phone": None})

    assert certifier["phone"] == ""


def test_normalize_certifier_lists_every_missing_item():
    with pytest.raises(CertificateError) as excinfo:
        structural_cert.normalize_certifier({**SAMPLE_CERTIFIER, "name": " ", "officeAddress": ""})

    assert excinfo.value.status == 400
    assert str(excinfo.value) == "次の項目を入力してください: 氏名、建築士事務所の所在地"


def test_normalize_certifier_rejects_a_body_that_is_not_an_object():
    with pytest.raises(CertificateError) as excinfo:
        structural_cert.normalize_certifier(["見本 太郎"])

    assert "建築士の種別" in str(excinfo.value)


def test_normalize_certifier_rejects_an_unknown_class_and_long_values():
    with pytest.raises(CertificateError) as excinfo:
        structural_cert.normalize_certifier(
            {**SAMPLE_CERTIFIER, "officeClass": "三級", "name": "見" * 41}
        )

    message = str(excinfo.value)
    assert "建築士事務所の種別は「一級」「二級」「木造」から選んでください。" in message
    assert "氏名は 40 文字までにしてください。" in message


def test_certifier_status_unconfigured_returns_empty_values():
    status = structural_cert.certifier_status({})

    assert status["configured"] is False
    assert set(status["certifier"]) == set(SAMPLE_CERTIFIER)
    assert all(value == "" for value in status["certifier"].values())


def test_certifier_status_keeps_partial_values_for_the_dialog():
    status = structural_cert.certifier_status({"certifier": {"name": "見本 太郎"}})

    assert status["configured"] is False
    assert status["certifier"]["name"] == "見本 太郎"


def test_certifier_status_configured():
    status = structural_cert.certifier_status({"certifier": dict(SAMPLE_CERTIFIER)})

    assert status == {"configured": True, "certifier": SAMPLE_CERTIFIER}


@pytest.mark.parametrize(
    "settings",
    [{}, {"certifier": "壊れた値"}, {"certifier": {**SAMPLE_CERTIFIER, "name": ""}}],
)
def test_require_certifier_stops_with_409_when_unconfigured(settings):
    with pytest.raises(CertificateError) as excinfo:
        structural_cert.require_certifier(settings)

    assert excinfo.value.status == 409
    assert "証明者" in str(excinfo.value)


# --- 組版（Typst） -------------------------------------------------------------

def page_of(pdf_bytes: bytes):
    pages = pdf_tools.read_layout(pdf_bytes)
    assert len(pages) == 1
    return pages[0]


def texts_of(pdf_bytes: bytes) -> list[str]:
    return [line.text for line in page_of(pdf_bytes).lines]


def number_box(page, text: str):
    """選択肢の行（正規化済みの文字列）の先頭の番号の矩形。"""
    return page.line_equal(text).box_for(0, 1)


def cell_text(page, label: str, next_label: str | None = None) -> str:
    """表の見出しの右のセルの文字（折り返した行もつなげる）。

    セルの範囲は、その見出しの行から次の見出しの行の手前まで。
    """
    top = page.line_equal(label).box
    bottom = page.line_equal(next_label).box.y1 if next_label else 0.0
    lines = [
        line
        for line in page.lines
        if line.box.x0 > top.x1 and bottom < line.box.y1 <= top.y1 + 1
    ]
    return "".join(line.text for line in sorted(lines, key=lambda line: -line.box.y1))


@pytest.fixture(scope="module")
def rendered():
    """記入例をすべて埋め、各グループで 1 つずつ選んだ証明書（文書情報なし）。"""
    data = sample_data(
        fields={"other_calc_type": "限界耐力計算"},
        choices={"calc_type": "6"},
    )
    return data, structural_cert.render_pdf(data, SAMPLE_CERTIFIER)


def test_render_prints_the_form_the_values_and_the_certifier(rendered):
    _, pdf = rendered

    texts = texts_of(pdf)

    for expected in [
        "第四号書式(第十七条の十四の二関係)",
        "構造計算によって建築物の安全性を確かめた旨の証明書",
        "めたことを証明します。",
        "令和7年8月10日",
        "(二級)建築士(東京都知事)登録第00000号",
        "氏名見本太郎",
        "(二級)建築士事務所(東京都)知事登録第00000号",
        "所在地東京都千代田区見本町一丁目2番3号",
        "電話03(0000)0000番",
        "委託者株式会社サンプル殿",
        "サンプル邸一戸建ての住宅",
        "2法第20条第1項第2号に掲げる建築物",
        "6その他(限界耐力計算",
        "2国土交通大臣の認定□有□無",
        "3認定番号(TPRG-1234",
    ]:
        assert expected in texts, expected


def test_render_uses_only_the_bundled_serif_font(rendered):
    _, pdf = rendered
    fonts = set()
    for page in PdfReader(io.BytesIO(pdf)).pages:
        for font in page["/Resources"]["/Font"].values():
            fonts.add(str(font.get_object()["/BaseFont"]))

    assert fonts and all("NotoSerifJP" in name for name in fonts)


def test_render_reads_only_the_serif_font_folder():
    # 計算書用の Noto Sans JP を組版のたびに読み込まないよう、証明書のフォントは
    # 専用のフォルダに分けてある。
    fonts = [n for n in os.listdir(structural_cert._FONTS_DIR) if n.endswith((".otf", ".ttf"))]

    assert fonts == ["NotoSerifJP-Regular.otf"]


def test_render_reuses_one_compiler_with_fresh_inputs():
    first = structural_cert.render_pdf(sample_data(fields={"building_name": "一つ目邸"}), SAMPLE_CERTIFIER)
    compiler = structural_cert._compiler()
    second = structural_cert.render_pdf(sample_data(fields={"building_name": "二つ目邸"}), SAMPLE_CERTIFIER)

    # 同じコンパイラを使い回しても、入力は呼ぶたびのものが刷られる。
    assert structural_cert._compiler() is compiler
    assert any(t.startswith("一つ目邸") for t in texts_of(first))
    assert any(t.startswith("二つ目邸") for t in texts_of(second))
    assert not any(t.startswith("一つ目邸") for t in texts_of(second))


class _StubCompiler:
    def __init__(self, error):
        self.error = error

    def compile(self, **_kwargs):
        raise self.error


def _install_compiler(monkeypatch, compiler):
    """次に作られるコンパイラを compiler にする（使い回しの分は捨てる）。"""
    structural_cert._compiler.cache_clear()
    monkeypatch.setattr(structural_cert.typst, "Compiler", lambda *a, **k: compiler)


def test_render_rebuilds_the_compiler_after_an_unexpected_failure(monkeypatch):
    broken = _StubCompiler(RuntimeError("壊れたコンパイラ"))
    _install_compiler(monkeypatch, broken)
    with pytest.raises(RuntimeError):
        structural_cert.render_pdf(sample_data(), SAMPLE_CERTIFIER)
    monkeypatch.undo()

    # 壊れたものは捨て、次は作り直して組める。
    assert structural_cert._compiler() is not broken
    assert structural_cert.render_pdf(sample_data(), SAMPLE_CERTIFIER).startswith(b"%PDF-")


def test_render_keeps_the_compiler_after_a_template_error(monkeypatch):
    failing = _StubCompiler(typst.TypstError("雛形の誤り", ""))
    _install_compiler(monkeypatch, failing)
    with pytest.raises(typst.TypstError):
        structural_cert.render_pdf(sample_data(), SAMPLE_CERTIFIER)

    assert structural_cert._compiler() is failing
    structural_cert._compiler.cache_clear()


def test_render_circles_only_the_selected_numbers(rendered):
    _, pdf = rendered
    page = page_of(pdf)

    selected = number_box(page, "2法第20条第1項第2号に掲げる建築物")
    circle = next(c for c in page.curves if c.contains(selected))
    # 文字の矩形は縦長でも、○ は正円になる。
    assert circle.width == pytest.approx(circle.height, abs=0.3)
    assert circle.width > selected.width

    for unselected in [
        "3法第20条第1項第3号に掲げる建築物",
        "2令第81条第2項第1号イに規定する構造計算",
        "1国土交通大臣が定めた方法によるもの",
    ]:
        box = number_box(page, unselected)
        assert not any(c.contains(box) for c in page.curves), unselected


def test_render_checks_the_box_of_the_selected_certification(rendered):
    _, pdf = rendered
    page = page_of(pdf)
    line = page.line_equal("2国土交通大臣の認定□有□無")
    checked = line.box_for(line.text.index("□有"), 1)
    unchecked = line.box_for(line.text.index("□無"), 1)

    check = next(c for c in page.curves if checked.contains(c, tolerance=1.0))
    # レ点は □ の中に収まる（○ のように文字を囲まない）。
    assert not check.contains(checked)
    assert not any(unchecked.contains(c, tolerance=1.0) for c in page.curves)


def test_render_marks_can_be_read_back_from_the_page(rendered):
    """組版 → 本文からの解析（文書情報なし）で、選択がそのまま戻る。"""
    data, pdf = rendered

    parsed = structural_cert.parse_pdf(pdf)

    assert parsed["source"] == "content"
    assert parsed["choices"] == data["choices"]
    assert len(page_of(pdf).curves) == 4


def test_render_marks_nothing_when_no_option_is_selected():
    data = structural_cert.normalize_data({"fields": dict(SAMPLE_FIELDS), "choices": {}})

    pdf = structural_cert.render_pdf(data, SAMPLE_CERTIFIER)

    assert page_of(pdf).curves == []
    assert structural_cert.parse_pdf(pdf)["choices"] == {
        "building_category": "",
        "calc_type": "",
        "calc_method": "",
        "program_certified": "",
    }


@pytest.mark.parametrize(
    "choices",
    [
        {"building_category": "1", "calc_type": "5", "calc_method": "1", "program_certified": "無"},
        {"building_category": "4", "calc_type": "2", "calc_method": "2", "program_certified": "有"},
    ],
)
def test_render_round_trips_other_choices(choices):
    data = sample_data(choices=choices)

    parsed = structural_cert.parse_pdf(structural_cert.render_pdf(data, SAMPLE_CERTIFIER))

    assert parsed["choices"] == data["choices"]


def test_render_leaves_empty_fields_blank():
    data = sample_data(
        fields={"floors_below": "", "structure_part": "", "remarks": ""},
    )

    page = page_of(structural_cert.render_pdf(data, SAMPLE_CERTIFIER))

    assert cell_text(page, "備考") == ""
    texts = [line.text for line in page.lines]
    assert "地下" in texts and "階" in texts
    assert not any("{" in text for text in texts)


def test_blank_pdf_prints_only_the_form_and_the_certifier():
    page = page_of(structural_cert.blank_pdf(SAMPLE_CERTIFIER))
    texts = [line.text for line in page.lines]

    assert "氏名見本太郎" in texts
    # 記入欄はどれも空白のまま（文字が残らない）。
    assert "年月日" in texts
    assert "委託者" in texts and "殿" in texts
    assert cell_text(page, "建築物の所在地", "建築物の名称及び用途") == ""
    assert cell_text(page, "備考") == ""
    assert not any("{" in text for text in texts)
    assert page.curves == []


def test_render_omits_the_phone_line_without_a_phone():
    texts = texts_of(
        structural_cert.render_pdf(sample_data(), {**SAMPLE_CERTIFIER, "phone": ""})
    )

    assert not any(text.startswith("電話") for text in texts)


LONG_CERTIFIER = {
    **SAMPLE_CERTIFIER,
    "architectRegistrar": "和歌山県知事",
    "architectNumber": "99999",
    "officePrefecture": "神奈川県",
    "officeNumber": "99999",
    "officeAddress": "神奈川県相模原市緑区見本町1234番地5",
}

# 枠の内側の左端（左余白 30mm ＋ 枠の内余白 8.5pt）と、証明者の 2 行目以降の字下げ
# （2.85em、10pt の文字で 28.5pt）。
FRAME_INNER_X = 30 / 25.4 * 72 + 8.5
CERTIFIER_SUB_INDENT = 28.5
# 書式どおりの位置（本文の左端から 189pt）に置いたときの、氏名の行の左端。
CERTIFIER_NAME_FORM_X = FRAME_INNER_X + 189.0 + CERTIFIER_SUB_INDENT


def name_x(page) -> float:
    return page.line_equal("氏名見本太郎").box.x0


def certifier_lines(page) -> list[str]:
    """証明日の行と委託者の行の間に刷られた行（証明者の欄）。"""
    texts = [line.text for line in page.lines]
    date = next(i for i, text in enumerate(texts) if text.endswith("日"))
    client = next(i for i, text in enumerate(texts) if text.startswith("委託者"))
    return texts[date + 1 : client]


def test_render_keeps_the_certifier_block_at_the_form_position_when_it_fits():
    page = page_of(structural_cert.render_pdf(sample_data(), SAMPLE_CERTIFIER))

    assert name_x(page) == pytest.approx(CERTIFIER_NAME_FORM_X, abs=0.5)


def test_render_moves_a_long_certifier_block_left_to_keep_each_line_whole():
    page = page_of(structural_cert.render_pdf(sample_data(), LONG_CERTIFIER))

    # 長い行も折り返さず、証明者の欄は 1 項目 1 行のまま（5 行）で、枠の右端を越えない。
    assert certifier_lines(page) == [
        "(二級)建築士(和歌山県知事)登録第99999号",
        "氏名見本太郎",
        "(二級)建築士事務所(神奈川県)知事登録第99999号",
        "所在地神奈川県相模原市緑区見本町1234番地5",
        "電話03(0000)0000番",
    ]
    assert all(line.box.x1 <= 531.0 for line in page.lines)
    # 欄ごと左へ寄るので、氏名の行も書式の位置より左から始まる。
    assert name_x(page) < CERTIFIER_NAME_FORM_X - 1.0


def test_render_wraps_a_certifier_line_too_long_for_the_frame():
    address = "見本町一丁目" * 12
    certifier = {**LONG_CERTIFIER, "officeAddress": address}

    page = page_of(structural_cert.render_pdf(sample_data(), certifier))

    # 左端まで寄せても収まらない行は、枠の左端から置いて、枠の中で折り返す。
    assert name_x(page) == pytest.approx(FRAME_INNER_X + CERTIFIER_SUB_INDENT, abs=0.5)
    assert all(line.box.x1 <= 531.0 for line in page.lines)
    lines = certifier_lines(page)
    start = next(i for i, text in enumerate(lines) if text.startswith("所在地"))
    assert "".join(lines[start:-1]) == "所在地" + address


def test_render_wraps_long_values_inside_the_cell():
    long_word = "LongUnbreakableAlphanumericString" * 2 + "0123456789"
    long_text = "長い所在地の見本です。" * 4
    data = sample_data(fields={"remarks": long_word, "building_address": long_text})

    page = page_of(structural_cert.render_pdf(data, SAMPLE_CERTIFIER))

    # 表の右の罫線（いちばん右の縦線）を越えて刷られる文字が無い。
    right_edge = 531.0
    assert all(line.box.x1 <= right_edge for line in page.lines)
    # 折り返しても、文字は欠けずに読み戻せる（幅ゼロの空白は捨てる）。
    assert cell_text(page, "備考") == long_word
    assert cell_text(page, "建築物の所在地", "建築物の名称及び用途") == long_text


def test_render_shrinks_long_free_text_to_stay_on_one_page():
    # 備考 100 字・所在地 60 字は、そのままの字の大きさでは 1 枚に収まらない長さ。
    remarks = "備考の見本の文章です。" * 10
    address = "長い所在地の見本です。" * 6
    data = sample_data(fields={"remarks": remarks, "building_address": address})

    page = page_of(structural_cert.render_pdf(data, SAMPLE_CERTIFIER))

    assert cell_text(page, "備考") == remarks
    assert cell_text(page, "建築物の所在地", "建築物の名称及び用途") == address
    # 小さくした欄の文字は、ほかの欄の文字（10pt）より背が低い。
    remark_lines = [line for line in page.lines if line.text.startswith("備考の見本")]
    label = page.line_equal("備考")
    assert all(line.box.height < label.box.height for line in remark_lines)


def test_render_refuses_values_too_long_for_one_page():
    data = sample_data(fields={"remarks": "とても長い備考です。" * 200})

    with pytest.raises(CertificateError) as excinfo:
        structural_cert.render_pdf(data, SAMPLE_CERTIFIER)

    assert excinfo.value.status == 400
    assert "1 枚に収まりません" in str(excinfo.value)


@pytest.mark.parametrize("value", ["PH1F+RF+M2W", "1(PH1F+RF-2026)"])
def test_render_keeps_values_inside_the_narrow_floor_cell(value):
    # 地上の階数のマスは狭い。短い綴りでも収まらなければ折り返し、隣の「地下」へ
    # はみ出さない。
    page = page_of(
        structural_cert.render_pdf(
            sample_data(fields={"floors_above": value}), SAMPLE_CERTIFIER
        )
    )

    above = page.line_equal("地上")
    below = page.line_equal("地下")
    row_top = page.line_equal("階数").box.y1
    row_bottom = page.line_equal("構造").box.y1
    assert above is not None and below is not None
    in_cell = [
        line
        for line in page.lines
        if above.box.x1 < line.box.x0 < below.box.x0
        and row_bottom < line.box.y1 <= row_top
    ]
    assert "".join(line.text for line in in_cell).startswith(
        pdf_tools.normalize_text(value)
    )
    assert all(line.box.x1 <= below.box.x0 for line in in_cell)


@pytest.mark.parametrize(
    "fields, expected",
    [
        ({"structure": "RC(WRC)+S(CFT)"}, "RC(WRC)+S(CFT)"),
        # 値だけなら地上のマスに収まる（単位の「階」は次の行へ送れる）。
        ({"floors_above": "PH1F+RF+M2"}, "PH1F+RF+M2"),
    ],
)
def test_render_leaves_values_that_fit_their_cell_untouched(fields, expected):
    pdf = structural_cert.render_pdf(sample_data(fields=fields), SAMPLE_CERTIFIER)
    raw = "".join(page.extract_text() for page in PdfReader(io.BytesIO(pdf)).pages)

    assert expected in raw


def test_render_breaks_only_inside_latin_runs_of_an_overflowing_value():
    pdf = structural_cert.render_pdf(
        sample_data(fields={"floors_above": "３階（一部ＰＨ）ABCDEFGHIJ"}),
        SAMPLE_CERTIFIER,
    )
    raw = "".join(page.extract_text() for page in PdfReader(io.BytesIO(pdf)).pages)

    # 和文の部分には何も挟まない（禁則が効く）。欧文の綴りの中だけ折り返せる。
    assert "３階（一部ＰＨ）" in raw
    assert "A\u200bB" in raw


def test_render_keeps_ordinary_numbers_copyable():
    # 電話番号や認定番号のような長さの綴りには、幅ゼロの空白を挟まない
    # （PDF から写した文字が元の値と一致するように）。
    number = "TPRG-2026-000123-ABCDEFG"  # 24 文字
    pdf = structural_cert.render_pdf(
        sample_data(fields={"program_cert_number": number}),
        {**SAMPLE_CERTIFIER, "phone": "042-000-0000"},
    )
    raw = "".join(
        page.extract_text() for page in PdfReader(io.BytesIO(pdf)).pages
    )

    assert number in raw
    assert "042-000-0000" in raw
    assert "\u200b" not in raw


def test_render_does_not_interpret_values_as_typst_markup():
    # 値は文字列のまま差し込む（Typst のマークアップ・コードとして評価しない）。
    hostile = '#panic("x") *太字* $x$ [括弧] #read("/main.py")'
    data = sample_data(fields={"remarks": hostile})

    page = page_of(structural_cert.render_pdf(data, SAMPLE_CERTIFIER))

    assert cell_text(page, "備考") == pdf_tools.normalize_text(hostile)


def test_render_reports_no_typst_warnings():
    data = sample_data(fields={"other_calc_type": "限界耐力計算"}, choices={"calc_type": "6"})
    payload = json.dumps(
        {"fields": data["fields"], "choices": data["choices"], "certifier": SAMPLE_CERTIFIER},
        ensure_ascii=False,
    )

    _, warnings = typst.compile_with_warnings(
        structural_cert._TEMPLATE_PATH,
        root=structural_cert._APP_DIR,
        font_paths=[structural_cert._FONTS_DIR],
        ignore_system_fonts=True,
        sys_inputs={"data": payload},
    )

    assert warnings == []


def test_build_pdf_embeds_the_form_data():
    data = sample_data()

    pdf = structural_cert.build_pdf(data, SAMPLE_CERTIFIER)

    stored = pdf_tools.read_metadata_value(pdf, structural_cert.load_mapping()["metadata_key"])
    assert json.loads(stored) == data
    # 文書情報は ASCII に収める（PDF の文字コードの差異を避ける）。
    assert stored.isascii()


# --- 解析（編集機能） -------------------------------------------------------

def test_parse_restores_everything_from_metadata():
    data = sample_data()
    pdf = structural_cert.build_pdf(data, SAMPLE_CERTIFIER)

    parsed = structural_cert.parse_pdf(pdf)

    assert parsed["source"] == "metadata"
    assert parsed["warnings"] == []
    assert parsed["fields"] == data["fields"]
    assert parsed["choices"] == data["choices"]


def legacy_pdf(data=None) -> bytes:
    """以前の Google ドキュメントの雛形から作った証明書（文書情報なし）。"""
    data = data or sample_data()
    return make_certificate_pdf(data["fields"], data["choices"])


def test_parse_falls_back_to_the_document_body():
    data = sample_data()

    parsed = structural_cert.parse_pdf(legacy_pdf(data))

    assert parsed["source"] == "content"
    fields = parsed["fields"]
    assert fields["era_year"] == "令和7"
    assert fields["month"] == "8"
    assert fields["day"] == "10"
    assert fields["client_name"] == "株式会社サンプル"
    assert fields["building_address"] == "東京都千代田区見本町一丁目2番3号"
    assert fields["building_area"] == "62.10"
    assert fields["total_floor_area"] == "115.52"
    assert fields["max_height"] == "8.750"
    assert fields["eaves_height"] == "6.320"
    assert fields["floors_above"] == "2"
    assert fields["floors_below"] == "0"
    assert fields["structure"] == "木"
    assert fields["structure_part"] == "鉄筋コンクリート"
    assert fields["program_name"] == "サンプル構造計算"
    assert fields["program_cert_number"] == "TPRG-1234"
    assert fields["remarks"] == "特記事項なし"
    # ○ はベクター図形なので、位置から選択を復元できる。
    assert parsed["choices"] == data["choices"]


def test_parse_from_body_warns_about_estimation_and_unsplittable_fields():
    warnings = structural_cert.parse_pdf(legacy_pdf())["warnings"]

    assert "推定" in warnings[0]
    # 名称と用途は雛形上で同じ行に並ぶため分離できない旨を伝える。
    assert any("建築物の用途" in w for w in warnings[1:])


def test_parse_from_body_keeps_name_and_use_together():
    fields = structural_cert.parse_pdf(legacy_pdf())["fields"]

    assert fields["building_name"] == "サンプル邸一戸建ての住宅"
    assert fields["building_use"] == ""


def test_parse_from_body_warns_when_a_group_has_two_marks():
    # 同じグループの 2 つの番号に ○ がある（手で書き足したなど）PDF。
    lines = certificate_lines(sample_data()["fields"])
    drawing = mark_ops(lines, {"building_category": "2"}) + mark_ops(
        lines, {"building_category": "3"}
    )

    parsed = structural_cert.parse_pdf(make_pdf(lines, drawing=drawing))


    assert parsed["choices"]["building_category"] == ""
    assert any("複数の選択肢" in w for w in parsed["warnings"])


def test_parse_of_an_unmarked_certificate_leaves_choices_empty():
    parsed = structural_cert.parse_pdf(make_certificate_pdf())

    assert parsed["source"] == "content"
    assert parsed["choices"] == {
        "building_category": "",
        "calc_type": "",
        "calc_method": "",
        "program_certified": "",
    }


def test_parse_rejects_non_pdf_input():
    with pytest.raises(CertificateError):
        structural_cert.parse_pdf(b"")
    with pytest.raises(CertificateError):
        structural_cert.parse_pdf(b"%ZIP not a pdf")


def test_parse_ignores_broken_metadata_and_reads_the_body():
    pdf = pdf_tools.with_metadata(
        make_certificate_pdf(),
        {structural_cert.load_mapping()["metadata_key"]: "壊れた JSON"},
    )

    parsed = structural_cert.parse_pdf(pdf)

    assert parsed["source"] == "content"
    assert parsed["fields"]["client_name"] == "株式会社サンプル"
