// IMAP メール取り込みツールの、画面に依らない部分（imap-gmail-archive/settings-logic.js）。

import { describe, expect, it } from 'vitest';
import {
  approveState,
  buildPayload,
  describeCopy,
  describeDelete,
  describeDriveExport,
  describeIssue,
  describeDriveTarget,
  describeDryRun,
  describeOldCount,
  driveFolderUrl,
  dryRunState,
  folderRows,
  formatDateTime,
  initialKind,
  initialTrash,
} from '../src/imap-gmail-archive/settings-logic.js';

const AVAILABLE = [
  { name: 'INBOX', label: 'INBOX', special: null },
  { name: 'Sent Messages', label: 'Sent Messages', special: '\\Sent' },
  { name: 'Archive', label: 'Archive', special: '\\Archive' },
  { name: 'Deleted Messages', label: 'Deleted Messages', special: '\\Trash' },
];

describe('フォルダの選択欄', () => {
  it('SPECIAL-USE から最初の扱いを決める', () => {
    expect(initialKind({ special: '\\Sent' })).toBe('sent');
    expect(initialKind({ special: '\\Archive' })).toBe('archive');
    expect(initialKind({ special: null })).toBe('');
  });

  it('保存済みが無ければ見当を入れ、ゴミ箱は出さない', () => {
    expect(folderRows(AVAILABLE, [])).toEqual([
      { name: 'INBOX', label: 'INBOX', kind: '', oldCount: null },
      { name: 'Sent Messages', label: 'Sent Messages', kind: 'sent', oldCount: null },
      { name: 'Archive', label: 'Archive', kind: 'archive', oldCount: null },
    ]);
    expect(folderRows(AVAILABLE, undefined)[1].kind).toBe('sent');
  });

  it('保存済みがあれば、その扱いだけを入れる', () => {
    const rows = folderRows(AVAILABLE, [{ name: 'INBOX', kind: 'archive' }]);
    expect(rows.map((r) => r.kind)).toEqual(['archive', '', '']);
  });

  it('ゴミ箱は保存済みの値か、\\Trash を名乗るフォルダ', () => {
    expect(initialTrash(AVAILABLE, 'Archive')).toBe('Archive');
    expect(initialTrash(AVAILABLE, 'Gone')).toBe('Deleted Messages');
    expect(initialTrash(AVAILABLE.slice(0, 2), '')).toBe('');
  });
});

describe('保存する中身', () => {
  const form = {
    host: ' imap.mail.me.com ',
    username: ' me@icloud.com ',
    password: '',
    rows: [
      { name: 'INBOX', kind: '' },
      { name: 'Sent Messages', kind: 'sent' },
    ],
    trash: 'Deleted Messages',
    ageDays: '30',
    intervalWeeks: '2',
    deleteMode: 'auto',
  };

  it('取り込むフォルダだけを、数は数として送る。パスワードは空なら送らない', () => {
    expect(buildPayload(form)).toEqual({
      host: 'imap.mail.me.com',
      username: 'me@icloud.com',
      folders: [{ name: 'Sent Messages', kind: 'sent' }],
      trashFolder: 'Deleted Messages',
      ageDays: 30,
      intervalWeeks: 2,
      deleteMode: 'auto',
      driveExport: false,
      driveExportFolder: null,
    });
  });

  it('書き出し先のフォルダは、選んだときだけ id と名前を送る', () => {
    expect(buildPayload({ ...form, driveTarget: { id: 'f9', name: '受け箱' } }).driveExportFolder).toEqual({
      id: 'f9',
      name: '受け箱',
    });
    expect(describeDriveTarget({ id: 'f9', name: '受け箱' })).toBe('「受け箱」');
    expect(describeDriveTarget({ id: 'f9', name: '' })).toBe('「f9」');
    expect(describeDriveTarget(null)).toBe('選んでいません');
  });

  it('Google ドライブへの書き出しは、選んだときだけ真。書き出すならフォルダが要る', () => {
    const target = { id: 'f9', name: '受け箱' };
    expect(buildPayload({ ...form, driveExport: 'on', driveTarget: target }).driveExport).toBe(true);
    expect(() => buildPayload({ ...form, driveExport: 'on', driveTarget: null })).toThrow('フォルダを選んでください');
    expect(buildPayload({ ...form, driveExport: 'off' }).driveExport).toBe(false);
  });

  it('入れたパスワードは送る', () => {
    expect(buildPayload({ ...form, password: 'pw' }).password).toBe('pw');
  });
});

