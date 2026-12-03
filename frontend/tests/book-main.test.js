// @vitest-environment jsdom
//
// PDF 結合ツールの画面（main.js）。
//
// pdf.js・OCR・Drive・結合（pdf-lib）は偽物に差し替え、実際のページの
// マークアップ（page.html / overlay.html）の上で、利用者の操作の流れを通す。
//
//   ファイルを足す → 番号を読んで並べる → 配置・番号を直す → 確かめる
//   → 結合して検証する → ダウンロード / Drive に保存
//
// 偽物の PDF は「%PDF-」に続けて頁の仕様（JSON）を書いたバイト列で、
// openPdf / readPage の偽物がそれを読む。番号の推定・並び・検査は本物の
// 部品（page-numbers.js / ordering.js / image-checks.js / review.js）が動く。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// vitest は frontend/ で動く（jsdom では import.meta.url が file: にならない）。
const SRC = resolve('src/pdf-book-merger');

// --- 偽物 ----------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 偽物の PDF。pages は頁ごとの仕様（number: 余白の文字情報に載せる番号）。 */
function pdf(pages, extra = {}) {
  return encoder.encode(`%PDF-${JSON.stringify({ pages, ...extra })}`);
}
const specOf = (bytes) => JSON.parse(decoder.decode(bytes).slice('%PDF-'.length));

/**
 * 本文の頁。ocr: 文字情報には無く、画像からだけ読める番号。misread: 文字情報に
 * 載っている、読み違えた番号（画像からは正しく読める）。head: 上の余白の柱の文字。
 */
const page = (id, number, extra = {}) => ({ id, number, ...extra });

const mocks = vi.hoisted(() => ({
  // 真っすぐな文字の行が並んだ白黒画像（白紙・傾きの指摘を出さないため）。
  // 行の長さは頁ごとに変える（同じ頁が 2 度入っていると見なさないように）。
  // 最初と最後の行は端まで描き、中身の範囲はどの頁でも同じにする。
  image(seed = '') {
    const width = 200;
    const height = 280;
    const gray = new Uint8Array(width * height).fill(245);
    let hash = 7;
    for (const c of String(seed)) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
    for (let y = 30; y < 250; y += 8) {
      // 行ごとの乱数（MurmurHash3 の仕上げ）。
      let r = (hash ^ Math.imul(y, 0x9e3779b9)) >>> 0;
      r = Math.imul(r ^ (r >>> 16), 0x85ebca6b);
      r = Math.imul(r ^ (r >>> 13), 0xc2b2ae35);
      r = (r ^ (r >>> 16)) >>> 0;
      const full = y === 30 || y + 8 >= 250;
      const start = full ? 30 : 30 + (r % 3) * 15;
      const end = full ? 170 : 50 + ((r >>> 4) % 120);
      for (let x = start; x < end; x++) {
        if (x % 9 === 0) continue;
        for (let k = 0; k < 3; k++) gray[(y + k) * width + x] = 20;
      }
    }
    return { width, height, gray };
  },
  findScanImages: vi.fn(),
  renderPageImage: vi.fn(),
  renderMargins: vi.fn(),
  prepare: null,
  pickFiles: vi.fn(),
  downloadDriveFile: vi.fn(),
  prepareOcr: vi.fn(),
  readStrip: vi.fn(),
  releaseOcr: vi.fn(),
  renderPreview: vi.fn(),
  closePdf: vi.fn(),
  // pdf-lib に写させない書き換えが効いているか（pdf-lib-views.js）。
  views: true,
  mergePdf: vi.fn(),
  writeMergedPdf: vi.fn(),
  openStash: vi.fn(),
  openOptions: [],
  cleanups: 0,
  releasePdfWorker: vi.fn(),
}));

vi.mock('../src/page-start.js', () => ({
  startPage: ({ prepare }) => {
    mocks.prepare = prepare;
  },
}));
vi.mock('../src/drive-picker.js', () => ({
  pickFiles: (...args) => mocks.pickFiles(...args),
}));
vi.mock('../src/pdf-book-merger/drive-download.js', () => ({
  downloadDriveFile: (...args) => mocks.downloadDriveFile(...args),
}));
vi.mock('../src/pdf-book-merger/scan-images.js', () => ({
  findScanImages: (...args) => mocks.findScanImages(...args),
}));
vi.mock('../src/pdf-book-merger/pdf-lib-views.js', () => ({
  get pdfLibViews() {
    return mocks.views;
  },
}));
vi.mock('../src/pdf-book-merger/ocr.js', () => ({
  boxesReadSoFar: () => 0,
  prepareOcr: (...args) => mocks.prepareOcr(...args),
  readStrip: (...args) => mocks.readStrip(...args),
  releaseOcr: (...args) => mocks.releaseOcr(...args),
}));
vi.mock('../src/pdf-book-merger/stash.js', async (importOriginal) => ({
  // 保存領域を使えないときの置き場所（Blob）は本物を使う。
  ...(await importOriginal()),
  openStash: (...args) => mocks.openStash(...args),
}));
vi.mock('../src/pdf-book-merger/merge.js', () => ({
  mergePdf: (...args) => mocks.mergePdf(...args),
  writeMergedPdf: (...args) => mocks.writeMergedPdf(...args),
  // 結合した PDF の頁の「描くもの」の指紋。壊れた頁（corrupt）だけ違う指紋になる。
  pageDigests: async (bytes) =>
    JSON.parse(new TextDecoder().decode(bytes).slice('%PDF-'.length)).pages.map((p) =>
      p.corrupt ? 'broken' : `d-${p.id}`
    ),
}));

// pdf.js の偽物。頁の仕様から、文字情報・測定用の画像・縮小画像を作る。
vi.mock('../src/pdf-book-merger/pdf-source.js', () => {
  const bottomNumber = (value) => [{ text: String(value), x0: 0.48, x1: 0.52, y: 0.95, h: 0.012 }];
  return {
    openPdf: async (bytes, options) => {
      mocks.openOptions.push(options);
      const text = new TextDecoder().decode(bytes);
      const spec = JSON.parse(text.slice('%PDF-'.length));
      return {
        spec,
        numPages: spec.pages.length,
        getPageLabels: async () => spec.labels ?? null,
        cleanup: async () => {
          mocks.cleanups++;
        },
        getMetadata: async () => {
          if (spec.metadataBroken) throw new Error('metadata');
          return { info: { Title: spec.title ?? '', ...spec.info } };
        },
      };
    },
    redrawnSafely: (doc) => doc.spec.redrawn === true,
    readPageText: async (doc, index) => {
      const p = doc.spec.pages[index];
      if (p.broken) throw new Error(p.broken);
      return {
        size: p.size ?? { width: 364, height: 515 },
        items: [
          ...(p.misread ? bottomNumber(p.misread) : p.number && !p.ocr ? bottomNumber(p.number) : []),
          ...(p.head ? [{ text: p.head, x0: 0.6, x1: 0.88, y: 0.05, h: 0.012 }] : []),
        ],
        signature: { length: p.noText ? 0 : 12, hash: `h-${p.id}` },
        // 頁の文字情報（文字情報の確かめと、同じ頁の見比べに使う）。
        text: p.text ?? '',
      };
    },
    renderPageImage: (...args) => mocks.renderPageImage(...args),
    renderMargins: (...args) => mocks.renderMargins(...args),
    renderPreview: (...args) => mocks.renderPreview(...args),
    manySoftMasks: (softMasks = 0) => softMasks > 8,
    closePdf: (...args) => mocks.closePdf(...args),
    releaseCanvas: () => {},
    releasePdfWorker: () => mocks.releasePdfWorker(),
  };
});

// --- ページ ----------------------------------------------------------------------

function installPage() {
  const pageHtml = readFileSync(resolve(SRC, 'page.html'), 'utf8');
  const overlay = readFileSync(resolve(SRC, 'overlay.html'), 'utf8');
  document.body.innerHTML = `<div id="app">${pageHtml}</div>${overlay}`;
}

const $ = (id) => document.getElementById(id);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** ファイルの読み込みが終わり、一覧に配置の選択が並ぶまで待つ。 */
async function settled(count) {
  await vi.waitFor(
    () => {
      const items = [...document.querySelectorAll('#fileList .bm-file')];
      expect(items).toHaveLength(count);
      for (const item of items) {
        expect(item.querySelector('select') || item.classList.contains('error')).toBeTruthy();
      }
      expect($('progress').hidden).toBe(true);
    },
    { timeout: 4000, interval: 10 }
  );
}

function drop(files) {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { files } });
  $('filesSection').dispatchEvent(event);
}

/**
 * 保存領域（stash.js）の偽物を使うように、画面を開き直す。中身はメモリに持ち、
 * 読み書きを数える。failPut に名前を入れると、そのファイルは置けない。
 */
async function fakeStash() {
  const files = new Map();
  const stash = {
    kind: 'opfs',
    files,
    reads: [],
    removed: [],
    failPut: new Set(),
    failWrite: false,
    failOpen: false,
    put: vi.fn(async (name, bytes) => {
      if (stash.failPut.has(name)) throw new Error('quota');
      files.set(name, bytes.slice());
    }),
    // 読む途中で待たせる（readGate）。待ったあとに、置いたものが消えていたら失敗する。
    readGate: null,
    read: async (name) => {
      stash.reads.push(name);
      const before = files.get(name)?.slice();
      if (stash.readGate) {
        await stash.readGate;
        if (!files.has(name)) {
          if (stash.readStale) return before;
          throw new Error(`${name} not found`);
        }
      }
      if (!files.has(name)) throw new Error(`${name} not found`);
      return files.get(name).slice();
    },
    remove: async (name) => {
      stash.removed.push(name);
      files.delete(name);
    },
    writer: async (name) => {
      if (stash.failOpen) throw new Error('NoModificationAllowedError');
      const chunks = [];
      return {
        write: async (chunk) => {
          if (stash.failWrite) throw new Error('quota');
          chunks.push(chunk);
        },
        close: async () => {
          if (stash.failWrite) throw new Error('not open');
          const blob = new Blob(chunks);
          files.set(name, new Uint8Array(await blob.arrayBuffer()));
          return new File(chunks, name);
        },
      };
    },
  };
  mocks.openStash.mockResolvedValue(stash);
  // 保存領域はツールを開いたときに用意するので、開き直す。
  vi.resetModules();
  installPage();
  await import('../src/pdf-book-merger/main.js');
  await mocks.prepare();
  return stash;
}

/** 結合に渡されたファイルの中身を読み、並べる順の頁の仕様にする。 */
async function sourcePages(sources, order) {
  // 本物と同じく、ファイルごとに 1 度だけ読む。
  const specs = new Map();
  const pages = [];
  for (const entry of order) {
    if (!specs.has(entry.fileKey)) specs.set(entry.fileKey, specOf(await sources.get(entry.fileKey).load()));
    pages.push(specs.get(entry.fileKey).pages[entry.pageIndex]);
  }
  return pages;
}

function file(name, bytes) {
  return new File([bytes], name, { type: 'application/pdf' });
}

function fileItem(name) {
  return [...document.querySelectorAll('#fileList .bm-file')].find(
    (item) => item.querySelector('.name').textContent === name
  );
}

/** ファイルの「進み方」のセレクトボックス（配置の次）。 */
/** 番号の無いファイル・表紙と裏表紙のファイルの「進み方」。 */
function stepSelect(name) {
  return fileItem(name).querySelector('.bm-file-controls select.bm-cover-step');
}

/** 名前で表紙と見たファイルの「頁番号を読んで並べる」を押す。 */
function readNumbers(name) {
  [...fileItem(name).querySelectorAll('.bm-file-controls button')].find((b) => b.textContent === '頁番号を読んで並べる').click();
}

/** ファイルの行のメニューのボタン。 */
function menuButton(name, text) {
  return [...fileItem(name).querySelectorAll('.bm-menu button')].find((button) => button.textContent === text);
}

function change(element, value) {
  element.value = value;
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

/** 頁の番号の欄に番号を打って Enter で確定する。 */
function renumber(input, value) {
  input.value = value;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
}

/** 一覧の札の見出し（抜けの札は「-n」）。 */
function gridLabels() {
  return [...document.querySelectorAll('#pageGrid > li')].map((card) =>
    card.classList.contains('missing')
      ? `-${card.querySelector('.bm-missing-label').textContent}`
      : card.querySelector('.bm-page-label strong').textContent
  );
}

const ODD = [page('o1', 1), page('o3', 3), page('o5', 5, { ocr: true }), page('o7', 7)];
const EVEN = [page('e8', 8), page('e6', 6), page('e4', 4), page('e2', 2)];
const COVER = [page('c1', null), page('c2', null)];

// --- 準備 ----------------------------------------------------------------------

let created;

beforeAll(async () => {
  // jsdom に無いもの。
  HTMLDialogElement.prototype.showModal ??= function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function close() {
    if (!this.open) return;
    this.open = false;
    // ブラウザと同じく、close は後から届く。
    setTimeout(() => this.dispatchEvent(new Event('close')), 0);
  };
});

beforeEach(async () => {
  vi.resetModules();
  // 前のテストの記録（ページが落ちたときのために残すもの）を持ち越さない。
  localStorage.clear();
  Object.values(mocks).forEach((mock) => typeof mock === 'function' && mock.mockReset?.());
  mocks.prepareOcr.mockResolvedValue({});
  mocks.releaseOcr.mockResolvedValue(undefined);
  // 保存領域は、はじめは使えない（メモリに持つ）。使うテストは fakeStash に替える。
  mocks.openStash.mockResolvedValue(null);
  mocks.openOptions.length = 0;
  mocks.cleanups = 0;
  mocks.releasePdfWorker.mockReset();
  mocks.releasePdfWorker.mockReturnValue(true);
  mocks.readStrip.mockImplementation(async (strip) =>
    strip.zone === 'bottom' && strip.page.ocr ? [{ text: String(strip.page.number), x0: 0.48, x1: 0.52, y: 0.95, h: 0.012 }] : []
  );
  mocks.renderPreview.mockResolvedValue('blob:preview');
  // 頁の仕様に jpeg: false と書いた頁のほかは、JPEG 1 枚の頁として見つかる。
  mocks.findScanImages.mockImplementation(async (bytes) => {
    const pages = specOf(bytes).pages;
    const fallback = pages.filter((p) => p.jpeg === false).length;
    return {
      scans: pages.map((p) => (p.jpeg === false ? null : { jpeg: p.id })),
      softMasks: pages.map((p) => p.softMasks ?? 0),
      reasons: new Map(fallback ? [['画像の上に図形を描いている', fallback]] : []),
      example: fallback ? '2 頁目: 画像 1 枚（DCTDecode 100×140 DeviceGray 8bit）' : '',
    };
  });
  // 縮小画像の URL に、どちらで描いたか（JPEG を展開 / pdf.js）を残す。
  const strips = (doc, index) => [
    { zone: 'top', canvas: {}, top: 0, height: 0.14, page: doc.spec.pages[index] },
    { zone: 'bottom', canvas: {}, top: 0.86, height: 0.14, page: doc.spec.pages[index] },
  ];
  // OCR する頁は、同じ展開から余白の帯も描く（margins）。
  // 頁の仕様の image に別の頁の id を書くと、その頁と同じ画像になる（同じ頁を 2 度スキャンした）。
  mocks.renderPageImage.mockImplementation(async (doc, index, scan, { margins = false } = {}) => ({
    image: mocks.image(doc.spec.pages[index].image ?? doc.spec.pages[index].id),
    thumbUrl: `blob:${scan ? 'scan' : 'pdfjs'}-${doc.spec.pages[index].id}`,
    strips: margins ? strips(doc, index) : [],
  }));
  mocks.renderMargins.mockImplementation(async (doc, index) => strips(doc, index));
  mocks.closePdf.mockResolvedValue(undefined);
  mocks.views = true;
  mocks.mergePdf.mockImplementation(async ({ sources, order, title, labels, onProgress }) => {
    const { pageLabelTexts } = await import('../src/pdf-book-merger/ordering.js');
    const pages = await sourcePages(sources, order);
    onProgress?.(order.length, order.length);
    return {
      bytes: pdf(pages, { title, labels: labels.length ? pageLabelTexts(labels, order.length) : null }),
      digests: pages.map((p) => `d-${p.id}`),
    };
  });

  // 少しずつ書き出す結合の偽物（2 つに分けて書く）。
  mocks.writeMergedPdf.mockImplementation(async ({ sources, order, title, labels, write, onProgress }) => {
    const { pageLabelTexts } = await import('../src/pdf-book-merger/ordering.js');
    const pages = await sourcePages(sources, order);
    onProgress?.(order.length, order.length);
    const bytes = pdf(pages, { title, labels: labels.length ? pageLabelTexts(labels, order.length) : null });
    await write(bytes.slice(0, 10));
    await write(bytes.slice(10));
    return { size: bytes.length, digests: pages.map((p) => `d-${p.id}`) };
  });

  created = [];
  URL.createObjectURL = vi.fn(() => {
    created.push(`blob:${created.length}`);
    return created.at(-1);
  });
  URL.revokeObjectURL = vi.fn();
  window.confirm = vi.fn(() => true);

  installPage();
  await import('../src/pdf-book-merger/main.js');
  await mocks.prepare();
});

afterEach(() => {
  document.body.innerHTML = '';
});

async function addBook() {
  drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN)), file('猫_表紙.pdf', pdf(COVER))]);
  await settled(3);
}

// --- 操作の流れ -----------------------------------------------------------------

