// PDF 分割ツール: 分けたファイルの頁の範囲・名前・頁ラベル・上限と、分ける位置の読み方（split.js）。

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  limitCuts,
  MEGABYTE,
  middleCut,
  overLimit,
  parseCuts,
  partFileName,
  sliceLabelRanges,
  splitRanges,
} from '../src/pdf-book-splitter/split.js';

describe('overLimit', () => {
  it('大きさ・頁数のどちらかが上限を超えれば超える（1 頁だけなら超えないとする。上限が無ければ超えない）', () => {
    expect(DEFAULT_LIMITS).toEqual({ megabytes: 40, pages: null });
    expect(overLimit(2, 41 * MEGABYTE, DEFAULT_LIMITS)).toBe(true);
    expect(overLimit(2, 40 * MEGABYTE, DEFAULT_LIMITS)).toBe(false);
    expect(overLimit(1, 100 * MEGABYTE, DEFAULT_LIMITS)).toBe(false);
    expect(overLimit(6, 0, { megabytes: null, pages: 5 })).toBe(true);
    expect(overLimit(5, 0, { megabytes: null, pages: 5 })).toBe(false);
    expect(overLimit(500, 500 * MEGABYTE, { megabytes: null, pages: null })).toBe(false);
  });
});

describe('splitRanges / partFileName', () => {
  it('分ける位置から頁の範囲を作る', () => {
    expect(splitRanges(10, [])).toEqual([{ start: 0, end: 10 }]);
    expect(splitRanges(10, [3, 7])).toEqual([
      { start: 0, end: 3 },
      { start: 3, end: 7 },
      { start: 7, end: 10 },
    ]);
  });

  it('分けたファイルには番号を付け、10 以上なら桁を揃える', () => {
    expect(partFileName('猫.pdf', 0, 1)).toBe('猫.pdf');
    expect(partFileName('猫.pdf', 1, 3)).toBe('猫_2.pdf');
    expect(partFileName('猫.PDF', 0, 12)).toBe('猫_01.pdf');
    expect(partFileName('猫.pdf', 11, 12)).toBe('猫_12.pdf');
  });

  it('名前が長すぎる（UTF-8 で 240 バイトを超える）ときは、元の名前を短くする', () => {
    // あ 80 字 = 240 バイトに「_2.pdf」で 246 バイト。
    expect(partFileName(`${'あ'.repeat(80)}.pdf`, 1, 3)).toBe(`${'あ'.repeat(78)}_2.pdf`);
    // 切ったところの終わりの点・空白は除く。
    expect(partFileName(`${'b'.repeat(233)} .x.pdf`, 0, 3)).toBe(`${'b'.repeat(233)}_1.pdf`);
  });
});

describe('sliceLabelRanges', () => {
  it('分けたファイルの分の頁ラベルの範囲を、そのファイルの頁から数え直して切り出す', () => {
    // 表紙・i〜ii・1〜6・裏表紙（10 頁）。
    const ranges = [
      { start: 0, style: null, prefix: '表紙', first: 1 },
      { start: 1, style: 'r', prefix: '', first: 1 },
      { start: 3, style: 'D', prefix: '', first: 1 },
      { start: 9, style: null, prefix: '裏表紙', first: 1 },
    ];
    expect(sliceLabelRanges(ranges, 0, 2)).toEqual([
      { start: 0, style: null, prefix: '表紙', first: 1 },
      { start: 1, style: 'r', prefix: '', first: 1 },
    ]);
    expect(sliceLabelRanges(ranges, 2, 5)).toEqual([
      { start: 0, style: 'r', prefix: '', first: 2 },
      { start: 1, style: 'D', prefix: '', first: 1 },
    ]);
    expect(sliceLabelRanges(ranges, 5, 10)).toEqual([
      { start: 0, style: 'D', prefix: '', first: 3 },
      { start: 4, style: null, prefix: '裏表紙', first: 1 },
    ]);
    expect(sliceLabelRanges([], 0, 3)).toEqual([]);
  });
});

describe('middleCut（このファイルを 2 つに分ける）', () => {
  it('前のファイルの大きさが、全体の半分にいちばん近くなる位置（同じなら前の方）', () => {
    expect(middleCut([1, 1, 1, 1], 0, 4)).toBe(2);
    expect(middleCut([1, 1, 1], 0, 3)).toBe(1);
    // 前の頁が大きければ、前で分ける。
    expect(middleCut([10, 1, 1, 1, 1, 1], 0, 6)).toBe(1);
    // まとまりの中だけで数える（前後の頁は見ない）。
    expect(middleCut([100, 1, 1, 1, 1, 100], 1, 5)).toBe(3);
    // 2 頁なら、その間。
    expect(middleCut([5, 1], 0, 2)).toBe(1);
  });
});

describe('parseCuts（「分ける位置」の欄）', () => {
  it('何枚目かの番号を、頁の位置（0 から）にする。区切りはカンマ・読点・空白、全角も読む', () => {
    expect(parseCuts('', 10)).toEqual({ starts: [], invalid: [] });
    expect(parseCuts(' 5, 3 、８，3\n10 ', 10)).toEqual({ starts: [2, 4, 7, 9], invalid: [] });
  });

  it('1 枚目・無い頁・整数でないものは、読めないものとして返す', () => {
    expect(parseCuts('1 2 11 3.5 x -4 4', 10)).toEqual({ starts: [1, 3], invalid: ['1', '11', '3.5', 'x', '-4'] });
  });
});

describe('limitCuts（上限に収まるように前から分ける）', () => {
  const MB = MEGABYTE;

  it('次の頁を足すと上限を超えるところで分ける（1 頁で超える頁は、その頁だけ）', () => {
    expect(limitCuts([10 * MB, 20 * MB, 10 * MB, 5 * MB, 50 * MB, 1 * MB], DEFAULT_LIMITS)).toEqual([3, 4, 5]);
    expect(limitCuts([10 * MB, 20 * MB, 10 * MB], DEFAULT_LIMITS)).toEqual([]);
    expect(limitCuts([], DEFAULT_LIMITS)).toEqual([]);
  });

  it('頁数の上限でも分け、上限が無ければ分けない', () => {
    expect(limitCuts([1, 1, 1, 1, 1], { megabytes: null, pages: 2 })).toEqual([2, 4]);
    expect(limitCuts([MB, MB, 40 * MB], { megabytes: 40, pages: 2 })).toEqual([2]);
    expect(limitCuts([100 * MB, 100 * MB], { megabytes: null, pages: null })).toEqual([]);
  });
});
