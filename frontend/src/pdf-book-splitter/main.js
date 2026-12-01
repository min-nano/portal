// PDF 分割ツールの画面。
//
// 大きな PDF（結合した本など）を 1 つ選び、頁ごとの手掛かり（しおり・見出し・柱・目次・
// 頁ラベル）と頁の大きさの見積もりから、1 ファイルの上限に収まるように分ける位置を提案する
// （split.js）。提案は、分けたファイルの一覧で、前後の頁を見ながら直せる。分けたファイルは、
// 元の頁の中身をそのまま写して書き出し（merge.js の writeMergedPdfs。元のファイルは 1 度だけ
// 読む）、書き出したものを読み直して頁ごとに突き合わせてから、1 つずつか ZIP にまとめて保存する。
// すべてこの端末の中で行う（Drive の PDF も、この端末が Drive から直接読む）。

import '../styles.css';
import './tool.css';
import '../components/index.js';
import { el } from '../components/form-field.js';
import { connectHelpTips } from '../components/help-tip.js';
import { startPage } from '../page-start.js';
import { pickFile } from '../drive-picker.js';
import { ensurePdfExtension } from '../pdf-file-ops.js';
import { downloadDriveFile } from '../pdf-book-merger/drive-download.js';
import { closePdf, fontReleases, openPdf, readOutline, readPageText, renderPreview } from '../pdf-book-merger/pdf-source.js';
import { findScanImages } from '../pdf-book-merger/scan-images.js';
import { groupLines, normalizeDigits } from '../pdf-book-merger/page-numbers.js';
import { pageDigests, writeMergedPdfs } from '../pdf-book-merger/merge.js';
import { blobStash } from '../pdf-book-merger/stash.js';
import { isMobile, saveMethod, savePdf } from '../pdf-book-merger/save-file.js';
import {
  breakCandidates,
  breakRanks,
  breakReason,
  chapterHeading,
  DEFAULT_LIMITS,
  headingRank,
  MEGABYTE,
  middleCut,
  overLimit,
  partFileName,
  partLabels,
  RANKS,
  runningHead,
  seamCandidates,
  sliceLabelRanges,
  splitByRank,
  splitRanges,
  tocEntries,
  tocPage,
} from './split.js';
import { FEATURE_VERSION, ITEM_FIELDS, pageFeatures, pageLayout, rawItems } from './features.js';
import { labelRanges } from './labels.js';
import { crc32, zipBlob } from './zip.js';

const PDF_MIME = 'application/pdf';
const ZIP_MIME = 'application/zip';
/** 分ける PDF の、ツールの中での名前（merge.js の sources の key）。 */
const SOURCE_KEY = 'source';
/** 分ける上限を覚えておく名前（この端末の中だけ）。 */
const LIMITS_KEY = 'pdf-book-splitter:limits';
/** 縮小画像の長い辺（px）。 */
const THUMB_LONG_SIDE = 240;
/** 文字情報を読むとき、これだけの頁ごとに一息つく（画面を固めないように）。 */
const BREATHE_EVERY = 16;
/** 同時に書き出す、分けたファイルの数の上限。 */
const PARTS_AT_ONCE = 8;
/** CRC-32 を一息に求める大きさ（数百 MB を一息に求めると画面が固まる）。 */
const CRC_CHUNK = 8 * 1024 * 1024;

const $ = (id) => document.getElementById(id);

/**
 * 分ける PDF。pages は頁ごとの手掛かり（文字そのものは、分け方を学ぶためのデータに残す分だけ）。
 * blob は中身（ページのメモリの外に置き、書き出すときに読み直す）。
 */
let source = null;
/** 分け方（頁の並び・分ける位置・区切りの候補とその順位・分けたファイルの名前に添える区切りの名前）。 */
let view = { order: [], starts: [], breaks: [], shown: [], ranks: [], labels: [], items: [], suggested: [] };
let limits = { ...DEFAULT_LIMITS };
/** 手で決めた分ける位置（頁の key の集まり）。null なら自動の提案に従う。 */
let manualSplits = null;
/** 手で決めた位置のうち、上限に収まるように選んだ位置（区切りの候補でないもの）。 */
let limitCuts = new Set();
/** 一覧で選んだファイル（の中の頁の key）。 */
let selectedKey = '';
/** 描き直したあとにキーボードの位置を戻す先（CSS のセレクタ）。 */
let refocus = '';
/** 境目を動かしたあと、帯の同じ見た目の位置に置く頁。 */
let keepAt = null;
/** 境目をドラッグしている間は、一覧を描き直さない。 */
let dragging = false;
/** 分けて検証した結果（分ける位置・名前が変わったら捨てる）。 */
let output = null;
/** 分ける PDF を選び直すたびに進める（読んでいる途中の結果を捨てるため）。 */
let generation = 0;
let splitting = false;
let saving = false;
/** 縮小画像（頁の位置 → URL の約束）。 */
const thumbs = new Map();
let previewIndex = -1;
let previewUrl = '';
const logLines = [];

/** 知らせ（赤字。空なら消す）。 */
function showMessage(text) {
  const box = $('message');
  box.style.color = 'red';
  box.textContent = text;
  if (text) log(`【注意】${text}`);
}

// --- 進み具合と、ログ ------------------------------------------------------------

function showProgress(text, fraction) {
  $('progress').hidden = false;
  $('progressText').textContent = text;
  const done = Math.max(0, Math.min(1, fraction));
  $('progressDone').style.width = `${done * 100}%`;
  $('progressBar').setAttribute('aria-valuenow', String(done));
}

function hideProgress() {
  $('progress').hidden = true;
}

function log(text) {
  const time = new Date().toLocaleTimeString('ja-JP', { hour12: false });
  logLines.push(`${time} ${text}`);
  $('logBox').hidden = false;
  renderLog();
}

function renderLog() {
  if ($('logBox').open) $('logText').textContent = logLines.join('\n');
}

