// @vitest-environment jsdom
//
// PDF 分割ツールの画面（main.js）。PDF の読み取り・書き出しは偽物にして、画面の流れ（選ぶ → 分ける
// 位置を手で決める → 境目を直す → 分けて検証する → 保存）を確かめる。頁の範囲・名前の計算（split.js）・
// 頁ラベルの戻し方（labels.js）・ZIP（zip.js）・書き出し（merge.js）は、それぞれのテストで確かめる。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * 偽の PDF（%PDF- のあとに頁の仕様の JSON）。頁は {id, jpeg?}（jpeg はスキャンの JPEG の大きさ）。
 * labels は頁ラベル（pdf.js の getPageLabels）。
 */
function pdf(pages, extra = {}) {
  return encoder.encode(`%PDF-${JSON.stringify({ pages, ...extra })}`);
}
const specOf = (bytes) => JSON.parse(decoder.decode(bytes).slice('%PDF-'.length));

/** 頁。 */
const page = (id, extra = {}) => ({ id, ...extra });

const mocks = vi.hoisted(() => ({
  pickFile: vi.fn(),
  downloadDriveFile: vi.fn(),
  savePdf: vi.fn(),
  saveMethod: vi.fn(),
  isMobile: vi.fn(),
  renderPreview: vi.fn(),
  readPageText: vi.fn(),
  writeMergedPdfs: vi.fn(),
  pageDigests: vi.fn(),
  closePdf: vi.fn(),
  zipError: null,
  openOptions: null,
  labelsGate: null,
  releasesGate: null,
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
  findScanImages: async (bytes) => {
    const spec = specOf(bytes);
    if (spec.libError) return { scans: [], reasons: new Map([[`PDF を読めない（${spec.libError}）`, 1]]) };
    return {
      scans: spec.pages.slice(spec.missingPages ?? 0).map((page) => (page.jpeg ? { images: [{ jpeg: new Uint8Array(page.jpeg) }] } : null)),
      softMasks: spec.pages.slice(spec.missingPages ?? 0).map((page) => page.softMasks ?? 0),
      reasons: new Map(),
    };
  },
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
        if (spec.waitLabels) await mocks.labelsGate;
        if (spec.labelsError) throw new Error('頁ラベルを読めない');
        return spec.labels ?? null;
      },
    };
  },
  closePdf: (...args) => mocks.closePdf(...args),
  fontReleases: async (doc) => {
    if (doc.spec.waitReleases) await mocks.releasesGate;
    return doc.spec.fontReleases ?? 0;
  },
  readPageText: (...args) => mocks.readPageText(...args),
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
const SPLIT_TWO = 'このファイルを、大きさがほぼ半分になるところで 2 つに分ける';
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

