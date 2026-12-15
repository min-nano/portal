"""構造計算安全証明書 作成ツールの API（/api/tools/structural-cert-formatter/**）。

証明書は、リポジトリにある Typst の雛形（app/templates/structural-cert/
certificate.typ）でサーバーが組版し、実行ユーザー本人の代理権限で Drive へ
保存する（structural_cert.build_pdf）。

証明者（証明書の右上に刷る建築士と建築士事務所）は、個人名や電話番号が
入るので雛形には書かず、ツールの共有設定（Firestore）に持つ。画面では
タイトル横の「証明者」の「設定」から全員共通で入力する。

保存先の確かめ方（上書き先が PDF か・保存先がフォルダか。
portal_sdk.resolve_pdf_destination / save_pdf）は、他のツールと同じものなので
土台にある。
"""

from fastapi import Depends, Request, Response
from fastapi.concurrency import run_in_threadpool

from .. import google_drive, portal_sdk, structural_cert
from ..clerk_auth import User
from ..portal_sdk import Tool, require_internal_user, require_user
from ..structural_cert import CertificateError

TOOL_ID = "structural-cert-formatter"

router = portal_sdk.tool_router(TOOL_ID)


@router.get("/config")
async def get_certificate_config(user: User = Depends(require_user)):
    """フォーム定義（記入欄・選択肢・並び順）をマッピングから配信する。"""
    return structural_cert.form_config()


# --- 証明者（共有設定） --------------------------------------------------------


@router.get("/certifier")
async def get_certifier(user: User = Depends(require_user)):
    """証明者の設定の状態と値。UI の初期表示と設定ダイアログで使う。"""
    return structural_cert.certifier_status(portal_sdk.get_settings(TOOL_ID))


@router.put("/certifier")
async def save_certifier(request: Request, user: User = Depends(require_internal_user)):
    """証明者を確かめて共有設定へ保存し、保存した値を返す。

    全員の証明書に刷られる共通の設定なので、書き換えはサイトの設定と同じく
    社内ユーザーに限る。ツールの共有設定にほかの値があっても消さない。
    """
    certifier = structural_cert.normalize_certifier(await portal_sdk.json_body(request))
    settings = portal_sdk.get_settings(TOOL_ID)
    portal_sdk.set_settings(
        TOOL_ID, {**settings, structural_cert.CERTIFIER_SETTINGS_KEY: certifier}
    )
    return {"configured": True, "certifier": certifier}


@router.get("/preview")
async def preview_certificate(user: User = Depends(require_user)):
    """今の証明者で組んだ、何も記入していない証明書（画面で証明者の名前を押したときのポップアップ）。

    証明者を設定し直せばすぐ変わるので、キャッシュさせない。
    """
    certifier = structural_cert.require_certifier(portal_sdk.get_settings(TOOL_ID))
    # 組版は CPU を使うので、イベントループを止めないようスレッドで行う。
    content = await run_in_threadpool(structural_cert.blank_pdf, certifier)
    return Response(
        content=content,
        media_type=google_drive.PDF_MIME,
        headers={"Cache-Control": "no-store"},
    )


# --- 生成と保存 ---------------------------------------------------------------


@router.post("/certificates")
async def create_certificate(request: Request, user: User = Depends(require_user)):
    """フォームデータから証明書 PDF を作り、Drive へ保存する。

    保存方法は body.save.mode で切り替える。一般的なアプリの「保存」／
    「別名で保存」と同じ考え方で、保存先はそのつど決まる:
      overwrite … 編集中のファイルの内容を差し替える（Drive の版履歴が残る）
      new       … save.folderId（画面のファイル選択ダイアログで選ばれたフォルダ）に
                   新しいファイルとして作る
    """
    body = await portal_sdk.json_body(request)
    data = structural_cert.normalize_data(body)
    structural_cert.validate(data)
    certifier = structural_cert.require_certifier(portal_sdk.get_settings(TOOL_ID))

    session = portal_sdk.delegated_write_session(user)

    # 保存先の確認は生成の前に済ませる。保存できない指定のために組版するのは
    # 無駄なため。
    destination = portal_sdk.resolve_pdf_destination(
        session,
        body.get("save"),
        CertificateError,
        structural_cert.ensure_pdf_extension,
        lambda: structural_cert.default_file_name(data),
    )

    # 組版は CPU を使うので、イベントループを止めないようスレッドで行う。
    pdf_bytes = await run_in_threadpool(structural_cert.build_pdf, data, certifier)
    return portal_sdk.save_pdf(session, destination, pdf_bytes)


# 証明書 PDF の読み戻し（アップロード / Drive）。段取りは計算書ツールと同じ。
portal_sdk.pdf_parse_routes(
    router,
    "/certificates",
    parse=structural_cert.parse_pdf,
    error=CertificateError,
    default_name=structural_cert.default_file_name,
)


TOOL = Tool(
    id=TOOL_ID,
    name="構造計算安全証明書 作成ツール",
    router=router,
)
