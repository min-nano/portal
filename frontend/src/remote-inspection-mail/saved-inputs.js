// 画面の入力内容を、Teams 会議の予定に残す形（JSON の文字）にし、戻す。
//
// 案内メールは前日に送るので、会議は先に作り、前日に画面を開き直してメールを作りたい。
// そこで会議を作るときに、読んだページの値と手で直した値を、予定の拡張プロパティに
// 残す（バックエンドの microsoft_graph.py。Outlook の画面には出ない）。残すのは
// 値だけで、保存したページのファイルそのものは残さない。
//
// 戻すときは、今の読み取りの設定と雛形で計算し直す（設定を直した後でも、新しい設定で
// 組み立てる）。会議の日時は、Outlook で予定を動かしたときのため、予定の日時を使う
// （main.js）。

const VERSION = 1;

/** 予定に残す文字を作る。read と overrides は 名前 → 値 の Map。 */
export function serializeInputs({ pageName = '', read, overrides }) {
  return JSON.stringify({
    v: VERSION,
    page: pageName,
    read: [...read],
    overrides: [...overrides],
  });
}

// [名前, 値] の並びか。
const isEntries = (list) =>
  Array.isArray(list) &&
  list.every((entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string');

/**
 * 予定に残した文字を、画面の入力内容に戻す。読めない（壊れている・知らない版）ときは null。
 */
export function parseInputs(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (data?.v !== VERSION || !isEntries(data.read) || !isEntries(data.overrides)) return null;
  return {
    pageName: typeof data.page === 'string' ? data.page : '',
    read: new Map(data.read),
    overrides: new Map(data.overrides),
  };
}

/**
 * 予定の開始・終了（'YYYY-MM-DDTHH:mm:ss'）を、会議開始日時（'YYYY-MM-DD HH:mm'）と
 * 会議の長さ（分の数字の文字）にする。読めなければ null。
 */
export function eventSlot(start, end) {
  const pattern = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/;
  const [s, e] = [pattern.exec(start || ''), pattern.exec(end || '')];
  if (!s) return null;
  const ms = (m) => Date.parse(`${m[1]}T${m[2]}:00Z`);
  const minutes = e ? (ms(e) - ms(s)) / 60000 : 0;
  return { start: `${s[1]} ${s[2]}`, minutes: minutes > 0 ? String(minutes) : null };
}
