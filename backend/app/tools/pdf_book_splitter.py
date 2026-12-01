"""PDF 分割ツールの API（/api/tools/pdf-book-splitter/**）。

分ける位置の提案も、分けた PDF の書き出しも、すべて画面（ブラウザ）の中で行う
（PDF 結合ツールと同じく、重い計算をサーバーで行うと Cloud Run の費用が掛かるため）。
分けた PDF はダウンロードするだけで、Drive へは保存しない。

ここが受け持つのは、Drive の PDF を読む **準備** だけで、PDF 結合ツールの /files と
同じ（PDF か確かめ、名前・大きさと、画面が Drive から直接読むための読み取り専用の
代理トークンを返す。pdf_book_merger.file_info）。

  GET  /files/{id}   PDF か確かめ、名前・大きさと、読むためのトークンを返す
"""

from fastapi import Depends

from .. import portal_sdk
from ..clerk_auth import User
from ..portal_sdk import Tool, require_user
# 関数を名指しで取り込む（tools/__init__.py は pdf_book_merger の名前を、そのツールの TOOL に付け替えるので）。
from .pdf_book_merger import file_info as merger_file_info

TOOL_ID = "pdf-book-splitter"

router = portal_sdk.tool_router(TOOL_ID)


@router.get("/files/{file_id}")
def file_info(file_id: str, user: User = Depends(require_user)):
    """Drive の PDF を確かめ、名前と大きさ、読むためのトークンを返す（PDF 結合ツールと同じ）。"""
    return merger_file_info(file_id, user)


TOOL = Tool(
    id=TOOL_ID,
    name="PDF 分割ツール",
    router=router,
    # 手元のファイルを分けてダウンロードするだけなら Drive は要らないので、外部
    # ユーザーにも使わせる。Drive から読む入口（/files）は代理アクセスが断る。
    external_users=True,
)
