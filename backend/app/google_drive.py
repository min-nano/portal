"""Google Drive へのアクセス（ユーザー代理 / domain-wide delegation）。

Clerk JWT で確認したメールアドレスのユーザーとして Drive を読み書きする。
雛形ファイルにアクセス権のあるユーザーだけが雛形を取得できる。ファイルを
選ぶ画面に出す一覧（drive_browser）も同じ代理アクセスで取るので、選べるのも
開けるのも本人に権限のあるものだけになる。

スコープは用途で 2 段階に分けている:

  * delegated_session() …… drive.readonly。雛形の取得と、選ばれたファイルの
    確認だけを行う（現況検査レポート作成ツールはこちらだけで完結する）。
  * delegated_write_session() … drive + documents。構造計算安全証明書
    作成ツールが、雛形の Google ドキュメントを複製して差し替え、PDF を
    Drive へ保存するために使う。面材張り大壁の計算書の保存も同じものを使う
    （documents は使わないが、トークンは 2 つのスコープをまとめて取る）。
    書き込みが必要な操作だけこちらを使う。

アクセストークンはブラウザへ渡さないのが原則。例外は delegated_read_token()
（drive.readonly）だけで、PDF 結合ツールが数百 MB のスキャンを
Drive から直接読むのに使う。

JSON 鍵ファイルなしで動作するよう、Cloud Run 上ではランタイム
サービスアカウントの IAM Credentials API（signJwt）で署名する。この方式には
ランタイム SA が自分自身に対して roles/iam.serviceAccountTokenCreator を
持っている必要がある（docs/setup.md 参照）。ローカル開発では
GOOGLE_APPLICATION_CREDENTIALS に JSON 鍵を指定すればそのまま動く。
"""

import datetime
import threading

import google.auth
import google.auth.exceptions
from google.auth import crypt, iam
from google.auth.transport.requests import AuthorizedSession, Request
from google.oauth2 import service_account

from . import config
from .errors import PortalError

DRIVE_READONLY_SCOPE = "https://www.googleapis.com/auth/drive.readonly"
DRIVE_SCOPE = "https://www.googleapis.com/auth/drive"
DOCUMENTS_SCOPE = "https://www.googleapis.com/auth/documents"

_TOKEN_URI = "https://oauth2.googleapis.com/token"
_FILES_URL = "https://www.googleapis.com/drive/v3/files"
_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files"

XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
GOOGLE_DOC_MIME = "application/vnd.google-apps.document"
FOLDER_MIME = "application/vnd.google-apps.folder"
PDF_MIME = "application/pdf"


class DriveError(PortalError):
    """Drive 操作の失敗。message は利用者に表示できる日本語文。"""

    def __init__(self, message: str, status: int = 500):
        super().__init__(message, status)


# 代理の資格情報の署名元。ADC の読み込みとメタデータサーバーへの問い合わせが
# 要るので、1 度だけ探してプロセス全体で使い回す（署名元は利用者によらない）。
#
# FastAPI は同期の処理をスレッドプールで動かすので、いくつものスレッドが同時に
# 署名しうる。ADC の資格情報の取り直しは lock で 1 つずつにし、通信の道具
# （Request。requests.Session を抱える）はスレッドごとに持つ（接続も使い回せる）。
# 署名役（_IamSigner）は、署名するときにそれらを引くので、利用者ごとに
# キャッシュした資格情報（_cached_credentials）を別のスレッドが使っても安全。
_signing_kind = None  # ("key", 鍵ファイルの資格情報) か ("iam", ADC の資格情報, SA のメール)
_signing_lock = threading.Lock()
_adc_lock = threading.Lock()
_thread = threading.local()


def _thread_request() -> Request:
    """このスレッドの Request（無ければ作る）。"""
    if getattr(_thread, "request", None) is None:
        _thread.request = Request()
    return _thread.request


def _signing():
    """("key", 鍵ファイルの資格情報) か ("iam", ADC の資格情報, SA のメール) を返す。"""
    global _signing_kind
    with _signing_lock:
        if _signing_kind is not None:
            return _signing_kind
        source, _ = google.auth.default()

        # ローカル開発: JSON 鍵ファイル（service_account.Credentials）ならそのまま使う。
        # 鍵で署名するので、取り直しの通信は無い（分け合ってよい）。
        if isinstance(source, service_account.Credentials):
            _signing_kind = ("key", source)
            return _signing_kind

        # Cloud Run: 鍵ファイルなし。IAM Credentials API で署名する。
        sa_email = config.delegated_sa_email() or getattr(
            source, "service_account_email", ""
        )
        if not sa_email or sa_email == "default":
            # metadata server から実際のメールアドレスを確定させる。
            source.refresh(_thread_request())
            sa_email = getattr(source, "service_account_email", "")
        if not sa_email or sa_email == "default":
            raise DriveError(
                "サービスアカウントを特定できませんでした。環境変数 "
                "DWD_SERVICE_ACCOUNT_EMAIL を設定してください。"
            )
        _signing_kind = ("iam", source, sa_email)
        return _signing_kind


