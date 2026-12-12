// IMAP メール取り込みツール（利用者ごとの設定と前回の結果）。
//
//   - 接続を確かめる: 入力の内容で IMAP にログインし、フォルダの一覧を出す（保存しない）
//   - 保存: 設定を本人の分として保存する。パスワードは入れたときだけ送る
//     （サーバーは Secret Manager にしまい、以後は自分でも読めない。画面にも返らない）
//   - IMAP から削除する: 前回のコピーの分の削除を承認し、削除のジョブを起動する
//
// 実際のコピーと削除はサーバーのジョブが行う。入力の組み立てと結果の言い換えは
// settings-logic.js。

import '../styles.css';
import './tool.css';
import { connectHelpTips } from '../components/index.js';
import { startPage } from '../page-start.js';
import { apiGet, apiSendJson } from '../api.js';
import {
  ICLOUD_HOST,
  approveState,
  buildPayload,
  describeCopy,
  describeDelete,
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

const $ = (id) => document.getElementById(id);

function showMessage(text, color = '') {
  const msg = $('message');
  msg.style.color = color;
  msg.innerText = text;
}

function renderFolders(rows) {
  const box = $('folders');
  box.textContent = '';
  rows.forEach((row) => {
    const line = document.createElement('label');
    line.className = 'archive-folder';
    const name = document.createElement('span');
    name.textContent = row.label;
    const select = document.createElement('select');
    select.dataset.name = row.name;
    select.dataset.label = row.label;
    KIND_OPTIONS.forEach(([value, text]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      select.appendChild(option);
    });
    select.value = row.kind;
    line.append(name, select);
    box.appendChild(line);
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
    li.textContent = `${issue.date} ${issue.folder}「${issue.subject}」: ${issue.reason}`;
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
  available = view.availableFolders;
  renderFolders(folderRows(available, view.folders));
  $('removeBtn').hidden = !view.configured;

  $('resultCard').hidden = !view.configured;
  $('copyResult').textContent = describeCopy(view.copy);
  renderIssues('copyIssueList', 'copyIssues', view.copy && view.copy.failures);
  $('deleteResult').textContent = describeDelete(view.delete);
  renderIssues('deleteIssueList', 'deleteIssues', view.delete && view.delete.skips);
  applyApproveState();
}

function applyApproveState() {
  if (!view) return;
  const state = approveState(view);
  $('approveBtn').disabled = state.disabled;
  $('approveHint').textContent = state.hint;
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
    applyApproveState(); // 承認ボタンは、押せるかどうかを設定から決め直す
  }
}

async function checkConnection() {
  showMessage('IMAP に接続しています…');
  const result = await apiSendJson(`${TOOL_API}/connection`, 'POST', {
    host: $('host').value,
    username: $('username').value,
    password: $('password').value,
  });
  available = result.folders;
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
  });
  render(await apiSendJson(`${TOOL_API}/settings`, 'PUT', payload));
  showMessage('保存しました。次のコピーはサーバーのジョブが行います。', 'green');
}

async function remove() {
  if (!window.confirm('このツールの設定と、保存したアプリ用パスワードを消します。よろしいですか？')) return;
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
  render(await apiSendJson(`${TOOL_API}/approve`, 'POST', {}));
  showMessage('削除を承認し、削除のジョブを起動しました。結果はこの画面に出ます。', 'green');
}

async function prepare() {
  $('icloudBtn').addEventListener('click', () => {
    $('host').value = ICLOUD_HOST;
  });
  $('checkBtn').addEventListener('click', () => busy($('checkBtn'), checkConnection));
  $('saveBtn').addEventListener('click', () => busy($('saveBtn'), save));
  $('removeBtn').addEventListener('click', () => busy($('removeBtn'), remove));
  $('approveBtn').addEventListener('click', () => busy($('approveBtn'), approve));
  connectHelpTips();
  render(await apiGet(`${TOOL_API}/settings`));
}

startPage({ prepare, usesApi: true, preparing: 'ツールの準備をしています…' });
