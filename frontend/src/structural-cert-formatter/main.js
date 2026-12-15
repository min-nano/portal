// 構造計算安全証明書 作成ツール。
//
// フォームの入力を、バックエンドがリポジトリにある Typst の雛形で組版して PDF に
// し（選んだ選択肢には印。番号は ○、□ はレ点）、Drive へ保存する。フォームの
// 項目定義は /config が配信する（証明書マッピングが単一の情報源で、この画面には
// 項目を持たない）。
//
// 証明書の右上に刷る証明者（建築士と建築士事務所）は、全員共通の設定として
// タイトル右の「証明者」の「設定」で入力する（/certifier）。未設定のあいだは
// 保存できない。氏名を押すと、今の証明者で組んだ何も記入していない証明書を
// ポップアップで見られる（/preview）。
//
// 作成だけでなく編集にも対応する。ファイル操作の考え方は通常のアプリと同じで、
// 「新規作成 / 開く / 保存 / 別名で保存」の 4 つ。開いているファイルがあれば
// 保存はそこへの上書き（Drive の版履歴が残る）、新規保存・別名保存のときだけ
// 保存ダイアログでファイル名と保存先フォルダを指定する。未保存のまま別の
// ファイルへ移ろうとしたときは、保存するかどうかを尋ねる。
//
// 保存・未保存確認のダイアログは、PDF を成果物とする他のツールと共通なので
// ../save-dialogs.js にある。

import '../styles.css';
import '../components/index.js';
import { startPage } from '../page-start.js';
import { apiGet, apiPostFile, apiSendJson } from '../api.js';
import { pickFile } from '../drive-picker.js';
import { askSaveAs, askUnsaved } from '../save-dialogs.js';
import { connectTemplatePreview } from '../template-preview.js';
import {
  applyFormData,
  buildForm as buildFormInto,
  collectFormData as collectFormDataFrom,
  revealMissingFields,
  syncFieldsFromPicker,
} from './form-dom.js';
import {
  canOverwrite,
  confirmSaveMessage,
  ensurePdfExtension,
  saveHintMessage,
  saveModeFor,
  unsavedPromptMessage,
} from '../pdf-file-ops.js';
import {
  defaultSaveName,
  emptyFormData,
  formSignature,
  mergeFormData,
  tooLongFields,
  validateFormData,
} from './form-logic.js';

const TOOL_API = '/api/tools/structural-cert-formatter';

const PDF_MIME = 'application/pdf';

let config = null; // /config の応答（text_fields / choice_groups / sections）
let certifierConfigured = false; // /certifier の応答（証明者が設定済みか）
// 保存してある証明者の値（設定のダイアログを開いたときの初期値）。
let savedCertifier = {};
let sourceFile = null; // 開いているファイル（Drive 上の PDF）。{ id, name }
// 今開いている文書の名前。保存ダイアログの初期値に使う（空ならフォームから作る）。
let documentName = '';
// 直前に保存したフォルダ。続けて保存するときに選び直さずに済むよう覚えておく。
let lastFolder = null; // { id, name }
// 最後に保存・読み込みした時点のフォーム内容。今の内容と違えば未保存の変更がある。
let savedSignature = '';

function showMessage(text, color) {
  const msg = document.getElementById('message');
  msg.style.color = color;
  msg.innerText = text;
}

function showWarnings(warnings) {
  const list = document.getElementById('warnings');
  list.innerHTML = '';
  list.hidden = !warnings || warnings.length === 0;
  (warnings || []).forEach((text) => {
    const li = document.createElement('li');
    li.textContent = text;
    list.appendChild(li);
  });
}

function showResult(link, fileName) {
  const box = document.getElementById('result');
  const anchor = document.getElementById('resultLink');
  box.hidden = !link;
  if (link) {
    anchor.href = link;
    anchor.textContent = `Google Drive で「${fileName}」を開く`;
  }
}

function updateSubmitState() {
  const ready = Boolean(config) && certifierConfigured;
  document.getElementById('submitBtn').disabled = !ready;
  document.getElementById('saveAsBtn').disabled = !ready;
}

// --- 証明者（全員共通の設定） -------------------------------------------------

