// 委託元のシステムの画面（保存したページの HTML）から、案内メールに要るものを拾う。
//
// どこに何があるか（見出しの文言・CSS セレクタ）は、読み取りの設定（Drive の
// Google ドキュメント。reading-rules.js）に書く。委託元のシステムの画面の作りを
// 公開リポジトリに載せないためで、ここにあるのは読み方の仕組みだけ。
//
//   - 見出しで探すもの: その文字と同じセルを探し、同じ行の次のセルを読む
//     （表の形や id より、見出しの文言のほうが変わりにくい）
//   - 検査の工程: 工程の名前のセル（CSS）ごとに、同じ行から予定日時・検査員・
//     リモート検査の印を読む
//
// 拾えなかったものは空のまま返す。画面の入力欄で直せるので、ここでは止めない。

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

// 半角の空白の並び（&nbsp; を含む）を 1 つにする。全角の空白は名前の区切り
// （「検査　太郎」）なので残す。
export function tidy(text) {
  return String(text || '')
    .replace(/ /g, ' ')
    .replace(/[ \t\r\n]+/g, ' ')
    .trim();
}

function cellText(cell) {
  return tidy(cell.textContent);
}

// 見出しのセルを探し、同じ行の次のセルの文字を返す。
function valueAfterLabel(doc, label) {
  if (!label) return '';
  const cells = doc.querySelectorAll('td, th');
  for (const cell of cells) {
    if (cellText(cell) !== label) continue;
    const next = cell.nextElementSibling;
    if (next) return cellText(next);
  }
  return '';
}