async function copyLog() {
  const button = $('logCopyBtn');
  try {
    await navigator.clipboard.writeText(logLines.join('\n'));
    button.textContent = 'コピーしました';
  } catch {
    // 書き込めないブラウザでは、選んだ状態にして手でコピーしてもらう。
    const range = document.createRange();
    range.selectNodeContents($('logText'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    button.textContent = '選びました。コピーしてください';
  }
  setTimeout(() => (button.textContent = 'ログをコピー'), 2000);
}

function seconds(since, until = performance.now()) {
  return `${((until - since) / 1000).toFixed(1)} 秒`;
}

function megabytes(bytes) {
  return `${(bytes / MEGABYTE).toFixed(1)} MB`;
}

/** 一息つく（画面を描かせる）。 */
function breathe() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function isPdf(bytes) {
  // 先頭 1 KB のどこかに %PDF- がある（前にごみの付いたファイルも PDF として読める）。
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  return head.includes('%PDF-');
}

// --- 分ける PDF を読む --------------------------------------------------------------

/**
 * 頁ごとの大きさの見積もり（バイト）。スキャンの頁は JPEG の大きさに、ファイルの残り（文字情報・
 * 書体など）を頁の数で割った分を足す。分けたファイルは頁の中身をそのまま写すので、その大きさは
 * 頁の大きさの和にほぼなる。
 */
function pageBytes(size, scans, count) {
  const jpegs = Array.from({ length: count }, (_, index) =>
    (scans[index]?.images ?? []).reduce((total, image) => total + image.jpeg.length, 0)
  );
  const rest = Math.max(0, size - jpegs.reduce((a, b) => a + b, 0)) / count;
  return jpegs.map((jpeg) => jpeg + rest);
}

/** 頁ラベルの番号（算用数字だけの頁ラベルなら、その数。分ける位置の手掛かり——頁番号の戻り——に使う）。 */
function labelNumber(label) {
  return label !== null && /^\d+$/.test(label) ? Number(label) : null;
}

/**
 * PDF を選び直す（前の PDF と、その分け方・結果は捨てる）。
 *
 * @param {{name:string, load:(onProgress:(received:number, total:number) => void) => Promise<Uint8Array>}} picked
 */
async function openSource(picked) {
  const run = ++generation;
  closeSource();
  discardOutput();
  manualSplits = null;
  selectedKey = '';
  showMessage('');
  $('planSection').hidden = true;
  $('outputSection').hidden = true;
  $('sourceInfo').hidden = true;
  const started = performance.now();
  log(`「${picked.name}」を選びました`);
  let doc = null;
  try {
    showProgress(`「${picked.name}」を読み込んでいます`, 0);
    const bytes = await picked.load((received, total) =>
      showProgress(`「${picked.name}」を読み込んでいます`, (received / total) * 0.1)
    );
    if (run !== generation) return;
    if (!isPdf(bytes)) throw new Error('PDF ファイルではありません。');
    log(`「${picked.name}」を読み込みました（${megabytes(bytes.length)}、${seconds(started)}）`);
    // 中身は Blob にしてページのメモリの外に置き、書き出すときに読み直す。
    const blob = new Blob([bytes]);
    const size = bytes.length;
    showProgress(`「${picked.name}」の頁の画像を調べています`, 0.1);
    const { scans } = await findScanImages(bytes);
    // pdf.js には、写さずに渡す（読み直すときは Blob から）。
    doc = await openPdf(bytes, { transfer: true, reload: async () => new Uint8Array(await blob.arrayBuffer()) });
    const count = doc.numPages;
    const sizes = pageBytes(size, scans, count);
    const outline = await readOutline(doc);
    const labels = await doc.getPageLabels().catch(() => null);
    const pages = [];
    for (let index = 0; index < count; index++) {
      // 読んでいる間に選び直されたら、読むのをやめる（閉じるのは catch）。
      if (run !== generation) throw new Error('選び直されました');
      let items = [];
      try {
        ({ items } = await readPageText(doc, index));
      } catch (error) {
        // 文字情報を読めない頁は、文字の無い頁として扱う（区切りの手掛かりが減るだけ）。
        log(`${index + 1} 頁目の文字情報を読めませんでした（${error.message}）`);
      }
      const lines = groupLines(items);
      pages.push({
        index,
        label: labels?.[index] ?? null,
        bytes: sizes[index],
        outline: outline.get(index) ?? null,
        heading: chapterHeading(lines),
        toc: tocPage(lines),
        tocEntries: tocEntries(lines),
        running: runningHead(lines),
        layout: pageLayout(lines),
        rawItems: rawItems(items),
      });
      if (index % BREATHE_EVERY === 0) {
        showProgress(`「${picked.name}」の文字情報を読んでいます（${index + 1} / ${count} 頁）`, 0.2 + (index / count) * 0.8);
        await breathe();
      }
    }
    // 頁ごとに別の書体を持つ PDF で、読んだ書体を手放した回数（pdf-source.js の noteFonts）。
    const releases = await fontReleases(doc);
    source = { name: picked.name, blob, size, doc, pages, labelRanges: labelRanges(labels) };
    doc = null;
    const headings = pages.filter((page) => page.heading).length;
    const runs = pages.filter((page) => page.running).length;
    log(
      `「${picked.name}」を調べました（${count} 頁、しおり ${outline.size}、見出し ${headings} 頁、柱 ${runs} 頁、` +
        `頁ラベル ${labels ? 'あり' : 'なし'}${releases ? `、頁ごとに書体が違うので、読んだ書体を ${releases} 回手放しました` : ''}、${seconds(started)}）`
    );
    hideProgress();
    $('outputName').value = ensurePdfExtension(picked.name, '分けた PDF.pdf');
    $('sourceInfo').textContent = `「${picked.name}」: ${count} 頁・${megabytes(size)}`;
    $('sourceInfo').hidden = false;
    $('planSection').hidden = false;
    $('outputSection').hidden = false;
    refresh();
  } catch (error) {
    if (doc) await closePdf(doc);
    if (run !== generation) return;
    hideProgress();
    showMessage(`「${picked.name}」を読めませんでした（${error.message}）。`);
  }
}

/** 前の PDF を閉じ、縮小画像を手放す。 */
function closeSource() {
  if (source?.doc) closePdf(source.doc);
  source = null;
  for (const url of thumbs.values()) url.then((value) => value && URL.revokeObjectURL(value));
  thumbs.clear();
}

// --- 分け方 ------------------------------------------------------------------------

/** 頁の呼び方（頁ラベルがあればそれ、無ければ何枚目か）。 */
function displayLabel(entry) {
  const label = source.pages[entry.index].label;
  if (label === null || label === '') return `${entry.index + 1} 枚目`;
  return /^\d+$/.test(label) ? `${label} 頁` : label;
}

/**
 * 目次の項目が指す頁（並びの位置 → 目次の題）。目次の項目の頁番号を、目次の頁より後ろで最初に
 * その頁ラベルの番号を持つ頁に当てる（部ごとに頁番号を振り直す本で、前の部の頁に当てないように）。
 * 同じ頁を指す項目は、先のものを使う。目次の頁番号が扉の次の頁を指し、扉に同じ階層の見出しが
 * あれば、扉から始める。
 */
function tocStarts(pages) {
  const starts = new Map();
  pages.forEach((page, at) => {
    for (const { title, page: number } of page.tocEntries) {
      const index = pages.findIndex((other, k) => k > at && labelNumber(other.label) === number);
      if (index >= 0 && !starts.has(index)) starts.set(index, title);
    }
  });
  return new Map(
    [...starts].map(([index, title]) => {
      // 目次の項目は目次の頁より後ろを指すので、index は 1 以上。
      const before = !starts.has(index - 1) ? pages[index - 1].heading : null;
      return [before && headingRank(before) === headingRank(title) ? index - 1 : index, title];
    })
  );
}

/** 分け方を組み立て直し、描き直す。分けた結果は、分ける位置・名前が変わったら捨てる。 */
function refresh() {
  const { pages, name } = source;
  const order = pages.map((page) => ({ pageKey: `p${page.index}`, index: page.index }));
  const fromToc = tocStarts(pages);
  // 区切りらしさの手掛かり（split.js の breakCandidates・breakRanks）。名前には、目次の題があれば
  // それを使う（扉の文字より崩れていない）。
  const items = pages.map((page, index) => {
    const toc = fromToc.get(index) ?? null;
    return {
      fileKey: SOURCE_KEY,
      role: 'body',
      fileName: name,
      bytes: page.bytes,
      outline: page.outline,
      heading: toc ?? page.heading,
      running: page.running,
      number: labelNumber(page.label),
      toc,
      layout: page.layout,
    };
  });
  const breaks = breakCandidates(items);
  const ranks = breakRanks(items, breaks);
  // 自動の提案（手で決めたときも、分け方を学ぶためのデータに残すので求める）。
  const suggested = splitByRank(items, breaks, limits, ranks);
  const starts = manualSplits
    ? order.flatMap((entry, index) => (index > 0 && manualSplits.has(entry.pageKey) ? [index] : []))
    : suggested;
  const labels = partLabels(items, breaks, starts, { joinNext: !manualSplits, ranks });
  view = { order, starts, breaks, shown: seamCandidates(breaks, ranks), ranks, labels, items, suggested };
  if (output && output.key !== planKey()) discardOutput();
  renderPlan();
  renderDownloads();
}

/** 分ける中身（名前と分ける位置・区切りの名前）を 1 つの文字列にしたもの（変わったら、分けた結果を捨てる）。 */
function planKey() {
  return JSON.stringify([outputName(), view.starts, view.labels]);
}

/** 分けたファイルの名前の元（拡張子の付いた名前）。 */
function outputName() {
  return ensurePdfExtension($('outputName').value, ensurePdfExtension(source.name, '分けた PDF.pdf'));
}

function discardOutput() {
  output = null;
  $('verifyResult').hidden = true;
  renderDownloads();
}

/** その頁の前で分ける・分けないを切り替える（以後は、手で決めた位置に従う）。 */
function toggleSplit(pageKey) {
  keepSplits();
  limitCuts.delete(pageKey);
  const removed = manualSplits.delete(pageKey);
  if (!removed) manualSplits.add(pageKey);
  const entry = view.order.find((item) => item.pageKey === pageKey);
  log(`${displayLabel(entry)}の前で${removed ? '分けるのをやめました' : '分けます'}`);
  refresh();
  if (previewIndex >= 0) renderPreviewSplit();
}

/** 手で決める前なら、いまの分ける位置を、手で決めた位置の始まりにする。 */
function keepSplits() {
  if (manualSplits) return;
  const keyOf = (index) => view.order[index].pageKey;
  manualSplits = new Set(view.starts.map(keyOf));
  limitCuts = new Set(view.starts.filter((index) => !view.breaks[index]).map(keyOf));
}

/** その位置で分ける・分けうる訳。 */
function seamReason(index) {
  const candidate = view.breaks[index];
  if (candidate) return breakReason(candidate);
  return manualSplits && !limitCuts.has(view.order[index].pageKey) ? '手で決めた位置' : '上限に収まるように選んだ位置';
}

/** 自動の提案に戻す。 */
function autoSplits() {
  manualSplits = null;
  log('分ける位置を、自動の提案に戻しました');
  refresh();
}

/** 分ける上限を覚えておいたものから読む（読めなければ既定のまま）。 */
function loadLimits() {
  const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);
  try {
    const saved = JSON.parse(localStorage.getItem(LIMITS_KEY));
    if (saved) limits = { megabytes: positive(saved.megabytes), pages: positive(saved.pages) };
  } catch {
    // 覚えた値を読めなくても（保存を禁じたブラウザ・壊れた値）、既定の上限で使える。
  }
  $('limitMegabytes').value = limits.megabytes ?? '';
  $('limitPages').value = limits.pages ?? '';
}

/** 分ける上限を覚えておく（覚えておけなくても、この画面の間は使える）。 */
function saveLimits() {
  try {
    localStorage.setItem(LIMITS_KEY, JSON.stringify(limits));
  } catch {
    // 保存を禁じたブラウザなど。
  }
}

/** 上限の欄を変えたら、覚えておき、自動の提案をし直す。 */
function setLimit(key, input) {
  // 日本語入力のまま打った全角の数字も受ける。
  const value = normalizeDigits(input.value).replace(/．/g, '.').trim();
  const number = Number(value);
  if (value && (!(number > 0) || (key === 'pages' && !Number.isInteger(number)))) {
    showMessage(`上限は${key === 'pages' ? '1 以上の整数' : '0 より大きい数'}で入れてください（空なら上限なし）。`);
    input.value = limits[key] ?? '';
    return;
  }
  limits = { ...limits, [key]: value ? number : null };
  saveLimits();
  manualSplits = null;
  showMessage('');
  if (source) refresh();
}

// --- 描く：分けたファイルの一覧 ------------------------------------------------------

function smallButton(text, title, onClick, className = 'secondary') {
  const button = el(document, 'button', className, text);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.addEventListener('click', onClick);
  return button;
}

/** 描いた行の中身の要約（reconcile が、作り直すかどうかを決めるのに使う）。 */
const drawnAs = new WeakMap();

/**
 * 一覧を items の順に描く。中身の要約（sig）が前に描いたときと同じ行は、作り直さずに使う
 * （境目を動かすたびに、帯の縮小画像を作り直さないように）。
 *
 * @param {HTMLElement} list
 * @param {{key:string, sig:string, build:() => HTMLElement}[]} items
 */
function reconcile(list, items) {
  const drawn = new Map([...list.children].map((node) => [node.dataset.key, node]));
  const nodes = items.map(({ key, sig, build }) => {
    const node = drawn.get(key);
    if (node && drawnAs.get(node) === sig) return node;
    const fresh = build();
    fresh.dataset.key = key;
    drawnAs.set(fresh, sig);
    return fresh;
  });
  // もう出さない行（と、作り直した行の古いもの）を先に外し、残った行は動かさずに、並びの
  // 違うところだけ入れる・動かす。残った行まで外して入れ直すと、押している途中の行
  // （上限の欄から離れたときの描き直しと重なったもの）の押下が、ブラウザに捨てられる。
  const keep = new Set(nodes);
  for (const node of [...list.children]) if (!keep.has(node)) node.remove();
  let cursor = list.firstElementChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextElementSibling;
    else list.insertBefore(node, cursor);
  }
}

