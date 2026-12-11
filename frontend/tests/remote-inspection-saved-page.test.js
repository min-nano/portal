// 保存したページ（Web アーカイブ・MHTML・HTML）から、ページの HTML を取り出す。
//
// ブラウザごとの保存の形を、中身で見分けて読めること。読めないファイルは
// 保存のしかたを案内する文言で断ること。

import { describe, expect, it } from 'vitest';
import {
  SavedPageError,
  decodeHtml,
  htmlFromSavedPage,
  readSavedPage,
} from '../src/remote-inspection-mail/saved-page.js';
import { webArchive, writeBinaryPlist } from './binary-plist-writer.js';

const HTML = '<!DOCTYPE html><html><body><td>案件名</td><td>見本</td></body></html>';
const bytes = (text) => new TextEncoder().encode(text);
const latin1 = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

// 「検査」の Shift_JIS。
const SJIS_KENSA = [0x8c, 0x9f, 0x8d, 0xb8];

function mhtml(parts, { boundary = '----MultipartBoundary--abc' } = {}) {
  const head =
    'From: <Saved by Blink>\r\nSubject: page\r\nMIME-Version: 1.0\r\n' +
    `Content-Type: multipart/related;\r\n\ttype="text/html";\r\n\tboundary="${boundary}"\r\n\r\n`;
  const body = parts
    .map((part) =>
      part.raw !== undefined
        ? `--${boundary}\r\n${part.raw}\r\n`
        : `--${boundary}\r\n${part.headers}\r\n\r\n${part.body}\r\n`
    )
    .join('');
  return latin1(`${head}${body}--${boundary}--\r\n`);
}

describe('Web アーカイブ（Safari）', () => {
  it('ページの HTML を、名乗った文字コードで読む', () => {
    expect(htmlFromSavedPage(webArchive(HTML))).toBe(HTML);
  });

  it('文字コードの名乗りが無ければ、HTML の中から決める', () => {
    const archive = writeBinaryPlist({
      WebMainResource: { WebResourceData: bytes(HTML) },
    });
    expect(htmlFromSavedPage(archive)).toBe(HTML);
  });

  it('ページの HTML が入っていなければ断る', () => {
    expect(() => htmlFromSavedPage(writeBinaryPlist({ WebSubresources: [] }))).toThrow(
      SavedPageError
    );
    expect(() =>
      htmlFromSavedPage(writeBinaryPlist({ WebMainResource: { WebResourceData: 'x' } }))
    ).toThrow(SavedPageError);
  });

  it('入れ物が壊れていれば、保存のしかたを案内して断る', () => {
    const broken = latin1('bplist00' + 'x'.repeat(40));
    expect(() => htmlFromSavedPage(broken)).toThrow(/Web アーカイブ/);
  });
});

describe('MHTML（Chrome・Edge の「1 つのファイル」）', () => {
  it('quoted-printable の HTML（ソフト改行と =XX）を、名乗った文字コードで読む', () => {
    const encoded = Array.from(bytes(HTML), (b) =>
      b >= 0x80 || b === 0x3d ? `=${b.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(b)
    ).join('');
    const soft = `${encoded.slice(0, 30)}=\r\n${encoded.slice(30)}`;
    const file = mhtml([
      { headers: 'Content-Type: image/png\r\nContent-Transfer-Encoding: base64', body: 'AAAA' },
      { raw: 'Content-Type: text/html' },
      { headers: 'Content-Location: https://example.com/a', body: 'x' },
      {
        headers:
          'Content-Type: text/html; charset="utf-8"\r\nContent-Transfer-Encoding: quoted-printable',
        body: soft,
      },
    ]);
    // 2 つ目は本文の区切り（空行）が無い part。読み飛ばす。
    expect(htmlFromSavedPage(file)).toBe(HTML);
  });

  it('= のあとが 16 進でなければ、そのまま文字として残す', () => {
    const file = mhtml([
      {
        headers: 'Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable',
        body: '<html>a=ZZ</html>',
      },
    ]);
    expect(htmlFromSavedPage(file)).toBe('<html>a=ZZ</html>');
  });

  it('base64 の HTML を読む', () => {
    const b64 = btoa(String.fromCharCode(...bytes(HTML)));
    const file = mhtml([
      {
        headers: 'Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64',
        body: `${b64.slice(0, 20)}\r\n${b64.slice(20)}`,
      },
    ]);
    expect(htmlFromSavedPage(file)).toBe(HTML);
  });

  it('符号化の指定が無ければ、そのままのバイト列として読む', () => {
    const file = mhtml([
      { headers: 'Content-Type: text/html; charset=shift_jis', body: String.fromCharCode(...SJIS_KENSA) },
    ]);
    expect(htmlFromSavedPage(file)).toBe('検査');
  });

  it('base64 が壊れていれば断る', () => {
    const file = mhtml([
      { headers: 'Content-Type: text/html\r\nContent-Transfer-Encoding: base64', body: '!!!' },
    ]);
    expect(() => htmlFromSavedPage(file)).toThrow(SavedPageError);
  });

  it('HTML の部分が無い・区切りが無いものは断る', () => {
    expect(() =>
      htmlFromSavedPage(mhtml([{ headers: 'Content-Type: image/png', body: 'x' }]))
    ).toThrow(SavedPageError);
    const noBoundary = latin1('MIME-Version: 1.0\r\nContent-Type: multipart/related\r\n\r\nbody');
    expect(() => htmlFromSavedPage(noBoundary)).toThrow(SavedPageError);
  });
});

describe('HTML（「HTML のみ」）', () => {
  it('UTF-8 の HTML を読む', () => {
    expect(htmlFromSavedPage(bytes(HTML))).toBe(HTML);
  });

  it('<meta charset> が Shift_JIS なら、Shift_JIS として読む', () => {
    const head = latin1('<html><head><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"></head><body>');
    const file = new Uint8Array([...head, ...SJIS_KENSA]);
    expect(htmlFromSavedPage(file)).toContain('<body>検査');
  });

  it('名乗りが無く UTF-8 として正しくなければ、Shift_JIS として読む', () => {
    const file = new Uint8Array([...latin1('<html><body>'), ...SJIS_KENSA]);
    expect(htmlFromSavedPage(file)).toBe('<html><body>検査');
  });

  it('知らない文字コードの名乗りは無視する', () => {
    expect(decodeHtml(bytes('<html>あ</html>'), 'no-such-charset')).toBe('<html>あ</html>');
    const head = latin1('<html><meta charset="no-such-charset">');
    expect(decodeHtml(new Uint8Array([...head, ...SJIS_KENSA]))).toContain('検査');
  });
});

describe('読めないもの', () => {
  it('PDF などは、保存のしかたを案内して断る', () => {
    expect(() => htmlFromSavedPage(bytes('%PDF-1.7'))).toThrow(/ページを保存/);
  });

  it('ファイル（File）からも読める', async () => {
    const file = new File([HTML], 'page.html', { type: 'text/html' });
    await expect(readSavedPage(file)).resolves.toBe(HTML);
  });
});
