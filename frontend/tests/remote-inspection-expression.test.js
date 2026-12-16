// 読み取りの設定の式（remote-inspection-mail/expression.js）。

import { describe, expect, it } from 'vitest';
import {
  ExpressionError,
  elementSource,
  evaluate,
  parseExpression,
  tokenize,
  truthy,
} from '../src/remote-inspection-mail/expression.js';

const 工程 = [
  { 名前: '図書確認', 進捗: '完了', 検査員: '審査室', リモート: '' },
  { 名前: '第1回検査（基礎配筋）', 進捗: '保留', 検査員: '別の　検査員', リモート: '－' },
  { 名前: '第2回検査（構造［躯体］）', 進捗: '日程決定', 検査員: '検査 太郎', リモート: '該当' },
  { 名前: '第3回検査（防水）', 進捗: '', 検査員: '', リモート: '該当' },
];
const SCOPE = {
  工程,
  連絡欄: '見本 花子 様\nhanako@example.com\nsecond@example.com\nhanako@example.com',
  本人: '検査　太郎',
  空: '',
  無し: null,
  一覧: ['a', 'b'],
};
const lookup = (name) => (Object.hasOwn(SCOPE, name) ? SCOPE[name] : undefined);
const run = (text, missing) => evaluate(parseExpression(text), lookup, missing);

describe('配列の絞り込みと何番目か', () => {
  it('条件で絞り込み、最初・最後の要素を取る（条件の中は要素の項目名）', () => {
    expect(run('工程[進捗 !~ /完了|保留/][0]')).toBe(工程[2]);
    expect(run('工程[リモート = "該当"][-1]')).toBe(工程[3]);
    expect(run('工程[進捗 ~ /完了/]')).toEqual([工程[0]]);
    expect(run('工程[5]')).toBeNull();
    expect(run('空[0]')).toBeNull();
  });

  it('要素の項目。配列に付けると、項目の並び', () => {
    expect(run('工程[0].名前')).toBe('図書確認');
    expect(run('工程[0].無い項目')).toBeNull();
    expect(run('工程.進捗')).toEqual(['完了', '保留', '日程決定', '']);
    expect(run('工程.無い項目')).toEqual([null, null, null, null]);
    expect(run('空.名前')).toBeNull();
    expect(run('一覧.名前')).toEqual([null, null]);
  });

  it('同じは空白の違いを無視する。外の名前も使える', () => {
    expect(run('工程[検査員 = 本人][0]')).toBe(工程[2]);
    expect(run('工程[検査員 != 本人]').length).toBe(3);
  });

  it('配列でない値の絞り込みは、条件に合えばその値だけの配列（外の名前で、値を使うかを決める）', () => {
    expect(run('本人[工程[2].名前 ~ /躯体/][0]')).toBe('検査　太郎');
    expect(run('本人[工程[2].名前 ~ /配筋/][0]')).toBeNull();
    expect(run('本人[工程[2].名前 ~ /配筋/][0] または 連絡欄[/^(.+?)\\s*様$/m]')).toBe('見本 花子');
  });

  it('無い・空の配列の絞り込みは空の配列', () => {
    expect(run('無し[名前 = "x"]')).toEqual([]);
    expect(run('空[名前 = "x"]')).toEqual([]);
  });
});

describe('抜き出し', () => {
  it('合ったところ（括弧があれば 1 つ目の括弧）', () => {
    expect(run('連絡欄[/^(.+?)\\s*様$/m]')).toBe('見本 花子');
    expect(run('工程[2].名前[/配筋|躯体|防水/]')).toBe('躯体');
    expect(run('連絡欄[/存在しない/]')).toBeNull();
    expect(run('連絡欄[/(x)?様/]')).toBe('様');
    // 空白だけに合ったら無い。
    expect(run('連絡欄[/\\n/]')).toBeNull();
  });

  it('g で全部抜き出し、重複を除いて配列にする', () => {
    expect(run('連絡欄[/[\\w.]+@[\\w.]+/g]')).toEqual(['hanako@example.com', 'second@example.com']);
    expect(run('連絡欄[/存在しない/g]')).toEqual([]);
  });
});

