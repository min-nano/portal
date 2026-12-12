// @vitest-environment jsdom
//
// 読み取りの設定の値の計算と、ツールが使う名前（remote-inspection-mail/variables.js）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readInspectionPage } from '../src/remote-inspection-mail/page-reading.js';
import { parseReadingRules } from '../src/remote-inspection-mail/reading-rules.js';
import {
  DEFAULT_MINUTES,
  computeValues,
  meetingTimes,
  recipientsOf,
  valueOf,
} from '../src/remote-inspection-mail/variables.js';

const TODAY = new Date(2026, 11, 1);
const { rules: RULES } = parseReadingRules(
  readFileSync(resolve('tests/fixtures/inspection-rules.txt'), 'utf8')
);
const { values: READ } = readInspectionPage(
  readFileSync(resolve('tests/fixtures/inspection-page.html'), 'utf8'),
  { rules: RULES, today: TODAY }
);
const rulesOf = (text) => parseReadingRules(text).rules;

describe('見本のページと読み取りの設定', () => {
  const { values, missing } = computeValues(RULES, READ, { today: TODAY });

  it('済んでいない最初の工程を選び、そこから検査種別・会議の開始を計算する', () => {
    expect(values.get('対象工程')).toBe(values.get('工程')[2]);
    expect(values.get('検査種別')).toBe('躯体');
    expect(values.get('会議開始日時')).toBe('2026-12-04 10:30');
    expect(missing).toEqual([]);
  });

  it('宛名と宛先は連絡欄から。会議の長さは設定の既定値', () => {
    expect(values.get('宛名')).toBe('見本 花子');
    expect(values.get('宛先')).toEqual(['hanako@example.com']);
    expect(values.get('会議の長さ')).toBe('30');
    expect(meetingTimes(values)).toEqual({ start: '2026-12-04 10:30', end: '2026-12-04 11:00', minutes: 30 });
    expect(recipientsOf(values)).toEqual({
      to: ['hanako@example.com'],
      cc: ['first@example.com', 'HANAKO@example.com', 'tenth@example.com'],
    });
  });

  it('手で直した値は、読んだ・計算した値の代わりに使い、それを使う計算にも反映する', () => {
    const overrides = new Map([
      ['対象工程', READ.get('工程')[1]],
      ['物件名', '手で直した名前'],
    ]);
    const changed = computeValues(RULES, READ, { overrides, today: TODAY }).values;
    expect(changed.get('物件名')).toBe('手で直した名前');
    expect(changed.get('検査種別')).toBe('配筋');
    expect(changed.get('会議開始日時')).toBe('2026-11-05 14:30');
  });
});

describe('計算', () => {
  it('ページを読む前は、読み取りの行は無い（配列は空）。既定の基準日は今日', () => {
    const { values } = computeValues(rulesOf('a：見出し\nb[]：css:p\nc = a または "既定"'), new Map());
    expect(Object.fromEntries(values)).toEqual({ a: null, b: [], c: '既定' });
  });

  it('同じ名前の読み取りの行は最初の値。計算の行で上書きできる', () => {
    const rules = rulesOf('a：x\na：y\na = a または "既定"');
    expect(computeValues(rules, new Map([['a', '読んだ']])).values.get('a')).toBe('読んだ');
    expect(computeValues(rules, new Map()).values.get('a')).toBe('既定');
  });

  it('配列の名前は配列に、型を付けた計算は型にそろえる', () => {
    const { values } = computeValues(rulesOf('a[] = "x"\nb[] = 無い名前\nc = "1時間"：分'), new Map());
    expect(values.get('a')).toEqual(['x']);
    expect(values.get('b')).toEqual([]);
    expect(values.get('c')).toBe('60');
  });

  it('どこにも無い名前を集める。ツールが使う名前・手で入れた名前は無いとしない', () => {
    const rules = rulesOf('a = 無い名前 または 宛先 または 立会者');
    const { values, missing } = computeValues(rules, new Map(), { overrides: new Map([['立会者', '見本']]) });
    expect(missing).toEqual(['無い名前']);
    expect(values.get('a')).toBe('見本');
  });
});

describe('ツールが使う名前', () => {
  it('読み取りの設定に無ければ、手で入れた値', () => {
    const overrides = new Map([['宛先', ['a@example.com']]]);
    expect(valueOf('宛先', new Map(), overrides)).toEqual(['a@example.com']);
    expect(valueOf('CC', new Map())).toBeNull();
    expect(recipientsOf(new Map(), overrides)).toEqual({ to: ['a@example.com'], cc: [] });
    expect(recipientsOf(new Map([['宛先', 'b@example.com']]))).toEqual({ to: ['b@example.com'], cc: [] });
  });

  it('会議の長さは、手で直したもの → 開始と終了の差 → 設定の長さ → 既定の順', () => {
    const start = '2026-12-04 10:00';
    const values = new Map([
      ['会議開始日時', start],
      ['会議終了日時', '2026-12-04 11:30'],
      ['会議の長さ', '45'],
    ]);
    expect(meetingTimes(values, new Map([['会議の長さ', '20']])).minutes).toBe(20);
    expect(meetingTimes(values).minutes).toBe(90);
    expect(meetingTimes(new Map([['会議開始日時', start], ['会議の長さ', '45']]))).toEqual({
      start,
      end: '2026-12-04 10:45',
      minutes: 45,
    });
    expect(meetingTimes(new Map([['会議開始日時', start]])).minutes).toBe(DEFAULT_MINUTES);
    // 手で消した長さ（空）は使わない。
    expect(meetingTimes(new Map([['会議開始日時', start]]), new Map([['会議の長さ', null]])).minutes).toBe(60);
    expect(meetingTimes(new Map())).toEqual({ start: null, end: null, minutes: 60 });
  });
});
