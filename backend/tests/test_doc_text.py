"""Google ドキュメントの HTML 書き出しを、段落ごとに 1 行のテキストにする。"""

from app.doc_text import text_from_doc_html


def test_each_paragraph_is_one_line_and_empty_paragraphs_one_blank_line():
    html = (
        "<html><head><title>t</title><style>.c0{color:red}</style>"
        "<script>var x = '<p>';</script></head><body>"
        '<p class="c1"><span class="c0">件名：ご案内</span></p>'
        '<p class="c1"><span class="c0"></span></p>'
        '<p class="c1"><span>{{宛名}}</span><span> 様</span></p>'
        '<p><span></span></p><p><span></span></p>'
        "<p>最後</p>"
        "</body></html>"
    )
    assert text_from_doc_html(html) == "件名：ご案内\n\n{{宛名}} 様\n\n\n最後"


def test_soft_breaks_headings_lists_and_entities():
    html = (
        "<body><h1>見出し</h1>"
        "<p>1 行目<br>2 行目<br/>3&nbsp;&nbsp;行目 &amp; &lt;x&gt;</p>"
        "<ul><li>項目 A</li><li>項目 B</li></ul>"
        "<table><tr><td><p>セル</p></td></tr></table>"
        "<p>途中の\nHTML の改行\r\nは無視</p>"
        "末尾の文字</body>"
    )
    assert text_from_doc_html(html) == (
        "見出し\n1 行目\n2 行目\n3  行目 & <x>\n項目 A\n項目 B\nセル\n途中のHTML の改行は無視\n末尾の文字"
    )


def test_unbalanced_skip_end_tag_is_ignored():
    assert text_from_doc_html("</style><p>本文</p>") == "本文"
