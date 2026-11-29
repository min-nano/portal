// @vitest-environment jsdom
//
// PDF 分割ツールの画面（main.js）。PDF の読み取り・書き出しは偽物にして、画面の流れ（選ぶ → 分け方の
// 提案 → 境目を直す → 分けて検証する → 保存）を確かめる。分ける位置の決め方そのもの（split.js）・
// 頁ラベルの戻し方（labels.js）・ZIP（zip.js）・書き出し（merge.js）は、それぞれのテストで確かめる。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * 偽の PDF（%PDF- のあとに頁の仕様の JSON）。頁は {id, lines?:[文字, y, h][], outline?, jpeg?, textError?}。
 * labels は頁ラベル（pdf.js の getPageLabels）。
 */
function pdf(pages, extra = {}) {
  return encoder.encode(`%PDF-${JSON.stringify({ pages, ...extra })}`);
}
const specOf = (bytes) => JSON.parse(decoder.decode(bytes).slice('%PDF-'.length));

/** 本文の頁（行の多い頁）。 */
const body = (id, extra = {}) => ({
  id,
  lines: Array.from({ length: 12 }, (_, k) => [`本文の行です。${id} の ${k} 行目。`, 0.2 + k * 0.05, 0.012]),
  ...extra,
});
/** 章の扉（見出しの行だけの頁）。 */
const door = (id, title) => ({ id, lines: [[title, 0.4, 0.03]] });

const mocks = vi.hoisted(() => ({
  pickFile: vi.fn(),
  downloadDriveFile: vi.fn(),
  savePdf: vi.fn(),
  saveMethod: vi.fn(),
  isMobile: vi.fn(),
  renderPreview: vi.fn(),
  writeMergedPdfs: vi.fn(),
  pageDigests: vi.fn(),
  closePdf: vi.fn(),
  zipError: null,
  openOptions: null,
  textGate: null,
  prepare: null,
}));

vi.mock('../src/page-start.js', () => ({
  startPage: ({ prepare }) => {
    mocks.prepare = prepare;
  },
}));
vi.mock('../src/drive-picker.js', () => ({ pickFile: (...args) => mocks.pickFile(...args) }));
vi.mock('../src/pdf-book-merger/drive-download.js', () => ({
  downloadDriveFile: (...args) => mocks.downloadDriveFile(...args),
}));
vi.mock('../src/pdf-book-merger/save-file.js', () => ({
  savePdf: (...args) => mocks.savePdf(...args),
  saveMethod: (...args) => mocks.saveMethod(...args),
  isMobile: (...args) => mocks.isMobile(...args),
}));
vi.mock('../src/pdf-book-merger/scan-images.js', () => ({
  findScanImages: async (bytes) => ({
    scans: specOf(bytes).pages.map((page) => (page.jpeg ? { images: [{ jpeg: new Uint8Array(page.jpeg) }] } : null)),
  }),
}));
vi.mock('../src/pdf-book-merger/pdf-source.js', () => ({
  openPdf: async (bytes, options) => {
    const spec = specOf(bytes);
    if (spec.unreadable) throw new Error('壊れています');
    mocks.openOptions = options;
    return {
      spec,
      numPages: spec.pages.length,
      getPageLabels: async () => {
        if (spec.labelsError) throw new Error('頁ラベルを読めない');
        return spec.labels ?? null;
      },
    };
  },
  closePdf: (...args) => mocks.closePdf(...args),
  fontReleases: async (doc) => doc.spec.fontReleases ?? 0,
  readOutline: async (doc) => {
    if (doc.spec.outlineError) throw new Error('しおりを読めない');
    return new Map(doc.spec.pages.flatMap((page, index) => (page.outline ? [[index, page.outline]] : [])));
  },
  readPageText: async (doc, index) => {
    const page = doc.spec.pages[index];
    if (page.wait) await mocks.textGate;
    if (page.textError) throw new Error('読めない頁');
    return { items: (page.lines ?? []).map(([text, y, h]) => ({ text, x0: 0.1, x1: 0.9, y, h })) };
  },
  renderPreview: (...args) => mocks.renderPreview(...args),
}));
vi.mock('../src/pdf-book-splitter/zip.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    zipBlob: (...args) => {
      if (mocks.zipError) throw new Error(mocks.zipError);
      return actual.zipBlob(...args);
    },
  };
});
vi.mock('../src/pdf-book-merger/merge.js', () => ({
  writeMergedPdfs: (...args) => mocks.writeMergedPdfs(...args),
  pageDigests: (...args) => mocks.pageDigests(...args),
}));

const SRC = resolve(__dirname, '../src/pdf-book-splitter');

function installPage() {
  const pageHtml = readFileSync(resolve(SRC, 'page.html'), 'utf8');
  const overlay = readFileSync(resolve(SRC, 'overlay.html'), 'utf8');
  document.body.innerHTML = `<div id="app">${pageHtml}</div>${overlay}`;
}