/** 縮小画像（描いていなければ描く。1 頁ずつ順に描く——pdf-source.js が並べる）。 */
function thumbOf(index) {
  if (!thumbs.has(index)) {
    const doc = source.doc;
    thumbs.set(
      index,
      renderPreview(doc, index, { longSide: THUMB_LONG_SIDE }).catch(() => '')
    );
  }
  return thumbs.get(index);
}

/** 頁の縮小画像のボタン（押すと拡大して見る）。 */
function thumbButton(entry) {
  const button = el(document, 'button', 'bs-thumb');
  button.type = 'button';
  button.title = `${displayLabel(entry)}を拡大して見る`;
  button.setAttribute('aria-label', button.title);
  const image = el(document, 'img');
  image.alt = '';
  button.append(image);
  thumbOf(entry.index).then((url) => {
    if (url) image.src = url;
  });
  button.addEventListener('click', () => openPreview(entry.index));
  return button;
}

/** 分ける位置の説明と、分けたファイルの一覧（頁の範囲・大きさの見積もり）。 */
function renderPlan() {
  const { order, starts } = view;
  const spans = splitRanges(order.length, starts);
  $('autoBtn').hidden = !manualSplits;
  const limited = limits.megabytes || limits.pages;
  let how;
  let why;
  if (manualSplits) {
    how = '手で決めた位置で';
    why = '手で分ける位置を外しました';
  } else {
    how = '上限を超えるので、確からしい区切りから順に';
    why = limited ? '上限に収まります' : '上限がありません';
  }
  const tail = order.length > 1 ? '下の一覧でファイルを選ぶと、その始まりと終わりを前後の頁を見ながら動かせます。' : '';
  $('planNote').textContent =
    spans.length > 1 ? `${spans.length} ファイルに分けます（${how}）。${tail}` : `1 ファイルにまとめます（${why}）。${tail}`;
  const at = order.findIndex((entry) => entry.pageKey === selectedKey);
  if (at < 0) selectedKey = '';
  const name = outputName();
  const plan = [];
  spans.forEach(({ start, end }, k) => {
    const selected = start <= at && at < end;
    if (!selected) {
      plan.push(partEntry({ start, end, k, count: spans.length, name, limited, controls: null }));
      return;
    }
    // 選んだファイルは、上（前のファイルとの間）に始まりの帯、下（次のファイルとの間）に
    // 終わりの帯を出す。本の最初と最後には境目が無いので、帯は出さない。
    const [first, last] = fileEdges(spans, k);
    const ids = [first.index !== null ? 'partEditorStart' : '', last.index !== null ? 'partEditorEnd' : ''].filter(Boolean);
    if (first.index !== null) plan.push(edgeEntry(first, 'before'));
    plan.push(partEntry({ start, end, k, count: spans.length, name, limited, controls: ids.join(' ') }));
    if (last.index !== null) plan.push(edgeEntry(last, 'after'));
    if (end - start >= 2) plan.push(splitEntry(start, end));
  });
  if (dragging) return;
  // 境目を動かしたあとは、動かした先の間を、動かす前と同じ見た目の位置に置く（帯が送られて
  // 見失わないように）。ファイルを選び直したとき・まとめたときは、真ん中に置く。
  const kept = new Map();
  if (keepAt !== null) {
    for (const strip of $('plan').querySelectorAll('.bs-edge-strip')) {
      const edge = strip.closest('.bs-edge').dataset.edge;
      const page = strip.querySelector(edge === keepAt.edge ? `.bs-edge-page[data-at="${keepAt.at}"]` : '.bs-edge-page.cut');
      kept.set(edge, page.getBoundingClientRect().left - strip.getBoundingClientRect().left);
    }
  }
  keepAt = null;
  reconcile($('plan'), plan);
  for (const editor of $('plan').querySelectorAll('[data-fresh]')) {
    delete editor.dataset.fresh;
    for (const strip of editor.querySelectorAll('.bs-edge-strip')) {
      const now = strip.querySelector('.bs-edge-page.cut').getBoundingClientRect().left - strip.getBoundingClientRect().left;
      strip.scrollLeft += now - (kept.get(strip.closest('.bs-edge').dataset.edge) ?? strip.clientWidth / 2);
    }
  }
  if (refocus) {
    // 押したボタンは描き直すと無くなるので、描き直したものへキーボードの位置を戻す（無ければそのまま）。
    $('plan').querySelector(refocus)?.focus();
    refocus = '';
  }
}

