#!/usr/bin/env python3
"""本番デプロイの後に、認証が効いていることを外から確かめる（deploy.yml）。

portal-api は --no-invoker-iam-check で公開しており、Cloud Run の URL からも直接届く。
守りはアプリ層の Clerk JWT 検証だけなので、設定の取り違えで検証が外れても、デプロイは
成功してしまう。それをここでジョブの失敗にする。

サインインしていない状態で、次を確かめる:

  --site（Hosting の URL。リライトで /api/** が portal-api へ届く）
    /api/healthz                       → 200（リライトが届いている）
    /api/me                            → 401（JWT なし）
    /api/me + でたらめな Bearer        → 401
  --backend（Cloud Run の URL。Hosting を通らない入口）
    /api/me                            → 401
    /api/me + でたらめな Bearer        → 401

でたらめな Bearer は、JWT なしとは別の道を通る。JWT なしはヘッダーを見た時点で 401 に
なり、認証の設定（CLERK_ISSUER）を読まない。でたらめなトークンは設定を読んでから断るので、
設定が抜けていれば 500 になって、ここで分かる。

リダイレクトは追わず、生のステータスを厳密に比べる。デプロイ直後はリライトの反映待ちで
404 などが返ることがあるので、合格しないものは間を置いて取り直す（preview.yml の疎通確認と
同じ考え方）。ただし、JWT なしで 200（認証が丸ごと外れている）は待っても直らないので、
その場で落とす。

結果は 1 行ずつ PASS / FAIL と理由を出し、1 件でも FAIL なら終了コード 1。
"""

import argparse
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass

# でたらめなトークン（JWT の形をしていない）。本物のトークンとは取り違えようがない。
BOGUS_TOKEN = "post-deploy-smoke-test-not-a-jwt"


@dataclass(frozen=True)
class Check:
    url: str
    expected: int
    bearer: str | None = None

    @property
    def label(self) -> str:
        suffix = "（でたらめな Bearer）" if self.bearer else ""
        return f"{self.url}{suffix} → {self.expected}"


def build_checks(sites: list[str], backends: list[str]) -> list[Check]:
    checks: list[Check] = []
    for site in sites:
        base = site.rstrip("/")
        checks.append(Check(f"{base}/api/healthz", 200))
        checks.append(Check(f"{base}/api/me", 401))
        checks.append(Check(f"{base}/api/me", 401, BOGUS_TOKEN))
    for backend in backends:
        base = backend.rstrip("/")
        checks.append(Check(f"{base}/api/me", 401))
        checks.append(Check(f"{base}/api/me", 401, BOGUS_TOKEN))
    return checks


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """リダイレクトを追わず、3xx をそのまま HTTPError として返させる。"""

    def redirect_request(self, *args, **kwargs):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def fetch(check: Check, timeout: float) -> tuple[int | None, str]:
    """(ステータス, 補足) を返す。届かなければステータスは None。"""
    request = urllib.request.Request(check.url, method="GET")
    if check.bearer:
        request.add_header("Authorization", f"Bearer {check.bearer}")
    try:
        with _OPENER.open(request, timeout=timeout) as response:
            return response.status, ""
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Location") or ""
    except (urllib.error.URLError, OSError) as e:
        return None, str(getattr(e, "reason", e))


def judge(check: Check, status: int | None, detail: str) -> tuple[bool, bool, str]:
    """(合格か, 待っても直らない失敗か, 理由) を返す。"""
    if status == check.expected:
        return True, False, f"HTTP {status}"
    if status is None:
        return False, False, f"届かない（{detail}）"
    if check.expected == 401 and status == 200:
        return False, True, "HTTP 200。認証が外れていて、サインインなしでデータが返っている"
    if check.expected == 401 and status >= 500:
        return False, False, (
            f"HTTP {status}。認証の設定（CLERK_ISSUER など）が抜けている。"
            "閉じてはいるが壊れている"
        )
    if 300 <= status < 400:
        return False, False, f"HTTP {status}。リダイレクトされた（Location: {detail or 'なし'}）"
    if check.expected == 200 and status == 404:
        return False, False, "HTTP 404。/api/** がバックエンドに届いていない（リライトの反映待ちか設定の誤り）"
    return False, False, f"HTTP {status}（期待は {check.expected}）"


def run(checks: list[Check], attempts: int, interval: float, timeout: float) -> bool:
    """すべて合格したら True。合格しないものだけを attempts 回まで取り直す。"""
    results: dict[Check, tuple[bool, str]] = {}
    pending = list(checks)
    attempt = 0
    while True:
        attempt += 1
        retry: list[Check] = []
        fatal = False
        for check in pending:
            ok, permanent, reason = judge(check, *fetch(check, timeout))
            results[check] = (ok, reason)
            if ok:
                continue
            retry.append(check)
            fatal = fatal or permanent
            print(f"試行 {attempt}/{attempts}: {check.label}: {reason}", flush=True)
        pending = retry
        if not pending or fatal or attempt >= attempts:
            break
        time.sleep(interval)

    for check in checks:
        ok, reason = results[check]
        print(f"{'PASS' if ok else 'FAIL'} {check.label}: {reason}")
        if not ok:
            # GitHub Actions の注釈。ジョブの概要に失敗の理由が並ぶ。
            print(f"::error::{check.label}: {reason}")
    return not pending


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--site", action="append", default=[], help="Hosting の URL（複数可）")
    parser.add_argument("--backend", action="append", default=[], help="Cloud Run の URL（複数可）")
    # 既定は preview.yml の疎通確認と同じ、10 秒おきに 18 回（約 3 分）。
    parser.add_argument("--attempts", type=int, default=18)
    parser.add_argument("--interval", type=float, default=10)
    parser.add_argument("--timeout", type=float, default=30)
    args = parser.parse_args(argv)
    if not args.site and not args.backend:
        parser.error("--site か --backend を 1 つ以上指定してください")

    checks = build_checks(args.site, args.backend)
    return 0 if run(checks, args.attempts, args.interval, args.timeout) else 1


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
