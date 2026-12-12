// Teams 会議の予定の時刻（remote-inspection-mail/teams.js）。
//
// 会議そのものはバックエンドが作る（backend/tests/test_microsoft_graph.py）。

import { describe, expect, it } from 'vitest';
import { TeamsError, eventTimes } from '../src/remote-inspection-mail/teams.js';

describe('予定の時刻', () => {
  it('日付・開始時刻・長さから、時間帯なしの開始と終了', () => {
    expect(eventTimes('2026-12-31', '23:30', 60)).toEqual({
      start: '2026-12-31T23:30:00',
      end: '2027-01-01T00:30:00',
    });
  });

  it('足りなければ、入れてもらう', () => {
    expect(() => eventTimes('', '10:00', 60)).toThrow(TeamsError);
    expect(() => eventTimes('2026-12-01', '', 60)).toThrow(TeamsError);
    expect(() => eventTimes('2026-12-01', '10:00', 0)).toThrow(/時間/);
  });
});