describe('または・かつ・でない・が空・つなぐ', () => {
  it('または は、左が無い・空なら右', () => {
    expect(run('無し または "既定"')).toBe('既定');
    expect(run('空 または 「既定」')).toBe('既定');
    expect(run('本人 または "既定"')).toBe('検査　太郎');
    expect(run('工程[名前 = "x"][0] または 工程[-1]')).toBe(工程[3]);
  });

  it('条件の組み合わせ（でない が先、次に かつ、または）', () => {
    expect(run('工程[リモート = "該当" かつ 進捗 が空]')).toEqual([工程[3]]);
    expect(run('工程[(進捗 ~ /完了/) でない かつ リモート が空 でない]')).toEqual([工程[1], 工程[2], 工程[3]]);
    expect(run('工程[進捗が空 または 進捗 = "完了"]')).toEqual([工程[0], 工程[3]]);
    expect(run('工程[(リモート = "該当")でない]').length).toBe(2);
  });

  it('+ は配列をつなぎ、重複を除く', () => {
    expect(run('一覧 + "b" + "c" + 無し')).toEqual(['a', 'b', 'c']);
    expect(run('工程[0] + 工程[0]')).toEqual([工程[0]]);
  });

  it('全角の記号でも書ける', () => {
    expect(run('工程［進捗 ＝ 「保留」］［０］')).toBe(工程[1]);
    expect(run('工程［－１］')).toBe(工程[3]);
    expect(run('工程［進捗 ＝ 「保留」］［0］')).toBe(工程[1]);
    expect(run('（無し または "x"）')).toBe('x');
    expect(run('工程[進捗 ！～ /./]')).toEqual([工程[3]]);
    expect(run('工程[進捗 ！＝ "完了"]').length).toBe(3);
    expect(run('一覧 ＋ "c"')).toEqual(['a', 'b', 'c']);
  });
});

describe('無い名前', () => {
  it('無い名前は「無い」として計算し、集める', () => {
    const missing = new Set();
    expect(run('知らない または "x"', missing)).toBe('x');
    expect([...missing]).toEqual(['知らない']);
    expect(run('知らない')).toBeNull();
  });
});

describe('読めない式', () => {
  const error = (text) => {
    try {
      parseExpression(text);
    } catch (e) {
      expect(e).toBeInstanceOf(ExpressionError);
      return e.message;
    }
    throw new Error('読めてしまった');
  };

  it('どこが読めないかを言う', () => {
    expect(error('工程[0')).toBe('「]」がありません（式の終わり の前）');
    expect(error('(工程')).toBe('「)」がありません（式の終わり の前）');
    expect(error('工程.')).toBe('「.」の後ろの項目名がありません（式の終わり の前）');
    expect(error('工程 ~ "x"')).toBe('正規表現（/…/）がありません（"x" の前）');
    expect(error('"x')).toBe('" がありません（1 文字目）');
    expect(error('「x')).toBe('」 がありません（1 文字目）');
    expect(error('x[/(/]')).toBe('正規表現が読めません: /(/（3 文字目）');
    expect(error('x ~ /abc')).toBe('正規表現の終わりの / がありません（5 文字目）');
    expect(error('x ! y')).toBe('! の後ろには = か ~ を書きます（3 文字目）');
    expect(error('x y')).toBe('「y」 から後ろが読めません');
    expect(error('x ~ /a/ /b/')).toBe('/b/ から後ろが読めません');
    expect(error('= x')).toBe('名前か "文字" を書きます（「=」 のところ）');
    expect(error('x ~ /a/ または ~ /b/')).toBe('名前か "文字" を書きます（「~」 のところ）');
    expect(error('')).toBe('名前か "文字" を書きます（式の終わり のところ）');
    expect(error('x ~ /a/b/')).toBe('正規表現が読めません: /a/b（5 文字目）');
    expect(error('x[/a/ y]')).toBe('「]」がありません（「y」 の前）');
  });

  it('正規表現の中の \\/ と [/] は終わりにしない', () => {
    expect(tokenize('/a\\/b[/]c/i')).toEqual([{ type: 'regex', source: 'a\\/b[/]c', flags: 'i' }]);
    expect(error(null)).toContain('式の終わり');
  });
});

describe('式の調べ方', () => {
  it('配列の要素を指す式なら、その配列の名前', () => {
    expect(elementSource(parseExpression('工程[進捗 = "x"][0] または 工程[-1]'))).toBe('工程');
    expect(elementSource(parseExpression('無し または 工程[0]'))).toBe('工程');
    expect(elementSource(parseExpression('工程[0].名前'))).toBeNull();
    expect(elementSource(parseExpression('工程'))).toBeNull();
    expect(elementSource(parseExpression('(無し または 工程)[0]'))).toBeNull();
  });

  it('値があるか', () => {
    expect(truthy(null)).toBe(false);
    expect(truthy(undefined)).toBe(false);
    expect(truthy(false)).toBe(false);
    expect(truthy('')).toBe(false);
    expect(truthy([])).toBe(false);
    expect(truthy(['a'])).toBe(true);
    expect(truthy({})).toBe(true);
    expect(truthy('a')).toBe(true);
  });
});