// 表示はタイトル横の狭い場所なので、名前は 1 行に収めて省略する
// （全体は title 属性でホバー時に読める）。設定済みなら、名前を押すと
// 今の証明者で組んだ何も記入していない証明書をポップアップで見られる。
function showCertifierName(text, configured) {
  const el = document.getElementById('certifierName');
  el.textContent = text;
  el.title = configured ? `${text}（押すと証明書の見本を表示します）` : text;
  el.className = configured ? 'name' : 'unset';
  el.disabled = !configured;
}

function applyCertifierStatus(status) {
  certifierConfigured = status.configured;
  savedCertifier = status.certifier;
  showCertifierName(status.configured ? savedCertifier.name : '未設定', status.configured);
  updateSubmitState();
}

async function refreshCertifierStatus() {
  try {
    applyCertifierStatus(await apiGet(`${TOOL_API}/certifier`));
  } catch (error) {
    // 狭い表示欄に長い文言は入らないので、理由は画面下のメッセージ欄に出す。
    certifierConfigured = false;
    showCertifierName('取得できません', false);
    showMessage(error.message, 'red');
    updateSubmitState();
  }
}

// 設定のダイアログ（overlay.html）。欄の data-certifier が API の項目名。
// 閉じるのはキャンセル・Esc・保存できたとき。開くたびに保存してある値から
// 始めるので、保存せずに閉じた入力は次に開いたときに残らない。
function certifierInputs() {
  return [...document.querySelectorAll('#certifierBox [data-certifier]')];
}

function openCertifier() {
  certifierInputs().forEach((input) => {
    input.value = savedCertifier[input.dataset.certifier] || '';
  });
  document.getElementById('certifierError').textContent = '';
  document.getElementById('certifierBox').showModal();
}

function closeCertifier() {
  document.getElementById('certifierBox').close();
}

