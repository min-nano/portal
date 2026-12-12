// @vitest-environment jsdom
//
// リモート検査 案内メール作成ツールの画面（remote-inspection-mail/main.js）。
//
// API（Teams 会議を作るバックエンドを含む）・Drive のファイル選択は偽物に差し替え、
// 「保存したページを読む → Teams 会議を作る → メールの作成画面のリンク」の
// 流れと、それぞれの失敗の出し方を確かめる。見本のページは架空のもの。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEMPLATE = [
  'メールの件名：ご案内（{{物件名}} {{検査日時}}）',
  'メールの本文：',
  '{{宛名}} 様',
  '{{会議URL}}',
  'ID {{会議ID}} / {{パスコード}}',
  '予定の件名：リモート検査（{{検査名}}） {{物件名}}',
  '予定の本文：{{物件名}}',
  '{{住所}}',
].join('\n');
// 雛形のメールの部分（予定の部分を差し替えるテスト用）。
const MAIL_PART = TEMPLATE.slice(0, TEMPLATE.indexOf('\n予定の'));
const FIXTURE = readFileSync(resolve('tests/fixtures/inspection-page.html'), 'utf8');
const RULES = readFileSync(resolve('tests/fixtures/inspection-rules.txt'), 'utf8');

const mocks = vi.hoisted(() => ({
  prepare: null,
  started: 0,
  api: null,
  send: null,
  pickFile: null,
  createMeeting: null,
}));

vi.mock('../src/page-start.js', () => ({
  startPage: ({ prepare }) => {
    mocks.started += 1;
    mocks.prepare = prepare;
  },
}));
vi.mock('../src/api.js', () => ({
  apiGet: (path) => mocks.api(path),
  apiSendJson: (...args) => mocks.send(...args),
}));
vi.mock('../src/drive-picker.js', () => ({ pickFile: (...args) => mocks.pickFile(...args) }));
vi.mock('../src/template-preview.js', () => ({ connectTemplatePreview: vi.fn() }));

// API の答え（パスごと）。テストが書き換える。
let answers;

function defaultAnswers() {
  return {
    '/template': { configured: true, fileName: '案内文の雛形' },
    '/template/text': { fileName: '案内文の雛形', text: TEMPLATE },
    '/reader': { configured: true, fileName: '読み取りの設定' },
    '/reader/text': { fileName: '読み取りの設定', text: RULES },
    '/microsoft': { clientId: 'cid', tenant: 'tid' },
    '/microsoft/federation': {
      issuer: 'https://accounts.google.com',
      subject: '1234567890',
      audience: 'api://AzureADTokenExchange',
    },
  };
}

async function open() {
  vi.resetModules();
  document.body.innerHTML = readFileSync(resolve('src/remote-inspection-mail/page.html'), 'utf8');
  await import('../src/components/index.js');
  await import('../src/remote-inspection-mail/main.js');
  if (mocks.prepare) await mocks.prepare();
}

const $ = (id) => document.getElementById(id);
const message = () => $('message').innerText || '';
const flush = () => new Promise((r) => setTimeout(r, 0));

async function choosePage(content, name = 'page.webarchive') {
  const input = $('pageInput');
  const file = new File([content], name);
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
  // File.arrayBuffer と DOMParser のあいだ待つ。
  for (let i = 0; i < 5; i++) await flush();
}

