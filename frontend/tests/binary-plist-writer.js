// テスト用: 値からバイナリ形式のプロパティリスト（bplist00）を作る。
// Safari の Web アーカイブ（.webarchive）をテストの中で組み立てるため。
//
// 辞書・配列・文字列（ASCII / UTF-16）・バイト列・整数・真偽値・null だけ。
// 読み手（src/remote-inspection-mail/binary-plist.js）が読む形をそのまま作る。

function lengthHeader(type, length) {
  if (length < 15) return [(type << 4) | length];
  return [(type << 4) | 0x0f, 0x12, ...uint(length, 4)];
}

function uint(value, size) {
  const out = [];
  for (let i = size - 1; i >= 0; i--) out.push(Math.floor(value / 256 ** i) % 256);
  return out;
}

/** 値を bplist00 のバイト列にする（参照は 2 バイト、オフセットは 4 バイト）。 */
export function writeBinaryPlist(root) {
  const objects = [];
  const REF = 2;

  function add(value) {
    const index = objects.length;
    objects.push(null);
    let bytes;
    if (value === null) bytes = [0x00];
    else if (value === false) bytes = [0x08];
    else if (value === true) bytes = [0x09];
    else if (typeof value === 'number') bytes = [0x13, ...uint(value, 8)];
    else if (typeof value === 'string') {
      if (/^[\x00-\x7f]*$/.test(value)) {
        bytes = [...lengthHeader(0x5, value.length), ...Array.from(value, (c) => c.charCodeAt(0))];
      } else {
        const units = [];
        for (let i = 0; i < value.length; i++) units.push(...uint(value.charCodeAt(i), 2));
        bytes = [...lengthHeader(0x6, value.length), ...units];
      }
    } else if (value instanceof Uint8Array) {
      bytes = [...lengthHeader(0x4, value.length), ...value];
    } else if (Array.isArray(value)) {
      const refs = value.map(add);
      bytes = [...lengthHeader(0xa, refs.length), ...refs.flatMap((r) => uint(r, REF))];
    } else {
      const keys = Object.keys(value);
      const keyRefs = keys.map(add);
      const valueRefs = keys.map((k) => add(value[k]));
      bytes = [
        ...lengthHeader(0xd, keys.length),
        ...keyRefs.flatMap((r) => uint(r, REF)),
        ...valueRefs.flatMap((r) => uint(r, REF)),
      ];
    }
    objects[index] = bytes;
    return index;
  }

  const top = add(root);
  const out = [...'bplist00'].map((c) => c.charCodeAt(0));
  const offsets = objects.map((bytes) => {
    const at = out.length;
    out.push(...bytes);
    return at;
  });
  const tableOffset = out.length;
  offsets.forEach((o) => out.push(...uint(o, 4)));
  out.push(0, 0, 0, 0, 0, 0, 4, REF, ...uint(objects.length, 8), ...uint(top, 8), ...uint(tableOffset, 8));
  return new Uint8Array(out);
}

/** Safari の Web アーカイブの形（WebMainResource にページの HTML）。 */
export function webArchive(html, encoding = 'UTF-8') {
  return writeBinaryPlist({
    WebMainResource: {
      WebResourceData: new TextEncoder().encode(html),
      WebResourceMIMEType: 'text/html',
      WebResourceTextEncodingName: encoding,
      WebResourceURL: 'https://example.com/page',
    },
    WebSubresources: [],
  });
}
