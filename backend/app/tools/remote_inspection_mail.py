"""リモート会議 案内メール作成ツールの API（/api/tools/remote-inspection-mail/**）。

このツールの仕事のほとんどは画面（ブラウザ）の中で行う。

  - 委託元のシステムの画面（保存したページ）を読む … 画面。ファイルはサーバーへ送らない
  - Teams 会議の予定を作る                        … サーバーが Microsoft Graph をアプリの権限で
  - メールの作成画面を開く                        … 画面（mailto: のリンク）

サーバーが持つのは、全員共通の 3 つの設定と、それを読む口と、会議を作って読み直す口と、
入力内容を残した会議（本人の予定表の予定）を一覧する口。

  - 案内文の雛形: Drive の Google ドキュメント（「フォルダ + ファイル名」で覚える）。
    文面は社外秘なので、公開リポジトリには置かない。読むのはいつも実行ユーザー
    本人の代理（drive.readonly）で、本人が読めなければ失敗する
  - 読み取りの設定: 委託元の画面のどこに何があるか（見出しの文言・CSS セレクタ）を
    書いた Google ドキュメント。委託元のシステムの画面の作りを公開リポジトリに
    載せないため、雛形と同じく Drive に置き、同じ口で読む。読み取るのは画面
  - Microsoft（Entra ID）のアプリの登録: クライアント ID とテナント。どちらも
    秘密ではない。クライアント シークレットは使わず、Cloud Run のサービス
    アカウントの Google の ID トークンで Microsoft のトークンを得る
    （microsoft_graph.py）。会議は、サインインした社員本人のメールボックスに作る
"""

import re
from datetime import datetime

from fastapi import Depends, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from .. import doc_text, google_drive, microsoft_graph, portal_sdk
from ..clerk_auth import User
from ..portal_sdk import Template, Tool, ToolError, require_internal_user, require_user

TOOL_ID = "remote-inspection-mail"

router = portal_sdk.tool_router(TOOL_ID)

TEMPLATE = Template(
    tool_id=TOOL_ID,
    mime_type=google_drive.GOOGLE_DOC_MIME,
    wrong_type_message=(
        "雛形には Google ドキュメントを選択してください"
        "（Word やテキストファイルは、Google ドキュメントに変換してから選んでください）。"
    ),
    unconfigured_message=(
        "案内文の雛形が未設定です。画面の「設定」から、"
        "Google Drive 上の雛形（Google ドキュメント）を選択してください。"
    ),
)

READER = Template(
    tool_id=TOOL_ID,
    key="reader",
    noun="読み取りの設定",
    mime_type=google_drive.GOOGLE_DOC_MIME,
    wrong_type_message=(
        "読み取りの設定には Google ドキュメントを選択してください"
        "（テキストファイルは、Google ドキュメントに変換してから選んでください）。"
    ),
    unconfigured_message=(
        "読み取りの設定が未設定です。画面右上の「読み取り」の「設定」から、"
        "Google Drive 上の設定（Google ドキュメント）を選択してください。"
    ),
)

# テキストは HTML の書き出しから作る（doc_text.py。text/plain は空行を倍にするため）。
HTML_MIME = "text/html"

# アプリケーション（クライアント）ID とディレクトリ（テナント）ID は GUID。
_GUID = re.compile(r"^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$")
# テナントはドメイン名（example.onmicrosoft.com）でも指定できる。
_DOMAIN = re.compile(r"^(?=.{1,253}$)(?:[a-zA-Z0-9-]{1,63}\.)+[a-zA-Z]{2,63}$")


def _microsoft(settings: dict) -> dict:
    return {
        "clientId": settings.get("microsoft_client_id", ""),
        "tenant": settings.get("microsoft_tenant", ""),
    }


@router.get("/template")
async def get_template_status(user: User = Depends(require_user)):
    """雛形の設定の状態。"""
    return TEMPLATE.status()


@router.put("/template")
async def save_template_selection(request: Request, user: User = Depends(require_user)):
    """ファイル選択ダイアログで選ばれた雛形（Google ドキュメント）を設定する。"""
    file_id = (await portal_sdk.json_body(request)).get("fileId")
    return TEMPLATE.save(portal_sdk.delegated_session(user), file_id)


