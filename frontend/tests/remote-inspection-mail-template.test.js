// 案内メールの雛形への差し込みと、メールの作成画面を開くリンク（mailto:）。
//
// 文面そのものは公開リポジトリに置かない（Drive の雛形にある）ので、ここで使う
// 雛形はテストのための短いもの。

import { describe, expect, it } from 'vitest';
import {
  PLACEHOLDERS,
  addMinutes,
  buildFields,
  composeEvent,
  composeMail,
  fillPlaceholders,
  formatDate,
  formatDateTime,
  formatMeetingId,
  inspectionKind,
  mailtoUrl,
  missingMarkers,
  splitAddresses,
  splitTemplate,
  unknownPlaceholders,
} from '../src/remote-inspection-mail/mail-template.js';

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
      eventBody: '{{物件名}}\n{{住所}}',
    });
  });

  it('順番は自由。半角のコロンでもよく、本文の行の残りも本文（先頭の字下げは残す）', () => {
    expect(splitTemplate('メールの本文:\n  A\nB\nメールの件名: 件\n予定の本文: C\n  D\n予定の件名: 予定')).toEqual({
      subject: '件',
      body: '  A\nB',
      eventSubject: '予定',
      eventBody: 'C\n  D',
    });
  });

  it('書かれていない・空の件名と本文は空（決まった文は入れない）', () => {
    const empty = { subject: '', body: '', eventSubject: '', eventBody: '' };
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
    const fields = buildFields({
      propertyName: '見本邸',
      propertyId: 'P-1',
      inspectionName: '第2回検査（構造［躯体］）',
      kinds: ['配筋', '躯体', '防水'],
      contactCompany: '見本工務店',
      contactName: '見本 花子',
      contactTel: '03-0000-0000',
      to: ['a@example.com', 'b@example.com'],
      memo: '連絡 1\n連絡 2',
    });
    expect(composeEvent(TEMPLATE, fields)).toEqual({
      subject: 'リモート躯体検査 見本邸',
      body: 'P-1 見本邸\n見本工務店 見本 花子\n03-0000-0000\nメール: a@example.com, b@example.com\n\n連絡 1\n連絡 2',
    });
    expect(composeEvent(TEMPLATE, buildFields({})).body).toBe('メール:');
    // 件名は 1 行（値の改行は空白にする）。
    expect(composeEvent('予定の件名：{{連絡欄}}', buildFields({ memo: 'A\n B' })).subject).toBe('A B');
  });

  it('雛形に書かれていなければ空', () => {
    expect(composeEvent('メールの件名：x\nメールの本文：本文', buildFields({}))).toEqual({ subject: '', body: '' });
  });

  it('検査種別は、工程の名前に含まれる最初の呼び名', () => {
    expect(inspectionKind('第1回検査（基礎配筋）', ['配筋', '躯体'])).toBe('配筋');
    expect(inspectionKind('図書確認', ['配筋', '躯体'])).toBe('');
    expect(inspectionKind(undefined, undefined)).toBe('');
  });
});

