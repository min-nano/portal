// IMAP メール取り込みツール（利用者ごとの設定と前回の結果）。
//
//   - 接続を確かめる: 入力の内容で IMAP にログインし、フォルダの一覧を出す（保存しない）
//   - 保存: 設定を本人の分として保存する。パスワードは入れたときだけ送る
//     （サーバーは Secret Manager にしまい、以後は自分でも読めない。画面にも返らない）
//   - ドライラン: コピーする予定を、何も書き込まずに数えるジョブを起動する
//   - IMAP から削除する: 前回のコピーの分の削除を承認し、削除のジョブを起動する
//   - Google ドライブへの書き出し: 設定で選ぶだけ（1 日 1 回、別のジョブが書き出す）。結果は前回の結果の欄に出す。
//     書き出し先のフォルダは Drive をたどるファイル選択（../drive-picker.js）で選べる（選ばなければ既定のフォルダ）
//
// 実際のコピーと削除はサーバーのジョブが行う。入力の組み立てと結果の言い換えは
// settings-logic.js。

import '../styles.css';
import './tool.css';
import { connectHelpTips } from '../components/index.js';
import { startPage } from '../page-start.js';
import { apiGet, apiSendJson } from '../api.js';
import { pickFile } from '../drive-picker.js';
import {
  approveState,
  buildPayload,
  describeCopy,
  describeDelete,
  describeDriveExport,
  describeDriveTarget,
  describeDryRun,
  describeIssue,
  describeOldCount,
  driveFolderUrl,
  dryRunState,
  folderRows,
  initialTrash,
} from './settings-logic.js';

const TOOL_API = '/api/tools/imap-gmail-archive';
const KIND_OPTIONS = [
  ['', '取り込まない'],
  ['sent', '送信済みへ'],
  ['archive', 'すべてのメールへ'],
];

let view = null; // 最後に受け取った設定（サーバーの _view）
let available = []; // IMAP のフォルダ（接続を確かめたものか、保存済みのもの）
let countCutoff = null; // 接続の確認でフォルダの件数を数えた境目（数えていなければ null）
let driveTarget = null; // 書き出し先に選んだフォルダ {id, name}（既定のフォルダなら null）。保存で送る

// ドライランを待っている間は、結果を取りに行く（ジョブが書いた結果を、再読み込みせずに出す）。
// 入力中の欄を消さないよう、取ってきた設定のうちドライランの分だけを入れ替える。
const POLL_MS = 15000;
const POLL_LIMIT = 120; // 30 分。それより長くかかったら、再読み込みで見てもらう
let pollTimer = null;
let polls = 0;
let renders = 0; // 取りに行っている間に画面が描き直されたら、その結果（古い）は捨てる

const $ = (id) => document.getElementById(id);

function showMessage(text, color = '') {
  const msg = $('message');
  msg.style.color = color;
  msg.innerText = text;
}

function renderFolders(rows) {
  const box = $('folders');
  box.textContent = '';
  // ほかの欄と同じ形（ラベルが上、選択が真ん中、件数が下）にして、桝目に並べる。
  rows.forEach((row, i) => {
    const field = document.createElement('div');
    field.className = 'field';
    const name = document.createElement('label');
    name.htmlFor = `folder-${i}`;
    name.textContent = row.label;
    const fieldRow = document.createElement('div');
    fieldRow.className = 'field-row';
    const select = document.createElement('select');
    select.id = `folder-${i}`;
    select.dataset.name = row.name;
    select.dataset.label = row.label;
    KIND_OPTIONS.forEach(([value, text]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      select.appendChild(option);
    });
    select.value = row.kind;
    fieldRow.append(select);
    field.append(name, fieldRow);
    const count = describeOldCount(row, countCutoff);
    if (count) {
      const hint = document.createElement('p');
      hint.className = 'hint archive-count';
      hint.textContent = count;
      field.append(hint);
    }
    box.appendChild(field);
  });
  $('foldersHint').hidden = rows.length > 0;

  const trash = $('trash');
  trash.textContent = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '（選んでください）';
  trash.appendChild(none);
  available.forEach((f) => {
    const option = document.createElement('option');
    option.value = f.name;
    option.textContent = f.label;
    trash.appendChild(option);
  });
  trash.value = initialTrash(available, view && view.trashFolder);
}

