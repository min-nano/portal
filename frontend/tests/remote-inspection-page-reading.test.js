// @vitest-environment jsdom
//
// 委託元のシステムの画面から、読み取りの設定に従って案内メールに要るものを拾う。
//
// 見本は tests/fixtures/inspection-page.html（架空のシステムの架空のページ）と、
// その読み取りの設定 tests/fixtures/inspection-rules.txt。委託元のシステムの
// 画面の作りも、実際の物件・人の情報も入れない。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  dateTimeFromMemo,
  parseSystemDateTime,
  pickInspection,
  readInspectionPage,
  tidy,
} from '../src/remote-inspection-mail/page-reading.js';
import { emptyRules, parseReadingRules } from '../src/remote-inspection-mail/reading-rules.js';

const FIXTURE = readFileSync(resolve('tests/fixtures/inspection-page.html'), 'utf8');
const { rules: RULES } = parseReadingRules(
  readFileSync(resolve('tests/fixtures/inspection-rules.txt'), 'utf8')
);
const TODAY = new Date(2026, 11, 1);
const read = (html, rules = RULES) => readInspectionPage(html, { rules, today: TODAY });

describe('見本のページ', () => {
  const page = read(FIXTURE);

  it('物件名・物件 ID・住所', () => {
    expect(page.propertyName).toBe('（仮称）見本町一丁目 計画');
    expect(page.propertyId).toBe('000000000001');
    expect(page.address).toBe('架空県見本市見本町一丁目２番３');
  });

  it('宛名は、連絡欄の「〇〇 様」の行から（空白の並びは 1 つにする）', () => {
    expect(page.contactName).toBe('見本 花子');
    expect(page.contactCompany).toBe('株式会社　見本工務店');
  });

  it('担当者の電話番号（固定と携帯）', () => {
    expect(page.contactTel).toBe('555-0101');
    expect(page.contactMobile).toBe('555-0102');
  });

  it('サインインしている検査員の名前', () => {
    expect(page.inspector).toBe('検査　太郎');
  });

  it('連絡欄は改行を残し、空行は 1 つまでに詰める', () => {
    expect(page.memo).toBe(
      '■リモート検査■\n躯体検査：１２/４（金）１０：３０\n\n見本 花子 様\n555-0100\nhanako@example.com\n\n連絡事項：現場の明るさは確保済み'
    );
  });

  it('検査の工程と、リモート検査に該当する工程（の予定日時）', () => {
    expect(page.inspections).toEqual([
      // 予定日時は、入力欄があればその値、無ければセルの文字。
      { name: '図書確認', date: '2026-10-01', time: '', inspector: '審査室', remote: false },
      { name: '第1回検査（基礎配筋）', date: '2026-11-05', time: '14:30', inspector: '別の　検査員', remote: false },
      { name: '第2回検査（構造［躯体］）', date: '2026-12-04', time: '10:30', inspector: '検査　太郎', remote: true },
    ]);
    expect(page.inspectionIndex).toBe(2);
    expect(page.date).toBe('2026-12-04');
    expect(page.time).toBe('10:30');
  });

  it('宛先の候補は、連絡欄のアドレスを先に、重なり（大文字小文字の違い）を除いて', () => {
    expect(page.emails).toEqual(['hanako@example.com', 'first@example.com', 'tenth@example.com']);
    expect(page.defaultTo).toEqual(['hanako@example.com']);
  });
});

