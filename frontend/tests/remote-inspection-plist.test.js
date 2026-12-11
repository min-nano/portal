// バイナリ形式のプロパティリスト（Safari の Web アーカイブの入れ物）の読み手。
//
// 壊れたファイルでも、止まらず・範囲外を読まずに「読めない」と言えること。

import { describe, expect, it } from 'vitest';
import {
  PlistError,
  isBinaryPlist,
  parseBinaryPlist,
} from '../src/remote-inspection-mail/binary-plist.js';
import { writeBinaryPlist } from './binary-plist-writer.js';

// 手で組み立てる: オブジェクト（バイト列の並び）と最上位から、ファイルにする。
function build(objects, { top = 0, offsetSize = 1, refSize = 1, count, tableOffset } = {}) {
  const out = [...'bplist00'].map((c) => c.charCodeAt(0));
  const offsets = objects.map((bytes) => {
    const at = out.length;
    out.push(...bytes);
    return at;
  });
  const table = out.length;
  offsets.forEach((o) => {
    for (let i = offsetSize - 1; i >= 0; i--) out.push((o >> (8 * i)) & 0xff);
  });
  const u64 = (n) => [0, 0, 0, 0, 0, 0, (n >> 8) & 0xff, n & 0xff];
  out.push(0, 0, 0, 0, 0, 0, offsetSize, refSize);
  out.push(...u64(count ?? objects.length), ...u64(top), ...u64(tableOffset ?? table));
  return new Uint8Array(out);
}

describe('読める値', () => {
  it('辞書・配列・文字列・バイト列・整数・真偽値・null', () => {
    const value = {
      ascii: 'hello',
      japanese: '物件名',
      long: 'x'.repeat(40),
      data: new Uint8Array([1, 2, 3]),
      number: 1234567,
      yes: true,
      no: false,
      nothing: null,
      list: ['a', 1, ['b']],
    };
    expect(parseBinaryPlist(writeBinaryPlist(value))).toEqual(value);
  });

  it('実数・日付・UID は数値として返す', () => {
    const f32 = [0x22, 0x3f, 0xc0, 0x00, 0x00]; // 1.5
    const f64 = [0x23, 0x40, 0x04, 0, 0, 0, 0, 0, 0]; // 2.5
    const date = [0x33, 0x40, 0x08, 0, 0, 0, 0, 0, 0]; // 3
    const uid = [0x80, 0x07];
    const array = [0xa4, 1, 2, 3, 4];
    expect(parseBinaryPlist(build([array, f32, f64, date, uid]))).toEqual([1.5, 2.5, 3, 7]);
  });

  it('同じオブジェクトを何度も指していても、1 度だけ読む', () => {
    // [s, s, s] の s が同じオブジェクト。
    const bytes = build([[0xa3, 1, 1, 1], [0x51, 0x41]]);
    expect(parseBinaryPlist(bytes)).toEqual(['A', 'A', 'A']);
  });
});

describe('見分け', () => {
  it('bplist00 で始まるものだけを、バイナリのプロパティリストとみなす', () => {
    expect(isBinaryPlist(writeBinaryPlist({}))).toBe(true);
    expect(isBinaryPlist(new TextEncoder().encode('<html>'))).toBe(false);
    expect(isBinaryPlist(new Uint8Array([0x62]))).toBe(false);
  });
});

describe('壊れたファイル', () => {
  const broken = {
    '先頭が違う': new TextEncoder().encode('x'.repeat(64)),
    '末尾が無い': new TextEncoder().encode('bplist00'),
    'オフセットの幅が 0': build([[0x09]], { offsetSize: 0 }),
    '最上位がオブジェクトの数を超える': build([[0x09]], { top: 1 }),
    'オフセット表が末尾にはみ出す': build([[0x09]], { tableOffset: 200 }),
    '参照がオブジェクトの数を超える': build([[0xa1, 5]]),
    'オブジェクトが末尾を指す': build([[0x09]], { count: 1, tableOffset: undefined }).map(
      (b, i, all) => (i === all.length - 33 ? 0xff : b)
    ),
    '長さの印が整数でない': build([[0x5f, 0x51, 0x41]]),
    '長さが末尾を超える': build([[0x55, 0x41]]),
    '整数が大きすぎる': build([[0x13, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]]),
    '整数がファイルの外まで続く': build([[0x1f]]),
    '実数の幅が知らないもの': build([[0x21, 0, 0]]),
    '知らない種類': build([[0x70]]),
    '辞書の鍵が文字列でない': build([[0xd1, 1, 1], [0x10, 0x01]]),
    '配列の参照が末尾にはみ出す': build([[0xaf, 0x10, 0x7f]]),
    '辞書の参照が末尾にはみ出す': build([[0xdf, 0x10, 0x7f]]),
    '入れ子が深すぎる（自分自身を指す）': build([[0xa1, 0]]),
  };
  for (const [name, bytes] of Object.entries(broken)) {
    it(name, () => {
      expect(() => parseBinaryPlist(bytes)).toThrow(PlistError);
    });
  }
});
