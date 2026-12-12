// 案内メールの雛形（Drive の Google ドキュメントをテキストにしたもの）に値を
// 差し込み、メールの作成画面を開くリンク（mailto:）を作る。
//
// 雛形の書き方（docs/tools/remote-inspection-mail.md）:
//
//   メールの件名：リモート検査のご案内（{{物件名}} {{検査日時}}）
//   メールの本文：
//   {{宛名}} 様
//   …本文…
//
//   予定の件名：リモート{{検査種別}}検査 {{物件名}}
//   予定の本文：
//   {{物件ID}} {{物件名}}
//   …
//
//   - 「〇〇の件名：」の行の残りが件名、「〇〇の本文：」の行（の残り）から次の区切りの行
//     （この 4 つのどれか）の手前までが本文。メール（メールの〜）と Teams 会議の予定
//     （予定の〜）の 2 組。最初の区切りの行より前は読まない（メモに使える）
//   - メールの件名と、予定の件名・本文が無ければ決まったものにする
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
  担当者TEL: 'contactTel',
  担当者携帯TEL: 'contactMobile',
  宛先: 'to',
  連絡欄: 'memo',
  検査種別: 'inspectionKind',
  検査員: 'inspector',
  会議URL: 'joinUrl',
  会議ID: 'meetingId',
  パスコード: 'passcode',
});

// 件名の行が無い雛形の件名。件名には物件名と時刻を入れる。
export const DEFAULT_SUBJECT = 'リモート検査のご案内（{{物件名}} {{検査日時}}）';

// 区切りの行。
const MARKERS = [
  ['mailSubject', /^\s*メールの件名\s*[:：]\s*(.*)$/],
  ['mailBody', /^\s*メールの本文\s*[:：]\s*(.*)$/],
  ['eventSubject', /^\s*予定の件名\s*[:：]\s*(.*)$/],
  ['eventBody', /^\s*予定の本文\s*[:：]\s*(.*)$/],
];
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;

function marker(line) {
  for (const [kind, pattern] of MARKERS) {
    const match = pattern.exec(line);
    if (match) return { kind, rest: match[1] };
  }
  return null;
}

// 本文の先頭の空行と、終わりの空白を落とす（先頭の行の字下げは残す）。
const tidyBody = (part) => [part.rest, ...part.lines].join('\n').replace(/^\n+/, '').trimEnd();

/**
 * 雛形のテキストを、メールの件名と本文、予定の件名と本文に分ける。
 * 予定の件名・本文が書かれていなければ null。
 *
 * Drive がテキストに書き出したものは先頭に BOM が付き、改行が CRLF なので
 * 揃えてから読む。
 */
export function splitTemplate(text) {
  const lines = String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  // 区切りの行ごとに、その行の残りと、次の区切りの行までの行を集める。
  // 同じ区切りの 2 つ目からは、ふつうの行として扱う。最初の区切りの行より前は読まない。
  const parts = { before: { rest: '', lines: [] } };
  let current = 'before';
  lines.forEach((line) => {
    const found = marker(line);
    if (found && !parts[found.kind]) {
      parts[found.kind] = { rest: found.rest, lines: [] };
      current = found.kind;
    } else {
      parts[current].lines.push(line);
    }
  });
  const { mailSubject, mailBody, eventSubject, eventBody } = parts;

  return {
    subject: (mailSubject && mailSubject.rest.trim()) || DEFAULT_SUBJECT,
    body: mailBody ? tidyBody(mailBody) : '',
    eventSubject: (eventSubject && eventSubject.rest.trim()) || null,
    eventBody: eventBody ? tidyBody(eventBody).trimStart() : null,
  };
}

/** 雛形に無い、メールの区切りの行（「メールの件名」「メールの本文」）。 */
export function missingMailMarkers(text) {
  const lines = String(text || '').split(/\r?\n/);
  return MARKERS.filter(([kind]) => kind.startsWith('mail'))
    .filter(([, pattern]) => !lines.some((line) => pattern.test(line)))
    .map(([kind]) => (kind === 'mailSubject' ? 'メールの件名' : 'メールの本文'));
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

/** 工程の名前に含まれる、最初の検査の呼び名（「第2回検査（構造［躯体］）」→「躯体」）。 */
export function inspectionKind(name, kinds) {
  const text = name || '';
  return (kinds || []).find((kind) => text.includes(kind)) || '';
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
    contactTel: form.contactTel || '',
    contactMobile: form.contactMobile || '',
    to: (form.to || []).join(', '),
    memo: form.memo || '',
    inspectionKind: inspectionKind(form.inspectionName, form.kinds),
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

/**
 * 雛形と値から、Teams 会議の予定の件名と本文を作る。雛形に書かれていないものは null。
 *
 * 本文では、差し込む名前だけの行で、値がどれも空だったもの（携帯の番号が無い、など）は
 * 行ごと消す。
 */
export function composeEvent(templateText, fields) {
  const { eventSubject, eventBody } = splitTemplate(templateText);
  const body =
    eventBody === null
      ? null
      : eventBody
          .split('\n')
          .flatMap((line) => {
            const filled = fillPlaceholders(line, fields);
            const onlyNames = line.trim() !== '' && line.replace(PLACEHOLDER, '').trim() === '';
            return onlyNames && filled.trim() === '' ? [] : [filled];
          })
          .join('\n')
          .trim();
  return {
    subject:
      eventSubject === null
        ? null
        : fillPlaceholders(eventSubject, fields).replace(/\s*\n\s*/g, ' ').trim(),
    body,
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
