"""PDF の読み取り（文字の座標と、○・レ点の図形）と、文書情報の読み書き。

構造計算安全証明書の作成ツールが、PDF を読み戻してフォームへ戻すのに使う
（structural_cert.parse_pdf）。このツールが作った PDF なら文書情報に埋めた
フォーム入力から完全に復元でき、それ以外の PDF（以前の Google ドキュメントの
雛形から作ったものなど）は、本文の文字の位置と、選択肢に付いた印（○・レ点。
どちらもベクターの図形）の位置から推定する。

  * 文字の座標を得る … pdfminer.six。行単位で「空白を除いた正規化済み
    テキスト」と、その 1 文字ずつの矩形を持つ TextLine を組み立てる。
  * 図形を拾う ………… 罫線（直線・矩形）を除いた曲線の外接矩形を集める。
  * 文書情報 …………… pypdf。独自のキーに JSON を入れて読み書きする。

Google ドキュメントの PDF 書き出しでは、一部の漢字が康熙部首
（U+2Fxx。例: ⽉ ⾯ ⾼）として埋め込まれることがある。そのため文字は
1 文字ずつ NFKC 正規化して比較する。1 文字が 2 文字以上に分解される
場合（㎡ → m2 など）は元の文字を残し、正規化後も「1 文字 = 1 矩形」の
対応が崩れないようにしている。
"""

import io
import unicodedata
from dataclasses import dataclass, field

from pdfminer.high_level import extract_pages
from pdfminer.layout import LTChar, LTCurve, LTLine, LTRect, LTTextLine
from pypdf import PdfReader, PdfWriter

# 幅ゼロの空白（U+200B）。Typst で組んだ証明書は、長い欧文の綴りを折り返せるよう
# 文字の間にこれを挟んでいて、PDF の文字にも残る。Python の isspace() は空白と
# みなさないので、ここで空白と同じく捨てる。
_ZERO_WIDTH_SPACE = "\u200b"


def _is_blank(char: str) -> bool:
    return char.isspace() or char == _ZERO_WIDTH_SPACE


def normalize_char(char: str) -> str:
    """1 文字を、長さを変えずに NFKC 正規化する。

    全角英数字・全角括弧・康熙部首を通常の文字へ寄せる。分解結果が
    1 文字にならない文字（㎡ など）は元のまま返す。
    """
    normalized = unicodedata.normalize("NFKC", char)
    return normalized if len(normalized) == 1 else char


def normalize_text(text: str) -> str:
    """比較用にテキストを正規化する（空白・幅ゼロの空白を除去し、1 文字ずつ NFKC）。

    PDF から取り出した行テキストと、マッピングに書かれたアンカー文字列の
    双方に同じ処理を掛けることで、雛形の見た目どおりの文字列をマッピングに
    書けるようにする。
    """
    return "".join(normalize_char(c) for c in text if not _is_blank(c))


@dataclass(frozen=True)
class Box:
    """PDF 座標系（左下原点）の矩形。"""

    x0: float
    y0: float
    x1: float
    y1: float

    @property
    def width(self) -> float:
        return self.x1 - self.x0

    @property
    def height(self) -> float:
        return self.y1 - self.y0

    def union(self, other: "Box") -> "Box":
        return Box(
            min(self.x0, other.x0),
            min(self.y0, other.y0),
            max(self.x1, other.x1),
            max(self.y1, other.y1),
        )

    def contains(self, other: "Box", tolerance: float = 0.0) -> bool:
        return (
            self.x0 - tolerance <= other.x0
            and self.y0 - tolerance <= other.y0
            and self.x1 + tolerance >= other.x1
            and self.y1 + tolerance >= other.y1
        )

    def vertical_overlap(self, other: "Box") -> float:
        return max(0.0, min(self.y1, other.y1) - max(self.y0, other.y0))


@dataclass
class TextLine:
    """PDF 上の 1 行。text と char_boxes は同じ長さで添字が対応する。"""

    text: str
    char_boxes: list[Box]
    box: Box
    # 同じセル（pdfminer の text container）に属する行をまとめるための識別子。
    container: int

    def box_for(self, start: int, length: int) -> Box:
        boxes = self.char_boxes[start : start + length]
        result = boxes[0]
        for b in boxes[1:]:
            result = result.union(b)
        return result