describe('拾えないものがあるページ', () => {
  it('連絡欄が無ければ、宛名は担当者の欄、宛先は表の最初のアドレス', () => {
    const html = FIXTURE.replace(/<section class="notes">[\s\S]*?<\/section>/, '');
    const page = read(html);
    expect(page.memo).toBe('');
    expect(page.contactName).toBe('窓口 一郎');
    expect(page.defaultTo).toEqual(['first@example.com']);
  });

  it('工程の表に予定日時が無ければ、連絡欄の日時を使う', () => {
    const html = FIXTURE.replace(/value="2026\/[^"]*"/g, 'value=""').replace('2026/10/01', '');
    const page = read(html);
    expect(page.inspectionIndex).toBe(-1);
    expect(page.date).toBe('2026-12-04');
    expect(page.time).toBe('10:30');
  });

  it('予定日に時刻が無ければ、時刻は連絡欄から', () => {
    const html = FIXTURE.replace('value="2026/12/4 10:30"', 'value="2026/12/4"');
    const page = read(html);
    expect(page.date).toBe('2026-12-04');
    expect(page.time).toBe('10:30');
  });

  it('何も無いページでも止まらない（空のまま返す）', () => {
    const page = read(
      '<html><body><section class="notes"></section>' +
        '<table><tr><td>通知先1</td></tr></table></body></html>'
    );
    expect(page).toMatchObject({
      propertyName: '',
      contactName: '',
      memo: '',
      inspector: '',
      inspections: [],
      inspectionIndex: -1,
      date: '',
      time: '',
      emails: [],
      defaultTo: [],
    });
  });

  it('見出しの隣にセルが無ければ空', () => {
    const page = read('<table><tr><td>所在地</td></tr></table>');
    expect(page.address).toBe('');
  });

  it('工程の行に予定日の欄・検査員・リモートの欄が無くても読める', () => {
    const html = '<table><tr><td class="step-name">第1回検査</td></tr></table>';
    expect(read(html).inspections).toEqual([
      { name: '第1回検査', date: '', time: '', inspector: '', remote: false },
    ]);
  });
});

describe('読み取りの設定による違い', () => {
  it('設定が何も無ければ、何も拾わない', () => {
    const page = read(FIXTURE, emptyRules());
    expect(page).toMatchObject({
      propertyName: '',
      address: '',
      memo: '',
      inspector: '',
      inspections: [],
      emails: [],
    });
  });

  it('リモート検査の印が無ければ、空でない文字があれば該当とみなす', () => {
    const rules = { ...RULES, rows: { ...RULES.rows, remoteMark: undefined } };
    expect(read(FIXTURE, rules).inspections.map((row) => row.remote)).toEqual([false, true, true]);
  });

  it('予定日時の CSS が入力欄そのものに当たっても読む。検査員の欄の入力欄も読む', () => {
    const html =
      '<div class="row"><b class="n">工程A</b><input class="d" value="2026-12-05T09:00">' +
      '<input class="w" value=" 検査　太郎 "></div>';
    const rules = { ...emptyRules(), rows: { name: '.n', date: 'input.d', inspector: 'input.w' } };
    expect(read(html, rules).inspections).toEqual([
      { name: '工程A', date: '2026-12-05', time: '09:00', inspector: '検査　太郎', remote: false },
    ]);
  });

  it('入力欄の値は、保存したページに残る形で読む（チェック・選択・複数行）', () => {
    const html = [
      '<table>',
      '<tr><td class="n">A</td><td><input type="checkbox" checked></td>',
      '<td><select><option>別の人</option><option selected>検査　太郎</option></select></td></tr>',
      '<tr><td class="n">B</td><td><input type="RADIO" value="1"></td>',
      '<td><select><option>未定</option></select></td></tr>',
      '<tr><td class="n">C</td><td><input type="checkbox" checked value="遠隔"></td>',
      '<td><textarea>担当　次郎</textarea></td></tr>',
      '</table>',
    ].join('');
    const rules = {
      ...emptyRules(),
      rows: { name: '.n', remote: 'input', inspector: 'select, textarea' },
    };
    expect(read(html, rules).inspections.map(({ inspector, remote }) => [inspector, remote])).toEqual([
      ['検査　太郎', true], // 印が付いていれば（value が無ければ on）
      ['', false], // 印が無い・選ばれた選択肢が無い
      ['担当　次郎', true],
    ]);
    // 印の文字を決めておけば、その value のときだけ。
    const marked = { ...rules, rows: { ...rules.rows, remoteMark: '遠隔' } };
    expect(read(html, marked).inspections.map((row) => row.remote)).toEqual([false, false, true]);
  });

  it('本人の正規表現に括弧が無い・当たらなければ空', () => {
    expect(read(FIXTURE, { ...RULES, me: /ログイン中/ }).inspector).toBe('');
    expect(read(FIXTURE, { ...RULES, me: /いません/ }).inspector).toBe('');
  });
});

