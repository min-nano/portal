"""コピーと削除のジョブに共通のもの（候補の読み出し・Gmail との突き合わせ・前回の結果）。"""

import os
import signal
import statistics
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime

from ..errors import PortalError
from . import gmail, imap, matching, store

# 前回の結果に残す、失敗・飛ばしたメールの件数の上限（Firestore のドキュメントを膨らませない）。
MAX_ISSUES = 100
# 画面に出す日時の時間帯（利用者はみな日本）。
TOKYO = matching.TOKYO
# 1 回の実行で使ってよい時間（分）。超えたら残りは次の回に回す。
DEFAULT_TIME_BUDGET_MINUTES = 360


@dataclass(frozen=True)
class Candidate:
    folder: dict  # 設定の folders の 1 つ（name・label・kind）
    message: imap.Message


def time_budget_seconds() -> int:
    try:
        minutes = int(os.environ.get("MAIL_ARCHIVE_TIME_BUDGET_MINUTES", ""))
    except ValueError:
        minutes = DEFAULT_TIME_BUDGET_MINUTES
    return max(1, minutes) * 60


def lock_minutes() -> int:
    """処理中の印の期限。1 回の実行の時間より長く、タスクの時間の上限（7 時間）よりも長くとる
    （実行中に印が切れて、ほかの実行が同じ利用者を処理し始めないように）。"""
    return time_budget_seconds() // 60 + 90


def error_text(error: Exception) -> str:
    """前回の結果に残す失敗の文。PortalError は利用者向けの文のまま、それ以外は種類も添える。"""
    if isinstance(error, PortalError):
        return str(error)
    return f"予期しない失敗（{type(error).__name__}: {error}）"[:500]


def collect(
    mailbox: imap.Mailbox, folders: list[dict], cutoff: date, readonly: bool, validity: dict | None = None
) -> list[Candidate]:
    """設定したフォルダの、cutoff より前（INTERNALDATE）のメールのヘッダーを読む。

    validity を渡すと、フォルダ名 -> UIDVALIDITY を書き込む（つなぎ直した後に、UID が
    同じメールを指していることを確かめるため）。
    """
    capabilities = " ".join(sorted(mailbox.capabilities))
    print(f"  IMAP の機能: {capabilities}（ゴミ箱へ移す方法: {imap.trash_method(mailbox.capabilities)}）")
    found = []
    for folder in folders:
        opened = mailbox.open(folder["name"], readonly=readonly)
        if validity is not None:
            validity[folder["name"]] = opened
        uids = mailbox.search_before(cutoff)
        label = folder.get("label") or folder["name"]
        print(f"  フォルダ「{label}」: {cutoff} より前 {len(uids)} 通のヘッダーを読みます")
        found.extend(Candidate(folder, m) for m in mailbox.fetch_headers(uids))
        print(f"  フォルダ「{label}」: 読み終えました")
    return found


def oldest_epoch(candidates: list[Candidate]) -> int | None:
    """Gmail をどこまで読むか（いちばん古い Date）。Date を読めないものがあれば None（全部読む）。"""
    epochs = [matching.epoch(c.message.key) for c in candidates]
    if any(e is None for e in epochs):
        return None
    return min(epochs)


def index(messages: list[gmail.GmailMessage]) -> dict:
    by_key = defaultdict(list)
    for message in messages:
        by_key[message.key].append(message)
    return by_key


def find(by_key: dict, message: imap.Message, include_trashed: bool) -> gmail.GmailMessage | None:
    """照合キーが同じで大きさもほぼ同じ Gmail のメール。include_trashed が偽ならゴミ箱・迷惑メールを除く。"""
    for candidate in by_key.get(message.key, []):
        if not matching.sizes_match(message.size, candidate.size):
            continue
        if include_trashed or not candidate.trashed:
            return candidate
    return None


_SIZE_SAMPLES = 20  # 大きさが合わなかったメールを、ログに何通まで並べるか


def report_sizes(by_key: dict, candidates: list[Candidate]) -> None:
    """照合キーが合ったメールの大きさの差（Gmail − IMAP）をログに出す。

    大きさの許容幅（matching.SIZE_TOLERANCE_BYTES）を実測で決め直すため。差はいちばん近い Gmail の
    メールとのもの（合うものがあればそれとのもの）。件名などの中身は出さず、フォルダ・UID・大きさだけを出す。
    """
    matched = []  # 差
    missed = []  # (候補, いちばん近い差)
    for candidate in candidates:
        message = candidate.message
        found = by_key.get(message.key, []) if message.key is not None else []
        if not found:
            continue
        diffs = [m.size - message.size for m in found]
        fits = [d for d in diffs if matching.sizes_match(message.size, message.size + d)]
        if fits:
            matched.append(min(fits))
        else:
            missed.append((candidate, min(diffs, key=abs)))
    print(
        f"  大きさの照合: 照合キーが合った {len(matched) + len(missed)} 通のうち、"
        f"大きさも合った {len(matched)} 通、合わなかった {len(missed)} 通"
    )
    if matched:
        print(
            f"  大きさの差（Gmail − IMAP、合ったもの）: 最小 {min(matched)}・中央 {int(statistics.median(matched))}・"
            f"最大 {max(matched)} バイト、差 0 は {matched.count(0)} 通"
        )
    for candidate, diff in missed[:_SIZE_SAMPLES]:
        label = candidate.folder.get("label") or candidate.folder["name"]
        size = candidate.message.size
        print(
            f"    大きさが合わなかったもの: フォルダ「{label}」UID {candidate.message.uid}、"
            f"IMAP {size} バイト・Gmail {size + diff} バイト（差 {diff}）"
        )
    if len(missed) > _SIZE_SAMPLES:
        print(f"    ほか {len(missed) - _SIZE_SAMPLES} 通")


def issue(candidate: Candidate, reason: str) -> dict:
    key = candidate.message.key
    return {
        "folder": candidate.folder.get("label") or candidate.folder["name"],
        "subject": key.subject if key else "",
        "date": _readable_date(key),
        "reason": reason,
    }


def _readable_date(key: matching.Key | None) -> str:
    seconds = matching.epoch(key) if key else None
    if seconds is None:
        return ""
    return datetime.fromtimestamp(seconds, TOKYO).strftime("%Y-%m-%d %H:%M")


def run_main(run) -> int:
    """ジョブの入口。キャンセル（Cloud Run が送る SIGTERM）を SystemExit に変えてから run を呼ぶ。

    SIGTERM を既定のまま受けると、プロセスがその場で終わり、処理中の印が期限（lock_minutes）まで
    残って、その間ほかの実行が飛ばされる。合図を受けたら、まず印を外し（後片付けの IMAP の LOGOUT
    などに待たされて、SIGKILL までの猶予を使い切らないよう、先に）、それから例外で抜ける。
    """
    signal.signal(signal.SIGTERM, _terminate)
    print("始めます")
    code = run()
    print("終わりました")
    return code


def _terminate(signum, frame):
    store.release_all()
    raise SystemExit(128 + signum)


def find_trash(mailbox: imap.Mailbox, settings: dict) -> str | None:
    """IMAP のゴミ箱: 設定で選んだもの、無ければ \\Trash を名乗るフォルダ。見つからなければ None。"""
    if settings.get("trash_folder"):
        return settings["trash_folder"]
    return next((f.name for f in mailbox.folders() if f.special == "\\Trash"), None)
