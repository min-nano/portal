// Teams 会議の予定の時刻。
//
// 会議そのものは、ポータルのバックエンドが Microsoft Graph をアプリの権限で呼んで、
// サインインした社員の予定表に作る（POST /api/tools/remote-inspection-mail/meeting）。
// 利用者は Microsoft にサインインしない。予定の時間帯は、バックエンドが
// Tokyo Standard Time として渡す（委託元の検査は日本の時刻で決まる）。

export class TeamsError extends Error {}

/**
 * 新しい形の短い会議リンク（https://teams.microsoft.com/meet/<会議ID>?p=…）か。
 * Graph が予定に付けるのは古い長い形で、短い形は Teams が後から予定の本文に書き込む。
 */
export function isShortJoinUrl(url) {
  return /^https:\/\/teams\.microsoft\.com\/meet\/\d+(?:[?#]|$)/.test(url || '');
}

/** 日付と時刻と長さ（分）から、予定の開始・終了（時間帯なしの日時）を作る。 */
export function eventTimes(date, time, minutes) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
  const clock = /^(\d{2}):(\d{2})$/.exec(time || '');
  if (!match || !clock || !(minutes > 0)) {
    throw new TeamsError('検査の日付・開始時刻・時間を入れてください。');
  }
  // 時間帯の計算をさせないため、UTC として足し引きして文字に戻す。
  const start = Date.UTC(+match[1], +match[2] - 1, +match[3], +clock[1], +clock[2]);
  const iso = (ms) => new Date(ms).toISOString().slice(0, 19);
  return { start: iso(start), end: iso(start + minutes * 60000) };
}