class _LockedSource:
    """ADC の資格情報を、取り直しを lock の中で行う形で iam.Signer に渡す。

    iam.Signer は signBlob を頼むたびに（やり直しを含めて）before_request を呼び、
    そこで期限が切れていれば取り直す。その取り直しも 1 つずつにする。
    """

    def __init__(self, source):
        self._source = source

    @property
    def universe_domain(self):
        return self._source.universe_domain

    def before_request(self, request, method, url, headers):
        with _adc_lock:
            self._source.before_request(request, method, url, headers)


class _IamSigner(crypt.Signer):
    """IAM Credentials API で署名する。ADC の取り直しは 1 つずつ、通信はスレッドごと。"""

    def __init__(self, source, sa_email: str):
        self._source = _LockedSource(source)
        self._sa_email = sa_email

    @property
    def key_id(self):
        return None

    def sign(self, message):
        # signBlob との通信は lock の外（ほかのスレッドの署名を待たせない）。
        return iam.Signer(_thread_request(), self._source, self._sa_email).sign(message)


def _credentials(scopes: list[str], subject: str) -> service_account.Credentials:
    """subject のユーザー代理となるサービスアカウント資格情報を作る。"""
    signing = _signing()
    if signing[0] == "key":
        creds = signing[1].with_scopes(scopes)
        if subject:
            creds = creds.with_subject(subject)
        return creds

    _, source, sa_email = signing
    return service_account.Credentials(
        signer=_IamSigner(source, sa_email),
        service_account_email=sa_email,
        token_uri=_TOKEN_URI,
        scopes=scopes,
        subject=subject,
    )


# 代理の資格情報は、利用者（とスコープ）ごとに使い回す。作るたびに ADC の
# 読み込み・IAM での署名・トークンの取得が要り、ファイル選択ダイアログは
# フォルダを開くたび・検索のたびに一覧を取りに来るため。トークンが切れれば
# AuthorizedSession が使う前に取り直すので、捨てる必要はない。利用者は社内の
# 人数ぶんしかいないが、念のため上限を超えたら一度空にする。
_CREDENTIALS_CACHE: dict[tuple, service_account.Credentials] = {}
_CREDENTIALS_CACHE_LIMIT = 256
_credentials_lock = threading.Lock()


def _cached_credentials(scopes: list[str], subject: str) -> service_account.Credentials:
    key = (tuple(scopes), subject)
    with _credentials_lock:
        creds = _CREDENTIALS_CACHE.get(key)
    if creds is not None:
        return creds
    # 作るときは（Cloud Run ではメタデータサーバーと通信するので）ロックの外で。
    # 他の利用者の取得を待たせない。同じ利用者が同時に作っても、先に入った
    # ほうを使う。
    creds = _credentials(scopes, subject)
    with _credentials_lock:
        if len(_CREDENTIALS_CACHE) >= _CREDENTIALS_CACHE_LIMIT:
            _CREDENTIALS_CACHE.clear()
        return _CREDENTIALS_CACHE.setdefault(key, creds)


def delegated_session(user_email: str) -> AuthorizedSession:
    """user_email の代理（読み取り専用）で Drive を呼ぶセッション。"""
    return AuthorizedSession(
        _cached_credentials([DRIVE_READONLY_SCOPE], subject=user_email)
    )


def delegated_write_session(user_email: str) -> AuthorizedSession:
    """user_email の代理で Drive へ書き込み、Docs を編集できるセッション。

    証明書の生成は「雛形の複製 → プレースホルダー置換 → PDF 書き出し →
    複製の削除 → Drive へ保存」という流れで、いずれも実行ユーザー本人の
    権限で行う。本人が書き込めない場所には保存できない。面材張り大壁の
    計算書の保存もこのセッションを使う（documents は使わないが、2 つの
    スコープをまとめて取るので、どちらも登録が要る）。
    """
    return AuthorizedSession(
        _cached_credentials([DRIVE_SCOPE, DOCUMENTS_SCOPE], subject=user_email)
    )


