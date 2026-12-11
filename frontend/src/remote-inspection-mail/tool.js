// リモート検査 案内メール作成ツールの名乗り（マニフェスト）。
// 書き方は docs/design/platform.md と、
// src/excel-report-formatter/tool.js のコメントを参照。

import { fileURLToPath } from 'node:url';

export default {
  id: 'remote-inspection-mail',
  name: 'リモート検査 案内メール作成ツール',
  description: 'Teams 会議を作り、リモート検査の案内メールを作ります。',
  title: 'リモート検査 案内メール作成ツール',
  dir: fileURLToPath(new URL('.', import.meta.url)),
  page: 'page.html',
  entry: 'main.js', // 画面の入口
  icon: 'icon.svg', // トップページの絵: 封筒と、ビデオ会議のカメラ
  styles: 'tool.css', // このツールにしか出てこない形（見本ページが束ねる）
  // 社内専用（雛形を Drive から読むため）。externalUsers は書かない。
};
