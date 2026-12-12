// 読み取りの設定（委託元の画面のどこに何があるか）を読む。
//
// 委託元のシステムの画面の作り（見出しの文言・class・id）は公開リポジトリに
// 載せず、Drive の Google ドキュメントに書いておく。ここにあるのは書式と、
// それを読む仕組みだけ。書式は 1 行に 1 つの「名前：値」（区切りは全角・半角の
// どちらのコロンでもよく、最初のコロンで区切る）。空の行と、# で始まる行は読まない。
//
//   物件名：<見出しのセルの文言>
//   工程：<工程の名前のセルの CSS セレクタ>
//   …
//
// 値の種類は名前ごとに決まっている（RULES）。見出しは、その文字と同じセルを探して
// 隣のセルを読む。CSS セレクタと正規表現は、ここで確かめて、壊れていれば知らせる。

/** 名前 → [読み取った結果での置き場所, 値の種類]。 */
const RULES = Object.freeze({
  物件名: ['labels.propertyName', 'label'],
  物件ID: ['labels.propertyId', 'label'],
  住所: ['labels.address', 'label'],
  会社名: ['labels.contactCompany', 'label'],
  担当者名: ['labels.contactName', 'label'],
  担当者TEL: ['labels.contactTel', 'label'],
  担当者携帯TEL: ['labels.contactMobile', 'label'],
  宛先: ['emailLabel', 'regex'],
  連絡欄: ['memo', 'css'],
  本人: ['me', 'regex'],
  工程: ['rows.name', 'css'],
  予定日時: ['rows.date', 'css'],
  検査員: ['rows.inspector', 'css'],
  リモート検査: ['rows.remote', 'css'],
  リモート検査の印: ['rows.remoteMark', 'text'],
  // 検査の呼び名（「配筋、躯体、防水」）。工程の名前に含まれる最初のものが {{検査種別}}。
  検査種別: ['kinds', 'list'],
});

export const RULE_NAMES = Object.freeze(Object.keys(RULES));

const KIND_NAMES = { css: 'CSS セレクタ', regex: '正規表現' };

/** 何も読まない設定（設定が無いとき）。 */
export function emptyRules() {
  return { labels: {}, emailLabel: null, memo: '', me: null, rows: {}, kinds: [] };
}

// Google ドキュメントは、打った引用符を飾りの引用符（“ ” ‘ ’）に変えることがある。
// CSS セレクタの [id$="…"] などが壊れないよう、まっすぐな引用符に戻す。
function straightQuotes(text) {
  return text.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'");
}

function check(kind, value, fragment) {
  if (kind === 'css') {
    fragment.querySelector(value); // 壊れていれば SyntaxError
    return value;
  }
  if (kind === 'regex') return new RegExp(value);
  if (kind === 'list') return value.split(/[、，,\s]+/).filter(Boolean);
  return value;
}

/**
 * 読み取りの設定の文を読む。
 *
 * @param {string} text
 * @param {Document} [doc] CSS セレクタを確かめる文書（テスト用）
 * @returns {{ rules: object, unknown: string[], errors: string[] }}
 *   unknown は知らない名前、errors は読めなかった行の説明。どちらも、その行を
 *   飛ばして残りを使う。
 */
export function parseReadingRules(text, doc = document) {
  const rules = emptyRules();
  const unknown = [];
  const errors = [];
  const fragment = doc.createDocumentFragment();
  String(text || '')
    .split(/\r?\n/)
    .forEach((raw) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      const match = /^([^:：]+)[:：](.*)$/.exec(line);
      if (!match) {
        errors.push(`「名前：値」の形ではありません: ${line}`);
        return;
      }
      const name = match[1].trim();
      const value = straightQuotes(match[2].trim());
      const rule = Object.hasOwn(RULES, name) ? RULES[name] : null;
      if (!rule) {
        unknown.push(name);
        return;
      }
      if (!value) return;
      const [path, kind] = rule;
      let checked;
      try {
        checked = check(kind, value, fragment);
      } catch {
        errors.push(`「${name}」の${KIND_NAMES[kind]}が読めません: ${value}`);
        return;
      }
      const [group, key] = path.split('.');
      if (key) rules[group][key] = checked;
      else rules[group] = checked;
    });
  return { rules, unknown, errors };
}