const $ = (id) => document.getElementById(id);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function choose(name, bytes, input = $('localInput')) {
  const file = new File([bytes], name, { type: 'application/pdf' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
}

/** 読み終えて、分け方が出るまで待つ。 */
async function opened() {
  await vi.waitFor(() => expect($('planSection').hidden).toBe(false));
}

const partItems = () => [...$('plan').querySelectorAll('.bs-part')];
const partNames = () => partItems().map((item) => item.querySelector('.bs-part-name').textContent);
const selectPart = (k) => partItems()[k].querySelector('.bs-part-select').click();
const editorButton = (label) => $('plan').querySelector(`button[aria-label="${label}"]`);
const edgeReason = (edge) => $('plan').querySelector(`[data-edge="${edge}"] .bs-edge-reason`).textContent;
const marker = (edge) => $('plan').querySelector(`[data-edge="${edge}"] .bs-cut-marker`);
const press = (target, key) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
const logText = () => {
  $('logBox').open = true;
  $('logBox').dispatchEvent(new Event('toggle'));
  return $('logText').textContent;
};

function change(input, value) {
  input.value = value;
  input.dispatchEvent(new Event('change'));
}

/** 章の扉が 3 つある本（12 頁）。頁ラベルは前付けがローマ数字、本文が算用数字。 */
function book() {
  return pdf(
    [
      door('c', '書名'),
      body('i1'),
      door('p1', '第1章 総論'),
      body('p2'),
      body('p3'),
      body('p4'),
      door('p5', '第2章 壁'),
      body('p6'),
      body('p7'),
      door('p8', '第3章 床'),
      body('p9'),
      body('p10'),
    ],
    { labels: ['表紙', 'i', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] }
  );
}

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  mocks.zipError = null;
  mocks.textGate = null;
  for (const mock of Object.values(mocks)) if (typeof mock === 'function') mock.mockReset?.();
  mocks.savePdf.mockResolvedValue('downloaded');
  mocks.saveMethod.mockReturnValue('download');
  mocks.isMobile.mockReturnValue(false);
  mocks.closePdf.mockResolvedValue(undefined);
  mocks.renderPreview.mockImplementation(async (doc, index, { longSide } = {}) => `blob:${doc.spec.pages[index].id}${longSide ? '-thumb' : ''}`);
  // 分けたファイルの偽物: 頁の id と頁ラベルの範囲・タイトルを JSON にして、2 つに分けて書く。
  mocks.writeMergedPdfs.mockImplementation(async ({ sources, parts, onProgress }) => {
    const spec = specOf(await sources.get('source').load());
    const results = [];
    for (const part of parts) {
      const bytes = encoder.encode(
        JSON.stringify({ pages: part.order.map((item) => spec.pages[item.pageIndex].id), labels: part.labels, title: part.title })
      );
      await part.write(bytes.slice(0, 5));
      await part.write(bytes.slice(5));
      results.push({ size: bytes.length, digests: part.order.map((item) => `d-${spec.pages[item.pageIndex].id}`) });
      onProgress?.(results.length, parts.length);
    }
    return results;
  });
  mocks.pageDigests.mockImplementation(async (bytes) => JSON.parse(decoder.decode(bytes)).pages.map((id) => `d-${id}`));
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
  installPage();
  await import('../src/pdf-book-splitter/main.js');
  await mocks.prepare();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('分ける PDF を読む', () => {
  it('選んだ PDF の頁を読み、上限（既定 40 MB）に収まれば 1 ファイルにまとめる', async () => {
    expect($('limitMegabytes').value).toBe('40');
    expect($('limitPages').value).toBe('');
    choose('本.pdf', book());
    await opened();
    expect($('sourceInfo').textContent).toMatch(/^「本\.pdf」: 12 頁・0\.0 MB$/);
    expect($('outputName').value).toBe('本.pdf');
    expect($('planNote').textContent).toBe(
      '1 ファイルにまとめます（上限に収まります）。下の一覧でファイルを選ぶと、その始まりと終わりを前後の頁を見ながら動かせます。'
    );
    expect(partNames()).toEqual(['本.pdf: 表紙〜10 頁（12 頁・約 0.0 MB）']);
    expect(logText()).toContain('「本.pdf」を調べました（12 頁、しおり 0、見出し 3 頁、柱 0 頁、頁ラベル あり');
    // 最初の頁の縮小画像。
    await flush();
    expect(partItems()[0].querySelector('.bs-part-thumb').src).toBe('blob:c-thumb');
  });

  it('上限を超えたら、確からしい区切り（章の見出し）で分け、区切りの名前を添える', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    // 表紙・前付けは、最初の章とは別のファイルにする。
    expect(partNames()).toEqual([
      '本_1.pdf: 表紙〜i（2 頁・約 0.0 MB）',
      '本_2_第1章 総論.pdf: 1 頁〜4 頁（4 頁・約 0.0 MB・見出し「第1章 総論」から）',
      '本_3_第2章 壁.pdf: 5 頁〜7 頁（3 頁・約 0.0 MB・見出し「第2章 壁」から）',
      '本_4_第3章 床.pdf: 8 頁〜10 頁（3 頁・約 0.0 MB・見出し「第3章 床」から）',
    ]);
    expect($('planNote').textContent).toMatch(/^4 ファイルに分けます（上限を超えるので、確からしい区切りから順に）。/);
    // 上限に対する大きさの棒（大きさと頁の数のうち、上限に近い方。ここでは頁の数）。
    expect(partItems()[0].querySelector('.bs-part-bar').title).toBe('上限の 40%');
    expect(partItems()[1].querySelector('.bs-part-bar > span').style.width).toBe('80%');
    expect(partItems().some((item) => item.classList.contains('warn'))).toBe(false);
    // 上限は覚えておく。
    expect(JSON.parse(localStorage.getItem('pdf-book-splitter:limits'))).toEqual({ megabytes: 40, pages: 5 });
  });

  it('スキャンの頁の大きさは JPEG の大きさから見積もる', async () => {
    const big = 30 * 1024 * 1024;
    choose('本.pdf', pdf([body('a', { jpeg: big }), body('b', { jpeg: big }), body('c', { outline: '付録' })]));
    await opened();
    // 区切り（しおり）で分けても上限を超えるので、大きさで分ける。
    expect(partNames()).toEqual(['本_1.pdf: 1 枚目（1 頁・約 30.0 MB）', '本_2.pdf: 2 枚目〜3 枚目（2 頁・約 30.0 MB）']);
    expect(partItems()[0].querySelector('.bs-part-bar').title).toBe('上限の 75%');
  });

  it('PDF でないもの・読めない PDF は知らせる。文字情報を読めない頁は、文字の無い頁として続ける', async () => {
    choose('メモ.pdf', encoder.encode('hello'));
    await vi.waitFor(() => expect($('message').textContent).toBe('「メモ.pdf」を読めませんでした（PDF ファイルではありません。）。'));
    expect($('progress').hidden).toBe(true);
    choose('壊れた.pdf', pdf([body('a')], { unreadable: true }));
    await vi.waitFor(() => expect($('message').textContent).toBe('「壊れた.pdf」を読めませんでした（壊れています）。'));
    choose('本.pdf', pdf([body('a'), { id: 'b', textError: true }]));
    await opened();
    expect(logText()).toContain('2 頁目の文字情報を読めませんでした（読めない頁）');
    expect(partNames()).toEqual(['本.pdf: 1 枚目〜2 枚目（2 頁・約 0.0 MB）']);
    // PDF でないファイルを選んだら知らせる。
    const text = new File(['x'], 'memo.txt', { type: 'text/plain' });
    Object.defineProperty($('localInput'), 'files', { value: [text], configurable: true });
    $('localInput').dispatchEvent(new Event('change'));
    expect($('message').textContent).toBe('PDF ファイルを選んでください。');
  });

  it('選び直したら、前の PDF を閉じて、その分け方を捨てる（読んでいる途中なら、その結果も）', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    selectPart(1);
    editorButton('この境目で分けるのをやめて、前のファイルとまとめる').click();
    expect($('autoBtn').hidden).toBe(false);
    choose('別の本.pdf', pdf([body('x')]));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('「別の本.pdf」'));
    expect(mocks.closePdf).toHaveBeenCalledTimes(1);
    expect($('autoBtn').hidden).toBe(true);
    expect(partNames()).toEqual(['別の本.pdf: 1 枚目（1 頁・約 0.0 MB）']);
    // 読んでいる途中で選び直すと、前の読み取りは捨てる。
    const slow = new File([book()], '遅い.pdf', { type: 'application/pdf' });
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const original = slow.arrayBuffer.bind(slow);
    slow.arrayBuffer = async () => {
      await gate;
      return original();
    };
    Object.defineProperty($('localInput'), 'files', { value: [slow], configurable: true });
    $('localInput').dispatchEvent(new Event('change'));
    choose('速い.pdf', pdf([body('y')]));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('「速い.pdf」'));
    release();
    await flush();
    await flush();
    expect($('sourceInfo').textContent).toContain('「速い.pdf」');
  });

  it('pdf.js が読み直すときは、Blob に置いた中身から読む。頁ラベル・しおりを読めなくても続ける・知らせる', async () => {
    const bytes = book();
    choose('本.pdf', bytes);
    await opened();
    expect(mocks.openOptions.transfer).toBe(true);
    expect((await mocks.openOptions.reload()).length).toBe(bytes.length);
    choose('ラベル.pdf', pdf([body('a')], { labelsError: true, fontReleases: 3 }));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('ラベル.pdf'));
    expect(logText()).toContain('頁ラベル なし、頁ごとに書体が違うので、読んだ書体を 3 回手放しました');
    // 開いてから読めなくなったら、開いた PDF を閉じる（前の PDF と、読みかけの PDF の 2 つ）。
    mocks.closePdf.mockClear();
    choose('しおり.pdf', pdf([body('a')], { outlineError: true }));
    await vi.waitFor(() => expect($('message').textContent).toBe('「しおり.pdf」を読めませんでした（しおりを読めない）。'));
    expect(mocks.closePdf).toHaveBeenCalledTimes(2);
    expect(mocks.closePdf.mock.calls[1][0].spec.outlineError).toBe(true);
  });

  it('文字情報を読んでいる途中に選び直したら、読んだものは閉じて捨てる', async () => {
    let release;
    mocks.textGate = new Promise((resolve) => (release = resolve));
    choose('遅い本.pdf', pdf([body('a', { wait: true }), body('b')]));
    await flush();
    await flush();
    choose('速い本.pdf', pdf([body('x')]));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('速い本'));
    mocks.closePdf.mockClear();
    release();
    await vi.waitFor(() => expect(mocks.closePdf).toHaveBeenCalledTimes(1));
    expect($('sourceInfo').textContent).toContain('速い本');
    expect($('message').textContent).toBe('');
  });

  it('「ファイルを選ぶ」で、ファイルの選択を開く', () => {
    const click = vi.spyOn($('localInput'), 'click').mockImplementation(() => {});
    $('localBtn').click();
    expect(click).toHaveBeenCalled();
  });

  it('Drive の PDF は、PDF 分割ツールの API でトークンを受け取って読む', async () => {
    mocks.pickFile.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'd1', name: 'ドライブの本.pdf' });
    mocks.downloadDriveFile.mockImplementation(async (file, { onProgress }) => {
      onProgress(5, 10);
      return book();
    });
    $('driveBtn').click();
    await flush();
    expect(mocks.downloadDriveFile).not.toHaveBeenCalled();
    $('driveBtn').click();
    await opened();
    expect(mocks.downloadDriveFile.mock.calls[0][0]).toEqual({ id: 'd1', name: 'ドライブの本.pdf' });
    expect(mocks.downloadDriveFile.mock.calls[0][1].toolApi).toBe('/api/tools/pdf-book-splitter');
  });

  it('枠へドラッグ＆ドロップしても選べる', async () => {
    const zone = $('sourceSection');
    zone.dispatchEvent(Object.assign(new Event('dragover', { cancelable: true }), { dataTransfer: null }));
    expect(zone.classList.contains('dragging')).toBe(true);
    zone.dispatchEvent(new Event('dragleave'));
    expect(zone.classList.contains('dragging')).toBe(false);
    zone.dispatchEvent(Object.assign(new Event('drop', { cancelable: true }), { dataTransfer: { files: [] } }));
    const file = new File([book()], '落とした本.pdf', { type: 'application/pdf' });
    zone.dispatchEvent(Object.assign(new Event('drop', { cancelable: true }), { dataTransfer: { files: [file] } }));
    await opened();
    expect($('sourceInfo').textContent).toContain('「落とした本.pdf」');
  });
});