/** 一覧でファイルを選ぶ・選ぶのをやめる（start はそのファイルの最初の頁の位置）。 */
function selectPart(start, selected) {
  const key = view.order[start].pageKey;
  selectedKey = selected ? '' : key;
  refocus = `[data-key="part:${key}"] .bs-part-select`;
  // 上に始まりの帯が入っても（無くなっても）、押した行が画面の同じ高さに残るように送る。
  const row = () => $('plan').querySelector(`[data-key="part:${key}"]`).getBoundingClientRect().top;
  const before = row();
  renderPlan();
  document.documentElement.scrollTop += row() - before;
}

/** 分ける位置 from を to へ動かす（以後は、手で決めた位置に従う）。 */
function moveCut(from, to, edge) {
  keepSplits();
  keepAt = { edge, at: to };
  const { order } = view;
  for (const index of [from, to]) limitCuts.delete(order[index].pageKey);
  manualSplits.delete(order[from].pageKey);
  manualSplits.add(order[to].pageKey);
  // 選んだファイルの最初の頁を後ろへ動かしたら、選んだ頁も付いていく。
  if (selectedKey === order[from].pageKey && to > from) selectedKey = order[to].pageKey;
  refocus = `[data-edge="${edge}"] .bs-cut-marker`;
  log(`${displayLabel(order[from])}の前で分けていたのを、${displayLabel(order[to])}の前にしました`);
  refresh();
}

/** ファイルを 2 つに分ける（中の区切りのうち、いちばん確からしいもので。無ければ真ん中で）。 */
function splitPart(start, end) {
  toggleSplit(view.order[middleCut(view.ranks, start, end)].pageKey);
}

