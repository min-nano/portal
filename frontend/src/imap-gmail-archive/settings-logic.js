// IMAP メール取り込みツールの、画面に依らない部分（入力の組み立てと結果の言い換え）。
//
// 画面（main.js）はこれを呼んで DOM に書くだけにする。サーバーの応答の形は
// backend/app/tools/imap_gmail_archive.py の _view。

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
      oldCount: typeof f.oldCount === 'number' ? f.oldCount : null,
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
  // 既定の書き出し先は無いので、書き出すときはフォルダを選んでもらう（サーバーも同じく断る）。
  if (form.driveExport === 'on' && !form.driveTarget) {
    throw new Error('Google ドライブへ書き出すときは、書き出し先のフォルダを選んでください。');
  }
  const payload = {
    host: form.host.trim(),
    username: form.username.trim(),
    folders: form.rows.filter((r) => r.kind).map((r) => ({ name: r.name, kind: r.kind })),
    trashFolder: form.trash,
    ageDays: Number(form.ageDays),
    intervalWeeks: Number(form.intervalWeeks),
    deleteMode: form.deleteMode,
    driveExport: form.driveExport === 'on',
    driveExportFolder: form.driveTarget ? { id: form.driveTarget.id, name: form.driveTarget.name } : null,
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

/** 接続の確認で数えた、フォルダの対象の件数の書き方（数えていなければ空）。cutoff はサーバーが数えた境目。 */
export function describeOldCount(row, cutoff) {
  if (!cutoff || row.oldCount === null || row.oldCount === undefined) return '';
  return `${cutoff} より前のメール ${row.oldCount.toLocaleString('ja-JP')} 通`;
}

/** 前回のドライランの結果の 1 行。 */
export function describeDryRun(dr) {
  if (!dr || (!dr.pending && !dr.finished_at)) {
    return 'まだドライランをしていません。押すと、コピーする予定のメールを、何も書き込まずに数えます。';
  }
  if (dr.pending) {
    return 'ドライランを依頼しました。ジョブを待っています（しばらくたっても変わらないときは、もう一度押してください）。';
  }
  const head = `${formatDateTime(dr.finished_at)}: ${dr.cutoff} より前のメール`;
  if (dr.error) return `${head}のドライランに失敗しました（${dr.error}）`;
  const parts = [
    `コピーする予定 ${dr.to_copy} 通`,
    `Gmail にあるもの ${dr.already} 通（うち Gmail のゴミ箱・迷惑メールに無いもの ${dr.deletable} 通）`,
  ];
  if (dr.no_message_id) parts.push(`Message-ID が無いので取り込まないもの ${dr.no_message_id} 通`);
  const rest = dr.incomplete ? '（時間切れで途中まで。もう一度押すと、最初から数え直します）' : '';
  return `${head}: ${parts.join('、')}${rest}`;
}

/** ドライランのボタンの状態。 */
export function dryRunState(view) {
  if (!view.dryRunJobAvailable) {
    return { disabled: true, hint: 'この環境にはドライランのジョブがありません（本番で使えます）。' };
  }
  if (!view.passwordSet || !(view.folders || []).length) {
    return { disabled: true, hint: '設定を保存すると、ドライランができます。' };
  }
  return { disabled: false, hint: '' };
}

/** 書き出しに失敗したとき、いつやり直すか。その日に続けて 3 回失敗したら、ジョブは次の日まで飛ばす
 *  （設定を保存し直せば、次の回でまた試す。app/mail_archive/drive_export_job.py の MAX_TRIES_PER_DAY・EXPORT_HOUR）。 */
function driveExportRetry(result) {
  return result.tries >= 3
    ? '次の日の 6:00 の回でやり直します（設定を保存し直せば、次の回でやり直します）。'
    : '次の回にやり直します。';
}

/**
 * Google ドライブへの書き出しの、前回の結果の 1 行。enabled は今の設定（書き出すかどうか）、
 * available は書き出しのジョブがこの環境に用意されているか。
 * 書き出しをやめた後は、ジョブが古いファイルだけを消していく（stopped）。
 */

export function describeDriveExport(result, enabled, available = true) {
  // 書き出しを「する」に戻した直後は、やめていた間の片付けの結果が残っている。次の回まではまだ動いていない扱い。
  if (!result || !result.finished_at || (enabled && result.stopped)) {
    if (!enabled) return '';
    return available
      ? 'Google ドライブへの書き出し: まだ動いていません（1 日 1 回、サーバーのジョブが書き出します）。'
      : 'Google ドライブへの書き出し: この環境には書き出しのジョブが用意されていないので、動きません（管理者の設定が要ります）。';
  }
  const head = `Google ドライブへの書き出し（${formatDateTime(result.finished_at)}）`;
  if (result.stopped) {
    const more = (result.failures || []).length ? '片付けられなかったものは下の一覧を見てください。' : '';
    if (result.error) return `${head}: 古いファイルを消せませんでした（${result.error}）。${driveExportRetry(result)}${more}`;
    return `${head}: 書き出しをやめたので、古いファイル ${result.deleted} 個を消しました。${more}`;
  }
  if (result.error) return `${head}: 失敗しました（${result.error}）。${driveExportRetry(result)}`;
  const parts = [`${result.since} からのメールを ${result.written} 通書き出し`, `書き出し済み ${result.already} 通`];
  if (result.failed) parts.push(`失敗 ${result.failed} 件`);
  if (result.deleted) parts.push(`古いファイル ${result.deleted} 個を削除`);
  const rest = result.incomplete ? '（時間切れ。残りは次の回に書き出します）' : '';
  return `${head}: ${parts.join('、')}${rest}`;
}

/** 失敗・見送りの一覧の 1 行（日付・フォルダ・件名のうち、あるものだけを並べる）。 */
export function describeIssue(issue) {
  const place = `${issue.folder || ''}${issue.subject ? `「${issue.subject}」` : ''}`;
  const head = [issue.date, place].filter(Boolean).join(' ');
  if (!issue.reason) return head;
  return head ? `${head}: ${issue.reason}` : issue.reason;
}

/** 書き出し先のフォルダの欄の表示（選んだフォルダの名前か、まだ選んでいないこと）。 */
export function describeDriveTarget(target) {
  return target ? `「${target.name || target.id}」` : '選んでいません';
}

/** 書き出し先のフォルダを Google ドライブで開く URL（まだ無ければ空）。 */
export function driveFolderUrl(folderId) {
  return folderId ? `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}` : '';
}
