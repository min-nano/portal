// PDF を、手で決めた位置でいくつかのファイルに分けるときの計算（分けたファイルの頁の範囲・
// 名前・頁ラベル・大きさの上限）。
//
// 大きすぎる PDF は、スマートフォンでは開くのも送るのも重く、Google ドライブでは中身が
// 検索の索引に入らないことがある（およそ 50 MB 超）。分ける位置は画面で手で決め、ここでは
// 1 ファイルの上限（大きさ・頁数）を超えるファイルを知らせるだけにする。
//
// DOM には触らない（テストで縛るため）。

import { sanitizeFileName } from '../pdf-file-ops.js';

/** 1 MB（上限の大きさは MB で入れる）。 */
export const MEGABYTE = 1024 * 1024;

/**
 * 上限の既定。大きさは 40 MB、頁数は上限なし（null）。Google ドライブは約 50 MB を超える
 * PDF の中身を検索の索引に入れないので、余裕を見て 40 MB にする。
 */
export const DEFAULT_LIMITS = { megabytes: 40, pages: null };

/**
 * 頁の数・大きさが上限を超えるか（1 頁だけなら、分けようが無いので超えないとする）。
 *
 * @param {number} pages
 * @param {number} bytes
 * @param {{megabytes:number|null, pages:number|null}} limits
 */
export function overLimit(pages, bytes, limits) {
  if (pages <= 1) return false;
  return Boolean((limits.pages && pages > limits.pages) || (limits.megabytes && bytes > limits.megabytes * MEGABYTE));
}

/**
 * 分ける位置から、ファイルごとの頁の範囲を作る。
 *
 * @param {number} count 頁の数
 * @param {number[]} starts 新しいファイルを始める頁の位置（小さい順）
 * @returns {{start:number, end:number}[]} end は含まない
 */
export function splitRanges(count, starts) {
  const bounds = [0, ...starts, count];
  return bounds.slice(0, -1).map((start, k) => ({ start, end: bounds[k + 1] }));
}

/** ファイルの名前の長さの上限（UTF-8 のバイト。255 に少し余裕を持たせる）。 */
const NAME_BYTES = 240;

/**
 * 分けたファイルの名前。「猫.pdf」を 3 つに分けるなら「猫_1.pdf」〜「猫_3.pdf」
 * （10 以上に分けるなら「猫_01.pdf」のように桁を揃え、名前の順に並ぶようにする）。
 * 長すぎる名前は、元の名前を短くする（多くのファイルシステムは UTF-8 で 255 バイトまで）。
 *
 * @param {string} name 1 冊ぶんの名前（.pdf 付き）
 * @param {number} index 何番目か（0 から）
 * @param {number} count いくつに分けるか
 */
export function partFileName(name, index, count) {
  if (count <= 1) return name;
  const number = String(index + 1).padStart(String(count).length, '0');
  const bytes = (text) => new TextEncoder().encode(text).length;
  let stem = name.replace(/\.pdf$/i, '');
  let chars = Array.from(stem);
  while (chars.length > 1 && bytes(`${stem}_${number}.pdf`) > NAME_BYTES) {
    chars = chars.slice(0, -1);
    // 元の名前は sanitizeFileName を通してあるので、頭の字は点・空白でなく、切っても空にならない。
    stem = sanitizeFileName(chars.join(''));
  }
  return `${stem}_${number}.pdf`;
}

/**
 * 1 冊ぶんの頁ラベルの範囲（labels.js の labelRanges）から、分けたファイルの分を切り出す。
 * 分けたファイルでも、ビューアーには本の頁番号が出る。
 *
 * @param {{start:number, style:string|null, prefix:string, first:number}[]} ranges
 * @param {number} start
 * @param {number} end 含まない
 */
export function sliceLabelRanges(ranges, start, end) {
  const sliced = [];
  ranges.forEach((range, k) => {
    const next = k + 1 < ranges.length ? ranges[k + 1].start : Infinity;
    if (next <= start || range.start >= end) return;
    const from = Math.max(range.start, start);
    sliced.push({ ...range, start: from - start, first: range.first + (from - range.start) });
  });
  return sliced;
}

/**
 * start〜end（end は含まない。2 頁以上）のファイルを 2 つに分ける位置（「このファイルを 2 つに
 * 分ける」）。前のファイルの大きさが、全体の半分にいちばん近くなる位置（同じなら前の方）。
 * 上限に収めるために分けるので、頁の数ではなく大きさで半分にする。
 *
 * @param {number[]} bytes 頁ごとの大きさの見積もり
 * @param {number} start
 * @param {number} end
 */
export function middleCut(bytes, start, end) {
  const total = bytes.slice(start, end).reduce((sum, size) => sum + size, 0);
  let best = start + 1;
  let bestGap = Infinity;
  let before = 0;
  for (let index = start + 1; index < end; index++) {
    before += bytes[index - 1];
    const gap = Math.abs(before - total / 2);
    if (gap < bestGap) {
      best = index;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * 「分ける位置」の欄に入れた文字（新しいファイルを始める頁が、PDF の何枚目か）を、頁の位置
 * （0 から）の並びにする。区切りはカンマ・読点・空白のどれでもよい（全角の数字・カンマも読む）。
 * 1 枚目からは分けようがなく、無い頁からも分けられないので、2〜count 枚目の整数のほかは
 * 読めないもの（invalid）として返す。重なりは 1 つにし、小さい順に並べる。
 *
 * @param {string} text
 * @param {number} count 頁の数
 * @returns {{starts:number[], invalid:string[]}}
 */
export function parseCuts(text, count) {
  const words = String(text)
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .split(/[\s,、，]+/)
    .filter(Boolean);
  const invalid = words.filter((word) => !/^\d+$/.test(word) || Number(word) < 2 || Number(word) > count);
  const starts = [...new Set(words.filter((word) => !invalid.includes(word)).map((word) => Number(word) - 1))];
  return { starts: starts.sort((a, b) => a - b), invalid };
}

/**
 * 上限（大きさ・頁数）に収まるように、前から機械的に分ける位置（読み込み直後の分け方と
 * 「上限で分け直す」）。前から頁を詰めていき、次の頁を足すと上限を超えるところで次のファイルに
 * する（章などの区切りは見ない）。1 頁だけで上限を超える頁は、その頁だけのファイルにする。
 * 上限が無ければ分けない。
 *
 * @param {number[]} bytes 頁ごとの大きさの見積もり
 * @param {{megabytes:number|null, pages:number|null}} limits
 * @returns {number[]} 新しいファイルを始める頁の位置（小さい順）
 */
export function limitCuts(bytes, limits) {
  const starts = [];
  let start = 0;
  let size = 0;
  bytes.forEach((page, index) => {
    if (index > start && overLimit(index - start + 1, size + page, limits)) {
      starts.push(index);
      start = index;
      size = 0;
    }
    size += page;
  });
  return starts;
}