async function saveCertifier() {
  const values = Object.fromEntries(
    certifierInputs().map((input) => [input.dataset.certifier, input.value.trim()])
  );
  const button = document.getElementById('certifierSaveBtn');
  button.disabled = true;
  try {
    applyCertifierStatus(await apiSendJson(`${TOOL_API}/certifier`, 'PUT', values));
    closeCertifier();
    showMessage('証明者を保存しました。', 'green');
  } catch (error) {
    // ダイアログの下のページには見えないので、ダイアログの中に出す。
    document.getElementById('certifierError').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

// --- Drive からの選択（../drive-picker.js） ---------------------------------

// 開く PDF・保存先フォルダの 2 用途。選ぶ画面は drive-picker.js に任せ、
// ここでは「何を選ばせるか」だけを持つ。選ばれた後の処理は呼び出し側。
const PICKERS = {
  source: {
    title: '編集する証明書 PDF を選択',
    mimeTypes: PDF_MIME,
  },
  destination: {
    title: 'PDF の保存先フォルダを選択',
    selectFolder: true,
  },
};

/** ファイル選択を開いて選択結果を返す。キャンセル・失敗はどちらも null。 */
async function chooseFromDrive(kind) {
  try {
    return await pickFile(PICKERS[kind]);
  } catch (error) {
    showMessage(error.message, 'red');
    return null;
  }
}

async function openFromDrive() {
  if (!(await confirmDiscardChanges('読み込み'))) return;
  const file = await chooseFromDrive('source');
  if (!file) return;
  showMessage('読み込んでいます...', '#333');
  try {
    const parsed = await apiSendJson(`${TOOL_API}/certificates/parse-drive`, 'POST', {
      fileId: file.id,
    });
    applyParsed(parsed);
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

// Drive ではなく手元の PDF から読み込む経路（解析するだけで Drive には
// 保存しない）。
async function openUploaded() {
  if (!(await confirmDiscardChanges('読み込み'))) return;
  document.getElementById('uploadInput').click();
}

async function uploadFile(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  // 同じファイルを選び直したときも change が起きるようにしておく。
  event.target.value = '';
  showMessage('PDF を解析しています...', '#333');
  try {
    const parsed = await apiPostFile(`${TOOL_API}/certificates/parse`, file);
    applyParsed(parsed);
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

// --- フォームの組み立て -----------------------------------------------------

function sectionsRoot() {
  return document.getElementById('sections');
}

function buildForm() {
  buildFormInto(sectionsRoot(), config);
  // 日付ピッカーの選択は、証明書に刷る和暦の欄へその都度書き戻す。
  const picker = sectionsRoot().querySelector('[data-date-picker]');
  if (picker) {
    picker.addEventListener('change', () => syncFieldsFromPicker(sectionsRoot()));
  }
}

function collectFormData() {
  return collectFormDataFrom(sectionsRoot(), config);
}

function applyToForm(data) {
  applyFormData(sectionsRoot(), data);
}

// 証明日は当日であることがほとんどなので、新規作成では今日を入れておく。
function prefillToday() {
  const root = sectionsRoot();
  const picker = root.querySelector('[data-date-picker]');
  if (!picker || picker.value) return;
  const now = new Date();
  picker.value =
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}` +
    `-${String(now.getDate()).padStart(2, '0')}`;
  syncFieldsFromPicker(root);
}

// --- 開いているファイル -----------------------------------------------------

function applyParsed(parsed) {
  applyToForm(mergeFormData(config, parsed));
  setSourceFile(parsed.file && parsed.file.id ? parsed.file : null, parsed);
  // 開いたファイルの名前を、そのまま次の保存の既定にする。
  documentName = parsed.suggestedFileName || '';
  showWarnings(parsed.warnings);
  showResult('', '');
  showMessage('読み込みました。内容を編集して保存してください。', 'green');
  markSaved();
}

function setSourceFile(file, parsed) {
  sourceFile = file;
  const noteEl = document.getElementById('sourceNote');

  document.getElementById('sourceName').textContent = file
    ? file.name
    : 'なし（新規作成）';
  refreshSaveButtons();

  if (parsed && parsed.source === 'content') {
    noteEl.hidden = false;
    noteEl.textContent =
      'このツール以外で作られた PDF のため、本文から内容を推定して読み込みました。';
  } else if (parsed && !file) {
    noteEl.hidden = false;
    noteEl.textContent =
      'アップロードした PDF は Drive 上のファイルではないため、上書きはできません。' +
      '「保存」を押すと保存先を選んで新しいファイルとして保存します。';
  } else {
    noteEl.hidden = true;
    noteEl.textContent = '';
  }
  updateSubmitState();
}

// 保存先は開いているファイルそのものなので、「保存」の意味もそれに合わせる。
function refreshSaveButtons() {
  document.getElementById('submitBtn').innerText = canOverwrite(sourceFile)
    ? '上書き保存'
    : '保存';
  document.getElementById('saveHint').textContent = saveHintMessage(sourceFile);
}

/** 今の内容を「保存済み」として覚える（以降の変更が未保存の変更になる）。 */
function markSaved() {
  savedSignature = formSignature(collectFormData());
}

function hasUnsavedChanges() {
  if (!config) return false;
  return formSignature(collectFormData()) !== savedSignature;
}

/**
 * 未保存の入力があるまま別のファイルへ移ってよいかを尋ねる。
 *
 * 通常のアプリと同じ 3 択で、「保存する」を選んだら保存まで済ませてから進む。
 * 続けてよければ true、取りやめなら false。
 */
async function confirmDiscardChanges(action) {
  if (!hasUnsavedChanges()) return true;
  const choice = await askUnsaved(unsavedPromptMessage(sourceFile, action));
  if (choice === 'cancel') return false;
  if (choice === 'save') return saveCurrent();
  return true;
}

async function newDocument() {
  if (!(await confirmDiscardChanges('新規作成'))) return;
  applyToForm(emptyFormData(config));
  prefillToday();
  setSourceFile(null, null);
  documentName = '';
  showWarnings([]);
  showResult('', '');
  showMessage('新規作成にしました。', '#333');
  markSaved();
}

// --- 保存 -------------------------------------------------------------------

/** 「保存」。開いているファイルがあれば上書き、なければ保存先を選んで新規保存。 */
function saveCurrent() {
  return save(saveModeFor(sourceFile));
}

/** 保存する。保存できたら true。 */
async function save(mode) {
  const data = collectFormData();

  const missing = validateFormData(config, data);
  if (missing.length > 0) {
    // 折り畳んだ節の中に入力漏れが隠れないよう、その節を開いてから知らせる。
    revealMissingFields(sectionsRoot());
    showMessage('次の項目を入力してください: ' + missing.join('、'), 'red');
    return false;
  }

  const tooLong = tooLongFields(config, data);
  if (tooLong.length > 0) {
    showMessage('次の項目が長すぎます: ' + tooLong.join('、'), 'red');
    return false;
  }

  if (mode === 'overwrite') {
    // 上書きは同じファイルへの書き戻しなので、名前も場所も尋ねない。
    // 取り消しづらい操作ではあるので、対象だけ明示して確認する。
    const fileName = sourceFile.name;
    if (!window.confirm(confirmSaveMessage(mode, fileName, sourceFile))) return false;
    return sendSaveRequest(data, { mode, fileName, fileId: sourceFile.id });
  }

  // 新規保存・別名保存は、通常のアプリの「名前を付けて保存」と同じように
  // ファイル名と保存先フォルダを尋ねる。
  const chosen = await askSaveAs({
    title: canOverwrite(sourceFile) ? '別名で保存' : '保存',
    defaultName: defaultSaveName(config, data, documentName),
    initialFolder: lastFolder,
    pickFolder: () => chooseFromDrive('destination'),
    ensureName: (name) => ensurePdfExtension(name, config.default_file_name),
  });
  if (!chosen) return false; // ダイアログをキャンセルした。
  lastFolder = chosen.folder;
  return sendSaveRequest(data, {
    mode: 'new',
    fileName: chosen.fileName,
    folderId: chosen.folder.id,
  });
}

async function sendSaveRequest(data, saveSpec) {
  const buttons = [
    document.getElementById('submitBtn'),
    document.getElementById('saveAsBtn'),
  ];
  buttons.forEach((b) => {
    b.disabled = true;
  });
  buttons[0].innerText = '作成中...';
  showMessage('', '#333');
  showWarnings([]);
  showResult('', '');
  try {
    const result = await apiSendJson(`${TOOL_API}/certificates`, 'POST', {
      ...data,
      save: saveSpec,
    });
    showMessage(
      saveSpec.mode === 'overwrite'
        ? `上書き保存しました: ${result.fileName}`
        : `保存しました: ${result.fileName}`,
      'green'
    );
    showResult(result.webViewLink, result.fileName);
    // 保存したファイルを、そのまま「開いているファイル」として続けて編集できる
    // ようにする（次の「保存」はこのファイルへの上書きになる）。
    setSourceFile({ id: result.fileId, name: result.fileName }, null);
    documentName = result.fileName;
    markSaved();
    return true;
  } catch (error) {
    showMessage('PDF の作成に失敗しました: ' + error.message, 'red');
    return false;
  } finally {
    buttons.forEach((b) => {
      b.disabled = false;
    });
    // 保存に成功していれば、ここでのラベルは「上書き保存」に変わる。
    refreshSaveButtons();
    updateSubmitState();
  }
}

// --- 初期化 -----------------------------------------------------------------

// このツールの準備。ここが終わった時点で「入力できる」とみなされ、
// page-start.js が画面を出す（それまでは読み込み中の表示のまま）。
async function prepare() {

  document.getElementById('certifierBtn').addEventListener('click', openCertifier);
  document.getElementById('certifierSaveBtn').addEventListener('click', saveCertifier);
  document.getElementById('certifierCancelBtn').addEventListener('click', closeCertifier);
  connectTemplatePreview(document.getElementById('certifierName'), `${TOOL_API}/preview`);
  document.getElementById('newBtn').addEventListener('click', newDocument);
  document.getElementById('loadBtn').addEventListener('click', openFromDrive);
  document.getElementById('uploadBtn').addEventListener('click', openUploaded);
  document.getElementById('uploadInput').addEventListener('change', uploadFile);
  document.getElementById('submitBtn').addEventListener('click', saveCurrent);
  document.getElementById('saveAsBtn').addEventListener('click', () => save('new'));

  // ページを閉じる・再読み込みするときも、未保存の入力があれば引き止める。
  window.addEventListener('beforeunload', (event) => {
    if (!hasUnsavedChanges()) return;
    event.preventDefault();
    // 文面はブラウザが決める（returnValue は古いブラウザ向けの作法）。
    event.returnValue = '';
  });

  const [loadedConfig] = await Promise.all([
    apiGet(`${TOOL_API}/config`),
    refreshCertifierStatus(),
  ]);
  config = loadedConfig;

  buildForm();
  prefillToday();
  setSourceFile(null, null);
  // 組み立て直後の状態を基準にする（これ以降の入力が「未保存の変更」）。
  markSaved();
  updateSubmitState();
}

startPage({ prepare, usesApi: true, preparing: 'ツールの準備をしています…' });
