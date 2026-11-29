// 分ける PDF の頁ラベル（ビューアーに出る頁番号）を、分けたファイルに書き込む形に戻す。
//
// pdf.js は頁ラベルを頁ごとの文字（「表紙」「iii」「12」など）で返す。分けたファイルにも同じ
// 頁ラベルを付けたいが、pdf-lib は頁を写すときに頁ラベルを写さないので、頁ごとの文字を、
// 頁ラベルの範囲（その頁から、前置きの文字・番号の書き方・最初の番号。merge.js の setPageLabels の
// 形）に戻す。番号は算用数字と小文字のローマ数字だけを読み、ほかは前置きの文字だけの範囲にする
// （同じ文字の頁が続けば 1 つの範囲。0 と頭に 0 のある番号も）。範囲は、そのファイルの頁に切り出して書く（split.js の
// sliceLabelRanges）。
//
// DOM には触らない（テストで縛るため）。

const ROMAN = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };

/** 小文字のローマ数字（ivxlcdm の並び）の値（書き方の正しくないものは null）。 */
function romanValue(text) {
  let total = 0;
  for (let k = 0; k < text.length; k++) {
    const value = ROMAN[text[k]];
    const next = ROMAN[text[k + 1]] ?? 0;
    total += value < next ? -value : value;
  }
  return toRoman(total) === text ? total : null;
}

/** 数をローマ数字（小文字）にする（読み返して、書き方の正しいものだけを数とみなすため）。 */
function toRoman(number) {
  const table = [
    [1000, 'm'],
    [900, 'cm'],
    [500, 'd'],
    [400, 'cd'],
    [100, 'c'],
    [90, 'xc'],
    [50, 'l'],
    [40, 'xl'],
    [10, 'x'],
    [9, 'ix'],
    [5, 'v'],
    [4, 'iv'],
    [1, 'i'],
  ];
  let rest = number;
  let text = '';
  for (const [value, digits] of table) {
    while (rest >= value) {
      text += digits;
      rest -= value;
    }
  }
  return text;
}

/** 頁ラベルの文字を、前置きの文字・番号の書き方（D・r・無し）・番号に分ける。 */
function parseLabel(label) {
  // 前置きは短い方から試すので、番号は終わりの数字すべてになる。
  // 0 と、頭に 0 のある番号（「007」）は、頁ラベルの番号の書き方（1 から、頭の 0 を付けない）で書けないので、
  // 前置きの文字だけの頁ラベルにする。
  const decimal = label.match(/^(.*?)([1-9]\d*)$/);
  if (decimal && !/\d$/.test(decimal[1])) return { prefix: decimal[1], style: 'D', number: Number(decimal[2]) };
  const roman = label.match(/^(.*?)([ivxlcdm]+)$/);
  const value = roman ? romanValue(roman[2]) : null;
  if (value !== null && !/[a-z]$/i.test(roman[1])) return { prefix: roman[1], style: 'r', number: value };
  return { prefix: label, style: null, number: null };
}

/**
 * 頁ごとの頁ラベルの文字を、頁ラベルの範囲に戻す。頁ラベルの無い PDF（null）は空。
 *
 * @param {string[]|null} labels pdf.js の getPageLabels
 * @returns {{start:number, style:string|null, prefix:string, first:number}[]}
 */
export function labelRanges(labels) {
  if (!labels) return [];
  const ranges = [];
  let last = null;
  labels.forEach((label, index) => {
    const { prefix, style, number } = parseLabel(label);
    const continues =
      last &&
      last.prefix === prefix &&
      last.style === style &&
      (style ? number === last.first + (index - last.start) : true);
    if (continues) return;
    last = { start: index, style, prefix, first: style ? number : 1 };
    ranges.push(last);
  });
  return ranges;
}
