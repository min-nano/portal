// @vitest-environment jsdom
//
// 読み取りの設定（remote-inspection-mail/reading-rules.js）。例はすべて架空。

import { describe, expect, it } from 'vitest';
import { emptyRules, parseReadingRules } from '../src/remote-inspection-mail/reading-rules.js';

describe('読み取りの行', () => {
  it('場所は見出し・css:・/見出しの正規表現/。型は末尾の「：型」', () => {
    const { rules, errors } = parseReadingRules(
      [
        '物件名：案件名',
        '連絡欄：css:.notes-body',
        '通知先[]：/^通知先\\d+$/g',
        '工程[].日時：CSS：td.step-date：日時',
        '時間：検査時間:分',
        '見出し：受付：番号',
      ].join('\n')
    );
    expect(errors).toEqual([]);
    expect(rules.reads).toEqual([
      { name: '物件名', array: false, item: null, type: null, kind: 'read', place: { kind: 'label', label: '案件名' } },
      { name: '連絡欄', array: false, item: null, type: null, kind: 'read', place: { kind: 'css', selector: '.notes-body' } },
      { name: '通知先', array: true, item: null, type: null, kind: 'read', place: { kind: 'regex', pattern: /^通知先\d+$/ } },
      { name: '工程', array: true, item: '日時', type: '日時', kind: 'read', place: { kind: 'css', selector: 'td.step-date' } },
      { name: '時間', array: false, item: null, type: '分', kind: 'read', place: { kind: 'label', label: '検査時間' } },
      // 型でない「：…」は場所の一部。
      { name: '見出し', array: false, item: null, type: null, kind: 'read', place: { kind: 'label', label: '受付：番号' } },
    ]);
    expect(rules.names).toEqual(['物件名', '連絡欄', '通知先', '工程', '時間', '見出し']);
  });

  it('Google ドキュメントが変えた飾りの引用符を、まっすぐに戻す', () => {
    const { rules } = parseReadingRules('検査員：css:[id$=“Name”]\n種別 = 名前 = ‘x’');
    expect(rules.reads[0].place.selector).toBe('[id$="Name"]');
  });
});

describe('計算の行', () => {
  it('「名前 = 式」。空白で始まる行は前の式の続き。型も付けられる', () => {
    const { rules, errors } = parseReadingRules(
      ['対象 = 工程[進捗 = "x"][0]', '  または 工程[-1]', '開始 = 対象.日時：日時', '宛先[] = 連絡欄[/@/g]'].join('\n')
    );
    expect(errors).toEqual([]);
    expect(rules.calcs.map(({ name, array, type, ast }) => [name, array, type, ast.type])).toEqual([
      ['対象', false, null, 'or'],
      ['開始', false, '日時', 'member'],
      ['宛先', true, null, 'extract'],
    ]);
  });

  it('全角の空白で始まる行も続き。最初の行が空白で始まれば、ふつうの行', () => {
    const { rules } = parseReadingRules('  a = "x"\nb = "y"\n　または "z"');
    expect(rules.calcs.map((rule) => rule.ast.type)).toEqual(['string', 'or']);
  });
});

describe('読まない行と、読めない行', () => {
  it('空の行・# の行・値の無い行は読まない', () => {
    const { rules, errors } = parseReadingRules('\n# メモ\n物件名：\n種別 = ：日時\n');
    expect(rules).toEqual(emptyRules());
    expect(errors).toEqual([]);
  });

  it('読めない行は理由を添えて知らせ、残りは使う', () => {
    const { rules, errors } = parseReadingRules(
      [
        'コロンの無い行',
        '：場所',
        'a.b：場所',
        'a[].b = "x"',
        'x：css:[[[',
        'y：/(/',
        'z = 工程[',
        '工程[]：css:td',
        '工程[].名前：css:td',
        '物件名：案件名',
      ].join('\n')
    );
    expect(errors).toEqual([
      '「名前：場所」か「名前 = 式」の形ではありません: コロンの無い行',
      '名前が読めません: : ：場所',
      '項目は「名前[].項目」の形で書きます: a.b：場所',
      '計算の行には項目を付けられません（「名前 = 式」）: a[].b = "x"',
      'CSS セレクタが読めません: [[[: x：css:[[[',
      '正規表現が読めません: /(/: y：/(/',
      '名前か "文字" を書きます（式の終わり のところ）: z = 工程[',
      '「工程[]」と「工程[].項目」は一緒に使えません: 工程[].名前：css:td',
    ]);
    expect(rules.names).toEqual(['工程', '物件名']);
  });

  it('何も無ければ、何も読まない設定', () => {
    expect(parseReadingRules(undefined).rules).toEqual(emptyRules());
  });
});