/** 12 頁の本。頁ラベルは前付けがローマ数字、本文が算用数字。 */
function book() {
  const ids = ['c', 'i1', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10'];
  return pdf(
    ids.map((id) => page(id)),
    { labels: ['表紙', 'i', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] }
  );
}

/** 「分ける位置」の欄に入れる。 */
const cutAt = (text) => change($('cutsInput'), text);

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  mocks.zipError = null;
  mocks.labelsGate = null;
  for (const mock of Object.values(mocks)) if (typeof mock === 'function') mock.mockReset?.();
  mocks.savePdf.mockResolvedValue('downloaded');
  mocks.saveMethod.mockReturnValue('download');
  mocks.isMobile.mockReturnValue(false);
  mocks.closePdf.mockResolvedValue(undefined);
  mocks.readPageText.mockImplementation(async (doc, index) => {
    if (doc.spec.pages[index].textError) throw new Error('読めない頁');
    return { items: [] };
  });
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
  it('選んだ PDF を開き、分ける位置が無いうちは 1 ファイルのまま', async () => {
    expect($('limitMegabytes').value).toBe('40');
    expect($('limitPages').value).toBe('');
    choose('本.pdf', book());
    await opened();
    expect($('sourceInfo').textContent).toMatch(/^「本\.pdf」: 12 頁・0\.0 MB$/);
    expect($('outputName').value).toBe('本.pdf');
    expect($('cutsInput').value).toBe('');
    expect($('cutsInput').placeholder).toBe('例: 7');
    expect($('clearBtn').hidden).toBe(true);
    expect($('planNote').textContent).toBe(
      '分ける位置がまだありません（1 ファイルのままです）。下の一覧でファイルを選ぶと、その始まりと終わりを前後の頁を見ながら動かせます。'
    );
    // 頁ラベルのある PDF は、何枚目かも添える（「分ける位置」の欄は何枚目かで入れるので）。
    expect(partNames()).toEqual(['本.pdf: 表紙〜10 頁（1〜12 枚目）（12 頁・約 0.0 MB）']);
    expect(logText()).toContain('「本.pdf」を開きました（12 頁、頁ラベル あり');
    // 最初の頁の縮小画像。上限に対する大きさの棒。
    await flush();
    expect(partItems()[0].querySelector('.bs-part-thumb').src).toBe('blob:c-thumb');
    expect(partItems()[0].querySelector('.bs-part-bar').title).toBe('上限の 0%');
  });

  it('スキャンの頁の大きさは JPEG の大きさから見積もり、読み込んだ直後は上限に収まるように前から分ける', async () => {
    const big = 30 * 1024 * 1024;
    choose('本.pdf', pdf([page('a', { jpeg: big }), page('b', { jpeg: big }), page('c'), page('d', { jpeg: 50 * 1024 * 1024 }), page('e')]));
    await opened();
    // 次の頁を足すと上限を超えるところで分ける。1 頁だけで上限を超える頁は、その頁だけにする。
    expect($('cutsInput').value).toBe('2, 4, 5');
    expect(partNames()).toEqual([
      '本_1.pdf: 1 枚目（1 頁・約 30.0 MB）',
      '本_2.pdf: 2 枚目〜3 枚目（2 頁・約 30.0 MB）',
      '本_3.pdf: 4 枚目（1 頁・約 50.0 MB）',
      '本_4.pdf: 5 枚目（1 頁・約 0.0 MB）',
    ]);
    expect($('planNote').textContent).toMatch(/^4 ファイルに分けます。/);
    expect(logText()).toContain('上限に収まるように、4 ファイルに分けました');
    expect(partItems().some((item) => item.classList.contains('warn'))).toBe(false);
    expect(partItems()[0].querySelector('.bs-part-bar').title).toBe('上限の 75%');
    // 外すと、上限を超えるファイルに印を付ける（分ける位置は変えない）。
    $('clearBtn').click();
    expect(partItems()[0].classList.contains('warn')).toBe(true);
    expect(partItems()[0].querySelector('.hint').textContent).toBe('上限を超えています');
    expect(partItems()[0].querySelector('.bs-part-bar > span').style.width).toBe('100%');
    // 上限を変えても分け直さない。「上限で分け直す」で、手で決めた位置を捨てて分け直す。
    change($('limitMegabytes'), '70');
    expect(partNames()).toHaveLength(1);
    $('limitSplitBtn').click();
    expect($('cutsInput').value).toBe('4');
    expect(logText()).toContain('上限に収まるように分け直しました（2 ファイル）');
  });

  it('PDF でないもの・読めない PDF は知らせる', async () => {
    choose('メモ.pdf', encoder.encode('hello'));
    await vi.waitFor(() => expect($('message').textContent).toBe('「メモ.pdf」を読めませんでした（PDF ファイルではありません。）。'));
    expect($('progress').hidden).toBe(true);
    choose('壊れた.pdf', pdf([page('a')], { unreadable: true }));
    await vi.waitFor(() => expect($('message').textContent).toBe('「壊れた.pdf」を読めませんでした（壊れています）。'));
    // pdf.js で開けても、書き出しに使う pdf-lib で読めない（暗号化など）なら、分ける位置を決める前に断る。
    choose('保護.pdf', pdf([page('a')], { libError: 'encrypted' }));
    await vi.waitFor(() =>
      expect($('message').textContent).toBe(
        '「保護.pdf」を読めませんでした（PDF を読めない（encrypted）。暗号化（パスワード保護）された PDF は、保護を外してから選んでください）。'
      )
    );
    expect($('planSection').hidden).toBe(true);
    // 頁の数が pdf.js と pdf-lib で違えば、書き出せない頁が出るので断る。
    choose('壊れかけ.pdf', pdf([page('a'), page('b'), page('c')], { missingPages: 1 }));
    await vi.waitFor(() =>
      expect($('message').textContent).toBe('「壊れかけ.pdf」を読めませんでした（頁の数が読み方によって違います（3 頁と 2 頁））。')
    );
    // PDF でないファイルを選んだら知らせる。
    const text = new File(['x'], 'memo.txt', { type: 'text/plain' });
    Object.defineProperty($('localInput'), 'files', { value: [text], configurable: true });
    $('localInput').dispatchEvent(new Event('change'));
    expect($('message').textContent).toBe('PDF ファイルを選んでください。');
  });

  it('選び直したら、前の PDF を閉じて、その分け方を捨てる（読み込んでいる途中なら、その結果も）', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('5');
    selectPart(1);
    expect($('clearBtn').hidden).toBe(false);
    choose('別の本.pdf', pdf([page('x'), page('y')]));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('「別の本.pdf」'));
    expect(mocks.closePdf).toHaveBeenCalledTimes(1);
    expect($('clearBtn').hidden).toBe(true);
    expect($('cutsInput').value).toBe('');
    expect($('cutsInput').placeholder).toBe('');
    expect(partNames()).toEqual(['別の本.pdf: 1 枚目〜2 枚目（2 頁・約 0.0 MB）']);
    expect($('plan').querySelector('.bs-part-editor')).toBeNull();
    // 読み込んでいる途中で選び直すと、前の読み込みは捨てる。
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
    choose('速い.pdf', pdf([page('y')]));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('「速い.pdf」'));
    release();
    await flush();
    await flush();
    expect($('sourceInfo').textContent).toContain('「速い.pdf」');
  });

  it('開いている途中に選び直したら、開いたものは閉じて捨てる', async () => {
    let release;
    mocks.labelsGate = new Promise((resolve) => (release = resolve));
    choose('遅い本.pdf', pdf([page('a'), page('b')], { waitLabels: true }));
    await flush();
    await flush();
    choose('速い本.pdf', pdf([page('x')]));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('速い本'));
    mocks.closePdf.mockClear();
    release();
    await vi.waitFor(() => expect(mocks.closePdf).toHaveBeenCalledTimes(1));
    expect(mocks.closePdf.mock.calls[0][0].spec.waitLabels).toBe(true);
    expect($('sourceInfo').textContent).toContain('速い本');
    expect($('message').textContent).toBe('');
  });

  it('pdf.js が読み直すときは、Blob に置いた中身から読む。頁ラベルを読めなくても続ける', async () => {
    const bytes = book();
    choose('本.pdf', bytes);
    await opened();
    expect(mocks.openOptions.transfer).toBe(true);
    expect((await mocks.openOptions.reload()).length).toBe(bytes.length);
    choose('ラベル.pdf', pdf([page('a'), page('b')], { labelsError: true }));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('ラベル.pdf'));
    expect(logText()).toContain('「ラベル.pdf」を開きました（2 頁、頁ラベル なし');
    // 頁ラベルの無い PDF は、何枚目かだけで呼ぶ。
    expect(partNames()).toEqual(['ラベル.pdf: 1 枚目〜2 枚目（2 頁・約 0.0 MB）']);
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

describe('分ける位置を決める', () => {
  it('「分ける位置」の欄に何枚目かを入れて分ける（全角・読点・空白も読む。重なりは 1 つ）', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('９、3  ９,7');
    expect($('cutsInput').value).toBe('3, 7, 9');
    expect(partNames()).toEqual([
      '本_1.pdf: 表紙〜i（1〜2 枚目）（2 頁・約 0.0 MB）',
      '本_2.pdf: 1 頁〜4 頁（3〜6 枚目）（4 頁・約 0.0 MB）',
      '本_3.pdf: 5 頁〜6 頁（7〜8 枚目）（2 頁・約 0.0 MB）',
      '本_4.pdf: 7 頁〜10 頁（9〜12 枚目）（4 頁・約 0.0 MB）',
    ]);
    expect($('planNote').textContent).toMatch(/^4 ファイルに分けます。/);
    expect(logText()).toContain('分ける位置を 3, 7, 9 枚目にしました');
    // 1 頁だけのファイルは、何枚目かを 1 つだけ添える。
    cutAt('12');
    expect(partNames()).toEqual(['本_1.pdf: 表紙〜9 頁（1〜11 枚目）（11 頁・約 0.0 MB）', '本_2.pdf: 10 頁（12 枚目）（1 頁・約 0.0 MB）']);
    // 読めない番号（1 枚目・無い頁・数でないもの）は知らせて、欄を戻す。
    cutAt('1 5 13 x');
    expect($('message').textContent).toBe('分ける位置は、2〜12 の番号（何枚目か）で入れてください（読めなかったもの: 1 13 x）。');
    expect($('cutsInput').value).toBe('12');
    expect(partNames()).toHaveLength(2);
    // 空にすると、すべて外す。
    cutAt('');
    expect($('message').textContent).toBe('');
    expect(partNames()).toHaveLength(1);
    expect(logText()).toContain('分ける位置をすべて外しました');
    // 「すべて外す」のボタン。
    cutAt('4');
    $('clearBtn').click();
    expect(partNames()).toHaveLength(1);
    expect($('cutsInput').value).toBe('');
    expect($('clearBtn').hidden).toBe(true);
  });

  it('ファイルを選ぶと始まりと終わりの帯が出て、境目を動かし、まとめ、2 つに分けられる', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('3, 7, 10');
    // 3 つ目のファイル（5 頁〜7 頁）を選ぶ。
    selectPart(2);
    expect(partItems()[2].classList.contains('selected')).toBe(true);
    expect(partItems()[2].querySelector('.bs-part-select').getAttribute('aria-controls')).toBe('partEditorStart partEditorEnd');
    expect(partItems()[2].previousElementSibling.className).toBe('bs-part-editor before');
    expect(partItems()[2].nextElementSibling.className).toBe('bs-part-editor after');
    expect(edgeReason('始まり')).toBe('5 頁の前で分ける');
    // 帯には、境目を動かせる範囲（前後のファイルが空にならない範囲）の頁を並べる。
    const strip = () => $('plan').querySelector('[data-edge="始まり"] .bs-edge-strip');
    expect([...strip().querySelectorAll('.bs-edge-page')].map((item) => item.textContent)).toEqual([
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
    await flush();
    expect(strip().querySelector('.bs-edge-page img').src).toBe('blob:p1-thumb');
    // ✂ は矢印キーで 1 頁ずつ動かせる（ほかのキー・範囲の外へは動かない）。
    press(marker('始まり'), 'Enter');
    press(marker('始まり'), 'ArrowLeft');
    expect(edgeReason('始まり')).toBe('4 頁の前で分ける');
    expect(document.activeElement).toBe(marker('始まり'));
    expect(logText()).toContain('5 頁の前で分けていたのを、4 頁の前にしました');
    expect($('cutsInput').value).toBe('3, 6, 10');
    // 選んだファイル（始まりが動いた）を選んだまま。
    expect(partItems()[2].classList.contains('selected')).toBe(true);
    press(marker('終わり'), 'ArrowRight');
    press(marker('終わり'), 'ArrowRight');
    press(marker('終わり'), 'ArrowRight');
    expect(edgeReason('終わり')).toBe('10 頁の前で分ける');
    // 前のファイルとまとめる・2 つに分ける（大きさがほぼ半分になるところで）。
    editorButton('この境目で分けるのをやめて、前のファイルとまとめる').click();
    expect(partNames()).toHaveLength(3);
    expect(logText()).toContain('4 頁の前で分けるのをやめました');
    editorButton(SPLIT_TWO).click();
    expect(partNames()).toHaveLength(4);
    expect(partNames()[1]).toMatch(/^本_2\.pdf: 1 頁〜4 頁（3〜6 枚目）/);
    expect(logText()).toContain('5 頁の前で分けます');
    // まとめたときに選んでいた頁（4 頁）より前へ終わりを動かしても、そのファイルを選んだまま。
    expect(partItems()[1].classList.contains('selected')).toBe(true);
    press(marker('終わり'), 'ArrowLeft');
    expect(edgeReason('終わり')).toBe('4 頁の前で分ける');
    expect(partItems()[1].classList.contains('selected')).toBe(true);
    // 次のファイルとまとめる。
    selectPart(0);
    expect($('plan').querySelector('[data-edge="始まり"]')).toBeNull();
    editorButton('この境目で分けるのをやめて、次のファイルとまとめる').click();
    expect(partNames()).toHaveLength(3);
    // 同じ行をもう一度押すと閉じる。
    selectPart(0);
    expect($('plan').querySelector('.bs-part-editor')).toBeNull();
  });

  it('描き直しても、変わらない行は外さない（押している途中の行の押下を、ブラウザに捨てさせない）', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('3, 7');
    const removed = [];
    const observer = new MutationObserver((records) => records.forEach((record) => removed.push(...record.removedNodes)));
    observer.observe($('plan'), { childList: true });
    // 上限の欄から離れたときの描き直し（同じ値）。
    change($('limitPages'), '');
    await flush();
    expect(removed).toEqual([]);
    // 選んだ行の前後に帯が入っても、ほかの行は外さない（選んだ行だけを作り直す）。
    selectPart(1);
    await flush();
    observer.disconnect();
    expect(removed.map((node) => node.dataset.key)).toEqual(['part:2']);
  });

  it('✂ を左右にドラッグして動かす（帯の端では送り続ける。取り消せば戻す）。上の段を押しても動かす', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('3, 7, 10');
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
    expect(edgeReason('始まり')).toBe('4 頁の前で分ける');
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
    expect(edgeReason('始まり')).toBe('4 頁の前で分ける');
    // 上の段を押すと、いちばん近い頁と頁の間へ（今の境目なら何もしない。範囲の外は端まで）。
    const rail = () => $('plan').querySelector('[data-edge="始まり"] .bs-edge-rail');
    pointer(rail(), 'click', 300);
    expect(edgeReason('始まり')).toBe('4 頁の前で分ける');
    pointer(rail(), 'click', 5000);
    // 選んでいた頁（5 頁）は前のファイルに移っても、始まりを動かしたファイルを選んだまま。
    expect(edgeReason('始まり')).toBe('7 頁の前で分ける');
    expect(partItems()[2].classList.contains('selected')).toBe(true);
    marker('始まり').click();
    expect(edgeReason('始まり')).toBe('7 頁の前で分ける');
    press(marker('終わり'), 'ArrowRight');
    expect(edgeReason('終わり')).toBe('9 頁の前で分ける');
    expect(partItems()[2].classList.contains('selected')).toBe(true);
  });

  it('頁を描く前に、その頁の文字情報を 1 度だけ読む（書体を数えさせるため。読めなくても描く）', async () => {
    choose('本.pdf', pdf([page('a', { textError: true }), page('b'), page('c')]));
    await opened();
    cutAt('2');
    selectPart(0);
    await vi.waitFor(() => expect($('plan').querySelectorAll('.bs-edge-page img[src]')).toHaveLength(3));
    expect($('plan').querySelector('.bs-edge-page img').src).toBe('blob:a-thumb');
    // 縮小画像を描いた頁（1〜3 枚目）を 1 度ずつ読む。拡大表示で描き直しても読み直さない。
    expect(mocks.readPageText.mock.calls.map(([, index]) => index).sort()).toEqual([0, 1, 2]);
    $('plan').querySelector('[data-edge="終わり"] .bs-thumb').click();
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:a'));
    expect(mocks.readPageText).toHaveBeenCalledTimes(3);
    // 1 頁ずつ、読んでから描く（読み・描きを一度に頼まない）。
    const reads = mocks.readPageText.mock.invocationCallOrder;
    const draws = mocks.renderPreview.mock.invocationCallOrder;
    expect(reads[0]).toBeLessThan(draws[0]);
    expect(draws[0]).toBeLessThan(reads[1]);
    expect(draws[1]).toBeLessThan(reads[2]);
  });

  it('ソフトマスクの数を渡して描く（JPEG のまま描ける頁は数えない）', async () => {
    choose('本.pdf', pdf([page('a', { softMasks: 300 }), page('b', { softMasks: 300, jpeg: 10 })]));
    await opened();
    await vi.waitFor(() => expect(mocks.renderPreview).toHaveBeenCalled());
    expect(mocks.renderPreview.mock.calls[0].slice(1)).toEqual([0, { longSide: 240, softMasks: 300 }]);
    cutAt('2');
    await vi.waitFor(() => expect(mocks.renderPreview).toHaveBeenCalledTimes(2));
    expect(mocks.renderPreview.mock.calls[1].slice(1)).toEqual([1, { longSide: 240, softMasks: 0 }]);
  });

  it('縮小画像を描けなければ、画像は出さない', async () => {
    mocks.renderPreview.mockRejectedValue(new Error('描けない'));
    choose('本.pdf', book());
    await opened();
    cutAt('3, 7');
    selectPart(1);
    await flush();
    expect(partItems()[1].querySelector('.bs-part-thumb').hasAttribute('src')).toBe(false);
    expect($('plan').querySelector('.bs-edge-page img').hasAttribute('src')).toBe(false);
  });

  it('長いファイルの帯には、境目の前後 20 頁までを並べる。2 つに分けるのは大きさの半分で', async () => {
    // 頁ごとの大きさが違う（前の 10 頁が大きい）。
    const pages = Array.from({ length: 60 }, (_, i) => page(`l${i}`, i < 10 ? { jpeg: 5000 } : {}));
    choose('長い本.pdf', pdf(pages));
    await opened();
    selectPart(0);
    // 本の最初と最後には境目が無いので、帯は出さず、2 つに分けるボタンだけ。
    expect($('plan').querySelectorAll('.bs-edge')).toHaveLength(0);
    editorButton(SPLIT_TWO).click();
    const strip = [...$('plan').querySelector('[data-edge="終わり"]').querySelectorAll('.bs-edge-page')].map((item) => item.textContent);
    expect(edgeReason('終わり')).toBe('6 枚目の前で分ける');
    expect(strip[0]).toBe('1 枚目');
    expect(strip.at(-1)).toBe('26 枚目');
    // 頁の大きさがそろっていれば、真ん中で。
    choose('同じ大きさ.pdf', pdf(Array.from({ length: 60 }, (_, i) => page(`m${i}`))));
    await vi.waitFor(() => expect($('sourceInfo').textContent).toContain('同じ大きさ'));
    selectPart(0);
    editorButton(SPLIT_TWO).click();
    const middle = [...$('plan').querySelector('[data-edge="終わり"]').querySelectorAll('.bs-edge-page')].map((item) => item.textContent);
    expect(edgeReason('終わり')).toBe('31 枚目の前で分ける');
    expect(middle[0]).toBe('10 枚目');
    expect(middle.at(-1)).toBe('51 枚目');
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
    // 上限が無ければ、大きさの棒も出さない。頁数だけの上限なら、頁数で比べる。
    change($('limitMegabytes'), '');
    expect(partItems()[0].querySelector('.bs-part-bar')).toBeNull();
    change($('limitPages'), '5');
    expect(partItems()[0].classList.contains('warn')).toBe(true);
    expect(partItems()[0].querySelector('.bs-part-bar').title).toBe('上限の 240%');
    expect(JSON.parse(localStorage.getItem('pdf-book-splitter:limits'))).toEqual({ megabytes: null, pages: 5 });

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
    // 覚えておけなくても使える（PDF を開く前に変えても）。
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('使えない');
    });
    change($('limitPages'), '3');
    expect($('limitPages').value).toBe('3');
  });
});

