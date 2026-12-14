// @vitest-environment jsdom
//
// リモート会議 案内メール作成ツールの画面（remote-inspection-mail/main.js）。
//
// API（Teams 会議を作るバックエンドを含む）・Drive のファイル選択は偽物に差し替え、
// 「保存したページを読む → Teams 会議を作る → メールの作成画面のリンク」の
// 流れと、それぞれの失敗の出し方を確かめる。見本のページは架空のもの。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEMPLATE = [
  'メールの件名：ご案内（{{物件名}} {{会議開始日時：M/D(曜) H:mm〜}}）',
  'メールの本文：',
  '{{宛名}} 様',
  '立会 {{立会者}} 予備日 {{予備日：M/D(曜)}}',
  '{{会議URL}}',
  'ID {{会議ID}} / {{パスコード}}',
  '予定の件名：リモート{{検査種別}}検査（{{対象工程.名前}}） {{物件名}}',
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
vi.mock('../src/drive-picker.js', () => ({
  pickFile: (...args) => mocks.pickFile(...args),
}));
vi.mock('../src/template-preview.js', () => ({
  connectTemplatePreview: vi.fn(),
}));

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
  // ページを読むときに読み込むもの（main.js の readPage）を先に読み込んでおき、読み取りを
  // 決まった回数の待ちで終わらせる。
  await import('../src/remote-inspection-mail/page-reading.js');
  if (mocks.prepare) await mocks.prepare();
}

const $ = (id) => document.getElementById(id);
const message = () => $('message').innerText || '';
const flush = () => new Promise((r) => setTimeout(r, 0));
// 入力欄（読み取りの設定・雛形の名前の欄）の、最初の入力。
const input = (name) =>
  document.querySelector(`#fields [data-field="${name}"]`).querySelector('input, textarea, select');
