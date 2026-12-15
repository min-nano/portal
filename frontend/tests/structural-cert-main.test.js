// @vitest-environment jsdom
//
// 構造計算安全証明書 作成ツールの画面（structural-cert-formatter/main.js）の、
// タイトル横の「証明者」と、その設定のダイアログ。
//
// 実際のページのマークアップ（page.html / overlay.html）の上でツールの準備
// （page-start.js が呼ぶ prepare）を通し、次のことを固定する。
//   ・証明者の設定の状態に合わせて、氏名のボタンと保存のボタンが押せる / 押せない
//     になること。氏名を押したら見本（GET <ツールの API>/preview）を開くこと
//   ・「設定」で開くダイアログが、保存してある値を出し、PUT して画面を更新すること
// プレビューそのものは template-preview.test.js が見る。証明者の値は見本で、
// 実在の人・登録番号ではない。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const API = '/api/tools/structural-cert-formatter';

const mocks = vi.hoisted(() => ({
  prepare: null,
  routes: {},
  send: vi.fn(),
  askSaveAs: vi.fn(),
  connectTemplatePreview: vi.fn(),
}));

vi.mock('../src/page-start.js', () => ({
  startPage: ({ prepare }) => {
    mocks.prepare = prepare;
  },
}));
vi.mock('../src/api.js', () => ({
  apiGet: async (path) => {
    const route = mocks.routes[path];
    if (route instanceof Error) throw route;
    return route;
  },
  apiPostFile: vi.fn(),
  apiSendJson: (...args) => mocks.send(...args),
}));
vi.mock('../src/drive-picker.js', () => ({ pickFile: vi.fn() }));
vi.mock('../src/save-dialogs.js', () => ({
  askSaveAs: (...args) => mocks.askSaveAs(...args),
  askUnsaved: vi.fn(),
}));
vi.mock('../src/template-preview.js', () => ({
  connectTemplatePreview: (...args) => mocks.connectTemplatePreview(...args),
}));

// 画面の組み立てに使う定義（項目は無くてよい）。
const EMPTY_CONFIG = {
  text_fields: [],
  choice_groups: [],
  sections: [],
  default_file_name: '構造計算安全証明書.pdf',
};

const CERTIFIER = {
  architectClass: '二級',
  architectRegistrar: '東京都知事',
  architectNumber: '00000',
  name: '見本 太郎',
  officeClass: '二級',
  officePrefecture: '東京都',
  officeNumber: '00000',
  officeAddress: '東京都千代田区見本町一丁目2番3号',
  phone: '03 (0000) 0000番',
};

const BLANK_CERTIFIER = Object.fromEntries(Object.keys(CERTIFIER).map((key) => [key, '']));

function markup(file) {
  return readFileSync(resolve(`src/structural-cert-formatter/${file}`), 'utf8');
}

const $ = (id) => document.getElementById(id);
const input = (key) => document.querySelector(`#certifierBox [data-certifier="${key}"]`);
const flush = () => new Promise((r) => setTimeout(r, 0));

/** ツールのページを組み立て、main.js を読み込んで準備（prepare）を通す。 */
async function openTool(certifierStatus, config = EMPTY_CONFIG) {
  vi.resetModules();
  document.body.innerHTML = markup('page.html') + markup('overlay.html');
  mocks.routes = {
    [`${API}/config`]: config,
    [`${API}/certifier`]: certifierStatus,
  };
  await import('../src/components/index.js');
  await import('../src/structural-cert-formatter/main.js');
  await mocks.prepare();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prepare = null;
  // jsdom の <dialog> には showModal / close が無い。開閉の印だけを真似る。
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open');
  };
});

describe('タイトル横の証明者', () => {
  it('読み込み中は「確認中...」のまま押せない', () => {
    document.body.innerHTML = markup('page.html');
    const button = $('certifierName');

    expect(button.tagName).toBe('BUTTON');
    expect(button.textContent).toBe('確認中...');
    expect(button.disabled).toBe(true);
  });

  it('設定済みなら氏名を出して押せ、押すと証明書の見本を開く。保存もできる', async () => {
    await openTool({ configured: true, certifier: CERTIFIER });
    const button = $('certifierName');

    expect(button.textContent).toBe('見本 太郎');
    expect(button.className).toBe('name');
    expect(button.disabled).toBe(false);
    expect(button.title).toBe('見本 太郎（押すと証明書の見本を表示します）');
    expect(mocks.connectTemplatePreview).toHaveBeenCalledWith(button, `${API}/preview`);
    expect($('submitBtn').disabled).toBe(false);
    expect($('saveAsBtn').disabled).toBe(false);
  });

  it('未設定なら押せず、保存もできない', async () => {
    await openTool({ configured: false, certifier: BLANK_CERTIFIER });
    const button = $('certifierName');

    expect(button.textContent).toBe('未設定');
    expect(button.className).toBe('unset');
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('未設定');
    expect($('submitBtn').disabled).toBe(true);
    expect($('saveAsBtn').disabled).toBe(true);
  });

  it('設定を読めなければ押せず、理由は画面下に出す', async () => {
    await openTool(new Error('サーバーエラーが発生しました (HTTP 500)。'));

    expect($('certifierName').textContent).toBe('取得できません');
    expect($('certifierName').disabled).toBe(true);
    expect($('submitBtn').disabled).toBe(true);
    expect($('message').innerText).toBe('サーバーエラーが発生しました (HTTP 500)。');
  });
});

