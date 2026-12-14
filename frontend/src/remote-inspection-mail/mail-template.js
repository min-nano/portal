// 案内メールの雛形（Drive の Google ドキュメントをテキストにしたもの）に値を
// 差し込み、メールの作成画面を開くリンク（mailto:）を作る。
//
// 雛形の書き方（docs/tools/remote-inspection-mail.md）:
//
//   メールの件名：リモート検査のご案内（{{物件名}} {{会議開始日時：M/D(曜) H:mm〜}}）
//   メールの本文：
//   {{宛名}} 様
//   …本文…
//
//   予定の件名：リモート{{検査種別}}検査 {{物件名}}
//   予定の本文：
//   {{物件ID}} {{物件名}}
//   …
//
//   メールの宛先：kensa@example.co.jp
//   メールのCC：archive@example.co.jp, jimu@example.co.jp
//
//   - 「〇〇の件名：」の行の残りが件名、「〇〇の本文：」の行（の残り）から次の区切りの行
//     （上の例の 6 つのどれか）の手前までが本文。メール（メールの〜）と Teams 会議の予定
//     （予定の〜）の 2 組。最初の区切りの行より前は読まない（メモに使える）
//   - 書かれていない件名・本文は空（決まった文は入れない。画面が知らせる）
//   - 「メールの宛先：」「メールのCC：」の行（どちらも書かなくてよい）の残りは、どのメールにも
//     いつも入れるアドレス。画面の宛先・CC の欄のアドレスの後ろに足す（{{ }} は置き換えない。
//     アドレスの形でないものは入れずに、画面が知らせる）
//   - {{名前}} / {{名前.項目}} を値に置き換える。名前は読み取りの設定の名前（variables.js）と、
//     雛形にだけ出てくる名前（画面で手で入れる）
//   - 日時は {{会議開始日時：M/D(曜) H:mm〜}} のように形を指定できる（value-types.js）
//
// 文面そのものは公開リポジトリに置かないので、ここには書かない。

import { displayValue, formatDateTime, splitDateTime } from './value-types.js';

// 区切りの行（[読み取った結果での名前, 形, 行の見出し]）。無ければ知らせる 4 つ。
const MARKERS = [
  ['mailSubject', /^\s*メールの件名\s*[:：]\s*(.*)$/, 'メールの件名'],
  ['mailBody', /^\s*メールの本文\s*[:：]\s*(.*)$/, 'メールの本文'],
  ['eventSubject', /^\s*予定の件名\s*[:：]\s*(.*)$/, '予定の件名'],
  ['eventBody', /^\s*予定の本文\s*[:：]\s*(.*)$/, '予定の本文'],
];
// 書かなくてよい区切りの行（いつも入れる宛先と CC）。CC は大文字・小文字・全角を問わない。
const OPTIONAL_MARKERS = [
  ['mailTo', /^\s*メールの宛先\s*[:：]\s*(.*)$/],
  ['mailCc', /^\s*メールの[CcＣｃ][CcＣｃ]\s*[:：]\s*(.*)$/],
];
// いつも入れるアドレスの形（雛形の書き間違いやメモを、宛先に入れないため）。
// { } は入れない（置き換わらない {{名前}} をアドレスとみなさないため）。
const ADDRESS = /^[\w.!#$%&'*+/=?^`|~-]+@[\w-]+(?:\.[\w-]+)+$/;
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;

/**
 * {{ }} の中身を、名前・項目・形に分ける（「対象工程.日時：M/D」→ 対象工程・日時・M/D）。
 * 形が無ければ format は null、項目が無ければ item は null。
 */
export function parsePlaceholder(inner) {
  const match = /^([^:：]+?)\s*(?:[:：]\s*(.*))?$/.exec(inner);
  const [name, ...rest] = match[1].split('.');
  return { name: name.trim(), item: rest.length ? rest.join('.').trim() : null, format: match[2] ?? null };
}

/**
 * 雛形に出てくる名前（出てくる順・重複なし）と、形を付けて使われているか。
 * いつも入れる宛先と CC の行（{{ }} を置き換えない）は除く。
 */
export function templateNames(text) {
  const names = new Map();
  const seenMarkers = new Set();
  const lines = String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const kind = marker(line)?.kind;
      if (kind !== 'mailTo' && kind !== 'mailCc') return true;
      // 同じ区切りの 2 つ目からは、ふつうの行（splitTemplate と同じ）。
      if (seenMarkers.has(kind)) return true;
      seenMarkers.add(kind);
      return false;
    });
  for (const match of lines.join('\n').matchAll(PLACEHOLDER)) {
    const { name, item, format } = parsePlaceholder(match[1]);
    const seen = names.get(name) || { name, items: [], formatted: false };
    if (item && !seen.items.includes(item)) seen.items.push(item);
    seen.formatted = seen.formatted || format !== null;
    names.set(name, seen);
  }
  return [...names.values()];
}

/**
 * {{名前}} を値に置き換える。
 *
 * @param {string} text
 * @param {(name: string) => any} resolve 名前の値（無ければ null）
 */