describe('案内する検査の選び方', () => {
  const row = (over) => ({ name: '', date: '2026-01-01', time: '', inspector: '', remote: false, ...over });

  it('リモート検査に該当し、検査員が本人のものを先に', () => {
    const rows = [row({ remote: true, inspector: '本人　名' }), row({ remote: true })];
    expect(pickInspection(rows, '本人 名')).toBe(0);
  });

  it('次に、リモート検査に該当するもの（後ろのもの）', () => {
    const rows = [row({ remote: true }), row({ remote: true }), row({ inspector: '本人' })];
    expect(pickInspection(rows, '本人')).toBe(1);
  });

  it('次に、検査員が本人のもの', () => {
    expect(pickInspection([row({ inspector: '本人' }), row({})], '本人')).toBe(0);
  });

  it('どれでもなければ、いちばん後の工程。予定日の無い工程は選ばない', () => {
    expect(pickInspection([row({}), row({}), row({ date: '' })], '')).toBe(1);
    expect(pickInspection([row({ date: '', remote: true })], '')).toBe(-1);
  });
});

describe('日時の読み方', () => {
  it('システムの日時（年/月/日 時:分）', () => {
    expect(parseSystemDateTime('2026/1/2 9:05')).toEqual({ date: '2026-01-02', time: '09:05' });
    expect(parseSystemDateTime('2026/12/10')).toEqual({ date: '2026-12-10', time: '' });
    expect(parseSystemDateTime('2026-12-10T08:00')).toEqual({ date: '2026-12-10', time: '08:00' });
    expect(parseSystemDateTime('')).toBeNull();
    expect(parseSystemDateTime(null)).toBeNull();
  });

  it('連絡欄の日時（全角まじり。年は基準日のいちばん近い年）', () => {
    expect(dateTimeFromMemo('躯体検査：１２/１１（金）１６：００', new Date(2026, 11, 10))).toEqual({
      date: '2026-12-11',
      time: '16:00',
    });
    // 年をまたぐ: 12 月に書かれた 1 月の予定は来年。
    expect(dateTimeFromMemo('1/8 9:00', new Date(2026, 11, 20))).toEqual({
      date: '2027-01-08',
      time: '09:00',
    });
    // 1 月に見た 12 月の予定は去年。
    expect(dateTimeFromMemo('12/25 9:00', new Date(2027, 0, 5))).toEqual({
      date: '2026-12-25',
      time: '09:00',
    });
  });

  it('年つきの日付の途中に当たっても、正しい日時を探す', () => {
    expect(dateTimeFromMemo('2026/12/11 16:00 実施', new Date(2026, 11, 1))).toEqual({
      date: '2026-12-11',
      time: '16:00',
    });
  });

  it('日時が無い・ありえない日時なら null', () => {
    expect(dateTimeFromMemo('日時は未定')).toBeNull();
    expect(dateTimeFromMemo('')).toBeNull();
    expect(dateTimeFromMemo(undefined)).toBeNull();
    expect(dateTimeFromMemo('13/1 10:00')).toBeNull();
    expect(dateTimeFromMemo('0/1 10:00')).toBeNull();
    expect(dateTimeFromMemo('1/0 10:00')).toBeNull();
    expect(dateTimeFromMemo('1/32 10:00')).toBeNull();
    expect(dateTimeFromMemo('1/1 24:00')).toBeNull();
    expect(dateTimeFromMemo('1/1 10:60')).toBeNull();
  });

  it('既定の基準日は今日', () => {
    expect(dateTimeFromMemo('6/1 10:00')).not.toBeNull();
  });
});

describe('文字の整え方', () => {
  it('半角の空白・改行・&nbsp; の並びは 1 つに。全角の空白は残す', () => {
    expect(tidy('  見本   花子\n様　です ')).toBe('見本 花子 様　です');
    expect(tidy(null)).toBe('');
  });
});
