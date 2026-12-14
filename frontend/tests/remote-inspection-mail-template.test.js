// 案内メールの雛形への差し込みと、メールの作成画面を開くリンク（mailto:）。
//
// 文面そのものは公開リポジトリに置かない（Drive の雛形にある）ので、ここで使う
// 雛形はテストのための短いもの。

import { describe, expect, it } from 'vitest';
import {
  composeEvent,
  composeMail,
  fillPlaceholders,
  formatMeetingId,
  mailtoUrl,
  mergeAddresses,
  missingMarkers,
  parsePlaceholder,
  splitAddresses,
  splitTemplate,
  templateNames,
} from '../src/remote-inspection-mail/mail-template.js';

// 名前の値（無ければ null）。
const scope = (values) => (name) => (Object.hasOwn(values, name) ? values[name] : null);

describe('雛形の読み方', () => {
  it('区切りの行で、メールの件名と本文、予定の件名と本文に分ける（区切りの前の行は読まない）', () => {
    const text = [
      '\uFEFFこの雛形のメモ',
      'メールの件名：ご案内 {{物件名}}',
      'メールの本文：',
      '',
      '{{宛名}} 様',
      'メールの件名：これは本文の行', // 同じ区切りの 2 つ目は、ふつうの行
      '',
      '予定の件名：予定 {{物件名}}',
      '予定の本文：{{物件名}}',
      '{{住所}}',
      '',
    ].join('\r\n');
    expect(splitTemplate(text)).toEqual({
      subject: 'ご案内 {{物件名}}',
      body: '{{宛名}} 様\nメールの件名：これは本文の行',
      eventSubject: '予定 {{物件名}}',
      eventBody: '{{物件名}}\n{{住所}}\n',
      to: [],
      cc: [],
      notAddresses: [],
    });
  });

  it('順番は自由。半角のコロンでもよく、本文の行の残りも本文（先頭の字下げは残す）', () => {
    expect(splitTemplate('メールの本文:\n  A\nB\nメールの件名: 件\n予定の本文: C\n  D\n予定の件名: 予定')).toEqual({
      subject: '件',
      body: '  A\nB',
      eventSubject: '予定',
      eventBody: 'C\n  D',
      to: [],
      cc: [],
      notAddresses: [],
    });
  });

  it('「メールの宛先：」「メールのCC：」の行の残りは、いつも入れるアドレス（後ろの行は読まない）', () => {
    const text = [
      'メールの件名：件',
      'メールの宛先：kensa@example.com',
      'メモの行 memo@example.com',
      'メールのＣｃ: archive@example.com、jimu@example.com',
      'メールの本文：本文',
    ].join('\n');
    expect(splitTemplate(text)).toMatchObject({
      subject: '件',
      body: '本文',
      to: ['kensa@example.com'],
      cc: ['archive@example.com', 'jimu@example.com'],
    });
    expect(splitTemplate('メールのcc：a@example.com\nメールのCC：b@example.com').cc).toEqual(['a@example.com']);
  });

  it('書かれていない・空の件名と本文は空（決まった文は入れない）', () => {
    const empty = { subject: '', body: '', eventSubject: '', eventBody: '', to: [], cc: [], notAddresses: [] };
    expect(splitTemplate('メールの件名：\n予定の件名：\n予定の本文：\n')).toEqual(empty);
    // 区切りの行が無ければ、何も読まない（前の版の「件名：」も区切りではない）。
    expect(splitTemplate('件名：x\n本文')).toEqual(empty);
    expect(splitTemplate(null)).toEqual(empty);
  });
});

describe('区切りの行の確かめ', () => {
  it('雛形に無い区切りの行を知らせる', () => {
    expect(
      missingMarkers('メールの件名：a\r\nメールの本文：b\r\n予定の件名：c\r\n予定の本文：d')
    ).toEqual([]);
    expect(missingMarkers('件名：a\nメールの本文:\n予定の本文：')).toEqual(['メールの件名', '予定の件名']);
    expect(missingMarkers(null)).toEqual(['メールの件名', 'メールの本文', '予定の件名', '予定の本文']);
    // いつも入れる宛先と CC は、書かなくてよい。
    expect(missingMarkers('メールの宛先：a@example.com')).not.toContain('メールの宛先');
  });
});

