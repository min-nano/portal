// リモート会議 案内メール作成ツール。
//
//   1. 委託元のシステムの画面（保存したページ）を、この端末の中で読む
//      （saved-page.js → page-reading.js）
//   2. Teams 会議付きの予定を、本人の予定表に作る（ポータルのバックエンドが
//      Microsoft Graph をアプリの権限で呼ぶ。利用者は Microsoft にサインインしない）
//   3. Drive の雛形に値を差し込み、メールの作成画面を開くリンクにする
//      （mail-template.js）。送るのは利用者自身で、自動では送らない

import '../styles.css';
import './tool.css';
import { connectHelpTips } from '../components/index.js';
import { startPage } from '../page-start.js';
import { apiGet, apiSendJson } from '../api.js';
import { pickFile } from '../drive-picker.js';
import { connectTemplatePreview } from '../template-preview.js';
import { readSavedPage } from './saved-page.js';
import { emptyRules, parseReadingRules } from './reading-rules.js';
import { elementSource, truthy } from './expression.js';
import {
  LONG_MAILTO,
  composeEvent,
  composeMail,
  formatMeetingId,
  mailtoUrl,
  mergeAddresses,
  missingMarkers,
  splitAddresses,
  templateNames,
} from './mail-template.js';
import {
  MEETING_NAMES,
  TOOL_NAMES,
  computeValues,
  meetingTimes,
  recipientsOf,
  valueOf,
} from './variables.js';
import {
  displayValue,
  joinInputDateTime,
  parseMinutes,
  splitDateTime,
  toText,
} from './value-types.js';
import { eventTimes, isShortJoinUrl } from './teams.js';
import { eventSlot, parseInputs, serializeInputs } from './saved-inputs.js';

const TOOL_ID = 'remote-inspection-mail';
const TOOL_API = `/api/tools/${TOOL_ID}`;
const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';

const state = {
  templateText: null, // 雛形（差し込む前のテキスト）。未設定・読めないときは null
  rules: emptyRules(), // 読み取りの設定（reading-rules.js）。未設定・読めないときは空
  read: new Map(), // 読んだページの、読み取りの行の値（page-reading.js）
  // 画面で手で直した値（名前 → 値）。雛形にだけ出てくる名前の値もここに入る。
  // 別のページを読んだら空にする。
  overrides: new Map(),
  values: new Map(), // 読み取りの設定の値（variables.js の computeValues）
  fields: [], // 画面の入力欄（fieldSpecs）
  meetingCreated: false, // この画面で Teams 会議を作ったか（作り直しの確認に使う）
  // 失敗した作成の予定の中身と transactionId。同じ中身で押し直したら同じ ID を送り、
  // 前の押下で予定ができていても（通信が切れた・リンクが遅れた）2 つ目を作らせない。
  attempt: null,
  // 会議 ID の読み直しの世代。会議を作り直したり、別のページを読んだりしたら進め、
  // 前の読み直しを止める。
  watch: 0,
  // 作った会議の自動レコーディングの結果（Teams 会議の欄の知らせの後ろに付ける）。
  recordingNote: '',
  pageName: '', // 読んだページのファイル名（会議に残す入力内容に入れる）
  saved: [], // 登録した会議（GET /meetings）。選択欄の番号で選ぶ
};

// 予定に残す入力内容の上限（バックエンドの _MAX_SAVED と同じ）。
const MAX_SAVED = 10000;

// Teams は会議 ID・パスコードと新しい形の短いリンクを、予定を作ってから 1〜2 分後に
// 予定の本文へ書き込む。それまで、この間隔・回数で予定を読み直す。
const MEETING_POLL_MS = 10000;
const MEETING_POLL_TRIES = 30;

const $ = (id) => document.getElementById(id);

function showMessage(text, color) {
  const msg = $('message');
  msg.style.color = color;
  msg.innerText = text;
}

// 設定（雛形・読み取りの設定）の問題を知らせる。準備のときは両方を同時に読むので、
// 片方の知らせがもう片方に消されないよう、集めてから出す（prepare）。
const warn = (text) => showMessage(text, 'red');

// --- 雛形 -------------------------------------------------------------------

function showTemplateName(text, configured, id = 'templateName') {
  const nameEl = $(id);
  nameEl.textContent = text;
  nameEl.title = configured ? `${text}（押すと中身を表示します）` : text;
  nameEl.className = configured ? 'name' : 'unset';
  nameEl.disabled = !configured;
}

