// 会議の予定に残す画面の入力内容（remote-inspection-mail/saved-inputs.js）。

import { describe, expect, it } from 'vitest';
import { eventSlot, parseInputs, serializeInputs } from '../src/remote-inspection-mail/saved-inputs.js';

describe('入力内容', () => {
  it('読んだ値と手で直した値を、文字にして戻せる', () => {
    const read = new Map([
      ['物件名', '見本邸'],
      ['工程', [{ 名前: '第1回', 日時: '2026-12-04 10:30' }]],
    ]);
    const overrides = new Map([['宛先', ['a@example.com']]]);
    const text = serializeInputs({ pageName: 'p.html', read, overrides });
    expect(parseInputs(text)).toEqual({ pageName: 'p.html', read, overrides });
    expect(parseInputs(serializeInputs({ read, overrides })).pageName).toBe('');
  });

  it.each([
    ['壊れた文字', '{'],
    ['知らない版', '{"v":2,"read":[],"overrides":[]}'],
    ['並びでない', '{"v":1,"read":{},"overrides":[]}'],
    ['名前が文字でない', '{"v":1,"read":[[1,"x"]],"overrides":[]}'],
    ['組でない', '{"v":1,"read":[],"overrides":[["a"]]}'],
    ['null', 'null'],
  ])('読めないもの（%s）は null', (_, text) => {
    expect(parseInputs(text)).toBeNull();
  });

  it('ファイル名が文字でなければ空', () => {
    expect(parseInputs('{"v":1,"page":3,"read":[],"overrides":[]}').pageName).toBe('');
  });
});

describe('予定の日時', () => {
  it('開始と長さ（分）にする', () => {
    expect(eventSlot('2026-12-16T13:00:00', '2026-12-16T14:30:00')).toEqual({
      start: '2026-12-16 13:00',
      minutes: '90',
    });
    // 日をまたいでも。
    expect(eventSlot('2026-12-16T23:30:00', '2026-12-17T00:15:00').minutes).toBe('45');
  });

  it('終わりが無い・前なら長さは null。開始が読めなければ null', () => {
    expect(eventSlot('2026-12-16T13:00:00', '')).toEqual({ start: '2026-12-16 13:00', minutes: null });
    expect(eventSlot('2026-12-16T13:00:00', '2026-12-16T12:00:00').minutes).toBeNull();
    expect(eventSlot('', '2026-12-16T12:00:00')).toBeNull();
    expect(eventSlot(undefined, undefined)).toBeNull();
  });
});