describe('予定の件名と本文', () => {
  const TEMPLATE = [
    'メールの件名：ご案内',
    '予定の件名：リモート{{検査種別}}検査 {{物件名}}',
    '予定の本文：',
    '{{物件ID}} {{物件名}}',
    '{{会社名}} {{宛名}}',
    '{{担当者TEL}}',
    '{{担当者携帯TEL}}',
    'メール: {{宛先}}',
    '',
    '{{連絡欄}}',
  ].join('\n');

  it('値を差し込み、値の無い差し込みだけの行は消す（空行と、文字のある行は残す）', () => {
    const values = {
      物件名: '見本邸',
      物件ID: 'P-1',
      検査種別: '躯体',
      会社名: '見本工務店',
      宛名: '見本 花子',
      担当者TEL: '03-0000-0000',
      宛先: 'a@example.com, b@example.com',
      連絡欄: '連絡 1\n連絡 2',
    };
    expect(composeEvent(TEMPLATE, scope(values))).toEqual({
      subject: 'リモート躯体検査 見本邸',
      body: 'P-1 見本邸\n見本工務店 見本 花子\n03-0000-0000\nメール: a@example.com, b@example.com\n\n連絡 1\n連絡 2',
    });
    expect(composeEvent(TEMPLATE, scope({})).body).toBe('メール:');
    // 終わりの空行は雛形のとおりに残す（Teams が後ろに書き足す会議の案内との間を空ける）。
    expect(composeEvent('予定の本文：{{連絡欄}}\n\n', scope({ 連絡欄: 'A' })).body).toBe('A\n\n');
    expect(composeEvent('予定の本文：{{連絡欄}}\n\n', scope({})).body).toBe('');
    // 件名は 1 行（値の改行は空白にする）。
    expect(composeEvent('予定の件名：{{連絡欄}}', scope({ 連絡欄: 'A\n B' })).subject).toBe('A B');
  });

  it('雛形に書かれていなければ空', () => {
    expect(composeEvent('メールの件名：x\nメールの本文：本文', scope({}))).toEqual({ subject: '', body: '' });
  });
});

describe('雛形に出てくる名前', () => {
  it('いつも入れる宛先と CC の行は除く（同じ区切りの 2 つ目からは、ふつうの行）', () => {
    const text = 'メールの宛先：{{a}}\r\nメールのCC：{{b}}\r\nメールの本文：{{c}}\r\nメールのCC：{{d}}';
    expect(templateNames(text).map(({ name }) => name)).toEqual(['c', 'd']);
  });
});