// 手で書き換える（フォームまで届く input を起こす）。
function edit(el, value) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function choosePage(content, name = 'page.webarchive') {
  const input = $('pageInput');
  const file = new File([content], name);
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
  // File.arrayBuffer とページの読み取りのあいだ待つ。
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
    joinUrl: 'https://teams.microsoft.com/meet/123456789012?p=x',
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

  it('雛形の「メールの宛先：」「メールのCC：」のアドレスを、欄のアドレスの後ろに足し、欄の下に出す', async () => {
    expect($('fixedRecipients').textContent).toBe('');
    answers['/template/text'].text = `${TEMPLATE}\nメールの宛先：kensa@example.com\nメールのCC：archive@example.com, Hanako@example.com`;
    await open();
    expect($('fixedRecipients').textContent).toBe(
      '雛形の「メールの宛先：」「メールのCC：」から、宛先に kensa@example.com、CC に archive@example.com, Hanako@example.com を足します。'
    );
    expect($('mailLink').getAttribute('href')).toMatch(
      /^mailto:kensa@example\.com\?cc=archive@example\.com,Hanako@example\.com&subject=/
    );
    await choosePage(FIXTURE);
    // 宛先・CC の欄には足さない（{{宛先}} や手で直す値は、委託元のアドレスだけ）。
    expect($('to').value).toBe('hanako@example.com');
    expect($('mailLink').getAttribute('href')).toMatch(
      /^mailto:hanako@example\.com,kensa@example\.com\?cc=first@example\.com,HANAKO@example\.com,tenth@example\.com,archive@example\.com&subject=/
    );
    // 欄にあるものは、足したものとして出さない。
    expect($('fixedRecipients').textContent).toBe(
      '雛形の「メールの宛先：」「メールのCC：」から、宛先に kensa@example.com、CC に archive@example.com を足します。'
    );
    // 同じ人を宛先と CC の両方に入れない（雛形の CC が宛先の欄にある・雛形の宛先が CC の欄にある）。
    edit($('to'), 'archive@example.com');
    edit($('cc'), 'KENSA@example.com, c@example.com');
    expect($('mailLink').getAttribute('href')).toMatch(
      /^mailto:archive@example\.com,kensa@example\.com\?cc=c@example\.com,Hanako@example\.com&subject=/
    );
    expect($('fixedRecipients').textContent).toBe(
      '雛形の「メールの宛先：」「メールのCC：」から、宛先に kensa@example.com、CC に Hanako@example.com を足します。'
    );
    // CC だけのときは CC だけを出す。アドレスの形でないものは入れずに知らせる。
    answers['/template/text'].text = `${TEMPLATE}\nメールのCC：archive@example.com {{CC}}`;
    await open();
    expect($('fixedRecipients').textContent).toContain('から、CC に archive@example.com を足します。');
    expect($('mailLink').getAttribute('href')).toMatch(/^mailto:\?cc=archive@example\.com&subject=/);
    expect($('mailNote').textContent).toContain('「{{CC}}」は、メールアドレスの形でないので入れません');
    // 雛形が無くなったら消す。
    answers['/template'] = { configured: false, fileName: '' };
    await open();
    expect($('fixedRecipients').textContent).toBe('');
  });

  it('Microsoft の設定があれば、会議を作れる', () => {
    expect($('msName').textContent).toBe('設定済み');
    expect($('teamsBtn').disabled).toBe(false);
    expect($('savedBtn').disabled).toBe(false);
    // 設定のダイアログは開いていないので、フェデレーションの値はまだ取らない。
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

  it('雛形にだけある名前も入力欄にし、入れた値を差し込む（書式のある名前は日付の欄）', async () => {
    const names = Array.from(document.querySelectorAll('#fields [data-field]'), (f) => f.dataset.field);
    expect(names.slice(-2)).toEqual(['立会者', '予備日']);
    edit(input('立会者'), '見本 次郎');
    edit(input('予備日'), '2026-12-10');
    expect($('body').value).toContain('立会 見本 次郎 予備日 12/10(木)');
  });

  it('雛形の {{名前.項目}} の名前が読み取りの設定に無ければ知らせる', async () => {
    answers['/template/text'] = { text: `${TEMPLATE}\n{{不明.項目}}` };
    await open();
    expect(message()).toContain('雛形の {{不明.項目}} の「不明」が、読み取りの設定にありません');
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

  it('Microsoft の設定が無ければ、ボタンは押せず、設定のしかたを案内する', async () => {
    answers['/microsoft'] = { clientId: '', tenant: '' };
    await open();
    expect($('teamsBtn').disabled).toBe(true);
    expect($('savedBtn').disabled).toBe(true);
    expect($('msName').textContent).toBe('未設定');
    expect($('msName').className).toBe('unset');
    expect($('teamsStatus').textContent).toContain('タイトル右の「Microsoft」の「設定」');
    // ページを開いただけではダイアログを出さない。
    expect($('microsoftBox').open).toBe(false);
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
    Object.defineProperty($('pageInput'), 'files', {
      value: [],
      configurable: true,
    });
    $('pageInput').dispatchEvent(new Event('change'));
    await flush();
    expect(message()).toBe('');
  });

  it('読み取りの設定の名前ごとに欄を作り、読んだ値を入れ、メールを作り直す', async () => {
    await choosePage(FIXTURE, 'page.html');
    expect(message()).toBe('読み取りました。内容を確かめてください。');
    expect($('pageName').textContent).toBe('page.html');
    const names = Array.from(document.querySelectorAll('#fields [data-field]'), (f) => f.dataset.field);
    // 工程[] は欄にせず、ツールが使う名前（会議開始日時・宛先・CC・会議の長さ）は決まった欄に出す。
    expect(names).toEqual([
      '物件名',
      '物件ID',
      '住所',
      '会社名',
      '担当者名',
      '担当者TEL',
      '担当者携帯TEL',
      '連絡欄',
      '対象工程',
      '検査種別',
      '宛名',
      '立会者',
      '予備日',
    ]);
    expect(input('物件名').value).toBe('（仮称）見本町一丁目 計画');
    expect(input('連絡欄').tagName).toBe('TEXTAREA');
    expect(input('連絡欄').value).toContain('見本 花子 様');
    expect(input('検査種別').value).toBe('躯体');
    expect(input('宛名').value).toBe('見本 花子');
    expect(input('対象工程').value).toBe('2');
    expect(Array.from(input('対象工程').options, (o) => o.textContent)).toEqual([
      '（選んでください）',
      '図書確認（10月1日（木））',
      '第1回検査（基礎配筋）（11月5日（木） 14:30）',
      '第2回検査（構造［躯体］）（12月4日（金） 10:30）',
    ]);
    expect($('date').value).toBe('2026-12-04');
    expect($('time').value).toBe('10:30');
    expect($('duration').value).toBe('30');
    expect($('to').value).toBe('hanako@example.com');
    expect($('cc').value).toBe('first@example.com, HANAKO@example.com, tenth@example.com');
    expect($('subject').value).toBe('ご案内（（仮称）見本町一丁目 計画 12/4(金) 10:30〜）');
    expect($('mailLink').getAttribute('href')).toMatch(
      /^mailto:hanako@example\.com\?cc=first@example\.com,HANAKO@example\.com,tenth@example\.com&subject=/
    );
  });

  it('対象工程を選び直すと、それを使う欄が変わる（日時の無い工程は日時を出さない）', async () => {
    await choosePage(FIXTURE.replace('2026/10/01', ''));
    const select = input('対象工程');
    expect(select.options[1].textContent).toBe('図書確認');
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(input('検査種別').value).toBe('配筋');
    expect($('date').value).toBe('2026-11-05');
    expect($('time').value).toBe('14:30');
    // 選ばなければ、連絡欄の日時を使う。
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(input('検査種別').value).toBe('');
    expect($('date').value).toBe('2026-12-04');
    expect($('eventPreview').textContent).toContain('リモート検査（）');
  });

  it('手で直した値は、それを使う計算に反映し、ほかの欄が変わっても上書きしない', async () => {
    await choosePage(FIXTURE);
    edit(input('検査種別'), '防水');
    expect($('eventPreview').textContent).toContain('リモート防水検査');
    const select = input('対象工程');
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(input('検査種別').value).toBe('防水');
    expect($('date').value).toBe('2026-11-05');
    // 決まった欄（会議の日時・長さ・宛先・CC）。
    edit($('date'), '2026-12-24');
    edit($('time'), '13:00');
    expect($('subject').value).toContain('12/24(木) 13:00〜');
    select.value = '2';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect($('date').value).toBe('2026-12-24');
    edit($('duration'), '45');
    edit($('to'), 'x@example.com、y@example.com');
    edit($('cc'), 'c@example.com');
    expect($('duration').value).toBe('45');
    expect($('mailLink').getAttribute('href')).toMatch(
      /^mailto:x@example\.com,y@example\.com\?cc=c@example\.com&subject=/
    );
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(mocks.createMeeting.mock.calls[0][0]).toMatchObject({
      start: '2026-12-24T13:00:00',
      end: '2026-12-24T13:45:00',
    });
  });

  it('設定を選び直しても、手で直した値は欄に残る', async () => {
    await choosePage(FIXTURE);
    edit(input('物件名'), '直した名前');
    edit($('to'), 'x@example.com');
    $('templateBtn').click();
    for (let i = 0; i < 4; i++) await flush();
    expect(input('物件名').value).toBe('直した名前');
    expect($('to').value).toBe('x@example.com');
    expect($('subject').value).toContain('直した名前');
  });

  it('確定したら整えた形で出し直し、長さを空にしたら元の長さに戻す', async () => {
    await choosePage(FIXTURE);
    edit($('to'), 'x@example.com,');
    expect($('to').value).toBe('x@example.com,');
    $('to').dispatchEvent(new Event('change', { bubbles: true }));
    expect($('to').value).toBe('x@example.com');
    edit($('duration'), '45');
    edit($('duration'), '');
    expect($('duration').value).toBe('');
    $('duration').dispatchEvent(new Event('change', { bubbles: true }));
    expect($('duration').value).toBe('30');
  });

  it('選択欄の選択肢は、元の配列が変わったら作り直す', async () => {
    answers['/reader/text'] = {
      text: `${RULES}\n本人：担当者\n候補 = 工程[検査員 != 本人]\n選んだ工程 = 候補[0]`,
    };
    await open();
    await choosePage(FIXTURE);
    expect(input('選んだ工程').options).toHaveLength(4);
    edit(input('本人'), '別の 検査員');
    expect(Array.from(input('選んだ工程').options, (o) => o.textContent)).toEqual([
      '（選んでください）',
      '図書確認（10月1日（木））',
      '第2回検査（構造［躯体］）（12月4日（金） 10:30）',
    ]);
    const select = input('選んだ工程');
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(input('選んだ工程').value).toBe('1');
  });

  it('分・一覧・日時の欄も、出した値を読み直せる', async () => {
    answers['/reader/text'] = {
      text: `${RULES}\n休憩 = "10"：分\n電話[] = 連絡欄[/\\d{3}-\\d{4}/g]\n最初の日 = 工程[0].日時\n済み工程 = 工程[進捗 ~ /完了/]`,
    };
    answers['/template/text'] = {
      text: `${TEMPLATE}\n{{休憩}}分 {{電話}} {{最初の日：M/D}}`,
    };
    await open();
    await choosePage(FIXTURE);
    // 項目を持つ配列（フィルタした結果も）は、欄にしない。
    expect(document.querySelector('[data-field="済み工程"]')).toBeNull();
    expect(input('休憩').type).toBe('number');
    expect(input('休憩').value).toBe('10');
    expect(input('電話').value).toBe('555-0100');
    expect(input('最初の日').type).toBe('date');
    expect(input('最初の日').value).toBe('2026-10-01');
    edit(input('休憩'), '15');
    edit(input('電話'), '555-0001, 555-0002');
    edit(input('最初の日'), '2026-10-02');
    expect($('eventPreview').textContent).toContain('15分 555-0001、555-0002 10/2');
  });

  it('拾えなかったものを知らせる', async () => {
    const html = FIXTURE.replace(/<table class="steps">[\s\S]*?<\/table>/, '')
      .replace(/<ul class="progress">[\s\S]*?<\/ul>/, '')
      .replace(/躯体検査：[^<]*/, '')
      .replace(/[\w.+-]+@example\.com/g, '');
    await choosePage(html);
    expect(message()).toBe(
      '読み取りました。会議開始日時・宛先・対象工程が見つからなかったので、入れてください。'
    );
    expect(input('対象工程').value).toBe('');
    expect($('date').value).toBe('');
    expect($('to').value).toBe('');
  });

  it('配列の項目の数がそろっていなければ知らせる', async () => {
    await choosePage(FIXTURE.replace('<li class="step-progress">進み具合：完了</li>', ''));
    expect(message()).toContain('読み取りました。内容を確かめてください。');
    expect(message()).toContain('「工程[]」の項目の数がそろっていません');
  });

  it('物件の情報が載った画面でなければ断る', async () => {
    await choosePage('<html><body>別のページ</body></html>');
    expect(message()).toContain('物件の情報が見つかりませんでした');
  });

  it('何も見つからなくても、使えない CSS セレクタは知らせる', async () => {
    answers['/reader/text'] = { text: '物件名：css:td:unknown' };
    await open();
    await choosePage(FIXTURE);
    expect(message()).toContain('物件の情報が見つかりませんでした');
    expect(message()).toContain('「物件名」の CSS セレクタが使えません（td:unknown）。空にしました。');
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

describe('登録した会議から開く', () => {
  const MEETING = {
    eventId: 'ev1',
    subject: 'リモート躯体検査 見本邸',
    start: '2026-12-16T13:00:00',
    end: '2026-12-16T13:45:00',
    joinUrl: 'https://teams.microsoft.com/meet/555?p=y',
    meetingId: '555',
    passcode: 'pq',
  };

  // 保存したページを読んで会議を作り、そのとき予定に残した入力内容。
  async function savedFromPage() {
    await choosePage(FIXTURE);
    edit($('to'), 'x@example.com');
    $('teamsBtn').click();
    await flush();
    await flush();
    return mocks.createMeeting.mock.calls[0][0].saved;
  }

  async function chooseSaved(meetings, index = 0) {
    answers['/meetings'] = { meetings };
    $('savedBtn').click();
    await flush();
    const select = $('savedSelect');
    select.value = String(index);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  it('今日から先の会議を出し、選んだものの物件の情報と会議の情報を戻す', async () => {
    const saved = await savedFromPage();
    await open();
    expect($('savedSelect').hidden).toBe(true);
    await chooseSaved([{ ...MEETING, saved }]);
    expect(Array.from($('savedSelect').options, (o) => o.textContent)).toEqual([
      '（会議を選んでください: 1 件）',
      '12月16日（水） 13:00 リモート躯体検査 見本邸',
    ]);
    expect($('savedSelect').hidden).toBe(false);
    expect(input('物件名').value).toBe('（仮称）見本町一丁目 計画');
    // 手で直した値も戻す。会議の日時は予定のもの（Outlook で動かしたときのため）。
    expect($('to').value).toBe('x@example.com');
    expect($('date').value).toBe('2026-12-16');
    expect($('time').value).toBe('13:00');
    expect($('duration').value).toBe('45');
    expect($('meetingId').value).toBe('555');
    expect($('passcode').value).toBe('pq');
    expect($('body').value).toContain('https://teams.microsoft.com/meet/555?p=y');
    expect($('pageName').textContent).toBe('page.webarchive（登録した会議から）');
    expect($('teamsStatus').textContent).toBe('登録した会議のリンク・会議 ID・パスコードを入れました。');
    expect($('message').innerText).toContain('内容を確かめてください');
    // 同じ会議を選び直せば、また戻せる。
    expect($('savedSelect').value).toBe('');
    edit($('to'), 'y@example.com');
    const select = $('savedSelect');
    select.value = '0';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect($('to').value).toBe('x@example.com');
    // もう 1 つ作る前に確かめる。
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    $('teamsBtn').click();
    expect(confirm.mock.calls[0][0]).toContain('登録した会議から開いた');
    // 別のページを読めば、ファイル名を出し直す。
    await choosePage(FIXTURE);
    expect($('pageName').textContent).toBe('page.webarchive');
  });

  it('失敗の後に入力内容だけを直して押し直しても、同じ予定とみなす（2 つ目を作らせない）', async () => {
    mocks.createMeeting = vi.fn(async () => {
      throw new Error('通信が切れました');
    });
    await choosePage(FIXTURE);
    $('teamsBtn').click();
    await flush();
    $('teamsBtn').click();
    await flush();
    edit($('cc'), 'c@example.com');
    $('teamsBtn').click();
    await flush();
    const ids = mocks.createMeeting.mock.calls.map(([event]) => event.transactionId);
    expect(new Set(ids).size).toBe(1);
    expect(mocks.createMeeting.mock.calls[2][0].saved).toContain('c@example.com');
  });

  it('会議 ID が本文に無い・終わりの日時が無い・ファイル名が無い会議も戻す（会議 ID は読み直す）', async () => {
    const api = mocks.api;
    mocks.api = vi.fn(async (path) =>
      path.includes('/meeting?') ? { joinUrl: MEETING.joinUrl, meetingId: '555', passcode: 'pq' } : api(path)
    );
    const saved = JSON.stringify({ v: 1, read: [['物件名', '見本邸']], overrides: [['会議の長さ', '90']] });
    answers['/meetings'] = { meetings: [{ ...MEETING, end: '', meetingId: '', passcode: '', saved }] };
    $('savedBtn').click();
    await flush();
    // 読み直しの待ち時間だけを進める。
    vi.useFakeTimers();
    try {
      const select = $('savedSelect');
      select.value = '0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      expect(input('物件名').value).toBe('見本邸');
      expect($('date').value).toBe('2026-12-16');
      // 終わりの日時が無ければ、長さは残した値のまま。
      expect($('duration').value).toBe('90');
      expect($('pageName').textContent).toBe('（登録した会議から）');
      expect($('teamsStatus').textContent).toContain('予定を読み直しています');
      await vi.advanceTimersByTimeAsync(10000);
      expect(mocks.api).toHaveBeenCalledWith('/api/tools/remote-inspection-mail/meeting?eventId=ev1');
      expect($('meetingId').value).toBe('555');
      expect($('teamsStatus').textContent).toBe('登録した会議を開きました。会議 ID とパスコードを入れました。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('日時の読めない会議も一覧に出し、日時はページの値のまま', async () => {
    const saved = JSON.stringify({ v: 1, page: 'p.html', read: [['物件名', '見本邸']], overrides: [] });
    await chooseSaved([{ ...MEETING, start: '', end: '', saved }]);
    expect($('savedSelect').options[1].textContent).toBe('リモート躯体検査 見本邸');
    expect($('date').value).toBe('');
  });

  it('入力内容を読めない会議は、戻さずに知らせる。選択を外しても何もしない', async () => {
    await choosePage(FIXTURE);
    await chooseSaved([{ ...MEETING, saved: '{"v":2}' }]);
    expect($('message').innerText).toContain('入力内容を読めませんでした');
    expect(input('物件名').value).toBe('（仮称）見本町一丁目 計画');
    const select = $('savedSelect');
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect($('message').innerText).toContain('入力内容を読めませんでした');
  });

  it('入力内容が大きすぎれば、予定には残さずに会議を作り、そう知らせる', async () => {
    await choosePage(FIXTURE);
    edit(input('連絡欄'), 'あ'.repeat(10001));
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(mocks.createMeeting.mock.calls[0][0]).not.toHaveProperty('saved');
    expect($('teamsStatus').textContent).toContain('予定には残しませんでした');
  });

  it('予定が多くて全部は読めなかったときは、そう知らせる', async () => {
    const saved = JSON.stringify({ v: 1, read: [], overrides: [] });
    answers['/meetings'] = { meetings: [{ ...MEETING, saved }], more: true };
    $('savedBtn').click();
    await flush();
    expect($('message').innerText).toContain('先の方の会議は出ていないことがあります');
    answers['/meetings'] = { meetings: [], more: true };
    $('savedBtn').click();
    await flush();
    expect($('message').innerText).toContain('見つかりませんでした');
    expect($('message').innerText).toContain('先の方の会議は');
  });

  it('会議が無ければ知らせ、読めなければ理由を出す', async () => {
    answers['/meetings'] = { meetings: [] };
    $('savedBtn').click();
    expect($('savedBtn').disabled).toBe(true);
    await flush();
    expect($('message').innerText).toContain('このツールで作った会議が見つかりませんでした');
    expect($('savedSelect').hidden).toBe(true);
    expect($('savedBtn').disabled).toBe(false);
    answers['/meetings'] = new Error('Microsoft に届きませんでした。');
    $('savedBtn').click();
    await flush();
    expect($('message').innerText).toBe('Microsoft に届きませんでした。');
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
      subject: 'リモート躯体検査（第2回検査（構造［躯体］）） （仮称）見本町一丁目 計画',
      body: '（仮称）見本町一丁目 計画\n架空県見本市見本町一丁目２番３',
      start: '2026-12-04T10:30:00',
      end: '2026-12-04T11:00:00',
    });
    expect(event.transactionId).toMatch(/^[0-9a-f-]{36}$/);
    // 前日に開き直せるよう、読んだ値と手で直した値を予定に残す。
    const saved = JSON.parse(event.saved);
    expect(saved).toMatchObject({ v: 1, page: 'page.webarchive', overrides: [] });
    expect(new Map(saved.read).get('物件名')).toBe('（仮称）見本町一丁目 計画');
    expect($('joinUrl').value).toBe('https://teams.microsoft.com/meet/123456789012?p=x');
    expect($('meetingId').value).toBe('123456789012');
    expect($('teamsStatus').textContent).toBe('あなたの予定表に Teams 会議を作りました。');
    expect($('body').value).toContain('ID 123 456 789 012 / pw');
    expect($('mailNote').textContent).toBe('');
    expect($('teamsBtn').disabled).toBe(false);
  });

  describe('会議 ID とパスコードは、Teams が予定に書き込むのを待って読み直す', () => {
    const OLD = 'https://teams.microsoft.com/l/meetup-join/x';
    const MEET = 'https://teams.microsoft.com/meet/123456789012345?p=q';
    const created =
      (eventId, meetingId = '') =>
      async () => ({
        eventId,
        joinUrl: meetingId ? `https://teams.microsoft.com/meet/${meetingId}` : OLD,
        meetingId,
        passcode: meetingId && 'z',
      });
    const written = {
      joinUrl: MEET,
      meetingId: '123456789012345',
      passcode: 'Xy7pQ2wE',
    };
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
        'あなたの予定表に Teams 会議を作りました。会議 ID とパスコードを入れました。'
      );
      await tick(60000);
      expect(reads).toHaveLength(2);
    });

    it('自動レコーディングの結果を、知らせの後ろに付ける', async () => {
      mocks.createMeeting = vi.fn(async () => ({
        ...(await created('ev/1')()),
        recordAutomatically: true,
      }));
      answers.reads = [written];
      $('teamsBtn').click();
      await tick();
      expect($('teamsStatus').textContent).toMatch(/待っています（1〜2 分）…自動レコーディングを入れました。$/);
      await tick(10000);
      expect($('teamsStatus').textContent).toBe(
        'あなたの予定表に Teams 会議を作りました。会議 ID とパスコードを入れました。自動レコーディングを入れました。'
      );
    });

    it('自動レコーディングを入れられなければ、理由と、手で入れることを知らせる', async () => {
      mocks.createMeeting = vi.fn(async () => ({
        ...(await created('ev/1', '9')()),
        recordAutomatically: false,
        recordingError: '権限がありません',
      }));
      $('teamsBtn').click();
      await tick();
      expect($('teamsStatus').textContent).toBe(
        'あなたの予定表に Teams 会議を作りました。自動レコーディングは入れられなかったので、Teams の会議オプションで入れてください（権限がありません）。'
      );
      // 別のページを読んだら、知らせも消す。
      vi.useRealTimers();
      await choosePage(FIXTURE);
      expect($('teamsStatus').textContent).toBe('');
    });

    describe('会議 ID とパスコードがもう入っていて、リンクが長い形なら、短いリンクだけを待つ', () => {
      beforeEach(() => {
        mocks.createMeeting = vi.fn(async () => ({
          eventId: 'ev/1',
          joinUrl: OLD,
          meetingId: '123456789012345',
          passcode: 'Xy7pQ2wE',
          recordAutomatically: true,
        }));
      });
      const done = 'あなたの予定表に Teams 会議を作りました。自動レコーディングを入れました。';

      it('書き込まれたら、リンクだけ短い形にする（知らせは変えない）', async () => {
        answers.reads = [notYet, written];
        $('teamsBtn').click();
        await tick();
        expect($('meetingId').value).toBe('123456789012345');
        expect($('teamsStatus').textContent).toBe(done);
        await tick(20000);
        expect(reads).toHaveLength(2);
        expect($('joinUrl').value).toBe(MEET);
        expect($('body').value).toContain(MEET);
        expect($('teamsStatus').textContent).toBe(done);
      });

      it('読めなくても、書き込まれなくても、知らせない', async () => {
        answers.reads = [new Error('通信が切れました。')];
        $('teamsBtn').click();
        await tick();
        await tick(10000);
        expect($('teamsStatus').textContent).toBe(done);
        answers.reads = Array.from({ length: 30 }, () => notYet);
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        $('teamsBtn').click();
        await tick();
        await tick(30 * 10000);
        expect(reads).toHaveLength(31);
        expect($('joinUrl').value).toBe(OLD);
        expect($('teamsStatus').textContent).toBe(done);
      });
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
      expect($('teamsStatus').textContent).toContain('まだ届かないので、Outlook の予定から写してください');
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

  it('会議のリンクを直接貼り付けても、メールに入る', () => {
    edit($('joinUrl'), 'https://teams.example/pasted');
    expect($('body').value).toContain('https://teams.example/pasted');
    expect($('mailNote').textContent).not.toContain('Teams 会議のリンクがまだ入っていません');
  });

  it('開始日時が無ければ、会議を作らずに知らせる', async () => {
    await open();
    $('teamsBtn').click();
    await flush();
    expect(mocks.createMeeting).not.toHaveBeenCalled();
    expect(message()).toContain('開始時刻');
  });

  it('日時が足りなければ、会議を作らずに知らせる', async () => {
    edit($('time'), '');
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
    edit($('time'), '13:00');
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(ids()[2]).not.toBe(ids()[0]);
    // 作れたら、次は（確かめたうえで）新しい ID。
    mocks.createMeeting = vi.fn(async () => ({
      joinUrl: 'https://j',
      meetingId: '1',
      passcode: 'p',
    }));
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
    answers['/template/text'] = {
      text: `${MAIL_PART}\n予定の件名：{{検査種別}}`,
    };
    answers['/reader'] = { configured: false };
    await open();
    expect($('eventPreview').textContent).toBe('雛形の「予定の件名：」「予定の本文：」から作ります。');
    edit($('date'), '2026-12-04');
    edit($('time'), '10:30');
    $('teamsBtn').click();
    await flush();
    expect(mocks.createMeeting).not.toHaveBeenCalled();
    expect(message()).toContain(
      '予定の件名が空です。雛形の「予定の件名：」の行と、差し込む値を確かめてください。'
    );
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
        '{{宛先}} / {{CC}}',
        '{{会議終了日時：H:mm}}まで（{{会議の長さ}}分）',
        '{{連絡欄}}',
      ].join('\n'),
    };
    await open();
    await choosePage(FIXTURE);
    edit(input('担当者携帯TEL'), '');
    const subject = 'リモート躯体検査 （仮称）見本町一丁目 計画';
    const body = [
      '000000000001 （仮称）見本町一丁目 計画',
      '株式会社　見本工務店 見本 花子',
      'hanako@example.com / first@example.com, HANAKO@example.com, tenth@example.com',
      '11:00まで（30分）',
      input('連絡欄').value,
    ].join('\n');
    expect($('eventPreview').textContent).toBe(`${subject}\n\n${body}`);
    // メールの本文には予定の部分を入れない。
    expect($('body').value).not.toContain('予定の');
    $('teamsBtn').click();
    await flush();
    await flush();
    expect(mocks.createMeeting.mock.calls[0][0]).toMatchObject({
      subject,
      body,
    });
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
  // jsdom の <dialog> には showModal / close が無い。開閉の印だけを真似る。
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  });

  const federation = () =>
    mocks.api.mock.calls.filter(([path]) => path.endsWith('/federation')).length;

  it('「設定」でダイアログを開き、保存してある値とフェデレーションの値を出す', async () => {
    $('msBtn').click();
    expect($('microsoftBox').open).toBe(true);
    expect($('msClientId').value).toBe('cid');
    expect($('msTenant').value).toBe('tid');
    await flush();
    expect($('fedIssuer').textContent).toBe('https://accounts.google.com');
    expect($('fedSubject').textContent).toBe('1234567890');
    expect($('fedAudience').textContent).toBe('api://AzureADTokenExchange');
  });

  it('× とキャンセルで閉じ、保存しなかった値は次に開いたときに残さない', async () => {
    $('msBtn').click();
    $('msClientId').value = '書きかけ';
    $('msCloseBtn').click();
    expect($('microsoftBox').open).toBe(false);
    $('msBtn').click();
    expect($('msClientId').value).toBe('cid');
    $('msCancelBtn').click();
    expect($('microsoftBox').open).toBe(false);
    // フェデレーションの値は、一度取れたら取り直さない。
    await flush();
    expect(federation()).toBe(1);
  });

  it('保存したら閉じて、設定を読み直す', async () => {
    $('msBtn').click();
    $('msClientId').value = ' new-id ';
    $('msTenant').value = 'example.com';
    $('msSaveBtn').click();
    await flush();
    await flush();
    expect(mocks.send).toHaveBeenCalledWith('/api/tools/remote-inspection-mail/microsoft', 'PUT', {
      clientId: 'new-id',
      tenant: 'example.com',
    });
    expect($('microsoftBox').open).toBe(false);
    expect(message()).toBe('Microsoft の設定を保存しました。');
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith('/microsoft'))).toHaveLength(2);
  });

  it('読めないときは、タイトル右にそう出す', async () => {
    answers['/microsoft'] = new Error('boom');
    await open();
    expect($('msName').textContent).toBe('取得できません');
  });

  it('フェデレーションの値が読めなければ理由を出し、次に開いたときに取り直す', async () => {
    answers['/microsoft/federation'] = new Error('no metadata');
    $('msBtn').click();
    await flush();
    expect($('fedSubject').textContent).toBe('（読めませんでした: no metadata）');
    $('msCloseBtn').click();
    answers['/microsoft/federation'] = defaultAnswers()['/microsoft/federation'];
    $('msBtn').click();
    await flush();
    expect($('fedSubject').textContent).toBe('1234567890');
  });

  it('断られたら、ダイアログの中に理由を出し、開いたままにする', async () => {
    mocks.send = vi.fn(async () => {
      throw new Error('形が違います');
    });
    $('msBtn').click();
    $('msSaveBtn').click();
    await flush();
    expect($('msError').textContent).toBe('形が違います');
    expect($('microsoftBox').open).toBe(true);
    // 開き直したら、前の理由は消す。
    $('msCloseBtn').click();
    $('msBtn').click();
    expect($('msError').textContent).toBe('');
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
    answers['/template/text'] = { text: '{{不明.項目}}' };
    answers['/reader/text'] = { text: '宛先[]：/(/' };
    await open();
    expect(message()).toContain('{{不明.項目}}');
    expect(message()).toContain('正規表現が読めません');
  });

  it('読めない行は知らせ、残りで読む', async () => {
    answers['/reader/text'] = { text: `${RULES}\n別の欄：css:div[\n` };
    await open();
    expect(message()).toContain('読み取りの設定に、読めない行があります。');
    expect(message()).toContain('CSS セレクタが読めません: div[');
    expect($('pageBtn').disabled).toBe(false);
  });

  it('式に、読み取りの設定にも雛形にも無い名前があれば知らせる', async () => {
    answers['/reader/text'] = {
      text: `${RULES}\n合計 = 不明な名前 または "x"`,
    };
    await open();
    expect(message()).toContain('読み取りの設定の式に、どこにも無い名前があります: 不明な名前');
    // 雛形にあれば、入れてもらう欄になるので知らせない。
    answers['/template/text'] = { text: `${TEMPLATE}\n{{不明な名前}}` };
    await open();
    expect(message()).toBe('');
  });
  it('取得できなければ、理由を出す', async () => {
    answers['/reader/text'] = new Error('読み取りの設定が見つかりませんでした。');
    await open();
    expect($('readerName').textContent).toBe('取得できません');
    expect($('pageBtn').disabled).toBe(true);
    expect($('readerStatus').textContent).toContain('読み取りの設定を読めませんでした');
    expect(message()).toContain('読み取りの設定が見つかりませんでした。');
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

  it('設定し直した雛形に問題があれば知らせる', async () => {
    answers['/template/text'] = { text: '{{不明.項目}}' };
    $('templateBtn').click();
    for (let i = 0; i < 4; i++) await flush();
    expect(message()).toContain('「不明」が、読み取りの設定にありません');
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
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    $('copyBtn').click();
    await flush();
    expect(writeText).toHaveBeenCalledWith($('body').value);
    expect(message()).toBe('本文をコピーしました。');
  });

  it('コピーできなければ、手で選んでもらう', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: vi.fn(async () => Promise.reject(new Error('denied'))),
      },
      configurable: true,
    });
    $('copyBtn').click();
    await flush();
    expect(message()).toContain('コピーできませんでした');
  });

  it('件名は折り返す欄で、高さを中身に合わせる（画面の幅が変わったら合わせ直す）', () => {
    const subject = $('subject');
    expect(subject.tagName).toBe('TEXTAREA');
    // jsdom は高さを測れない（0）ので、rows の高さのまま。
    expect(subject.style.height).toBe('auto');
    Object.defineProperty(subject, 'scrollHeight', { value: 70, configurable: true });
    Object.defineProperty(subject, 'offsetHeight', { value: 46, configurable: true });
    Object.defineProperty(subject, 'clientHeight', { value: 44, configurable: true });
    window.dispatchEvent(new Event('resize'));
    expect(subject.style.height).toBe('72px');
  });

  it('リンクが長すぎれば、本文のコピーを勧める', async () => {
    edit(input('物件名'), 'い'.repeat(300));
    expect($('mailNote').textContent).toContain('本文をコピー');
  });
});
