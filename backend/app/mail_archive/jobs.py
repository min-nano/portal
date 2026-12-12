"""削除のジョブ（Cloud Run ジョブ）の起動。

起動するのは 2 か所:

  * 画面の承認ボタン（portal-api）
  * 削除を「コピーの直後に自動」にした利用者がいたときの、コピーのジョブの終わり

どちらも引数なしで起動する（run.jobs.run。roles/run.invoker を削除のジョブにだけ
付ける）。引数や環境変数を差し替える権限（runWithOverrides）は持たせず、削除の
ジョブは Firestore で承認済みになっている利用者だけを処理する。

起動先はジョブのリソース名（projects/<P>/locations/<R>/jobs/<名前>）を環境変数
MAIL_ARCHIVE_DELETE_JOB で受け取る。デプロイのワークフローが、ジョブを作るときに
だけ渡す（PR プレビューやローカル開発では無いので、承認は残るがジョブは動かない）。
"""

import os
import re
import threading

import google.auth
from google.auth.transport.requests import AuthorizedSession

from ..errors import PortalError

_API = "https://run.googleapis.com/v2"
_SCOPE = "https://www.googleapis.com/auth/cloud-platform"
_JOB = re.compile(r"^projects/[^/]+/locations/[^/]+/jobs/[^/]+$")

_state = {}
_lock = threading.Lock()


class JobError(PortalError):
    def __init__(self, message: str, status: int = 503):
        super().__init__(message, status)


def delete_job_name() -> str:
    return os.environ.get("MAIL_ARCHIVE_DELETE_JOB", "").strip()


def _session() -> AuthorizedSession:
    with _lock:
        if "session" not in _state:
            credentials, _ = google.auth.default(scopes=[_SCOPE])
            _state["session"] = AuthorizedSession(credentials)
        return _state["session"]


def start_delete_job() -> None:
    name = delete_job_name()
    if not _JOB.match(name):
        raise JobError("削除のジョブがこの環境にはありません（承認は残しました）。")
    resp = _session().post(f"{_API}/{name}:run", json={})
    if resp.status_code != 200:
        raise JobError(
            f"削除のジョブを起動できませんでした（HTTP {resp.status_code}）。"
            "承認は残したので、もう一度押してください。"
        )
