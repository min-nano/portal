"""IMAP のパスワード（Secret Manager。利用者ごとのシークレット）。

  シークレットの名前  imap-password--<チャンネル>--<メールアドレスの SHA-256 の先頭 40 桁>
  ラベル              portal-channel=<チャンネル>, portal-tool=imap-gmail-archive

portal-api もジョブも、チャンネルとメールアドレスから同じ名前を作る。Firestore に
名前を置かないので、Firestore を書き換えられても、ほかの人のパスワードを指させられない。
メールアドレスをそのまま名前にしないのは、シークレットの名前はプロジェクトを閲覧
できる人に見えるため。

権限は呼ぶ側で分かれている（docs/tools/imap-gmail-archive.md の「権限（IAM）」）:

  portal-api     作る・版を足す・古い版を破棄する・消す（put_password / delete）。
                 版を読む権限（versions.access）は持たないので、read_password は失敗する
  ジョブ         版を読むだけ（read_password。コピー・削除のジョブと、書き出しのジョブ。それぞれ別の SA）

Secret Manager のクライアントライブラリは使わず、REST を ADC の資格情報で呼ぶ
（依存を増やさないため。呼ぶのは 6 つの口だけ）。
"""

import base64
import hashlib
import threading

import google.auth
from google.auth.transport.requests import AuthorizedSession

from .. import config
from ..errors import PortalError

_API = "https://secretmanager.googleapis.com/v1"
_SCOPE = "https://www.googleapis.com/auth/cloud-platform"
_LOCATION = "asia-northeast1"
TOOL_LABEL = "imap-gmail-archive"
SECRET_PREFIX = "imap-password--"

_state = {}
_lock = threading.Lock()


class SecretError(PortalError):
    """Secret Manager の失敗。message は利用者に表示できる日本語文。"""

    def __init__(self, message: str, status: int = 500):
        super().__init__(message, status)


def _session() -> tuple[AuthorizedSession, str]:
    """ADC のセッションとプロジェクト ID（1 度だけ作って使い回す）。"""
    with _lock:
        if "session" not in _state:
            credentials, project = google.auth.default(scopes=[_SCOPE])
            if not project:
                raise SecretError("GCP のプロジェクト ID を特定できませんでした。")
            _state["session"] = AuthorizedSession(credentials)
            _state["project"] = project
        return _state["session"], _state["project"]


def channel_slug() -> str:
    """チャンネルのパスの最後の部分（production / development / pr-<番号>）。"""
    return config.settings_channel_path().rsplit("/", 1)[-1]


def secret_id(email: str) -> str:
    digest = hashlib.sha256(email.strip().lower().encode()).hexdigest()[:40]
    return f"{SECRET_PREFIX}{channel_slug()}--{digest}"


def _detail(resp) -> str:
    try:
        return resp.json()["error"]["message"]
    except Exception:
        return f"HTTP {resp.status_code}"


def _fail(context: str, resp):
    raise SecretError(f"IMAP のパスワードの{context}に失敗しました（Secret Manager: {_detail(resp)}）。")


def _number(version_name: str) -> int:
    """版の名前（…/versions/<番号>）の番号。"""
    return int(version_name.rsplit("/", 1)[1])


def put_password(email: str, password: str) -> None:
    """パスワードを保存する（無ければシークレットを作り、新しい版を足し、古い版を破棄する）。"""
    session, project = _session()
    sid = secret_id(email)
    secret = f"projects/{project}/secrets/{sid}"

    resp = session.post(
        f"{_API}/projects/{project}/secrets",
        params={"secretId": sid},
        json={
            "replication": {"userManaged": {"replicas": [{"location": _LOCATION}]}},
            "labels": {"portal-channel": channel_slug(), "portal-tool": TOOL_LABEL},
        },
    )
    if resp.status_code not in (200, 409):  # 409: 既にある
        _fail("保存（シークレットの作成）", resp)

    data = base64.b64encode(password.encode()).decode()
    resp = session.post(f"{_API}/{secret}:addVersion", json={"payload": {"data": data}})
    if resp.status_code != 200:
        _fail("保存", resp)
    added = resp.json()["name"]

    # 古い版を破棄する（版ごとに課金されるうえ、古いパスワードを残さない）。破棄するのは
    # 今足した版より番号の小さいものだけ。2 つの保存が重なったとき、互いの版を破棄し合って
    # 有効な版が無くならないように（新しいほうが残る）。
    resp = session.get(f"{_API}/{secret}/versions", params={"filter": "state:ENABLED"})
    if resp.status_code != 200:
        _fail("古い版の確認", resp)
    for version in resp.json().get("versions", []):
        if _number(version["name"]) < _number(added):
            destroyed = session.post(f"{_API}/{version['name']}:destroy", json={})
            if destroyed.status_code != 200:
                _fail("古い版の破棄", destroyed)


def read_password(email: str) -> str:
    """パスワードを読む（ジョブだけが読める）。"""
    session, project = _session()
    resp = session.get(f"{_API}/projects/{project}/secrets/{secret_id(email)}/versions/latest:access")
    if resp.status_code == 404:
        raise SecretError("IMAP のパスワードが保存されていません。画面で入れ直してください。", 404)
    if resp.status_code != 200:
        _fail("読み出し", resp)
    return base64.b64decode(resp.json()["payload"]["data"]).decode()


def delete(email: str) -> None:
    """シークレットごと消す（無ければ何もしない）。"""
    session, project = _session()
    resp = session.delete(f"{_API}/projects/{project}/secrets/{secret_id(email)}")
    if resp.status_code not in (200, 404):
        _fail("削除", resp)
