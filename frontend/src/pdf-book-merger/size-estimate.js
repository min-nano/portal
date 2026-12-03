// 結合したときの大きさの見積もりと、上限の目安との比べ方。
//
// 結合した PDF は、元のファイルの頁の中身（スキャンの画像・書体など）をほぼそのまま写すので、
// 大きさは、並べた頁の大きさの和にほぼなる。頁の大きさは、スキャンの頁なら頁の JPEG の大きさに、
// ファイルの残り（文字情報・書体・頁の作りなど）を頁の数で割った分を足したもの。JPEG の無い頁
// （pdf.js で描く頁）は、残りを割った分だけになる。ファイルの中の、結合に写さないもの（追記で保存した
// 古い版の残り・添付・フォームなど）も残りに数えるので、多めに出ることがある。上限の目安は、Google ドライブがおよそ 50 MB を
// 超える PDF の中身を検索の対象にしないので、余裕を見て既定を 40 MB にする。
//
// DOM には触らない（テストで縛るため）。

/** 上限の目安の既定（MB）。 */
export const DEFAULT_LIMIT_MB = 40;

/** 1 MB（バイト）。 */
export const MEGABYTE = 1024 * 1024;

/**
 * ファイルの頁ごとの大きさの見積もり（バイト）。
 *
 * @param {number} fileSize ファイルの大きさ（バイト）
 * @param {({images?:{jpeg:Uint8Array}[]}|null|undefined)[]} scans 頁ごとの、JPEG のまま描ける画像
 *   （scan-images.js の findScanImages。無い頁は null）
 * @param {number} count 頁の数
 * @returns {number[]}
 */
export function pageByteEstimates(fileSize, scans, count) {
  // 何頁も同じ画像（背景など）を使う PDF では、結合しても画像は 1 度だけ写るので、同じ画像は
  // 最初に使う頁でだけ数える（findScanImages は、同じ画像に同じバイト列を返す）。
  const counted = new Set();
  const jpegs = Array.from({ length: count }, (_, index) =>
    (scans[index]?.images ?? []).reduce((total, image) => {
      if (counted.has(image.jpeg)) return total;
      counted.add(image.jpeg);
      return total + image.jpeg.length;
    }, 0)
  );
  const rest = Math.max(0, fileSize - jpegs.reduce((a, b) => a + b, 0)) / count;
  return jpegs.map((jpeg) => jpeg + rest);
}

/**
 * 大きさを上限の目安と比べる。
 *
 * @param {number} bytes 大きさ（バイト）
 * @param {number} limitMb 上限の目安（MB）
 * @returns {{ratio:number, over:boolean, percent:number, parts:number}} ratio は上限の目安に対する割合、
 *   percent はその百分率（整数。超えていれば切り上げる）、parts は上限の目安に収めるのに要るファイルの数（頁の切れ目で分けるので、およその数）
 */
export function compareToLimit(bytes, limitMb) {
  const ratio = bytes / (limitMb * MEGABYTE);
  const over = ratio > 1;
  // 超えているのに 100% と出さないよう、超えたら切り上げる。
  const percent = over ? Math.ceil(ratio * 100) : Math.round(ratio * 100);
  return { ratio, over, percent, parts: Math.max(1, Math.ceil(ratio)) };
}

/**
 * 入力された上限の目安（MB）。正の数でなければ既定。
 *
 * @param {string} value
 */
export function parseLimit(value) {
  const number = Number(String(value).trim());
  return Number.isFinite(number) && number > 0 ? number : DEFAULT_LIMIT_MB;
}
