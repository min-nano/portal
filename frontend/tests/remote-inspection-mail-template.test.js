// 案内メールの雛形への差し込みと、メールの作成画面を開くリンク（mailto:）。
//
// 文面そのものは公開リポジトリに置かない（Drive の雛形にある）ので、ここで使う
// 雛形はテストのための短いもの。

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SUBJECT,
  PLACEHOLDERS,
  addMinutes,
  buildFields,
  composeMail,
  fillPlaceholders,
  formatDate,
  formatMeetingId,
  mailtoUrl,
  splitAddresses,
  splitTemplate,
  unknownPlaceholders,
} from '../src/remote-inspection-mail/mail-template.js';

describe('雛形の読み方', () => {
  it('最初の「件名：」の行が件名、その後ろ（先頭の空行を除く）が本文', () => {
    const text = '﻿メモ\r\n件名：ご案内 {{物件名}}\r\n\r\n\r\n本文 1\r\n本文 2\r\n\r\n';
    expect(splitTemplate(text)).toEqual({ subject: 'ご案内 {{物件名}}', body: '本文 1\n本文 2' });
  });

  it('半角のコロンでもよい', () => {
    expect(splitTemplate('件名: A\nB').subject).toBe('A');
  });

  it('件名の行が無い・空なら、物件名と日時の入った既定の件名', () => {
    expect(splitTemplate('\n本文だけ\n')).toEqual({ subject: DEFAULT_SUBJECT, body: '本文だけ' });
    expect(splitTemplate('件名：\n本文').subject).toBe(DEFAULT_SUBJECT);
    expect(splitTemplate(null).body).toBe('');
    expect(DEFAULT_SUBJECT).toContain('{{物件名}}');
    expect(DEFAULT_SUBJECT).toContain('{{検査日時}}');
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
      dateTimeText: '12月4日（金） 10:30',
      dateText: '12月4日（金）',
      startTime: '10:30',
      endTime: '12:00',
      contactName: '見本 花子',
      contactCompany: '見本工務店',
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
    const mail = composeMail('件名：{{物件名}}\n{{宛名}} 様', {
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