describe('分け方を直す', () => {
  it('ファイルを選ぶと始まりと終わりの帯が出て、境目を動かし、まとめ、2 つに分けられる', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    // 3 つ目のファイル（第2章）を選ぶ。
    selectPart(2);
    expect(partItems()[2].classList.contains('selected')).toBe(true);
    expect(partItems()[2].querySelector('.bs-part-select').getAttribute('aria-controls')).toBe('partEditorStart partEditorEnd');
    expect(partItems()[2].previousElementSibling.className).toBe('bs-part-editor before');
    expect(partItems()[2].nextElementSibling.className).toBe('bs-part-editor after');
    expect(edgeReason('始まり')).toBe('5 頁の前で分ける（見出し「第2章 壁」）');
    // 帯には、境目を動かせる範囲（前後のファイルが空にならない範囲）の頁を並べる。
    const strip = () => $('plan').querySelector('[data-edge="始まり"] .bs-edge-strip');
    expect([...strip().querySelectorAll('.bs-edge-page')].map((page) => page.textContent)).toEqual([
      '1 頁',
      '2 頁',
      '3 頁',
      '4 頁',
      '5 頁',
      '6 頁',
      '7 頁',
    ]);
    expect(['role', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext'].map((name) => marker('始まり').getAttribute(name))).toEqual([
      'slider',
      '3',
      '8',
      '6',
      '5 頁の前',
    ]);
    // 区切りの候補（▲）。今の境目のものは押せない印。
    const hints = () => [...strip().querySelectorAll('.bs-hint')].map((hint) => [hint.tagName, hint.getAttribute('aria-label')]);
    expect(hints()).toEqual([['SPAN', null]]);
    await flush();
    expect(strip().querySelector('.bs-edge-page img').src).toBe('blob:p1-thumb');
    // ✂ は矢印キーで 1 頁ずつ動かせる（ほかのキー・範囲の外へは動かない）。
    press(marker('始まり'), 'Enter');
    press(marker('始まり'), 'ArrowLeft');
    expect(edgeReason('始まり')).toBe('4 頁の前で分ける（手で決めた位置）');
    expect(document.activeElement).toBe(marker('始まり'));
    expect(logText()).toContain('5 頁の前で分けていたのを、4 頁の前にしました');
    expect($('autoBtn').hidden).toBe(false);
    // ▲ を押すと、その候補へ動かす。
    expect(hints()).toEqual([['BUTTON', '始まりを5 頁の前（見出し「第2章 壁」）へ動かす']]);
    editorButton('始まりを5 頁の前（見出し「第2章 壁」）へ動かす').click();
    expect(edgeReason('始まり')).toBe('5 頁の前で分ける（見出し「第2章 壁」）');
    // 前のファイルとまとめる・2 つに分ける（中の区切りのうち、いちばん確からしいもので）。
    editorButton('この境目で分けるのをやめて、前のファイルとまとめる').click();
    expect(partNames()).toHaveLength(3);
    expect(logText()).toContain('5 頁の前で分けるのをやめました');
    editorButton('このファイルの中の区切りの候補（無ければ真ん中）で 2 つに分ける').click();
    expect(partNames()).toHaveLength(4);
    expect(logText()).toContain('5 頁の前で分けます');
    // 次のファイルとまとめる。
    selectPart(0);
    expect($('plan').querySelector('[data-edge="始まり"]')).toBeNull();
    editorButton('この境目で分けるのをやめて、次のファイルとまとめる').click();
    expect(partNames()).toHaveLength(3);
    // 同じ行をもう一度押すと閉じる。
    selectPart(0);
    expect($('plan').querySelector('.bs-part-editor')).toBeNull();
    // 自動の提案に戻す。
    $('autoBtn').click();
    expect(partNames()).toHaveLength(4);
    expect(logText()).toContain('分ける位置を、自動の提案に戻しました');
  });

  it('描き直しても、変わらない行は外さない（押している途中の行の押下を、ブラウザに捨てさせない）', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    const removed = [];
    const observer = new MutationObserver((records) => records.forEach((record) => removed.push(...record.removedNodes)));
    observer.observe($('plan'), { childList: true });
    // 上限の欄から離れたときの描き直し（同じ値）。
    change($('limitPages'), '5');
    await flush();
    expect(removed).toEqual([]);
    // 選んだ行の前後に帯が入っても、ほかの行は外さない（選んだ行だけを作り直す）。
    selectPart(1);
    await flush();
    observer.disconnect();
    expect(removed.map((node) => node.dataset.key)).toEqual(['part:p2']);
  });

  it('✂ を左右にドラッグして動かす（帯の端では送り続ける。取り消せば戻す）。上の段を押しても動かす', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    selectPart(2);
    // 帯の頁は 7 枚（1 頁〜7 頁）。帯の幅 700px で、頁と頁の間は 100px ごと。
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 700, right: 700, top: 0 });
    onTestFinished(() => rect.mockRestore());
    const wait = () => new Promise((resolve) => setTimeout(resolve, 80));
    const pointer = (target, type, clientX) => target.dispatchEvent(new MouseEvent(type, { clientX, bubbles: true }));
    HTMLElement.prototype.setPointerCapture = () => {};
    const cut = () => $('plan').querySelector('[data-edge="始まり"] .bs-edge-page.cut').dataset.at;
    const grab = marker('始まり');
    pointer(grab, 'pointerdown', 400);
    expect(document.activeElement).toBe(grab);
    // 帯の端に指があれば、止めていても帯を送り続ける。
    pointer(grab, 'pointermove', 10);
    await wait();
    pointer(grab, 'pointermove', 695);
    await wait();
    pointer(grab, 'pointermove', 300);
    await wait();
    expect(cut()).toBe('5');
    // ドラッグの間は一覧を描き直さない。
    $('outputName').value = '本2.pdf';
    $('outputName').dispatchEvent(new Event('input'));
    expect(grab.isConnected).toBe(true);
    pointer(grab, 'pointerup', 300);
    expect(edgeReason('始まり')).toBe('4 頁の前で分ける（手で決めた位置）');
    // 元の位置で離したとき・取り消したとき・見失ったときは動かさない。
    pointer(marker('始まり'), 'pointerdown', 300);
    pointer(marker('始まり'), 'pointerup', 300);
    const other = marker('始まり');
    pointer(other, 'pointerdown', 300);
    pointer(other, 'pointermove', 400);
    expect(cut()).toBe('6');
    pointer(other, 'pointercancel', 400);
    expect(cut()).toBe('5');
    const lost = marker('始まり');
    pointer(lost, 'pointerdown', 300);
    pointer(lost, 'pointermove', 400);
    lost.dispatchEvent(new Event('lostpointercapture'));
    expect(edgeReason('始まり')).toBe('4 頁の前で分ける（手で決めた位置）');
    // 上の段を押すと、いちばん近い頁と頁の間へ（今の境目なら何もしない。範囲の外は端まで）。
    const rail = () => $('plan').querySelector('[data-edge="始まり"] .bs-edge-rail');
    pointer(rail(), 'click', 300);
    expect(edgeReason('始まり')).toBe('4 頁の前で分ける（手で決めた位置）');
    pointer(rail(), 'click', 5000);
    // 選んでいた頁（5 頁）は前のファイルに移るので、そのファイルの終わりの帯になる。
    expect(edgeReason('終わり')).toBe('7 頁の前で分ける（手で決めた位置）');
    marker('終わり').click();
    expect(edgeReason('終わり')).toBe('7 頁の前で分ける（手で決めた位置）');
  });

  it('選んだファイルの始まりを後ろへ動かしたら、選んだ頁も付いていく。節などの見出しの ▲ は薄くする', async () => {
    choose('本.pdf', pdf([body('a'), body('b'), door('s', 'Section 2 細目'), body('d'), door('e', '第2章 壁'), body('f')]));
    await opened();
    // 頁の数だけの上限（大きさの上限なし）。
    change($('limitMegabytes'), '');
    change($('limitPages'), '4');
    expect(partNames()).toHaveLength(2);
    expect(partItems()[0].querySelector('.bs-part-bar').title).toBe('上限の 100%');
    selectPart(1);
    const hint = $('plan').querySelector('[data-edge="始まり"] .bs-hint.weak');
    expect(hint.getAttribute('aria-label')).toBe('始まりを2 枚目の前（見出し「Section 2 細目」）へ動かす'.replace('2 枚目', '3 枚目'));
    press(marker('始まり'), 'ArrowRight');
    // 選んだファイル（始まりの頁が後ろへ動いた）を選んだまま。
    expect(partItems()[1].classList.contains('selected')).toBe(true);
    expect(edgeReason('始まり')).toBe('6 枚目の前で分ける（手で決めた位置）');
  });

  it('縮小画像を描けなければ、画像は出さない', async () => {
    mocks.renderPreview.mockRejectedValue(new Error('描けない'));
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    selectPart(2);
    await flush();
    expect(partItems()[2].querySelector('.bs-part-thumb').hasAttribute('src')).toBe(false);
    expect($('plan').querySelector('.bs-edge-page img').hasAttribute('src')).toBe(false);
  });

  it('長いファイルの帯には、境目の前後 20 頁までを並べる。区切りが無ければ真ん中で分ける', async () => {
    choose('長い本.pdf', pdf(Array.from({ length: 60 }, (_, i) => body(`l${i}`))));
    await opened();
    selectPart(0);
    // 本の最初と最後には境目が無いので、帯は出さず、2 つに分けるボタンだけ。
    expect($('plan').querySelectorAll('.bs-edge')).toHaveLength(0);
    editorButton('このファイルの中の区切りの候補（無ければ真ん中）で 2 つに分ける').click();
    const pages = [...$('plan').querySelector('[data-edge="終わり"]').querySelectorAll('.bs-edge-page')].map((item) => item.textContent);
    expect(pages[0]).toBe('10 枚目');
    expect(pages.at(-1)).toBe('51 枚目');
    expect(edgeReason('終わり')).toBe('31 枚目の前で分ける（手で決めた位置）');
  });

  it('上限の欄に数でないものを入れたら知らせて戻し、全角の数字も受ける。覚えた値が壊れていれば既定にする', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '2.5');
    expect($('message').textContent).toBe('上限は1 以上の整数で入れてください（空なら上限なし）。');
    expect($('limitPages').value).toBe('');
    change($('limitMegabytes'), '-1');
    expect($('message').textContent).toBe('上限は0 より大きい数で入れてください（空なら上限なし）。');
    expect($('limitMegabytes').value).toBe('40');
    change($('limitMegabytes'), '１０．５');
    expect(JSON.parse(localStorage.getItem('pdf-book-splitter:limits')).megabytes).toBe(10.5);
    change($('limitMegabytes'), '');
    expect($('planNote').textContent).toMatch(/^1 ファイルにまとめます（上限がありません）。/);

    // 覚えておいた上限で開き直す。壊れていれば既定のまま。
    for (const [saved, mb, pages] of [
      [JSON.stringify({ megabytes: 25, pages: -1 }), '25', ''],
      [JSON.stringify({ pages: 3 }), '', '3'],
      ['{壊れた', '40', ''],
    ]) {
      vi.resetModules();
      localStorage.setItem('pdf-book-splitter:limits', saved);
      installPage();
      await import('../src/pdf-book-splitter/main.js');
      await mocks.prepare();
      expect($('limitMegabytes').value).toBe(mb);
      expect($('limitPages').value).toBe(pages);
    }
    // 覚えておけなくても使える。
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('使えない');
    });
    change($('limitPages'), '3');
    expect($('limitPages').value).toBe('3');
  });

  it('目次の項目が指す頁を区切りにし、目次の題を名前に使う（扉の次の頁を指していれば、扉から）', async () => {
    choose(
      '本.pdf',
      pdf(
        [
          {
            id: 't',
            // 同じ頁を指す項目は、先のものを使う。
            // 続く頁を指す項目（5 頁）は、前の頁の扉から始めない。
            lines: [
              ['目次', 0.1, 0.02],
              ['第1章 総論 …… 1', 0.2, 0.012],
              ['第2章 壁と開口 …… 4', 0.25, 0.012],
              ['第2章 補足 …… 4', 0.3, 0.012],
              ['第3章 床 …… 5', 0.35, 0.012],
            ],
          },
          body('p1'),
          body('p2'),
          door('p3', '第2章 壁'),
          body('p4'),
          body('p5'),
        ],
        { labels: ['目次', '1', '2', '3', '4', '5'] }
      )
    );
    await opened();
    change($('limitPages'), '3');
    expect(partNames().map((name) => name.replace(/:.*/, ''))).toEqual(['本_1.pdf', '本_2_第2章 壁と開口.pdf']);
    expect(partNames()[1]).toContain('3 頁〜5 頁');
  });
});

