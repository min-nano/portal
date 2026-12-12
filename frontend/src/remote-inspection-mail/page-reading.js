// 委託元のシステムの画面（保存したページの HTML）から、読み取りの設定の「読み取りの行」の
// 値を拾う。
//
// どこに何があるか（見出しの文言・CSS セレクタ）は、読み取りの設定（Drive の Google
// ドキュメント。reading-rules.js）に書く。委託元のシステムの画面の作りを公開リポジトリに
// 載せないためで、ここにあるのは読み方の仕組みだけ。
//
//   - 見出し（文字・正規表現）: その見出しのセルを探し、同じ行の次のセルを読む
//   - CSS セレクタ: 当たった要素の値（入力欄なら値、選択欄なら選ばれた選択肢。要素の中に
//     入力欄があれば、その値）。改行（<br>）は残す
//   - 配列（名前[]）は当たったものを全部、そうでなければ最初の 1 つ
//   - 項目を持つ配列（名前[].項目）は、同じ番号どうしを 1 つの要素にまとめる
//
// 拾えなかったものは無い（null）、配列なら空のまま返す。画面の入力欄で直せるので、
// ここでは止めない。

import { toType } from './value-types.js';

// 半角の空白の並び（&nbsp; を含む）を 1 つにする。全角の空白は名前の区切り
// （「検査　太郎」）なので残す。
export function tidy(text) {
  return String(text || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t\r\n]+/g, ' ')
    .trim();
}

// 要素の文字。改行（<br>）は残し、行ごとに空白を整え、空行は 1 つまでにする。
// HTML として読み直さず、要素の写しの中で <br> を改行の文字に置き換えてから読む。
function textWithBreaks(el) {
  const copy = el.cloneNode(true);
  copy.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  return copy.textContent
    .split('\n')
    .map((line) => tidy(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 要素の値。保存したページでは、入力欄の値は HTML の属性・中身に残っている:
//   チェックボックス・ラジオ … 印が付いていれば value（無ければ on）、無ければ空
//   ほかの input           … value 属性
//   textarea               … 中身の文字
//   select                 … 選ばれている選択肢（selected）の文字
//   それ以外               … 中に入力欄があればその値、無ければ文字
const CONTROL = 'input:not([type="hidden" i]), select, textarea';

function elementValue(el) {
  if (el.matches('input[type="checkbox" i], input[type="radio" i]')) {
    return el.hasAttribute('checked') ? tidy(el.getAttribute('value')) || 'on' : '';
  }
  if (el.matches('input')) return tidy(el.getAttribute('value'));
  if (el.matches('textarea')) return textWithBreaks(el);
  if (el.matches('select')) {
    const option = el.querySelector('option[selected]');
    return option ? tidy(option.textContent) : '';
  }
  const control = el.querySelector(CONTROL);
  return control ? elementValue(control) : textWithBreaks(el);
}

// 見出しのセルの、同じ行の次のセルの文字。
function valuesAfterLabels(doc, matches) {
  return Array.from(doc.querySelectorAll('td, th'))
    .filter((cell) => matches(tidy(cell.textContent)) && cell.nextElementSibling)
    .map((cell) => textWithBreaks(cell.nextElementSibling));
}

// 場所に当たった値の並び（ページ上の順）。
function valuesAt(doc, place) {
  if (place.kind === 'css') return Array.from(doc.querySelectorAll(place.selector), elementValue);
  if (place.kind === 'label') return valuesAfterLabels(doc, (text) => text === place.label);
  // 見出しの正規表現は、空のセル（アドレスの欄が空、など）を飛ばす。
  return valuesAfterLabels(doc, (text) => place.pattern.test(text)).filter(Boolean);
}

/**
 * ページの HTML から、読み取りの行の値を拾う。
 *
 * @param {string} html
 * @param {{ rules: object, today?: Date, parser?: DOMParser }} options
 *   rules は reading-rules.js の parseReadingRules が返すもの
 * @returns {{ values: Map<string, any>, warnings: string[] }}
 *   warnings は、項目を持つ配列で項目ごとの数がそろわなかったときの知らせ
 */
export function readInspectionPage(html, { rules, today = new Date(), parser = new DOMParser() }) {
  const doc = parser.parseFromString(html, 'text/html');
  const values = new Map();
  const items = new Map(); // 項目を持つ配列の名前 → Map(項目 → 値の並び)
  rules.reads.forEach((rule) => {
    const found = valuesAt(doc, rule.place).map((value) => toType(value, rule.type, today));
    if (rule.item) {
      if (!items.has(rule.name)) items.set(rule.name, new Map());
      items.get(rule.name).set(rule.item, found);
    } else {
      values.set(rule.name, rule.array ? found : found.length ? found[0] : null);
    }
  });

  const warnings = [];
  items.forEach((columns, name) => {
    const counts = Array.from(columns.values(), (list) => list.length);
    const length = Math.max(...counts);
    if (counts.some((count) => count !== length)) {
      const detail = Array.from(columns, ([item, list]) => `${item} ${list.length}`).join('、');
      warnings.push(`「${name}[]」の項目の数がそろっていません（${detail}）。足りない項目は空にしました。`);
    }
    values.set(
      name,
      Array.from({ length }, (_, index) =>
        Object.fromEntries(Array.from(columns, ([item, list]) => [item, list[index] ?? null]))
      )
    );
  });
  return { values, warnings };
}
