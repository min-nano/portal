// @vitest-environment jsdom
//
// 読み取りの設定（Drive の Google ドキュメントに書く「名前：値」の行）の読み方。
// 例の値は架空のもの（委託元のシステムの画面の作りは書かない）。

import { describe, expect, it } from 'vitest';
import {
  RULE_NAMES,
  emptyRules,
  parseReadingRules,
} from '../src/remote-inspection-mail/reading-rules.js';

describe('読み取りの設定', () => {
  it('名前ごとに、見出し・CSS セレクタ・正規表現・文字として読む', () => {
    const { rules, unknown, errors } = parseReadingRules(
      [
        '物件名：案件名',
        '物件ID: 案件番号', // 半角のコロンでもよい
        '住所：所在地',
        '会社名：施工会社',
        '担当者名：担当者',
        '担当者TEL：電話',
        '担当者携帯TEL：携帯',
        '宛先：^通知先\\d+$',
        '連絡欄：.notes-body',
        '本人：ログイン中：(\\S+)', // 区切りは最初のコロン
        '工程：td.step-name',
        '予定日時：td.step-date',
        '検査員：td.step-who span',
        'リモート検査：td.step-remote',
        'リモート検査の印：○',
        '検査種別：配筋、躯体,防水 外観', // 区切りは読点・カンマ・空白
      ].join('\r\n')
    );
    expect(unknown).toEqual([]);
    expect(errors).toEqual([]);
    expect(rules.labels).toEqual({
      propertyName: '案件名',
      propertyId: '案件番号',
      address: '所在地',
      contactCompany: '施工会社',
      contactName: '担当者',
      contactTel: '電話',
      contactMobile: '携帯',
    });
    expect(rules.kinds).toEqual(['配筋', '躯体', '防水', '外観']);
    expect(rules.emailLabel.test('通知先12')).toBe(true);
    expect(rules.memo).toBe('.notes-body');
    expect(rules.me.exec('ログイン中：検査')[1]).toBe('検査');
    expect(rules.rows).toEqual({
      name: 'td.step-name',
      date: 'td.step-date',
      inspector: 'td.step-who span',
      remote: 'td.step-remote',
      remoteMark: '○',
    });
  });

  it('空の行・# の行・値の無い行は読まない', () => {
    const { rules, unknown, errors } = parseReadingRules('\n# メモ\n  \n物件名：\n');
    expect(rules).toEqual(emptyRules());
    expect(unknown).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('Google ドキュメントが変えた飾りの引用符を、まっすぐに戻す', () => {
    const { rules, errors } = parseReadingRules(
      '検査員：[id$=“Name”] span\nリモート検査：[data-k=‘x’]'
    );
    expect(errors).toEqual([]);
    expect(rules.rows.inspector).toBe('[id$="Name"] span');
    expect(rules.rows.remote).toBe("[data-k='x']");
  });

  it('知らない名前と、読めない行は知らせ、残りは使う', () => {
    const { rules, unknown, errors } = parseReadingRules(
      [
        '物件の名前：案件名',
        'constructor：x', // 名前の表にない（Object の持ち物でもない）
        '区切りの無い行',
        '工程：td[',
        '宛先：(',
        '住所：所在地',
      ].join('\n')
    );
    expect(unknown).toEqual(['物件の名前', 'constructor']);
    expect(errors).toEqual([
      '「名前：値」の形ではありません: 区切りの無い行',
      '「工程」のCSS セレクタが読めません: td[',
      '「宛先」の正規表現が読めません: (',
    ]);
    expect(rules.labels).toEqual({ address: '所在地' });
    expect(rules.rows).toEqual({});
    expect(rules.emailLabel).toBeNull();
  });

  it('何も無ければ、何も読まない設定', () => {
    expect(parseReadingRules('').rules).toEqual(emptyRules());
    expect(parseReadingRules(null).rules).toEqual(emptyRules());
  });

  it('使える名前の一覧', () => {
    expect(RULE_NAMES).toContain('物件名');
    expect(RULE_NAMES).toContain('リモート検査の印');
  });
});