/**
 * 境目を動かせる範囲の頁を左右に並べた帯。上の段に今の境目（✂）、下の段に区切りの候補（▲）を
 * 置く。頁の段を横にスワイプすると帯が送られ、上の段で ✂ を左右にドラッグする（か、上の段を
 * 押す）と境目が動く。▲ を押すと、その候補へ動かす。✂ は矢印キーでも 1 頁ずつ動かせる。
 * 頁を押すと拡大して見る。位置は、頁の幅（--edge-page）の何倍かで決める。
 */
function edgeStrip({ title, index, from, to }) {
  const { order, shown, breaks } = view;
  const first = from - 1;
  const at = (k) => `calc(var(--edge-page) * ${k - first})`;
  const scroll = el(document, 'div', 'bs-edge-strip');
  const inner = el(document, 'div', 'bs-edge-inner');
  const rail = el(document, 'div', 'bs-edge-rail');
  const marker = el(document, 'button', 'bs-cut-marker', '✂');
  marker.type = 'button';
  marker.style.left = at(index);
  marker.setAttribute('aria-label', `${title}（${displayLabel(order[index])}の前）`);
  marker.title = '左右にドラッグするか、矢印キーで、境目を動かせます';
  // 読み上げでは、矢印キーで動かせるつまみ（スライダー）として伝える。
  marker.setAttribute('role', 'slider');
  marker.setAttribute('aria-valuemin', String(from));
  marker.setAttribute('aria-valuemax', String(to));
  marker.setAttribute('aria-valuenow', String(index));
  marker.setAttribute('aria-valuetext', `${displayLabel(order[index])}の前`);
  const move = (target) => moveCut(index, target, title);
  marker.addEventListener('pointerdown', (event) => dragCut(event, { scroll, inner, marker, index, from, to, at, move }));
  marker.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step || index + step < from || index + step > to) return;
    event.preventDefault();
    move(index + step);
  });
  // 上の段のほかのところを押すと、いちばん近い頁と頁の間へ動かす。
  rail.addEventListener('click', (event) => {
    if (event.target !== rail) return;
    const target = boundaryAt(inner, from, to, event.clientX);
    if (target !== index) move(target);
  });
  rail.append(marker);
  const pages = el(document, 'div', 'bs-edge-pages');
  const hints = el(document, 'div', 'bs-edge-hints');
  for (let k = first; k <= to; k++) {
    const page = el(document, 'div', `bs-edge-page${k === index ? ' cut' : ''}`);
    page.dataset.at = String(k);
    page.append(thumbButton(order[k]), el(document, 'span', null, displayLabel(order[k])));
    pages.append(page);
    // 候補の ▲ は、今の境目と重なっていても出す（今の境目なら、押せない印にする）。
    if (k >= from && shown[k]) {
      const reason = breakReason(breaks[k]);
      const hint =
        k === index
          ? el(document, 'span', 'bs-hint on', '▲')
          : smallButton('▲', `${title}を${displayLabel(order[k])}の前（${reason}）へ動かす`, () => move(k), 'bs-hint');
      hint.dataset.at = String(k);
      // 節などの見出し（読み違いもしやすい）は、薄い ▲ にする。
      if (shown[k] >= RANKS.section) hint.classList.add('weak');
      hint.style.left = at(k);
      hint.title = reason;
      hints.append(hint);
    }
  }
  inner.append(rail, pages, hints);
  scroll.append(inner);
  return scroll;
}

/** 帯の中の x（画面の位置）にいちばん近い頁と頁の間（並びの位置。from〜to に収める）。 */
function boundaryAt(inner, from, to, x) {
  const box = inner.getBoundingClientRect();
  const width = box.width / (to - from + 2);
  return Math.min(to, Math.max(from, from - 1 + Math.round((x - box.left) / width)));
}

/** 境目をドラッグするとき、帯の端からこれだけの内側に指が来たら、帯を送る（px）。 */
const DRAG_EDGE = 40;
/** そのとき、DRAG_TICK ミリ秒ごとに送る幅（px）。指を止めていても送り続ける。 */
const DRAG_STEP = 12;
const DRAG_TICK = 30;

/**
 * 今の境目（✂）を左右にドラッグして動かす。✂ は指にいちばん近い頁と頁の間へ付いていき、
 * 離したところへ境目を動かす。帯の端に指があれば、帯を送り続ける。ドラッグの間は一覧を描き
 * 直さない（renderPlan）。
 */
function dragCut(event, { scroll, inner, marker, index, from, to, at, move }) {
  event.preventDefault();
  marker.focus();
  marker.setPointerCapture(event.pointerId);
  dragging = true;
  let target = index;
  let x = event.clientX;
  const pages = [...inner.querySelectorAll('.bs-edge-page')];
  const hints = [...inner.querySelectorAll('.bs-hint')];
  const show = (position) => {
    marker.style.left = at(position);
    for (const page of pages) page.classList.toggle('cut', Number(page.dataset.at) === position);
    for (const hint of hints) hint.classList.toggle('on', Number(hint.dataset.at) === position);
  };
  const follow = () => {
    target = boundaryAt(inner, from, to, x);
    show(target);
  };
  const timer = setInterval(() => {
    const box = scroll.getBoundingClientRect();
    if (x < box.left + DRAG_EDGE) scroll.scrollLeft -= DRAG_STEP;
    else if (x > box.right - DRAG_EDGE) scroll.scrollLeft += DRAG_STEP;
    else return;
    follow();
  }, DRAG_TICK);
  const moved = (next) => {
    x = next.clientX;
    follow();
  };
  const stop = (drop) => {
    clearInterval(timer);
    marker.removeEventListener('pointermove', moved);
    marker.removeEventListener('pointerup', finish);
    marker.removeEventListener('pointercancel', cancel);
    marker.removeEventListener('lostpointercapture', cancel);
    dragging = false;
    if (drop && target !== index) {
      move(target);
    } else {
      // 動かさなければ ✂ と線を元へ戻し、ドラッグの間に止めていた描き直しをする。
      show(index);
      renderPlan();
    }
  };
  const finish = () => stop(true);
  const cancel = () => stop(false);
  marker.addEventListener('pointermove', moved);
  marker.addEventListener('pointerup', finish);
  marker.addEventListener('pointercancel', cancel);
  marker.addEventListener('lostpointercapture', cancel);
}

/** 境目を動かす帯に並べる、今の境目の前後の頁の数。 */
const STRIP_REACH = 20;

/**
 * 選んだファイルの始まりと終わり（の境目）。index は境目の位置（その頁の前で分ける）、
 * low・high は動かせる範囲（前後のファイルが空にならない範囲）。本の最初・最後なら index は null。
 * 帯に並べるのは、今の境目の前後 STRIP_REACH 頁まで（端まで動かせば、帯はそこを中心に描き直す）。
 */
