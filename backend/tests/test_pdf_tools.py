"""PDF ユーティリティ（文字座標・図形の抽出と文書情報）のテスト。"""

import io

import pytest
from pypdf import PdfWriter

from app import pdf_tools
from app.pdf_tools import Box
from tests.pdf_util import CHAR_WIDTH, check_ops, circle_ops, make_pdf


# --- 正規化 -----------------------------------------------------------------

@pytest.mark.parametrize(
    "raw, expected",
    [
        # Google ドキュメントの PDF 書き出しは一部の漢字を康熙部首で埋め込む。
        ("⽉", "月"),
        ("⾯", "面"),
        ("１", "1"),
        ("（", "("),
        ("A", "A"),
        # 1 文字に収まらない分解は行わない（座標との対応が崩れるため）。
        ("㎡", "㎡"),
    ],
)
def test_normalize_char_is_length_preserving(raw, expected):
    assert pdf_tools.normalize_char(raw) == expected


def test_normalize_text_drops_whitespace():
    assert pdf_tools.normalize_text(" １ 建 築　基準法 ") == "1建築基準法"


# --- 文字座標の抽出 ---------------------------------------------------------

def test_read_layout_returns_text_and_char_boxes():
    pdf = make_pdf([("建築物の区分", 100.0, 700.0), ("１最高の高さ", 250.0, 680.0)])

    pages = pdf_tools.read_layout(pdf)

    assert len(pages) == 1
    page = pages[0]
    assert page.box.x1 == pytest.approx(595.0)
    texts = sorted(line.text for line in page.lines)
    # 全角数字は正規化され、マッピングに書いた文字列と比較できる形になる。
    assert texts == ["1最高の高さ", "建築物の区分"]

    line = page.line_equal("建築物の区分")
    assert len(line.char_boxes) == len("建築物の区分")
    assert line.box.x0 == pytest.approx(100.0, abs=0.1)
    assert line.box_for(0, 1).width == pytest.approx(CHAR_WIDTH, abs=0.1)
    # 3 文字ぶんの外接矩形は 1 文字の 3 倍の幅になる。
    assert line.box_for(0, 3).width == pytest.approx(CHAR_WIDTH * 3, abs=0.1)


def test_find_returns_every_occurrence():
    pdf = make_pdf([("認定□有□無", 100.0, 700.0), ("認定番号", 100.0, 680.0)])

    page = pdf_tools.read_layout(pdf)[0]

    assert len(page.find("認定")) == 2
    assert len(page.find("□有")) == 1
    assert page.find("存在しない") == []


def test_lines_in_container_is_ordered_top_down():
    # 同じセル内で折り返した 2 行（行間が狭いと 1 つの container にまとまる）。
    pdf = make_pdf([("上の行", 250.0, 700.0), ("下の行", 250.0, 692.0)])

    page = pdf_tools.read_layout(pdf)[0]
    container = page.line_equal("上の行").container

    assert [ln.text for ln in page.lines_in_container(container)] == ["上の行", "下の行"]


# --- 図形（○ / レ点）の抽出 ---------------------------------------------------

def test_read_layout_collects_curves_but_not_rules():
    char = Box(250.0, 698.0, 255.0, 708.0)
    drawing = (
        circle_ops(Box(248.0, 695.0, 258.0, 705.0))
        + check_ops(char)
        # 表の罫線（直線・矩形）は印ではないので拾わない。
        + "q 0 0 0 RG 100 600 m 500 600 l S Q\n"
        + "q 0 0 0 RG 100 500 400 50 re S Q\n"
    )
    pdf = make_pdf([("１法第20条", 250.0, 700.0)], drawing=drawing)

    page = pdf_tools.read_layout(pdf)[0]

    assert len(page.curves) == 2
    circle, check = sorted(page.curves, key=lambda c: c.width, reverse=True)
    assert circle.x0 == pytest.approx(248.0, abs=0.5)
    assert circle.y1 == pytest.approx(705.0, abs=0.5)
    assert char.contains(check, tolerance=0.5)


def test_zero_width_spaces_are_dropped_like_spaces():
    # Typst で組んだ証明書は、長い欧文の綴りに幅ゼロの空白（U+200B）を挟む。
    pdf = make_pdf([("AB\u200bCD", 100.0, 700.0)])

    page = pdf_tools.read_layout(pdf)[0]

    assert page.line_equal("ABCD") is not None
    assert len(page.line_equal("ABCD").char_boxes) == 4
    assert pdf_tools.normalize_text("A\u200bB C") == "ABC"


# --- 文書情報 ---------------------------------------------------------------

def test_metadata_round_trip():
    pdf = make_pdf([("本文", 100.0, 700.0)])

    written = pdf_tools.with_metadata(pdf, {"/Portal": '{"a": 1}'})

    assert pdf_tools.read_metadata_value(written, "/Portal") == '{"a": 1}'
    assert pdf_tools.read_metadata_value(written, "/Missing") is None
    # 本文はそのまま残る。
    assert pdf_tools.read_layout(written)[0].line_equal("本文") is not None


def test_read_metadata_value_on_broken_pdf_returns_none():
    assert pdf_tools.read_metadata_value(b"not a pdf", "/Portal") is None


# --- 矩形の補助 -------------------------------------------------------------

def test_box_helpers():
    inner = Box(10.0, 10.0, 20.0, 20.0)
    outer = Box(5.0, 5.0, 25.0, 25.0)

    assert outer.contains(inner)
    assert not inner.contains(outer)
    assert inner.contains(Box(9.5, 9.5, 20.5, 20.5), tolerance=1.0)
    assert inner.union(outer) == outer
    assert inner.vertical_overlap(Box(0.0, 15.0, 1.0, 30.0)) == pytest.approx(5.0)
    assert inner.vertical_overlap(Box(0.0, 30.0, 1.0, 40.0)) == 0.0


def test_page_count_counts_the_pages():
    writer = PdfWriter()
    writer.add_blank_page(width=100, height=100)
    writer.add_blank_page(width=100, height=100)
    output = io.BytesIO()
    writer.write(output)

    assert pdf_tools.page_count(output.getvalue()) == 2
