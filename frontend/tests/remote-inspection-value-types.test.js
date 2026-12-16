// 読み取りの設定と雛形で扱う値の型（remote-inspection-mail/value-types.js）。

import { describe, expect, it } from 'vitest';
import {
  addMinutesToDateTime,
  displayValue,
  formatDateTime,
  joinInputDateTime,
  minutesBetween,
  parseDateTime,
  parseMinutes,
  splitDateTime,
  toText,
  toType,
} from '../src/remote-inspection-mail/value-types.js';

const TODAY = new Date(2026, 11, 1);

describe('日時', () => {
  it('年のある日時（/・-・年月日、T や曜日をはさんだ時刻）', () => {
    expect(parseDateTime('2026/12/4 10:30', TODAY)).toBe('2026-12-04 10:30');
    expect(parseDateTime('2026-12-04T09:05', TODAY)).toBe('2026-12-04 09:05');
    expect(parseDateTime('2026年12月4日（金） 10時30分', TODAY)).toBe('2026-12-04 10:30');
    expect(parseDateTime('予定 2026/10/01', TODAY)).toBe('2026-10-01');
  });

  it('年の無い日時（全角まじり）。年は基準日にいちばん近い年', () => {
    expect(parseDateTime('躯体検査：１２/４（金）１０：３０', TODAY)).toBe('2026-12-04 10:30');
    expect(parseDateTime('1/10 9:00', TODAY)).toBe('2027-01-10 09:00');
    expect(parseDateTime('12月20日', new Date(2027, 0, 5))).toBe('2026-12-20');
    expect(parseDateTime('6/1', TODAY)).toBe('2026-06-01');
  });

  it('分の無い「10時」・「9時半」・「10時5分」も時刻として読む。「2時間」は時刻ではない', () => {
    expect(parseDateTime('配筋検査：12/4（金）10時～', TODAY)).toBe('2026-12-04 10:00');
    expect(parseDateTime('12/4 9時半', TODAY)).toBe('2026-12-04 09:30');
    expect(parseDateTime('12/4 10時5分', TODAY)).toBe('2026-12-04 10:05');
    expect(parseDateTime('12/4 10時30', TODAY)).toBe('2026-12-04 10:30');
    expect(parseDateTime('12/4 10時2棟続けて', TODAY)).toBe('2026-12-04 10:00');
    expect(parseDateTime('12/4 2時間ほど', TODAY)).toBe('2026-12-04');
  });

  it('ありえない日付は飛ばして次を探す。ありえない時刻は時刻なし', () => {
    expect(parseDateTime('2026/13/40 と 2026/12/5', TODAY)).toBe('2026-12-05');
    expect(parseDateTime('2/30 のあと 3/1', TODAY)).toBe('2027-03-01');
    expect(parseDateTime('2026/12/4 25:00', TODAY)).toBe('2026-12-04');
  });

  it('日時が無ければ null。既定の基準日は今日', () => {
    expect(parseDateTime('なし', TODAY)).toBeNull();
    expect(parseDateTime(null, TODAY)).toBeNull();
    expect(parseDateTime('2020/1/2 3:04')).toBe('2020-01-02 03:04');
  });

  it('分けたり、入力欄の値から作ったり、分を足したり、差を出したりする', () => {
    expect(splitDateTime('2026-12-04 10:30')).toEqual({ date: '2026-12-04', time: '10:30' });
    expect(splitDateTime('2026-12-04')).toEqual({ date: '2026-12-04', time: '' });
    expect(splitDateTime('12/4')).toBeNull();
    expect(splitDateTime(null)).toBeNull();
    expect(joinInputDateTime('2026-12-04', '10:30')).toBe('2026-12-04 10:30');
    expect(joinInputDateTime('2026-12-04', '')).toBe('2026-12-04');
    expect(joinInputDateTime('', '10:30')).toBeNull();
    expect(joinInputDateTime(undefined, undefined)).toBeNull();
    expect(addMinutesToDateTime('2026-12-31 23:30', 60)).toBe('2027-01-01 00:30');
    expect(addMinutesToDateTime('2026-12-04', 60)).toBeNull();
    expect(addMinutesToDateTime('2026-12-04 10:00', NaN)).toBeNull();
    expect(minutesBetween('2026-12-04 10:00', '2026-12-04 11:30')).toBe(90);
    expect(minutesBetween('2026-12-04 10:00', '2026-12-04')).toBeNull();
    expect(minutesBetween(null, '2026-12-04 11:30')).toBeNull();
  });
});

describe('分', () => {
  it('数・時間と分・時:分', () => {
    expect(parseMinutes('90')).toBe('90');
    expect(parseMinutes('１時間３０分')).toBe('90');
    expect(parseMinutes('2時間')).toBe('120');
    expect(parseMinutes('30分')).toBe('30');
    expect(parseMinutes('1:30')).toBe('90');
  });

  it('読めなければ null', () => {
    expect(parseMinutes('')).toBeNull();
    expect(parseMinutes('しばらく')).toBeNull();
    expect(parseMinutes(undefined)).toBeNull();
  });
});

describe('文字と型', () => {
  it('文字にする（配列は「、」でつなぎ、無い・要素は空）', () => {
    expect(toText(null)).toBe('');
    expect(toText(undefined)).toBe('');
    expect(toText(['a', null, 'b'])).toBe('a、b');
    expect(toText({ 名前: 'x' })).toBe('');
    expect(toText(3)).toBe('3');
  });

  it('型にそろえる（配列は要素ごと。無い・要素はそのまま）', () => {
    expect(toType(' x ', '文字')).toBe('x');
    expect(toType(' x ', null)).toBe('x');
    expect(toType('2026/12/4 10:30', '日時', TODAY)).toBe('2026-12-04 10:30');
    expect(toType('1:00', '分')).toBe('60');
    expect(toType(['90', '1時間'], '分')).toEqual(['90', '60']);
    expect(toType(null, '日時')).toBeNull();
    const record = { 名前: 'a' };
    expect(toType(record, '文字')).toBe(record);
    expect(toType('12/4', '日時')).toMatch(/^\d{4}-12-04$/);
  });
});

describe('日時の形', () => {
  const value = '2026-12-29 09:05';

  it('記号を当てはめ、ほかの文字はそのまま', () => {
    expect(formatDateTime('M/D(曜) H:mm〜', value)).toBe('12/29(火) 9:05〜');
    expect(formatDateTime('YYYY年MM月DD日 HH時mm分', value)).toBe('2026年12月29日 09時05分');
    expect(formatDateTime('M月D日', '2026-12-29')).toBe('12月29日');
    expect(formatDateTime('〜', null)).toBe('〜');
  });

  it('形が使う日付や時刻が無ければ空', () => {
    expect(formatDateTime('M/D H:mm', '2026-12-29')).toBe('');
    expect(formatDateTime('M/D', null)).toBe('');
    expect(formatDateTime('M/D', 'あした')).toBe('');
  });

  it('形を書かないときの見え方', () => {
    expect(displayValue(value)).toBe('12月29日（火） 09:05');
    expect(displayValue('2026-12-29')).toBe('12月29日（火）');
    expect(displayValue(['a', 'b'])).toBe('a、b');
    expect(displayValue(null)).toBe('');
  });
});