// 連絡欄（検査員に向けて書かれた文）。改行（<br>）は残す。
function memoText(doc, selector) {
  const cell = selector && doc.querySelector(selector);
  if (!cell) return '';
  // 改行（<br>）を文字の改行に置き換えてから文字を読む。HTML として読み直さない。
  const copy = cell.cloneNode(true);
  copy.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  return copy.textContent
    .split('\n')
    .map((line) => tidy(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 「2026/12/11 16:00」「2026-12-11T16:00」→ { date: '2026-12-11', time: '16:00' }
export function parseSystemDateTime(text) {
  const match = /(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[\sT]+(\d{1,2}):(\d{2}))?/.exec(text || '');
  if (!match) return null;
  const [, y, m, d, hh, mm] = match;
  return {
    date: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`,
    time: hh === undefined ? '' : `${hh.padStart(2, '0')}:${mm}`,
  };
}

// 全角の数字・コロン・スラッシュを半角にする（連絡欄は手で書かれる）。
function toHalfWidth(text) {
  return text.replace(/[０-９：／]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

/**
 * 連絡欄の文から日時を拾う（例「躯体検査：12/11（金）16：00」）。工程の表に
 * 予定日が無いときの予備。年は書かれないので、基準日（ページの保存日の代わりに
 * 今日）から見て、いちばん近い未来（同じ日を含む）か直近の過去の年にする。
 */
export function dateTimeFromMemo(memo, today = new Date()) {
  const text = toHalfWidth(memo || '');
  // 「2026/12/11」のような年つきの日付の途中（26/12）に当たることがあるので、
  // 日時として正しい最初のものを使う。
  const valid = Array.from(
    text.matchAll(/(\d{1,2})\/(\d{1,2})[^\d\n]{0,8}?(\d{1,2}):(\d{2})/g),
    (match) => match.slice(1).map(Number)
  ).find(([m, d, hh, mm]) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && hh <= 23 && mm <= 59);
  if (!valid) return null;
  const [m, d, hh, mm] = valid;
  // 半年より前になるなら、来年の日付とみなす。
  let year = today.getFullYear();
  const candidate = new Date(year, m - 1, d);
  const halfYear = 183 * 24 * 60 * 60 * 1000;
  if (today - candidate > halfYear) year += 1;
  else if (candidate - today > halfYear) year -= 1;
  const pad = (n) => String(n).padStart(2, '0');
  return { date: `${year}-${pad(m)}-${pad(d)}`, time: `${pad(hh)}:${pad(mm)}` };
}

// 連絡欄の文の「〇〇 様」の行から、相手の名前を拾う。
function nameFromMemo(memo) {
  for (const line of memo.split('\n')) {
    const match = /^(.+?)\s*様$/.exec(line.trim());
    if (match && !/[:：]/.test(match[1])) return match[1].trim();
  }
  return '';
}

// 要素の値。保存したページでは、入力欄の値は HTML の属性・中身に残っている:
//   チェックボックス・ラジオ … 印が付いていれば value（無ければ on）、無ければ空
//   ほかの input           … value 属性
//   textarea               … 中身の文字
//   select                 … 選ばれている選択肢（selected）の文字
//   それ以外               … 文字
function elementValue(el) {
  if (!el) return '';
  if (el.matches('input[type="checkbox" i], input[type="radio" i]')) {
    return el.hasAttribute('checked') ? tidy(el.getAttribute('value')) || 'on' : '';
  }
  if (el.matches('input')) return tidy(el.getAttribute('value'));
  if (el.matches('select')) {
    const option = el.querySelector('option[selected]');
    return option ? cellText(option) : '';
  }
  return cellText(el);
}

// 工程の行の中の、selector に当たる最初の要素（selector が無ければ null）。
function inRow(row, selector) {
  return selector ? row.querySelector(selector) : null;
}

// 検査の工程。工程の名前のセルごとに、同じ行の予定日時・検査員・リモート検査を読む。
// 予定日時は、当たった要素の中に入力欄があればその値を読む。リモート検査は、
// 印（設定が無ければ空でない文字）があれば該当とみなす。
function inspections(doc, rules) {
  if (!rules.name) return [];
  return Array.from(doc.querySelectorAll(rules.name), (nameCell) => {
    const row = nameCell.closest('tr') || nameCell.parentElement;
    const dateEl = inRow(row, rules.date);
    const dateInput = dateEl && (dateEl.matches('input') ? dateEl : dateEl.querySelector('input'));
    const planned = parseSystemDateTime(elementValue(dateInput || dateEl));
    const remote = elementValue(inRow(row, rules.remote));
    return {
      name: cellText(nameCell),
      date: planned ? planned.date : '',
      time: planned ? planned.time : '',
      inspector: elementValue(inRow(row, rules.inspector)),
      remote: rules.remoteMark ? remote === rules.remoteMark : remote !== '',
    };
  });
}

// サインインしている検査員の名前（ページの文字から、設定の正規表現の 1 つ目の括弧）。
function signedInName(doc, pattern) {
  const match = pattern && pattern.exec(tidy(doc.body.textContent));
  return match && match[1] ? match[1].trim() : '';
}

// 名前を比べるときは空白を無視する（「検査　太郎」と「検査 太郎」）。
function sameName(a, b) {
  const key = (s) => s.replace(/[\s　]/g, '');
  return Boolean(a && b && key(a) === key(b));
}

/**
 * 案内する検査を選ぶ。予定日のある工程のうち、
 *
 *   1. リモート検査に該当し、検査員が本人のもの
 *   2. リモート検査に該当するもの
 *   3. 検査員が本人のもの
 *   4. いちばん後の工程
 *
 * の順に、最初に見つかったもの（同じ段では表の後ろのもの）。無ければ -1。
 */
export function pickInspection(rows, me) {
  const dated = rows.map((row, index) => ({ row, index })).filter(({ row }) => row.date);
  const tests = [
    ({ row }) => row.remote && sameName(row.inspector, me),
    ({ row }) => row.remote,
    ({ row }) => sameName(row.inspector, me),
    () => true,
  ];
  for (const test of tests) {
    const found = dated.filter(test);
    if (found.length) return found[found.length - 1].index;
  }
  return -1;
}

function uniqueEmails(texts) {
  const seen = new Set();
  const out = [];
  texts.forEach((text) => {
    (text.match(EMAIL) || []).forEach((address) => {
      const key = address.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(address);
    });
  });
  return out;
}

/**
 * ページの HTML から、案内メールに要るものを拾う。
 *
 * @param {string} html
 * @param {{ rules: object, today?: Date, parser?: DOMParser }} options
 *   rules は reading-rules.js の parseReadingRules が返すもの
 */
export function readInspectionPage(html, { rules, today = new Date(), parser = new DOMParser() }) {
  const doc = parser.parseFromString(html, 'text/html');
  const labels = rules.labels;
  const memo = memoText(doc, rules.memo);
  const rows = inspections(doc, rules.rows);
  const me = signedInName(doc, rules.me);
  const picked = pickInspection(rows, me);

  // 宛先の候補: 連絡欄に書かれたアドレス（その検査の担当者）を先に、
  // 続いて見出しが「宛先」の正規表現に合うセルの隣のアドレス。
  const listed = rules.emailLabel
    ? Array.from(doc.querySelectorAll('td, th'))
        .filter((cell) => rules.emailLabel.test(cellText(cell)))
        .map((cell) => (cell.nextElementSibling ? cellText(cell.nextElementSibling) : ''))
    : [];
  const memoEmails = uniqueEmails([memo]);
  const emails = uniqueEmails([...memoEmails, ...listed]);

  const fromMemo = dateTimeFromMemo(memo, today);
  const chosen = picked >= 0 ? rows[picked] : null;

  return {
    propertyName: valueAfterLabel(doc, labels.propertyName),
    propertyId: valueAfterLabel(doc, labels.propertyId),
    address: valueAfterLabel(doc, labels.address),
    contactCompany: valueAfterLabel(doc, labels.contactCompany),
    contactName: nameFromMemo(memo) || valueAfterLabel(doc, labels.contactName),
    contactTel: valueAfterLabel(doc, labels.contactTel),
    contactMobile: valueAfterLabel(doc, labels.contactMobile),
    memo,
    inspector: me,
    inspections: rows,
    inspectionIndex: picked,
    date: chosen ? chosen.date : fromMemo ? fromMemo.date : '',
    time: chosen && chosen.time ? chosen.time : fromMemo ? fromMemo.time : '',
    emails,
    // 最初から宛先に入れておくもの: 連絡欄に書かれた担当者。無ければ
    // 表の最初のアドレス。
    defaultTo: memoEmails.length ? memoEmails : emails.slice(0, 1),
  };
}
