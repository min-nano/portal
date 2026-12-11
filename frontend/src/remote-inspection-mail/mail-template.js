// 案内メールの雛形（Drive の Google ドキュメントをテキストにしたもの）に値を
// 差し込み、メールの作成画面を開くリンク（mailto:）を作る。
//
// 雛形の書き方（docs/tools/remote-inspection-mail.md）:
//
//   件名：リモート検査のご案内（{{物件名}} {{検査日時}}）
//   （空行）
//   {{宛名}} 様
//   …本文…
//
//   - 最初の「件名：」（「件名:」でもよい）の行が件名、その後ろが本文
//   - {{名前}} を差し込む値に置き換える（名前は PLACEHOLDERS）
//
// 文面そのものは公開リポジトリに置かないので、ここには書かない。

/** 差し込める値の名前と、画面の値（fields）のどれを入れるか。 */
export const PLACEHOLDERS = Object.freeze({
  物件名: 'propertyName',
  物件ID: 'propertyId',
  住所: 'address',
  検査名: 'inspectionName',
  検査日時: 'dateTimeText',
  検査日: 'dateText',
  開始時刻: 'startTime',
  終了時刻: 'endTime',
  宛名: 'contactName',
  会社名: 'contactCompany',
  検査員: 'inspector',
  会議URL: 'joinUrl',
  会議ID: 'meetingId',
  パスコード: 'passcode',
});

// 件名の行が無い雛形の件名。件名には物件名と時刻を入れる。
export const DEFAULT_SUBJECT = 'リモート検査のご案内（{{物件名}} {{検査日時}}）';

const SUBJECT_LINE = /^\s*件名\s*[:：]\s*(.*)$/;
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;

/**
 * 雛形のテキストを件名と本文に分ける。
 *
 * Drive がテキストに書き出したものは先頭に BOM が付き、改行が CRLF なので
 * 揃えてから読む。
 */
export function splitTemplate(text) {
  const lines = String(text || '')
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const index = lines.findIndex((line) => SUBJECT_LINE.test(line));
  if (index < 0) {
    return { subject: DEFAULT_SUBJECT, body: lines.join('\n').trim() };
  }
  const subject = SUBJECT_LINE.exec(lines[index])[1].trim();
  const body = lines.slice(index + 1).join('\n').replace(/^\n+/, '').trimEnd();
  return { subject: subject || DEFAULT_SUBJECT, body };
}

/** 雛形に書かれているのに、差し込めない名前（書き間違い）。 */
export function unknownPlaceholders(text) {
  const names = new Set();
  for (const match of String(text || '').matchAll(PLACEHOLDER)) {
    if (!Object.hasOwn(PLACEHOLDERS, match[1])) names.add(match[1]);
  }
  return [...names];
}

/** {{名前}} を値に置き換える。知らない名前は、気付けるようにそのまま残す。 */
export function fillPlaceholders(text, fields) {
  return String(text || '').replace(PLACEHOLDER, (whole, name) => {
    if (!Object.hasOwn(PLACEHOLDERS, name)) return whole;
    const value = fields[PLACEHOLDERS[name]];
    return value === undefined || value === null ? '' : String(value);
  });
}

const WEEKDAYS = '日月火水木金土';

/** '2026-12-11' → '12月11日（金）'（年は件名を短くするため付けない）。 */
export function formatDate(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
  if (!match) return '';
  const [, y, m, d] = match.map(Number);
  const weekday = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  return `${m}月${d}日（${weekday}）`;
}

/** '16:00' と 60 分 → '17:00'（日をまたいだら 24 時を超えて書く）。 */
export function addMinutes(time, minutes) {
  const match = /^(\d{2}):(\d{2})$/.exec(time || '');
  if (!match || !Number.isFinite(minutes)) return '';
  const total = Number(match[1]) * 60 + Number(match[2]) + minutes;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

/** Teams の会議 ID は 3 桁ずつ区切って見せる（Teams の招待と同じ）。 */
export function formatMeetingId(id) {
  const digits = String(id || '').replace(/\s+/g, '');
  if (!/^\d+$/.test(digits)) return String(id || '').trim();
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ');
}

/**
 * 画面の入力から、差し込む値を組み立てる。
 *
 * @param {object} form 画面の入力（propertyName, date, time, durationMinutes など）
 */
export function buildFields(form) {
  const dateText = formatDate(form.date);
  const startTime = form.time || '';
  const endTime = addMinutes(startTime, Number(form.durationMinutes));
  return {
    propertyName: form.propertyName || '',
    propertyId: form.propertyId || '',
    address: form.address || '',
    inspectionName: form.inspectionName || '',
    dateTimeText: [dateText, startTime].filter(Boolean).join(' '),
    dateText,
    startTime,
    endTime,
    contactName: form.contactName || '',
    contactCompany: form.contactCompany || '',
    inspector: form.inspector || '',
    joinUrl: form.joinUrl || '',
    meetingId: formatMeetingId(form.meetingId),
    passcode: (form.passcode || '').trim(),
  };
}

/** 雛形と値から、件名と本文を作る。 */
export function composeMail(templateText, fields) {
  const { subject, body } = splitTemplate(templateText);
  return {
    // 件名は 1 行（改行が入るとメールの作成画面で切れる）。
    subject: fillPlaceholders(subject, fields).replace(/\s*\n\s*/g, ' ').trim(),
    body: fillPlaceholders(body, fields),
  };
}

/** 宛先の欄（カンマ・読点・空白・改行区切り）をアドレスの並びにする。 */
export function splitAddresses(text) {
  return String(text || '')
    .split(/[\s,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * メールの作成画面を開くリンク（RFC 6068 の mailto:）を作る。
 *
 * 改行は CRLF（%0D%0A）にする。宛先の @ と区切りのカンマはそのまま置く
 * （エンコードすると読めないメールソフトがある）。
 */
export function mailtoUrl({ to = [], cc = [], subject = '', body = '' }) {
  const encode = (s) => encodeURIComponent(s);
  const address = (list) => list.map((a) => encode(a).replace(/%40/g, '@')).join(',');
  const params = [];
  if (cc.length) params.push(`cc=${address(cc)}`);
  if (subject) params.push(`subject=${encode(subject)}`);
  if (body) params.push(`body=${encode(body.replace(/\r?\n/g, '\r\n'))}`);
  return `mailto:${address(to)}${params.length ? `?${params.join('&')}` : ''}`;
}

// Windows の Outlook（デスクトップ版）などは、mailto: のリンクが長いと開けない
// （およそ 2,000 文字が目安）。それを超えたら画面で知らせ、本文のコピーを勧める。
export const LONG_MAILTO = 2000;
