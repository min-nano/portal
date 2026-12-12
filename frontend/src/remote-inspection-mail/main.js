// リモート検査 案内メール作成ツール。
//
//   1. 委託元のシステムの画面（保存したページ）を、この端末の中で読む
//      （saved-page.js → page-reading.js）
//   2. Teams 会議付きの予定を、本人の予定表に作る（ポータルのバックエンドが
//      Microsoft Graph をアプリの権限で呼ぶ。利用者は Microsoft にサインインしない）
//   3. Drive の雛形に値を差し込み、メールの作成画面を開くリンクにする
//      （mail-template.js）。送るのは利用者自身で、自動では送らない

import '../styles.css';
import './tool.css';
import { buildChoiceOption, connectHelpTips } from '../components/index.js';
import { startPage } from '../page-start.js';
import { apiGet, apiSendJson } from '../api.js';
import { pickFile } from '../drive-picker.js';
import { connectTemplatePreview } from '../template-preview.js';
import { readSavedPage } from './saved-page.js';
import { readInspectionPage } from './page-reading.js';
import { RULE_NAMES, parseReadingRules } from './reading-rules.js';
import {
  LONG_MAILTO,
  buildFields,
  composeEvent,
  composeMail,
  mailtoUrl,
  missingMarkers,
  splitAddresses,
  unknownPlaceholders,
} from './mail-template.js';
import { eventTimes } from './teams.js';

const TOOL_ID = 'remote-inspection-mail';
const TOOL_API = `/api/tools/${TOOL_ID}`;
const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';

const state = {
  templateText: null, // 雛形（差し込む前のテキスト）。未設定・読めないときは null
  rules: null, // 読み取りの設定（reading-rules.js）。未設定・読めないときは null
  inspections: [], // 読んだページの検査の工程
  meetingCreated: false, // この画面で Teams 会議を作ったか（作り直しの確認に使う）
  // 失敗した作成の予定の中身と transactionId。同じ中身で押し直したら同じ ID を送り、
  // 前の押下で予定ができていても（通信が切れた・リンクが遅れた）2 つ目を作らせない。
  attempt: null,
  // 会議 ID の読み直しの世代。会議を作り直したり、別のページを読んだりしたら進め、
  // 前の読み直しを止める。
  watch: 0,
};

// Teams は会議 ID とパスコードを、予定を作ってから 1〜2 分後に予定の本文へ書き込む。
// それまで、この間隔・回数で予定を読み直す。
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
      const unknown = unknownPlaceholders(text);
      if (unknown.length) {
        notify(
          `雛形に、差し込めない名前があります: ${unknown.map((n) => `{{${n}}}`).join('、')}` +
            '（ツールの説明書の「差し込める値」をご覧ください）'
        );
      }
    }
  } catch (error) {
    showTemplateName('取得できません', false);
    notify(error.message);
  }
  updateMail();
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
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

// --- 読み取りの設定 ---------------------------------------------------------

