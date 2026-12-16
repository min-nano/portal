// 読み取りの設定と雛形で扱う値の種類（型）。
//
// 値は次のどれか:
//   null           … 無い
//   文字           … string。日時は 'YYYY-MM-DD HH:mm'（時刻が無ければ 'YYYY-MM-DD'）、
//                    分は '90' のような数字の文字にそろえる
//   配列           … 値の Array（工程[] のように項目を持つものは、要素が Record）
//   Record         … 項目名 → 値 のふつうのオブジェクト（配列の要素）
//
// 型は「文字」「日時」「分」。読み取りや計算のあとに、この形へそろえる（toType）。

export const TYPES = Object.freeze(['文字', '日時', '分']);

const WEEKDAYS = '日月火水木金土';
const pad = (n) => String(n).padStart(2, '0');

// 全角の数字・コロン・スラッシュを半角にする（連絡欄などは手で書かれる）。
function toHalfWidth(text) {
  return text.replace(/[０-９：／]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

function validDate(y, m, d) {
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}

function joinDateTime(y, m, d, hh, mm) {
  const date = `${y}-${pad(m)}-${pad(d)}`;
  return hh === undefined ? date : `${date} ${pad(hh)}:${pad(mm)}`;
}

// 年の無い日付の年。基準日（今日）から見て半年以内に収まる年にする
// （12 月に「1/10」と書かれていれば来年、1 月に「12/20」と書かれていれば去年）。
function nearestYear(m, d, today) {
  let year = today.getFullYear();
  const halfYear = 183 * 24 * 60 * 60 * 1000;
  const candidate = new Date(year, m - 1, d);
  if (today - candidate > halfYear) year += 1;
  else if (candidate - today > halfYear) year -= 1;
  return year;
}

// 日付の後ろの時刻（「 12:00」「（火）12：00」「T12:00」「12時00分」「10時5分」「9時半」、
// 分の無い「10時～」は 10:00）。「2時間」は長さなので時刻として読まない。
const TIME_AFTER = /^[^\d\n]{0,8}?(\d{1,2})(?::(\d{2})|時(?!間)(?:(\d{1,2})分|(\d{2})|(半))?)/;

function timeAfter(rest) {
  const match = TIME_AFTER.exec(rest);
  if (!match) return {};
  const hh = Number(match[1]);
  const mm = match[5] ? 30 : Number(match[2] ?? match[3] ?? match[4] ?? 0);
  return hh <= 23 && mm <= 59 ? { hh, mm } : {};
}

/**
 * 文字の中の最初の日時を 'YYYY-MM-DD HH:mm'（時刻が無ければ 'YYYY-MM-DD'）にする。
 * 読めなければ null。
 *
 *   '2026/12/29 12:00'・'2026-12-29T12:00'・'2026年12月29日 12時00分'
 *   '12/29（火）12：00'・'12月29日'（年が無ければ基準日にいちばん近い年）
 */
export function parseDateTime(text, today = new Date()) {
  const source = toHalfWidth(String(text ?? ''));
  for (const match of source.matchAll(/(\d{4})[/\-年](\d{1,2})[/\-月](\d{1,2})日?/g)) {
    const [y, m, d] = match.slice(1).map(Number);
    if (!validDate(y, m, d)) continue;
    const { hh, mm } = timeAfter(source.slice(match.index + match[0].length));
    return joinDateTime(y, m, d, hh, mm);
  }
  // 年の無い日付。「2026/12/29」の途中（26/12）に当たらないよう、前が数字でないものだけ。
  for (const match of source.matchAll(/(?<!\d)(\d{1,2})[/月](\d{1,2})日?/g)) {
    const [m, d] = match.slice(1).map(Number);
    const y = nearestYear(m, d, today);
    if (!validDate(y, m, d)) continue;
    const { hh, mm } = timeAfter(source.slice(match.index + match[0].length));
    return joinDateTime(y, m, d, hh, mm);
  }
  return null;
}

/** 長さを分の数の文字にする（'90'・'1時間30分'・'1:30'・'30分'・'2時間'）。読めなければ null。 */
export function parseMinutes(text) {
  const source = toHalfWidth(String(text ?? '')).trim();
  let match = /^(\d+):(\d{2})$/.exec(source);
  if (match) return String(Number(match[1]) * 60 + Number(match[2]));
  match = /^(?:(\d+)\s*時間)?\s*(?:(\d+)\s*分?)?$/.exec(source);
  if (!match || (match[1] === undefined && match[2] === undefined)) return null;
  return String(Number(match[1] || 0) * 60 + Number(match[2] || 0));
}

/** 値を文字にする（配列は「、」でつなぐ。無い・Record は空）。 */
export function toText(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(toText).filter(Boolean).join('、');
  if (typeof value === 'object') return '';
  return String(value);
}

/** 値を型にそろえる。配列は要素ごと。読めなければ null。 */
export function toType(value, type, today = new Date()) {
  if (Array.isArray(value)) return value.map((item) => toType(item, type, today));
  if (value === null || typeof value === 'object') return value;
  if (type === '日時') return parseDateTime(value, today);
  if (type === '分') return parseMinutes(value);
  return String(value).trim();
}

// 'YYYY-MM-DD' / 'YYYY-MM-DD HH:mm' を分ける。日時でなければ null。
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/;

/** 日時の値を { date: 'YYYY-MM-DD', time: 'HH:mm' or '' } に分ける。日時でなければ null。 */
export function splitDateTime(value) {
  const match = DATE_TIME.exec(typeof value === 'string' ? value : '');
  if (!match) return null;
  return { date: `${match[1]}-${match[2]}-${match[3]}`, time: match[4] ? `${match[4]}:${match[5]}` : '' };
}

/** 日付と時刻（入力欄の値）から日時の値を作る。日付が無ければ null。 */
export function joinInputDateTime(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  return /^\d{2}:\d{2}$/.test(time || '') ? `${date} ${time}` : date;
}

/** 日時に分を足す（日をまたげば日付も進める）。時刻が無ければ null。 */
export function addMinutesToDateTime(value, minutes) {
  const parts = splitDateTime(value);
  if (!parts || !parts.time || !Number.isFinite(minutes)) return null;
  const [y, m, d] = parts.date.split('-').map(Number);
  const [hh, mm] = parts.time.split(':').map(Number);
  // 時間帯の計算をさせないため、UTC として足し引きする。
  const at = new Date(Date.UTC(y, m - 1, d, hh, mm + minutes));
  return joinDateTime(at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes());
}

/** 2 つの日時の差（分）。どちらかに時刻が無ければ null。 */
export function minutesBetween(start, end) {
  const toMs = (value) => {
    const parts = splitDateTime(value);
    if (!parts || !parts.time) return null;
    const [y, m, d] = parts.date.split('-').map(Number);
    const [hh, mm] = parts.time.split(':').map(Number);
    return Date.UTC(y, m - 1, d, hh, mm);
  };
  const [a, b] = [toMs(start), toMs(end)];
  return a === null || b === null ? null : Math.round((b - a) / 60000);
}

// 形の中の記号。ほかの文字はそのまま出す。
const DATE_TOKEN = /YYYY|MM|M|DD|D|HH|H|mm|曜/g;
const TIME_TOKENS = ['HH', 'H', 'mm'];

/**
 * 日時の値を形に当てはめる（'M/D(曜) H:mm〜' → '12/29(火) 12:00〜'）。
 * 形が使う日付や時刻が無ければ空（「12/29(火) :〜」のような欠けたものを出さない）。
 */
export function formatDateTime(format, value) {
  const parts = splitDateTime(value);
  const tokens = String(format).match(DATE_TOKEN) || [];
  const needsTime = tokens.some((token) => TIME_TOKENS.includes(token));
  if (tokens.length && (!parts || (needsTime && !parts.time))) return '';
  const [y, m, d] = parts ? parts.date.split('-').map(Number) : [];
  const [hh, mm] = parts && parts.time ? parts.time.split(':') : [];
  const values = {
    YYYY: () => String(y),
    MM: () => pad(m),
    M: () => String(m),
    DD: () => pad(d),
    D: () => String(d),
    HH: () => hh,
    H: () => String(Number(hh)),
    mm: () => mm,
    曜: () => WEEKDAYS[new Date(y, m - 1, d).getDay()],
  };
  return String(format).replace(DATE_TOKEN, (token) => values[token]());
}

/** 形を書かずに差し込んだときの見え方。日時は「12月29日（火） 12:00」、ほかは文字。 */
export function displayValue(value) {
  const parts = splitDateTime(value);
  if (!parts) return toText(value);
  return formatDateTime(parts.time ? 'M月D日（曜） HH:mm' : 'M月D日（曜）', value);
}