function renderIssues(listId, boxId, issues) {
  const list = $(listId);
  list.textContent = '';
  (issues || []).forEach((issue) => {
    const li = document.createElement('li');
    li.textContent = describeIssue(issue);
    list.appendChild(li);
  });
  $(boxId).hidden = !(issues && issues.length);
}

function render(next) {
  view = next;
  $('host').value = view.host;
  $('username').value = view.username;
  $('password').value = '';
  $('passwordHint').textContent = view.passwordSet
    ? '保存済みです。変えるときだけ入れてください。'
    : '';
  $('ageDays').value = view.ageDays;
  $('intervalWeeks').value = String(view.intervalWeeks);
  $('deleteMode').value = view.deleteMode;
  $('driveExport').value = view.driveExport ? 'on' : 'off';
  driveTarget = view.driveExportTarget || null;
  renderDriveTarget();
  available = view.availableFolders;
  countCutoff = null; // 保存済みの一覧には件数が無い
  renderFolders(folderRows(available, view.folders));
  $('removeBtn').hidden = !view.configured;

  $('dryRunCard').hidden = !view.configured;
  renderDryRun();
  renders += 1;
  watchDryRun();
  $('resultCard').hidden = !view.configured;
  $('copyResult').textContent = describeCopy(view.copy);
  renderIssues('copyIssueList', 'copyIssues', view.copy && view.copy.failures);
  $('deleteResult').textContent = describeDelete(view.delete);
  renderIssues('deleteIssueList', 'deleteIssues', view.delete && view.delete.skips);
  $('driveExportResult').textContent = describeDriveExport(
    view.driveExportResult,
    view.driveExport,
    view.driveExportJobAvailable
  );
  // フォルダを選んだら、ジョブがまだそこへ書いていなくても、選んだフォルダを開く。選んでいなければ、
  // ジョブが前回使ったのが既定のフォルダのときだけ開く（既定に戻した直後は、前に選んだフォルダが残っている）。
  const lastDefault = view.driveExportFolderDefault !== false ? view.driveExportFolderId : '';
  const folderUrl = driveFolderUrl(view.driveExportTarget ? view.driveExportTarget.id : lastDefault);
  $('driveExportLink').href = folderUrl || '#';
  $('driveExportFolder').hidden = !folderUrl;
  // 書き出しを「する」に戻した直後は、やめていた間の片付けの一覧を出さない（describeDriveExport と同じ）。
  const exportResult = view.driveExportResult;
  const stale = view.driveExport && exportResult && exportResult.stopped;
  renderIssues('driveExportIssueList', 'driveExportIssues', stale ? null : exportResult && exportResult.failures);
  applyApproveState();
}

function renderDryRun() {
  $('dryRunResult').textContent = describeDryRun(view.dryRun);
  renderIssues('dryRunIssueList', 'dryRunIssues', view.dryRun && view.dryRun.copies);
}

function watchDryRun() {
  clearTimeout(pollTimer);
  pollTimer = null;
  if (view.dryRun && view.dryRun.pending && polls < POLL_LIMIT) {
    pollTimer = setTimeout(pollDryRun, POLL_MS);
  }
}

async function pollDryRun() {
  polls += 1;
  const seen = renders;
  let next = null;
  try {
    next = await apiGet(`${TOOL_API}/settings`);
  } catch {
    // 一時的な失敗は次の回に取り直す
  }
  if (seen !== renders) return; // 押したボタンの結果で描き直された（そちらが新しい）
  if (next) {
    view = { ...view, dryRun: next.dryRun };
    renderDryRun();
  }
  watchDryRun();
}

function applyApproveState() {
  if (!view) return;
  const state = approveState(view);
  $('approveBtn').disabled = state.disabled;
  $('approveHint').textContent = state.hint;
  const dry = dryRunState(view);
  $('dryRunBtn').disabled = dry.disabled;
  $('dryRunHint').textContent = dry.hint;
}

function currentRows() {
  return [...$('folders').querySelectorAll('select')].map((select) => ({
    name: select.dataset.name,
    label: select.dataset.label,
    kind: select.value,
  }));
}