def delegated_scoped_session(user_email: str, scopes: list[str]) -> AuthorizedSession:
    """user_email の代理で、scopes を持つセッション（Drive 以外の Workspace の API 用）。

    IMAP メール取り込みツールのジョブが Gmail を呼ぶのに使う（mail_archive/gmail.py）。
    署名するのは、そのジョブのサービスアカウント（ADC）で、委任のスコープも
    そのサービスアカウントのクライアント ID に登録したものだけが効く。
    """
    return AuthorizedSession(_cached_credentials(list(scopes), subject=user_email))


def _escape_query_value(value: str) -> str:
    return value.replace("\\", "\\\\").replace("'", "\\'")


def api_error_detail(resp) -> str:
    """Google API のエラー応答から、原因を示す文言を取り出す。

    拒否の理由は「スコープが足りない」「API が有効化されていない」「本人に
    権限が無い」など複数ありうる。こちらで推測した案内だけを出すと利用者を
    誤った調査へ誘導してしまうため、Google 自身の説明を必ず添える。
    """
    try:
        error = (resp.json() or {}).get("error")
    except Exception:
        return ""
    if isinstance(error, str):
        message = error
    elif isinstance(error, dict):
        message = error.get("message") or ""
    else:
        return ""
    message = " ".join(str(message).split())
    # 長い説明（有効化用の URL を含むことがある）は途中で切る。
    return message if len(message) <= 300 else message[:300] + "…"


def _with_detail(message: str, resp) -> str:
    detail = api_error_detail(resp)
    return f"{message}（Google からの応答: {detail}）" if detail else message


def _raise_for_status(resp, context: str):
    if resp.status_code == 401 or resp.status_code == 403:
        raise DriveError(
            _with_detail(
                f"{context}が拒否されました (HTTP {resp.status_code})。"
                "GCP プロジェクトでの API の有効化、domain-wide delegation の設定"
                "（クライアント ID とスコープの登録）、ファイルへのアクセス権を"
                "確認してください。",
                resp,
            ),
            502,
        )
    if resp.status_code == 404:
        raise DriveError(
            _with_detail(f"{context}に失敗しました（ファイルが見つかりません）。", resp), 404
        )
    if not resp.ok:
        raise DriveError(
            _with_detail(f"{context}に失敗しました (HTTP {resp.status_code})。", resp), 502
        )


def get_file_metadata(session: AuthorizedSession, file_id: str) -> dict:
    resp = session.get(
        f"{_FILES_URL}/{file_id}",
        params={
            # size と headRevisionId は、Drive から直接 PDF を読むツール（書籍
            # スキャンの結合）が、読み終えたか・途中で差し替えられていないかを
            # 確かめるのに使う。
            "fields": "id, name, mimeType, parents, trashed, webViewLink, size, headRevisionId, modifiedTime",
            "supportsAllDrives": "true",
        },
    )
    _raise_for_status(resp, "ファイル情報の取得")
    return resp.json()


def find_latest_file(
    session: AuthorizedSession, folder_id: str, file_name: str
) -> dict:
    """フォルダ内の同名ファイルのうち最新のもののメタデータを返す。

    追従のルール: フォーマットが同じフォルダに
    同名で差し替えられても、最終更新日時が最も新しいもの（ゴミ箱は除く）を
    自動的に採用する。
    """
    q = (
        f"'{_escape_query_value(folder_id)}' in parents "
        f"and name = '{_escape_query_value(file_name)}' and trashed = false"
    )
    resp = session.get(
        _FILES_URL,
        params={
            "q": q,
            "orderBy": "modifiedTime desc",
            "pageSize": "1",
            "fields": "files(id, name, mimeType)",
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        },
    )
    _raise_for_status(resp, "雛形の検索")
    files = resp.json().get("files", [])
    if not files:
        raise DriveError(
            f"指定フォルダ内に雛形ファイル「{file_name}」が見つかりませんでした。"
            "フォーマットが差し替えられた可能性があります。「雛形を設定」から選び直してください。",
            404,
        )
    return files[0]


def fetch_latest_template(
    session: AuthorizedSession, folder_id: str, file_name: str
) -> bytes:
    """フォルダ内の同名ファイルのうち最新のものをダウンロードする。"""
    latest = find_latest_file(session, folder_id, file_name)
    return download_file(session, latest["id"], context="雛形のダウンロード")


def copy_file(session: AuthorizedSession, file_id: str, name: str) -> dict:
    """ファイルを複製する（複製先は実行ユーザーのマイドライブ）。

    雛形そのものを書き換えないよう、置換は必ず複製に対して行う。
    """
    resp = session.post(
        f"{_FILES_URL}/{file_id}/copy",
        params={"fields": "id, name", "supportsAllDrives": "true"},
        json={"name": name},
    )
    _raise_for_status(resp, "雛形の複製")
    return resp.json()