function fileEdges(spans, k) {
  const { start, end } = spans[k];
  return [
    { title: '始まり', side: '前', index: k > 0 ? start : null, low: spans[k - 1]?.start + 1, high: end - 1 },
    { title: '終わり', side: '次', index: k < spans.length - 1 ? end : null, low: start + 1, high: spans[k + 1]?.end - 1 },
  ].map((edge) =>
    edge.index === null
      ? edge
      : { ...edge, from: Math.max(edge.low, edge.index - STRIP_REACH), to: Math.min(edge.high, edge.index + STRIP_REACH) }
  );
}

/** 境目を動かす欄。その境目で分ける訳と、境目を動かす頁の帯、前後のファイルとまとめるボタン。 */
function edgeRow(edge) {
  const { title, side, index } = edge;
  const { order } = view;
  const row = el(document, 'div', 'bs-edge');
  row.dataset.edge = title;
  const head = el(document, 'div', 'bs-edge-head');
  head.append(
    el(document, 'strong', null, title),
    el(document, 'span', 'bs-edge-reason', `${displayLabel(order[index])}の前で分ける（${seamReason(index)}）`)
  );
  const tools = el(document, 'div', 'bs-edge-tools');
  tools.append(
    smallButton(`${side}のファイルとまとめる`, `この境目で分けるのをやめて、${side}のファイルとまとめる`, () =>
      toggleSplit(order[index].pageKey)
    )
  );
  row.append(head, edgeStrip(edge), tools);
  return row;
}

/** 選んだファイルの上（始まり）か下（終わり）に出す、境目を動かす欄。 */
function edgeEntry(edge, place) {
  const { order, shown, breaks } = view;
  const { index, from, to } = edge;
  const near = order.slice(from - 1, to + 1).map((entry, k) => {
    const at = from - 1 + k;
    return [displayLabel(entry), shown[at] ? [shown[at], breakReason(breaks[at])] : null];
  });
  const sig = JSON.stringify([edge, seamReason(index), near]);
  const build = () => {
    const item = el(document, 'li', `bs-part-editor ${place}`);
    item.id = place === 'before' ? 'partEditorStart' : 'partEditorEnd';
    // 描いたあとに、帯を今の境目まで送る（renderPlan）。
    item.dataset.fresh = 'true';
    item.append(edgeRow(edge));
    return item;
  };
  return { key: `edge-${place}:${order[index].pageKey}`, sig, build };
}

/** 選んだファイルの下に出す、2 つに分けるボタン。 */
function splitEntry(start, end) {
  const build = () => {
    const item = el(document, 'li', 'bs-part-tools');
    item.append(
      smallButton('このファイルを 2 つに分ける', 'このファイルの中の区切りの候補（無ければ真ん中）で 2 つに分ける', () =>
        splitPart(start, end)
      )
    );
    return item;
  };
  return { key: `split:${view.order[start].pageKey}`, sig: `${start}-${end}`, build };
}

/** 上限に対する大きさの割合（大きさ・頁数のうち、上限に近い方）。 */
function limitRatio(pages, bytes) {
  const { megabytes: mb, pages: most } = limits;
  return Math.max(mb ? bytes / (mb * MEGABYTE) : 0, most ? pages / most : 0);
}

/** 上限に対する大きさの棒。 */
function limitBar(pages, bytes) {
  const ratio = limitRatio(pages, bytes);
  const bar = el(document, 'span', 'bs-part-bar');
  bar.title = `上限の ${Math.round(ratio * 100)}%`;
  const fill = el(document, 'span');
  fill.style.width = `${Math.min(100, Math.round(ratio * 100))}%`;
  bar.append(fill);
  return bar;
}

/** 一覧の、分けたファイル（1 ファイルにまとめるときは、そのファイル）の行。押すと選ぶ。 */
function partEntry({ start, end, k, count, name, limited, controls }) {
  const selected = controls !== null;
  const { order, breaks, labels } = view;
  const pages = end - start;
  const bytes = order.slice(start, end).reduce((sum, entry) => sum + source.pages[entry.index].bytes, 0);
  const over = overLimit(pages, bytes, limits);
  const range = pages > 1 ? `${displayLabel(order[start])}〜${displayLabel(order[end - 1])}` : displayLabel(order[start]);
  const reason = breaks[start] ? `・${breakReason(breaks[start])}から` : '';
  const text = `${partFileName(name, k, count, labels[k])}: ${range}（${pages} 頁・約 ${megabytes(bytes)}${reason}）`;
  const sig = JSON.stringify([start, text, over, limited ? limitRatio(pages, bytes) : null, selected]);
  const build = () => {
    const item = el(document, 'li', `bs-part${over ? ' warn' : ''}${selected ? ' selected' : ''}`);
    // 行の全体がボタン。押すと、そのファイルの始まりと終わりを動かす欄を開く・閉じる。
    const button = el(document, 'button', 'bs-part-select');
    button.type = 'button';
    button.setAttribute('aria-expanded', String(selected));
    if (controls) button.setAttribute('aria-controls', controls);
    button.title = selected ? '閉じる' : 'このファイルの始まりと終わりを動かす';
    // 最初の頁の縮小画像（どこから始まるファイルか、絵で分かるように）。
    const thumb = el(document, 'img', 'bs-part-thumb');
    thumb.alt = '';
    thumbOf(order[start].index).then((url) => {
      if (url) thumb.src = url;
    });
    button.append(thumb, el(document, 'span', 'bs-part-name', text));
    if (over) button.append(el(document, 'span', 'hint', '上限を超えています'));
    if (limited) button.append(limitBar(pages, bytes));
    button.addEventListener('click', () => selectPart(start, selected));
    item.append(button);
    return item;
  };
  return { key: `part:${order[start].pageKey}`, sig, build };
}

// --- 拡大表示 ----------------------------------------------------------------------

async function openPreview(index) {
  previewIndex = index;
  // 開いている間は、ほかの頁の縮小画像を押せない（モーダル）ので、開くのはいつも閉じているとき。
  $('previewDialog').showModal();
  renderPreviewFrame();
}

async function renderPreviewFrame() {
  const index = previewIndex;
  const entry = view.order[index];
  $('previewTitle').textContent = `${displayLabel(entry)}（${index + 1} / ${view.order.length} 枚目）`;
  $('previewPrevBtn').disabled = index <= 0;
  $('previewNextBtn').disabled = index >= view.order.length - 1;
  renderPreviewSplit();
  $('previewImage').removeAttribute('src');
  const url = await renderPreview(source.doc, index).catch(() => '');
  // 描いている間に、別の頁へ移った・閉じたら使わない。
  if (index !== previewIndex) {
    if (url) URL.revokeObjectURL(url);
    return;
  }
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = url;
  if (url) $('previewImage').src = url;
}

