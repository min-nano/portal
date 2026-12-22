"""起動専用のジョブ（python -m app.mail_archive.trigger_job）。

Cloud Scheduler が毎時 0 分に起動する。環境変数 MAIL_ARCHIVE_TRIGGERS の表を見て、
この時刻（日本時間の、その時の 0 分）に予定のあるジョブを起動する（run.jobs.run。引数なし）。

Scheduler のジョブを 1 つにまとめつつ、ジョブごとの権限は分けたままにするため。このジョブは
Scheduler の SA で動き、持つのは表のジョブを起動する権限（roles/run.invoker）だけ。Gmail・
Drive・Firestore・Secret Manager には触れない。

起動の時刻は、いちばん近い 0 分に丸めて表と比べる（Scheduler の起動は前後に少しずれるため）。

表の書き方（deploy.yml が渡す）:

    MAIL_ARCHIVE_TRIGGERS="mail-archive-copy=0 3 * * 1"

ジョブの名前と cron（分 時 日 月 曜日）を = でつなぎ、複数あれば | で区切る。毎時 0 分にしか
動かないので、分は 0 だけを受け付ける（ほかの分は二度と来ないため、書き間違いとして断る）。
日と曜日の両方を指定したとき（どちらも「*」で始まらないとき）は、cron と同じくどちらかに合えば起動する。
ジョブはこのジョブと同じ場所（MAIL_ARCHIVE_JOBS_PARENT=projects/<P>/locations/<R>）にあるもの。

起動に失敗したジョブがあっても残りは起動し、終了コード 1 で終わる（Cloud Run の実行が失敗として残る）。
起動しそこねた回をやり直すことはしない（起動される側のジョブが、次の回に前回からの分をまとめて処理する）。

Scheduler は、このジョブの起動（run.googleapis.com への POST）が失敗に見えたら、間をあけて 3 回までやり直す
（deploy.yml）。やり直しの時刻も丸めれば同じ 0 分なので、同じ時刻の予定を起動する。起動はできていたのに
失敗に見えたときは、同じ時刻に 2 回動きうる（このジョブで、1 回しか起動しない前提の処理をしないこと）。
"""

import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta

from . import common, jobs

_PARENT = re.compile(r"^projects/[^/]+/locations/[^/]+$")
_NAME = re.compile(r"^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$")  # Cloud Run のジョブの名前
# 分・時・日・月・曜日の、取りうる値（曜日の 7 は 0 と同じ日曜）
_RANGES = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))
_NUMBER = re.compile(r"[0-9]+")  # str.isdigit は「²」なども数とみなし、int() で落ちるため ASCII の数字だけ


class TriggerError(Exception):
    pass


@dataclass(frozen=True)
class Trigger:
    job: str
    minutes: frozenset
    hours: frozenset
    days: frozenset
    months: frozenset
    weekdays: frozenset  # 0 が日曜（7 は 0 にそろえる）
    either: bool  # 日と曜日のどちらかに合えばよいか（どちらも「*」で始まらないとき。cron と同じ）

    def due(self, when: datetime) -> bool:
        if when.minute not in self.minutes or when.hour not in self.hours or when.month not in self.months:
            return False
        day = when.day in self.days
        weekday = (when.isoweekday() % 7) in self.weekdays
        return (day or weekday) if self.either else (day and weekday)


def _field(text: str, low: int, high: int) -> frozenset:
    values = set()
    for part in text.split(","):
        step = 1
        if "/" in part:
            part, _, step_text = part.partition("/")
            if not _NUMBER.fullmatch(step_text) or int(step_text) < 1:
                raise TriggerError(f"cron の間隔が正しくありません: {text}")
            step = int(step_text)
        if part == "*":
            start, end = low, high
        elif "-" in part:
            first, _, last = part.partition("-")
            if not _NUMBER.fullmatch(first) or not _NUMBER.fullmatch(last):
                raise TriggerError(f"cron の範囲が正しくありません: {text}")
            start, end = int(first), int(last)
        elif _NUMBER.fullmatch(part):
            start = int(part)
            end = high if step > 1 else start  # 「3/6」は cron と同じく 3 から上限まで 6 ごと
        else:
            raise TriggerError(f"cron の値が正しくありません: {text}")
        if not low <= start <= end <= high:
            raise TriggerError(f"cron の値が範囲（{low}〜{high}）の外です: {text}")
        values.update(range(start, end + 1, step))
    return frozenset(values)


def parse(text: str) -> list[Trigger]:
    """MAIL_ARCHIVE_TRIGGERS を読む。書き間違いは TriggerError（何も起動しない）。"""
    triggers = []
    for entry in (e.strip() for e in text.split("|")):
        if not entry:
            continue
        job, sep, cron = (s.strip() for s in entry.partition("="))
        if not sep or not _NAME.match(job):
            raise TriggerError(f"ジョブの名前が正しくありません: {entry}")
        fields = cron.split()
        if len(fields) != 5:
            raise TriggerError(f"cron は「分 時 日 月 曜日」の 5 つで書いてください: {entry}")
        minutes, hours, days, months, weekdays = (_field(f, *r) for f, r in zip(fields, _RANGES))
        if minutes != {0}:
            raise TriggerError(f"毎時 0 分にしか動かないので、分は 0 にしてください: {entry}")
        triggers.append(
            Trigger(
                job=job,
                minutes=minutes,
                hours=hours,
                days=days,
                months=months,
                weekdays=frozenset(d % 7 for d in weekdays),
                # cron と同じく、日と曜日のどちらかが「*」で始まれば両方に合うときだけ、どちらも指定していれば
                # どちらかに合えば起動する（*/2 などの間隔はどちらでも効く）
                either=not (fields[2].startswith("*") or fields[4].startswith("*")),
            )
        )
    return triggers


def slot(now: datetime) -> datetime:
    """この回の時刻（日本時間の、いちばん近い 0 分）。起動は前後にずれうるので、30 分までのずれを丸める。"""
    return (now.astimezone(common.TOKYO) + timedelta(minutes=30)).replace(minute=0, second=0, microsecond=0)


def _now() -> datetime:
    return datetime.now(common.TOKYO)


def run() -> int:
    """予定のあるジョブを起動する。終了コード（すべて起動できたら 0）を返す。"""
    parent = os.environ.get("MAIL_ARCHIVE_JOBS_PARENT", "").strip()
    if not _PARENT.match(parent):
        print("MAIL_ARCHIVE_JOBS_PARENT（projects/<P>/locations/<R>）がありません", file=sys.stderr)
        return 1
    try:
        triggers = parse(os.environ.get("MAIL_ARCHIVE_TRIGGERS", ""))
    except TriggerError as e:
        print(f"MAIL_ARCHIVE_TRIGGERS を読めません: {e}", file=sys.stderr)
        return 1
    when = slot(_now())
    due = [t.job for t in triggers if t.due(when)]
    print(f"{when:%Y-%m-%d %H:%M} の予定: {', '.join(due) or 'なし'}")
    failed = 0
    for job in due:
        try:
            jobs.start_job(f"{parent}/jobs/{job}")
            print(f"{job}: 起動しました")
        except jobs.JobError as e:
            failed += 1
            print(f"{job}: {e}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(run())