def export_file(
    session: AuthorizedSession,
    file_id: str,
    mime_type: str,
    context: str = "PDF への書き出し",
) -> bytes:
    """Google ドキュメント等を指定の形式へ書き出す。"""
    resp = session.get(
        f"{_FILES_URL}/{file_id}/export",
        params={"mimeType": mime_type},
    )
    _raise_for_status(resp, context)
    return resp.content


def delete_file(session: AuthorizedSession, file_id: str):
    """ファイルを完全に削除する（ゴミ箱に残さない）。"""
    resp = session.delete(
        f"{_FILES_URL}/{file_id}", params={"supportsAllDrives": "true"}
    )
    # 既に消えている場合は成功扱いにする（後片付けのための呼び出しのため）。
    if resp.status_code == 404:
        return
    _raise_for_status(resp, "一時ファイルの削除")


def create_file(
    session: AuthorizedSession,
    folder_id: str,
    name: str,
    content: bytes,
    mime_type: str,
) -> dict:
    """フォルダに新しいファイルを作成して内容をアップロードする。

    Drive のマルチパートアップロードは multipart/related を要求し、
    requests の files= が送る multipart/form-data とは別物のため、
    「メタデータだけ作成 → 本体を差し替え」の 2 段階で行う。
    """
    resp = session.post(
        _FILES_URL,
        params={"fields": "id", "supportsAllDrives": "true"},
        json={"name": name, "parents": [folder_id], "mimeType": mime_type},
    )
    _raise_for_status(resp, "ファイルの作成")
    file_id = resp.json()["id"]
    try:
        return update_file_content(session, file_id, content, mime_type)
    except Exception:
        # 本体のアップロードに失敗したら、中身の無いファイルを残さない。
        try:
            delete_file(session, file_id)
        except DriveError:
            # 後片付けの失敗は握りつぶす。利用者に伝えるべきなのは
            # 「アップロードに失敗した」ことであり、下の raise で送出する
            # 元の例外をこちらで置き換えてしまわないようにする。
            pass
        raise


def update_file_content(
    session: AuthorizedSession,
    file_id: str,
    content: bytes,
    mime_type: str,
) -> dict:
    """既存ファイルの内容を差し替える。

    Drive はファイル本体を差し替えると新しいリビジョンを作るため、上書き
    保存をしても直前の内容は版履歴から復元できる。keepRevisionForever は
    付けない（古い版は Drive の自動整理に任せ、一定期間が過ぎたら最新の
    ものだけが残ればよいという運用）。
    """
    resp = session.patch(
        f"{_UPLOAD_URL}/{file_id}",
        params={
            "uploadType": "media",
            "fields": "id, name, webViewLink, modifiedTime",
            "supportsAllDrives": "true",
        },
        data=content,
        headers={"Content-Type": mime_type},
    )
    _raise_for_status(resp, "ファイルの保存")
    return resp.json()


def download_file(
    session: AuthorizedSession, file_id: str, context: str = "ファイルのダウンロード"
) -> bytes:
    resp = session.get(
        f"{_FILES_URL}/{file_id}",
        params={"alt": "media", "supportsAllDrives": "true"},
    )
    _raise_for_status(resp, context)
    return resp.content


def delegated_read_token(user_email: str) -> tuple[str, datetime.datetime | None]:
    """user_email の代理（読み取り専用・drive.readonly）のアクセストークンと期限（UTC）。

    PDF の結合だけが使う。数百 MB のスキャンを Cloud Run と Hosting を
    通して運ぶと転送量が掛かるので、ブラウザがこのトークンで Drive から直接
    読む（docs/tools/pdf-book-merger.md）。トークンは本人が Drive で
    読めるものすべてを、期限（1 時間。代理の仕組みで決まり、短くできない）まで
    読めるので、ほかの用途には渡さない。

    サーバー自身が使う資格情報（_cached_credentials）とは分け、呼ぶたびに新しく
    作る。ブラウザへ渡したトークンをサーバーが使い回さないように、また、
    サーバーの AuthorizedSession が同じ資格情報を同時に取り直して競合しない
    ように。
    """
    try:
        creds = _credentials([DRIVE_READONLY_SCOPE], subject=user_email)
        creds.refresh(Request())
    except google.auth.exceptions.GoogleAuthError as error:
        raise DriveError(f"Drive の代理アクセスを用意できませんでした（{error}）。", 502) from error
    return creds.token, creds.expiry