/** 拡大表示の、その頁から分けるかどうか（最初の頁は、分けようがないので出さない）。 */
function renderPreviewSplit() {
  const index = previewIndex;
  $('previewSplit').hidden = index <= 0;
  if (index <= 0) return;
  const split = view.starts.includes(index);
  $('previewSplitText').textContent = split
    ? `この頁から新しいファイルにします（${seamReason(index)}）。`
    : view.breaks[index]
      ? `区切りの候補です（${breakReason(view.breaks[index])}）。`
      : '';
  $('previewSplitBtn').textContent = split ? 'ここで分けない' : 'ここから分ける';
}

/** 前・次の頁へ（端では、そのボタンを押せない）。 */
function stepPreview(delta) {
  previewIndex += delta;
  renderPreviewFrame();
}

function closePreview() {
  previewIndex = -1;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = '';
  $('previewImage').removeAttribute('src');
  if ($('previewDialog').open) $('previewDialog').close();
}

// --- 分けて検証する ----------------------------------------------------------------

/**
 * CRC-32（ZIP にまとめるときに要る）。数百 MB を一息に求めると画面が固まるので、少しずつ求めて、
 * 間に一息つく。
 */
async function checksum(bytes) {
  let crc = 0;
  for (let at = 0; at < bytes.length; at += CRC_CHUNK) {
    crc = crc32(bytes.subarray(at, at + CRC_CHUNK), crc);
    await breathe();
  }
  return crc;
}

/** 同じ並びの指紋か。 */
function sameDigests(a, b) {
  return a.length === b.length && a.every((digest, k) => digest === b[k]);
}

/**
 * 分けたファイルを書き出し（元のファイルは 1 度だけ読む）、書き出したものを読み直して、頁ごとに
 * 元の頁と描く中身の指紋（merge.js の pageDigest）を突き合わせる。分けたファイルは Blob にして
 * ページのメモリの外に置く。
 */
async function splitAndVerify() {
  const { order, starts, labels } = view;
  const spans = splitRanges(order.length, starts);
  const name = outputName();
  const key = planKey();
  const from = source;
  const count = spans.length;
  const parts = spans.map(({ start, end }, k) => {
    const fileName = partFileName(name, k, count, labels[k]);
    return {
      fileName,
      pages: end - start,
      order: order.slice(start, end).map((entry) => ({ fileKey: SOURCE_KEY, pageIndex: entry.index })),
      title: fileName.replace(/\.pdf$/i, ''),
      labels: sliceLabelRanges(source.labelRanges, start, end),
    };
  });
  splitting = true;
  $('splitBtn').disabled = true;
  discardOutput();
  showMessage('');
  const started = performance.now();
  log(`分けて書き出します（${count} ファイル・${order.length} 頁）`);
  try {
    const stash = blobStash();
    const writers = [];
    for (const [k] of parts.entries()) writers.push(await stash.writer(String(k)));
    const { blob } = source;
    const sources = new Map([[SOURCE_KEY, { name: source.name, load: async () => new Uint8Array(await blob.arrayBuffer()) }]]);
    // 同時に書き出すのは PARTS_AT_ONCE ファイルまで（何百にも分けても、組み立て中の PDF を何百も同時に
    // 持たない。そのたびに元のファイルを読み直す）。
    const results = [];
    for (let at = 0; at < count; at += PARTS_AT_ONCE) {
      const batch = parts.slice(at, at + PARTS_AT_ONCE);
      const done = results.length;
      results.push(
        ...(await writeMergedPdfs({
          sources,
          parts: batch.map((part, k) => ({ ...part, write: (chunk) => writers[at + k].write(chunk) })),
          infoFrom: SOURCE_KEY,
          onProgress: (pages, total) =>
            showProgress('分けたファイルを書き出しています', ((done + (pages / total) * batch.length) / count) * 0.6),
        }))
      );
    }
    const outputs = [];
    for (const [k, part] of parts.entries()) {
      const data = await writers[k].close();
      showProgress(`「${part.fileName}」を確かめています`, 0.6 + (k / count) * 0.4);
      const bytes = new Uint8Array(await data.arrayBuffer());
      const digests = await pageDigests(bytes);
      const crc = await checksum(bytes);
      outputs.push({ ...part, data, size: bytes.length, crc, ok: sameDigests(digests, results[k].digests), actual: digests.length });
    }
    // 書き出している間に、分ける PDF・分ける位置・名前が変わったら、その結果は使わない。
    if (source !== from || planKey() !== key) {
      log('書き出している間に分け方が変わったので、書き出したファイルを捨てました');
      showMessage('書き出している間に分け方が変わりました。もう一度「分けて検証する」を押してください。');
      return;
    }
    output = { key, parts: outputs };
    log(`分けて確かめました（${count} ファイル、${seconds(started)}）`);
    renderVerify();
    renderDownloads();
  } catch (error) {
    showMessage(`分けられませんでした（${error.message}）。`);
  } finally {
    splitting = false;
    $('splitBtn').disabled = false;
    hideProgress();
  }
}

function renderVerify() {
  const box = $('verifyResult');
  const { parts } = output;
  const ok = parts.every((part) => part.ok);
  const pages = parts.reduce((sum, part) => sum + part.actual, 0);
  box.className = `bs-verify ${ok ? 'ok' : 'ng'}`;
  const lines = [
    ok
      ? `検証できました。${parts.length} ファイル・計 ${pages} 頁すべてが、元の頁と描く中身まで一致しています。`
      : '検証で食い違いが見つかりました。',
  ];
  for (const part of parts) {
    lines.push(
      `${part.fileName}: ${part.actual} 頁・${megabytes(part.size)}` +
        (part.ok ? '' : `（元の頁と一致しません。並べた頁 ${part.pages}）`) +
        (overLimit(part.actual, part.size, limits) ? '。上限を超えました（分ける位置を足して、分け直してください）' : '')
    );
  }
  box.replaceChildren(...lines.map((line) => el(document, 'p', null, line)));
  box.hidden = false;
}

/** 保存のボタン（ZIP にまとめてと、分けたファイルごと）。 */
function renderDownloads() {
  const parts = output?.parts ?? [];
  $('zipBtn').disabled = !output;
  $('partDownloads').hidden = !parts.length;
  $('partDownloads').replaceChildren(
    ...parts.map((part) => {
      const item = el(document, 'li', 'bs-part');
      item.append(
        el(document, 'span', null, `${part.fileName}（${part.actual} 頁・${megabytes(part.size)}）`),
        smallButton('ダウンロード', `「${part.fileName}」をダウンロード`, () => save(part.data, part.fileName, part.size, PDF_MIME))
      );
      return item;
    })
  );
}