beforeEach(async () => {
  answers = defaultAnswers();
  mocks.prepare = null;
  mocks.started = 0;
  mocks.api = vi.fn(async (path) => {
    const answer = answers[path.replace('/api/tools/remote-inspection-mail', '')];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  mocks.send = vi.fn(async (path, method, body) =>
    path.endsWith('/meeting') ? mocks.createMeeting(body) : { fileName: '新しい雛形', ...body }
  );
  mocks.pickFile = vi.fn(async () => ({ id: 'doc-1', name: '新しい雛形' }));
  mocks.createMeeting = vi.fn(async () => ({
    joinUrl: 'https://teams.example/join',
    meetingId: '123456789012',
    passcode: 'pw',
  }));
  await open();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('準備', () => {
  it('雛形を読み、件名と本文を出す。会議のリンクがまだ無いことを知らせる', () => {
    expect($('templateName').textContent).toBe('案内文の雛形');
    expect($('subject').value).toBe('ご案内（ ）');
    expect($('body').value).toContain(' 様');
    expect($('mailLink').getAttribute('href')).toMatch(/^mailto:\?subject=/);
    expect($('mailLink').getAttribute('aria-disabled')).toBe('false');
    expect($('mailNote').textContent).toContain('Teams 会議のリンクがまだ入っていません');
    expect($('copyBtn').disabled).toBe(false);
  });

  it('Microsoft の設定があれば、会議を作れる', () => {
    expect($('msClientId').value).toBe('cid');
    expect($('msTenant').value).toBe('tid');
    expect($('teamsBtn').disabled).toBe(false);
    // 設定の欄は閉じているので、フェデレーションの値はまだ取らない。
    expect(mocks.api).not.toHaveBeenCalledWith('/api/tools/remote-inspection-mail/microsoft/federation');
  });

  it('雛形が未設定なら、リンクは押せず、文面の代わりに案内を出す', async () => {
    answers['/template'] = { configured: false, fileName: '' };
    await open();
    expect($('templateName').textContent).toBe('未設定');
    expect($('templateName').disabled).toBe(true);
    expect($('mailLink').hasAttribute('href')).toBe(false);
    expect($('mailLink').getAttribute('aria-disabled')).toBe('true');
    expect($('copyBtn').disabled).toBe(true);
    expect($('mailNote').textContent).toContain('雛形が設定されると');
  });

  it('雛形に差し込めない名前があれば知らせる', async () => {
    answers['/template/text'] = { text: '{{物件}} {{日時}}' };
    await open();
    expect(message()).toContain('{{物件}}、{{日時}}');
  });

  it('雛形に区切りの行が無ければ知らせ、件名と本文は空にする', async () => {
    answers['/template/text'] = { text: '件名：前の版の書き方\n予定の本文：x' };
    await open();
    expect(message()).toContain(
      '雛形に「メールの件名：」「メールの本文：」「予定の件名：」の行がないので、その件名・本文は空になります'
    );
    expect($('subject').value).toBe('');
    expect($('body').value).toBe('');
    expect($('mailNote').textContent).toContain('件名が空です（雛形の「メールの件名：」）。');
    expect($('mailNote').textContent).toContain('本文が空です（雛形の「メールの本文：」）。');
  });

  it('雛形が読めなければ、理由を出す', async () => {
    answers['/template/text'] = new Error('雛形ファイルが見つかりませんでした。');
    await open();
    expect($('templateName').textContent).toBe('取得できません');
    expect(message()).toBe('雛形ファイルが見つかりませんでした。');
  });

  it('Microsoft の設定が無ければ、ボタンは押せず、設定の欄を開いておく', async () => {
    answers['/microsoft'] = { clientId: '', tenant: '' };
    await open();
    expect($('teamsBtn').disabled).toBe(true);
    expect($('microsoftBox').open).toBe(true);
    expect($('teamsStatus').textContent).toContain('Microsoft の設定がまだありません');
    // 設定の欄を開いたので、フェデレーション資格情報に入れる値を出す。
    await flush();
    expect($('fedIssuer').textContent).toBe('https://accounts.google.com');
    expect($('fedSubject').textContent).toBe('1234567890');
    expect($('fedAudience').textContent).toBe('api://AzureADTokenExchange');
  });

  it('Microsoft の設定が読めなければ、理由を出す', async () => {
    answers['/microsoft'] = new Error('boom');
    await open();
    expect($('teamsBtn').disabled).toBe(true);
    expect($('teamsStatus').textContent).toBe('Microsoft の設定を読めませんでした: boom');
  });
});

describe('保存したページを読む', () => {
  it('ボタンでファイルの選択を開く', () => {
    const click = vi.spyOn($('pageInput'), 'click').mockImplementation(() => {});
    $('pageBtn').click();
    expect(click).toHaveBeenCalled();
  });

  it('ファイルを選ばなかったら何もしない', async () => {
    Object.defineProperty($('pageInput'), 'files', { value: [], configurable: true });
    $('pageInput').dispatchEvent(new Event('change'));
    await flush();
    expect(message()).toBe('');
  });

  it('物件・検査・宛先を入れ、メールを作り直す', async () => {
    await choosePage(FIXTURE, 'page.html');
    expect(message()).toBe('読み取りました。内容を確かめてください。');
    expect($('pageName').textContent).toBe('page.html');
    expect($('propertyName').value).toBe('（仮称）見本町一丁目 計画');
    expect($('address').value).toBe('架空県見本市見本町一丁目２番３');
    expect($('contactName').value).toBe('見本 花子');
    expect($('contactTel').value).toBe('555-0101');
    expect($('contactMobile').value).toBe('555-0102');
    expect($('inspector').value).toBe('検査　太郎');
    expect($('inspectionName').value).toBe('第2回検査（構造［躯体］）');
    expect($('date').value).toBe('2026-12-04');
    expect($('time').value).toBe('10:30');
    expect($('inspection').value).toBe('2');
    expect(Array.from($('inspection').options, (o) => o.textContent)).toEqual([
      '（選んでください）',
      '図書確認（2026/10/01）',
      '第1回検査（基礎配筋）（2026/11/05 14:30）',
      '第2回検査（構造［躯体］）（2026/12/04 10:30）・リモート',
    ]);
    expect($('memoBox').hidden).toBe(false);
    expect($('toBox').hidden).toBe(false);
    const checked = Array.from(document.querySelectorAll('#toList input'), (i) => [i.value, i.checked]);
    expect(checked).toEqual([
      ['hanako@example.com', true],
      ['first@example.com', false],
      ['tenth@example.com', false],
    ]);
    expect($('subject').value).toBe('ご案内（（仮称）見本町一丁目 計画 12月4日（金） 10:30）');
    expect($('mailLink').getAttribute('href')).toMatch(/^mailto:hanako@example\.com\?subject=/);
  });

  it('工程を選び直すと、検査名と日時が変わる（予定日の無い工程は日時を変えない）', async () => {
    await choosePage(FIXTURE.replace('2026/10/01', ''));
    const select = $('inspection');
    select.value = '1';
    select.dispatchEvent(new Event('change'));
    expect($('inspectionName').value).toBe('第1回検査（基礎配筋）');
    expect($('date').value).toBe('2026-11-05');
    select.value = '0';
    select.dispatchEvent(new Event('change'));
    expect($('inspectionName').value).toBe('図書確認');
    expect($('date').value).toBe('2026-11-05');
    // 空の選択肢に戻しても、入れた値は消さない。
    select.value = '';
    select.dispatchEvent(new Event('change'));
    expect($('inspectionName').value).toBe('図書確認');
  });

  it('宛先は、選んだもの・追加・CC を並べる', async () => {
    await choosePage(FIXTURE);
    const [, second] = document.querySelectorAll('#toList input');
    second.checked = true;
    $('extraTo').value = 'x@example.com';
    $('cc').value = 'c@example.com';
    $('mailForm').dispatchEvent(new Event('input'));
    expect($('mailLink').getAttribute('href')).toMatch(
      /^mailto:hanako@example\.com,first@example\.com,x@example\.com\?cc=c@example\.com&subject=/
    );
  });

  it('拾えなかったものを知らせる', async () => {
    const html = FIXTURE.replace(/value="2026\/[^"]*"/g, 'value=""')
      .replace('2026/10/01', '')
      .replace(/躯体検査：[^<]*/, '')
      .replace(/[\w.+-]+@example\.com/g, '');
    await choosePage(html);
    expect(message()).toBe('読み取りました。検査日・開始時刻・宛先が見つからなかったので、入れてください。');
    expect($('toBox').hidden).toBe(true);
    expect($('memoBox').hidden).toBe(false);
    expect($('inspectionName').value).toBe('');
    expect($('inspection').value).toBe('');
  });

  it('物件の情報が載った画面でなければ断る', async () => {
    await choosePage('<html><body>別のページ</body></html>');
    expect(message()).toContain('物件の情報が見つかりませんでした');
  });

  it('読めないファイルは、保存のしかたを案内する', async () => {
    await choosePage('%PDF-1.7');
    expect(message()).toContain('ページを保存');
  });

  it('別の物件を読んだら、前の会議を消す', async () => {
    $('joinUrl').value = 'https://old';
    await choosePage(FIXTURE);
    expect($('joinUrl').value).toBe('');
  });
});

describe('Teams 会議', () => {
  beforeEach(async () => {
    await choosePage(FIXTURE);
  });

  it('バックエンドに予定を作らせ、会議のリンク・ID・パスコードを入れる', async () => {
    $('teamsBtn').click();
    expect($('teamsStatus').textContent).toBe('Teams 会議を作っています…');
    await flush();
    await flush();
    expect(mocks.send.mock.calls[0].slice(0, 2)).toEqual([
      '/api/tools/remote-inspection-mail/meeting',
      'POST',
    ]);
    const [event] = mocks.createMeeting.mock.calls[0];
    expect(event).toMatchObject({
      subject: 'リモート検査（第2回検査（構造［躯体］）） （仮称）見本町一丁目 計画',
      body: '（仮称）見本町一丁目 計画\n架空県見本市見本町一丁目２番３',
      start: '2026-12-04T10:30:00',
      end: '2026-12-04T11:30:00',
    });
    expect(event.transactionId).toMatch(/^[0-9a-f-]{36}$/);
    expect($('joinUrl').value).toBe('https://teams.example/join');
    expect($('meetingId').value).toBe('123456789012');
    expect($('teamsStatus').textContent).toBe('あなたの予定表に Teams 会議を作りました。');
    expect($('body').value).toContain('ID 123 456 789 012 / pw');
    expect($('mailNote').textContent).toBe('');
    expect($('teamsBtn').disabled).toBe(false);
  });

  describe('会議 ID とパスコードは、Teams が予定に書き込むのを待って読み直す', () => {
    const OLD = 'https://teams.microsoft.com/l/meetup-join/x';
    const MEET = 'https://teams.microsoft.com/meet/123456789012345?p=q';
    const created = (eventId, meetingId = '') => async () => ({
      eventId,
      joinUrl: meetingId ? `https://j/${eventId}` : OLD,
      meetingId,
      passcode: meetingId && 'z',
    });
    const written = { joinUrl: MEET, meetingId: '123456789012345', passcode: 'Xy7pQ2wE' };
    const notYet = { joinUrl: OLD, meetingId: '', passcode: '' };
    const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    let reads;

    beforeEach(() => {
      vi.useFakeTimers();
      mocks.createMeeting = vi.fn(created('ev/1'));
      reads = [];
      answers.reads = [];
      const api = mocks.api;
      mocks.api = vi.fn(async (path) => {
        if (!path.includes('/meeting?')) return api(path);
        reads.push(path);
        const next = answers.reads.shift();
        if (next instanceof Error) throw next;
        return next;
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('書き込まれたら、リンク・会議 ID・パスコードを入れる', async () => {
      answers.reads = [notYet, written];
      $('teamsBtn').click();
      await tick();
      expect($('teamsStatus').textContent).toContain('Teams が予定に書き込むのを待っています');
      expect($('joinUrl').value).toBe(OLD);
      await tick(10000);
      expect(reads).toEqual(['/api/tools/remote-inspection-mail/meeting?eventId=ev%2F1']);
      expect($('meetingId').value).toBe('');
      await tick(10000);
      expect($('joinUrl').value).toBe(MEET);
      expect($('meetingId').value).toBe('123456789012345');
      expect($('passcode').value).toBe('Xy7pQ2wE');
      expect($('body').value).toContain('Xy7pQ2wE');
      expect($('teamsStatus').textContent).toBe(
        'あなたの予定表に Teams 会議を作り、会議 ID とパスコードを入れました。'
      );
      await tick(60000);
      expect(reads).toHaveLength(2);
    });

    it('利用者が書き換えた欄は上書きしない', async () => {
      answers.reads = [written];
      $('teamsBtn').click();
      await tick();
      $('joinUrl').value = 'https://mine';
      $('meetingId').value = '1';
      $('passcode').value = 'p';
      await tick(10000);
      expect([$('joinUrl').value, $('meetingId').value, $('passcode').value]).toEqual([
        'https://mine',
        '1',
        'p',
      ]);
    });

    it('パスコードの無い会議なら、会議 ID だけ入れたと知らせる', async () => {
      answers.reads = [{ ...written, passcode: '' }];
      $('teamsBtn').click();
      await tick();
      await tick(10000);
      expect($('meetingId').value).toBe('123456789012345');
      expect($('teamsStatus').textContent).toContain('パスコードの無い会議です');
    });

    it('いつまでも書き込まれなければ、予定から写してもらう', async () => {
      answers.reads = Array.from({ length: 30 }, () => notYet);
      $('teamsBtn').click();
      await tick();
      await tick(30 * 10000);
      expect(reads).toHaveLength(30);
      expect($('teamsStatus').textContent).toContain(
        'まだ届かないので、Outlook の予定から写してください'
      );
    });

    it('読めなければ、理由を出して予定から写してもらう', async () => {
      answers.reads = [new Error('通信が切れました。')];
      $('teamsBtn').click();
      await tick();
      await tick(10000);
      expect($('teamsStatus').textContent).toContain(
        'Outlook の予定から写してください（通信が切れました。）'
      );
    });

    it('待っている間に別のページを読んだら、読み直しをやめる', async () => {
      $('teamsBtn').click();
      await tick();
      vi.useRealTimers();
      await choosePage(FIXTURE);
      vi.useFakeTimers();
      await tick(30 * 10000);
      expect(reads).toEqual([]);
    });

    it('作り直したら、前の会議の読み直しの答え（成功も失敗も）は使わない', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      const pending = () => {
        const call = {};
        mocks.api.mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              Object.assign(call, { resolve, reject });
            })
        );
        return call;
      };

      const success = pending();
      $('teamsBtn').click();
      await tick();
      await tick(10000);
      mocks.createMeeting = vi.fn(created('ev/2', '9'));
      $('teamsBtn').click();
      await tick();
      success.resolve(written);
      await tick();
      expect($('meetingId').value).toBe('9');
      expect($('teamsStatus').textContent).toBe('あなたの予定表に Teams 会議を作りました。');

      mocks.createMeeting = vi.fn(created('ev/3'));
      const failure = pending();
      $('teamsBtn').click();
      await tick();
      await tick(10000);
      mocks.createMeeting = vi.fn(created('ev/4', '4'));
      $('teamsBtn').click();
      await tick();
      failure.reject(new Error('古い失敗'));
      await tick();
      expect($('teamsStatus').textContent).toBe('あなたの予定表に Teams 会議を作りました。');

      // 待っている途中で作り直したら、前の待ちは次の読み直しの前にやめる。
      mocks.createMeeting = vi.fn(created('ev/5'));
      $('teamsBtn').click();
      await tick();
      const before = mocks.api.mock.calls.length;
      mocks.createMeeting = vi.fn(created('ev/6', '6'));
      $('teamsBtn').click();
      await tick();
      await tick(30 * 10000);
      expect(mocks.api.mock.calls.length).toBe(before);
      expect($('teamsStatus').textContent).toBe('あなたの予定表に Teams 会議を作りました。');
    });
  });

  it('作った後にもう一度押したら、作り直すか確かめる', async () => {
    $('teamsBtn').click();
    await flush();
    await flush();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    $('teamsBtn').click();
    await flush();
    expect(confirm).toHaveBeenCalled();
    expect(mocks.createMeeting).toHaveBeenCalledTimes(1);
    confirm.mockReturnValue(true);
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(mocks.createMeeting).toHaveBeenCalledTimes(2);
  });

  it('日時が足りなければ、会議を作らずに知らせる', async () => {
    $('time').value = '';
    $('teamsBtn').click();
    await flush();
    expect(mocks.createMeeting).not.toHaveBeenCalled();
    expect(message()).toContain('開始時刻');
  });

  it('失敗したら理由を出し、ボタンを戻す', async () => {
    mocks.createMeeting = vi.fn(async () => {
      throw new Error('管理スコープを確かめてください。');
    });
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(message()).toBe('管理スコープを確かめてください。');
    expect($('teamsStatus').textContent).toBe('');
    expect($('teamsBtn').disabled).toBe(false);
  });

  it('失敗の後の押し直しは、同じ中身なら同じ transactionId（予定が 2 つできない）', async () => {
    mocks.createMeeting = vi.fn(async () => {
      throw new Error('通信が切れました。');
    });
    $('teamsBtn').click();
    await flush();
    await flush();
    $('teamsBtn').click();
    await flush();
    await flush();
    const ids = () => mocks.createMeeting.mock.calls.map(([event]) => event.transactionId);
    expect(ids()[1]).toBe(ids()[0]);
    // 中身を変えたら、別の予定なので新しい ID。
    $('time').value = '13:00';
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(ids()[2]).not.toBe(ids()[0]);
    // 作れたら、次は（確かめたうえで）新しい ID。
    mocks.createMeeting = vi.fn(async () => ({ joinUrl: 'https://j', meetingId: '1', passcode: 'p' }));
    $('teamsBtn').click();
    await flush();
    await flush();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(ids()[1]).not.toBe(ids()[0]);
  });

  it('予定の件名が空なら、会議を作らずに知らせる', async () => {
    answers['/template/text'] = { text: `${MAIL_PART}\n予定の件名：{{検査種別}}` };
    answers['/reader'] = { configured: false };
    await open();
    expect($('eventPreview').textContent).toBe('雛形の「予定の件名：」「予定の本文：」から作ります。');
    $('date').value = '2026-12-04';
    $('time').value = '10:30';
    $('teamsBtn').click();
    await flush();
    expect(mocks.createMeeting).not.toHaveBeenCalled();
    expect(message()).toContain('予定の件名が空です。雛形の「予定の件名：」の行と、差し込む値を確かめてください。');
  });

  it('雛形に予定の件名と本文があれば、それで予定を作る（画面にも見せる）', async () => {
    answers['/template/text'] = {
      fileName: '案内文の雛形',
      text: [
        MAIL_PART,
        '予定の件名：リモート{{検査種別}}検査 {{物件名}}',
        '予定の本文：',
        '{{物件ID}} {{物件名}}',
        '{{会社名}} {{宛名}}',
        '{{担当者携帯TEL}}',
        '{{宛先}}',
        '{{連絡欄}}',
      ].join('\n'),
    };
    await open();
    await choosePage(FIXTURE);
    $('contactMobile').value = '';
    $('mailForm').dispatchEvent(new Event('input'));
    const subject = 'リモート躯体検査 （仮称）見本町一丁目 計画';
    const body = [
      '000000000001 （仮称）見本町一丁目 計画',
      '株式会社　見本工務店 見本 花子',
      'hanako@example.com',
      $('memo').textContent,
    ].join('\n');
    expect($('eventPreview').textContent).toBe(`${subject}\n\n${body}`);
    // メールの本文には予定の部分を入れない。
    expect($('body').value).not.toContain('予定の');
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(mocks.createMeeting.mock.calls[0][0]).toMatchObject({ subject, body });
  });

  it('雛形が無ければ、会議を作らずに雛形を選ぶよう知らせる', async () => {
    answers['/template'] = { configured: false };
    await open();
    await choosePage(FIXTURE);
    expect($('eventPreview').textContent).toBe('雛形の「予定の件名：」「予定の本文：」から作ります。');
    $('teamsBtn').click();
    await flush();
    expect(mocks.createMeeting).not.toHaveBeenCalled();
    expect(message()).toContain('雛形が設定されていないので、予定の件名がありません。');
  });
});

describe('Microsoft の設定', () => {
  it('保存して、設定を読み直す', async () => {
    $('msClientId').value = ' new-id ';
    $('msTenant').value = 'example.com';
    $('msSaveBtn').click();
    await flush();
    await flush();
    expect(mocks.send).toHaveBeenCalledWith('/api/tools/remote-inspection-mail/microsoft', 'PUT', {
      clientId: 'new-id',
      tenant: 'example.com',
    });
    expect(message()).toBe('Microsoft の設定を保存しました。');
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith('/microsoft'))).toHaveLength(2);
  });

  it('設定の欄を開くと、フェデレーションの値を一度だけ取る', async () => {
    const federation = () =>
      mocks.api.mock.calls.filter(([path]) => path.endsWith('/federation')).length;
    $('microsoftBox').open = true;
    $('microsoftBox').dispatchEvent(new Event('toggle'));
    await flush();
    expect($('fedSubject').textContent).toBe('1234567890');
    $('microsoftBox').dispatchEvent(new Event('toggle'));
    await flush();
    expect(federation()).toBe(1);
    // 閉じたときは何もしない。
    $('microsoftBox').open = false;
    $('microsoftBox').dispatchEvent(new Event('toggle'));
    expect(federation()).toBe(1);
  });

  it('フェデレーションの値が読めなければ理由を出し、次に開いたときに取り直す', async () => {
    answers['/microsoft/federation'] = new Error('no metadata');
    $('microsoftBox').open = true;
    $('microsoftBox').dispatchEvent(new Event('toggle'));
    await flush();
    expect($('fedSubject').textContent).toBe('（読めませんでした: no metadata）');
    answers['/microsoft/federation'] = defaultAnswers()['/microsoft/federation'];
    $('microsoftBox').dispatchEvent(new Event('toggle'));
    await flush();
    expect($('fedSubject').textContent).toBe('1234567890');
  });

  it('断られたら理由を出す', async () => {
    mocks.send = vi.fn(async () => {
      throw new Error('形が違います');
    });
    $('msSaveBtn').click();
    await flush();
    expect(message()).toBe('形が違います');
  });
});

describe('読み取りの設定', () => {
  it('準備で読み、ページを選べるようにする', () => {
    expect($('readerName').textContent).toBe('読み取りの設定');
    expect($('pageBtn').disabled).toBe(false);
    expect(message()).toBe('');
  });

  it('未設定なら、ページは選べず、設定を案内する', async () => {
    answers['/reader'] = { configured: false, fileName: '' };
    await open();
    expect($('readerName').textContent).toBe('未設定');
    expect($('pageBtn').disabled).toBe(true);
    expect($('readerStatus').textContent).toContain('読み取りの設定がまだありません');
  });

  it('設定し直して読めれば、案内を消す。読んだページの名前は残す', async () => {
    await choosePage(FIXTURE, 'page.html');
    answers['/reader'] = { configured: false, fileName: '' };
    $('readerBtn').click();
    await flush();
    await flush();
    await flush();
    expect($('readerStatus').textContent).toContain('まだありません');
    answers['/reader'] = defaultAnswers()['/reader'];
    $('readerBtn').click();
    for (let i = 0; i < 4; i++) await flush();
    expect($('readerStatus').textContent).toBe('');
    expect($('pageName').textContent).toBe('page.html');
  });

  it('雛形と読み取りの設定の両方に問題があれば、両方を知らせる', async () => {
    answers['/template/text'] = { text: '{{不明}}' };
    answers['/reader/text'] = { text: '宛先：(' };
    await open();
    expect(message()).toContain('{{不明}}');
    expect(message()).toContain('「宛先」の正規表現が読めません');
  });

  it('読めない行・知らない名前は知らせ、残りで読む', async () => {
    answers['/reader/text'] = { text: `${RULES}\n工程の名前：x\n連絡欄：div[\n` };
    await open();
    expect(message()).toContain('読み取りの設定に、読めない行があります。');
    expect(message()).toContain('「連絡欄」のCSS セレクタが読めません: div[');
    expect(message()).toContain('知らない名前があります: 工程の名前（使える名前: 物件名、');
    expect($('pageBtn').disabled).toBe(false);
  });

  it('読めない行だけなら、知らない名前の案内は出さない', async () => {
    answers['/reader/text'] = { text: '宛先：(' };
    await open();
    expect(message()).not.toContain('知らない名前');
  });

  it('取得できなければ、理由を出す', async () => {
    answers['/reader/text'] = new Error('読み取りの設定が見つかりませんでした。');
    await open();
    expect($('readerName').textContent).toBe('取得できません');
    expect($('pageBtn').disabled).toBe(true);
    expect($('readerStatus').textContent).toContain('読み取りの設定を読めませんでした');
    expect(message()).toBe('読み取りの設定が見つかりませんでした。');
  });

  it('Google ドキュメントを選んで設定し、読み直す', async () => {
    $('readerBtn').click();
    await flush();
    await flush();
    expect(mocks.pickFile).toHaveBeenCalledWith({
      title: '読み取りの設定（Google ドキュメント）を選択',
      mimeTypes: 'application/vnd.google-apps.document',
    });
    expect(mocks.send).toHaveBeenCalledWith('/api/tools/remote-inspection-mail/reader', 'PUT', {
      fileId: 'doc-1',
    });
    expect(message()).toBe('読み取りの設定を選びました: 新しい雛形');
  });

  it('選ばなかったら何もしない。選べない・設定できないときは理由を出す', async () => {
    mocks.pickFile = vi.fn(async () => null);
    $('readerBtn').click();
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();

    mocks.pickFile = vi.fn(async () => {
      throw new Error('一覧を取得できません');
    });
    $('readerBtn').click();
    await flush();
    expect(message()).toBe('一覧を取得できません');

    mocks.pickFile = vi.fn(async () => ({ id: 'x' }));
    mocks.send = vi.fn(async () => {
      throw new Error('Google ドキュメントを選択してください');
    });
    $('readerBtn').click();
    await flush();
    await flush();
    expect(message()).toBe('Google ドキュメントを選択してください');
  });
});

describe('雛形の設定', () => {
  it('Google ドキュメントを選んで設定し、読み直す', async () => {
    $('templateBtn').click();
    await flush();
    await flush();
    expect(mocks.pickFile).toHaveBeenCalledWith({
      title: '案内文の雛形（Google ドキュメント）を選択',
      mimeTypes: 'application/vnd.google-apps.document',
    });
    expect(mocks.send).toHaveBeenCalledWith('/api/tools/remote-inspection-mail/template', 'PUT', {
      fileId: 'doc-1',
    });
    expect(message()).toBe('雛形を設定しました: 新しい雛形');
  });

  it('選ばなかったら何もしない', async () => {
    mocks.pickFile = vi.fn(async () => null);
    $('templateBtn').click();
    await flush();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('選べない・設定できないときは理由を出す', async () => {
    mocks.pickFile = vi.fn(async () => {
      throw new Error('一覧を取得できません');
    });
    $('templateBtn').click();
    await flush();
    expect(message()).toBe('一覧を取得できません');

    mocks.pickFile = vi.fn(async () => ({ id: 'x' }));
    mocks.send = vi.fn(async () => {
      throw new Error('Google ドキュメントを選択してください');
    });
    $('templateBtn').click();
    await flush();
    await flush();
    expect(message()).toBe('Google ドキュメントを選択してください');
  });
});

describe('本文のコピーと、長いリンク', () => {
  it('本文をクリップボードへ', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    $('copyBtn').click();
    await flush();
    expect(writeText).toHaveBeenCalledWith($('body').value);
    expect(message()).toBe('本文をコピーしました。');
  });

  it('コピーできなければ、手で選んでもらう', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => Promise.reject(new Error('denied'))) },
      configurable: true,
    });
    $('copyBtn').click();
    await flush();
    expect(message()).toContain('コピーできませんでした');
  });

  it('リンクが長すぎれば、本文のコピーを勧める', async () => {
    $('address').value = 'あ'.repeat(10);
    $('propertyName').value = 'い'.repeat(300);
    $('mailForm').dispatchEvent(new Event('input'));
    expect($('mailNote').textContent).toContain('本文をコピー');
  });
});