describe('前回の結果', () => {
  it('日時は日本時間で出す', () => {
    expect(formatDateTime('2026-12-12T02:05:00+00:00')).toBe('2026-12-12 11:05');
    expect(formatDateTime('')).toBe('');
    expect(formatDateTime(undefined)).toBe('');
  });

  it('コピーの結果', () => {
    expect(describeCopy(null)).toBe('まだコピーしていません。');
    expect(describeCopy({ started_at: '2026-12-12T01:00:00Z' })).toBe('2026-12-12 10:00 からコピーしています。');
    const done = {
      started_at: '2026-12-12T01:00:00Z',
      finished_at: '2026-12-12T02:00:00Z',
      cutoff: '2026-11-12',
      copied: 3,
      already: 2,
      failed: 0,
      no_message_id: 0,
    };
    expect(describeCopy(done)).toBe('2026-12-12 11:00: 2026-11-12 より前のメール: 取り込み 3 通、取り込み済み 2 通');
    expect(describeCopy({ ...done, failed: 1, no_message_id: 2, incomplete: true })).toBe(
      '2026-12-12 11:00: 2026-11-12 より前のメール: 取り込み 3 通、取り込み済み 2 通、失敗 1 通、' +
        'Message-ID 無し 2 通（時間切れ。残りは次の回に続けます）'
    );
    expect(describeCopy({ ...done, error: 'ログインできません' })).toBe(
      '2026-12-12 11:00: 2026-11-12 より前のメールのコピーに失敗しました（ログインできません）'
    );
  });

  it('削除の結果', () => {
    expect(describeDelete(null)).toBe('まだ削除していません。');
    expect(describeDelete({})).toBe('まだ削除していません。');
    expect(describeDelete({ approved_cutoff: '2026-11-12' })).toBe(
      '2026-11-12 より前のメールの削除を承認しました。削除のジョブを待っています。'
    );
    const done = { finished_at: '2026-12-12T03:00:00Z', cutoff: '2026-11-12', moved: 5, skipped: 1 };
    expect(describeDelete(done)).toBe('2026-12-12 12:00: 2026-11-12 より前のメール: ゴミ箱へ移動 5 通、移さなかった 1 通');
    expect(describeDelete({ ...done, error: 'ゴミ箱がありません' })).toBe(
      '2026-12-12 12:00: 2026-11-12 より前のメールの削除に失敗しました（ゴミ箱がありません）。もう一度承認すると、やり直します。'
    );
    // 時間切れで途中まで。承認は残るが、待っているとは出さない
    expect(describeDelete({ ...done, incomplete: true, approved_cutoff: '2026-11-12' })).toBe(
      '2026-12-12 12:00: 2026-11-12 より前のメール: ゴミ箱へ移動 5 通、移さなかった 1 通' +
        '（時間切れで途中まで。承認ボタンをもう一度押すと、続きを移します）'
    );
  });

  it('承認ボタンの状態', () => {
    const done = { finished_at: 'x' };
    expect(approveState({ copy: null })).toEqual({ disabled: true, hint: 'コピーが終わると、削除を承認できます。' });
    expect(approveState({ copy: { finished_at: 'x', error: 'e' }, deleteJobAvailable: true })).toEqual({
      disabled: true,
      hint: '前回のコピーが失敗したので、削除は承認できません。',
    });
    expect(approveState({ copy: done, deleteJobAvailable: false })).toEqual({
      disabled: true,
      hint: 'この環境には削除のジョブが無いので、削除は承認できません。',
    });
    expect(approveState({ copy: done, deleteJobAvailable: true, delete: { approved_cutoff: 'd' } })).toEqual({
      disabled: false,
      hint: '承認済みです。削除のジョブを待っています（動かないときは、もう一度押せます）。',
    });
    expect(approveState({ copy: done, deleteJobAvailable: true, delete: null })).toEqual({ disabled: false, hint: '' });
  });
});

