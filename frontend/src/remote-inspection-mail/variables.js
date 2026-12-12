// 読み取りの設定の値（読んだもの・計算したもの）と、画面で手で直した値をまとめる。
//
//   1. 読み取りの行の値（page-reading.js）
//   2. 計算の行を、書いた順に計算する（expression.js）
//   3. 画面で手で直した名前は、読んだ・計算した値の代わりにその値を使う
//
// ツールが使う名前（宛先・CC・会議の日時と長さ）も、読み取りの設定に書けば読む・計算する。
// 書いていなければ画面で入れる。

import { evaluate } from './expression.js';
import { addMinutesToDateTime, minutesBetween, toText, toType } from './value-types.js';

/** ツールが画面・メール・Teams 会議に使う名前。 */
export const TOOL_NAMES = Object.freeze(['宛先', 'CC', '会議開始日時', '会議終了日時', '会議の長さ']);

/** ツールが値を入れる名前（作った Teams 会議）。読み取りの設定や画面の欄には使わない。 */
export const MEETING_NAMES = Object.freeze(['会議URL', '会議ID', 'パスコード']);

/** 会議の長さが、読み取りの設定にも画面にも無いときの長さ（分）。 */
export const DEFAULT_MINUTES = 60;

const asArray = (value) =>
  value === null || value === undefined ? [] : Array.isArray(value) ? value : [value];

/**
 * 読み取りの設定の値を計算する。
 *
 * @param {object} rules reading-rules.js の parseReadingRules が返す rules
 * @param {Map<string, any>} read 読み取りの行の値（ページを読んでいなければ空）
 * @param {{ overrides?: Map<string, any>, today?: Date }} [options]
 *   overrides は画面で手で直した値（名前 → 値）。雛形にだけ出てくる名前の値もここに入る
 * @returns {{ values: Map<string, any>, missing: string[] }}
 *   missing は、式で使われているのに、どこにも無い名前
 */
export function computeValues(rules, read, { overrides = new Map(), today = new Date() } = {}) {
  const values = new Map();
  rules.reads.forEach((rule) => {
    if (values.has(rule.name)) return;
    const value = read.has(rule.name) ? read.get(rule.name) : rule.array ? [] : null;
    values.set(rule.name, overrides.has(rule.name) ? overrides.get(rule.name) : value);
  });
  const lookup = (name) => {
    if (values.has(name)) return values.get(name);
    if (overrides.has(name)) return overrides.get(name);
    return TOOL_NAMES.includes(name) ? null : undefined;
  };
  const missing = new Set();
  rules.calcs.forEach((rule) => {
    if (overrides.has(rule.name)) {
      values.set(rule.name, overrides.get(rule.name));
      return;
    }
    let value = evaluate(rule.ast, lookup, missing);
    if (rule.type) value = toType(value, rule.type, today);
    values.set(rule.name, rule.array ? asArray(value) : value);
  });
  return { values, missing: [...missing] };
}

/** 名前の値（読み取りの設定に無ければ、画面で手で入れた値）。 */
export function valueOf(name, values, overrides = new Map()) {
  if (values.has(name)) return values.get(name);
  return overrides.has(name) ? overrides.get(name) : null;
}

/**
 * Teams 会議の開始・終了・長さ。長さは、手で直したもの → 開始と終了の差 → 読み取りの設定の
 * 「会議の長さ」→ DEFAULT_MINUTES の順に使う。
 */
export function meetingTimes(values, overrides = new Map()) {
  const start = valueOf('会議開始日時', values, overrides);
  const between = minutesBetween(start, valueOf('会議終了日時', values, overrides));
  const manual = Number(toText(overrides.get('会議の長さ')));
  const given = Number(toText(valueOf('会議の長さ', values, overrides)));
  let minutes = DEFAULT_MINUTES;
  if (manual > 0) minutes = manual;
  else if (between > 0) minutes = between;
  else if (given > 0) minutes = given;
  return { start, end: addMinutesToDateTime(start, minutes), minutes };
}

/** メールの宛先と CC（アドレスの並び）。 */
export function recipientsOf(values, overrides = new Map()) {
  const list = (name) => asArray(valueOf(name, values, overrides)).map(toText).filter(Boolean);
  return { to: list('宛先'), cc: list('CC') };
}