@router.get("/template/preview")
async def preview_template(user: User = Depends(require_user)):
    """雛形の中身（PDF）。画面で雛形のファイル名を押したときのポップアップ。"""
    return TEMPLATE.preview(portal_sdk.delegated_session(user))


def _as_text(template: Template, user: User, context: str) -> JSONResponse:
    """Drive の Google ドキュメントを、段落ごとに 1 行のテキストとして返す（中身を
    使うのは画面）。差し替えればすぐ変わるので、キャッシュさせない。
    """
    session = portal_sdk.delegated_session(user)
    latest = template.latest(session)
    content = google_drive.export_file(session, latest["id"], HTML_MIME, context=context)
    return JSONResponse(
        {
            "fileName": latest.get("name", ""),
            "text": doc_text.text_from_doc_html(content.decode("utf-8", errors="replace")),
        },
        headers={"Cache-Control": "no-store"},
    )


@router.get("/template/text")
async def template_text(user: User = Depends(require_user)):
    """雛形を、差し込む前のテキストとして返す（差し込みは画面が行う）。"""
    return _as_text(TEMPLATE, user, "雛形のテキストへの書き出し")


@router.get("/reader")
async def get_reader_status(user: User = Depends(require_user)):
    """読み取りの設定の状態。"""
    return READER.status()


@router.put("/reader")
async def save_reader_selection(request: Request, user: User = Depends(require_user)):
    """ファイル選択ダイアログで選ばれた読み取りの設定（Google ドキュメント）を設定する。"""
    file_id = (await portal_sdk.json_body(request)).get("fileId")
    return READER.save(portal_sdk.delegated_session(user), file_id)


@router.get("/reader/preview")
async def preview_reader(user: User = Depends(require_user)):
    """読み取りの設定の中身（PDF）。"""
    return READER.preview(portal_sdk.delegated_session(user))


@router.get("/reader/text")
async def reader_text(user: User = Depends(require_user)):
    """読み取りの設定を、テキストとして返す（読み取りは画面が行う）。"""
    return _as_text(READER, user, "読み取りの設定のテキストへの書き出し")


@router.get("/microsoft")
async def get_microsoft_settings(user: User = Depends(require_user)):
    """Microsoft（Entra ID）のアプリの登録（クライアント ID とテナント）。"""
    return _microsoft(portal_sdk.get_settings(TOOL_ID))


@router.put("/microsoft")
async def save_microsoft_settings(request: Request, user: User = Depends(require_user)):
    """Microsoft のアプリの登録を設定する。両方を空にすると、設定を外す。"""
    body = await portal_sdk.json_body(request)
    client_id = str(body.get("clientId") or "").strip()
    tenant = str(body.get("tenant") or "").strip()
    if client_id and not _GUID.match(client_id):
        raise ToolError(
            "アプリケーション（クライアント）ID の形が違います"
            "（Entra ID の「アプリの登録」の概要にある、xxxxxxxx-xxxx-… の形の値）。"
        )
    if tenant and not (_GUID.match(tenant) or _DOMAIN.match(tenant)):
        raise ToolError(
            "テナントには、ディレクトリ（テナント）ID か、組織のドメイン名を入れてください。"
        )
    if tenant and not client_id:
        raise ToolError("アプリケーション（クライアント）ID を入れてください。")
    # アプリとしてトークンを得るには、テナントを 1 つに決める必要がある。
    if client_id and not tenant:
        raise ToolError("ディレクトリ（テナント）ID を入れてください。")

    settings = portal_sdk.get_settings(TOOL_ID)
    settings = {
        **settings,
        "microsoft_client_id": client_id,
        "microsoft_tenant": tenant,
    }
    portal_sdk.set_settings(TOOL_ID, settings)
    return _microsoft(settings)


@router.get("/microsoft/federation")
def get_federation(user: User = Depends(require_internal_user)):
    """Entra ID のフェデレーション資格情報に入れる値（設定の画面に出す）。"""
    return {
        "issuer": microsoft_graph.GOOGLE_ISSUER,
        "subject": microsoft_graph.service_account_subject(),
        "audience": microsoft_graph.TOKEN_EXCHANGE_AUDIENCE,
    }