describe('ドライランと件数', () => {
  it('接続の確認で数えた件数', () => {
    expect(folderRows([{ name: 'A', label: 'A', special: null, oldCount: 1234 }], [])[0].oldCount).toBe(1234);
    expect(describeOldCount({ oldCount: 1234 }, '2026-11-12')).toBe('2026-11-12 より前のメール 1,234 通');
    expect(describeOldCount({ oldCount: 0 }, '2026-11-12')).toBe('2026-11-12 より前のメール 0 通');
    expect(describeOldCount({ oldCount: 3 }, null)).toBe('');
    expect(describeOldCount({ oldCount: null }, '2026-11-12')).toBe('');
    expect(describeOldCount({}, '2026-11-12')).toBe('');
  });

  it('ドライランの結果', () => {
    expect(describeDryRun(null)).toContain('まだドライランをしていません');
    expect(describeDryRun({ pending: false })).toContain('まだドライランをしていません');
    expect(describeDryRun({ pending: true, finished_at: 'x' })).toContain('ドライランを依頼しました。ジョブを待っています');
    const done = {
      finished_at: '2026-12-12T03:00:00Z',
      cutoff: '2026-11-12',
      to_copy: 5,
      already: 3,
      deletable: 2,
      no_message_id: 0,
    };
    expect(describeDryRun(done)).toBe(
      '2026-12-12 12:00: 2026-11-12 より前のメール: コピーする予定 5 通、' +
        'Gmail にあるもの 3 通（うち Gmail のゴミ箱・迷惑メールに無いもの 2 通）'
    );
    expect(describeDryRun({ ...done, no_message_id: 1, incomplete: true })).toBe(
      '2026-12-12 12:00: 2026-11-12 より前のメール: コピーする予定 5 通、' +
        'Gmail にあるもの 3 通（うち Gmail のゴミ箱・迷惑メールに無いもの 2 通）、' +
        'Message-ID が無いので取り込まないもの 1 通（時間切れで途中まで。もう一度押すと、最初から数え直します）'
    );
    expect(describeDryRun({ ...done, error: 'ログインできません' })).toBe(
      '2026-12-12 12:00: 2026-11-12 より前のメールのドライランに失敗しました（ログインできません）'
    );
  });

  it('ドライランのボタンの状態', () => {
    expect(dryRunState({ dryRunJobAvailable: false })).toEqual({
      disabled: true,
      hint: 'この環境にはドライランのジョブがありません（本番で使えます）。',
    });
    expect(dryRunState({ dryRunJobAvailable: true, passwordSet: true, folders: [] }).disabled).toBe(true);
    expect(dryRunState({ dryRunJobAvailable: true, passwordSet: true }).disabled).toBe(true);
    expect(dryRunState({ dryRunJobAvailable: true, passwordSet: false }).hint).toBe(
      '設定を保存すると、ドライランができます。'
    );
    expect(dryRunState({ dryRunJobAvailable: true, passwordSet: true, folders: [{}] })).toEqual({
      disabled: false,
      hint: '',
    });
  });
});