describe('拡大表示', () => {
  it('頁を拡大して見て、その頁から分ける・分けないを切り替え、前後の頁へ送れる', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    selectPart(1);
    // 3 頁（帯の 5 枚目）を押す。
    $('plan').querySelectorAll('[data-edge="始まり"] .bs-thumb')[4].click();
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:p3'));
    expect($('previewDialog').open).toBe(true);
    expect($('previewTitle').textContent).toBe('3 頁（5 / 12 枚目）');
    expect($('previewSplitText').textContent).toBe('');
    expect($('previewSplitBtn').textContent).toBe('ここから分ける');
    $('previewSplitBtn').click();
    expect($('previewSplitText').textContent).toBe('この頁から新しいファイルにします（手で決めた位置）。');
    expect($('previewSplitBtn').textContent).toBe('ここで分けない');
    // 前の頁へ・次の頁へ。
    $('previewNextBtn').click();
    $('previewNextBtn').click();
    await vi.waitFor(() => expect($('previewTitle').textContent).toBe('5 頁（7 / 12 枚目）'));
    expect($('previewSplitText').textContent).toBe('この頁から新しいファイルにします（見出し「第2章 壁」）。');
    $('previewSplitBtn').click();
    expect($('previewSplitText').textContent).toBe('区切りの候補です（見出し「第2章 壁」）。');
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:p5'));
    // 描いている間に別の頁へ移ったら、前の頁の画像は使わない。
    let finish;
    mocks.renderPreview.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    $('previewPrevBtn').click();
    $('previewPrevBtn').click();
    finish('blob:late');
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:p3'));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:late');
    // 移る前の頁の描画が失敗しても、そのまま。
    let fail;
    mocks.renderPreview.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    $('previewNextBtn').click();
    $('previewPrevBtn').click();
    fail(new Error('描けない'));
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:p3'));
    $('previewCloseBtn').click();
    expect($('previewDialog').open).toBe(false);
    expect($('previewImage').hasAttribute('src')).toBe(false);

    // 最初の頁では分けられない・前へ送れない。最後の頁では次へ送れない。描けなければ画像は出さない。
    mocks.renderPreview.mockRejectedValueOnce(new Error('描けない'));
    partItems()[0].querySelector('.bs-part-select').click();
    $('plan').querySelector('[data-edge="終わり"] .bs-thumb').click();
    await flush();
    $('previewPrevBtn').click();
    for (let k = 0; k < 12; k++) $('previewNextBtn').click();
    await vi.waitFor(() => expect($('previewTitle').textContent).toBe('10 頁（12 / 12 枚目）'));
    expect($('previewNextBtn').disabled).toBe(true);
    $('previewDialog').close();
    expect($('previewDialog').open).toBe(false);
  });

  it('最初の頁を拡大すると、分ける切り替えを出さない', async () => {
    choose('本.pdf', book());
    await opened();
    selectPart(0);
    editorButton('このファイルの中の区切りの候補（無ければ真ん中）で 2 つに分ける').click();
    $('plan').querySelector('[data-edge="終わり"] .bs-thumb').click();
    await flush();
    // 帯の最初の頁は、表紙ではない（境目の前後 20 頁まで）。最初の頁に送る。
    for (let k = 0; k < 12; k++) $('previewPrevBtn').click();
    await vi.waitFor(() => expect($('previewTitle').textContent).toBe('表紙（1 / 12 枚目）'));
    expect($('previewSplit').hidden).toBe(true);
    expect($('previewPrevBtn').disabled).toBe(true);
  });
});

