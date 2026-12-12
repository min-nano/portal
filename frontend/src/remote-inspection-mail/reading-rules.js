// 読み取りの設定（委託元の画面のどこに何があるか、読んだものから何を計算するか）を読む。
//
// 委託元のシステムの画面の作り（見出しの文言・class・id）と、案内する工程の選び方は
// 公開リポジトリに載せず、Drive の Google ドキュメントに書く。ここにあるのは書式と、
// それを読む仕組みだけ。1 行に 1 つ。空の行と、# で始まる行は読まない。
//
//   名前：場所[：型]          読み取り（場所は「見出しの文字」「css:セレクタ」「/見出しの正規表現/」）
//   名前 = 式[：型]           計算（式は expression.js）。空白で始まる次の行は、前の式の続き
//
// 名前の後ろに [] を付けると配列、[].項目 を付けると項目を持つ配列の項目になる。
// 型は「文字」「日時」「分」（value-types.js）。CSS セレクタ・正規表現・式は、ここで
// 確かめて、壊れていれば知らせる（その行だけ飛ばし、残りは使う）。

import { parse as parseSelector } from 'css-what';
import { ExpressionError, parseExpression } from './expression.js';
import { TYPES } from './value-types.js';

// 名前の書き方: 名前 / 名前[] / 名前[].項目
const NAME = /^([^:：=[\]\s.][^:：=[\]]*?)\s*(\[\])?(?:\.([^:：=[\].]+?))?$/;
const TYPE_SUFFIX = new RegExp(`\\s*[:：]\\s*(${TYPES.join('|')})\\s*$`);

// Google ドキュメントは、打った引用符を飾りの引用符（“ ” ‘ ’）に変えることがある。
// CSS セレクタの [id$="…"] や式の "文字" が壊れないよう、まっすぐな引用符に戻す。
function straightQuotes(text) {
  return text.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'");
}

// 行の末尾の「：型」を外す。
function splitType(text) {
  const match = TYPE_SUFFIX.exec(text);
  return match ? [text.slice(0, match.index).trim(), match[1]] : [text.trim(), null];
}

function parsePlace(text) {
  const css = /^css\s*[:：]\s*(.+)$/i.exec(text);
  if (css) {
    // 書き方は、ページを読む css-select（page-reading.js）が使う読み手で確かめる。css-select そのものは
    // 大きいので、ページを読むときまで読み込まない（書き方は合っていても使えないもの（知らない
    // 擬似クラスなど）は、ページを読むときに知らせる）。
    try {
      parseSelector(css[1]);
    } catch {
      throw new ExpressionError(`CSS セレクタが読めません: ${css[1]}`);
    }
    return { kind: 'css', selector: css[1] };
  }
  const regex = /^\/(.+)\/([a-z]*)$/.exec(text);
  if (regex) {
    try {
      return { kind: 'regex', pattern: new RegExp(regex[1], regex[2].replace(/[gy]/g, '')) };
    } catch {
      throw new ExpressionError(`正規表現が読めません: ${text}`);
    }
  }
  return { kind: 'label', label: text };
}

// 1 行（続きの行をつないだもの）を読む。
function parseLine(line) {
  const sep = /[:：=]/.exec(line);
  if (!sep) throw new ExpressionError('「名前：場所」か「名前 = 式」の形ではありません');
  const name = NAME.exec(line.slice(0, sep.index).trim());
  if (!name) throw new ExpressionError(`名前が読めません: ${line.slice(0, sep.index).trim()}`);
  const [, base, brackets, item] = name;
  if (item && !brackets) throw new ExpressionError('項目は「名前[].項目」の形で書きます');
  const [body, type] = splitType(line.slice(sep.index + 1));
  if (!body) return null; // 値の無い行は読まない
  const head = { name: base, array: Boolean(brackets), item: item || null, type };
  if (sep[0] === '=') {
    if (item) throw new ExpressionError('計算の行には項目を付けられません（「名前 = 式」）');
    return { ...head, kind: 'calc', ast: parseExpression(body) };
  }
  return { ...head, kind: 'read', place: parsePlace(body) };
}

/**
 * 読み取りの設定の文を読む。
 *
 * @param {string} text
 * @returns {{ rules: { reads: object[], calcs: object[], names: string[] }, errors: string[] }}
 *   names は名前を書いた順（同じ名前は最初の 1 つ）。errors は読めなかった行の説明で、
 *   その行を飛ばして残りを使う。
 */
export function parseReadingRules(text) {
  const rules = emptyRules();
  const errors = [];
  // 空白で始まる行は、前の行（計算の式）の続き。
  const lines = [];
  String(text || '')
    .split(/\r?\n/)
    .forEach((raw) => {
      const line = straightQuotes(raw).trim();
      if (!line || line.startsWith('#')) return;
      if (/^[\s　]/.test(raw) && lines.length) lines[lines.length - 1] += ` ${line}`;
      else lines.push(line);
    });

  const arrays = new Map(); // 名前 → 項目を持つか（同じ名前の書き方がそろっているかを見る）
  lines.forEach((line) => {
    let rule;
    try {
      rule = parseLine(line);
    } catch (error) {
      errors.push(`${error.message}: ${line}`);
      return;
    }
    if (!rule) return;
    if (rule.kind === 'read' && rule.array) {
      const hasItems = rule.item !== null;
      if (arrays.has(rule.name) && arrays.get(rule.name) !== hasItems) {
        errors.push(`「${rule.name}[]」と「${rule.name}[].項目」は一緒に使えません: ${line}`);
        return;
      }
      arrays.set(rule.name, hasItems);
    }
    (rule.kind === 'read' ? rules.reads : rules.calcs).push(rule);
    if (!rules.names.includes(rule.name)) rules.names.push(rule.name);
  });
  return { rules, errors };
}

/** 何も読まない設定（設定が無いとき）。 */
export function emptyRules() {
  return { reads: [], calcs: [], names: [] };
}