export function fillPlaceholders(text, resolve) {
  return String(text || '').replace(PLACEHOLDER, (whole, inner) => {
    const { name, item, format } = parsePlaceholder(inner);
    let value = resolve(name);
    if (item !== null) {
      value = Array.isArray(value)
        ? value.map((element) => element?.[item] ?? null)
        : value?.[item] ?? null;
    }
    // 形は日時にだけ当てる（日時でない値は、形を書かなかったときと同じに出す）。
    if (format !== null && splitDateTime(value)) return formatDateTime(format, value);
    return displayValue(value);
  });
}

function marker(line) {
  for (const [kind, pattern] of [...MARKERS, ...OPTIONAL_MARKERS]) {
    const match = pattern.exec(line);
    if (match) return { kind, rest: match[1] };
  }
  return null;
}

// 本文の先頭の空行と、終わりの空白を落とす（先頭の行の字下げは残す）。
const tidyBody = (part) => [part.rest, ...part.lines].join('\n').replace(/^\n+/, '').trimEnd();

// 終わりの空行を残して、最後の行の終わりの空白だけを落とす。中身が無ければ空。
const trimLineEnd = (text) => (text.trim() ? text.replace(/[^\S\n]+$/, '') : '');

/**
 * 雛形のテキストを、メールの件名と本文、予定の件名と本文、いつも入れる宛先と CC に分ける。
 * 書かれていないものは空。宛先と CC の行にあった、アドレスの形でないものは notAddresses。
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
  const { mailSubject, mailBody, eventSubject, eventBody, mailTo, mailCc } = parts;

  return {
    subject: mailSubject ? mailSubject.rest.trim() : '',
    body: mailBody ? tidyBody(mailBody) : '',
    eventSubject: eventSubject ? eventSubject.rest.trim() : '',
    // 予定の本文は、終わりの空行を雛形のとおりに残す（Teams が本文の後ろに会議の案内を
    // 書き足すので、その前に空ける行を雛形で決められるように）。
    eventBody: eventBody
      ? trimLineEnd([eventBody.rest, ...eventBody.lines].join('\n').trimStart())
      : '',
    // 宛先と CC は、件名と同じく区切りの行の残りだけ（後ろの行はメモに使える）。
    to: splitAddresses(mailTo?.rest).filter((a) => ADDRESS.test(a)),
    cc: splitAddresses(mailCc?.rest).filter((a) => ADDRESS.test(a)),
    notAddresses: [mailTo, mailCc].flatMap((part) =>
      splitAddresses(part?.rest).filter((a) => !ADDRESS.test(a))
    ),
  };
}

/** 雛形に無い区切りの行の見出し（「メールの件名」など）。 */
export function missingMarkers(text) {
  const lines = String(text || '').split(/\r?\n/);
  return MARKERS.filter(([, pattern]) => !lines.some((line) => pattern.test(line))).map(
    ([, , label]) => label
  );
}

/**
 * 雛形と値から、件名と本文を作る。fixedTo・fixedCc は、雛形に書かれた、
 * いつも入れる宛先と CC（無ければ空の配列）。notAddresses は、その行にあった
 * アドレスの形でないもの（入れない）。
 */
export function composeMail(templateText, resolve) {
  const { subject, body, to, cc, notAddresses } = splitTemplate(templateText);
  return {
    fixedTo: to,
    fixedCc: cc,
    notAddresses,
    // 件名は 1 行（改行が入るとメールの作成画面で切れる）。
    subject: fillPlaceholders(subject, resolve).replace(/\s*\n\s*/g, ' ').trim(),
    body: fillPlaceholders(body, resolve),
  };
}

/**
 * 雛形と値から、Teams 会議の予定の件名と本文を作る。雛形に書かれていないものは空。
 *
 * 本文では、差し込む名前だけの行で、値がどれも空だったもの（携帯の番号が無い、など）は
 * 行ごと消す。終わりの空行は雛形のとおりに残す。
 */
export function composeEvent(templateText, resolve) {
  const { eventSubject, eventBody } = splitTemplate(templateText);
  // 終わりの空行は、雛形の終わりにあった数だけ付け直す（値の無い行を消してできた空行は残さない）。
  const ending = '\n'.repeat(/\n*$/.exec(eventBody)[0].length);
  const filledBody = eventBody
    .split('\n')
    .flatMap((line) => {
      const filled = fillPlaceholders(line, resolve);
      const onlyNames = line.trim() !== '' && line.replace(PLACEHOLDER, '').trim() === '';
      return onlyNames && filled.trim() === '' ? [] : [filled];
    })
    .join('\n')
    .trim();
  const body = filledBody ? filledBody + ending : '';
  return {
    subject: fillPlaceholders(eventSubject, resolve).replace(/\s*\n\s*/g, ' ').trim(),
    body,
  };
}

/** Teams の会議 ID は 3 桁ずつ区切って見せる（Teams の招待と同じ）。 */
export function formatMeetingId(id) {
  const digits = String(id || '').replace(/\s+/g, '');
  if (!/^\d+$/.test(digits)) return String(id || '').trim();
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ');
}

/** 宛先の欄（カンマ・読点・空白・改行区切り）をアドレスの並びにする。 */
export function splitAddresses(text) {
  return String(text || '')
    .split(/[\s,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** アドレスの並びをつなぐ（先に出たものを残し、大文字・小文字だけの違いは同じとみなす）。 */
export function mergeAddresses(...lists) {
  const seen = new Set();
  return lists.flat().filter((address) => {
    const key = address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
