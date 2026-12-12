// 保存したページ（ファイル）から、ページの HTML を取り出す。
//
// 委託元のシステムの画面は、ブラウザの「ページを保存」で次のどれかになる。
// どれも、この端末の中で読むだけで、どこにも送らない。
//
//   Safari（Mac・iPhone・iPad）  … Web アーカイブ（.webarchive。バイナリのプロパティリスト）
//   Chrome・Edge（パソコン・Android） … 1 つのファイル（.mhtml / .mht。MIME の multipart/related）
//                                     または HTML のみ（.html / .htm）
//
// 中身で見分ける（拡張子は付け替えられることがあるため）。

import { isBinaryPlist, parseBinaryPlist } from './binary-plist.js';

export class SavedPageError extends Error {}

const UNREADABLE =
  'ページを読み取れませんでした。委託元のシステムの画面を、ブラウザの「ページを保存」' +
  '（Safari は Web アーカイブ、Chrome・Edge は「ウェブページ、1 つのファイル」か' +
  '「ウェブページ、HTML のみ」）で保存したファイルを選んでください。';

// 文字コードの名前（ページが名乗るもの）を TextDecoder に渡せる形で返す。
// 知らない名前なら null（呼び出し側が UTF-8 → Shift_JIS の順に試す）。
function decoderFor(label) {
  if (!label) return null;
  try {
    return new TextDecoder(label.trim().toLowerCase());
  } catch {
    return null;
  }
}

// 名乗りの無いバイト列を文字にする。委託元のような古いシステムは Shift_JIS の
// こともあるので、UTF-8 として正しくなければ Shift_JIS として読む。
function decodeUnknown(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('shift_jis').decode(bytes);
  }
}

// HTML のバイト列を文字にする。名乗り（引数か <meta charset>）があればそれに従う。
export function decodeHtml(bytes, charset = '') {
  const named = decoderFor(charset);
  if (named) return named.decode(bytes);
  // <meta> は先頭近くにあるので、ASCII の範囲で読めば十分。
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  const meta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
  const fromMeta = decoderFor(meta && meta[1]);
  return fromMeta ? fromMeta.decode(bytes) : decodeUnknown(bytes);
}

// --- Web アーカイブ（Safari） -----------------------------------------------

function fromWebArchive(bytes) {
  let archive;
  try {
    archive = parseBinaryPlist(bytes);
  } catch {
    throw new SavedPageError(UNREADABLE);
  }
  const main = archive && archive.WebMainResource;
  const data = main && main.WebResourceData;
  if (!(data instanceof Uint8Array)) throw new SavedPageError(UNREADABLE);
  return decodeHtml(data, main.WebResourceTextEncodingName || '');
}

// --- MHTML（Chrome・Edge の「1 つのファイル」） ------------------------------

function decodeQuotedPrintable(text) {
  const bytes = [];
  const soft = text.replace(/=\r?\n/g, '');
  for (let i = 0; i < soft.length; i++) {
    const c = soft[i];
    const hex = soft.slice(i + 1, i + 3);
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(soft.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

// バイト列を、1 バイト 1 文字の文字列にする。TextDecoder の 'latin1' は実は
// windows-1252 で、0x80〜0x9F を別の文字に置き換える（バイトに戻せない）ので使わない。
function binaryString(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return out;
}

function latin1Bytes(text) {
  return Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
}

function decodeBase64(text) {
  return latin1Bytes(atob(text.replace(/\s+/g, '')));
}

// ヘッダー（「名前: 値」の行。続きの行は空白で始まる）を、小文字の名前の表にする。
function parseHeaders(block) {
  const headers = {};
  block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).forEach((line) => {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  });
  return headers;
}

function headerParam(value, name) {
  const match = new RegExp(`${name}\\s*=\\s*"?([^";]+)"?`, 'i').exec(value);
  return match ? match[1] : '';
}

function fromMhtml(text) {
  // text は 1 バイト 1 文字の文字列（binaryString）。ヘッダーは ASCII で、本文は
  // 符号化（quoted-printable・base64）を解いてからバイト列に戻して文字にする。
  const headers = parseHeaders(text.split(/\r?\n\r?\n/)[0]);
  const boundary = headerParam(headers['content-type'], 'boundary');
  if (!boundary) throw new SavedPageError(UNREADABLE);

  const parts = text.split(`--${boundary}`).slice(1);
  for (const part of parts) {
    const gap = /\r?\n\r?\n/.exec(part);
    if (!gap) continue;
    const partHeaders = parseHeaders(part.slice(0, gap.index));
    const type = partHeaders['content-type'] || '';
    if (!/^text\/html/i.test(type)) continue;
    // 区切りの直前の改行は、区切りの一部（本文ではない）。
    const body = part.slice(gap.index + gap[0].length).replace(/\r?\n$/, '');
    const encoding = (partHeaders['content-transfer-encoding'] || '').toLowerCase();
    let bytes;
    if (encoding === 'base64') {
      try {
        bytes = decodeBase64(body);
      } catch {
        throw new SavedPageError(UNREADABLE);
      }
    }
    else if (encoding === 'quoted-printable') bytes = decodeQuotedPrintable(body);
    else bytes = latin1Bytes(body);
    return decodeHtml(bytes, headerParam(type, 'charset'));
  }
  throw new SavedPageError(UNREADABLE);
}

// --- 入口 -------------------------------------------------------------------

/**
 * 保存したページのバイト列から、ページの HTML（文字列）を取り出す。
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function htmlFromSavedPage(bytes) {
  if (isBinaryPlist(bytes)) return fromWebArchive(bytes);

  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  const headerBlock = head.split(/\r?\n\r?\n/)[0];
  if (/^content-type:\s*multipart\/related/im.test(headerBlock)) {
    return fromMhtml(binaryString(bytes));
  }
  if (/<html[\s>]|<!doctype html/i.test(head)) return decodeHtml(bytes);
  throw new SavedPageError(UNREADABLE);
}

/** 選ばれたファイル（File）から、ページの HTML を取り出す。 */
export async function readSavedPage(file) {
  return htmlFromSavedPage(new Uint8Array(await file.arrayBuffer()));
}
