// 読み取りの設定の「計算の行」（名前 = 式）の式を読み、値を計算する。
//
// 式は小さな解析器で読む。文字列をプログラムとして実行すること（eval や
// new Function）はしない。書けるもの（docs/tools/remote-inspection-mail.md）:
//
//   名前 / 名前.項目            変数、要素の項目
//   "文字" / 「文字」           文字そのもの
//   配列[条件]                  絞り込み（条件の中では、要素の項目名をそのまま書く）
//   配列[0] / 配列[-1]          何番目か（0 が最初、-1 が最後）
//   文字[/正規表現/]            抜き出し（括弧があれば 1 つ目の括弧）
//   文字[/正規表現/g]           全部抜き出して配列にする
//   a または b                  a が無い・空なら b（条件では「どちらか」）
//   a かつ b / a でない         条件の組み合わせ
//   a = b / a != b              同じ・違う（空白の違いは無視）
//   a ~ /…/ / a !~ /…/          正規表現に合う・合わない
//   a が空                      無い、または空
//   a + b                       配列をつなぐ（重複は除く）
//   ( )                         まとめる
//
// 結びつきの強さ: 「. [ ]」>「+」>「= != ~ !~ が空」>「でない」>「かつ」>「または」

import { toText } from './value-types.js';

export class ExpressionError extends Error {}

// 全角で打たれやすい記号は半角と同じに扱う（文字と正規表現の中は除く）。
const WIDE = { '（': '(', '）': ')', '［': '[', '］': ']', '＝': '=', '！': '!', '～': '~', '＋': '+' };
const PUNCT = new Set(['.', '[', ']', '(', ')', '+', '=', '~', '!']);
const KEYWORDS = new Set(['または', 'かつ', 'でない', 'が空']);
// 名前の後ろに続けて書かれやすいもの（「進捗が空」「(…)でない」）。
const SUFFIXES = ['が空', 'でない'];

// 全角の数字・マイナスも数として読む（［０］［－１］）。
function toNumber(word) {
  return Number(word.replace(/[－０-９]/g, (c) => (c === '－' ? '-' : String.fromCharCode(c.charCodeAt(0) - 0xfee0))));
}

function isNameChar(c) {
  return !/\s/.test(c) && !PUNCT.has(WIDE[c] || c) && !'"「」/'.includes(c);
}

