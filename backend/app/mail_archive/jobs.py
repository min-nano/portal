"""ジョブ（Cloud Run ジョブ）の起動。

削除のジョブを起動するのは 2 か所:

  * 画面の承認ボタン（portal-api）
  * 削除を「コピーの直後に自動」にした利用者がいたときの、コピーのジョブの終わり

ドライランのジョブ（dry_run_job.py）は、画面のドライランのボタン（portal-api）が起動する。
コピーのジョブは、起動専用のジョブ（trigger_job.py）が start_job で起動する。

どれも引数なしで起動する（run.jobs.run。roles/run.invoker を、起動する側の SA に、起動する
ジョブにだけ付ける）。引数や環境変数を差し替える権限（runWithOverrides）は持たせず、削除の
ジョブは Firestore で承認済みの利用者だけを、ドライランのジョブは依頼のある利用者
だけを処理する。

起動先はジョブのリソース名（projects/<P>/locations/<R>/jobs/<名前>）を環境変数
MAIL_ARCHIVE_DELETE_JOB・MAIL_ARCHIVE_DRY_RUN_JOB で受け取る。デプロイのワークフローが、
ジョブを作るときにだけ渡す（PR プレビューやローカル開発には無いので、画面はボタンを押させない）。
"""

import os
import re
import sys
import threading

import google.auth
import google.auth.exceptions
import requests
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
    """直近のメールの書き出しのジョブ。portal-api は起動しない（起動専用のジョブが起動する）。用意があるかを見るためだけに使う。"""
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
    try:
        start_job(name)
    except JobError as e:
        raise JobError(f"{what}の{e}{kept}ので、もう一度押してください。") from e


def start_job(name: str) -> None:
    """名前を指定してジョブを起動する（起動専用のジョブが使う。trigger_job.py）。"""
    if not _JOB.match(name):
        raise JobError(f"ジョブの名前が正しくありません（{name}）。")
    try:
        resp = _session().post(f"{_API}/{name}:run", json={})
    except (google.auth.exceptions.GoogleAuthError, requests.RequestException) as e:
        # 例外の文は長く、URL（プロジェクト ID）も入るので、画面に出す文言には種類だけを入れ、文はログに残す
        print(f"ジョブ {name} を起動できませんでした: {e!r}", file=sys.stderr)
        raise JobError(f"ジョブを起動できませんでした（{type(e).__name__}）。") from e
    if resp.status_code != 200:
        raise JobError(f"ジョブを起動できませんでした（HTTP {resp.status_code}）。")


def start_delete_job() -> None:
    _start(delete_job_name(), "削除", "承認は残した")


def start_dry_run_job() -> None:
    _start(dry_run_job_name(), "ドライラン", "依頼は残した")
