// @vitest-environment jsdom
//
// IMAP メール取り込みツールの画面（imap-gmail-archive/main.js）。
//
// API は偽物に差し替え、実際のページのマークアップ（page.html）の上で
// 「接続を確かめる → フォルダを選んで保存 → 前回の結果を見て削除を承認する」の
// 流れと、失敗の出し方を確かめる。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ prepare: null, api: null, send: null, pick: null }));

vi.mock('../src/page-start.js', () => ({
  startPage: ({ prepare }) => {
    mocks.prepare = prepare;
  },
}));
vi.mock('../src/drive-picker.js', () => ({
  pickFile: (...args) => mocks.pick(...args),
}));
vi.mock('../src/api.js', () => ({
  apiGet: (path) => mocks.api(path),
  apiSendJson: (...args) => mocks.send(...args),
}));

const API = '/api/tools/imap-gmail-archive';
const FOLDERS = [
  { name: 'INBOX', label: 'INBOX', special: null },
  { name: 'Sent Messages', label: 'Sent Messages', special: '\\Sent' },
  { name: 'Deleted Messages', label: 'Deleted Messages', special: '\\Trash' },
];

function emptyView(extra = {}) {
  return {
    configured: false,
    host: '',
    username: '',
    passwordSet: false,
    folders: [],
    trashFolder: '',
    availableFolders: [],
    ageDays: 30,
    intervalWeeks: 4,
    deleteMode: 'manual',
    copy: null,
    delete: null,
    deleteJobAvailable: true,
    dryRunJobAvailable: true,
    dryRun: null,
    ...extra,
  };
}

const savedView = (extra = {}) =>
  emptyView({
    configured: true,
    host: 'imap.mail.me.com',
    username: 'me@icloud.com',
    passwordSet: true,
    folders: [{ name: 'Sent Messages', label: 'Sent Messages', kind: 'sent' }],
    trashFolder: 'Deleted Messages',
    availableFolders: FOLDERS,
    copy: {
      started_at: '2026-12-12T01:00:00Z',
      finished_at: '2026-12-12T02:00:00Z',
      cutoff: '2026-11-12',
      copied: 3,
      already: 0,
      failed: 1,
      no_message_id: 0,
      failures: [{ date: '2026-11-01 09:00', folder: 'Sent Messages', subject: '件名', reason: '大きすぎます' }],
    },
    ...extra,
  });

let initial;

async function open() {
  vi.resetModules();
  document.body.innerHTML = readFileSync(resolve('src/imap-gmail-archive/page.html'), 'utf8');
  await import('../src/imap-gmail-archive/main.js');
  await mocks.prepare();
}

const $ = (id) => document.getElementById(id);
const flush = () => new Promise((r) => setTimeout(r, 0));
const click = async (id) => {
  $(id).click();
  for (let i = 0; i < 3; i++) await flush();
};
const message = () => $('message').innerText || '';