# 予定の開始・終了（時間帯なしの日時。時間帯は Tokyo Standard Time）。
_DATETIME = "%Y-%m-%dT%H:%M:%S"
_MAX_SUBJECT = 255
_MAX_BODY = 10000
_MAX_EVENT_ID = 512
# 予定に残す画面の入力内容（JSON の文字）の上限。Outlook の予定の拡張プロパティに入れる。
_MAX_SAVED = 10000


def _event_time(value, name: str) -> datetime:
    try:
        return datetime.strptime(str(value or ""), _DATETIME)
    except ValueError:
        raise ToolError(f"{name}の日時の形が違います。") from None


def _microsoft_settings() -> dict:
    settings = _microsoft(portal_sdk.get_settings(TOOL_ID))
    if not (settings["clientId"] and settings["tenant"]):
        raise ToolError(
            "Microsoft の設定がまだありません（画面の「Microsoft の設定」）。", 409
        )
    return settings


@router.post("/meeting")
async def create_meeting(request: Request, user: User = Depends(require_internal_user)):
    """サインインした社員の予定表に、Teams 会議付きの予定を作る。

    同期の通信（Graph）を待つので、ほかの要求を止めないようスレッドで動かす。
    """
    body = await portal_sdk.json_body(request)
    subject = str(body.get("subject") or "").strip()[:_MAX_SUBJECT]
    text = str(body.get("body") or "")[:_MAX_BODY]
    start = _event_time(body.get("start"), "開始")
    end = _event_time(body.get("end"), "終了")
    if not subject:
        raise ToolError("予定の件名がありません。")
    if end <= start:
        raise ToolError("終了は開始より後にしてください。")
    transaction_id = str(body.get("transactionId") or "")[:64]
    saved = body.get("saved")
    if saved is None:
        saved = ""
    if not isinstance(saved, str):
        raise ToolError("残す入力内容の形が違います。")
    if len(saved) > _MAX_SAVED:
        raise ToolError("残す入力内容が大きすぎます。")
    settings = _microsoft_settings()

    def run():
        token = microsoft_graph.app_token(settings["clientId"], settings["tenant"])
        return microsoft_graph.create_teams_meeting(
            token,
            user.email,
            subject=subject,
            body=text,
            start=start.strftime(_DATETIME),
            end=end.strftime(_DATETIME),
            transaction_id=transaction_id,
            saved=saved,
        )

    return await run_in_threadpool(run)


@router.get("/meeting")
async def read_meeting(
    event_id: str = Query("", alias="eventId"), user: User = Depends(require_internal_user)
):
    """作った予定を読み直し、会議のリンク・会議 ID・パスコードを返す。

    Teams は会議 ID とパスコードを、予定を作ってから 1〜2 分後に本文へ書き込むので、
    画面がしばらく繰り返し呼ぶ。読むのはいつもサインインした本人の予定表なので、
    ほかの人の予定は読めない。
    """
    if not event_id:
        raise ToolError("予定の ID がありません。")
    if len(event_id) > _MAX_EVENT_ID:
        raise ToolError("予定の ID が長すぎます。")
    settings = _microsoft_settings()

    def run():
        token = microsoft_graph.app_token(settings["clientId"], settings["tenant"])
        return microsoft_graph.read_teams_meeting(token, user.email, event_id)

    return await run_in_threadpool(run)


@router.get("/meetings")
async def list_meetings(user: User = Depends(require_internal_user)):
    """このツールで作り、入力内容を残した、これからの会議（本人の予定表のもの）。

    前日に画面を開き直し、物件の情報と会議の情報を戻してメールを作るため。
    """
    settings = _microsoft_settings()

    def run():
        token = microsoft_graph.app_token(settings["clientId"], settings["tenant"])
        meetings, more = microsoft_graph.list_saved_meetings(token, user.email)
        return {"meetings": meetings, "more": more}

    return await run_in_threadpool(run)


TOOL = Tool(
    id=TOOL_ID,
    name="リモート会議 案内メール作成ツール",
    router=router,
)