describe('分けて保存する', () => {
  it('分けたファイルを書き出して検証し、1 つずつか ZIP にまとめて保存できる（頁ラベルも切り出す）', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    expect($('zipBtn').disabled).toBe(true);
    $('splitBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect($('verifyResult').className).toBe('bs-verify ok');
    expect($('verifyResult').textContent).toContain('検証できました。4 ファイル・計 12 頁すべてが、元の頁と描く中身まで一致しています。');
    expect($('verifyResult').textContent).toContain('本_2_第1章 総論.pdf: 4 頁');
    // 3 つ目のファイルの頁ラベルは、5 頁から。タイトルはファイルの名前。
    const { parts, infoFrom } = mocks.writeMergedPdfs.mock.calls[0][0];
    expect(infoFrom).toBe('source');
    expect(parts[2].labels).toEqual([{ start: 0, style: 'D', prefix: '', first: 5 }]);
    expect(parts[2].title).toBe('本_3_第2章 壁');
    expect(parts[0].labels).toEqual([
      { start: 0, style: null, prefix: '表紙', first: 1 },
      { start: 1, style: 'r', prefix: '', first: 1 },
    ]);
    expect(logText()).toContain('分けて確かめました（4 ファイル');
    // 1 つずつ保存する。
    const downloads = [...$('partDownloads').querySelectorAll('button')];
    expect(downloads).toHaveLength(4);
    downloads[2].click();
    await flush();
    const [data, fileName, , method, type] = mocks.savePdf.mock.calls[0];
    expect([fileName, method, type]).toEqual(['本_3_第2章 壁.pdf', 'download', 'application/pdf']);
    expect(JSON.parse(await data.text()).pages).toEqual(['p5', 'p6', 'p7']);
    expect(logText()).toContain('「本_3_第2章 壁.pdf」をダウンロードしました');
    // ZIP にまとめて保存する。
    $('zipBtn').click();
    await vi.waitFor(() => expect(mocks.savePdf).toHaveBeenCalledTimes(2));
    expect(mocks.savePdf.mock.calls[1].slice(1)).toEqual(['本.zip', expect.anything(), 'download', 'application/zip']);
    // 名前を変えたら、分けたファイルは捨てる。
    $('outputName').value = '別の名前';
    $('outputName').dispatchEvent(new Event('input'));
    expect($('zipBtn').disabled).toBe(true);
    expect($('verifyResult').hidden).toBe(true);
    expect($('partDownloads').hidden).toBe(true);
  });

  it('何百にも分けても、同時に書き出すのは 8 ファイルずつにする', async () => {
    choose('長い本.pdf', pdf(Array.from({ length: 20 }, (_, i) => body(`l${i}`))));
    await opened();
    change($('limitPages'), '1');
    $('splitBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect(mocks.writeMergedPdfs.mock.calls.map(([options]) => options.parts.length)).toEqual([8, 8, 4]);
    expect($('verifyResult').textContent).toContain('20 ファイル・計 20 頁すべて');
    expect(mocks.writeMergedPdfs.mock.calls[2][0].parts[0].title).toBe('長い本_17');
  });

  it('分けたあとに分け方が変わったら、分けたファイルを捨てる（変わらなければ残す）', async () => {
    choose('本.pdf', book());
    await opened();
    $('splitBtn').click();
    await vi.waitFor(() => expect($('zipBtn').disabled).toBe(false));
    change($('limitPages'), '');
    expect($('zipBtn').disabled).toBe(false);
    change($('limitPages'), '5');
    expect($('zipBtn').disabled).toBe(true);
    expect($('verifyResult').hidden).toBe(true);
  });

  it('分けたあとに別の PDF を選んだら、分けたファイルと検証の結果を捨てる', async () => {
    choose('本.pdf', book());
    await opened();
    $('splitBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    choose('別の本.pdf', pdf([body('x')]));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('別の本'));
    expect($('verifyResult').hidden).toBe(true);
    expect($('zipBtn').disabled).toBe(true);
    expect($('partDownloads').hidden).toBe(true);
  });

  it('iPhone で大きいものはダウンロードにし、共有シートに渡したらそう記録する', async () => {
    choose('本.pdf', book());
    await opened();
    $('splitBtn').click();
    await vi.waitFor(() => expect($('zipBtn').disabled).toBe(false));
    mocks.isMobile.mockReturnValue(true);
    $('partDownloads').querySelector('button').click();
    await flush();
    expect(logText()).toContain('大きいので、共有シートではなく、ダウンロード（既定のダウンロードフォルダ）に保存します');
    mocks.saveMethod.mockReturnValue('share');
    mocks.savePdf.mockResolvedValue('shared');
    $('zipBtn').click();
    await vi.waitFor(() => expect(logText()).toContain('「本.zip」を共有シートに渡しました'));
    // 取りやめたときは記録しない。
    mocks.savePdf.mockResolvedValue('cancelled');
    $('zipBtn').click();
    await flush();
  });

  it('検証で食い違いがあれば知らせ、上限を超えたファイルも挙げる', async () => {
    choose('本.pdf', book());
    await opened();
    // 2 つ目のファイルの頁は、元の頁と一致しない。
    mocks.pageDigests.mockImplementationOnce(mocks.pageDigests.getMockImplementation()).mockResolvedValueOnce(['違う頁']);
    change($('limitMegabytes'), '0.00001');
    // 上限に収まらないので 1 頁ずつに分ける。最初の 2 頁は手でまとめて、上限を超えさせる。
    selectPart(0);
    editorButton('この境目で分けるのをやめて、次のファイルとまとめる').click();
    $('splitBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect($('verifyResult').className).toBe('bs-verify ng');
    expect($('verifyResult').textContent).toContain('検証で食い違いが見つかりました。');
    expect($('verifyResult').textContent).toContain('（元の頁と一致しません。並べた頁');
    expect($('verifyResult').textContent).toContain('上限を超えました（分ける位置を足して、分け直してください）');
  });

  it('書き出せなければ知らせる。書き出している間に分け方が変わったら捨てる', async () => {
    choose('本.pdf', book());
    await opened();
    mocks.writeMergedPdfs.mockRejectedValueOnce(new Error('書けない'));
    $('splitBtn').click();
    await vi.waitFor(() => expect($('message').textContent).toBe('分けられませんでした（書けない）。'));
    expect($('splitBtn').disabled).toBe(false);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const write = mocks.writeMergedPdfs.getMockImplementation();
    mocks.writeMergedPdfs.mockImplementationOnce(async (options) => {
      await gate;
      return write(options);
    });
    $('splitBtn').click();
    await flush();
    change($('limitPages'), '5');
    release();
    await vi.waitFor(() =>
      expect($('message').textContent).toBe('書き出している間に分け方が変わりました。もう一度「分けて検証する」を押してください。')
    );
    expect($('zipBtn').disabled).toBe(true);
  });

  it('ZIP にまとめられなければ（合計が 4 GB を超えるなど）知らせる', async () => {
    choose('本.pdf', book());
    await opened();
    $('splitBtn').click();
    await vi.waitFor(() => expect($('zipBtn').disabled).toBe(false));
    mocks.zipError = 'ZIP にまとめられる大きさ（4 GB）を超えています';
    $('zipBtn').click();
    await flush();
    expect($('message').textContent).toBe('ZIP にまとめられる大きさ（4 GB）を超えています');
    expect(mocks.savePdf).not.toHaveBeenCalled();
  });

  it('書き出し・保存している途中にページを離れようとしたら、確かめる', async () => {
    choose('本.pdf', book());
    await opened();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    mocks.savePdf.mockImplementationOnce(async () => {
      await gate;
      return 'downloaded';
    });
    $('trainingBtn').click();
    await flush();
    expect(leave()).toBe(true);
    release();
    await flush();
    expect(leave()).toBe(false);
  });
});

describe('分け方を学ぶためのデータ', () => {
  it('頁ごとの特徴・分けた位置・自動の提案・頁番号の構造を JSON で保存できる', async () => {
    choose('本.pdf', book());
    await opened();
    change($('limitPages'), '5');
    selectPart(2);
    press(marker('始まり'), 'ArrowLeft');
    $('trainingBtn').click();
    await vi.waitFor(() => expect(mocks.savePdf).toHaveBeenCalled());
    const [bytes, fileName, , , type] = mocks.savePdf.mock.calls[0];
    expect([fileName, type]).toEqual(['本_分け方.json', 'application/json']);
    const data = JSON.parse(decoder.decode(bytes));
    expect(data).toMatchObject({ version: 5, tool: 'pdf-book-splitter', files: ['本.pdf'], manual: true });
    expect(data.pages).toHaveLength(12);
    expect(data.pages[5]).toMatchObject({ label: '4 頁', start: 1, suggested: 0 });
    expect(data.pages[6]).toMatchObject({ label: '5 頁', start: 0, suggested: 1, reason: '見出し「第2章 壁」' });
    expect(data.pages[6].items[0].slice(0, 2)).toEqual(['第2章 壁', 0.1]);
    expect(data.pages.map((page) => page.numbering.role)).toEqual([
      'front',
      'front',
      ...Array(10).fill('body'),
    ]);
    expect(data.pages[2].numbering).toMatchObject({ number: 1, prefix: null });
  });

  it('頁番号の構造は、前の段のある頁ラベル（2-3）・本文の後ろの頁（裏表紙）・頁ラベルの無い PDF からも求める', async () => {
    choose('本.pdf', pdf([body('a'), body('b'), body('c'), body('d')], { labels: ['表紙', '2-3', '2-4', '裏表紙'] }));
    await opened();
    $('trainingBtn').click();
    await vi.waitFor(() => expect(mocks.savePdf).toHaveBeenCalled());
    const pages = JSON.parse(decoder.decode(mocks.savePdf.mock.calls[0][0])).pages;
    expect(pages.map((page) => [page.numbering.role, page.numbering.number, page.numbering.prefix])).toEqual([
      ['front', null, null],
      ['body', 3, [2]],
      ['body', 4, [2]],
      ['back', null, null],
    ]);
    choose('ラベルなし.pdf', pdf([body('a'), body('b')]));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('ラベルなし'));
    $('trainingBtn').click();
    await vi.waitFor(() => expect(mocks.savePdf).toHaveBeenCalledTimes(2));
    expect(JSON.parse(decoder.decode(mocks.savePdf.mock.calls[1][0])).pages.map((page) => page.numbering.role)).toEqual([
      'front',
      'front',
    ]);
  });
});

describe('ログ', () => {
  it('ログをコピーできる（書き込めなければ選んだ状態にする）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => vi.useRealTimers());
    choose('本.pdf', book());
    await opened();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    $('logCopyBtn').click();
    await vi.waitFor(() => expect($('logCopyBtn').textContent).toBe('コピーしました'));
    vi.advanceTimersByTime(2000);
    expect($('logCopyBtn').textContent).toBe('ログをコピー');
    navigator.clipboard.writeText.mockRejectedValue(new Error('だめ'));
    window.getSelection = () => ({ removeAllRanges: () => {}, addRange: () => {} });
    $('logCopyBtn').click();
    await vi.waitFor(() => expect($('logCopyBtn').textContent).toBe('選びました。コピーしてください'));
    // 閉じている間は、記録を描かない。
    $('logBox').open = false;
    $('logText').textContent = '';
    $('limitPages').value = 'x';
    $('limitPages').dispatchEvent(new Event('change'));
    expect($('logText').textContent).toBe('');
  });
});