@dataclass
class PageLayout:
    """1 ページぶんのテキスト行と、テキスト以外の曲線。"""

    index: int
    box: Box
    lines: list[TextLine] = field(default_factory=list)
    # 罫線（直線・矩形）を除いた曲線の外接矩形。○ とレ点の検出に使う。
    curves: list[Box] = field(default_factory=list)

    def find(self, needle: str) -> list[tuple[TextLine, int]]:
        """正規化済みの needle を含む (行, 行内の開始位置) をすべて返す。"""
        hits = []
        for line in self.lines:
            start = line.text.find(needle)
            while start != -1:
                hits.append((line, start))
                start = line.text.find(needle, start + 1)
        return hits

    def line_equal(self, text: str) -> TextLine | None:
        """正規化済みテキストが完全一致する最初の行を返す。"""
        for line in self.lines:
            if line.text == text:
                return line
        return None

    def lines_in_container(self, container: int) -> list[TextLine]:
        """同じセル内の行を上から順に返す。"""
        return sorted(
            (ln for ln in self.lines if ln.container == container),
            key=lambda ln: -ln.box.y1,
        )


def _walk_text_lines(obj, container: int, sink: list):
    """レイアウトツリーを辿って LTTextLine を集める。"""
    if isinstance(obj, LTTextLine):
        sink.append((container, obj))
        return
    if hasattr(obj, "__iter__"):
        for child in obj:
            _walk_text_lines(child, container, sink)


def _walk_curves(obj, sink: list):
    """罫線以外の曲線（○ とレ点）を集める。"""
    if isinstance(obj, (LTLine, LTRect)):
        return
    if isinstance(obj, LTCurve):
        sink.append(Box(*obj.bbox))
        return
    if hasattr(obj, "__iter__"):
        for child in obj:
            _walk_curves(child, sink)


def _build_line(container: int, lt_line) -> TextLine | None:
    text_parts: list[str] = []
    boxes: list[Box] = []
    for char in lt_line:
        if not isinstance(char, LTChar):
            continue
        raw = char.get_text()
        box = Box(*char.bbox)
        for c in raw:
            if _is_blank(c):
                continue
            text_parts.append(normalize_char(c))
            boxes.append(box)
    if not text_parts:
        return None
    line_box = boxes[0]
    for b in boxes[1:]:
        line_box = line_box.union(b)
    return TextLine("".join(text_parts), boxes, line_box, container)


def read_layout(pdf_bytes: bytes) -> list[PageLayout]:
    """PDF を読み、ページごとのテキスト行と曲線を返す。"""
    pages: list[PageLayout] = []
    for index, lt_page in enumerate(extract_pages(io.BytesIO(pdf_bytes))):
        page = PageLayout(index=index, box=Box(*lt_page.bbox))
        collected: list = []
        for container, obj in enumerate(lt_page):
            _walk_text_lines(obj, container, collected)
            _walk_curves(obj, page.curves)
        for container, lt_line in collected:
            line = _build_line(container, lt_line)
            if line is not None:
                page.lines.append(line)
        pages.append(page)
    return pages


def page_count(pdf_bytes: bytes) -> int:
    """PDF の頁数。"""
    return len(PdfReader(io.BytesIO(pdf_bytes)).pages)


def with_metadata(pdf_bytes: bytes, metadata: dict[str, str]) -> bytes:
    """文書情報に独自のキーを足して書き出す（元の文書情報は残す）。"""
    writer = PdfWriter(clone_from=io.BytesIO(pdf_bytes))
    writer.add_metadata(metadata)
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


def read_metadata_value(pdf_bytes: bytes, key: str) -> str | None:
    """文書情報から独自キーの値を読む。無ければ None。"""
    try:
        info = PdfReader(io.BytesIO(pdf_bytes)).metadata
    except Exception:
        return None
    if not info:
        return None
    value = info.get(key)
    return str(value) if value is not None else None
