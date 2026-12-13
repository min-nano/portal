"""起動専用のジョブ（trigger_job.py）。表の読み方・時刻の合わせ方・起動の失敗を確かめる。"""

from datetime import UTC, datetime

import pytest

from app.mail_archive import jobs, trigger_job

PARENT = "projects/proj/locations/asia-northeast1"


def at(text):
    """日本時間の時刻（YYYY-MM-DD HH:MM）。"""
    return datetime.strptime(text, "%Y-%m-%d %H:%M").replace(tzinfo=trigger_job.common.TOKYO)


def test_a_weekly_entry_is_due_only_on_its_hour():
    [copy] = trigger_job.parse("mail-archive-copy=0 3 * * 1")
    assert copy.job == "mail-archive-copy"
    assert copy.due(at("2026-12-14 03:00"))  # 月曜
    assert not copy.due(at("2026-12-14 04:00"))
    assert not copy.due(at("2026-12-15 03:00"))  # 火曜


def test_lists_ranges_steps_and_sunday_as_seven():
    [entry] = trigger_job.parse("x=0 */6,1 * 1-3 7")
    assert entry.hours == {0, 1, 6, 12, 18}
    assert trigger_job.parse("x=0 3/6 * * *")[0].hours == {3, 9, 15, 21}
    assert entry.due(at("2027-01-03 06:00"))  # 日曜（7 は 0 と同じ）
    assert not entry.due(at("2027-04-04 06:00"))  # 月が範囲の外
    [daily] = trigger_job.parse("x=0 6 * * *")
    assert daily.due(at("2026-12-13 06:00")) and not daily.either


def test_day_and_weekday_together_match_either_like_cron():
    [entry] = trigger_job.parse("x=0 3 1 * 1")
    assert entry.due(at("2026-12-01 03:00"))  # 1 日（火曜）
    assert entry.due(at("2026-12-07 03:00"))  # 月曜
    assert not entry.due(at("2026-12-08 03:00"))
    [monthly] = trigger_job.parse("x=0 3 1 * *")
    assert monthly.due(at("2026-12-01 03:00")) and not monthly.due(at("2026-12-07 03:00"))
    [odd_mondays] = trigger_job.parse("x=0 3 */2 * 1")  # 「*」で始まる日は、曜日と両方に合うときだけ
    assert not odd_mondays.either
    assert odd_mondays.due(at("2026-12-21 03:00"))  # 21 日（奇数）の月曜
    assert not odd_mondays.due(at("2026-12-14 03:00")) and not odd_mondays.due(at("2026-12-01 03:00"))
    [every_other_day] = trigger_job.parse("x=0 3 */2 * *")
    assert every_other_day.due(at("2026-12-01 03:00")) and not every_other_day.due(at("2026-12-02 03:00"))


def test_several_entries_and_blank_parts():
    triggers = trigger_job.parse(" a=0 3 * * 1 | | b=0 6 * * * ")
    assert [t.job for t in triggers] == ["a", "b"]
    assert trigger_job.parse("") == []


@pytest.mark.parametrize(
    "text, message",
    [
        ("0 3 * * 1", "名前"),
        ("Copy=0 3 * * 1", "名前"),
        ("copy-=0 3 * * 1", "名前"),
        ("a=0 3 * *", "5 つ"),
        ("a=30 3 * * 1", "分は 0"),
        ("a=0 24 * * 1", "範囲"),
        ("a=0 3-1 * * 1", "範囲"),
        ("a=0 x * * 1", "値"),
        ("a=0 1-x * * 1", "範囲"),
        ("a=0 */0 * * 1", "間隔"),
        ("a=0 */x * * 1", "間隔"),
        ("a=0 ² * * 1", "値"),
        ("a=0 1-² * * 1", "範囲"),
        ("a=0 */² * * 1", "間隔"),
    ],
)
def test_mistakes_are_refused(text, message):
    with pytest.raises(trigger_job.TriggerError, match=message):
        trigger_job.parse(text)


def test_the_slot_is_the_nearest_hour_in_tokyo():
    late = datetime(2026, 12, 13, 18, 0, 42, tzinfo=UTC)  # 日本時間 14 日 3:00:42
    early = datetime(2026, 12, 13, 17, 59, 59, 800000, tzinfo=UTC)  # 2:59:59.8
    assert trigger_job.slot(late) == trigger_job.slot(early) == at("2026-12-14 03:00")


@pytest.fixture
def started(monkeypatch):
    calls = []

    def start(name):
        calls.append(name)
        if name.endswith("/broken"):
            raise jobs.JobError("ジョブを起動できませんでした（HTTP 403）。")

    monkeypatch.setattr(jobs, "start_job", start)
    monkeypatch.setenv("MAIL_ARCHIVE_JOBS_PARENT", PARENT)
    monkeypatch.setattr(trigger_job, "_now", lambda: at("2026-12-14 03:00"))
    return calls


def test_run_starts_the_jobs_that_are_due(started, monkeypatch, capsys):
    monkeypatch.setenv("MAIL_ARCHIVE_TRIGGERS", "mail-archive-copy=0 3 * * 1|other=0 6 * * *")
    assert trigger_job.run() == 0
    assert started == [f"{PARENT}/jobs/mail-archive-copy"]
    assert "mail-archive-copy: 起動しました" in capsys.readouterr().out


def test_run_with_nothing_due(started, monkeypatch, capsys):
    monkeypatch.setenv("MAIL_ARCHIVE_TRIGGERS", "other=0 6 * * *")
    assert trigger_job.run() == 0 and started == []
    assert "予定: なし" in capsys.readouterr().out


def test_a_failed_start_does_not_stop_the_rest(started, monkeypatch, capsys):
    monkeypatch.setenv("MAIL_ARCHIVE_TRIGGERS", "broken=0 3 * * *|mail-archive-copy=0 3 * * 1")
    assert trigger_job.run() == 1
    assert started == [f"{PARENT}/jobs/broken", f"{PARENT}/jobs/mail-archive-copy"]
    assert "HTTP 403" in capsys.readouterr().err


def test_run_refuses_a_bad_setup(started, monkeypatch, capsys):
    monkeypatch.setenv("MAIL_ARCHIVE_TRIGGERS", "a=30 3 * * 1")
    assert trigger_job.run() == 1 and started == []
    assert "読めません" in capsys.readouterr().err
    monkeypatch.setenv("MAIL_ARCHIVE_JOBS_PARENT", "proj")
    assert trigger_job.run() == 1 and started == []
    assert "MAIL_ARCHIVE_JOBS_PARENT" in capsys.readouterr().err


def test_now_is_in_tokyo():
    assert trigger_job._now().utcoffset() == at("2026-12-14 03:00").utcoffset()