describe('差し込み', () => {
  const 工程 = [
    { 名前: '第1回検査', 日時: '2026-11-05 14:30' },
    { 名前: '第2回検査', 日時: '2026-12-29 09:05' },
  ];
  const values = scope({ 物件名: 'A', 対象工程: 工程[1], 工程, 宛先: ['a@example.com', 'b@example.com'], 長さ: '30' });

  it('{{名前}} と {{名前.項目}}（前後の空白は許す）。値が無ければ空', () => {
    expect(fillPlaceholders('{{ 物件名 }}/{{対象工程.名前}}/{{無い}}/{{対象工程.無い}}', values)).toBe('A/第2回検査//');
    expect(fillPlaceholders('{{無い.名前}}', values)).toBe('');
    expect(fillPlaceholders(undefined, values)).toBe('');
  });

  it('配列は「、」でつなぐ（項目を付ければ項目の並び）', () => {
    expect(fillPlaceholders('{{宛先}}', values)).toBe('a@example.com、b@example.com');
    expect(fillPlaceholders('{{工程.名前}}', values)).toBe('第1回検査、第2回検査');
    expect(fillPlaceholders('{{宛先.名前}}', values)).toBe('');
    expect(fillPlaceholders('{{x.名前}}', scope({ x: [null, { 名前: 'B' }] }))).toBe('B');
  });

  it('日時は形を書ける。書かなければ「12月29日（火） 09:05」。日時でない値に形を書いても、そのまま', () => {
    expect(fillPlaceholders('{{対象工程.日時：M/D(曜) H:mm〜}}', values)).toBe('12/29(火) 9:05〜');
    expect(fillPlaceholders('{{対象工程.日時}}', values)).toBe('12月29日（火） 09:05');
    expect(fillPlaceholders('{{長さ:M/D}}', values)).toBe('30');
  });

  it('{{ }} の中身を、名前・項目・形に分ける', () => {
    expect(parsePlaceholder('対象工程.日時：M/D H:mm')).toEqual({ name: '対象工程', item: '日時', format: 'M/D H:mm' });
    expect(parsePlaceholder('物件名')).toEqual({ name: '物件名', item: null, format: null });
    expect(parsePlaceholder('a.b.c:')).toEqual({ name: 'a', item: 'b.c', format: '' });
  });

  it('雛形に出てくる名前（出てくる順・重複なし）と、形を付けて使われているか', () => {
    expect(templateNames('{{a}} {{b.x}} {{b.y}} {{b.x}} {{c}} {{c：M/D}} {{a}}')).toEqual([
      { name: 'a', items: [], formatted: false },
      { name: 'b', items: ['x', 'y'], formatted: false },
      { name: 'c', items: [], formatted: true },
    ]);
    expect(templateNames(null)).toEqual([]);
  });

  it('会議 ID は 3 桁ずつ区切る', () => {
    expect(formatMeetingId(' 1234 5678 ')).toBe('123 456 78');
    expect(formatMeetingId('abc-1')).toBe('abc-1');
    expect(formatMeetingId(undefined)).toBe('');
  });
});

describe('件名と本文', () => {
  it('件名は 1 行にする', () => {
    const mail = composeMail(
      'メールの件名：{{物件名}}\nメールの本文：{{宛名}} 様',
      scope({ 物件名: '見本\n二行目', 宛名: '花子' })
    );
    expect(mail).toEqual({ subject: '見本 二行目', body: '花子 様', fixedTo: [], fixedCc: [], notAddresses: [] });
  });

  it('いつも入れる宛先と CC も返す（{{ }} は置き換えない。アドレスの形でないものは分けて返す）', () => {
    const mail = composeMail(
      'メールの宛先：a@example.com b@example.com（控え）\nメールのCC：{{宛先}} o\'brien@example.com',
      scope({ 宛先: 'x' })
    );
    expect(mail).toMatchObject({
      fixedTo: ['a@example.com'],
      fixedCc: ["o'brien@example.com"],
      notAddresses: ['b@example.com（控え）', '{{宛先}}'],
    });
  });
});

describe('宛先', () => {
  it('カンマ・読点・セミコロン・空白・改行で区切る', () => {
    expect(splitAddresses('a@example.com, b@example.com、c@example.com；d@example.com\n')).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
      'd@example.com',
    ]);
    expect(splitAddresses(undefined)).toEqual([]);
  });

  it('つなぐときは、先に出たものを残して重なりを除く（大文字・小文字の違いは同じとみなす）', () => {
    expect(mergeAddresses(['a@example.com', 'B@example.com'], ['b@example.com', 'c@example.com'], [])).toEqual([
      'a@example.com',
      'B@example.com',
      'c@example.com',
    ]);
  });
});

describe('mailto: のリンク', () => {
  it('宛先・CC・件名・本文（改行は CRLF）', () => {
    const url = mailtoUrl({
      to: ['a@example.com', 'b+x@example.com'],
      cc: ['c@example.com'],
      subject: 'ご案内 & 日時',
      body: '1行目\n2行目',
    });
    expect(url).toBe(
      'mailto:a@example.com,b%2Bx@example.com?cc=c@example.com' +
        `&subject=${encodeURIComponent('ご案内 & 日時')}` +
        `&body=${encodeURIComponent('1行目\r\n2行目')}`
    );
  });

  it('何も無ければ mailto: だけ', () => {
    expect(mailtoUrl({})).toBe('mailto:');
  });
});