/** 式を字句（名前・記号・文字・正規表現・数）に分ける。 */
export function tokenize(text) {
  const tokens = [];
  let i = 0;
  const fail = (message) => {
    throw new ExpressionError(`${message}（${i + 1} 文字目）`);
  };
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '"' || c === '「') {
      const close = c === '"' ? '"' : '」';
      const end = text.indexOf(close, i + 1);
      if (end < 0) fail(`${close} がありません`);
      tokens.push({ type: 'string', value: text.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (c === '/') {
      // 正規表現。\ の後ろの文字と、[…] の中の / は終わりとみなさない。
      let j = i + 1;
      let inClass = false;
      while (j < text.length && (inClass || text[j] !== '/')) {
        if (text[j] === '\\') j += 1;
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        j += 1;
      }
      if (j >= text.length) fail('正規表現の終わりの / がありません');
      const source = text.slice(i + 1, j);
      const flags = /^[a-z]*/.exec(text.slice(j + 1))[0];
      try {
        new RegExp(source, flags); // 壊れていれば SyntaxError
      } catch {
        fail(`正規表現が読めません: /${source}/${flags}`);
      }
      tokens.push({ type: 'regex', source, flags });
      i = j + 1 + flags.length;
      continue;
    }
    const p = WIDE[c] || c;
    if (PUNCT.has(p)) {
      const next = WIDE[text[i + 1]] || text[i + 1];
      if (p === '!' && (next === '=' || next === '~')) {
        tokens.push({ type: 'punct', value: `!${next}` });
        i += 2;
      } else if (p === '!') {
        fail('! の後ろには = か ~ を書きます');
      } else {
        tokens.push({ type: 'punct', value: p });
        i += 1;
      }
      continue;
    }
    let j = i;
    while (j < text.length && isNameChar(text[j])) j += 1;
    let word = text.slice(i, j);
    i = j;
    const suffix = SUFFIXES.find((s) => word.length > s.length && word.endsWith(s));
    const after = suffix ? { type: 'keyword', value: suffix } : null;
    if (suffix) word = word.slice(0, -suffix.length);
    if (KEYWORDS.has(word)) tokens.push({ type: 'keyword', value: word });
    else if (/^[-－]?[0-9０-９]+$/.test(word)) tokens.push({ type: 'number', value: toNumber(word) });
    else tokens.push({ type: 'name', value: word });
    if (after) tokens.push(after);
  }
  return tokens;
}

function describe(token) {
  if (!token) return '式の終わり';
  if (token.type === 'string') return `"${token.value}"`;
  if (token.type === 'regex') return `/${token.source}/`;
  return `「${token.value}」`;
}

/** 式を読んで、計算できる形（構文木）にする。読めなければ ExpressionError。 */
export function parseExpression(text) {
  const tokens = tokenize(String(text ?? ''));
  let pos = 0;
  const peek = () => tokens[pos];
  const is = (type, value) => peek() && peek().type === type && (value === undefined || peek().value === value);
  const take = () => tokens[pos++];
  const expect = (type, value, what) => {
    if (!is(type, value)) throw new ExpressionError(`${what}がありません（${describe(peek())} の前）`);
    return take();
  };

  function orExpr() {
    let left = andExpr();
    while (is('keyword', 'または')) {
      take();
      left = { type: 'or', left, right: andExpr() };
    }
    return left;
  }
  function andExpr() {
    let left = notExpr();
    while (is('keyword', 'かつ')) {
      take();
      left = { type: 'and', left, right: notExpr() };
    }
    return left;
  }
  function notExpr() {
    let expr = compareExpr();
    while (is('keyword', 'でない')) {
      take();
      expr = { type: 'not', expr };
    }
    return expr;
  }
  function compareExpr() {
    const left = concatExpr();
    if (is('punct', '=') || is('punct', '!=')) {
      const op = take().value;
      return { type: 'compare', op, left, right: concatExpr() };
    }
    if (is('punct', '~') || is('punct', '!~')) {
      const negate = take().value === '!~';
      const { source, flags } = expect('regex', undefined, '正規表現（/…/）');
      return { type: 'match', negate, left, regex: { source, flags } };
    }
    if (is('keyword', 'が空')) {
      take();
      return { type: 'empty', expr: left };
    }
    return left;
  }
  function concatExpr() {
    let left = postfixExpr();
    while (is('punct', '+')) {
      take();
      left = { type: 'concat', left, right: postfixExpr() };
    }
    return left;
  }
  function postfixExpr() {
    let expr = primary();
    for (;;) {
      if (is('punct', '.')) {
        take();
        expr = { type: 'member', object: expr, item: expect('name', undefined, '「.」の後ろの項目名').value };
      } else if (is('punct', '[')) {
        take();
        // 条件は数や正規表現では始まらないので、先頭で見分ける。
        if (is('number')) {
          expr = { type: 'index', object: expr, index: take().value };
        } else if (is('regex')) {
          const { source, flags } = take();
          expr = { type: 'extract', object: expr, regex: { source, flags } };
        } else {
          expr = { type: 'filter', object: expr, cond: orExpr() };
        }
        expect('punct', ']', '「]」');
      } else {
        return expr;
      }
    }
  }
  function primary() {
    if (is('name')) return { type: 'name', name: take().value };
    if (is('string')) return { type: 'string', value: take().value };
    if (is('punct', '(')) {
      take();
      const expr = orExpr();
      expect('punct', ')', '「)」');
      return expr;
    }
    throw new ExpressionError(`名前か "文字" を書きます（${describe(peek())} のところ）`);
  }

  const ast = orExpr();
  if (pos < tokens.length) throw new ExpressionError(`${describe(peek())} から後ろが読めません`);
  return ast;
}

/**
 * 式が「配列の要素を指すもの」なら、その配列の名前（`工程[…][0] または 工程[-1]` → '工程'）。
 * 画面で、その配列の選択欄として出すために使う。
 */
export function elementSource(ast) {
  if (ast.type === 'or') return elementSource(ast.left) || elementSource(ast.right);
  if (ast.type !== 'index') return null;
  let node = ast.object;
  while (node.type === 'filter' || node.type === 'index') node = node.object;
  return node.type === 'name' ? node.name : null;
}

// --- 計算 --------------------------------------------------------------------

export function truthy(value) {
  if (value === null || value === undefined || value === false || value === '') return false;
  return !(Array.isArray(value) && value.length === 0);
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameText = (a, b) => toText(a).replace(/\s/g, '') === toText(b).replace(/\s/g, '');

function regexOf({ source, flags }, all) {
  const base = flags.replace(/[gy]/g, '');
  return new RegExp(source, all ? `${base}g` : base);
}

// 当たったところ（括弧があれば、当たった 1 つ目の括弧）。
function picked(match) {
  const group = match.slice(1).find((part) => part !== undefined);
  return (group ?? match[0]).trim();
}

function unique(values) {
  const seen = new Set();
  return values.filter((value) => {
    const key = isRecord(value) ? value : toText(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const asArray = (value) => (value === null ? [] : Array.isArray(value) ? value : [value]);

/**
 * 構文木を計算する。
 *
 * @param {object} ast parseExpression の結果
 * @param {(name: string) => any} lookup 名前の値（無い名前は undefined）
 * @param {Set<string>} [missing] 無い名前を集める（画面で知らせる）
 */
export function evaluate(ast, lookup, missing = new Set()) {
  const run = (node, element) => {
    switch (node.type) {
      case 'name': {
        if (isRecord(element) && Object.hasOwn(element, node.name)) return element[node.name];
        const value = lookup(node.name);
        if (value === undefined) {
          missing.add(node.name);
          return null;
        }
        return value;
      }
      case 'string':
        return node.value;
      case 'member': {
        const object = run(node.object, element);
        if (Array.isArray(object)) {
          return object.map((item) => (isRecord(item) ? item[node.item] ?? null : null));
        }
        return isRecord(object) ? object[node.item] ?? null : null;
      }
      case 'index': {
        const object = run(node.object, element);
        return Array.isArray(object) ? object.at(node.index) ?? null : null;
      }
      case 'filter':
        return asArray(run(node.object, element)).filter((item) => truthy(run(node.cond, item)));
      case 'extract': {
        const text = toText(run(node.object, element));
        if (node.regex.flags.includes('g')) {
          return unique(Array.from(text.matchAll(regexOf(node.regex, true)), picked).filter(Boolean));
        }
        const match = regexOf(node.regex, false).exec(text);
        return match ? picked(match) || null : null;
      }
      case 'concat':
        return unique([...asArray(run(node.left, element)), ...asArray(run(node.right, element))]);
      case 'compare': {
        const same = sameText(run(node.left, element), run(node.right, element));
        return node.op === '=' ? same : !same;
      }
      case 'match':
        return regexOf(node.regex, false).test(toText(run(node.left, element))) !== node.negate;
      case 'empty':
        return !truthy(run(node.expr, element));
      case 'not':
        return !truthy(run(node.expr, element));
      case 'and':
        return truthy(run(node.left, element)) && truthy(run(node.right, element));
      default: {
        // 'or'
        const left = run(node.left, element);
        return truthy(left) ? left : run(node.right, element);
      }
    }
  };
  return run(ast, null);
}