/** 分けたファイルを ZIP にまとめて保存する（中身は読まずに、Blob の部品にする）。 */
async function downloadZip() {
  const { parts } = output;
  const fileName = outputName().replace(/\.pdf$/i, '.zip');
  let blob;
  try {
    blob = zipBlob(parts.map((part) => ({ name: part.fileName, data: part.data, size: part.size, crc: part.crc })));
  } catch (error) {
    showMessage(error.message);
    return;
  }
  await save(blob, fileName, blob.size, ZIP_MIME);
}

async function save(data, fileName, size, type) {
  saving = true;
  log(`「${fileName}」を保存します（${megabytes(size)}）`);
  const method = saveMethod(size, navigator);
  if (isMobile(navigator) && method === 'download') {
    log('大きいので、共有シートではなく、ダウンロード（既定のダウンロードフォルダ）に保存します');
  }
  const how = await savePdf(data, fileName, navigator, method, type).finally(() => {
    saving = false;
  });
  if (how === 'shared') log(`「${fileName}」を共有シートに渡しました`);
  else if (how === 'downloaded') log(`「${fileName}」をダウンロードしました`);
}

/** 頁ラベルの、頁番号の構造（分け方を学ぶためのデータに残す。版 5 の numbering の形）。 */
function numberingOf(pages, index) {
  const numbered = pages.map((page) => /^(?:\d+-)*\d+$/.test(page.label ?? ''));
  const first = numbered.indexOf(true);
  const last = numbered.lastIndexOf(true);
  const label = pages[index].label ?? '';
  const parts = numbered[index] ? label.split('-').map(Number) : null;
  const role = numbered[index] || (first >= 0 && index > first && index < last) ? 'body' : first >= 0 && index > last ? 'back' : 'front';
  return {
    role,
    number: parts ? parts.at(-1) : null,
    prefix: parts && parts.length > 1 ? parts.slice(0, -1) : null,
    branch: null,
    part: null,
    section: null,
  };
}

/**
 * 分け方を学ぶためのデータ（頁ごとの特徴と、今の分け方を正解としたもの）を JSON で保存する。
 * 手で直した分け方を集めて、区切りの判定を学ばせるため（この端末に保存するだけで、どこにも送らない）。
 */
async function saveTrainingData() {
  const { order, items, breaks, ranks, starts, suggested } = view;
  const features = pageFeatures(items, breaks, ranks);
  const cut = new Set(starts);
  const proposed = new Set(suggested);
  const data = {
    version: FEATURE_VERSION,
    createdAt: new Date().toISOString(),
    // どのツールで作ったか（PDF 分割ツールは、1 つの PDF の頁ラベルから頁番号の構造を読む）。
    tool: 'pdf-book-splitter',
    files: [source.name],
    limits,
    manual: Boolean(manualSplits),
    itemFields: ITEM_FIELDS,
    pages: order.map((entry, index) => {
      const page = source.pages[entry.index];
      return {
        label: displayLabel(entry),
        start: cut.has(index) ? 1 : 0,
        suggested: proposed.has(index) ? 1 : 0,
        features: features[index],
        bytes: page.bytes,
        reason: breaks[index] ? breakReason(breaks[index]) : '',
        running: page.running,
        largest: page.layout.largest,
        items: JSON.parse(page.rawItems),
        ocrItems: [],
        numbering: numberingOf(source.pages, entry.index),
      };
    }),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  await save(bytes, `${outputName().replace(/\.pdf$/i, '')}_分け方.json`, bytes.length, 'application/json');
}

// --- 入口 --------------------------------------------------------------------

async function pickFromDrive() {
  const picked = await pickFile({ title: '分ける PDF を選択', mimeTypes: PDF_MIME });
  if (!picked) return;
  openSource({
    name: picked.name,
    load: (onProgress) => downloadDriveFile(picked, { onProgress, toolApi: '/api/tools/pdf-book-splitter' }),
  });
}

function pickLocal(fileList) {
  const file = [...fileList].find((item) => item.type === PDF_MIME || /\.pdf$/i.test(item.name));
  if (!file) {
    showMessage('PDF ファイルを選んでください。');
    return;
  }
  openSource({
    name: file.name,
    load: async (onProgress) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      onProgress(bytes.length, bytes.length);
      return bytes;
    },
  });
}

function wireUp() {
  loadLimits();
  $('driveBtn').addEventListener('click', pickFromDrive);
  $('localBtn').addEventListener('click', () => $('localInput').click());
  $('localInput').addEventListener('change', (event) => {
    pickLocal(event.target.files);
    event.target.value = '';
  });
  const zone = $('sourceSection');
  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    zone.classList.add('dragging');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragging'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('dragging');
    if (event.dataTransfer?.files?.length) pickLocal(event.dataTransfer.files);
  });
  connectHelpTips();
  $('limitMegabytes').addEventListener('change', (event) => setLimit('megabytes', event.target));
  $('limitPages').addEventListener('change', (event) => setLimit('pages', event.target));
  $('autoBtn').addEventListener('click', autoSplits);
  // 名前は区切りの候補を変えないので、分けたファイルの名前だけを描き直す（打つたびに分け方を求め直さない）。
  $('outputName').addEventListener('input', () => {
    if (output && output.key !== planKey()) discardOutput();
    renderPlan();
  });
  $('splitBtn').addEventListener('click', splitAndVerify);
  $('zipBtn').addEventListener('click', downloadZip);
  $('trainingBtn').addEventListener('click', saveTrainingData);
  $('logCopyBtn').addEventListener('click', copyLog);
  $('logBox').addEventListener('toggle', renderLog);
  $('previewPrevBtn').addEventListener('click', () => stepPreview(-1));
  $('previewNextBtn').addEventListener('click', () => stepPreview(1));
  $('previewCloseBtn').addEventListener('click', closePreview);
  $('previewSplitBtn').addEventListener('click', () => toggleSplit(view.order[previewIndex].pageKey));
  $('previewDialog').addEventListener('close', () => {
    if (previewIndex >= 0) closePreview();
  });
  // 書き出している・保存している途中にページを離れようとしたら、確かめる。
  window.addEventListener('beforeunload', (event) => {
    if (splitting || saving) event.preventDefault();
  });
}

startPage({
  usesApi: true,
  preparing: '準備をしています…',
  prepare: async () => {
    wireUp();
  },
});