async function loadReader(notify = warn) {
  state.rules = null;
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
    const { rules, unknown, errors } = parseReadingRules(text);
    const problems = [
      ...errors,
      ...(unknown.length
        ? [
            `知らない名前があります: ${unknown.join('、')}（使える名前: ${RULE_NAMES.join('、')}）`,
          ]
        : []),
    ];
    if (problems.length) {
      // 読めた行は使う。読めなかった行は、その値を拾わないだけ。
      notify(`読み取りの設定に、読めない行があります。\n${problems.join('\n')}`);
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
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

// --- 保存したページを読む ---------------------------------------------------

function fillInspectionChoices(rows, selected) {
  const select = $('inspection');
  select.replaceChildren();
  // 選ばれていない状態を表す空の選択肢。これが無いと、どれも選ばれていないのに
  // 先頭の工程が選ばれて見え、先頭を選んでも change が起きない。
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '（選んでください）';
  select.appendChild(none);
  rows.forEach((row, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = row.date
      ? `${row.name}（${[row.date.replace(/-/g, '/'), row.time].filter(Boolean).join(' ')}）${row.remote ? '・リモート' : ''}`
      : row.name;
    select.appendChild(option);
  });
  select.value = selected >= 0 ? String(selected) : '';
}

function useInspection(value) {
  if (value === '') return;
  const row = state.inspections[Number(value)];
  $('inspectionName').value = row.name;
  if (row.date) $('date').value = row.date;
  if (row.time) $('time').value = row.time;
}

function fillRecipients(emails, checked) {
  const list = $('toList');
  list.replaceChildren();
  emails.forEach((address) => {
    const { wrap } = buildChoiceOption(document, {
      type: 'checkbox',
      name: 'to',
      value: address,
      text: address,
      checked: checked.includes(address),
    });
    list.appendChild(wrap);
  });
  $('toBox').hidden = emails.length === 0;
}

function clearMeeting() {
  ['joinUrl', 'meetingId', 'passcode'].forEach((id) => {
    $(id).value = '';
  });
  state.meetingCreated = false;
  state.watch += 1;
  $('teamsStatus').textContent = '';
}

/** 読んだページの内容を画面へ入れる。 */
function applyPage(page) {
  $('propertyName').value = page.propertyName;
  $('address').value = page.address;
  $('contactName').value = page.contactName;
  $('contactCompany').value = page.contactCompany;
  $('contactTel').value = page.contactTel;
  $('contactMobile').value = page.contactMobile;
  $('inspector').value = page.inspector;
  state.propertyId = page.propertyId;

  state.inspections = page.inspections;
  fillInspectionChoices(page.inspections, page.inspectionIndex);
  $('inspectionName').value =
    page.inspectionIndex >= 0 ? page.inspections[page.inspectionIndex].name : '';
  $('date').value = page.date;
  $('time').value = page.time;

  $('memo').textContent = page.memo;
  $('memoBox').hidden = !page.memo;

  fillRecipients(page.emails, page.defaultTo);
  // 別の物件の会議を使い回さない。
  clearMeeting();
  updateMail();
}

async function readPage(file) {
  showMessage('ページを読んでいます…', '#333');
  try {
    const page = readInspectionPage(await readSavedPage(file), { rules: state.rules });
    if (!page.propertyName && page.inspections.length === 0) {
      showMessage(
        '物件の情報が見つかりませんでした。委託元のシステムの、物件と検査の情報が載った画面を保存したファイルか、読み取りの設定が今の画面に合っているかを確かめてください。',
        'red'
      );
      return;
    }
    applyPage(page);
    $('pageName').textContent = file.name;
    const missing = [
      !page.date && '検査日',
      !page.time && '開始時刻',
      page.emails.length === 0 && '宛先',
    ].filter(Boolean);
    showMessage(
      missing.length
        ? `読み取りました。${missing.join('・')}が見つからなかったので、入れてください。`
        : '読み取りました。内容を確かめてください。',
      missing.length ? '#b45309' : 'green'
    );
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

// --- メール -----------------------------------------------------------------

function formValues() {
  return {
    propertyName: $('propertyName').value.trim(),
    propertyId: state.propertyId || '',
    address: $('address').value.trim(),
    inspectionName: $('inspectionName').value.trim(),
    date: $('date').value,
    time: $('time').value,
    durationMinutes: Number($('duration').value),
    contactName: $('contactName').value.trim(),
    contactCompany: $('contactCompany').value.trim(),
    contactTel: $('contactTel').value.trim(),
    contactMobile: $('contactMobile').value.trim(),
    to: recipients().to,
    memo: $('memo').textContent,
    kinds: state.rules ? state.rules.kinds : [],
    inspector: $('inspector').value.trim(),
    joinUrl: $('joinUrl').value.trim(),
    meetingId: $('meetingId').value,
    passcode: $('passcode').value,
  };
}

function recipients() {
  const checked = Array.from(document.querySelectorAll('#toList input:checked')).map(
    (input) => input.value
  );
  return {
    to: [...checked, ...splitAddresses($('extraTo').value)],
    cc: splitAddresses($('cc').value),
  };
}

/** 入力が変わるたびに、件名・本文・リンクを作り直す。 */
function updateMail() {
  const event = eventContent(formValues());
  $('eventPreview').textContent =
    event.subject || event.body
      ? `${event.subject}\n\n${event.body}`
      : '雛形の「予定の件名：」「予定の本文：」から作ります。';
  const link = $('mailLink');
  const note = $('mailNote');
  if (state.templateText === null) {
    $('subject').value = '';
    $('body').value = '';
    link.removeAttribute('href');
    link.setAttribute('aria-disabled', 'true');
    $('copyBtn').disabled = true;
    note.textContent = '雛形が設定されると、ここに文面が出ます。';
    return;
  }
  const form = formValues();
  const mail = composeMail(state.templateText, buildFields(form));
  $('subject').value = mail.subject;
  $('body').value = mail.body;
  const url = mailtoUrl({ ...recipients(), ...mail });
  link.href = url;
  link.setAttribute('aria-disabled', 'false');
  $('copyBtn').disabled = false;

  const notes = [];
  if (!mail.subject) notes.push('件名が空です（雛形の「メールの件名：」）。');
  if (!mail.body) notes.push('本文が空です（雛形の「メールの本文：」）。');
  if (!form.joinUrl) notes.push('Teams 会議のリンクがまだ入っていません。');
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

async function loadMicrosoft() {
  const button = $('teamsBtn');
  button.disabled = true;
  try {
    const settings = await apiGet(`${TOOL_API}/microsoft`);
    $('msClientId').value = settings.clientId;
    $('msTenant').value = settings.tenant;
    if (!settings.clientId) {
      $('teamsStatus').textContent =
        'Microsoft の設定がまだありません（下の「Microsoft の設定」）。会議のリンクなどは、直接貼り付けても構いません。';
      $('microsoftBox').open = true;
      return;
    }
    button.disabled = false;
  } catch (error) {
    $('teamsStatus').textContent = `Microsoft の設定を読めませんでした: ${error.message}`;
  }
}

// フェデレーション資格情報に入れる値は、設定を開いたときに一度だけ取る
// （Entra ID のアプリを登録する管理者のため）。
let federationLoaded = false;

async function loadFederation() {
  if (!$('microsoftBox').open || federationLoaded) return;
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
    showMessage('Microsoft の設定を保存しました。', 'green');
    $('teamsStatus').textContent = '';
    await loadMicrosoft();
  } catch (error) {
    showMessage(error.message, 'red');
  }
}

/**
 * Teams 会議の予定に書く件名と本文。雛形の「予定の件名：」「予定の本文：」から作る
 * （決まった文は入れない。雛形が無ければ空）。
 */
function eventContent(form) {
  return state.templateText === null
    ? { subject: '', body: '' }
    : composeEvent(state.templateText, buildFields(form));
}

async function createMeeting() {
  const form = formValues();
  let times;
  try {
    times = eventTimes(form.date, form.time, form.durationMinutes);
  } catch (error) {
    showMessage(error.message, 'red');
    return;
  }
  const content = eventContent(form);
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
    !window.confirm('この画面で作った Teams 会議があります。もう 1 つ作りますか？')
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
    const key = JSON.stringify(event);
    if (!state.attempt || state.attempt.key !== key) {
      state.attempt = { key, transactionId: crypto.randomUUID() };
    }
    const meeting = await apiSendJson(`${TOOL_API}/meeting`, 'POST', {
      ...event,
      transactionId: state.attempt.transactionId,
    });
    state.attempt = null;
    $('joinUrl').value = meeting.joinUrl;
    $('meetingId').value = meeting.meetingId;
    $('passcode').value = meeting.passcode;
    state.meetingCreated = true;
    state.watch += 1;
    showMessage('', '#333');
    updateMail();
    if (meeting.meetingId) {
      status.textContent = 'あなたの予定表に Teams 会議を作りました。';
    } else {
      status.textContent =
        'あなたの予定表に Teams 会議を作りました。会議 ID とパスコードは、Teams が予定に書き込むのを待っています（1〜2 分）…';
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
 * 作った予定を読み直し、会議 ID とパスコードが書き込まれたら欄に入れる。
 * 利用者が自分で書き換えた欄は上書きしない。
 */
async function watchMeeting(eventId, joinUrl, watch) {
  const status = $('teamsStatus');
  for (let i = 0; i < MEETING_POLL_TRIES; i++) {
    await sleep(MEETING_POLL_MS);
    if (state.watch !== watch) return;
    let meeting;
    try {
      meeting = await apiGet(`${TOOL_API}/meeting?eventId=${encodeURIComponent(eventId)}`);
    } catch (error) {
      if (state.watch !== watch) return;
      status.textContent = `あなたの予定表に Teams 会議を作りました。会議 ID とパスコードを読めなかったので、Outlook の予定から写してください（${error.message}）`;
      return;
    }
    if (state.watch !== watch) return;
    if (meeting.meetingId) {
      if ($('joinUrl').value === joinUrl) $('joinUrl').value = meeting.joinUrl;
      if (!$('meetingId').value) $('meetingId').value = meeting.meetingId;
      if (!$('passcode').value) $('passcode').value = meeting.passcode;
      status.textContent = meeting.passcode
        ? 'あなたの予定表に Teams 会議を作り、会議 ID とパスコードを入れました。'
        : 'あなたの予定表に Teams 会議を作り、会議 ID を入れました（パスコードの無い会議です）。';
      updateMail();
      return;
    }
  }
  status.textContent =
    'あなたの予定表に Teams 会議を作りました。会議 ID とパスコードがまだ届かないので、Outlook の予定から写してください。';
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
  $('inspection').addEventListener('change', (e) => {
    useInspection(e.target.value);
    updateMail();
  });
  $('mailForm').addEventListener('input', updateMail);
  $('mailForm').addEventListener('change', updateMail);
  $('teamsBtn').addEventListener('click', createMeeting);
  $('msSaveBtn').addEventListener('click', saveMicrosoft);
  $('microsoftBox').addEventListener('toggle', loadFederation);
  $('copyBtn').addEventListener('click', copyBody);
  connectHelpTips();

  const notices = [];
  const collect = (text) => notices.push(text);
  await Promise.all([loadTemplate(collect), loadReader(collect), loadMicrosoft()]);
  if (notices.length) warn(notices.join('\n'));
  loadFederation();
}

startPage({ prepare, usesApi: true, preparing: 'ツールの準備をしています…' });