describe('差し込み', () => {
  it('{{名前}} を値に（前後の空白は許す）。値が無ければ空', () => {
    expect(fillPlaceholders('{{ 物件名 }}/{{住所}}/{{会議ID}}', { propertyName: 'A', address: null })).toBe('A//');
  });

  it('知らない名前は、気付けるようにそのまま残し、一覧にできる', () => {
    expect(fillPlaceholders('{{物件}}', {})).toBe('{{物件}}');
    expect(unknownPlaceholders('{{物件}} {{物件}} {{住所}} {{toString}}')).toEqual(['物件', 'toString']);
    expect(unknownPlaceholders(undefined)).toEqual([]);
    expect(fillPlaceholders(undefined, {})).toBe('');
  });

  it('日付・時刻の名前は「：」の後ろに形を書ける', () => {
    const fields = buildFields({ date: '2026-12-29', time: '09:05', durationMinutes: 60 });
    expect(fillPlaceholders('{{検査日時：M/D(曜) H:mm〜}}', fields)).toBe('12/29(火) 9:05〜');
    expect(fillPlaceholders('{{ 検査日時 : YYYY年MM月DD日 HH時mm分 }}', fields)).toBe('2026年12月29日 09時05分');
    expect(fillPlaceholders('{{検査日：M月D日(曜)}}', fields)).toBe('12月29日(火)');
    expect(fillPlaceholders('{{開始時刻：H:mm}}〜{{終了時刻：H:mm}}', fields)).toBe('9:05〜10:05');
    // 形のない書き方は今までどおり。
    expect(fillPlaceholders('{{検査日時}}', fields)).toBe('12月29日（火） 09:05');
  });

  it('形が使う日付や時刻が無ければ空（欠けたものを出さない）', () => {
    expect(fillPlaceholders('[{{検査日時：M/D H:mm}}]', buildFields({ date: '2026-12-29' }))).toBe('[]');
    expect(fillPlaceholders('[{{検査日時：M/D H:mm}}]', buildFields({ time: '12:00' }))).toBe('[]');
    // 検査日は時刻を持たない。
    expect(fillPlaceholders('[{{検査日：H:mm}}]', buildFields({ date: '2026-12-29', time: '12:00' }))).toBe('[]');
    expect(formatDateTime('〜', '', '')).toBe('〜');
    expect(formatDateTime('H', '', '24:30')).toBe('24');
  });

  it('形は日付・時刻の名前にだけ書ける（ほかは差し込めない名前として残す）', () => {
    expect(fillPlaceholders('{{物件名：M/D}}', { propertyName: 'A' })).toBe('{{物件名：M/D}}');
    expect(unknownPlaceholders('{{物件名：M/D}} {{検査日時：M/D}} {{日時：M/D}}')).toEqual(['物件名：M/D', '日時：M/D']);
  });

  it('名前の一覧は、画面の値のどれかに対応する', () => {
    const fields = buildFields({});
    Object.values(PLACEHOLDERS).forEach((key) => expect(Object.hasOwn(fields, key)).toBe(true));
  });
});

describe('値の組み立て', () => {
  it('日付は曜日付き、終了時刻は長さから', () => {
    expect(
      buildFields({
        propertyName: '見本',
        propertyId: '1',
        address: '住所',
        inspectionName: '第2回検査',
        date: '2026-12-04',
        time: '10:30',
        durationMinutes: 90,
        contactName: '見本 花子',
        contactCompany: '見本工務店',
        inspector: '検査 太郎',
        joinUrl: 'https://teams.example/meet',
        meetingId: '123456789012',
        passcode: ' abc ',
      })
    ).toEqual({
      propertyName: '見本',
      propertyId: '1',
      address: '住所',
      inspectionName: '第2回検査',
      date: '2026-12-04',
      dateTimeText: '12月4日（金） 10:30',
      dateText: '12月4日（金）',
      startTime: '10:30',
      endTime: '12:00',
      contactName: '見本 花子',
      contactCompany: '見本工務店',
      contactTel: '',
      contactMobile: '',
      to: '',
      memo: '',
      inspectionKind: '',
      inspector: '検査 太郎',
      joinUrl: 'https://teams.example/meet',
      meetingId: '123 456 789 012',
      passcode: 'abc',
    });
  });

  it('日付・時刻が無ければ空', () => {
    const fields = buildFields({ durationMinutes: 60 });
    expect(fields.dateTimeText).toBe('');
    expect(fields.endTime).toBe('');
  });

  it('formatDate・addMinutes・formatMeetingId', () => {
    expect(formatDate('2026-1-1')).toBe('');
    expect(formatDate(undefined)).toBe('');
    expect(addMinutes('23:30', 60)).toBe('24:30');
    expect(addMinutes('10:00', NaN)).toBe('');
    expect(addMinutes('', 10)).toBe('');
    expect(formatMeetingId(' 1234 5678 ')).toBe('123 456 78');
    expect(formatMeetingId('abc-1')).toBe('abc-1');
    expect(formatMeetingId(undefined)).toBe('');
  });
});

describe('件名と本文', () => {
  it('件名は 1 行にする', () => {
    const mail = composeMail('メールの件名：{{物件名}}\nメールの本文：{{宛名}} 様', {
      propertyName: '見本\n二行目',
      contactName: '花子',
    });
    expect(mail).toEqual({ subject: '見本 二行目', body: '花子 様' });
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
