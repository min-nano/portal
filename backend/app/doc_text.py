"""Google ドキュメントを、段落ごとに 1 行のテキストにする。

Drive の text/plain への書き出しは、空の段落を 2 行の空行にしてしまう（空の段落
1 つで改行が 3 つ並ぶ）。雛形の空行がそのままメールの空行になるツールでは、
空行が倍になる。そこで HTML で書き出し、段落（<p>・見出し・箇条書きの項目）を
1 行ずつ、段落の中の改行（<br>。Shift+Enter）も 1 行として取り出す。
"""

from html.parser import HTMLParser

# 1 つで 1 行になる要素。
_BLOCKS = {"p", "h1", "h2", "h3", "h4", "h5", "h6", "li"}
# 中の文字を読まない要素。
_SKIP = {"head", "style", "script", "title"}


class _Lines(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.lines: list[str] = []
        self.current: list[str] = []
        self.skipping = 0

    def _end_line(self):
        self.lines.append("".join(self.current))
        self.current = []

    def handle_starttag(self, tag, attrs):
        if tag in _SKIP:
            self.skipping += 1
        elif tag == "br" and not self.skipping:
            self._end_line()

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if tag in _SKIP:
            self.skipping = max(0, self.skipping - 1)
        elif tag in _BLOCKS and not self.skipping:
            self._end_line()

    def handle_data(self, data):
        if not self.skipping:
            # HTML の中の改行は表示されない（段落の区切りは要素で決まる）。
            self.current.append(data.replace("\r", "").replace("\n", ""))


def text_from_doc_html(html: str) -> str:
    """Google ドキュメントの HTML 書き出しから、段落ごとに 1 行のテキストを作る。"""
    parser = _Lines()
    parser.feed(html)
    parser.close()
    if parser.current:
        parser._end_line()
    # Google ドキュメントは、続く空白を &nbsp; で書き出す。
    return "\n".join(parser.lines).replace("\xa0", " ")