beforeEach(() => {
  initial = emptyView();
  mocks.api = vi.fn(async () => initial);
  mocks.send = vi.fn();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('はじめての設定', () => {
  it('接続を確かめるとフォルダが出る', async () => {
    await open();
    expect(mocks.api).toHaveBeenCalledWith(`${API}/settings`);
    expect($('resultCard').hidden).toBe(true);
    expect($('removeBtn').hidden).toBe(true);
    expect($('foldersHint').hidden).toBe(false);

    expect($('host').placeholder).toBe('imap.example.com');
    $('host').value = 'imap.mail.me.com';
    $('username').value = 'me@icloud.com';
    $('password').value = 'app-pass';
    mocks.send.mockResolvedValueOnce({
      folders: [{ ...FOLDERS[0], oldCount: 12 }, { ...FOLDERS[1], oldCount: null }, FOLDERS[2]],
      cutoff: '2026-11-12',
    });
    await click('checkBtn');

    expect(mocks.send).toHaveBeenCalledWith(`${API}/connection`, 'POST', {
      host: 'imap.mail.me.com',
      username: 'me@icloud.com',
      password: 'app-pass',
      ageDays: 30,
    });
    const counts = [...$('folders').querySelectorAll('.archive-count')].map((c) => c.textContent);
    expect(counts).toEqual(['2026-11-12 より前のメール 12 通']); // 数えられなかったフォルダには出さない
    const selects = [...$('folders').querySelectorAll('select')];
    selects.forEach((select) => expect($('folders').querySelector(`label[for="${select.id}"]`)).not.toBeNull()); // ラベルは上、選択と結び付ける
    expect(selects.map((s) => s.dataset.name)).toEqual(['INBOX', 'Sent Messages']); // ゴミ箱は出さない
    expect(selects.map((s) => s.value)).toEqual(['', 'sent']);
    expect($('trash').value).toBe('Deleted Messages');
    expect($('foldersHint').hidden).toBe(true);
    expect(message()).toContain('接続できました（フォルダ 3 個）');
  });

  it('保存すると、選んだフォルダとパスワードを送り、結果の欄を出す', async () => {
    await open();
    $('host').value = 'imap.mail.me.com';
    $('username').value = 'me@icloud.com';
    $('password').value = 'app-pass';
    mocks.send.mockResolvedValueOnce({ folders: FOLDERS });
    await click('checkBtn');
    $('intervalWeeks').value = '1';
    $('deleteMode').value = 'auto';
    mocks.send.mockResolvedValueOnce(savedView({ copy: null, intervalWeeks: 1, deleteMode: 'auto' }));
    await click('saveBtn');

    expect(mocks.send).toHaveBeenLastCalledWith(`${API}/settings`, 'PUT', {
      host: 'imap.mail.me.com',
      username: 'me@icloud.com',
      password: 'app-pass',
      folders: [{ name: 'Sent Messages', kind: 'sent' }],
      trashFolder: 'Deleted Messages',
      ageDays: 30,
      intervalWeeks: 1,
      deleteMode: 'auto',
      driveExport: false,
      driveExportFolder: null,
    });
    expect($('password').value).toBe(''); // パスワードは画面に残さない
    expect($('passwordHint').textContent).toContain('保存済み');
    expect($('resultCard').hidden).toBe(false);
    expect($('copyResult').textContent).toBe('まだコピーしていません。');
    expect($('approveBtn').disabled).toBe(true);
    expect(message()).toContain('保存しました');
  });

  it('失敗はメッセージ欄に出し、ボタンは押せるまま', async () => {
    await open();
    mocks.send.mockRejectedValueOnce(new Error('IMAP にログインできませんでした。'));
    await click('checkBtn');
    expect(message()).toBe('IMAP にログインできませんでした。');
    expect($('message').style.color).toBe('red');
    expect($('checkBtn').disabled).toBe(false);
  });
});

describe('保存済みの設定', () => {
  beforeEach(() => {
    initial = savedView();
  });

  it('設定と前回の結果を出す', async () => {
    await open();
    expect($('host').value).toBe('imap.mail.me.com');
    expect($('removeBtn').hidden).toBe(false);
    expect($('copyResult').textContent).toContain('取り込み 3 通');
    expect($('copyIssues').hidden).toBe(false);
    expect($('copyIssueList').textContent).toBe('2026-11-01 09:00 Sent Messages「件名」: 大きすぎます');
    expect($('deleteIssues').hidden).toBe(true);
    expect($('deleteResult').textContent).toBe('まだ削除していません。');
    expect($('approveBtn').disabled).toBe(false);
    expect($('approveHint').textContent).toBe('');
  });

  it('承認すると削除のジョブを起動し、承認済みになる', async () => {
    await open();
    mocks.send.mockResolvedValueOnce(savedView({ delete: { approved_cutoff: '2026-11-12' } }));
    await click('approveBtn');
    expect(window.confirm.mock.calls[0][0]).toContain('2026-11-12 より前のメール');
    expect(mocks.send).toHaveBeenCalledWith(`${API}/approve`, 'POST', { cutoff: '2026-11-12' });
    expect($('deleteResult').textContent).toContain('承認しました');
    expect($('approveBtn').disabled).toBe(false); // ジョブが動かなかったときのために、もう一度押せる
    expect($('approveHint').textContent).toContain('承認済み');
    expect(message()).toContain('削除のジョブを起動しました');
  });

  it('承認を取りやめれば何も送らない', async () => {
    window.confirm.mockReturnValue(false);
    await open();
    await click('approveBtn');
    await click('removeBtn');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('移さなかったメールの一覧を出す', async () => {
    initial = savedView({
      delete: {
        finished_at: '2026-12-12T03:00:00Z',
        cutoff: '2026-11-12',
        moved: 1,
        skipped: 1,
        skips: [{ date: '', folder: 'Sent Messages', subject: 's', reason: 'Gmail に見つからない' }],
      },
    });
    await open();
    expect($('deleteIssues').hidden).toBe(false);
    expect($('deleteIssueList').children).toHaveLength(1);
  });

  it('Google ドライブへの書き出しの選択と前回の結果、フォルダへのリンクを出す', async () => {
    await open();
    expect($('driveExport').value).toBe('off');
    expect($('driveExportResult').textContent).toBe('');
    expect($('driveExportFolder').hidden).toBe(true);
    expect($('driveExportIssues').hidden).toBe(true);

    initial = savedView({
      driveExport: true,
      driveExportFolderId: 'folder-1',
      driveExportResult: {
        finished_at: '2026-12-12T21:00:00Z',
        since: '2026-12-11',
        written: 2,
        already: 0,
        failed: 1,
        deleted: 0,
        failures: [{ date: '2026-12-12 09:00', folder: '受信トレイ', subject: '見積', reason: '書けません' }],
      },
    });
    await open();
    expect($('driveExport').value).toBe('on');
    expect($('driveExportResult').textContent).toContain('2 通書き出し');
    expect($('driveExportFolder').hidden).toBe(false);
    expect($('driveExportLink').getAttribute('href')).toBe('https://drive.google.com/drive/folders/folder-1');
    expect($('driveExportIssues').hidden).toBe(false);
    expect($('driveExportIssueList').textContent).toBe('2026-12-12 09:00 受信トレイ「見積」: 書けません');
    // 「する」に戻した直後は、やめていた間の片付けの一覧を出さない。
    const cleanup = { finished_at: '2026-12-12T21:00:00Z', stopped: true, deleted: 0, failures: [{ reason: '手で消して' }] };
    initial = savedView({ driveExport: false, driveExportResult: cleanup });
    await open();
    expect($('driveExportIssues').hidden).toBe(false);
    initial = savedView({ driveExport: true, driveExportResult: cleanup });
    await open();
    expect($('driveExportIssues').hidden).toBe(true);

    // フォルダを選んだら、選んだフォルダを開く。
    initial = savedView({ driveExport: true, driveExportFolderId: 'folder-1', driveExportTarget: { id: 'mine', name: '受け箱' } });
    await open();
    expect($('driveExportLink').getAttribute('href')).toBe('https://drive.google.com/drive/folders/mine');
    // 選択を外したあとは、ジョブが前回書いたフォルダを開く。どちらも無ければ出さない。
    initial = savedView({ driveExport: false, driveExportFolderId: 'mine' });
    await open();
    expect($('driveExportLink').getAttribute('href')).toBe('https://drive.google.com/drive/folders/mine');
    initial = savedView({ driveExport: false, driveExportFolderId: '' });
    await open();
    expect($('driveExportFolder').hidden).toBe(true);

    initial = savedView({ driveExport: true, driveExportJobAvailable: false });
    await open();
    expect($('driveExportResult').textContent).toContain('ジョブが用意されていない');

    // フォルダを選ばずに「する」で保存しようとすると、送らずに知らせる。
    expect($('driveExportTargetName').textContent).toBe('選んでいません');
    expect($('driveExportClearBtn').hidden).toBe(true);
    const sent = mocks.send.mock.calls.length;
    $('driveExport').value = 'on';
    await click('saveBtn');
    expect(mocks.send.mock.calls.length).toBe(sent);
    expect(message()).toContain('フォルダを選んでください');

    // 書き出し先のフォルダを選ぶ（キャンセルなら変えない）、選択を外す。
    mocks.pick = vi.fn(async () => null);
    await click('driveExportPickBtn');
    expect($('driveExportTargetName').textContent).toBe('選んでいません');
    mocks.pick = vi.fn(async () => ({ id: 'f9', name: '受け箱', mimeType: 'application/vnd.google-apps.folder' }));
    await click('driveExportPickBtn');
    expect(mocks.pick).toHaveBeenCalledWith({ title: '書き出し先のフォルダを選択', selectFolder: true });
    expect($('driveExportTargetName').textContent).toBe('「受け箱」');
    expect($('driveExportClearBtn').hidden).toBe(false);
    mocks.send.mockResolvedValueOnce(savedView({ driveExport: true, driveExportTarget: { id: 'f9', name: '受け箱' } }));
    await click('saveBtn');
    expect(mocks.send.mock.calls.at(-1)[2].driveExportFolder).toEqual({ id: 'f9', name: '受け箱' });
    expect($('driveExportTargetName').textContent).toBe('「受け箱」');
    await click('driveExportClearBtn');
    expect($('driveExportTargetName').textContent).toBe('選んでいません');
    expect($('driveExportClearBtn').hidden).toBe(true);

    $('driveExport').value = 'off';
    mocks.send.mockResolvedValueOnce(savedView({ driveExport: false }));
    await click('saveBtn');
    expect(mocks.send.mock.calls.at(-1)[2].driveExport).toBe(false);
    expect(mocks.send.mock.calls.at(-1)[2].driveExportFolder).toBeNull();
  });

  it('ドライランを依頼し、コピーする予定の一覧を出す', async () => {
    await open();
    expect($('dryRunCard').hidden).toBe(false);
    expect($('dryRunBtn').disabled).toBe(false);
    const done = {
      finished_at: '2026-12-12T03:00:00Z',
      cutoff: '2026-11-12',
      to_copy: 1,
      already: 0,
      deletable: 0,
      no_message_id: 0,
      copies: [{ date: '2026-11-01 09:00', folder: 'Sent Messages', subject: '件名', reason: '' }],
    };
    mocks.send.mockResolvedValueOnce(savedView({ dryRun: { pending: true, requested_at: 'x' } }));
    await click('dryRunBtn');
    expect(mocks.send).toHaveBeenCalledWith(`${API}/dry-run`, 'POST', {});
    expect($('dryRunResult').textContent).toContain('ドライランを依頼しました。ジョブを待っています');
    expect(message()).toContain('ドライランのジョブを起動しました');
    mocks.send.mockResolvedValueOnce(savedView({ dryRun: done }));
    await click('dryRunBtn');
    expect($('dryRunIssues').hidden).toBe(false);
    expect($('dryRunIssueList').textContent).toBe('2026-11-01 09:00 Sent Messages「件名」'); // 理由の無い行は「:」を付けない
  });

  it('ドライランを待っている間は結果を取りに行き、入力中の欄は消さない', async () => {
    initial = savedView({ dryRun: { pending: true, requested_at: 'x' } });
    vi.useFakeTimers();
    try {
      await open();
      $('host').value = 'imap.example.com'; // 入力中
      const done = { finished_at: '2026-12-12T03:00:00Z', cutoff: '2026-11-12', to_copy: 2, already: 1, deletable: 1 };
      mocks.api
        .mockResolvedValueOnce(savedView({ dryRun: { pending: true, requested_at: 'x' } }))
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce(savedView({ dryRun: done }));
      await vi.advanceTimersByTimeAsync(15000);
      expect($('dryRunResult').textContent).toContain('ジョブを待っています');
      await vi.advanceTimersByTimeAsync(15000); // 失敗しても次の回に取り直す
      await vi.advanceTimersByTimeAsync(15000);
      expect($('dryRunResult').textContent).toContain('コピーする予定 2 通');
      expect($('host').value).toBe('imap.example.com');
      const calls = mocks.api.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60000); // 終わったら取りに行かない
      expect(mocks.api.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('取りに行っている間にボタンで描き直されたら、取ってきた古い結果は捨てる', async () => {
    initial = savedView({ dryRun: { pending: true, requested_at: 'x' } });
    vi.useFakeTimers();
    try {
      await open();
      let answer;
      mocks.api.mockImplementationOnce(() => new Promise((r) => (answer = r)));
      await vi.advanceTimersByTimeAsync(15000); // 取りに行ったまま返ってこない
      mocks.send.mockResolvedValueOnce(savedView({ dryRun: { pending: true, requested_at: 'y' } }));
      $('dryRunBtn').click();
      await vi.advanceTimersByTimeAsync(0);
      answer(savedView({ dryRun: { finished_at: '2026-12-12T03:00:00Z', cutoff: '2026-11-12', to_copy: 9 } }));
      await vi.advanceTimersByTimeAsync(0);
      expect($('dryRunResult').textContent).toContain('ジョブを待っています');
      mocks.api.mockResolvedValueOnce(savedView({ dryRun: { finished_at: '2026-12-12T04:00:00Z', cutoff: '2026-11-12', to_copy: 5 } }));
      await vi.advanceTimersByTimeAsync(15000); // 描き直しのときに取り直しの予定は入れ直してある
      expect($('dryRunResult').textContent).toContain('コピーする予定 5 通');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ドライランが長くかかったら、30 分で取りに行くのをやめる', async () => {
    initial = savedView({ dryRun: { pending: true, requested_at: 'x' } });
    vi.useFakeTimers();
    try {
      await open();
      const before = mocks.api.mock.calls.length;
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
      expect(mocks.api.mock.calls.length - before).toBe(120);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ドライランのジョブが無い環境では押せない', async () => {
    initial = savedView({ dryRunJobAvailable: false });
    await open();
    expect($('dryRunBtn').disabled).toBe(true);
    expect($('dryRunHint').textContent).toContain('本番で使えます');
  });

  it('設定を消す', async () => {
    await open();
    mocks.send.mockResolvedValueOnce(emptyView());
    await click('removeBtn');
    expect(mocks.send).toHaveBeenCalledWith(`${API}/settings`, 'DELETE', {});
    expect($('resultCard').hidden).toBe(true);
    expect(message()).toBe('設定を消しました。');
  });
});

describe('読み込めないとき', () => {
  it('設定を読めなければ準備が失敗し、ボタンを押しても壊れない', async () => {
    mocks.api = vi.fn(async () => {
      throw new Error('読めません');
    });
    await expect(open()).rejects.toThrow('読めません');
    mocks.send.mockRejectedValueOnce(new Error('だめ'));
    await click('checkBtn');
    expect(message()).toBe('だめ');
    mocks.send.mockResolvedValueOnce({ folders: FOLDERS });
    await click('checkBtn');
    expect($('folders').querySelectorAll('select')).toHaveLength(2);
  });
});
