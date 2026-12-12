// IMAP メール取り込みツールの、画面に依らない部分（入力の組み立てと結果の言い換え）。
//
// 画面（main.js）はこれを呼んで DOM に書くだけにする。サーバーの応答の形は
// backend/app/tools/imap_gmail_archive.py の _view。

export const ICLOUD_HOST = 'imap.mail.me.com';

/** 画面に出す時間帯（利用者はみな日本）。 */
const TOKYO_OFFSET_MINUTES = 9 * 60;

/** IMAP のフォルダの、最初に選んでおく扱い（SPECIAL-USE か名前の見当から）。 */
export function initialKind(folder) {
  if (folder.special === '\\Sent') return 'sent';
  if (folder.special === '\\Archive') return 'archive';
  return '';
}

/**
 * フォルダの選択欄に出す行。保存済みの設定があればその扱いを、無ければ見当を入れる。
 * ゴミ箱は取り込めないので行に出さない。
 */
export function folderRows(available, saved) {
  const chosen = new Map((saved || []).map((f) => [f.name, f.kind]));
  return available
    .filter((f) => f.special !== '\\Trash')
    .map((f) => ({
      name: f.name,
      label: f.label,
      kind: chosen.size ? chosen.get(f.name) || '' : initialKind(f),
    }));
}

/** ゴミ箱の選択欄の初期値（保存済みの値か、\Trash を名乗るフォルダ）。 */
export function initialTrash(available, saved) {
  if (saved && available.some((f) => f.name === saved)) return saved;
  const trash = available.find((f) => f.special === '\\Trash');
  return trash ? trash.name : '';
}

/** PUT /settings の本文。パスワードは入れたときだけ送る。 */
export function buildPayload(form) {
  const payload = {
    host: form.host.trim(),
    username: form.username.trim(),
    folders: form.rows.filter((r) => r.kind).map((r) => ({ name: r.name, kind: r.kind })),
    trashFolder: form.trash,
    ageDays: Number(form.ageDays),
    intervalWeeks: Number(form.intervalWeeks),
    deleteMode: form.deleteMode,
  };
  if (form.password) payload.password = form.password;
  return payload;
}

/** ISO 8601 の日時を、日本時間の「YYYY-MM-DD HH:mm」にする。 */
export function formatDateTime(iso) {
  const time = Date.parse(iso || '');
  if (Number.isNaN(time)) return '';
  const local = new Date(time + TOKYO_OFFSET_MINUTES * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())} ` +
    `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`
  );
}

/** 前回のコピーの結果の 1 行。 */
export function describeCopy(copy) {
  if (!copy || !copy.started_at) return 'まだコピーしていません。';
  if (!copy.finished_at) return `${formatDateTime(copy.started_at)} からコピーしています。`;
  const head = `${formatDateTime(copy.finished_at)}: ${copy.cutoff} より前のメール`;
  if (copy.error) return `${head}のコピーに失敗しました（${copy.error}）`;
  const parts = [`取り込み ${copy.copied} 通`, `取り込み済み ${copy.already} 通`];
  if (copy.failed) parts.push(`失敗 ${copy.failed} 通`);
  if (copy.no_message_id) parts.push(`Message-ID 無し ${copy.no_message_id} 通`);
  const rest = copy.incomplete ? '（時間切れ。残りは次の回に続けます）' : '';
  return `${head}: ${parts.join('、')}${rest}`;
}

/**
 * 前回の削除の結果の 1 行。
 * 承認済みで、まだ削除のジョブが動いていなければ「待っています」。ジョブが時間切れで
 * 途中までだったとき（承認は残る）は、その結果と、もう一度押せば続きを移すことを出す
 * （手動のときは、ほかに続きを起動するものが無いため）。
 */
export function describeDelete(del) {
  if (!del) return 'まだ削除していません。';
  if (del.approved_cutoff && !del.incomplete) {
    return `${del.approved_cutoff} より前のメールの削除を承認しました。削除のジョブを待っています。`;
  }
  if (!del.finished_at) return 'まだ削除していません。';
  const head = `${formatDateTime(del.finished_at)}: ${del.cutoff} より前のメール`;
  if (del.error) return `${head}の削除に失敗しました（${del.error}）。もう一度承認すると、やり直します。`;
  const rest = del.incomplete ? '（時間切れで途中まで。承認ボタンをもう一度押すと、続きを移します）' : '';
  return `${head}: ゴミ箱へ移動 ${del.moved} 通、移さなかった ${del.skipped} 通${rest}`;
}

/**
 * 承認ボタンの状態。disabled が真なら押せない。hint はボタンの横に出す文。
 * 承認済みでも押せる（削除のジョブを起動できなかったときに、もう一度起動するため。
 * 同じ利用者を 2 つの実行が同時に処理しないことは、ジョブの側の印が守る）。
 */
export function approveState(view) {
  const copy = view.copy || {};
  if (!copy.finished_at) return { disabled: true, hint: 'コピーが終わると、削除を承認できます。' };
  if (copy.error) return { disabled: true, hint: '前回のコピーが失敗したので、削除は承認できません。' };
  if (!view.deleteJobAvailable) {
    return { disabled: true, hint: 'この環境には削除のジョブが無いので、削除は承認できません。' };
  }
  if (view.delete && view.delete.approved_cutoff) {
    return { disabled: false, hint: '承認済みです。削除のジョブを待っています（動かないときは、もう一度押せます）。' };
  }
  return { disabled: false, hint: '' };
}
