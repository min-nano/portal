"""本番デプロイ後の認証の確認（.github/scripts/auth-smoke-test.py）の検証。

スクリプト本体は .github/scripts にあるが、テストを走らせる場所がここしか無いので
ここに置く。外のネットワークは使わず、手元に立てた HTTP サーバーへ投げる。
"""

import importlib.util
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

_SCRIPT = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    ".github",
    "scripts",
    "auth-smoke-test.py",
)

_spec = importlib.util.spec_from_file_location("auth_smoke_test", _SCRIPT)
smoke = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(smoke)


class _Server:
    """パスごとの応答を決められる HTTP サーバー。

    responses[(path, Authorization の有無)] に、呼ばれるたびに 1 つずつ使う
    ステータスの列を置く（使い切ったら最後のものを返し続ける）。
    """

    def __init__(self):
        self.responses: dict[tuple[str, bool], list[int]] = {}
        self.requests: list[tuple[str, str | None]] = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                auth = self.headers.get("Authorization")
                server.requests.append((self.path, auth))
                seq = server.responses.get((self.path, auth is not None), [404])
                status = seq.pop(0) if len(seq) > 1 else seq[0]
                self.send_response(status)
                if 300 <= status < 400:
                    self.send_header("Location", "https://example.invalid/sign-in")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def healthy(self):
        """認証が効いている、正しい本番の応答。"""
        self.responses = {
            ("/api/healthz", False): [200],
            ("/api/me", False): [401],
            ("/api/me", True): [401],
        }


@pytest.fixture
def server():
    s = _Server()
    yield s
    s.httpd.shutdown()
    s.httpd.server_close()


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch):
    slept = []
    monkeypatch.setattr(smoke.time, "sleep", slept.append)
    return slept


def _main(*args):
    return smoke.main([*args, "--timeout", "5"])


def test_passes_when_authentication_is_enforced(server, capsys):
    server.healthy()
    assert _main("--site", server.url + "/", "--backend", server.url) == 0
    out = capsys.readouterr().out
    assert out.count("PASS") == 5
    assert "FAIL" not in out
    # でたらめな Bearer は、本物と取り違えようのない値を Bearer で送る。
    assert ("/api/me", f"Bearer {smoke.BOGUS_TOKEN}") in server.requests


def test_retries_until_the_rewrite_reaches_the_backend(server, capsys, no_sleep):
    server.healthy()
    server.responses[("/api/healthz", False)] = [404, 404, 200]
    assert _main("--site", server.url, "--attempts", "5", "--interval", "7") == 0
    out = capsys.readouterr().out
    assert "試行 1/5" in out and "試行 2/5" in out and "試行 3/5" not in out
    assert "リライトの反映待ち" in out
    assert no_sleep == [7, 7]
    # 合格したものは取り直さない。
    assert server.requests.count(("/api/me", None)) == 1


def test_fails_after_the_last_attempt(server, capsys, no_sleep):
    server.healthy()
    server.responses[("/api/healthz", False)] = [404]
    assert _main("--site", server.url, "--attempts", "3") == 1
    out = capsys.readouterr().out
    assert f"FAIL {server.url}/api/healthz → 200" in out
    assert f"::error::{server.url}/api/healthz → 200" in out
    assert out.count("PASS") == 2
    assert len(no_sleep) == 2


def test_stops_at_once_when_unauthenticated_data_is_returned(server, capsys, no_sleep):
    server.healthy()
    server.responses[("/api/me", False)] = [200]
    assert _main("--backend", server.url, "--attempts", "18") == 1
    out = capsys.readouterr().out
    assert "認証が外れていて" in out
    assert no_sleep == []


def test_explains_a_missing_auth_configuration(server, capsys):
    server.healthy()
    server.responses[("/api/me", True)] = [500]
    assert _main("--backend", server.url, "--attempts", "1") == 1
    out = capsys.readouterr().out
    assert "FAIL" in out and "（でたらめな Bearer）" in out
    assert "CLERK_ISSUER" in out


def test_does_not_follow_redirects(server, capsys):
    server.healthy()
    server.responses[("/api/me", False)] = [302]
    assert _main("--site", server.url, "--attempts", "1") == 1
    out = capsys.readouterr().out
    assert "HTTP 302" in out and "Location: https://example.invalid/sign-in" in out
    assert not any(path == "/sign-in" for path, _ in server.requests)


def test_reports_other_unexpected_statuses(server, capsys):
    server.healthy()
    server.responses[("/api/me", False)] = [403]
    assert _main("--site", server.url, "--attempts", "1") == 1
    assert "HTTP 403（期待は 401）" in capsys.readouterr().out


def test_reports_an_unreachable_host(capsys):
    # 使われていないポートを得るため、いったん開いてすぐ閉じる。
    s = _Server()
    url = s.url
    s.httpd.shutdown()
    s.httpd.server_close()
    assert _main("--backend", url, "--attempts", "1") == 1
    assert "届かない（" in capsys.readouterr().out


def test_requires_at_least_one_url():
    with pytest.raises(SystemExit) as e:
        smoke.main([])
    assert e.value.code == 2


def test_judge_redirect_without_location():
    check = smoke.Check("https://example.invalid/api/me", 401)
    assert smoke.judge(check, 307, "") == (
        False,
        False,
        "HTTP 307。リダイレクトされた（Location: なし）",
    )