describe('ファイルを足して並べる', () => {
  it('束を頁番号で 1 冊に並べ、画像から読んだ番号も使う', async () => {
    await addBook();

    // 名前に「表紙」とあるファイルは先頭へ。
    expect(gridLabels()).toEqual(['表紙', '表紙', '1 頁', '2 頁', '3 頁', '4 頁', '5 頁', '6 頁', '7 頁', '8 頁']);
    expect(fileItem('猫_奇数.pdf').querySelector('.hint').textContent).toBe('本文(頁番号: 1, 3, 5, 7)');
    expect(fileItem('猫_奇数.pdf').querySelector('.bm-file-details').textContent).toBe(
      '4 頁のうち番号を読めた頁 4（うち画像から 1）'
    );
    expect(fileItem('猫_偶数.pdf').querySelector('.hint').textContent).toBe('本文(頁番号: 8, 6, 4, 2)');
    expect($('checkSection').hidden).toBe(false);
    expect($('outputName').value).toBe('猫.pdf');
    expect($('problems').textContent).toContain('見つかりませんでした');
    // 画像から読むのは、文字情報に番号が無かった頁だけ（表紙は名前で分かるので読まない）。
    expect(mocks.readStrip).toHaveBeenCalledTimes(2);

    // 読めたとおりの番号を手で入れても、読み取りの内訳は変わらない。違う番号なら数えない。
    const details = () => fileItem('猫_奇数.pdf').querySelector('.bm-file-details').textContent;
    const number = (key) => document.querySelector(`#pageGrid [data-page-key="${key}"] .bm-page-number`);
    renumber(number('f1:2'), '5');
    expect(details()).toBe('4 頁のうち番号を読めた頁 4（うち画像から 1）');
    renumber(number('f1:2'), '');
    renumber(number('f1:3'), '9');
    expect(details()).toBe('4 頁のうち番号を読めた頁 3（うち画像から 1）');
  });

  it('一度に何十・何百ファイル足しても、一覧は 1 度だけ描き、行やカードは中身が変わったものだけ作り直す', async () => {
    // 1 つ足すたびに・1 つ調べ終えるたびに一覧をまるごと描き直すと、作っては捨てる
    // 要素がファイルの数の 2 乗になり（400 ファイルで約 400 万個）、iPhone では
    // 足している途中・調べている途中でページごと落ちた。
    const list = $('fileList');
    const created = { files: 0, cards: 0 };
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const kind = record.target === list ? 'files' : 'cards';
        // 作り直した行も、動かしただけの行も数える（どちらも描き直しの手間になる）。
        created[kind] += record.addedNodes.length;
      }
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const count = 40;
    const names = Array.from({ length: count }, (_, i) => `${String(i + 1).padStart(4, '0')}.pdf`);
    drop(names.map((name, i) => file(name, pdf([page(`p${i}`, i + 1)]))));

    // 足した直後（読み込みが始まる前）。一覧は 1 度だけ描き、記録も 1 度だけ残す。
    expect(list.children).toHaveLength(count);
    const kept = setItem.mock.calls.filter(([key]) => key.startsWith('pdf-book-merger:log'));
    expect(kept).toHaveLength(1);
    expect(JSON.parse(kept[0][1]).lines.at(-1)).toContain(`「${names.at(-1)}」を追加しました（この端末）`);
    setItem.mockRestore();

    observer.observe(list, { childList: true });
    observer.observe($('pageGrid'), { childList: true });
    await vi.waitFor(() => expect(list.querySelectorAll('.bm-file.ready')).toHaveLength(count), { timeout: 20000 });
    await flush();
    observer.disconnect();
    // ファイルの行は、ファイルごとに読み込み中・読み込み済み・調べ終えたときの 3 回
    // （まるごと描き直すと、調べ終えるたびに全部の行で、約 40 × 40 回）。
    // 頁のカードは、頁ごとに 1 回（まるごとなら、約 40 × 40 / 2 回）。
    expect(created).toEqual({ files: count * 3, cards: count });
  }, 30000);

  it('ファイルは名前と設定の要約の 2 行に畳んでおき、開け閉めは描き直しても保つ', async () => {
    await addBook();
    const meta = (name) => fileItem(name).querySelector('.bm-file-head .hint').textContent;

    expect(fileItem('猫_奇数.pdf').hasAttribute('collapsed')).toBe(true);
    expect(meta('猫_奇数.pdf')).toBe('本文(頁番号: 1, 3, 5, 7)');
    expect(meta('猫_表紙.pdf')).toBe('番号なし→先頭(2 頁)');

    fileItem('猫_表紙.pdf').toggle();
    change(fileItem('猫_表紙.pdf').querySelector('select'), 'split');
    change(stepSelect('猫_表紙.pdf'), '-1');

    // 一覧は描き直されるが、開いたものは開いたまま、閉じたものは閉じたまま。
    expect(fileItem('猫_表紙.pdf').hasAttribute('collapsed')).toBe(false);
    expect(fileItem('猫_奇数.pdf').hasAttribute('collapsed')).toBe(true);
    expect(meta('猫_表紙.pdf')).toBe('前半を先頭・後半を末尾(2 頁, 最後の頁から)');
    // 表紙と裏表紙のファイルには、番号の欄を出さない。
    expect(fileItem('猫_表紙.pdf').querySelector('.bm-file-controls input[type="text"]')).toBeNull();
    change(fileItem('猫_奇数.pdf').querySelector('.bm-file-controls input[type="text"]'), '-11');
    expect(meta('猫_奇数.pdf')).toBe('本文(頁番号: -11, -9, -7, -5, 手入力)');
  });

  it('配置を変えると並びが変わる（表紙と裏表紙を 1 回で取ったファイル）', async () => {
    await addBook();

    change(fileItem('猫_表紙.pdf').querySelector('select'), 'split');

    const labels = gridLabels();
    expect(labels[0]).toBe('表紙');
    expect(labels.at(-1)).toBe('裏表紙');
    expect(labels).toHaveLength(10);
  });

  it('進み方を逆順にした表紙は、最後の頁から置く（給紙の都合で最後の頁から並んだ表紙）', async () => {
    await addBook();
    change(fileItem('猫_表紙.pdf').querySelector('select'), 'split');
    const firstAndLast = () => {
      const cards = [...document.querySelectorAll('#pageGrid > li')];
      return [cards[0].dataset.pageKey, cards.at(-1).dataset.pageKey];
    };
    expect(firstAndLast()).toEqual(['f3:0', 'f3:1']);

    change(stepSelect('猫_表紙.pdf'), '-1');

    expect(firstAndLast()).toEqual(['f3:1', 'f3:0']);
    expect(stepSelect('猫_表紙.pdf').value).toBe('-1');
    // 逆順のチェックは無く、「進み方」の欄で選ぶ。
    expect(fileItem('猫_表紙.pdf').querySelector('input[type="checkbox"]')).toBeNull();
    expect(fileItem('猫_奇数.pdf').querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('束を外すと、抜けた頁をあるべき位置に札で出し、指摘する', async () => {
    await addBook();

    fileItem('猫_偶数.pdf').querySelector('button[aria-label="このファイルを削除"]').click();

    expect(gridLabels()).toEqual(['表紙', '表紙', '1 頁', '-2 頁', '3 頁', '-4 頁', '5 頁', '-6 頁', '7 頁']);
    expect($('problems').textContent).toContain('2・4・6 頁が見つかりません');
    expect(mocks.closePdf).toHaveBeenCalled();
  });

  it('長く抜けているところは 1 枚の札にまとめ、ファイルを外しても残る頁のカードは作り直さない', async () => {
    drop([
      file('前.pdf', pdf([page('a1', 1), page('a2', 2), page('a3', 3)])),
      file('後.pdf', pdf([page('b20', 20), page('b21', 21), page('b22', 22)])),
    ]);
    await settled(2);
    expect(gridLabels()).toEqual(['1 頁', '2 頁', '3 頁', '-4〜19 頁', '20 頁', '21 頁', '22 頁']);
    const kept = [...document.querySelectorAll('#pageGrid > li')].slice(0, 3);

    fileItem('後.pdf').querySelector('button[aria-label="このファイルを削除"]').click();

    expect(gridLabels()).toEqual(['1 頁', '2 頁', '3 頁']);
    expect([...document.querySelectorAll('#pageGrid > li')]).toEqual(kept);
  });

  it('番号の無いファイルは一覧の位置で先頭・末尾に置き、メニューで並べ替えられる', async () => {
    await addBook();
    const keys = () => [...document.querySelectorAll('#pageGrid > li')].map((card) => card.dataset.pageKey);
    const names = () => [...document.querySelectorAll('#fileList .bm-file .name')].map((n) => n.textContent);
    const meta = (name) => fileItem(name).querySelector('.bm-file-head .hint').textContent;
    // 名前で表紙と分かるファイルは、一覧の上へ寄せる（名前の順では本文より下になる）。
    expect(names()).toEqual(['猫_表紙.pdf', '猫_奇数.pdf', '猫_偶数.pdf']);
    expect($('fileSortManual')).toBeNull();
    expect(menuButton('猫_表紙.pdf', '最前へ').disabled).toBe(true);
    expect(menuButton('猫_表紙.pdf', '前へ').disabled).toBe(true);
    expect(menuButton('猫_偶数.pdf', '後ろへ').disabled).toBe(true);
    expect(menuButton('猫_偶数.pdf', '最後へ').disabled).toBe(true);

    // 最後へ動かすと、末尾に置く。並び順は「手動」になる。
    fileItem('猫_表紙.pdf').querySelector('.bm-file-menu').open = true;
    menuButton('猫_表紙.pdf', '最後へ').click();
    expect(names()).toEqual(['猫_奇数.pdf', '猫_偶数.pdf', '猫_表紙.pdf']);
    expect(keys().slice(-2)).toEqual(['f3:0', 'f3:1']);
    expect(meta('猫_表紙.pdf')).toBe('番号なし→末尾(2 頁)');
    expect($('fileSort').value).toBe('manual');
    expect($('fileSortManual').textContent).toBe('手動で並べた順');
    // メニューは閉じ、動かした行のメニューにフォーカスを戻す。
    expect(fileItem('猫_表紙.pdf').querySelector('.bm-file-menu').open).toBe(false);
    expect(document.activeElement).toBe(fileItem('猫_表紙.pdf').querySelector('.bm-file-menu summary'));

    // 本文のファイルの間に置くと、置き場所を決められない（本文の最後に並べて指摘する）。
    menuButton('猫_表紙.pdf', '前へ').click();
    expect(names()).toEqual(['猫_奇数.pdf', '猫_表紙.pdf', '猫_偶数.pdf']);
    expect(meta('猫_表紙.pdf')).toBe('番号なし→置き場所不明(2 頁)');
    expect(gridLabels().slice(-2)).toEqual(['番号不明', '番号不明']);
    expect($('problems').textContent).toContain('置き場所を決められない頁が 2 頁あります');

    menuButton('猫_表紙.pdf', '最前へ').click();
    expect(keys().slice(0, 2)).toEqual(['f3:0', 'f3:1']);

    // メニューは、外を押すか Esc で閉じる（中を押しても閉じない）。
    const menuOf = (name) => fileItem(name).querySelector('.bm-file-menu');
    menuOf('猫_奇数.pdf').open = true;
    menuOf('猫_偶数.pdf').open = true;
    menuOf('猫_奇数.pdf').querySelector('.bm-menu').dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect([menuOf('猫_奇数.pdf').open, menuOf('猫_偶数.pdf').open]).toEqual([true, false]);
    // メニューの中（ボタンの間の余白）を押しても、ファイルの設定の欄は開け閉めしない。
    menuOf('猫_奇数.pdf').querySelector('.bm-menu').click();
    expect(fileItem('猫_奇数.pdf').hasAttribute('collapsed')).toBe(true);
    // キーは、フォーカスのある要素から届く。
    const press = (key) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    press('Enter');
    expect(menuOf('猫_奇数.pdf').open).toBe(true);
    // Esc で閉じたら、メニューの中にいたフォーカスはつまみ（…）へ戻る。
    menuButton('猫_奇数.pdf', '前へ').focus();
    press('Escape');
    expect(menuOf('猫_奇数.pdf').open).toBe(false);
    expect(document.activeElement).toBe(menuOf('猫_奇数.pdf').querySelector('summary'));
    // ページの外（document そのもの）を押しても閉じる。閉じた直後に行を描き直しても開き直さない。
    menuOf('猫_偶数.pdf').open = true;
    await flush(); // toggle が届く
    document.dispatchEvent(new Event('pointerdown'));
    expect(menuOf('猫_偶数.pdf').open).toBe(false);
    menuButton('猫_奇数.pdf', '後ろへ').click(); // 偶数の行を描き直す
    expect(menuOf('猫_偶数.pdf').open).toBe(false);
    menuButton('猫_奇数.pdf', '前へ').click();
    menuOf('猫_偶数.pdf').open = true;
    $('outputName').focus();
    press('Escape');
    expect(menuOf('猫_偶数.pdf').open).toBe(false);
    expect(document.activeElement).toBe($('outputName'));

    menuButton('猫_奇数.pdf', '後ろへ').click();
    expect(names()).toEqual(['猫_表紙.pdf', '猫_偶数.pdf', '猫_奇数.pdf']);

    // 手動のあいだに足したファイルは末尾に入る。名前で表紙と分かるものだけは先頭へ。
    const appendix = Array.from({ length: 5 }, (_, i) => page(`x${i}`, null)); // 数頁より多いので、表紙と裏表紙とは見ない
    drop([file('猫_カバー.pdf', pdf([page('k1', null), page('k2', null)])), file('猫_付録.pdf', pdf(appendix))]);
    await settled(5);
    expect(names()).toEqual(['猫_カバー.pdf', '猫_表紙.pdf', '猫_偶数.pdf', '猫_奇数.pdf', '猫_付録.pdf']);
    expect(meta('猫_カバー.pdf')).toBe('番号なし→先頭(2 頁)');
    expect(meta('猫_付録.pdf')).toBe('番号なし→末尾(5 頁)');
    // 一覧の位置で置いた頁にも、頁ごとの番号の欄を出す（何頁か直せば、残りを推定し直す）。
    expect(document.querySelector('#pageGrid [data-page-key="f5:0"] .bm-page-number')).not.toBeNull();
    // 名前で裏表紙と分かるファイルが末尾にあれば、足したファイルはその前に入る。
    drop([file('猫_裏表紙.pdf', pdf([page('u1', null)]))]);
    await settled(6);
    drop([file('猫_奥付.pdf', pdf(appendix))]);
    await settled(7);
    expect(names().slice(-3)).toEqual(['猫_付録.pdf', '猫_奥付.pdf', '猫_裏表紙.pdf']);
    // 足した裏表紙は、もとの裏表紙の後ろ（いちばん下）へ。
    drop([file('猫_帯_裏表紙.pdf', pdf([page('b1', null)]))]);
    await settled(8);
    expect(names().slice(-2)).toEqual(['猫_裏表紙.pdf', '猫_帯_裏表紙.pdf']);
    fileItem('猫_帯_裏表紙.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
    fileItem('猫_奥付.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
    fileItem('猫_裏表紙.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
    expect($('problems').textContent).toContain('頁番号を 1 つも読めなかったファイルの 5 頁を、一覧の位置で先頭・末尾に置きました');
    fileItem('猫_付録.pdf').querySelector('button[aria-label="このファイルを削除"]').click();

    // 並び順を選び直すと、並べ直して「手動」を外す（もう一度動かしても 1 つだけ）。
    menuButton('猫_カバー.pdf', '後ろへ').click();
    expect(document.querySelectorAll('#fileSort option[value="manual"]')).toHaveLength(1);
    change($('fileSort'), 'name');
    expect($('fileSortManual')).toBeNull();
    expect(names()).toEqual(['猫_カバー.pdf', '猫_表紙.pdf', '猫_奇数.pdf', '猫_偶数.pdf']);

    // 本文が無ければ、一覧の順につなぐ。
    fileItem('猫_奇数.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
    fileItem('猫_偶数.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
    expect(meta('猫_表紙.pdf')).toBe('一覧の順につなぐ(2 頁)');
    expect(keys()).toEqual(['f4:0', 'f4:1', 'f3:0', 'f3:1']);
    expect($('problems').textContent).toContain('見つかりませんでした');
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('「猫_表紙.pdf」を一覧の 3 番目へ動かしました');
    await flush(); // 開いた記録の toggle（あとから届く）を、片付けの前に受ける
  });

  it('名前で表紙と見たファイルは頁番号を見ず、ボタンで番号を読んで並べ直せる', async () => {
    drop([file('猫_表紙.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    const meta = () => fileItem('猫_表紙.pdf').querySelector('.bm-file-head .hint').textContent;
    // 中身は奇数頁の束でも、名前で表紙と見て一覧の位置（先頭）に置く。
    expect(meta()).toBe('番号なし→先頭(4 頁)');
    // 頁番号らしい番号があるので、本文の束かもしれないと知らせる。
    expect($('problems').textContent).toContain('本文の束かもしれません');
    fileItem('猫_表紙.pdf').toggle();
    expect(fileItem('猫_表紙.pdf').querySelector('.bm-file-controls').textContent).toContain('頁番号を見ません');

    readNumbers('猫_表紙.pdf');
    await vi.waitFor(() => expect(meta()).toBe('本文(頁番号: 1, 3, 5, 7)'));
    expect(fileItem('猫_表紙.pdf').querySelector('.bm-file-controls').textContent).not.toContain('頁番号を見ません');
    expect($('problems').textContent).not.toContain('本文の束かもしれません');
    // 名前で読まなかった余白も読む。
    await vi.waitFor(() => expect(mocks.readStrip).toHaveBeenCalled());
    await vi.waitFor(() => expect(fileItem('猫_表紙.pdf').textContent).not.toContain('余白を読み取り中'));
  });

  it('ファイルのメニューは、開いている間に行を描き直しても開いたまま', async () => {
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await settled(1);
    const menu = () => fileItem('猫_奇数.pdf').querySelector('.bm-file-menu');
    menu().open = true;
    await flush(); // toggle が届く
    const before = menu();

    // ファイルを足すと、最後の行でなくなるので行を作り直す。
    drop([file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    expect(menu()).not.toBe(before);
    expect(menu().open).toBe(true);
  });

  it('ファイルの並び順を、追加順・名前順・更新日時順（それぞれ昇順・降順）で切り替えられる', async () => {
    const at = (name, bytes, lastModified) =>
      new File([bytes], name, { type: 'application/pdf', lastModified });
    expect($('fileSortField').hidden).toBe(true);
    drop([at('猫_奇数.pdf', pdf(ODD), 3000), at('猫_表紙.pdf', pdf(COVER), 1000)]);
    await settled(2);
    drop([at('猫_偶数.pdf', pdf(EVEN), 2000)]);
    await settled(3);
    const names = () => [...document.querySelectorAll('#fileList .bm-file .name')].map((n) => n.textContent);
    const keys = () => [...document.querySelectorAll('#pageGrid > li')].map((card) => card.dataset.pageKey);
    const sortBy = (value) => change($('fileSort'), value);

    // 既定は追加した順（一度に選んだファイルは名前の順）。どの並び順でも、名前で
    // 表紙と分かるものは上、裏表紙と分かるものは下に寄せる。
    expect($('fileSortField').hidden).toBe(false);
    expect(names()).toEqual(['猫_表紙.pdf', '猫_奇数.pdf', '猫_偶数.pdf']);

    sortBy('time');
    expect(names()).toEqual(['猫_表紙.pdf', '猫_偶数.pdf', '猫_奇数.pdf']);
    // 番号の無いファイルは、一覧で本文より上なので先頭に置く。
    expect(keys().slice(0, 2)).toEqual(['f2:0', 'f2:1']);

    sortBy('name');
    expect(names()).toEqual(['猫_表紙.pdf', '猫_奇数.pdf', '猫_偶数.pdf']);

    // あとから足したファイルも、選んでいる並び順の位置に入る。
    drop([at('猫_あとがき.pdf', pdf(COVER), 500), at('猫_裏表紙.pdf', pdf(COVER), 400)]);
    await settled(5);
    expect(names()).toEqual(['猫_表紙.pdf', '猫_あとがき.pdf', '猫_奇数.pdf', '猫_偶数.pdf', '猫_裏表紙.pdf']);
    expect(keys().slice(-2)).toEqual(['f5:0', 'f5:1']);
    fileItem('猫_裏表紙.pdf').querySelector('button[aria-label="このファイルを削除"]').click();

    sortBy('added');
    expect(names()).toEqual(['猫_表紙.pdf', '猫_奇数.pdf', '猫_偶数.pdf', '猫_あとがき.pdf']);

    // Drive のファイルは modifiedTime で並べ、更新日時の分からないファイルは後ろへ。
    mocks.pickFiles.mockResolvedValue([
      { id: 'd-old', name: '猫_帯.pdf', modifiedTime: '1970-01-01T00:00:00.100Z' },
      { id: 'd-none', name: '猫_栞.pdf' },
    ]);
    mocks.downloadDriveFile.mockImplementation(async () => pdf(COVER));
    $('driveBtn').click();
    await settled(6);
    sortBy('time');
    expect(names()).toEqual(['猫_表紙.pdf', '猫_帯.pdf', '猫_あとがき.pdf', '猫_偶数.pdf', '猫_奇数.pdf', '猫_栞.pdf']);

    // 降順（新しい順）。更新日時の分からないファイルは、新しい順でも後ろのまま。
    sortBy('time-desc');
    expect(names()).toEqual(['猫_表紙.pdf', '猫_奇数.pdf', '猫_偶数.pdf', '猫_あとがき.pdf', '猫_帯.pdf', '猫_栞.pdf']);
    sortBy('name-desc');
    expect(names()).toEqual(['猫_表紙.pdf', '猫_栞.pdf', '猫_帯.pdf', '猫_偶数.pdf', '猫_奇数.pdf', '猫_あとがき.pdf']);
    sortBy('added-desc');
    expect(names()).toEqual(['猫_表紙.pdf', '猫_栞.pdf', '猫_帯.pdf', '猫_あとがき.pdf', '猫_偶数.pdf', '猫_奇数.pdf']);
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('ファイルを「追加順（新しい順）」に並べました');
  });

  it('配置を一括で変え、自動に戻せる', async () => {
    expect($('bulkRoleField').hidden).toBe(true);
    await addBook();
    const keys = () => [...document.querySelectorAll('#pageGrid > li')].map((card) => card.dataset.pageKey);
    const roles = () => ['猫_奇数.pdf', '猫_偶数.pdf', '猫_表紙.pdf'].map((name) => fileItem(name).querySelector('select').value);
    expect($('bulkRoleField').hidden).toBe(false);
    // 「まとめて変える…」を選び直しても、何も変えない。
    change($('bulkRole'), '');
    expect(roles()).toEqual(['body', 'body', 'body']);

    change(stepSelect('猫_表紙.pdf'), '-1');
    change($('bulkRole'), 'split');
    expect(roles()).toEqual(['split', 'split', 'split']);
    // 選んだら「まとめて変える…」に戻る（同じ配置をもう一度選べるように）。
    expect($('bulkRole').value).toBe('');
    // 表紙の進み方は残す（最後の頁から）。本文が無いので、表紙と裏表紙のファイルも一覧の順につなぐ。
    expect(keys().slice(0, 3)).toEqual(['f3:1', 'f3:0', 'f1:0']);

    // 本文を選び直すと、名前で表紙と見て読まなかった頁も読む（もとから本文なら読み直さない）。
    change($('bulkRole'), 'body');
    await vi.waitFor(() => expect(mocks.readStrip).toHaveBeenCalledTimes(6)); // 表紙 2 頁の上下
    await vi.waitFor(() => expect(fileItem('猫_表紙.pdf').textContent).not.toContain('余白を読み取り中'));
    change($('bulkRole'), 'body');
    await flush();
    expect(mocks.readStrip).toHaveBeenCalledTimes(6);

    // 自動に戻すと、読み込んだときの推測に戻り、手で変えた進み方も消える。
    change($('bulkRole'), 'auto');
    expect(roles()).toEqual(['body', 'body', 'body']);
    expect(gridLabels()).toEqual(['表紙', '表紙', '1 頁', '2 頁', '3 頁', '4 頁', '5 頁', '6 頁', '7 頁', '8 頁']);
    expect(keys().slice(0, 2)).toEqual(['f3:0', 'f3:1']);
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('3 ファイルの配置を「自動」にしました');
  });

  it('前付けのローマ数字の番号を、頁ごとに入れられる（本文より前に並べる）', async () => {
    await addBook();
    const input = (key) => document.querySelector(`#pageGrid [data-page-key="${key}"] .bm-page-number`);
    renumber(input('f1:0'), 'ii');
    expect(gridLabels().slice(0, 5)).toEqual(['表紙', '表紙', 'ii 頁', '2 頁', '3 頁']);
    // 欄には入れたとおりのローマ数字を出す。
    expect(input('f1:0').value).toBe('ii');
    expect(input('f1:1').placeholder).toBe('3');
  });

  it('ローマ数字の並びで i より前に推定した頁の欄には、見本の番号を出さない', async () => {
    drop([file('猫_前付.pdf', pdf([page('t', null), page('r1', 'i'), page('r2', 'ii'), page('r3', 'iii')]))]);
    await settled(1);
    expect(gridLabels()).toEqual(['前付(0) 頁', 'i 頁', 'ii 頁', 'iii 頁']);
    const input = (key) => document.querySelector(`#pageGrid [data-page-key="${key}"] .bm-page-number`);
    expect(input('f1:0').placeholder).toBe('番号');
    expect(input('f1:2').placeholder).toBe('ii');
  });

  it('頁ごと・ファイルごとに番号を直せる', async () => {
    await addBook();

    // 1 頁を 4.5 に動かす（4 頁と 5 頁の間へ）。
    const first = document.querySelector('#pageGrid [data-page-key="f1:0"] .bm-page-number');
    renumber(first, '4.5');
    expect(gridLabels().slice(2, 8)).toEqual(['2 頁', '3 頁', '4 頁', '4と5の間 頁', '5 頁', '6 頁']);
    // 1 頁が動いたので、最初の頁が偶数（2 頁）になった。
    expect($('problems').textContent).toContain('最初の頁が偶数（2 頁）です。');

    // 欄は見出しの中に隠れていて、「修正」を押すとその場で番号と入れ替わる。欄には手で入れた
    // 番号だけを入れ、いまの番号は見本に出す。
    expect(first.isConnected).toBe(false); // 番号を直した頁のカードは作り直している
    expect(document.querySelector('#pageGrid [data-page-key="f1:0"] .bm-page-number').value).toBe('4.5');
    const grid = (key, selector) => document.querySelector(`#pageGrid [data-page-key="${key}"] ${selector}`);
    const key = (target, init) => target.dispatchEvent(new KeyboardEvent('keydown', init));
    const third = grid('f1:1', '.bm-page-number');
    const name = grid('f1:1', '.bm-page-label strong');
    const edit = grid('f1:1', '.bm-page-edit');
    expect(edit.getAttribute('aria-label')).toBe('3 頁 の番号を直す');
    expect(third.placeholder).toBe('3');
    expect(third.hidden).toBe(true);
    // 押し始めではフォーカスを移さない。
    const press = new MouseEvent('mousedown', { cancelable: true });
    edit.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    edit.click();
    expect([name.hidden, edit.hidden, third.hidden]).toEqual([true, true, false]);
    expect(document.activeElement).toBe(third);

    // 数字でなければ断り、Enter では開いたまま（打ち直さずに直せる）。
    renumber(third, 'abc');
    expect($('message').textContent).toBe('番号は数字（枝番や部・編などの番号の付いた頁は 57-1・2-21、前付けのローマ数字は ii の形）で入れてください。');
    expect(third.hidden).toBe(false);
    expect(third.value).toBe('abc');
    // Esc は元に戻して閉じ、断りも消して、「修正」にフォーカスを戻す。
    key(third, { key: 'Escape' });
    expect(third.value).toBe('');
    expect($('message').textContent).toBe('');
    expect([name.hidden, edit.hidden, third.hidden]).toEqual([false, false, true]);
    expect(document.activeElement).toBe(edit);
    // 外を押したときは、正しくない番号なら元に戻して閉じる。
    edit.click();
    third.value = 'abc';
    third.blur();
    expect($('message').textContent).toBe('番号は数字（枝番や部・編などの番号の付いた頁は 57-1・2-21、前付けのローマ数字は ii の形）で入れてください。');
    expect([third.value, third.hidden]).toEqual(['', true]);
    // 別のアプリ・タブへ移っただけなら、開いたまま。
    edit.click();
    third.value = '9';
    third.dispatchEvent(new FocusEvent('blur')); // 欄はフォーカスを持ったまま
    expect([third.value, third.hidden]).toEqual(['9', false]);
    // 日本語入力の変換を確かめる Enter では閉じない。番号を変えずに閉じても描き直さない。
    third.focus();
    third.value = '';
    key(third, { key: 'a' });
    key(third, { key: 'Enter', isComposing: true });
    key(third, { key: 'Enter', keyCode: 229 });
    expect(third.hidden).toBe(false);
    key(third, { key: 'Enter' });
    expect(third.hidden).toBe(true);
    expect(third.isConnected).toBe(true);

    // 推定した番号をそのまま打つと、確かな番号になる（「手入力」）。Enter で確定すると、
    // 作り直したカードの「修正」にフォーカスが移る。
    edit.click();
    renumber(third, '3');
    expect(grid('f1:1', '.bm-status').textContent).toBe('手入力');
    expect(document.activeElement).toBe(grid('f1:1', '.bm-page-edit'));

    // 欄を開いたまま別の頁の「修正」を押すと、先に確定してから、その頁の欄を開く（確定で
    // 作り直したカードでも）。
    grid('f1:2', '.bm-page-edit').click();
    grid('f1:2', '.bm-page-number').value = '5';
    grid('f1:3', '.bm-page-edit').click();
    expect(grid('f1:2', '.bm-status').textContent).toBe('手入力');
    expect(grid('f1:3', '.bm-page-number').hidden).toBe(false);
    expect(document.activeElement).toBe(grid('f1:3', '.bm-page-number'));
    // ほかの欄（保存名など）にいるときに「修正」を押しても、その欄は確定しない。
    $('outputName').focus();
    grid('f1:3', '.bm-page-edit').click();
    expect(document.activeElement).toBe(grid('f1:3', '.bm-page-number'));
    // 番号を変えずに閉じただけなら、番号と関わりの無い知らせは消さない。
    $('message').textContent = 'ほかの知らせ';
    key(grid('f1:3', '.bm-page-number'), { key: 'Escape' });
    expect($('message').textContent).toBe('ほかの知らせ');
    // 描き直しで外されたカードの欄は、blur が届いても確定しない。
    grid('f1:3', '.bm-page-edit').click();
    const removed = grid('f1:3', '.bm-page-number');
    removed.value = '99';
    removed.closest('li').remove();
    removed.dispatchEvent(new FocusEvent('blur'));
    expect(removed.hidden).toBe(false);
    renumber(grid('f1:1', '.bm-page-number'), '');
    expect(grid('f1:3', '.bm-status').textContent).not.toBe('手入力');
    renumber(grid('f1:2', '.bm-page-number'), '');

    // ファイルの先頭の番号を手で決める（奇数頁の束を 11 から）。
    const startField = fileItem('猫_奇数.pdf').querySelector('.bm-file-controls input[type="text"]');
    change(startField, '11');
    expect(gridLabels()).toContain('17 頁');
    change(fileItem('猫_奇数.pdf').querySelector('.bm-file-controls input[type="text"]'), '1.5');
    expect($('message').textContent).toBe('先頭の頁の番号は整数（部・編などの番号を前に付けるなら 2-1 の形）で入れてください。');
    // ローマ数字（前付け）は、頁ごとにだけ入れられる。
    $('message').textContent = '';
    change(fileItem('猫_奇数.pdf').querySelector('.bm-file-controls input[type="text"]'), 'ii');
    expect($('message').textContent).toBe('先頭の頁の番号は整数（部・編などの番号を前に付けるなら 2-1 の形）で入れてください。');
    // 番号が整数でないまま進み方を選んでも、欄は使っている進み方（11 からの 2 つずつ）に戻す。
    const invalidStep = fileItem('猫_奇数.pdf').querySelectorAll('.bm-file-controls select')[1];
    change(invalidStep, '-2');
    expect(invalidStep.value).toBe('2');
    expect(gridLabels()).toContain('17 頁');
    change(fileItem('猫_奇数.pdf').querySelector('.bm-file-controls input[type="text"]'), '');
    expect(gridLabels()).toContain('7 頁');

    // 先頭の番号が空のまま進み方を選んでも、並びは自動のままなので、欄も「自動」に戻す
    // （行は描き直されないので、何度選んでも戻ること）。
    const before = gridLabels();
    for (const value of ['-2', '1']) {
      const stepField = fileItem('猫_奇数.pdf').querySelectorAll('.bm-file-controls select')[1];
      change(stepField, value);
      expect(stepField.value).toBe('');
      expect($('message').textContent).toBe('進み方を変えるときは、先頭の頁の番号も入れてください。');
      expect(gridLabels()).toEqual(before);
    }
    // 手で決めていないときに整数でない番号を入れても、欄は「自動」に戻す。
    change(fileItem('猫_奇数.pdf').querySelector('.bm-file-controls input[type="text"]'), 'abc');
    const autoStep = fileItem('猫_奇数.pdf').querySelectorAll('.bm-file-controls select')[1];
    change(autoStep, '1');
    expect(autoStep.value).toBe('');
    expect($('message').textContent).toBe('先頭の頁の番号は整数（部・編などの番号を前に付けるなら 2-1 の形）で入れてください。');
    expect(gridLabels()).toEqual(before);
    // 番号を入れれば、選んだ進み方で並ぶ。
    change(fileItem('猫_奇数.pdf').querySelector('.bm-file-controls input[type="text"]'), '11');
    const stepField = fileItem('猫_奇数.pdf').querySelectorAll('.bm-file-controls select')[1];
    change(stepField, '2');
    expect(stepField.value).toBe('2');
    expect($('message').textContent).toBe('');
    expect(gridLabels()).toContain('17 頁');
  });

  it('枝番の付いた頁（加除式の差し替え）を並べ、番号を枝番で直せる', async () => {
    drop([
      file(
        '法令_奇数.pdf',
        pdf([page('o53', 53), page('o55', 55), page('o571', '57-1'), page('o573', '57-3'), page('o59', 59), page('o61', 61)])
      ),
      file(
        '法令_偶数.pdf',
        pdf([page('e62', 62), page('e60', 60), page('e574', '57-4'), page('e572', '57-2'), page('e56', 56), page('e54', 54)])
      ),
    ]);
    await settled(2);

    const labels = ['53 頁', '54 頁', '55 頁', '56 頁', '57-1 頁', '57-2 頁', '57-3 頁', '57-4 頁', '59 頁', '60 頁', '61 頁', '62 頁'];
    expect(gridLabels()).toEqual(labels);
    expect(fileItem('法令_奇数.pdf').querySelector('.hint').textContent).toBe('本文(頁番号: 53, 55, 57-1, 57-3, 59, 61)');
    // 前後に枝番の無い頁があるので、枝番と読む。
    expect($('problems').textContent).not.toContain('部・編などの番号、');
    expect($('problems').textContent).toContain('57〜58 頁は無く、枝番の付いた頁（57-1〜57-4）があります。');
    expect($('problems').textContent).not.toContain('見つかりません');

    // 57-3 頁を 57-5 頁に直すと、57-3 頁の抜けの札が出る。
    const card = (label) =>
      [...document.querySelectorAll('#pageGrid .bm-page')].find(
        (li) => li.querySelector('.bm-page-label strong')?.textContent === label
      );
    renumber(card('57-3 頁').querySelector('.bm-page-number'), '57-5');
    expect(gridLabels()).toEqual([...labels.slice(0, 6), '-57-3 頁', '57-4 頁', '57-5 頁', ...labels.slice(8)]);
    expect(card('57-5 頁').querySelector('.bm-page-number').value).toBe('57-5');
    expect($('problems').textContent).toContain('57-3 頁が見つかりません（枝番の付いた頁）');

    // 57-5 頁を 57-1234 頁（読み違いなど）に直しても、続く抜けは 1 枚の札にまとまる。
    renumber(card('57-5 頁').querySelector('.bm-page-number'), '57-1234');
    expect(gridLabels()).toEqual([...labels.slice(0, 6), '-57-3 頁', '57-4 頁', '-57-5〜57-1233 頁', '57-1234 頁', ...labels.slice(8)]);
    expect($('problems').textContent).toContain('57-3・57-5〜57-1233 頁が見つかりません（枝番の付いた頁）');
  });

  it('部・編などの番号を頁番号の前に置いた本（2-21）は、前後のつながりから部の番号と読む', async () => {
    drop([
      file('部_奇数.pdf', pdf([page('o11', '1-1'), page('o13', '1-3'), page('o21', '2-1'), page('o23', '2-3'), page('o25', '2-5')])),
      file('部_偶数.pdf', pdf([page('e26', '2-6'), page('e24', '2-4'), page('e22', '2-2'), page('e14', '1-4'), page('e12', '1-2')])),
    ]);
    await settled(2);

    const labels = ['1-1 頁', '1-2 頁', '1-3 頁', '1-4 頁', '2-1 頁', '2-2 頁', '2-3 頁', '2-4 頁', '2-5 頁', '2-6 頁'];
    expect(gridLabels()).toEqual(labels);
    // 読み方を選ぶ欄は無い（場所ごとに前後の頁から選ぶ）。
    expect($('depthMode')).toBeNull();
    expect(fileItem('部_奇数.pdf').querySelector('.hint').textContent).toBe('本文(頁番号: 1-1, 1-3, 2-1, 2-3, 2-5)');
    expect($('problems').textContent).toContain('「1-」を部・編などの番号、1 を頁番号と読み');
    expect($('problems').textContent).toContain('読み方は場所ごとに前後の頁から選んでいます');
    expect($('problems').textContent).not.toContain('見つかりません');
    expect($('problems').textContent).not.toContain('部に分けて並べました');

    // 先頭の頁の番号は、部の番号を付けて入れられる。
    const startField = () => fileItem('部_奇数.pdf').querySelector('.bm-file-controls input[type="text"]');
    expect(startField().placeholder).toBe('1-1');
    change(startField(), '3-1');
    // 奇数頁の束が「3-」の 1〜9 頁になり、もとの 1-1 頁などは抜けになる。
    expect(gridLabels().slice(-9)).toEqual(['3-1 頁', '-3-2 頁', '3-3 頁', '-3-4 頁', '3-5 頁', '-3-6 頁', '3-7 頁', '-3-8 頁', '3-9 頁']);
    expect(gridLabels()).not.toContain('1-1 頁');
    expect(startField().value).toBe('3-1');
    // 頁ごとの番号も、部の番号を付けて直せる。
    const card = [...document.querySelectorAll('#pageGrid .bm-page')].find(
      (li) => li.querySelector('.bm-page-label strong')?.textContent === '3-1 頁'
    );
    renumber(card.querySelector('.bm-page-number'), '1-1');
    expect(gridLabels()[0]).toBe('1-1 頁');
  });

  it('頁を読めなければ、何頁目のどこで止まったかを添えて一覧に残す', async () => {
    drop([file('壊れた.pdf', pdf([page('ok', 1), { id: 'bad', number: 3, broken: 'The object is in an invalid state.' }]))]);
    await settled(1);

    expect(fileItem('壊れた.pdf').textContent).toContain(
      '2 頁目を読めませんでした（The object is in an invalid state.）'
    );
  });

  it('PDF でないファイルは、理由を添えて一覧に残す', async () => {
    drop([file('memo.pdf', encoder.encode('hello')), new File(['x'], 'note.txt', { type: 'text/plain' })]);
    await settled(1);

    expect($('message').textContent).toBe('PDF 以外のファイルは外しました。');
    expect(fileItem('memo.pdf').classList.contains('error')).toBe(true);
    expect(fileItem('memo.pdf').textContent).toContain('PDF ファイルではありません。');
  });

  it('進み具合はバーの横に短く出し、細かい経過は畳んだ記録に残す（開いてコピーできる）', async () => {
    let release;
    mocks.pickFiles.mockResolvedValue([{ id: 'd-odd', name: '猫_奇数.pdf' }]);
    mocks.downloadDriveFile.mockImplementation(async (picked, { onProgress }) => {
      await new Promise((done) => (release = done));
      onProgress(10, 10);
      return pdf(ODD);
    });
    expect($('logBox').hidden).toBe(true);

    $('driveBtn').click();
    await vi.waitFor(() => expect($('progress').hidden).toBe(false));
    // バーの横は、何をしているかだけ。ファイルの下は状態だけ（経過の数字は出さない）。
    expect($('progressText').textContent).toBe('ファイルを調べています（1 / 1）');
    expect(fileItem('猫_奇数.pdf').querySelector('.hint').textContent).toBe('読み込み中');

    // 記録はふだん畳んである。開くと、実行中の段まで読める。
    expect($('logBox').hidden).toBe(false);
    expect($('logBox').open).toBe(false);
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('「猫_奇数.pdf」を追加しました（Drive）');
    expect($('logText').textContent).toContain('（実行中）「猫_奇数.pdf」を読み込んでいます');

    release();
    await settled(1);
    const text = $('logText').textContent;
    expect(text).toContain('「猫_奇数.pdf」を読み込みました（');
    expect(text).toContain('「猫_奇数.pdf」の文字情報を読みました（4 頁、文字情報のある頁 4、番号が見つかった頁 3）');
    expect(text).toContain('余白を OCR 1 頁・うち番号が読めた頁 1');
    expect(text).toContain('「猫_奇数.pdf」を調べ終えました（本文');
    expect(text).not.toContain('（実行中）');

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    $('logCopyBtn').click();
    await vi.waitFor(() => expect($('logCopyBtn').textContent).toBe('コピーしました'));
    expect(writeText).toHaveBeenCalledWith(text);

    // 書き込めないブラウザでは、選んだ状態にして手でコピーしてもらう。
    writeText.mockRejectedValue(new Error('denied'));
    $('logCopyBtn').click();
    await vi.waitFor(() => expect($('logCopyBtn').textContent).toBe('選びました。コピーしてください'));
    expect(window.getSelection().toString()).toContain('を読み込みました');
  });

  /**
   * バーに出した値（済んだところ）と、そのときの見出しを記録する。返す関数で記録をやめる。
   * renderProgress が aria-valuenow を最後に書くのに合わせて、そのときに読む。
   * withEnd なら、中身が届いたところ（ストライプの右端）と、ストライプの最小幅を
   * 測る起点も記録する。
   */
  function watchBar({ withEnd = false } = {}) {
    const seen = [];
    const bar = $('progressBar');
    const setAttribute = bar.setAttribute.bind(bar);
    bar.setAttribute = (name, value) => {
      if (name === 'aria-valuenow') {
        const entry = { value: Number(value), label: $('progressText').textContent };
        if (withEnd) {
          entry.end = Number(bar.dataset.loaded);
          // ストライプの最小幅を測る起点（いまの仕事の始まり）。ベタ塗りの右端から見た位置で出しているので戻す。
          entry.start = entry.value + parseFloat($('progressLoaded').style.getPropertyValue('--bm-bar-from')) / 100;
        }
        seen.push(entry);
      }
      setAttribute(name, value);
    };
    seen.stop = () => delete bar.setAttribute;
    return seen;
  }

  /** 記録したバーの値が、一度も戻っていないこと。 */
  function expectNeverBack(seen) {
    const values = seen.map((s) => s.value);
    expect(values.length).toBeGreaterThan(4);
    values.forEach((value, i) => expect(value).toBeGreaterThanOrEqual(values[i - 1] ?? 0));
  }

  /** name の頁 id の画像を描くのを、返す関数を呼ぶまで止める。 */
  function holdImage(id) {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const render = mocks.renderPageImage.getMockImplementation();
    mocks.renderPageImage.mockImplementation(async (doc, index, ...rest) => {
      if (doc.spec.pages[index].id === id) await gate;
      return render(doc, index, ...rest);
    });
    return release;
  }

  it('バーは段ごとに空へ戻さず、すべてのファイルを通した進み具合を出す', async () => {
    const seen = watchBar();
    drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    seen.stop();

    expectNeverBack(seen);
    // 1 つめのファイルは前半、2 つめは後半に写す。
    const at = (label) => seen.filter((s) => s.label === label).map((s) => s.value);
    const first = at('ファイルを調べています（1 / 2）');
    const second = at('ファイルを調べています（2 / 2）');
    expect(first.length).toBeGreaterThan(2);
    expect(second.length).toBeGreaterThan(2);
    expect(Math.max(...first)).toBeLessThanOrEqual(0.5);
    expect(Math.min(...second)).toBeGreaterThanOrEqual(0.5);
    expect(Math.max(...first)).toBeGreaterThan(0.4);
    expect(Math.max(...second)).toBeGreaterThan(0.9);
  });

  it('ファイルの替わり目ではバーを隠さず、すべて調べ終えてから隠す（画面がちらつかないように）', async () => {
    const hidden = [];
    const observer = new MutationObserver(() => hidden.push($('progress').hidden));
    observer.observe($('progress'), { attributes: true, attributeFilter: ['hidden'] });
    const seen = watchBar({ withEnd: true });
    drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    await flush();
    seen.stop();
    observer.disconnect();

    // 出したら、隠すのは最後の 1 度だけ。
    expect(hidden).toEqual([false, true]);
    // 替わり目では、1 つめを済ませた位置（半分）で止め、2 つめの見出しに替える。
    // 2 つめの中身も手元にあるので、ストライプは 2 つめの仕事の終わりまで。
    expect(seen).toContainEqual({ value: 0.5, end: 1, start: 0.5, label: 'ファイルを調べています（2 / 2）' });
    // 1 つめの間も、ストライプは 2 つめの仕事の終わりまで（この端末のファイルは、
    // 順番を待っている分もはじめから届いている）。ストライプの最小幅は、
    // ベタ塗りの右端ではなく仕事の始まりから測る（ベタ塗りが仕事の終わりに近づいても、
    // ストライプが次の仕事の区間へはみ出して、仕事を終えたときに右端が戻らないように）。
    const first = seen.filter((s) => s.label === 'ファイルを調べています（1 / 2）');
    expect(first.length).toBeGreaterThan(2);
    expect(first.some((s) => s.value > 0.4)).toBe(true);
    for (const s of first) {
      expect(s.end).toBe(1);
      expect(s.start).toBeCloseTo(0);
    }
    expectNeverBack(seen);
  });

  it('調べている途中でファイルを足しても、バーは戻らない', async () => {
    const release = holdImage('o3');
    const seen = watchBar({ withEnd: true });
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await vi.waitFor(() => expect(mocks.renderPageImage).toHaveBeenCalled());
    const before = seen.at(-1).value;
    expect(before).toBeGreaterThan(0.1);

    drop([file('猫_偶数.pdf', pdf(EVEN)), file('猫_表紙.pdf', pdf(COVER))]);
    await flush();
    release();
    await settled(3);
    seen.stop();

    expectNeverBack(seen);
    // ストライプの最小幅を測る起点（いまの仕事の始まり）も戻らず、ベタ塗りを越えない。
    // 足して数え直した後の 1 つめの仕事は、数え直した位置から始まるものとする。
    seen.forEach((s, i) => {
      expect(s.start).toBeGreaterThanOrEqual((seen[i - 1]?.start ?? 0) - 1e-9);
      expect(s.start).toBeLessThanOrEqual(s.value + 1e-9);
    });
    const recounted = seen.find((s) => s.label === 'ファイルを調べています（1 / 3）');
    expect(recounted.start).toBeCloseTo(before);
    expect(seen.map((s) => s.label)).toContain('ファイルを調べています（3 / 3）');
  });

  describe('Drive の読み込みはストライプ（バイトの数）、調べるのはベタ塗り（頁の数）で出す', () => {
    /** Drive から選んで、読み込みの途中（返す関数を呼ぶまで）で止める。chunks は止める前に呼ぶ。 */
    async function pickDrive(chunks) {
      let release;
      mocks.pickFiles.mockResolvedValue([{ id: 'd-odd', name: '猫_奇数.pdf' }]);
      mocks.downloadDriveFile.mockImplementation(async (picked, options) => {
        await vi.waitFor(() => expect($('progressText').textContent).toBe('ファイルを調べています（1 / 1）'));
        chunks(options);
        await new Promise((done) => (release = done));
        options.onProgress(100, 100);
        return pdf(ODD);
      });
      $('driveBtn').click();
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      return () => release();
    }
    const bar = () => $('progressBar');

    it('届いた割合をストライプに描き、調べるまではベタ塗りを 0 にしておく', async () => {
      const seen = watchBar({ withEnd: true });
      const release = await pickDrive(({ onProgress }) => onProgress(25, 100));
      expect(seen.at(-1)).toMatchObject({ value: 0, end: 0.25 });
      expect($('progressLoaded').hidden).toBe(false);
      expect($('progressLoaded').style.left).toBe('0%');
      expect($('progressLoaded').style.width).toBe('25%');

      release();
      await settled(1);
      seen.stop();
      // 届き終えたらストライプは仕事の終わりまで。ベタ塗りは頁を調べるごとに追いつく。
      const after = seen.slice(seen.findIndex((s) => s.end === 1));
      expect(after.length).toBeGreaterThan(2);
      for (const s of after) expect(s.end).toBe(1);
      expect(Math.max(...after.map((s) => s.value))).toBeGreaterThan(0.9);
      expectNeverBack(seen);
      seen.forEach((s, i) => expect(s.end).toBeGreaterThanOrEqual(seen[i - 1]?.end ?? 0));
      seen.forEach((s) => expect(s.end).toBeGreaterThanOrEqual(s.value));
    });

    it('大きさの分からない読み込みでは、ストライプを描かない', async () => {
      const release = await pickDrive(({ onProgress }) => onProgress(5, 0));
      expect(bar().getAttribute('aria-valuenow')).toBe('0');
      expect($('progressDone').style.width).toBe('0%');
      expect($('progressLoaded').hidden).toBe(true);
      release();
      await settled(1);
    });

    it('はじめから読み直しても、ストライプは戻さない', async () => {
      const seen = watchBar({ withEnd: true });
      const release = await pickDrive(({ onProgress }) => {
        onProgress(80, 100);
        onProgress(10, 100); // 続きから読めず、はじめから
      });
      expect(seen.at(-1).end).toBe(0.8);
      release();
      await settled(1);
      seen.stop();
    });

    it('外したファイルの読み込みは、バーに出さない', async () => {
      let more;
      let release;
      mocks.pickFiles.mockResolvedValue([{ id: 'd-odd', name: '猫_奇数.pdf' }]);
      mocks.downloadDriveFile.mockImplementation(async (picked, { onProgress }) => {
        await vi.waitFor(() => expect($('progressText').textContent).toBe('ファイルを調べています（1 / 1）'));
        onProgress(25, 100);
        await new Promise((done) => (more = done));
        onProgress(50, 100); // 外したあとに届いた
        await new Promise((done) => (release = done));
        return pdf(ODD);
      });
      const seen = watchBar({ withEnd: true });
      $('driveBtn').click();
      await vi.waitFor(() => expect(more).toBeTypeOf('function'));
      fileItem('猫_奇数.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
      const count = seen.length;
      more();
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      expect(seen.slice(count).some((s) => s.end === 0.5)).toBe(false);
      release();
      await vi.waitFor(() => expect($('progress').hidden).toBe(true));
      seen.stop();
    });

    it('調べている間も、順番を待っているファイルの読み込みをストライプに描く', async () => {
      const release = holdImage('o3');
      let more;
      mocks.pickFiles.mockResolvedValue([
        { id: 'd-odd', name: '猫_1.pdf' },
        { id: 'd-even', name: '猫_2.pdf' },
      ]);
      mocks.downloadDriveFile.mockImplementation(async (picked, { onProgress }) => {
        if (picked.id === 'd-odd') {
          onProgress(100, 100);
          return pdf(ODD);
        }
        // 1 つめの頁の画像を調べている間に、2 つめが半分届く。
        await vi.waitFor(() => expect(mocks.renderPageImage).toHaveBeenCalled());
        onProgress(50, 100);
        await new Promise((done) => (more = done));
        onProgress(100, 100);
        return pdf(EVEN);
      });
      $('driveBtn').click();
      await vi.waitFor(() => expect(more).toBeTypeOf('function'));
      // 1 つめは届き終え、2 つめは半分（仕事 2 つのうち 1.5 つぶん）。
      await vi.waitFor(() => expect(bar().dataset.loaded).toBe('0.75'));
      expect($('progressText').textContent).toBe('ファイルを調べています（1 / 2）');
      more();
      await vi.waitFor(() => expect(bar().dataset.loaded).toBe('1'));
      release();
      await settled(2);
    });

    it('先読みで届いた分も、ストライプに描く', async () => {
      let release;
      mocks.pickFiles.mockResolvedValue([{ id: 'd-odd', name: '猫_奇数.pdf' }]);
      mocks.downloadDriveFile.mockImplementation(async (picked, { onProgress }) => {
        onProgress(60, 100); // 調べる順番が来る前に届いた
        await new Promise((done) => (release = done));
        return pdf(ODD);
      });
      $('driveBtn').click();
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      await vi.waitFor(() => expect(bar().dataset.loaded).toBe('0.6'));
      release();
      await settled(1);
    });
  });

  it('調べている途中に結合しても、済んだら調べている方の見出しとバーに戻す', async () => {
    drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    const release = holdImage('c2');
    drop([file('猫_表紙.pdf', pdf(COVER))]);
    // 調べる流れが止まるところまで待つ。c1 と c2 は並べて描くので、c2 を止めても
    // c1 は描き終えてバーを進める。c2 を描き始める前に、バーは画像の段の始まりで
    // 止まる（頁の画像を調べています。割合は分からない）ので、c2 を描き始めたあとに
    // そこより進んでいれば、それは c1 を測り終えたときの値で、c2 を放すまで変わらない。
    await vi.waitFor(() => {
      expect($('progressText').textContent).toBe('ファイルを調べています（3 / 3）');
      expect(mocks.renderPageImage.mock.calls.some(([doc, index]) => doc.spec.pages[index].id === 'c2')).toBe(true);
      // 画像の段（手元のファイルなので 0.1 から）に入ってから、c1 の分だけ進んでいる。
      expect(Number($('progressBar').getAttribute('aria-valuenow'))).toBeGreaterThan(0.1 + 1e-9);
    });
    const reading = $('progressBar').getAttribute('aria-valuenow');

    $('mergeBtn').click();
    await vi.waitFor(() => expect($('downloadBtn').disabled).toBe(false));
    expect($('progress').hidden).toBe(false);
    expect($('progressText').textContent).toBe('ファイルを調べています（3 / 3）');
    expect($('progressBar').getAttribute('aria-valuenow')).toBe(reading);

    release();
    await settled(3);
  });

  it('あとからの OCR は、ファイルの数に数えない', async () => {
    drop([file('猫_表紙.pdf', pdf(ODD))]);
    await settled(1);
    const release = holdImage('e4');
    drop([file('猫_偶数.pdf', pdf(EVEN))]);
    await vi.waitFor(() => expect(mocks.renderPageImage.mock.calls.some(([doc]) => doc.spec.pages[0].id === 'e8')).toBe(true));
    readNumbers('猫_表紙.pdf');
    await flush();
    expect($('progressText').textContent).toBe('ファイルを調べています（2 / 2）');

    release();
    await vi.waitFor(() =>
      expect(document.querySelector('#pageGrid [data-page-key="f1:2"] .bm-status').textContent).toBe('読取')
    );
    await settled(2);
  });

  describe('Drive の読み込みは、調べるのを待たずに並べて進める', () => {
    const MB = 1024 * 1024;
    /** 大きさ size のファイルを選び、読み込みを止めておく（id → 放す関数）。 */
    function pickHeld(picked, size) {
      const releases = new Map();
      mocks.pickFiles.mockResolvedValue(picked);
      mocks.downloadDriveFile.mockImplementation(async (file, { reserve }) => {
        await reserve(size);
        await new Promise((done) => releases.set(file.id, done));
        return pdf(file.id === 'd-odd' ? ODD : file.id === 'd-even' ? EVEN : COVER);
      });
      $('driveBtn').click();
      return releases;
    }
    const picked = [
      { id: 'd-odd', name: '猫_1.pdf' },
      { id: 'd-even', name: '猫_2.pdf' },
      { id: 'd-cover', name: '猫_表紙.pdf' },
    ];

    it('小さなファイルは、いくつも同時に読む', async () => {
      const releases = pickHeld(picked, MB);
      await vi.waitFor(() => expect([...releases.keys()]).toEqual(['d-odd', 'd-even', 'd-cover']));
      for (const release of releases.values()) release();
      await settled(3);
    });

    it('大きなファイルは、先に読んでいるものが終わるまで待つ（足した順に読む）', async () => {
      const releases = pickHeld(picked, 40 * MB);
      await vi.waitFor(() => expect([...releases.keys()]).toEqual(['d-odd']));
      await flush();
      expect(mocks.downloadDriveFile).toHaveBeenCalledTimes(3); // 問い合わせまでは並べて進める
      expect([...releases.keys()]).toEqual(['d-odd']);
      releases.get('d-odd')();
      await vi.waitFor(() => expect([...releases.keys()]).toEqual(['d-odd', 'd-even']));
      releases.get('d-even')();
      await vi.waitFor(() => expect(releases.has('d-cover')).toBe(true));
      releases.get('d-cover')();
      await settled(3);
    });

    it('読み込めなかったファイルは、記録に残して誤りにする（次のファイルは読む）', async () => {
      mocks.pickFiles.mockResolvedValue(picked.slice(0, 2));
      mocks.downloadDriveFile.mockImplementation(async (file) => {
        if (file.id === 'd-odd') throw new Error('「猫_1.pdf」を Drive から読み込めませんでした（HTTP 404）。');
        return pdf(EVEN);
      });
      $('driveBtn').click();
      await settled(2);
      expect(fileItem('猫_1.pdf').classList.contains('error')).toBe(true);
      $('logBox').open = true;
      $('logBox').dispatchEvent(new Event('toggle'));
      expect($('logText').textContent).toContain('「猫_1.pdf」を読み込めませんでした');
      expect(fileItem('猫_2.pdf').classList.contains('error')).toBe(false);
    });

    it('大きさの枠を待つ間に外したファイルは、読まずにやめる', async () => {
      const releases = pickHeld(picked, 40 * MB);
      await vi.waitFor(() => expect([...releases.keys()]).toEqual(['d-odd']));
      fileItem('猫_2.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
      releases.get('d-odd')();
      await vi.waitFor(() => expect(releases.has('d-cover')).toBe(true));
      expect(releases.has('d-even')).toBe(false);
      releases.get('d-cover')();
      await settled(2);
      $('logBox').open = true;
      $('logBox').dispatchEvent(new Event('toggle'));
      expect($('logText').textContent).toContain('「猫_表紙.pdf」を読み込みました');
      expect($('logText').textContent).not.toContain('「猫_2.pdf」を読み込めませんでした');
    });
  });

  it('Drive から選んだファイルを、進み具合を出しながら読む', async () => {
    mocks.pickFiles.mockResolvedValue([
      { id: 'd-even', name: 'book-b-even.pdf' },
      { id: 'd-odd', name: 'book-a-odd.pdf' },
    ]);
    mocks.downloadDriveFile.mockImplementation(async (picked, { onProgress }) => {
      onProgress(5, 10);
      onProgress(10, 0);
      return pdf(picked.id === 'd-odd' ? ODD : EVEN);
    });

    $('driveBtn').click();
    await settled(2);

    expect(mocks.pickFiles).toHaveBeenCalledWith(expect.objectContaining({ mimeTypes: 'application/pdf' }));
    // 頁の画像は、ブラウザの中で、頁の JPEG を展開して描く（サーバーは使わない）。
    expect(mocks.findScanImages).toHaveBeenCalledTimes(2);
    expect(document.querySelector('#pageGrid img').src).toMatch(/^blob:scan-/);
    // 画像から番号を読む頁（5 頁）の余白も、その頁の JPEG から、同じ展開で描く。
    expect(mocks.renderMargins).not.toHaveBeenCalled();
    const marginCalls = mocks.renderPageImage.mock.calls.filter(([, , , options]) => options?.margins);
    expect(marginCalls.map(([doc, index, scan]) => [doc.spec.pages[index].id, scan])).toEqual([['o5', { jpeg: 'o5' }]]);
    expect(gridLabels()).toContain('5 頁');

    // 拡大表示は pdf.js で描く。
    document.querySelector('#pageGrid .bm-thumb').click();
    await vi.waitFor(() => expect($('previewImage').src).toBe('blob:preview'));
    expect(mocks.renderPreview.mock.calls[0][1]).toBe(0);
    // 頁のソフトマスクの数も渡す（iPhone・iPad で帯に分けて描くか）。
    expect(mocks.renderPreview.mock.calls[0][2]).toEqual({ softMasks: 0 });
    $('previewCloseBtn').click();

    // 名前の順に足す。
    expect([...document.querySelectorAll('#fileList .name')].map((n) => n.textContent)).toEqual([
      'book-a-odd.pdf',
      'book-b-even.pdf',
    ]);
    expect(gridLabels()).toHaveLength(8);

    // 同じファイルは 2 度足さない。
    mocks.pickFiles.mockResolvedValue([{ id: 'd-odd', name: 'book-a-odd.pdf' }]);
    $('driveBtn').click();
    await vi.waitFor(() => expect($('message').textContent).toContain('すでに追加してあります'));
  });

  it('調べ終えたファイルは pdf.js で開いたままにせず、拡大表示のときだけ開き直す', async () => {
    drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    await flush();

    // 調べ終えたファイルは、2 つとも閉じてある（worker に写しを残さない）。
    const closedFiles = () => mocks.closePdf.mock.calls.map(([doc]) => doc?.spec?.pages?.[0]?.id).filter(Boolean);
    expect(closedFiles().sort()).toEqual(['e8', 'o1']);

    document.querySelector('#pageGrid .bm-thumb').click();
    await vi.waitFor(() => expect($('previewImage').src).toBe('blob:preview'));
    // 拡大表示のときに開き直したものを渡す。
    const [shown] = mocks.renderPreview.mock.calls[0];
    expect(shown.spec.pages[0].id).toBe('o1');

    // 拡大表示の間は、同じファイルの頁へ移っても開き直さない。
    document.querySelector('#pageGrid [data-page-key="f1:1"] .bm-thumb').click();
    await vi.waitFor(() => expect(mocks.renderPreview).toHaveBeenCalledTimes(2));
    expect(mocks.renderPreview.mock.calls[1][0]).toBe(shown);
    expect(mocks.closePdf.mock.calls.some(([doc]) => doc === shown)).toBe(false);

    // 拡大表示を閉じたら手放す。
    $('previewCloseBtn').click();
    await flush();
    expect(mocks.closePdf.mock.calls.some(([doc]) => doc === shown)).toBe(true);
  });

  it('調べている途中で外したファイルは、描き終えてから閉じる（描いている文書を壊さない）', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const answer = mocks.renderPageImage.getMockImplementation();
    mocks.renderPageImage.mockImplementation(async (...args) => {
      await gate;
      return answer(...args);
    });
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await vi.waitFor(() => expect(mocks.renderPageImage).toHaveBeenCalled());
    const [doc] = mocks.renderPageImage.mock.calls[0];

    fileItem('猫_奇数.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
    await flush();
    expect(mocks.closePdf.mock.calls.some(([closed]) => closed === doc)).toBe(false);

    release();
    await vi.waitFor(() => expect(mocks.closePdf.mock.calls.some(([closed]) => closed === doc)).toBe(true));
  });

  it('pdf-lib の書き換えが効いていなければ、はじめに知らせ、JPEG は残さずにあとで調べ直す', async () => {
    mocks.views = false;
    vi.resetModules();
    installPage();
    await import('../src/pdf-book-merger/main.js');
    await mocks.prepare?.();
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('pdf-lib にバイト列を写させない設定が効いていません');

    drop([file('猫_表紙.pdf', pdf(ODD))]);
    await settled(1);
    expect(mocks.findScanImages).toHaveBeenCalledTimes(1);

    readNumbers('猫_表紙.pdf');
    await vi.waitFor(() => expect(mocks.renderMargins).toHaveBeenCalled());
    // 写しの JPEG は残していないので、1 度だけ調べ直して、その JPEG で描く。
    expect(mocks.findScanImages).toHaveBeenCalledTimes(2);
    expect(mocks.renderMargins.mock.calls[0][2]).toEqual({ jpeg: 'o5' });
  });

  it('あとからの OCR が終わっても、拡大表示で開いている文書は閉じない', async () => {
    drop([file('猫_表紙.pdf', pdf(ODD))]);
    await settled(1);
    document.querySelector('#pageGrid .bm-thumb').click();
    await vi.waitFor(() => expect(mocks.renderPreview).toHaveBeenCalled());
    const [shown] = mocks.renderPreview.mock.calls[0];

    readNumbers('猫_表紙.pdf');
    await vi.waitFor(() =>
      expect(document.querySelector('#pageGrid [data-page-key="f1:2"] .bm-status').textContent).toBe('読取')
    );

    // OCR は拡大表示と同じ文書を使い、終わっても閉じない。
    expect(mocks.renderMargins.mock.calls[0][0]).toBe(shown);
    expect(mocks.closePdf.mock.calls.some(([doc]) => doc === shown)).toBe(false);
  });

  it('名前を入力したあとに裏の処理が終わっても、結合した PDF は捨てない', async () => {
    drop([file('猫_表紙.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    // 本文に変えると裏で OCR を読む。読み終える前に結合しておく。
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    mocks.readStrip.mockImplementation(async () => {
      await gate;
      return [];
    });
    readNumbers('猫_表紙.pdf');
    await vi.waitFor(() => expect(mocks.readStrip).toHaveBeenCalled());
    $('outputName').value = '自分で付けた名前';
    $('outputName').dispatchEvent(new Event('input'));
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('downloadBtn').disabled).toBe(false));

    // 裏で OCR を読み終えても、並び（番号の決まった頁）が変わらなければ捨てない。
    release();
    await vi.waitFor(() => expect(fileItem('猫_表紙.pdf').textContent).not.toContain('余白を読み取り中'));

    expect($('downloadBtn').disabled).toBe(false);
  });

  it('JPEG 1 枚の形でない頁は、pdf.js で描いて読む', async () => {
    const pages = [page('o1', 1), page('o3', 3, { ocr: true, jpeg: false, softMasks: 8 }), page('o5', 5)];
    drop([file('odd.pdf', pdf(pages))]);
    await settled(1);

    // 何頁かを並べて描くので、頼んだ順は前後する。ソフトマスクの数も渡す
    // （多い頁は粗く描く）。
    const calls = mocks.renderPageImage.mock.calls.map(([, index, scan, options]) => [index, scan, options]);
    expect(calls.sort((a, b) => a[0] - b[0])).toEqual([
      [0, { jpeg: 'o1' }, { margins: false, softMasks: 0 }],
      [1, null, { margins: true, softMasks: 8 }],
      [2, { jpeg: 'o5' }, { margins: false, softMasks: 0 }],
    ]);
    expect(document.querySelector('#pageGrid [data-page-key="f1:1"] img').src).toBe('blob:pdfjs-o3');
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain(
      '「odd.pdf」の 1 頁は pdf.js で描きます（画像の上に図形を描いている 1 頁）。2 頁目: 画像 1 枚（DCTDecode 100×140 DeviceGray 8bit）'
    );
    expect(gridLabels()).toEqual(['1 頁', '-2 頁', '3 頁', '-4 頁', '5 頁']);
  });

  it('PDF の中を調べられなければ、すべての頁を pdf.js で描く', async () => {
    mocks.findScanImages.mockResolvedValue({ scans: [], softMasks: [], reasons: new Map([['PDF を読めない（暗号化）', 1]]), example: '' });
    drop([file('odd.pdf', pdf(ODD))]);
    await settled(1);

    expect(mocks.renderPageImage.mock.calls.every(([, , scan]) => scan === null)).toBe(true);
    expect(gridLabels()).toContain('5 頁');
    // pdf.js で描いた頁と、その理由は記録に残す。
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('「odd.pdf」の 4 頁は pdf.js で描きます（PDF を読めない（暗号化） 1 頁）。');
  });

  it('pdf.js で描く PDF は、作ったアプリと、開き直して描き直したかを記録に出す', async () => {
    const pages = [page('o1', 1, { jpeg: false })];
    // 1 つ目は、描けない理由の分からない頁として見つかる。
    mocks.findScanImages.mockResolvedValueOnce({ scans: [null], softMasks: [0], reasons: new Map(), example: '' });
    drop([
      file('a.pdf', pdf(pages, { info: { Creator: 'Adobe Illustrator', Producer: 'Adobe PDF library' }, redrawn: true })),
      file('b.pdf', pdf(pages, { info: { Creator: 'Word', Producer: 'Word' } })),
      file('c.pdf', pdf(pages, { info: { Creator: ' ', Producer: 3 } })),
      file('d.pdf', pdf(pages, { metadataBroken: true })),
    ]);
    await settled(4);
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    const lines = $('logText').textContent.split('\n');
    const line = (name, what) => lines.find((text) => text.includes(`「${name}」${what}`));

    expect(line('a.pdf', 'の 1 頁は pdf.js')).toMatch(/（理由不明）。作成: Adobe Illustrator \/ Adobe PDF library$/);
    expect(line('b.pdf', 'の 1 頁は pdf.js')).toMatch(/。作成: Word$/);
    // 名前の分からないものは添えない。
    expect(line('c.pdf', 'の 1 頁は pdf.js')).not.toContain('作成');
    expect(line('d.pdf', 'の 1 頁は pdf.js')).not.toContain('作成');

    expect(line('a.pdf', 'の頁の画像を調べました')).toContain('安全な設定で開き直して描き直しました');
    expect(line('b.pdf', 'の頁の画像を調べました')).not.toContain('描き直し');
  });

  it('Drive を待っている間は、見出しに待っていることを出す', async () => {
    mocks.pickFiles.mockResolvedValue([{ id: 'd-odd', name: 'book-a-odd.pdf' }]);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    mocks.downloadDriveFile.mockImplementation(async (picked, { onWait }) => {
      onWait(40000, 'Drive の流量制限');
      await gate;
      return pdf(ODD);
    });

    $('driveBtn').click();
    await vi.waitFor(() => expect($('progressText').textContent).toContain('待っています'));
    expect($('progressText').textContent).toContain('Drive の流量制限');
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('「book-a-odd.pdf」の読み込みを 40 秒待ってから読み直します（Drive の流量制限）');

    release();
    await settled(1);
  });

  it('Drive を待っている間は、残りの秒数を数え直し、待ち終えたら読み直していると出す', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      mocks.pickFiles.mockResolvedValue([{ id: 'd-odd', name: 'book-a-odd.pdf' }]);
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      mocks.downloadDriveFile.mockImplementation(async (picked, { onWait }) => {
        onWait(3000, 'Drive の流量制限');
        await gate;
        return pdf(ODD);
      });

      $('driveBtn').click();
      await vi.waitFor(() => expect($('progressText').textContent).toContain('あと 3 秒ほど'));
      await vi.advanceTimersByTimeAsync(1000);
      expect($('progressText').textContent).toContain('あと 2 秒ほど');
      await vi.advanceTimersByTimeAsync(2000);
      expect($('progressText').textContent).not.toContain('待っています');
      $('logBox').open = true;
      $('logBox').dispatchEvent(new Event('toggle'));
      expect($('logText').textContent).toContain('（実行中）「book-a-odd.pdf」を読み直しています');

      release();
      await settled(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Drive の選択画面で何も選ばずに閉じたら、何も足さない', async () => {
    mocks.pickFiles.mockResolvedValue([]);

    $('driveBtn').click();
    await flush();

    expect(mocks.pickFiles).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('#fileList .bm-file')).toHaveLength(0);
    expect(mocks.downloadDriveFile).not.toHaveBeenCalled();
  });

  it('調べ終えたら OCR を手放し（結合の前にメモリを空ける）、あとから読むときに用意し直す', async () => {
    drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    // 2 ファイルとも調べ終えて、順番待ちが空になってから 1 度だけ手放す。
    await vi.waitFor(() => expect(mocks.releaseOcr).toHaveBeenCalledTimes(1));
    expect(mocks.prepareOcr).toHaveBeenCalledTimes(1);

    // OCR を使わなかった仕事のあとは、手放すものが無い。
    drop([file('猫_表紙.pdf', pdf(COVER))]);
    await settled(3);
    expect(mocks.releaseOcr).toHaveBeenCalledTimes(1);

    // あとから本文に変えて読むときは、用意し直し、読み終えたらまた手放す。
    readNumbers('猫_表紙.pdf');
    await vi.waitFor(() => expect(mocks.releaseOcr).toHaveBeenCalledTimes(2));
    expect(mocks.prepareOcr).toHaveBeenCalledTimes(2);
  });

  it('OCR を使えなければ、文字情報だけで並べる', async () => {
    mocks.prepareOcr.mockRejectedValue(new Error('network'));

    drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);

    expect($('message').textContent).toContain('画像からの読み取りを使えませんでした（network）');
    // 5 頁は前後から補う。
    expect(gridLabels()).toContain('5 頁');
    expect(document.querySelector('#pageGrid [data-page-key="f1:2"] .bm-status').textContent).toBe('推定');
  });

  it('名前で表紙と見たファイルも、頁番号を読んで並べ直すと残りの頁を読む（読んでいる間も頁は並びに残す）', async () => {
    drop([file('猫_表紙.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    // 名前で表紙と分かるファイルは、はじめは余白を読まない。
    expect(mocks.readStrip).not.toHaveBeenCalled();
    expect(mocks.findScanImages).toHaveBeenCalledTimes(2);

    // 読み取りを待たせておく。
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const answer = mocks.readStrip.getMockImplementation();
    mocks.readStrip.mockImplementation(async (strip) => {
      await gate;
      return answer(strip);
    });
    readNumbers('猫_表紙.pdf');
    await vi.waitFor(() => expect(mocks.readStrip).toHaveBeenCalled());

    // 読んでいる間も、そのファイルの頁は抜けにしない。
    const labels = gridLabels();
    $('outputName').value = '別の名前';
    $('outputName').dispatchEvent(new Event('input'));
    change(fileItem('猫_偶数.pdf').querySelector('select'), 'body');
    expect(gridLabels()).toEqual(labels);
    expect(fileItem('猫_表紙.pdf').textContent).toContain('余白を読み取り中');
    // 読んでいる間にもう一度頼んでも（一括で本文に）、同じ頁を 2 度は頼まない。
    change($('bulkRole'), 'body');
    release();

    await vi.waitFor(() =>
      expect(document.querySelector('#pageGrid [data-page-key="f1:2"] .bm-status').textContent).toBe('読取')
    );
    expect(mocks.renderMargins).toHaveBeenCalledTimes(1);
    // 調べたときの JPEG を使う（PDF 全体を読み直さない）。
    expect(mocks.renderMargins.mock.calls[0][2]).toEqual({ jpeg: 'o5' });
    expect(mocks.findScanImages).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(fileItem('猫_表紙.pdf').textContent).not.toContain('余白を読み取り中'));
  });

  it('1 頁が描けなければ、描きかけの頁を待ってから失敗にし、残りの頁は描かない', async () => {
    const many = Array.from({ length: 12 }, (_, i) => page(`o${2 * i + 1}`, 2 * i + 1));
    const answer = mocks.renderPageImage.getMockImplementation();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    mocks.renderPageImage.mockImplementation(async (doc, index, ...rest) => {
      if (index === 0) throw new Error('The object is in an invalid state.');
      await gate;
      return answer(doc, index, ...rest);
    });
    drop([file('odd.pdf', pdf(many))]);
    await vi.waitFor(() => expect(mocks.renderPageImage).toHaveBeenCalledTimes(3));
    await flush();

    // 描きかけの頁が終わるまでは、失敗にしない（次のファイルへ進まない）。
    expect(fileItem('odd.pdf').classList.contains('error')).toBe(false);
    release();
    await settled(1);

    expect(fileItem('odd.pdf').textContent).toContain('1 頁目の画像を描けませんでした');
    // 並べて描いていた分（同時に 3 頁）のほかは、始めない。
    expect(mocks.renderPageImage).toHaveBeenCalledTimes(3);
    // 調べられなかったファイルの PDF は閉じ、縮小画像も手放す。
    expect(mocks.closePdf.mock.calls.some(([doc]) => doc?.spec?.pages?.length === 12)).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:scan-o3');
  });

  it('番号の無い頁が多くても、あとから本文に変えたときに PDF を調べ直さない', async () => {
    const many = Array.from({ length: 40 }, (_, i) => page(`o${2 * i + 1}`, 2 * i + 1, { ocr: true }));
    drop([file('cover.pdf', pdf(many))]);
    await settled(1);
    expect(mocks.findScanImages).toHaveBeenCalledTimes(1);

    readNumbers('cover.pdf');

    await vi.waitFor(() => expect(mocks.renderMargins).toHaveBeenCalledTimes(40));
    // 調べたときの JPEG（ファイルの一部を指すだけ）で描く。
    expect(mocks.findScanImages).toHaveBeenCalledTimes(1);
    expect(mocks.renderMargins.mock.calls[0][2]).toEqual({ jpeg: 'o1' });
  });

  it('ソフトマスクの多い頁は、粗く描き、余白を OCR しない（あとから本文に変えても）', async () => {
    const pages = [
      page('o1', 1, { jpeg: false, softMasks: 516 }),
      page('o3', 3, { ocr: true, jpeg: false, softMasks: 516 }),
      page('o5', 5, { ocr: true }),
      // JPEG のまま描く頁は、ソフトマスクがあっても重くないので、ふつうに描いて読む。
      page('o7', 7, { ocr: true, softMasks: 516 }),
    ];
    drop([file('odd.pdf', pdf(pages)), file('表紙.pdf', pdf(pages))]);
    await settled(2);

    const calls = mocks.renderPageImage.mock.calls
      .filter(([doc]) => doc === mocks.renderPageImage.mock.calls[0][0])
      .map(([, index, , options]) => [index, options]);
    expect(calls.sort((a, b) => a[0] - b[0])).toEqual([
      [0, { margins: false, softMasks: 516 }],
      [1, { margins: false, softMasks: 516 }],
      [2, { margins: true, softMasks: 0 }],
      [3, { margins: true, softMasks: 0 }],
    ]);
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    const lines = $('logText').textContent.split('\n');
    const imageLine = (name) => lines.find((text) => text.includes(`「${name}」の頁の画像を調べました`));
    // 粗く描いた頁は 2 つ。そのうち OCR を見送ったのは、番号の決まらない 1 頁だけ。
    expect(imageLine('odd.pdf')).toContain('余白を OCR 2 頁・うち番号が読めた頁 2');
    expect(imageLine('odd.pdf')).toMatch(
      /。ソフトマスクの多い 2 頁は粗く描きました（うち番号の決まらない 1 頁は、余白を OCR しませんでした）$/
    );
    // 名前で表紙と分かるファイルは、もともと OCR しないので、見送ったとは書かない。
    expect(imageLine('表紙.pdf')).toMatch(/。ソフトマスクの多い 2 頁は粗く描きました$/);
    // ソフトマスクの多い頁の番号は、前後の頁から補う。
    expect(gridLabels()).toContain('3 頁');

    // 名前で表紙と見たファイルを本文に変えても、その頁は OCR しない。
    readNumbers('表紙.pdf');
    await vi.waitFor(() => expect(mocks.renderMargins).toHaveBeenCalled());
    await vi.waitFor(() => expect(fileItem('表紙.pdf').textContent).not.toContain('余白を読み取り中'));
    expect(mocks.renderMargins.mock.calls.map(([, index]) => index).sort()).toEqual([2, 3]);
  });

  it('文字情報の番号が並びに合わない頁も、余白を OCR して確かめる（スキャナーの読み落とし・読み違え）', async () => {
    // 加除式の本の奇数頁の束。5-1 と 8-1 の頁は、文字情報が余白の番号を読み落とし、
    // 柱の数字だけが拾える。10 の頁は 16 と読み違えている。枝番の頁を挟むと
    // 番号の並びが変わる（5-1 のあとは 6）ので、前後から補うと 6 まで食い違いになる。
    const pages = [
      page('o1', 1),
      page('o3', 3),
      page('o5-1', '5-1', { ocr: true, head: '第3章 12' }),
      page('o6', 6),
      page('o8-1', '8-1', { ocr: true, head: '第3章 20' }),
      page('o10', 10, { ocr: true, misread: 16 }),
      page('o12', 12),
    ];
    drop([file('odd.pdf', pdf(pages))]);
    await settled(1);

    // 並びに合って読めた頁は読み直さない。
    const margins = mocks.renderPageImage.mock.calls.filter(([, , , options]) => options.margins);
    expect(margins.map(([, index]) => index).sort()).toEqual([2, 4, 5]);
    expect(gridLabels().filter((label) => !label.startsWith('-'))).toEqual([
      '1 頁', '3 頁', '5-1 頁', '6 頁', '8-1 頁', '10 頁', '12 頁',
    ]);
  });

  it('OCR する頁が無ければ、OCR の準備を始めない（iPhone・iPad でメモリを余計に使わない）', async () => {
    drop([file('odd.pdf', pdf([page('o1', 1), page('o3', 3)]))]);
    await settled(1);
    expect(mocks.prepareOcr).not.toHaveBeenCalled();
  });

  it('見出しの「?」は、押すと説明を開き、もう一度押すか外を押すか Esc で閉じる', () => {
    const [intro, files] = document.querySelectorAll('.help');
    const button = (help) => help.querySelector('.help-btn');
    const isOpen = (help) => help.classList.contains('open') && button(help).getAttribute('aria-expanded') === 'true';

    button(intro).click();
    expect(isOpen(intro)).toBe(true);
    button(intro).click();
    expect(isOpen(intro)).toBe(false);

    // 開けるのは 1 つだけ。説明の文を押しても閉じず、節も畳まない。
    button(intro).click();
    button(files).click();
    expect(isOpen(intro)).toBe(false);
    expect(isOpen(files)).toBe(true);
    files.querySelector('.help-body').click();
    expect(isOpen(files)).toBe(true);
    expect($('filesSection').hasAttribute('collapsed')).toBe(false);

    document.body.click();
    expect(isOpen(files)).toBe(false);
    button(files).click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(isOpen(files)).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(isOpen(files)).toBe(false);
  });

  it('見出しの「?」は、マウスを載せている間だけ開き、開くのはいつも 1 つだけ', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const [intro, files] = document.querySelectorAll('.help');
      const isOpen = (help) =>
        help.classList.contains('open') && help.querySelector('.help-btn').getAttribute('aria-expanded') === 'true';
      const pointer = (help, type, pointerType = 'mouse') =>
        help.dispatchEvent(Object.assign(new Event(type), { pointerType }));

      // タッチの pointerenter では開かない（押したときに開く）。
      pointer(intro, 'pointerenter', 'touch');
      expect(isOpen(intro)).toBe(false);
      intro.querySelector('.help-btn').click();
      pointer(intro, 'pointerleave', 'touch');
      vi.advanceTimersByTime(1000);
      expect(isOpen(intro)).toBe(true);
      intro.querySelector('.help-btn').click();

      pointer(intro, 'pointerenter');
      expect(isOpen(intro)).toBe(true);
      // 載せたまま押しても閉じない。
      intro.querySelector('.help-btn').click();
      expect(isOpen(intro)).toBe(true);
      // 説明の文へ動かす間の隙間では閉じない。
      pointer(intro, 'pointerleave');
      vi.advanceTimersByTime(100);
      pointer(intro, 'pointerenter');
      vi.advanceTimersByTime(1000);
      expect(isOpen(intro)).toBe(true);
      pointer(intro, 'pointerleave');
      vi.advanceTimersByTime(1000);
      expect(isOpen(intro)).toBe(false);

      // 押して開いたものがあっても、別の「?」に載せればそちらだけになる。
      files.querySelector('.help-btn').click();
      pointer(intro, 'pointerenter');
      expect(isOpen(files)).toBe(false);
      expect(isOpen(intro)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ドラッグ中の枠と、手元のファイルの選択', async () => {
    $('filesSection').dispatchEvent(new Event('dragover', { cancelable: true }));
    expect($('filesSection').classList.contains('dragging')).toBe(true);
    $('filesSection').dispatchEvent(new Event('dragleave'));
    expect($('filesSection').classList.contains('dragging')).toBe(false);

    const click = vi.spyOn($('localInput'), 'click').mockImplementation(() => {});
    $('localBtn').click();
    expect(click).toHaveBeenCalled();

    Object.defineProperty($('localInput'), 'files', { value: [file('猫_奇数.pdf', pdf(ODD))], configurable: true });
    $('localInput').dispatchEvent(new Event('change'));
    await settled(1);
  });
});

describe('確かめる', () => {
  it('指摘を重いものから項目ごとに並べ、開くと該当する頁だけが出る', async () => {
    const tilted = { ...ODD[1], size: { width: 515, height: 364 } };
    drop([file('猫_奇数.pdf', pdf([ODD[0], tilted, ODD[2], ODD[3]])), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);

    const items = [...document.querySelectorAll('#problems > li')];
    expect(items.map((li) => li.textContent)).toEqual(['向きが他と違う頁が 1 頁あります。']);
    const details = items[0].querySelector('details');
    expect(details.open).toBe(false);
    const pages = () =>
      [...details.querySelectorAll('.bm-problem-pages > li')].map((li) => li.querySelector('strong').textContent);
    expect(pages()).toEqual([]); // 閉じているあいだは頁を作らない

    details.open = true;
    await flush(); // toggle はブラウザと同じく後から届く
    expect(pages()).toEqual(['3 頁']);

    // 項目の中で番号を直して描き直しても、開いたまま、頁も残る。
    renumber(details.querySelector('.bm-page-number'), '3');
    expect(details.isConnected).toBe(true);
    expect(details.open).toBe(true);
    expect(pages()).toEqual(['3 頁']);
    expect(details.querySelector('.bm-page-number').value).toBe('3');

    // 重い指摘（重なり）は上に出る。頁の無い指摘（抜け）は開かない。
    // （手で入れた番号から前後の頁の番号が決め直されないように、最初と最後の頁も入れておく）
    const number = (key) => document.querySelector(`#pageGrid [data-page-key="${key}"] .bm-page-number`);
    renumber(number('f1:0'), '1');
    renumber(number('f1:3'), '7');
    renumber(number('f1:2'), '7');
    renumber(number('f1:1'), '7');
    const labels = () =>
      [...document.querySelectorAll('#problems > li')].map((li) => (li.querySelector('summary') ?? li).textContent);
    expect(labels()).toEqual([
      '7 頁が 3 回あります（同じ束を 2 度スキャンした・番号の読み違い）。',
      '3・5 頁が見つかりません（計 2 頁）。束の入れ忘れ・重送の可能性があります。',
      '向きが他と違う頁が 1 頁あります。',
    ]);
    expect(document.querySelectorAll('#problems > li')[1].querySelector('details')).toBe(null);
    const duplicate = document.querySelector('#problems details');
    const pagesIn = (d) => [...d.querySelectorAll('.bm-problem-pages strong')].map((s) => s.textContent);
    duplicate.open = true;
    await flush();
    expect(pagesIn(duplicate)).toEqual(['7 頁', '7 頁', '7 頁']);

    // 項目の中で直して数が変わっても、項目は作り直さず、文と頁だけ変わる。
    // （項目から外れた頁は、Enter で閉じたらすべての頁の一覧のその頁の「修正」にフォーカスを移す）
    renumber(duplicate.querySelector('[data-page-key="f1:1"] .bm-page-number'), '3');
    expect(document.activeElement).toBe(document.querySelector('#pageGrid [data-page-key="f1:1"] .bm-page-edit'));
    expect(document.querySelector('#problems details')).toBe(duplicate);
    expect(duplicate.open).toBe(true);
    expect(duplicate.querySelector('summary').textContent).toBe(
      '7 頁が 2 回あります（同じ束を 2 度スキャンした・番号の読み違い）。'
    );
    expect(pagesIn(duplicate)).toEqual(['7 頁', '7 頁']);

    // 項目の中の頁から、すべての頁の一覧のその頁へ飛ぶ。
    const scroll = vi.fn();
    const target = document.querySelector('#pageGrid [data-page-key="f1:2"]');
    target.scrollIntoView = scroll;
    vi.useFakeTimers();
    try {
      duplicate.querySelector('[data-page-key="f1:2"] button[title*="前後"]').click();
      expect(scroll).toHaveBeenCalled();
      expect(target.classList.contains('focus')).toBe(true);
      vi.advanceTimersByTime(1600);
      expect(target.classList.contains('focus')).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    // 直して消えた項目の開閉は忘れる（また出ても閉じている）。
    // （一覧の欄を開いたまま項目の中の「修正」を押し、確定でその頁が項目から外れたら、何も開かない）
    document.querySelector('#pageGrid [data-page-key="f1:2"] .bm-page-edit').click();
    number('f1:2').value = '';
    const stale = duplicate.querySelector('[data-page-key="f1:2"]');
    stale.querySelector('.bm-page-edit').click();
    expect(document.activeElement).toBe(document.body);
    expect(stale.querySelector('.bm-page-number').hidden).toBe(true);
    expect(labels()).toEqual(['向きが他と違う頁が 1 頁あります。']);
    renumber(number('f1:2'), '7');
    const again = document.querySelector('#problems details');
    expect(again.open).toBe(false);
    expect(document.querySelectorAll('#problems details')[1].open).toBe(true);

    // 開いた直後、toggle が届く前に描き直しても、頁は toggle で並べる。
    again.open = true;
    renumber(number('f1:0'), '1');
    expect(pagesIn(again)).toEqual([]);
    await flush();
    expect(pagesIn(again)).toEqual(['7 頁', '7 頁']);
    renumber(number('f1:0'), '');

    // 開いた直後、toggle が届く前に項目が消えても、後から届いた toggle は何もしない
    // （また出たときに閉じていて、開けば頁が並ぶ）。
    again.open = false;
    await flush();
    const gone = document.querySelector('#problems details');
    gone.open = true;
    renumber(number('f1:2'), '');
    await flush();
    renumber(number('f1:2'), '7');
    const back = document.querySelector('#problems details');
    expect(back).not.toBe(gone);
    expect(back.open).toBe(false);
    back.open = true;
    await flush();
    expect(pagesIn(back)).toEqual(['7 頁', '7 頁']);
    renumber(number('f1:2'), '');

    // 項目の中の頁も、押すと拡大する。
    details.querySelector('.bm-thumb').click();
    await flush();
    expect($('previewTitle').textContent).toBe('3 頁（猫_奇数.pdf の 2 頁目）');
    $('previewCloseBtn').click();

    details.open = false;
    await flush();
    expect(pages()).toEqual([]);
  });

  it('該当する頁が多い項目は、少しずつ並べる', async () => {
    // 文字情報が 1 頁にだけある本（残りの 70 頁に「文字情報の無い頁」が付く）。
    const pages = Array.from({ length: 71 }, (_, i) => page(`p${i + 1}`, i + 1, i ? { noText: true } : {}));
    drop([file('猫.pdf', pdf(pages))]);
    await settled(1);

    const details = [...document.querySelectorAll('#problems details')].find((d) =>
      d.querySelector('summary').textContent.startsWith('文字情報')
    );
    details.open = true;
    await flush();
    const count = () => details.querySelectorAll('.bm-problem-pages > li').length;
    const more = details.querySelector('.bm-problem-more');
    expect(count()).toBe(60);
    expect(more.hidden).toBe(false);
    expect(more.textContent).toBe('さらに 10 頁並べる（残り 10 頁）');
    more.click();
    expect(count()).toBe(70);
    expect(more.hidden).toBe(true);
  });

  it('同じ頁が 2 度入っていれば、中身で見つけて互いを挙げる（番号の無い表紙も）', async () => {
    // 表紙のファイルを 2 度足した（番号が無いので、番号の重なりでは分からない）。
    drop([
      file('猫_奇数.pdf', pdf(ODD)),
      file('猫_偶数.pdf', pdf(EVEN)),
      file('猫_表紙.pdf', pdf(COVER)),
      file('猫_表紙のコピー.pdf', pdf(COVER)),
    ]);
    await settled(4);

    expect($('problems').textContent).toContain(
      '同じ内容の頁が 2 組あります（「猫_表紙.pdf」の 1 頁目と「猫_表紙のコピー.pdf」の 1 頁目、' +
        '「猫_表紙.pdf」の 2 頁目と「猫_表紙のコピー.pdf」の 2 頁目）。'
    );
    const card = document.querySelector('[data-page-key="f4:0"]');
    expect(card.classList.contains('error')).toBe(true);
    expect(card.querySelector('.bm-page-issues').textContent).toBe('「猫_表紙.pdf」の 1 頁目と同じ頁です');

    // 結合する前に確かめる。
    window.confirm.mockReturnValueOnce(false);
    $('mergeBtn').click();
    expect(window.confirm.mock.calls[0][0]).toContain('同じ内容の頁が 2 組あります');
    expect(mocks.writeMergedPdf).not.toHaveBeenCalled();

    // 片方を結合しないことにすれば、指摘は消える。
    change(fileItem('猫_表紙のコピー.pdf').querySelector('select'), 'exclude');
    expect($('problems').textContent).not.toContain('同じ内容の頁');
    expect($('problems').textContent).toContain('見つかりませんでした');
  });

  it('同じ頁をスキャンし直したもの（文字情報が少し違う）は、注意として挙げる', async () => {
    const text = 'It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of foolishness, it was the epoch of belief.';
    const misread = text.replace('wisdom', 'wisd0m');
    const odd = [ODD[0], { ...ODD[1], text }, ODD[2], ODD[3]];
    // 3 頁を、もう一度スキャンして別のファイルにした（番号は文字情報に無く、画像も同じ）。
    const again = [page('r3', null, { image: 'o3', text: misread, noText: false })];
    drop([file('猫_奇数.pdf', pdf(odd)), file('猫_偶数.pdf', pdf(EVEN)), file('猫_差し替え.pdf', pdf(again))]);
    await settled(3);

    // 番号の無い 1 頁のファイルは、一覧で本文より下にあるので末尾に並ぶ。
    expect($('problems').textContent).toContain(
      '同じ内容の頁が 1 組あります（「猫_奇数.pdf」の 2 頁目と「猫_差し替え.pdf」の 1 頁目）。'
    );
    const card = document.querySelector('[data-page-key="f1:1"]');
    expect(card.classList.contains('warn')).toBe(true);
    expect(card.querySelector('.bm-page-issues').textContent).toBe(
      '「猫_差し替え.pdf」の 1 頁目と同じ内容のようです（同じ頁を 2 度スキャンした？）'
    );
  });

  it('文字情報が文字化けしている・文として読めない頁を挙げる', async () => {
    const mojibake = new TextDecoder('shift_jis').decode(
      new TextEncoder().encode('吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。')
    );
    const odd = [ODD[0], { ...ODD[1], text: mojibake }, ODD[2], ODD[3]];
    drop([file('猫_奇数.pdf', pdf(odd)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);

    expect($('problems').textContent).toContain(
      '文字情報（OCR の結果）が文字化けしている・文として読めない頁が 1 頁あります。'
    );
    const card = document.querySelector('[data-page-key="f1:1"]');
    expect(card.classList.contains('warn')).toBe(true);
    expect(card.querySelector('.bm-page-issues').textContent).toMatch(/^文字情報が文字化けしているようです（「.+」）$/);
  });

  it('頁を押すと拡大し、前後の頁へ送れる', async () => {
    await addBook();

    document.querySelector('#pageGrid [data-page-key="f1:0"] .bm-thumb').click();
    await flush();
    expect($('previewDialog').open).toBe(true);
    expect($('previewTitle').textContent).toBe('1 頁（猫_奇数.pdf の 1 頁目）');
    await vi.waitFor(() => expect($('previewImage').src).toBe('blob:preview'));

    $('previewNextBtn').click();
    await vi.waitFor(() => expect($('previewTitle').textContent).toBe('2 頁（猫_偶数.pdf の 4 頁目）'));
    $('previewPrevBtn').click();
    await vi.waitFor(() => expect($('previewTitle').textContent).toBe('1 頁（猫_奇数.pdf の 1 頁目）'));

    $('previewCloseBtn').click();
    expect($('previewDialog').open).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  });
});

describe('結合したときの大きさ', () => {
  /** 開き直す（覚えておいた上限の目安を読むところから）。 */
  async function reopen() {
    vi.resetModules();
    installPage();
    await import('../src/pdf-book-merger/main.js');
    await mocks.prepare();
  }

  it('結合する前は見積もりを、上限の目安（既定 40 MB）に対する割合の棒と一緒に出す', async () => {
    expect($('sizeBox').hidden).toBe(true);
    expect($('sizeLimit').value).toBe('40');
    await addBook();
    expect($('sizeBox').hidden).toBe(false);
    expect($('sizeText').textContent).toBe('結合後の大きさ（見積もり）: 約 0.0 MB（上限の目安 40 MB の 0%）');
    expect($('sizeWarn').hidden).toBe(true);
    expect($('sizeMark').hidden).toBe(true);
    expect($('sizeBar').classList.contains('over')).toBe(false);
    expect($('sizeBar').getAttribute('aria-valuenow')).toBe('0');
  });

  it('上限の目安を超えたら、知らせ、棒の上限の目安の位置に印を付ける。目安は覚えておく', async () => {
    await addBook();
    $('sizeLimit').value = '0.0001';
    $('sizeLimit').dispatchEvent(new Event('input'));
    expect($('sizeWarn').hidden).toBe(false);
    expect($('sizeWarn').textContent).toMatch(/^上限の目安を超えています。目安に収めるには、\d+ ファイルほどに分ける必要があります。$/);
    expect($('sizeBar').classList.contains('over')).toBe(true);
    // 棒の値は 100 まで。超えた分は読み上げの文で伝える。
    expect($('sizeBar').getAttribute('aria-valuenow')).toBe('100');
    expect(Number($('sizeBar').getAttribute('aria-valuetext').match(/(\d+)%/)[1])).toBeGreaterThan(100);
    expect($('sizeMark').hidden).toBe(false);
    expect(parseFloat($('sizeMark').style.left)).toBeLessThan(100);
    expect($('sizeFill').style.width).toBe('100%');
    expect(localStorage.getItem('pdf-book-merger:size-limit-mb')).toBe('0.0001');
    // 正の数でない目安は、既定として比べ、覚えない（打ち直している途中の空欄など）。
    $('sizeLimit').value = '';
    $('sizeLimit').dispatchEvent(new Event('input'));
    expect($('sizeText').textContent).toContain('上限の目安 40 MB');
    expect(localStorage.getItem('pdf-book-merger:size-limit-mb')).toBe('0.0001');
    // 打ち終えたら、欄も既定に戻して覚える。
    $('sizeLimit').dispatchEvent(new Event('change'));
    expect($('sizeLimit').value).toBe('40');
    expect(localStorage.getItem('pdf-book-merger:size-limit-mb')).toBe('40');
    // 正の数なら、そのまま。
    $('sizeLimit').value = '30';
    $('sizeLimit').dispatchEvent(new Event('change'));
    expect($('sizeLimit').value).toBe('30');

    localStorage.setItem('pdf-book-merger:size-limit-mb', '25');
    await reopen();
    expect($('sizeLimit').value).toBe('25');
  });

  it('結合したら、結合した PDF の大きさを出す', async () => {
    await addBook();
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('downloadBtn').disabled).toBe(false));
    expect($('sizeText').textContent).toMatch(/^結合した PDF の大きさ: 約 0\.0 MB（上限の目安 40 MB の 0%）$/);
  });

  it('調べている途中のファイルがあれば、調べ終えたファイルの分と書く', async () => {
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await settled(1);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const render = mocks.renderPageImage.getMockImplementation();
    mocks.renderPageImage.mockImplementation(async (doc, index, ...rest) => {
      if (doc.spec.pages[index].id === 'e8') await gate;
      return render(doc, index, ...rest);
    });
    drop([file('猫_偶数.pdf', pdf(EVEN))]);
    await vi.waitFor(() => expect($('sizeText').textContent).toContain('。調べ終えたファイルの分です'));
    release();
    await settled(2);
    expect($('sizeText').textContent).not.toContain('調べ終えたファイルの分');
  });

  it('結合したあとに読み込み中のファイルがあれば、結合した PDF の大きさに含まないと書く', async () => {
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await settled(1);
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('downloadBtn').disabled).toBe(false));
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const render = mocks.renderPageImage.getMockImplementation();
    mocks.renderPageImage.mockImplementation(async (doc, index, ...rest) => {
      if (doc.spec.pages[index].id === 'e8') await gate;
      return render(doc, index, ...rest);
    });
    drop([file('猫_偶数.pdf', pdf(EVEN))]);
    await vi.waitFor(() => expect($('sizeText').textContent).toContain('。読み込み中のファイルは含みません'));
    expect($('sizeText').textContent).toMatch(/^結合した PDF の大きさ/);
    release();
    await settled(2);
    expect($('sizeText').textContent).not.toContain('含みません');
  });

  it('この端末に覚えておけなくても使える', async () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('使えない');
    });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('使えない');
    });
    try {
      await reopen();
      expect($('sizeLimit').value).toBe('40');
      await addBook();
      $('sizeLimit').value = '30';
      $('sizeLimit').dispatchEvent(new Event('input'));
      expect($('sizeText').textContent).toContain('上限の目安 30 MB');
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});

describe('結合と検証', () => {
  it('結合した PDF を読み直して検証し、ダウンロードできるようにする', async () => {
    await addBook();
    change(fileItem('猫_表紙.pdf').querySelector('select'), 'split');

    // 結合と検証の中身は手元にあるので、ストライプはバーの終わりまで（動いているのが見える）。
    const loaded = [];
    const observer = new MutationObserver(() => {
      if ($('progressText').textContent === '結合しています') loaded.push($('progressBar').dataset.loaded);
    });
    observer.observe($('progressBar'), { attributes: true, attributeFilter: ['data-loaded'] });
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    observer.disconnect();
    expect(loaded.length).toBeGreaterThan(0);
    for (const value of loaded) expect(value).toBe('1');

    expect(window.confirm).not.toHaveBeenCalled();
    const { order, title, infoFrom } = mocks.mergePdf.mock.calls[0][0];
    expect(order).toHaveLength(10);
    expect(title).toBe('猫');
    expect(infoFrom).toBe('f1');
    expect($('verifyResult').className).toBe('bm-verify ok');
    expect($('verifyResult').textContent).toContain('10 頁すべてが、元の頁と大きさ・文字情報・画像まで一致しています');
    expect($('verifyResult').textContent).toContain('本の頁番号と一致');
    expect($('verifyResult').textContent).toContain('タイトル: 猫');
    expect($('downloadBtn').disabled).toBe(false);

    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    $('downloadBtn').click();
    expect(click).toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalled();

    // 並びが変わったら、結合した PDF は捨てる（保存し終える前でも、保存は続ける）。
    change(fileItem('猫_表紙.pdf').querySelector('select'), 'front');
    expect($('downloadBtn').disabled).toBe(true);
    expect($('verifyResult').hidden).toBe(true);
    await flush();
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('「猫.pdf」をダウンロードしました');
  });

  it('部ごとに頁番号が振り直されていれば分けて並べ、2 つ目からはまとまりの番号を付ける（頁ラベルも）', async () => {
    drop([
      file('本_1.pdf', pdf([page('a1', 1), page('a2', 2), page('a3', 3), page('a4', 4)])),
      file('本_2.pdf', pdf([page('a5', 5), page('a6', 6), page('b1', 1), page('b2', 2), page('b3', 3)])), // 第 2 部の始まりをまたぐ
      file('本_3.pdf', pdf([page('b5', 5), page('b6', 6)])),
    ]);
    await settled(3);

    expect(gridLabels()).toEqual([
      ...[1, 2, 3, 4, 5, 6].map((n) => `1-${n} 頁`),
      '2-1 頁',
      '2-2 頁',
      '2-3 頁',
      '-2-4 頁',
      '2-5 頁',
      '2-6 頁',
    ]);
    expect($('problems').textContent).toContain('2-4 頁が見つかりません');
    expect($('problems').textContent).toContain('（1-1〜1-6 頁・2-1〜2-6 頁）');
    // ファイルの一覧の要約にも、並びの確認と同じ番号（まとまりの番号つき）を出す。
    expect(fileItem('本_2.pdf').querySelector('.hint').textContent).toBe('本文(頁番号: 1-5, 1-6, 2-1, 2-2, 2-3)');

    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect(mocks.mergePdf.mock.calls[0][0].labels).toContainEqual({ start: 6, style: 'D', prefix: '2-', first: 1 });
    expect($('verifyResult').className).toBe('bm-verify ok');
    expect($('verifyResult').textContent).toContain('頁ラベル（ビューアーに出る頁番号）: 本の頁番号と一致');
  });

  it('iPhone では、共有シートに渡せない大きさの PDF は、ダウンロードに保存し、そう記録に残す', async () => {
    const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    );
    Object.assign(navigator, { share: vi.fn().mockResolvedValue(undefined), canShare: () => true });
    // 結合した PDF が 300 MB あったことにする（中身は小さな偽物のまま）。
    const merge = mocks.mergePdf.getMockImplementation();
    mocks.mergePdf.mockImplementation(async (options) => ({ ...(await merge(options)), size: 300 * 1024 * 1024 }));
    await addBook();
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('downloadBtn').disabled).toBe(false));

    $('downloadBtn').click();
    await flush();
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('「猫.pdf」を保存します（300.0 MB）');
    expect($('logText').textContent).toContain('大きいので、共有シートではなく、ダウンロード（既定のダウンロードフォルダ）に保存します');
    expect(navigator.share).not.toHaveBeenCalled();
    expect($('logText').textContent).toContain('「猫.pdf」をダウンロードしました');
    userAgent.mockRestore();
    delete navigator.share;
    delete navigator.canShare;
  });

  it('保存領域があれば、読み込んだ中身はそこに置いてメモリから手放し、結合した PDF もそこへ書き出す', async () => {
    const stash = await fakeStash();
    await addBook();
    expect([...stash.files.keys()].sort()).toEqual(['f1.pdf', 'f2.pdf', 'f3.pdf']);
    // 調べるときは、置いたものから読む（元のファイルは読み直さない）。
    expect(stash.reads.sort()).toEqual(['f1.pdf', 'f2.pdf', 'f3.pdf']);
    change(fileItem('猫_表紙.pdf').querySelector('select'), 'split');
    stash.reads.length = 0;

    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));

    expect(mocks.mergePdf).not.toHaveBeenCalled();
    expect(stash.reads.sort()).toEqual(['f1.pdf', 'f2.pdf', 'f3.pdf']);
    expect(stash.files.has('merged-1.pdf')).toBe(true);
    // 検証では、読んだ中身をそのまま pdf.js へ渡す（写しを作らない）。
    expect(mocks.openOptions.at(-1)).toEqual({ transfer: true });
    expect($('verifyResult').className).toBe('bm-verify ok');
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('保存領域に書き出し');

    // 保存するのは、保存領域のファイル。
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    $('downloadBtn').click();
    expect(click).toHaveBeenCalled();
    expect(URL.createObjectURL.mock.calls.at(-1)[0].size).toBe(stash.files.get('merged-1.pdf').length);

    // 結合し直すときは別の名前で書き（保存中のものを書き換えない）、書き終えたら前のものを消す。
    change(fileItem('猫_表紙.pdf').querySelector('select'), 'front');
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect(stash.files.has('merged-2.pdf')).toBe(true);
    expect(stash.files.has('merged-1.pdf')).toBe(false);

    // 外したファイルは、置いたものも消す。
    fileItem('猫_偶数.pdf').querySelector('.danger').click();
    expect(stash.removed).toContain('f2.pdf');
  });

  it('保存領域を使えなければ、その理由を記録に出し、Blob にしてページの外に置く', async () => {
    mocks.openStash.mockRejectedValue(new Error('Context not access storage'));
    vi.resetModules();
    installPage();
    await import('../src/pdf-book-merger/main.js');
    await mocks.prepare();
    drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);

    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect(mocks.writeMergedPdf).toHaveBeenCalled();
    expect(mocks.mergePdf).not.toHaveBeenCalled();
    // 検証では、読んだ中身をそのまま pdf.js へ渡す（写しを作らない）。
    expect(mocks.openOptions.at(-1)).toEqual({ transfer: true });
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    const text = $('logText').textContent;
    // 1 度だけ出す。
    expect(text.split('読み込んだ PDF は').length).toBe(2);
    expect(text).toContain('読み込んだ PDF は Blob にしてページの外に置きます（保存領域を使えない: Context not access storage）');
    expect(text).toContain('結合を始めます（2 ファイル・8 頁、結合した PDF は Blob にしてページの外に置きます（保存領域を使えない: Context not access storage）、');
    expect(text).toContain('Blob に書き出し');
    expect(text).toContain('検証: pdf.js で開きました');
    // 検証では、1 頁読むたびに pdf.js の文書に溜めたもの（書体など）を捨てる。
    expect(mocks.cleanups).toBe(8);
    // 検証を終えたら、pdf.js の worker ごと止めて、結合した PDF の写しを返す。
    expect(mocks.releasePdfWorker).toHaveBeenCalledTimes(1);
    expect(text).toContain('検証: pdf.js の worker を止めて、結合した PDF の写しを手放しました');

    // 保存するのは、その Blob。
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    $('downloadBtn').click();
    expect(click).toHaveBeenCalled();
    expect(URL.createObjectURL.mock.calls.at(-1)[0].size).toBeGreaterThan(0);
  });

  it('保存領域の代わりも使えなければ（テストの偽物だけ）、メモリに持つと記録に出す', async () => {
    // ほかに開いている文書があれば、worker は止めない（記録にも出さない）。
    mocks.releasePdfWorker.mockReturnValue(false);
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await settled(1);
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('読み込んだ PDF はメモリに持ちます');
    expect($('logText').textContent).not.toContain('worker を止めて');
    expect($('logText').textContent).toContain('メモリの上で');
  });

  it('処理している間だけ記録を残し、途中でページが落ちたら、次に開いたときに前回の記録を出す', async () => {
    const kept = () =>
      Object.keys(localStorage)
        .filter((key) => key.startsWith('pdf-book-merger:log'))
        .map((key) => JSON.parse(localStorage.getItem(key)).lines);
    // 処理を終えたら、残した記録は消す（裏に回したタブが片付けられても「落ちた」と出さない）。
    drop([file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(1);
    expect(kept()).toEqual([]);

    // 調べている途中で止めておく。
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const render = mocks.renderPageImage.getMockImplementation();
    mocks.renderPageImage.mockImplementation(async (doc, index, ...rest) => {
      if (doc.spec.pages[index].id === 'o3') await gate;
      return render(doc, index, ...rest);
    });
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await vi.waitFor(() =>
      expect(kept().some((lines) => lines.some((line) => line.includes('「猫_奇数.pdf」の文字情報を読みました')))).toBe(true)
    );

    // 落ちた（pagehide が来ないまま、開き直した）。
    vi.resetModules();
    installPage();
    await import('../src/pdf-book-merger/main.js');
    await mocks.prepare();
    await vi.waitFor(() => expect($('message').textContent).toContain('前回は処理の途中でページが終わったようです'));
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('── 前回、途中でページが終わる前の記録 ──');
    expect($('logText').textContent).toContain('「猫_奇数.pdf」の文字情報を読みました');
    // 落ちる前のページの仕事を終わらせる（終えたら、その記録も消える）。
    release();
    await vi.waitFor(() => {
      expect(mocks.renderPageImage.mock.calls.some(([doc, index]) => doc.spec.pages[index].id === 'o7')).toBe(true);
      expect(kept()).toEqual([]);
    });
    await flush();
  });

  it('保存している間も記録を残し、終えたら消す', async () => {
    drop([file('猫_奇数.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('downloadBtn').disabled).toBe(false));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      // 保存している最中に残っている。
      expect(Object.keys(localStorage).some((key) => key.startsWith('pdf-book-merger:log'))).toBe(true);
    });
    $('downloadBtn').click();
    await vi.waitFor(() => expect(click).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(Object.keys(localStorage).some((key) => key.startsWith('pdf-book-merger:log'))).toBe(false)
    );
    await vi.waitFor(() => expect($('progress').hidden).toBe(true));
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).toContain('「猫.pdf」を保存します（');
    await flush(); // 開いた記録の toggle（あとから届く）を、テストの間に受ける
  });

  it('保存領域に置けなかったファイルはメモリに持ち、結合した PDF を書けなければメモリの上で結合し直す', async () => {
    const stash = await fakeStash();
    stash.failPut.add('f2.pdf');
    await addBook();
    expect([...stash.files.keys()].sort()).toEqual(['f1.pdf', 'f3.pdf']);
    stash.failWrite = true;

    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));

    expect(mocks.writeMergedPdf).toHaveBeenCalled();
    expect(mocks.mergePdf).toHaveBeenCalled();
    expect(mocks.openOptions.at(-1)).toEqual({ transfer: false });
    expect($('verifyResult').className).toBe('bm-verify ok');
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    const text = $('logText').textContent;
    expect(text).toContain('「猫_偶数.pdf」を保存領域に置けなかったので、メモリに持ちます（quota）');
    expect(text).toContain('結合した PDF を保存領域に書けなかったので、メモリの上で結合し直します（quota）');
    expect(text).toContain('メモリの上で');
    // 書きかけは消す。
    expect(stash.removed).toContain('merged-1.pdf');

    // 書き口を開けなかったときも、メモリの上で結合し直す。
    stash.failWrite = false;
    stash.failOpen = true;
    mocks.mergePdf.mockClear();
    change(fileItem('猫_表紙.pdf').querySelector('select'), 'front');
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect(mocks.mergePdf).toHaveBeenCalled();
  });

  it('保存領域に書き出す結合が、書く以外のことで失敗したら、その理由を出す（メモリの上でやり直さない）', async () => {
    await fakeStash();
    await addBook();
    mocks.writeMergedPdf.mockRejectedValue(new Error('「猫_奇数.pdf」は暗号化（パスワード保護）されているため結合できません。'));

    const stash = await mocks.openStash();
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('message').textContent).toContain('暗号化'));
    expect(mocks.mergePdf).not.toHaveBeenCalled();
    // 書きかけは閉じて消す（書き口を開いたままにすると、次の結合で開けない）。
    expect(stash.removed).toContain('merged-1.pdf');
  });

  it('保存領域に置いている間に外したファイルや、調べられなかったファイルは、置いたものを消す', async () => {
    const stash = await fakeStash();
    let release;
    stash.put.mockImplementationOnce(async (name, bytes) => {
      await new Promise((done) => (release = done));
      stash.files.set(name, bytes.slice());
    });
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    fileItem('猫_奇数.pdf').querySelector('.danger').click();
    release();
    await vi.waitFor(() => expect(stash.removed).toContain('f1.pdf'));
    expect(stash.files.size).toBe(0);

    drop([file('壊れた.pdf', encoder.encode('not a pdf'))]);
    await settled(1);
    expect(fileItem('壊れた.pdf').classList.contains('error')).toBe(true);
    expect(stash.removed).toContain('f2.pdf');
    expect(stash.files.size).toBe(0);
  });

  it('置いたものを読んでいる間に外したファイルは、読み終えても中身を持たず、読めなくても知らせない', async () => {
    const stash = await fakeStash();
    for (const stale of [true, false]) {
      let release;
      stash.readGate = new Promise((resolve) => (release = resolve));
      stash.readStale = stale;
      const name = stale ? '猫_奇数.pdf' : '猫_偶数.pdf';
      drop([file(name, pdf(stale ? ODD : EVEN))]);
      await vi.waitFor(() => expect(stash.reads).toHaveLength(stale ? 1 : 2));
      fileItem(name).querySelector('.danger').click();
      release();
      await vi.waitFor(() => expect(document.querySelectorAll('#fileList .bm-file')).toHaveLength(0));
      // 順番待ちが空になるまで待つ（テストを終えたあとに画面へ書かないように）。
      await vi.waitFor(() => expect($('progress').hidden).toBe(true));
    }
    stash.readGate = null;
    $('logBox').open = true;
    $('logBox').dispatchEvent(new Event('toggle'));
    expect($('logText').textContent).not.toContain('調べられませんでした');
    expect(mocks.findScanImages).not.toHaveBeenCalled();
    await flush(); // 開いた記録の toggle（あとから届く）を、テストの間に受ける
  });

  it('あとからの OCR で置いたものを読んでいる間に外したファイルは、中身を持たない', async () => {
    const stash = await fakeStash();
    drop([file('猫_表紙.pdf', pdf(ODD))]);
    await settled(1);
    let release;
    stash.readGate = new Promise((resolve) => (release = resolve));
    stash.readStale = true;
    stash.reads.length = 0;
    readNumbers('猫_表紙.pdf');
    await vi.waitFor(() => expect(stash.reads).toHaveLength(1));
    fileItem('猫_表紙.pdf').querySelector('.danger').click();
    release();
    await vi.waitFor(() => expect($('progress').hidden).toBe(true));
    // 調べ直さない（外したので）。
    expect(mocks.findScanImages).toHaveBeenCalledTimes(1);
    expect(mocks.renderMargins).not.toHaveBeenCalled();
  });

  it('保存領域に置いたファイルも、拡大表示とあとからの OCR では、置いたものから読む', async () => {
    const stash = await fakeStash();
    drop([file('猫_表紙.pdf', pdf(ODD)), file('猫_偶数.pdf', pdf(EVEN))]);
    await settled(2);
    stash.reads.length = 0;

    readNumbers('猫_表紙.pdf');
    await vi.waitFor(() => expect(mocks.renderMargins).toHaveBeenCalled());
    await vi.waitFor(() => expect(fileItem('猫_表紙.pdf').textContent).not.toContain('余白を読み取り中'));
    // 頁の JPEG は残していないので、置いたものを 1 度だけ読んで調べ直す（PDF を
    // 開くのにも同じものを使う）。（名前の順に足すので、猫_表紙.pdf は 2 つ目の f2）
    expect(stash.reads).toEqual(['f2.pdf']);
    expect(mocks.findScanImages).toHaveBeenCalledTimes(3);

    document.querySelector('#pageGrid [data-page-key="f1:0"] .bm-thumb').click();
    await vi.waitFor(() => expect(stash.reads).toContain('f1.pdf'));
  });

  it('問題が残っていれば確かめてから結合し、食い違いは頁ごとに挙げる', async () => {
    drop([file('猫_奇数.pdf', pdf(ODD))]);
    await settled(1);
    // 結合の途中で頁が化けた、という偽物。
    mocks.mergePdf.mockImplementation(async ({ sources, order, title }) => {
      const source = await sourcePages(sources, order);
      const pages = source.map((p, i) => ({ ...p, noText: true, corrupt: i === 0 }));
      // タイトルも書き込めていない。
      return { bytes: pdf(pages, { title: '', labels: null }), digests: source.map((p) => `d-${p.id}`) };
    });

    window.confirm.mockReturnValueOnce(false);
    $('mergeBtn').click();
    await flush();
    expect(window.confirm.mock.calls[0][0]).toContain('頁が見つかりません');
    expect(mocks.mergePdf).not.toHaveBeenCalled();

    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect($('verifyResult').className).toBe('bm-verify ng');
    expect($('verifyResult').textContent).toContain('検証で食い違いが見つかりました（4 頁）');
    expect($('verifyResult').textContent).toContain('タイトル: （なし）');
    expect($('verifyResult').textContent).toContain('文字情報（検索できる文字）が失われています');
    expect($('verifyResult').textContent).toContain('1 枚目（1 頁）: 文字情報（検索できる文字）が失われています・画像・描く中身が元の頁と違います');
    expect($('verifyResult').textContent).toContain('書き込みを確かめられませんでした');
  });

  it('結合している間に並びが変わったら、その結果は使わない（ファイルを外しても壊れない）', async () => {
    await addBook();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const answer = mocks.mergePdf.getMockImplementation();
    mocks.mergePdf.mockImplementationOnce(async (args) => {
      await gate;
      return answer(args);
    });

    $('mergeBtn').click();
    await flush();
    fileItem('猫_表紙.pdf').querySelector('button[aria-label="このファイルを削除"]').click();
    release();

    await vi.waitFor(() => expect($('message').textContent).toContain('結合している間に並びか名前が変わりました'));
    expect($('downloadBtn').disabled).toBe(true);
    expect($('verifyResult').hidden).toBe(true);
    expect($('mergeBtn').disabled).toBe(false);

    // もう一度押せば、いまの並びで結合する。
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect(mocks.mergePdf.mock.calls[1][0].order).toHaveLength(8);
    expect($('downloadBtn').disabled).toBe(false);
  });

  it('結合する中身が変わらない操作や裏の処理では、結合した PDF を捨てない', async () => {
    await addBook();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const answer = mocks.mergePdf.getMockImplementation();
    mocks.mergePdf.mockImplementationOnce(async (args) => {
      await gate;
      return answer(args);
    });

    $('mergeBtn').click();
    await flush();
    // 本文のファイルは頁番号で並ぶので、一覧で動かしても本の並びは変わらない。
    menuButton('猫_奇数.pdf', '後ろへ').click();
    release();

    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect($('message').textContent).toBe('');
    expect($('downloadBtn').disabled).toBe(false);
  });

  it('提案する名前が変わったら、結合した PDF は捨てる（古い名前で保存しない）', async () => {
    await addBook();
    $('mergeBtn').click();
    await vi.waitFor(() => expect($('downloadBtn').disabled).toBe(false));
    expect($('outputName').value).toBe('猫.pdf');

    // 読めないファイルを足すと、並びは変わらず、提案する名前だけが変わる。
    drop([file('犬_奇数.pdf', encoder.encode('not a pdf'))]);
    await settled(4);

    expect($('outputName').value).not.toBe('猫.pdf');
    expect($('downloadBtn').disabled).toBe(true);
  });

  it('結合している間の拡大表示は、縮小画像だけを出す（PDF を開き直さない）', async () => {
    await addBook();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const answer = mocks.mergePdf.getMockImplementation();
    mocks.mergePdf.mockImplementationOnce(async (args) => {
      await gate;
      return answer(args);
    });

    $('mergeBtn').click();
    await flush();
    document.querySelector('#pageGrid .bm-thumb').click();
    await flush();
    expect($('previewDialog').open).toBe(true);
    expect(mocks.renderPreview).not.toHaveBeenCalled();

    release();
    await vi.waitFor(() => expect($('downloadBtn').disabled).toBe(false));
    // 開いたままの拡大表示は、結合が済んだら大きく描き直す。
    await vi.waitFor(() => expect(mocks.renderPreview).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect($('previewImage').src).toBe('blob:preview'));
    $('previewCloseBtn').click();
    // 結合が済めば、また大きく描く。
    document.querySelector('#pageGrid .bm-thumb').click();
    await vi.waitFor(() => expect(mocks.renderPreview).toHaveBeenCalledTimes(2));
  });

  it('検証で読めない頁があっても、結合した PDF は閉じる', async () => {
    await addBook();
    const answer = mocks.mergePdf.getMockImplementation();
    mocks.mergePdf.mockImplementationOnce(async (args) => {
      const result = await answer(args);
      const spec = specOf(result.bytes);
      spec.pages[3].broken = '読めない頁';
      return { ...result, bytes: pdf(spec.pages, { title: spec.title, labels: spec.labels }) };
    });

    $('mergeBtn').click();

    await vi.waitFor(() => expect($('message').textContent).toContain('4 頁目を検証できませんでした'));
    expect(mocks.closePdf.mock.calls.some(([doc]) => doc?.spec?.title === '猫')).toBe(true);
    expect($('downloadBtn').disabled).toBe(true);
  });

  it('結合に失敗したら理由を出す', async () => {
    await addBook();
    mocks.mergePdf.mockRejectedValue(new Error('「猫_奇数.pdf」は暗号化（パスワード保護）されているため結合できません。'));

    $('mergeBtn').click();

    await vi.waitFor(() => expect($('message').textContent).toContain('暗号化'));
    expect($('mergeBtn').disabled).toBe(false);
  });

  it('結合した PDF はダウンロードするだけで、Drive へ保存するボタンは無い', () => {
    expect($('saveDriveBtn')).toBeNull();
    expect(document.querySelector('portal-save-dialogs')).toBeNull();
  });
});