describe('Google ドライブへの書き出し', () => {
  const done = {
    finished_at: '2026-12-12T21:00:00Z',
    since: '2026-12-11',
    written: 4,
    already: 10,
    failed: 0,
    deleted: 0,
    incomplete: false,
    error: null,
  };

  it('まだ動いていなければ、書き出すときだけそう出す', () => {
    expect(describeDriveExport(null, true)).toContain('まだ動いていません');
    expect(describeDriveExport({ started_at: 'x' }, true)).toContain('まだ動いていません');
    expect(describeDriveExport(null, false)).toBe('');
    expect(describeDriveExport(null, true, false)).toContain('ジョブが用意されていない');
    expect(describeDriveExport(null, false, false)).toBe('');
  });

  it('件数と、失敗・削除・時間切れを出す', () => {
    expect(describeDriveExport(done, true)).toBe(
      'Google ドライブへの書き出し（2026-12-13 06:00）: 2026-12-11 からのメールを 4 通書き出し、書き出し済み 10 通'
    );
    expect(describeDriveExport({ ...done, failed: 2, deleted: 5, incomplete: true }, true)).toBe(
      'Google ドライブへの書き出し（2026-12-13 06:00）: 2026-12-11 からのメールを 4 通書き出し、書き出し済み 10 通、' +
        '失敗 2 件、古いファイル 5 個を削除（時間切れ。残りは次の回に書き出します）'
    );
    expect(describeDriveExport({ ...done, error: 'ログインできません' }, true)).toBe(
      'Google ドライブへの書き出し（2026-12-13 06:00）: 失敗しました（ログインできません）。次の回にやり直します。'
    );
    // その日に続けて 3 回失敗したら、次の日まで飛ばされる。
    expect(describeDriveExport({ ...done, error: 'ログインできません', tries: 3 }, true)).toBe(
      'Google ドライブへの書き出し（2026-12-13 06:00）: 失敗しました（ログインできません）。' +
        '次の日の 6:00 の回でやり直します（設定を保存し直せば、次の回でやり直します）。'
    );
  });

  it('やめた後は、古いファイルを消した結果を出す', () => {
    const stopped = { finished_at: '2026-12-12T21:00:00Z', stopped: true, deleted: 3, error: null };
    expect(describeDriveExport(stopped, false)).toBe(
      'Google ドライブへの書き出し（2026-12-13 06:00）: 書き出しをやめたので、古いファイル 3 個を消しました。'
    );
    expect(describeDriveExport({ ...stopped, failures: [{ reason: '手で消して' }] }, false)).toBe(
      'Google ドライブへの書き出し（2026-12-13 06:00）: 書き出しをやめたので、古いファイル 3 個を消しました。片付けられなかったものは下の一覧を見てください。'
    );
    expect(describeDriveExport({ ...stopped, error: '一覧を読めません' }, false)).toBe(
      'Google ドライブへの書き出し（2026-12-13 06:00）: 古いファイルを消せませんでした（一覧を読めません）。次の回にやり直します。'
    );
    expect(describeDriveExport({ ...stopped, error: '一覧を読めません', tries: 3 }, false)).toContain('次の日の 6:00 の回でやり直します');
    // 「する」に戻したら、次の回までは、まだ動いていない扱い。
    expect(describeDriveExport(stopped, true)).toContain('まだ動いていません');
  });

  it('フォルダの URL は id があるときだけ作る', () => {
    expect(driveFolderUrl('abc_123')).toBe('https://drive.google.com/drive/folders/abc_123');
    expect(driveFolderUrl('')).toBe('');
    expect(driveFolderUrl(undefined)).toBe('');
  });

  it('失敗の 1 行は、あるものだけを並べる', () => {
    expect(describeIssue({ date: '2026-12-12', folder: '受信トレイ', subject: '見積', reason: '書けません' })).toBe(
      '2026-12-12 受信トレイ「見積」: 書けません'
    );
    expect(describeIssue({ date: '', folder: 'Sent', subject: '', reason: '開けません' })).toBe('Sent: 開けません');
    expect(describeIssue({ date: '', folder: '', subject: '', reason: '消せません' })).toBe('消せません');
    expect(describeIssue({ date: '2026-12-12', folder: '受信トレイ', subject: '見積' })).toBe('2026-12-12 受信トレイ「見積」');
  });
});
