// バイナリ形式のプロパティリスト（bplist00）を読む、最小限の読み手。
//
// Safari が「Web アーカイブ」（.webarchive）として保存するページは、この形式で
// ページの HTML と画像などをまとめている。ここで要るのは辞書・配列・文字列・
// バイト列・整数・真偽値だけなので、それ以外（日付・実数・UID）は読み飛ばさずに
// そのまま値として返す（日付と実数は数値、UID は数値）。
//
// 形式（Apple の CFBinaryPList.c のコメントによる）:
//
//   "bplist00" | オブジェクト… | オフセット表 | 末尾 32 バイト
//
//   末尾: 未使用 6 | オフセットの幅 1 | 参照の幅 1 | オブジェクト数 8 |
//         最上位のオブジェクト 8 | オフセット表の位置 8
//
// 壊れたファイルで止まらない（無限に回らない・範囲外を読まない）ように、
// 読む位置は必ず確かめ、入れ子の深さにも上限を置く。

const MAGIC = 'bplist00';
const TRAILER_SIZE = 32;
const MAX_DEPTH = 64;

export class PlistError extends Error {}

function fail() {
  throw new PlistError('ファイルの形式を読み取れませんでした。');
}

/** bplist00 で始まるかどうか。 */
export function isBinaryPlist(bytes) {
  if (bytes.length < MAGIC.length) return false;
  for (let i = 0; i < MAGIC.length; i++) {
    if (bytes[i] !== MAGIC.charCodeAt(i)) return false;
  }
  return true;
}

// 符号なしの整数（ビッグエンディアン）。8 バイトまで。Number で表せない大きさは
// このファイルの用途（オフセット・長さ）では起こりえないので、壊れたものとみなす。
function readUInt(bytes, offset, size) {
  if (offset < 0 || offset + size > bytes.length) fail();
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + bytes[offset + i];
  if (!Number.isSafeInteger(value)) fail();
  return value;
}

/**
 * バイナリ形式のプロパティリストを JavaScript の値にする。
 *
 *   辞書 → オブジェクト、配列 → 配列、文字列 → 文字列、
 *   バイト列 → Uint8Array、整数・実数・日付 → 数値、真偽値 → boolean
 *
 * @param {Uint8Array} bytes
 */
export function parseBinaryPlist(bytes) {
  if (!isBinaryPlist(bytes) || bytes.length < MAGIC.length + TRAILER_SIZE) fail();
  const trailer = bytes.length - TRAILER_SIZE;
  const offsetSize = bytes[trailer + 6];
  const refSize = bytes[trailer + 7];
  const count = readUInt(bytes, trailer + 8, 8);
  const top = readUInt(bytes, trailer + 16, 8);
  const tableOffset = readUInt(bytes, trailer + 24, 8);
  if (!offsetSize || !refSize || top >= count) fail();
  if (tableOffset + count * offsetSize > trailer) fail();

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const utf16 = new TextDecoder('utf-16be');
  const ascii = new TextDecoder('latin1');

  function objectOffset(ref) {
    if (ref >= count) fail();
    return readUInt(bytes, tableOffset + ref * offsetSize, offsetSize);
  }

  // 長さが 15 以上のものは、続く整数のオブジェクトに長さが入る。
  function lengthAt(offset, low) {
    if (low !== 0x0f) return { length: low, start: offset + 1 };
    const marker = bytes[offset + 1];
    if (marker === undefined || marker >> 4 !== 0x1) fail();
    const size = 1 << (marker & 0x0f);
    return { length: readUInt(bytes, offset + 2, size), start: offset + 2 + size };
  }

  function slice(start, length) {
    if (start + length > trailer) fail();
    return bytes.subarray(start, start + length);
  }

  function refs(start, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(readUInt(bytes, start + i * refSize, refSize));
    return out;
  }

  // 同じオブジェクトを何度も指す（壊した）ファイルで、読む量が膨れないように
  // 1 度読んだものは覚えておく。
  const memo = new Map();

  function read(ref, depth) {
    if (depth > MAX_DEPTH) fail();
    if (memo.has(ref)) return memo.get(ref);
    const value = readObject(ref, depth);
    memo.set(ref, value);
    return value;
  }

  function readObject(ref, depth) {
    const offset = objectOffset(ref);
    if (offset >= trailer) fail();
    const marker = bytes[offset];
    const high = marker >> 4;
    const low = marker & 0x0f;
    switch (high) {
      case 0x0:
        if (marker === 0x08) return false;
        if (marker === 0x09) return true;
        return null;
      case 0x1:
        return readUInt(bytes, offset + 1, 1 << low);
      case 0x2:
        if (low === 2) return view.getFloat32(offset + 1);
        if (low === 3) return view.getFloat64(offset + 1);
        return fail();
      case 0x3:
        return view.getFloat64(offset + 1);
      case 0x4: {
        const { length, start } = lengthAt(offset, low);
        return slice(start, length).slice();
      }
      case 0x5: {
        const { length, start } = lengthAt(offset, low);
        return ascii.decode(slice(start, length));
      }
      case 0x6: {
        const { length, start } = lengthAt(offset, low);
        return utf16.decode(slice(start, length * 2));
      }
      case 0x8:
        return readUInt(bytes, offset + 1, low + 1);
      case 0xa: {
        const { length, start } = lengthAt(offset, low);
        slice(start, length * refSize);
        return refs(start, length).map((r) => read(r, depth + 1));
      }
      case 0xd: {
        const { length, start } = lengthAt(offset, low);
        slice(start, length * refSize * 2);
        const keys = refs(start, length);
        const values = refs(start + length * refSize, length);
        const out = {};
        keys.forEach((k, i) => {
          const key = read(k, depth + 1);
          if (typeof key !== 'string') fail();
          out[key] = read(values[i], depth + 1);
        });
        return out;
      }
      default:
        return fail();
    }
  }

  return read(top, 0);
}