describe('証明者の設定のダイアログ', () => {
  it('「設定」で開き、保存してある値を出す', async () => {
    await openTool({ configured: true, certifier: CERTIFIER });

    $('certifierBtn').click();

    expect($('certifierBox').open).toBe(true);
    for (const [key, value] of Object.entries(CERTIFIER)) {
      expect(input(key).value).toBe(value);
    }
    expect($('certifierError').textContent).toBe('');
  });

  it('欄の上限はサーバーと同じで、種別は 3 つから選ぶ', async () => {
    await openTool({ configured: false, certifier: BLANK_CERTIFIER });

    const keys = [...document.querySelectorAll('#certifierBox [data-certifier]')].map(
      (el) => el.dataset.certifier
    );
    expect(keys).toEqual(Object.keys(CERTIFIER));
    expect(input('name').maxLength).toBe(40);
    expect(input('officeAddress').maxLength).toBe(100);
    expect([...input('architectClass').options].map((o) => o.value)).toEqual([
      '',
      '一級',
      '二級',
      '木造',
    ]);
  });

  it('未設定でも、途中まで保存してある値から始める', async () => {
    await openTool({ configured: false, certifier: { ...BLANK_CERTIFIER, name: '見本 太郎' } });

    $('certifierBtn').click();

    expect(input('name').value).toBe('見本 太郎');
    expect(input('architectClass').value).toBe('');
  });

  it('キャンセルで閉じ、保存しなかった値は次に開いたときに残さない', async () => {
    await openTool({ configured: true, certifier: CERTIFIER });

    $('certifierBtn').click();
    input('name').value = '書きかけ';
    $('certifierCancelBtn').click();
    expect($('certifierBox').open).toBe(false);

    $('certifierBtn').click();
    expect(input('name').value).toBe('見本 太郎');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('保存したら閉じて、氏名と保存のボタンを更新する', async () => {
    await openTool({ configured: false, certifier: BLANK_CERTIFIER });
    mocks.send.mockResolvedValue({ configured: true, certifier: CERTIFIER });

    $('certifierBtn').click();
    for (const [key, value] of Object.entries(CERTIFIER)) {
      // 選ぶ欄はそのまま、書く欄は前後に空白を付けて入れる（送る前に落とす）。
      input(key).value = input(key).tagName === 'SELECT' ? value : ` ${value} `;
    }
    $('certifierSaveBtn').click();
    await flush();

    expect(mocks.send).toHaveBeenCalledWith(`${API}/certifier`, 'PUT', CERTIFIER);
    expect($('certifierBox').open).toBe(false);
    expect($('certifierName').textContent).toBe('見本 太郎');
    expect($('certifierName').disabled).toBe(false);
    expect($('submitBtn').disabled).toBe(false);
    expect($('saveAsBtn').disabled).toBe(false);
    expect($('message').innerText).toBe('証明者を保存しました。');
    expect($('certifierSaveBtn').disabled).toBe(false);
  });

  it('保存できなければダイアログの中に理由を出し、開いたままにする', async () => {
    await openTool({ configured: false, certifier: BLANK_CERTIFIER });
    mocks.send.mockRejectedValue(new Error('次の項目を入力してください: 氏名'));

    $('certifierBtn').click();
    $('certifierSaveBtn').click();
    await flush();

    expect($('certifierBox').open).toBe(true);
    expect($('certifierError').textContent).toBe('次の項目を入力してください: 氏名');
    expect($('certifierSaveBtn').disabled).toBe(false);
    expect($('submitBtn').disabled).toBe(true);

    // 開き直したら、前の理由は消えている。
    $('certifierCancelBtn').click();
    $('certifierBtn').click();
    expect($('certifierError').textContent).toBe('');
  });
});

describe('保存', () => {
  it('上限より長い欄があれば、組版を頼まずに知らせる', async () => {
    await openTool(
      { configured: true, certifier: CERTIFIER },
      {
        ...EMPTY_CONFIG,
        text_fields: [{ key: 'remarks', label: '備考', required: false, max_length: 3 }],
        sections: [{ title: '備考', items: [{ field: 'remarks' }] }],
      }
    );
    // 読み込んだ PDF から入れた値のように、入力欄の上限を通らずに入った長い値。
    document.querySelector('[data-field="remarks"]').value = 'あいうえ';

    $('submitBtn').click();
    await flush();

    expect($('message').innerText).toBe('次の項目が長すぎます: 備考（3 文字まで）');
    expect(mocks.askSaveAs).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('組版した証明書を保存し、保存したファイルを開いているファイルにする', async () => {
    await openTool({ configured: true, certifier: CERTIFIER });
    mocks.askSaveAs.mockResolvedValue({
      fileName: '構造計算安全証明書.pdf',
      folder: { id: 'out-folder', name: '証明書' },
    });
    mocks.send.mockResolvedValue({
      mode: 'new',
      fileId: 'new-file',
      fileName: '構造計算安全証明書.pdf',
      webViewLink: 'https://drive.example/new-file',
    });

    $('submitBtn').click();
    await flush();
    await flush();

    const [path, method, body] = mocks.send.mock.calls[0];
    expect([path, method]).toEqual([`${API}/certificates`, 'POST']);
    expect(body.save).toEqual({ mode: 'new', fileName: '構造計算安全証明書.pdf', folderId: 'out-folder' });
    expect($('message').innerText).toBe('保存しました: 構造計算安全証明書.pdf');
    // 雛形の置換をやめたので、反映されなかった欄の警告はもう無い。
    expect($('warnings').hidden).toBe(true);
    expect($('sourceName').textContent).toBe('構造計算安全証明書.pdf');
    expect($('submitBtn').innerText).toBe('上書き保存');
  });
});