/** ボタンを押せなくして fn を走らせ、失敗は画面のメッセージ欄に出す。 */
async function busy(button, fn) {
  button.disabled = true;
  try {
    await fn();
  } catch (error) {
    showMessage(error.message, 'red');
  } finally {
    button.disabled = false;
    applyApproveState(); // 承認・ドライランのボタンは、押せるかどうかを設定から決め直す
  }
}

async function checkConnection() {
  showMessage('IMAP に接続しています…');
  const result = await apiSendJson(`${TOOL_API}/connection`, 'POST', {
    host: $('host').value,
    username: $('username').value,
    password: $('password').value,
    ageDays: Number($('ageDays').value),
  });
  available = result.folders;
  countCutoff = result.cutoff;
  renderFolders(folderRows(available, view ? view.folders : []));
  showMessage(`接続できました（フォルダ ${available.length} 個）。取り込むフォルダを選んで保存してください。`, 'green');
}

async function save() {
  showMessage('保存しています…');
  const payload = buildPayload({
    host: $('host').value,
    username: $('username').value,
    password: $('password').value,
    rows: currentRows(),
    trash: $('trash').value,
    ageDays: $('ageDays').value,
    intervalWeeks: $('intervalWeeks').value,
    deleteMode: $('deleteMode').value,
    driveExport: $('driveExport').value,
    driveTarget,
  });
  render(await apiSendJson(`${TOOL_API}/settings`, 'PUT', payload));
  showMessage('保存しました。次のコピーはサーバーのジョブが行います。', 'green');
}

async function remove() {
  if (!window.confirm('このツールの設定と、保存したアプリ用パスワードを消します。Google ドライブに書き出したファイルは、書き出してから 7 日たつと消えます。よろしいですか？')) return;
  render(await apiSendJson(`${TOOL_API}/settings`, 'DELETE', {}));
  showMessage('設定を消しました。', 'green');
}

async function approve() {
  const cutoff = view.copy.cutoff;
  if (
    !window.confirm(
      `${cutoff} より前のメールのうち、Gmail にあると確かめられたものを、IMAP のゴミ箱へ移します。よろしいですか？`
    )
  ) {
    return;
  }
  // 確かめた日付を送り、その間にコピーが動いて境目が変わっていたらサーバーが断る。
  render(await apiSendJson(`${TOOL_API}/approve`, 'POST', { cutoff }));
  showMessage('削除を承認し、削除のジョブを起動しました。結果はこの画面に出ます。', 'green');
}

function renderDriveTarget() {
  $('driveExportTargetName').textContent = describeDriveTarget(driveTarget);
  $('driveExportDefaultBtn').hidden = !driveTarget;
}

async function pickDriveTarget() {
  const folder = await pickFile({ title: '書き出し先のフォルダを選択', selectFolder: true });
  if (!folder) return; // キャンセルした
  driveTarget = { id: folder.id, name: folder.name };
  renderDriveTarget();
  showMessage('保存すると、このフォルダに書き出すようになります。');
}

function resetDriveTarget() {
  driveTarget = null;
  renderDriveTarget();
  showMessage('保存すると、既定のフォルダに書き出すようになります。');
}

async function dryRun() {
  polls = 0; // 新しい依頼から 30 分
  render(await apiSendJson(`${TOOL_API}/dry-run`, 'POST', {}));
  showMessage('ドライランのジョブを起動しました。数え終わると、この画面に出ます。', 'green');
}

async function prepare() {
  $('checkBtn').addEventListener('click', () => busy($('checkBtn'), checkConnection));
  $('saveBtn').addEventListener('click', () => busy($('saveBtn'), save));
  $('removeBtn').addEventListener('click', () => busy($('removeBtn'), remove));
  $('approveBtn').addEventListener('click', () => busy($('approveBtn'), approve));
  $('dryRunBtn').addEventListener('click', () => busy($('dryRunBtn'), dryRun));
  $('driveExportPickBtn').addEventListener('click', () => busy($('driveExportPickBtn'), pickDriveTarget));
  $('driveExportDefaultBtn').addEventListener('click', resetDriveTarget);
  connectHelpTips();
  render(await apiGet(`${TOOL_API}/settings`));
}

startPage({ prepare, usesApi: true, preparing: 'ツールの準備をしています…' });
