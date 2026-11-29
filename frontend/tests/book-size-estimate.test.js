import { describe, expect, it } from 'vitest';
import { compareToLimit, DEFAULT_LIMIT_MB, MEGABYTE, pageByteEstimates, parseLimit } from '../src/pdf-book-merger/size-estimate.js';

describe('pageByteEstimates（頁ごとの大きさの見積もり）', () => {
  it('JPEG の大きさに、ファイルの残りを頁の数で割った分を足す（JPEG の無い頁は残りの分だけ）', () => {
    const jpeg = (n) => ({ jpeg: new Uint8Array(n) });
    const scans = [{ images: [jpeg(300), jpeg(100)] }, null, { images: [] }, undefined];
    // 残り 1000 - 400 = 600 を 4 頁で割る。
    expect(pageByteEstimates(1000, scans, 4)).toEqual([550, 150, 150, 150]);
  });

  it('何頁も同じ画像を使っていれば、最初に使う頁でだけ数える（結合しても 1 度だけ写る）', () => {
    const shared = new Uint8Array(600);
    const scans = [{ images: [{ jpeg: shared }] }, { images: [{ jpeg: shared }] }, { images: [{ jpeg: shared }] }];
    // 残り 1000 - 600 = 400 を 4 頁で割る。
    expect(pageByteEstimates(1000, [...scans, null], 4)).toEqual([700, 100, 100, 100]);
  });

  it('JPEG の和がファイルより大きくても、残りは 0 とする。頁の無いファイルは空', () => {
    expect(pageByteEstimates(100, [{ images: [{ jpeg: new Uint8Array(300) }] }], 1)).toEqual([300]);
    expect(pageByteEstimates(100, [], 0)).toEqual([]);
  });
});

describe('compareToLimit（上限の目安と比べる）', () => {
  it('割合・超えたか・上限の目安に収めるのに要るファイルの数を返す', () => {
    expect(compareToLimit(20 * MEGABYTE, 40)).toEqual({ ratio: 0.5, over: false, percent: 50, parts: 1 });
    expect(compareToLimit(40 * MEGABYTE, 40)).toEqual({ ratio: 1, over: false, percent: 100, parts: 1 });
    expect(compareToLimit(100 * MEGABYTE, 40)).toEqual({ ratio: 2.5, over: true, percent: 250, parts: 3 });
    expect(compareToLimit(0, 40).parts).toBe(1);
    // 超えていれば、百分率は切り上げる（100% と出しながら超えたと知らせない）。
    expect(compareToLimit(40.1 * MEGABYTE, 40)).toMatchObject({ over: true, percent: 101 });
    expect(compareToLimit(39.9 * MEGABYTE, 40)).toMatchObject({ over: false, percent: 100 });
  });
});

describe('parseLimit（入力された上限の目安）', () => {
  it('正の数ならその数、それ以外は既定の 40 MB', () => {
    expect(DEFAULT_LIMIT_MB).toBe(40);
    expect(parseLimit(' 25 ')).toBe(25);
    expect(parseLimit('1.5')).toBe(1.5);
    expect(parseLimit('')).toBe(40);
    expect(parseLimit('0')).toBe(40);
    expect(parseLimit('-3')).toBe(40);
    expect(parseLimit('abc')).toBe(40);
  });
});
