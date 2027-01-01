import { describe, expect, it } from 'vitest';
import { labelRanges } from '../src/pdf-book-splitter/labels.js';
import { pageLabelTexts } from '../src/pdf-book-merger/ordering.js';

describe('labelRanges（頁ごとの頁ラベルの文字を、頁ラベルの範囲に戻す）', () => {
  it('前置きの文字・算用数字・小文字のローマ数字の続く頁を、1 つの範囲にする', () => {
    const labels = ['表紙', '表紙', 'i', 'ii', 'iii', '1', '2', '3', '5', '2-1', '2-2', '付録', 'Appendix iv', 'civil', 'aiv'];
    const ranges = labelRanges(labels);
    expect(ranges).toEqual([
      { start: 0, style: null, prefix: '表紙', first: 1 },
      { start: 2, style: 'r', prefix: '', first: 1 },
      { start: 5, style: 'D', prefix: '', first: 1 },
      // 番号が飛んだら、新しい範囲。
      { start: 8, style: 'D', prefix: '', first: 5 },
      { start: 9, style: 'D', prefix: '2-', first: 1 },
      { start: 11, style: null, prefix: '付録', first: 1 },
      { start: 12, style: 'r', prefix: 'Appendix ', first: 4 },
      // ローマ数字として書き方の正しくないもの・言葉の続きは、前置きの文字だけ。
      { start: 13, style: null, prefix: 'civil', first: 1 },
      { start: 14, style: null, prefix: 'aiv', first: 1 },
    ]);
    // 範囲から頁ごとの文字に戻すと、元と同じ。
    expect(pageLabelTexts(ranges, labels.length)).toEqual(labels);
  });

  it('0 と、頭に 0 のある番号は、前置きの文字だけの頁ラベルにする（頁ラベルの番号では書けない）', () => {
    const labels = ['0', '007', '008', '2-03', '1'];
    const ranges = labelRanges(labels);
    expect(ranges).toEqual([
      { start: 0, style: null, prefix: '0', first: 1 },
      { start: 1, style: null, prefix: '007', first: 1 },
      { start: 2, style: null, prefix: '008', first: 1 },
      { start: 3, style: null, prefix: '2-03', first: 1 },
      { start: 4, style: 'D', prefix: '', first: 1 },
    ]);
    expect(pageLabelTexts(ranges, labels.length)).toEqual(labels);
  });

  it('頁ラベルの無い PDF は空', () => {
    expect(labelRanges(null)).toEqual([]);
    expect(labelRanges([])).toEqual([]);
  });

  it('ローマ数字は大きな数も読む', () => {
    expect(labelRanges(['mcmxcix', 'mm', 'mmii'])).toEqual([
      { start: 0, style: 'r', prefix: '', first: 1999 },
      { start: 2, style: 'r', prefix: '', first: 2002 },
    ]);
  });
});
