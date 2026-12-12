"""削除とドライランのジョブ（Cloud Run ジョブ）の起動。

削除のジョブを起動するのは 2 か所:

  * 画面の承認ボタン（portal-api）
  * 削除を「コピーの直後に自動」にした利用者がいたときの、コピーのジョブの終わり

ドライランのジョブ（dry_run_job.py）は、画面のドライランのボタン（portal-api）が起動する。

どちらも引数なしで起動する（run.jobs.run。roles/run.invoker をこの 2 つのジョブにだけ
付ける）。引数や環境変数を差し替える権限（runWithOverrides）は持たせず、削除の
ジョブは Firestore で承認済みの利用者だけを、ドライランのジョブは依頼のある利用者
だけを処理する。

起動先はジョブのリソース名（projects/<P>/locations/<R>/jobs/<名前>）を環境変数
MAIL_ARCHIVE_DELETE_JOB・MAIL_ARCHIVE_DRY_RUN_JOB で受け取る。デプロイのワークフローが、
ジョブを作るときにだけ渡す（PR プレビューやローカル開発には無いので、画面はボタンを押させない）。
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


def dry_run_job_name() -> str:
    return os.environ.get("MAIL_ARCHIVE_DRY_RUN_JOB", "").strip()


def drive_export_job_name() -> str:
    """直近のメールの書き出しのジョブ。portal-api は起動しない（Scheduler が起動する）。画面に、用意があるかを出すためだけに使う。"""
    return os.environ.get("MAIL_ARCHIVE_DRIVE_EXPORT_JOB", "").strip()


def _session() -> AuthorizedSession:
    with _lock:
        if "session" not in _state:
            credentials, _ = google.auth.default(scopes=[_SCOPE])
            _state["session"] = AuthorizedSession(credentials)
        return _state["session"]


def _start(name: str, what: str, kept: str) -> None:
    if not _JOB.match(name):
        raise JobError(f"{what}のジョブがこの環境にはありません（{kept}）。")
    resp = _session().post(f"{_API}/{name}:run", json={})
    if resp.status_code != 200:
        raise JobError(
            f"{what}のジョブを起動できませんでした（HTTP {resp.status_code}）。"
            f"{kept}ので、もう一度押してください。"
        )


def start_delete_job() -> None:
    _start(delete_job_name(), "削除", "承認は残した")


def start_dry_run_job() -> None:
    _start(dry_run_job_name(), "ドライラン", "依頼は残した")