async function loadTemplate(notify = warn) {
  state.templateText = null;
  try {
    const status = await apiGet(`${TOOL_API}/template`);
    showTemplateName(status.configured ? status.fileName : '未設定', status.configured);
    if (status.configured) {
      const { text } = await apiGet(`${TOOL_API}/template/text`);
      state.templateText = text;
      const missing = missingMarkers(text);
      if (missing.length) {
        notify(
          `雛形に「${missing.join('：」「')}：」の行がないので、その件名・本文は空になります` +
            '（区切りの行の書き方は、ツールの説明書の「雛形」をご覧ください）'
        );
      }
    }
  } catch (error) {
    showTemplateName('取得できません', false);
    notify(error.message);
  }
}

async function chooseTemplate() {
  let file;
  try {
    file = await pickFile({
      title: '案内文の雛形（Google ドキュメント）を選択',
      mimeTypes: GOOGLE_DOC_MIME,
    });
  } catch (error) {
    showMessage(error.message, 'red');
    return;
  }
  if (!file) return;
  showMessage('雛形を保存しています...', '#333');
  try {
    const result = await apiSendJson(`${TOOL_API}/template`, 'PUT', { fileId: file.id });
    showMessage(`雛形を設定しました: ${result.fileName}`, 'green');
    await loadTemplate();
    rebuild();
    warnProblems();
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

// --- 読み取りの設定 ---------------------------------------------------------

async function loadReader(notify = warn) {
  state.rules = emptyRules();
  $('pageBtn').disabled = true;
  const hint = $('readerStatus');
  try {
    const status = await apiGet(`${TOOL_API}/reader`);
    showTemplateName(status.configured ? status.fileName : '未設定', status.configured, 'readerName');
    if (!status.configured) {
      hint.textContent =
        '読み取りの設定がまだありません（右上の「読み取り」の「設定」）。物件の情報は、手で入れても構いません。';
      return;
    }
    const { text } = await apiGet(`${TOOL_API}/reader/text`);
    const { rules, errors } = parseReadingRules(text);
    if (errors.length) {
      // 読めた行は使う。読めなかった行は、その値を拾わないだけ。
      notify(`読み取りの設定に、読めない行があります。\n${errors.join('\n')}`);
    }
    state.rules = rules;
    $('pageBtn').disabled = false;
    hint.textContent = '';
  } catch (error) {
    showTemplateName('取得できません', false, 'readerName');
    hint.textContent = '読み取りの設定を読めませんでした。物件の情報は、手で入れても構いません。';
    notify(error.message);
  }
}

async function chooseReader() {
  let file;
  try {
    file = await pickFile({
      title: '読み取りの設定（Google ドキュメント）を選択',
      mimeTypes: GOOGLE_DOC_MIME,
    });
  } catch (error) {
    showMessage(error.message, 'red');
    return;
  }
  if (!file) return;
  showMessage('読み取りの設定を保存しています...', '#333');
  try {
    const result = await apiSendJson(`${TOOL_API}/reader`, 'PUT', { fileId: file.id });
    showMessage(`読み取りの設定を選びました: ${result.fileName}`, 'green');
    await loadReader();
    rebuild();
    warnProblems();
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

// --- 入力欄 -----------------------------------------------------------------
//
// 入力欄は、読み取りの設定の名前（書いた順）と、雛形にだけ出てくる名前（出てくる順）から
// 作る。ツールが使う名前（宛先・CC・会議の日時と長さ）は、決まった欄（page.html）に出す。
// どの欄も手で直せ、直した値は state.overrides に入れて、それを使う計算の行にも反映する。
// 手で直した欄は、ほかの欄が変わっても上書きしない。

// 決まった欄と、その欄が入れる名前。
const FIXED_FIELDS = { date: '会議開始日時', time: '会議開始日時', duration: '会議の長さ', to: '宛先', cc: 'CC' };

// 配列の名前の値は、いつも配列（variables.js）。その要素で、項目を持つもの。
const isRecord = (value) => value !== null && typeof value === 'object';

// 名前の書き方（型・配列か・配列の要素を指す式か）。同じ名前が何度も出てきたら後のもの。
function nameInfo() {
  const info = new Map();
  state.rules.reads.forEach((rule) => {
    info.set(rule.name, { type: rule.type, array: rule.array, items: rule.item !== null });
  });
  state.rules.calcs.forEach((rule) => {
    info.set(rule.name, { type: rule.type, array: rule.array, source: elementSource(rule.ast) });
  });
  return info;
}

// 項目を持つ配列か（工程[] など）。
function isRecordArray(name, info) {
  const value = state.values.get(name);
  return Boolean(info.get(name)?.items) || (Array.isArray(value) && value.some(isRecord));
}

/** 画面の入力欄（名前と欄の種類）。 */
function fieldSpecs() {
  const info = nameInfo();
  const fixed = (name) => TOOL_NAMES.includes(name) || MEETING_NAMES.includes(name);
  const specs = [];
  state.rules.names.forEach((name) => {
    if (fixed(name) || isRecordArray(name, info)) return;
    const { type, array, source } = info.get(name);
    if (source && isRecordArray(source, info)) {
      specs.push({ name, kind: 'select', source });
      return;
    }
    const value = state.values.get(name);
    let kind = 'text';
    if (type === '日時' || (!type && splitDateTime(value))) kind = 'datetime';
    else if (type === '分') kind = 'minutes';
    else if (array || Array.isArray(value)) kind = 'list';
    else if (toText(value).includes('\n')) kind = 'textarea';
    specs.push({ name, kind });
  });
  templateNames(state.templateText).forEach(({ name, formatted }) => {
    if (fixed(name) || state.rules.names.includes(name)) return;
    specs.push({ name, kind: formatted ? 'datetime' : 'text' });
  });
  return specs;
}

function element(tag, props = {}) {
  return Object.assign(document.createElement(tag), props);
}

// 配列の要素の見え方（最初の項目と、最初の日時）。
function optionText(record) {
  const values = Object.values(record);
  const first = toText(values[0]);
  const when = values.find((value) => splitDateTime(value));
  return when ? `${first}（${displayValue(when)}）` : first;
}

function buildField(spec, index) {
  const wrap = element('div', { className: 'field' });
  wrap.dataset.field = spec.name;
  const id = `field-${index}`;
  wrap.appendChild(element('label', { htmlFor: id, textContent: spec.name }));
  const row = element('div', { className: 'field-row' });
  if (spec.kind === 'textarea') {
    row.appendChild(element('textarea', { id, rows: 4 }));
  } else if (spec.kind === 'datetime') {
    row.appendChild(element('input', { id, type: 'date' }));
    row.appendChild(element('input', { type: 'time', step: 300, ariaLabel: `${spec.name}の時刻` }));
  } else if (spec.kind === 'minutes') {
    row.appendChild(element('input', { id, type: 'number', min: 1, inputMode: 'numeric' }));
    row.appendChild(element('span', { className: 'unit', textContent: '分' }));
  } else if (spec.kind === 'select') {
    row.appendChild(element('select', { id })); // 選択肢は showFieldValue で入れる
  } else {
    row.appendChild(
      element('input', { id, type: 'text', placeholder: spec.kind === 'list' ? 'カンマ区切り' : '' })
    );
  }
  wrap.appendChild(row);
  return wrap;
}

function renderFields() {
  state.fields = fieldSpecs();
  $('fields').replaceChildren(...state.fields.map(buildField));
}

const splitList = (text) =>
  text
    .split(/[,，、\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);

// 欄に出ている値を、名前の値にする。
function fieldValue(spec, wrap) {
  const [first, second] = wrap.querySelectorAll('input, textarea, select');
  if (spec.kind === 'datetime') return joinInputDateTime(first.value, second.value);
  if (spec.kind === 'minutes') return parseMinutes(first.value);
  if (spec.kind === 'list') return splitList(first.value);
  if (spec.kind === 'select') {
    return first.value === '' ? null : state.values.get(spec.source)[Number(first.value)];
  }
  return first.value;
}

function showFieldValue(spec, wrap, value) {
  const [first, second] = wrap.querySelectorAll('input, textarea, select');
  if (spec.kind === 'datetime') {
    const parts = splitDateTime(value);
    first.value = parts ? parts.date : '';
    second.value = parts ? parts.time : '';
  } else if (spec.kind === 'list') {
    first.value = value.map(toText).join(', ');
  } else if (spec.kind === 'select') {
    // 選択肢は、出すたびに今の配列から作り直す（配列が計算の行で変わっても、番号がずれない）。
    const records = state.values.get(spec.source);
    first.replaceChildren(
      element('option', { value: '', textContent: '（選んでください）' }),
      ...records.map((record, i) => element('option', { value: String(i), textContent: optionText(record) }))
    );
    // 計算し直すと要素は作り直されることがあるので、中身で探す。
    const key = JSON.stringify(value);
    const index = records.findIndex((record) => JSON.stringify(record) === key);
    first.value = index >= 0 ? String(index) : '';
  } else {
    first.value = toText(value);
  }
}

/**
 * 欄に今の値（手で直した値を含む）を出す。editing は打っている途中の名前で、その欄は
 * 書き換えない（カーソルが飛んだり、打ちかけのカンマが消えたりしないように）。
 */
function refreshFields(editing = null) {
  const wraps = $('fields').children;
  state.fields.forEach((spec, index) => {
    if (spec.name === editing) return;
    showFieldValue(spec, wraps[index], valueOf(spec.name, state.values, state.overrides));
  });
  const times = meetingTimes(state.values, state.overrides);
  if (editing !== '会議開始日時') {
    const parts = splitDateTime(times.start);
    $('date').value = parts ? parts.date : '';
    $('time').value = parts ? parts.time : '';
  }
  if (editing !== '会議の長さ') $('duration').value = String(times.minutes);
  const { to, cc } = recipientsOf(state.values, state.overrides);
  if (editing !== '宛先') $('to').value = to.join(', ');
  if (editing !== 'CC') $('cc').value = cc.join(', ');
}

function recompute() {
  state.values = computeValues(state.rules, state.read, { overrides: state.overrides }).values;
}

/** 設定や読んだページが変わったら、欄を作り直す。 */
function rebuild() {
  recompute();
  renderFields();
  refreshFields();
  updateMail();
}

// 欄を手で直したら、その値を使って計算し直す。打っている間（input）はその欄を書き換えず、
// 確定したとき（change）に、整えた形で出し直す。
function onEdit(event) {
  const target = event.target;
  const wrap = target.closest('[data-field]');
  let name;
  if (wrap) {
    const spec = state.fields.find((field) => field.name === wrap.dataset.field);
    name = spec.name;
    state.overrides.set(name, fieldValue(spec, wrap));
  } else if (Object.hasOwn(FIXED_FIELDS, target.id)) {
    name = FIXED_FIELDS[target.id];
    if (name === '会議開始日時') {
      state.overrides.set(name, joinInputDateTime($('date').value, $('time').value));
    } else if (name === '会議の長さ') {
      // 空にしたら、手で直す前の長さ（読み取りの設定・既定）に戻す。
      const minutes = parseMinutes($('duration').value);
      if (minutes === null) state.overrides.delete(name);
      else state.overrides.set(name, minutes);
    } else {
      state.overrides.set(name, splitAddresses(target.value));
    }
  } else {
    updateMail();
    return;
  }
  recompute();
  refreshFields(event.type === 'input' ? name : null);
  updateMail();
}

/** 設定の問題（式で使われているのに無い名前、など）。 */
function settingsProblems() {
  const inTemplate = templateNames(state.templateText);
  const known = new Set([...state.rules.names, ...inTemplate.map(({ name }) => name)]);
  const { missing } = computeValues(state.rules, new Map());
  const problems = missing
    .filter((name) => !known.has(name))
    .map((name) => `読み取りの設定の式に、どこにも無い名前があります: ${name}`);
  inTemplate
    .filter(({ name, items }) => items.length && !state.rules.names.includes(name))
    .forEach(({ name, items }) => {
      problems.push(
        `雛形の {{${name}.${items[0]}}} の「${name}」が、読み取りの設定にありません`
      );
    });
  return problems;
}

function warnProblems() {
  const problems = settingsProblems();
  if (problems.length) warn(problems.join('\n'));
}

// --- 保存したページを読む ---------------------------------------------------

function clearMeeting() {
  ['joinUrl', 'meetingId', 'passcode'].forEach((id) => {
    $(id).value = '';
  });
  state.meetingCreated = false;
  state.watch += 1;
  state.recordingNote = '';
  $('teamsStatus').textContent = '';
}

async function readPage(file) {
  showMessage('ページを読んでいます…', '#333');
  try {
    // HTML のパーサー（parse5）は大きいので、ページを読むときに初めて読み込む。
    const html = await readSavedPage(file);
    const { readInspectionPage } = await import('./page-reading.js');
    const { values, warnings } = readInspectionPage(html, {
      rules: state.rules,
    });
    if (![...values.values()].some(truthy)) {
      showMessage(
        [
          '物件の情報が見つかりませんでした。委託元のシステムの、物件と検査の情報が載った画面を保存したファイルか、読み取りの設定が今の画面に合っているかを確かめてください。',
          ...warnings,
        ].join('\n'),
        'red'
      );
      return;
    }
    state.read = values;
    // 別の物件で手で直した値や、作った会議を使い回さない。
    state.overrides = new Map();
    clearMeeting();
    rebuild();
    state.pageName = file.name;
    $('pageName').textContent = file.name;
    $('savedSelect').value = '';
    const missing = [
      !meetingTimes(state.values).start && '会議開始日時',
      recipientsOf(state.values).to.length === 0 && '宛先',
      ...state.fields
        .filter((spec) => spec.kind === 'select' && !state.values.get(spec.name))
        .map((spec) => spec.name),
    ].filter(Boolean);
    const text = missing.length
      ? `読み取りました。${missing.join('・')}が見つからなかったので、入れてください。`
      : '読み取りました。内容を確かめてください。';
    showMessage([text, ...warnings].join('\n'), missing.length || warnings.length ? '#b45309' : 'green');
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

// --- メール -----------------------------------------------------------------

/** 雛形の {{名前}} の値。 */
function resolve(name) {
  const times = meetingTimes(state.values, state.overrides);
  const { to, cc } = recipientsOf(state.values, state.overrides);
  switch (name) {
    case '宛先':
      return to.join(', ');
    case 'CC':
      return cc.join(', ');
    case '会議開始日時':
      return times.start;
    case '会議終了日時':
      return times.end;
    case '会議の長さ':
      return String(times.minutes);
    case '会議URL':
      return $('joinUrl').value.trim();
    case '会議ID':
      return formatMeetingId($('meetingId').value);
    case 'パスコード':
      return $('passcode').value.trim();
    default:
      return valueOf(name, state.values, state.overrides);
  }
}

/** 件名を出し、欄の高さを中身に合わせる（長い件名は折り返して全部見せる）。 */
function showSubject(text) {
  const el = $('subject');
  el.value = text;
  el.style.height = 'auto';
  // 画面に出ていない（高さを測れない）ときは、rows の高さのままにする。
  if (el.scrollHeight) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
}

/** 雛形に書かれた、いつも入れる宛先と CC を、欄の下に出す（無ければ空にして隠す）。 */
function showFixedRecipients(to, cc) {
  const parts = [];
  if (to.length) parts.push(`宛先に ${to.join(', ')}`);
  if (cc.length) parts.push(`CC に ${cc.join(', ')}`);
  $('fixedRecipients').textContent = parts.length
    ? `雛形の「メールの宛先：」「メールのCC：」から、${parts.join('、')} を足します。`
    : '';
}

/** 入力が変わるたびに、件名・本文・リンクを作り直す。 */
function updateMail() {
  const event = eventContent();
  $('eventPreview').textContent =
    event.subject || event.body
      ? `${event.subject}\n\n${event.body}`
      : '雛形の「予定の件名：」「予定の本文：」から作ります。';
  const link = $('mailLink');
  const note = $('mailNote');
  if (state.templateText === null) {
    showFixedRecipients([], []);
    showSubject('');
    $('body').value = '';
    link.removeAttribute('href');
    link.setAttribute('aria-disabled', 'true');
    $('copyBtn').disabled = true;
    note.textContent = '雛形が設定されると、ここに文面が出ます。';
    return;
  }
  const mail = composeMail(state.templateText, resolve);
  showSubject(mail.subject);
  $('body').value = mail.body;
  // 雛形の「メールの宛先：」「メールのCC：」のアドレスは、欄のアドレスの後ろに足す。
  // 雛形のアドレスと欄のアドレスで、同じ人が宛先と CC の両方に入らないようにする。
  const { to, cc } = recipientsOf(state.values, state.overrides);
  const lower = (list) => new Set(list.map((a) => a.toLowerCase()));
  const allTo = mergeAddresses(to, mail.fixedTo);
  const inTo = lower(allTo);
  const fixedTo = lower(mail.fixedTo);
  const allCc = mergeAddresses(
    cc.filter((a) => !fixedTo.has(a.toLowerCase())),
    mail.fixedCc.filter((a) => !inTo.has(a.toLowerCase()))
  );
  const url = mailtoUrl({ to: allTo, cc: allCc, subject: mail.subject, body: mail.body });
  // 欄の下には、雛形から実際に足したものだけを出す。
  const [inField, inFieldCc] = [lower(to), lower(cc)];
  showFixedRecipients(
    allTo.filter((a) => !inField.has(a.toLowerCase())),
    allCc.filter((a) => !inFieldCc.has(a.toLowerCase()))
  );
  link.href = url;
  link.setAttribute('aria-disabled', 'false');
  $('copyBtn').disabled = false;

  const notes = [];
  if (!mail.subject) notes.push('件名が空です（雛形の「メールの件名：」）。');
  if (!mail.body) notes.push('本文が空です（雛形の「メールの本文：」）。');
  if (mail.notAddresses.length) {
    notes.push(
      `雛形の「メールの宛先：」「メールのCC：」で始まる行の「${mail.notAddresses.join('」「')}」は、` +
        'メールアドレスの形でないので入れません（この 2 つで始まる行は、宛先を書く区切りの行として読みます）。'
    );
  }
  if (!$('joinUrl').value.trim()) notes.push('Teams 会議のリンクがまだ入っていません。');
  if (url.length > LONG_MAILTO) {
    notes.push(
      'リンクが長いため、メールソフトによっては本文が途中で切れたり開けなかったりします。' +
        'そのときは「本文をコピー」を使ってください。'
    );
  }
  note.textContent = notes.join('');
}

async function copyBody() {
  try {
    await navigator.clipboard.writeText($('body').value);
    showMessage('本文をコピーしました。', 'green');
  } catch {
    showMessage('コピーできませんでした。本文の欄から選んでコピーしてください。', 'red');
  }
}

// --- Teams 会議 -------------------------------------------------------------

// タイトル横の「Microsoft:」に、設定があるかを出す。
function showMicrosoftName(text, configured) {
  const nameEl = $('msName');
  nameEl.textContent = text;
  nameEl.className = configured ? 'name' : 'unset';
}

async function loadMicrosoft() {
  const button = $('teamsBtn');
  button.disabled = true;
  $('savedBtn').disabled = true;
  try {
    const settings = await apiGet(`${TOOL_API}/microsoft`);
    savedMicrosoft = { clientId: settings.clientId, tenant: settings.tenant };
    if (!settings.clientId) {
      showMicrosoftName('未設定', false);
      $('teamsStatus').textContent =
        'Microsoft の設定がまだありません（タイトル右の「Microsoft」の「設定」）。会議のリンクなどは、直接貼り付けても構いません。';
      return;
    }
    showMicrosoftName('設定済み', true);
    button.disabled = false;
    $('savedBtn').disabled = false;
  } catch (error) {
    showMicrosoftName('取得できません', false);
    $('teamsStatus').textContent = `Microsoft の設定を読めませんでした: ${error.message}`;
  }
}

// 設定のダイアログ（Drive のファイル選択と同じ形）。閉じるのは ×・キャンセル・Esc・保存できたとき。
// 閉じずにやめたときは、保存してある値に戻す（次に開いたとき、保存していない値が残らないように）。
let savedMicrosoft = { clientId: '', tenant: '' };

function openMicrosoft() {
  $('msClientId').value = savedMicrosoft.clientId;
  $('msTenant').value = savedMicrosoft.tenant;
  $('msError').textContent = '';
  $('microsoftBox').showModal();
  loadFederation();
}

function closeMicrosoft() {
  $('microsoftBox').close();
}

// フェデレーション資格情報に入れる値は、設定を開いたときに一度だけ取る
// （Entra ID のアプリを登録する管理者のため）。
let federationLoaded = false;

async function loadFederation() {
  if (federationLoaded) return;
  federationLoaded = true;
  try {
    const values = await apiGet(`${TOOL_API}/microsoft/federation`);
    $('fedIssuer').textContent = values.issuer;
    $('fedSubject').textContent = values.subject;
    $('fedAudience').textContent = values.audience;
  } catch (error) {
    federationLoaded = false;
    $('fedSubject').textContent = `（読めませんでした: ${error.message}）`;
  }
}

async function saveMicrosoft() {
  try {
    await apiSendJson(`${TOOL_API}/microsoft`, 'PUT', {
      clientId: $('msClientId').value.trim(),
      tenant: $('msTenant').value.trim(),
    });
    closeMicrosoft();
    showMessage('Microsoft の設定を保存しました。', 'green');
    $('teamsStatus').textContent = '';
    await loadMicrosoft();
  } catch (error) {
    // ダイアログの下のページには見えないので、ダイアログの中に出す。
    $('msError').textContent = error.message;
  }
}

/**
 * Teams 会議の予定に書く件名と本文。雛形の「予定の件名：」「予定の本文：」から作る
 * （決まった文は入れない。雛形が無ければ空）。
 */
function eventContent() {
  return state.templateText === null
    ? { subject: '', body: '' }
    : composeEvent(state.templateText, resolve);
}

/** Teams 会議の欄の知らせ。自動レコーディングの結果を後ろに付ける。 */
function teamsStatus(text) {
  $('teamsStatus').textContent = [text, state.recordingNote].filter(Boolean).join('');
}

function recordingNote(meeting) {
  if (meeting.recordAutomatically) return '自動レコーディングを入れました。';
  return meeting.recordingError
    ? `自動レコーディングは入れられなかったので、Teams の会議オプションで入れてください（${meeting.recordingError}）。`
    : '';
}

async function createMeeting() {
  const slot = meetingTimes(state.values, state.overrides);
  const parts = splitDateTime(slot.start) || {};
  let times;
  try {
    times = eventTimes(parts.date, parts.time, slot.minutes);
  } catch (error) {
    showMessage(error.message, 'red');
    return;
  }
  const content = eventContent();
  if (!content.subject) {
    showMessage(
      state.templateText === null
        ? '雛形が設定されていないので、予定の件名がありません。タイトル右の「設定」で雛形を選んでください。'
        : '予定の件名が空です。雛形の「予定の件名：」の行と、差し込む値を確かめてください。',
      'red'
    );
    return;
  }
  if (
    state.meetingCreated &&
    !window.confirm('この画面には、作った（または登録した会議から開いた）Teams 会議があります。もう 1 つ作りますか？')
  ) {
    return;
  }
  const button = $('teamsBtn');
  const status = $('teamsStatus');
  button.disabled = true;
  status.textContent = 'Teams 会議を作っています…';
  try {
    const event = {
      ...content,
      start: times.start,
      end: times.end,
    };
    // 前日に開き直してメールを作れるよう、入力内容を予定に残す（大きすぎれば残さない）。
    const saved = serializeInputs({
      pageName: state.pageName,
      read: state.read,
      overrides: state.overrides,
    });
    const keep = saved.length <= MAX_SAVED;
    // 押し直しを同じ予定とみなすのは、予定の中身が同じとき（残す入力内容は見ない。失敗の後に
    // CC などを直して押し直しても 2 つ目を作らせない。そのとき前の押下で予定ができていれば、
    // 予定に残るのは前の押下の入力内容）。
    const key = JSON.stringify(event);
    if (!state.attempt || state.attempt.key !== key) {
      state.attempt = { key, transactionId: crypto.randomUUID() };
    }
    const meeting = await apiSendJson(`${TOOL_API}/meeting`, 'POST', {
      ...event,
      transactionId: state.attempt.transactionId,
      ...(keep ? { saved } : {}),
    });
    state.attempt = null;
    $('joinUrl').value = meeting.joinUrl;
    $('meetingId').value = meeting.meetingId;
    $('passcode').value = meeting.passcode;
    state.meetingCreated = true;
    state.watch += 1;
    state.recordingNote =
      recordingNote(meeting) +
      (keep ? '' : '入力内容が大きすぎるので、予定には残しませんでした（「登録した会議から開く」では戻せません）。');
    showMessage('', '#333');
    updateMail();
    if (meeting.meetingId) {
      teamsStatus('あなたの予定表に Teams 会議を作りました。');
      // 会議 ID とパスコードはオンライン会議から読めた。リンクが古い（長い）形なら、
      // 短いリンクが本文に書き込まれるのを、知らせを変えずに待つ。
      if (!isShortJoinUrl(meeting.joinUrl)) {
        watchMeeting(meeting.eventId, meeting.joinUrl, state.watch, true);
      }
    } else {
      teamsStatus(
        'あなたの予定表に Teams 会議を作りました。会議 ID とパスコードは、Teams が予定に書き込むのを待っています（1〜2 分）…'
      );
      watchMeeting(meeting.eventId, meeting.joinUrl, state.watch);
    }
  } catch (error) {
    status.textContent = '';
    showMessage(error.message, 'red');
  } finally {
    button.disabled = false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 作った予定を読み直し、会議 ID とパスコード（と短いリンク）が書き込まれたら欄に入れる。
 * 利用者が自分で書き換えた欄は上書きしない。linkOnly は、会議 ID とパスコードは
 * もう入っていて、短いリンクだけを待つとき（読めなくても知らせない。長いリンクでも入れる）。
 */
async function watchMeeting(
  eventId,
  joinUrl,
  watch,
  linkOnly = false,
  done = 'あなたの予定表に Teams 会議を作りました。'
) {
  for (let i = 0; i < MEETING_POLL_TRIES; i++) {
    await sleep(MEETING_POLL_MS);
    if (state.watch !== watch) return;
    let meeting;
    try {
      meeting = await apiGet(`${TOOL_API}/meeting?eventId=${encodeURIComponent(eventId)}`);
    } catch (error) {
      if (state.watch !== watch) return;
      // 短いリンクだけを待っているなら、一度の失敗ではやめない（知らせもしない）。
      if (linkOnly) continue;
      teamsStatus(
        `${done}会議 ID とパスコードを読めなかったので、Outlook の予定から写してください（${error.message}）。`
      );
      return;
    }
    if (state.watch !== watch) return;
    if (meeting.meetingId) {
      if ($('joinUrl').value === joinUrl) $('joinUrl').value = meeting.joinUrl;
      if (!$('meetingId').value) $('meetingId').value = meeting.meetingId;
      if (!$('passcode').value) $('passcode').value = meeting.passcode;
      if (!linkOnly) {
        teamsStatus(
          meeting.passcode
            ? `${done}会議 ID とパスコードを入れました。`
            : `${done}会議 ID を入れました（パスコードの無い会議です）。`
        );
      }
      updateMail();
      return;
    }
  }
  if (linkOnly) return;
  teamsStatus(`${done}会議 ID とパスコードがまだ届かないので、Outlook の予定から写してください。`);
}

// --- 登録した会議から開く ---------------------------------------------------
//
// このツールで作った会議には、作ったときの入力内容が残っている（saved-inputs.js）。
// 前日に開き直してメールを作るため、今日から先の会議を一覧し、選んだものを戻す。

async function loadSaved() {
  const button = $('savedBtn');
  const select = $('savedSelect');
  button.disabled = true;
  showMessage('登録した会議を探しています…', '#333');
  try {
    const { meetings, more } = await apiGet(`${TOOL_API}/meetings`);
    state.saved = meetings;
    // 予定が多すぎて全部は読めなかったとき（先の会議が出ないことがある）。
    const partial = more ? '予定が多いため、先の方の会議は出ていないことがあります。' : '';
    if (!meetings.length) {
      select.hidden = true;
      showMessage(
        '今日から先の、このツールで作った会議が見つかりませんでした（入力内容が残るのは、このツールで作った会議だけです）。' +
          partial,
        '#b45309'
      );
      return;
    }
    select.replaceChildren(
      element('option', { value: '', textContent: `（会議を選んでください: ${meetings.length} 件）` }),
      ...meetings.map((meeting, i) => {
        const slot = eventSlot(meeting.start, meeting.end);
        const when = slot ? displayValue(slot.start) : '';
        return element('option', { value: String(i), textContent: `${when} ${meeting.subject}`.trim() });
      })
    );
    select.hidden = false;
    select.focus();
    showMessage(partial, '#b45309');
  } catch (error) {
    showMessage(error.message, 'red');
  } finally {
    button.disabled = false;
  }
}

function restoreSaved() {
  const index = $('savedSelect').value;
  if (index === '') return;
  const meeting = state.saved[Number(index)];
  const inputs = parseInputs(meeting.saved);
  if (!inputs) {
    showMessage('この会議に残した入力内容を読めませんでした。保存したページを選び直してください。', 'red');
    return;
  }
  state.read = inputs.read;
  state.overrides = inputs.overrides;
  // 会議の日時は、Outlook で予定を動かしたときのため、予定の日時を使う。
  const slot = eventSlot(meeting.start, meeting.end);
  if (slot) {
    state.overrides.set('会議開始日時', slot.start);
    if (slot.minutes) state.overrides.set('会議の長さ', slot.minutes);
  }
  clearMeeting();
  // 前の物件で失敗した作成の transactionId を使い回さない。
  state.attempt = null;
  $('joinUrl').value = meeting.joinUrl;
  $('meetingId').value = meeting.meetingId;
  $('passcode').value = meeting.passcode;
  // この画面で作った会議と同じに扱う（もう 1 つ作る前に確かめる）。
  state.meetingCreated = true;
  state.pageName = inputs.pageName;
  $('pageName').textContent = inputs.pageName
    ? `${inputs.pageName}（登録した会議から）`
    : '（登録した会議から）';
  // 選び直せば、いつでも残した内容に戻せるように（同じものを選んでも change が起きる）。
  $('savedSelect').value = '';
  rebuild();
  if (meeting.meetingId) {
    teamsStatus('登録した会議のリンク・会議 ID・パスコードを入れました。');
  } else {
    // 作った直後に閉じたなど、Teams がまだ本文に書き込んでいなければ、待って読み直す。
    teamsStatus('登録した会議のリンクを入れました。会議 ID とパスコードは、予定を読み直しています…');
    watchMeeting(meeting.eventId, meeting.joinUrl, state.watch, false, '登録した会議を開きました。');
  }
  showMessage('登録した会議から、物件の情報と会議の情報を戻しました。内容を確かめてください。', 'green');
}

// --- 初期化 -----------------------------------------------------------------

function bindPageReading() {
  const input = $('pageInput');
  $('pageBtn').addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const [file] = input.files;
    input.value = ''; // 同じファイルを選び直しても change が起きるように。
    if (file) readPage(file);
  });
}

async function prepare() {
  $('templateBtn').addEventListener('click', chooseTemplate);
  connectTemplatePreview($('templateName'), `${TOOL_API}/template/preview`);
  $('readerBtn').addEventListener('click', chooseReader);
  connectTemplatePreview($('readerName'), `${TOOL_API}/reader/preview`);
  bindPageReading();
  $('mailForm').addEventListener('input', onEdit);
  $('mailForm').addEventListener('change', onEdit);
  $('teamsBtn').addEventListener('click', createMeeting);
  $('savedBtn').addEventListener('click', loadSaved);
  $('savedSelect').addEventListener('change', restoreSaved);
  $('msSaveBtn').addEventListener('click', saveMicrosoft);
  $('msBtn').addEventListener('click', openMicrosoft);
  $('msCloseBtn').addEventListener('click', closeMicrosoft);
  $('msCancelBtn').addEventListener('click', closeMicrosoft);
  $('copyBtn').addEventListener('click', copyBody);
  // 画面の幅が変わると件名の折り返しも変わるので、高さを合わせ直す。
  window.addEventListener('resize', () => showSubject($('subject').value));
  connectHelpTips();

  const notices = [];
  const collect = (text) => notices.push(text);
  await Promise.all([loadTemplate(collect), loadReader(collect), loadMicrosoft()]);
  notices.push(...settingsProblems());
  rebuild();
  if (notices.length) warn(notices.join('\n'));
}

startPage({ prepare, usesApi: true, preparing: 'ツールの準備をしています…' });