describe('拡大表示', () => {
  it('頁を拡大して見て、その頁から分ける・分けないを切り替え、前後の頁へ送れる', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('3, 7');
    selectPart(1);
    // 3 頁（帯の 5 枚目）を押す。
    $('plan').querySelectorAll('[data-edge="始まり"] .bs-thumb')[4].click();
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:p3'));
    expect($('previewDialog').open).toBe(true);
    expect($('previewTitle').textContent).toBe('3 頁（5 / 12 枚目）');
    expect($('previewSplitText').textContent).toBe('');
    expect($('previewSplitBtn').textContent).toBe('ここから分ける');
    $('previewSplitBtn').click();
    expect($('previewSplitText').textContent).toBe('この頁から新しいファイルにします。');
    expect($('previewSplitBtn').textContent).toBe('ここで分けない');
    expect($('cutsInput').value).toBe('3, 5, 7');
    // 前の頁へ・次の頁へ。
    $('previewNextBtn').click();
    $('previewNextBtn').click();
    await vi.waitFor(() => expect($('previewTitle').textContent).toBe('5 頁（7 / 12 枚目）'));
    expect($('previewSplitText').textContent).toBe('この頁から新しいファイルにします。');
    $('previewSplitBtn').click();
    expect($('previewSplitText').textContent).toBe('');
    expect($('cutsInput').value).toBe('3, 5');
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:p5'));
    // 描いている間に別の頁へ移ったら、前の頁の画像は使わない。
    let finish;
    mocks.renderPreview.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    $('previewPrevBtn').click();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    $('previewPrevBtn').click();
    finish('blob:late');
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:p3'));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:late');
    // 移る前の頁の描画が失敗しても、そのまま。
    let fail;
    mocks.renderPreview.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    $('previewNextBtn').click();
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
    $('previewPrevBtn').click();
    fail(new Error('描けない'));
    await vi.waitFor(() => expect($('previewImage').getAttribute('src')).toBe('blob:p3'));
    $('previewCloseBtn').click();
    expect($('previewDialog').open).toBe(false);
    expect($('previewImage').hasAttribute('src')).toBe(false);

    // 最後の頁では次へ送れない。描けなければ画像は出さない。
    mocks.renderPreview.mockRejectedValueOnce(new Error('描けない'));
    selectPart(0);
    $('plan').querySelector('[data-edge="終わり"] .bs-thumb').click();
    await flush();
    for (let k = 0; k < 12; k++) $('previewNextBtn').click();
    await vi.waitFor(() => expect($('previewTitle').textContent).toBe('10 頁（12 / 12 枚目）'));
    expect($('previewNextBtn').disabled).toBe(true);
    $('previewDialog').close();
    expect($('previewDialog').open).toBe(false);
  });

  it('最初の頁を拡大すると、分ける切り替えを出さない', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('2');
    selectPart(0);
    $('plan').querySelector('[data-edge="終わり"] .bs-thumb').click();
    await vi.waitFor(() => expect($('previewTitle').textContent).toBe('表紙（1 / 12 枚目）'));
    expect($('previewSplit').hidden).toBe(true);
    expect($('previewPrevBtn').disabled).toBe(true);
  });
});

describe('分けて保存する', () => {
  it('分けたファイルを書き出して検証し、1 つずつか ZIP にまとめて保存できる（頁ラベルも切り出す）', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('3, 7, 10');
    expect($('zipBtn').disabled).toBe(true);
    $('splitBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect($('verifyResult').className).toBe('bs-verify ok');
    expect($('verifyResult').textContent).toContain('検証できました。4 ファイル・計 12 頁すべてが、元の頁と描く中身まで一致しています。');
    expect($('verifyResult').textContent).toContain('本_2.pdf: 4 頁');
    // 3 つ目のファイルの頁ラベルは、5 頁から。タイトルはファイルの名前。
    const { parts, infoFrom } = mocks.writeMergedPdfs.mock.calls[0][0];
    expect(infoFrom).toBe('source');
    expect(parts[2].labels).toEqual([{ start: 0, style: 'D', prefix: '', first: 5 }]);
    expect(parts[2].title).toBe('本_3');
    expect(parts[0].labels).toEqual([
      { start: 0, style: null, prefix: '表紙', first: 1 },
      { start: 1, style: 'r', prefix: '', first: 1 },
    ]);
    expect(logText()).toMatch(/分けて確かめました（4 ファイル、[\d.]+ 秒）/);
    // 1 つずつ保存する。
    const downloads = [...$('partDownloads').querySelectorAll('button')];
    expect(downloads).toHaveLength(4);
    downloads[2].click();
    await flush();
    const [data, fileName, , method, type] = mocks.savePdf.mock.calls[0];
    expect([fileName, method, type]).toEqual(['本_3.pdf', 'download', 'application/pdf']);
    expect(JSON.parse(await data.text()).pages).toEqual(['p5', 'p6', 'p7']);
    expect(logText()).toContain('「本_3.pdf」をダウンロードしました');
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

  it('何百にも分けても、同時に書き出すのは 8 ファイルずつにする。書体を手放した回数を記録する', async () => {
    choose('長い本.pdf', pdf(Array.from({ length: 20 }, (_, i) => page(`l${i}`)), { fontReleases: 3 }));
    await opened();
    cutAt(Array.from({ length: 19 }, (_, i) => i + 2).join(' '));
    $('splitBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect(mocks.writeMergedPdfs.mock.calls.map(([options]) => options.parts.length)).toEqual([8, 8, 4]);
    expect($('verifyResult').textContent).toContain('20 ファイル・計 20 頁すべて');
    expect(mocks.writeMergedPdfs.mock.calls[2][0].parts[0].title).toBe('長い本_17');
    expect(logText()).toContain('。読んだ書体を 3 回手放しました）');
  });

  it('分けたあとに分ける位置が変わったら、分けたファイルを捨てる（上限だけなら残し、印を付け直す）', async () => {
    choose('本.pdf', book());
    await opened();
    $('splitBtn').click();
    await vi.waitFor(() => expect($('zipBtn').disabled).toBe(false));
    expect($('verifyResult').textContent).not.toContain('上限を超えました');
    change($('limitPages'), '5');
    expect($('zipBtn').disabled).toBe(false);
    expect($('verifyResult').textContent).toContain('上限を超えました（分ける位置を足して、分け直してください）');
    cutAt('5');
    expect($('zipBtn').disabled).toBe(true);
    expect($('verifyResult').hidden).toBe(true);
  });

  it('分けたあとに別の PDF を選んだら、分けたファイルと検証の結果を捨てる', async () => {
    choose('本.pdf', book());
    await opened();
    $('splitBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    choose('別の本.pdf', pdf([page('x')]));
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

  it('検証で食い違いがあれば知らせる', async () => {
    choose('本.pdf', book());
    await opened();
    cutAt('3');
    // 2 つ目のファイルの頁は、元の頁と一致しない。
    mocks.pageDigests.mockImplementationOnce(mocks.pageDigests.getMockImplementation()).mockResolvedValueOnce(['違う頁']);
    $('splitBtn').click();
    await vi.waitFor(() => expect($('verifyResult').hidden).toBe(false));
    expect($('verifyResult').className).toBe('bs-verify ng');
    expect($('verifyResult').textContent).toContain('検証で食い違いが見つかりました。');
    expect($('verifyResult').textContent).toContain('本_2.pdf: 1 頁・0.0 MB（元の頁と一致しません。並べた頁 10）');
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
    cutAt('5');
    release();
    await vi.waitFor(() =>
      expect($('message').textContent).toBe('書き出している間に分け方が変わりました。もう一度「分けて検証する」を押してください。')
    );
    expect($('zipBtn').disabled).toBe(true);
  });

  it('書体を手放し終えるのを待っている間に分け方が変わっても、捨てる', async () => {
    let release;
    mocks.releasesGate = new Promise((resolve) => (release = resolve));
    choose('本.pdf', pdf([page('a'), page('b')], { waitReleases: true }));
    await opened();
    $('splitBtn').click();
    await vi.waitFor(() => expect(mocks.pageDigests).toHaveBeenCalled());
    await flush();
    cutAt('2');
    release();
    await vi.waitFor(() =>
      expect($('message').textContent).toBe('書き出している間に分け方が変わりました。もう一度「分けて検証する」を押してください。')
    );
    expect($('zipBtn').disabled).toBe(true);
    expect($('verifyResult').hidden).toBe(true);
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
    mocks.writeMergedPdfs.mockImplementationOnce(async () => {
      await gate;
      throw new Error('止めた');
    });
    $('splitBtn').click();
    await flush();
    expect(leave()).toBe(true);
    release();
    await vi.waitFor(() => expect(leave()).toBe(false));
    $('splitBtn').click();
    await vi.waitFor(() => expect($('zipBtn').disabled).toBe(false));
    let saved;
    mocks.savePdf.mockImplementationOnce(() => new Promise((resolve) => (saved = resolve)));
    $('zipBtn').click();
    await flush();
    expect(leave()).toBe(true);
    saved('downloaded');
    await flush();
    expect(leave()).toBe(false);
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
